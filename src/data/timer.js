import { reactive, watch } from 'vue'
import { linkStorage } from './linkStorage'

// 定时播放：一次性日程——可同时设定"什么时候开始播放"和"什么时候结束播放"
// 三种录入方式：clock 固定时刻 / delay 相对延时 / countdown 快捷倒计时（只控结束）
// 统一折算成绝对时间戳 startAt / stopAt 落库，各自触发一次后失效（不隔天重复）
const KEY = 'evening-news:timer'

const DEFAULTS = {
  enabled: false,      // 定时总开关
  mode: 'countdown',   // clock 固定时刻 | delay 相对延时 | countdown 快捷倒计时
  startAt: 0,          // 开始播放的时间戳(ms)；0 = 不控制开始
  stopAt: 0,           // 结束播放的时间戳(ms)；0 = 不控制结束
  afterStop: 'none',   // 停止后动作：none 保持原样 | close 关闭程序 | shutdown 关机 | end-shutdown 播完当前视频关机
  clockStart: '22:00', // 固定时刻：开始 HH:MM
  clockStop: '23:30',  // 固定时刻：结束 HH:MM（早于开始视为跨午夜的次日）
  delayMin: 30,        // 相对延时：多少分钟后开始
  playMin: 60,         // 相对延时：开始后续播多少分钟
  minutes: 30,         // 快捷倒计时：多少分钟后停止
}

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY)) || {}
    const t = { ...DEFAULTS, ...saved }
    // 旧版存档只有 endAt（倒计时结束点）→ 迁移为 stopAt
    if (!t.stopAt && saved.endAt) t.stopAt = saved.endAt
    delete t.endAt
    // 一次性语义：启动时已过期/缺失的时间点一律丢弃，避免开机补触发关机等动作
    const now = Date.now()
    if (t.startAt && t.startAt <= now) t.startAt = 0
    if (t.stopAt && t.stopAt <= now) t.stopAt = 0
    if (!t.enabled || (!t.startAt && !t.stopAt)) {
      t.enabled = false
      t.startAt = 0
      t.stopAt = 0
    }
    return t
  } catch {
    return { ...DEFAULTS }
  }
}

export const timer = reactive(load())

// 定时状态：localStorage 持久化 + 跨 frame 双向同步（定时页已拆到 iframe，
// 父窗口的 timerTick 调度与侧栏定时面板都需实时看到子页的改动）
linkStorage(timer, KEY)

/* ---------- 时间换算 ---------- */
// base 之后（含当刻）最近的 HH:MM 时刻时间戳；已过则顺延到次日
export function nextClockTs(hhmm, base = Date.now()) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim())
  if (!m) return 0
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h > 23 || mi > 59) return 0
  const d = new Date(base)
  d.setHours(h, mi, 0, 0)
  if (d.getTime() < base) d.setDate(d.getDate() + 1)
  return d.getTime()
}

const clampMin = (v, lo, hi, dft) => {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n >= lo && n <= hi ? n : dft
}

const hhmm = (ts) => {
  if (!ts) return ''
  const d = new Date(ts)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/* ---------- 三种设定方式（都只生效一次） ---------- */
// 固定时刻：开始/结束各取"未来最近"的该时刻；结束取开始之后的最近时刻，天然支持跨午夜
export function applyClock(start = timer.clockStart, stop = timer.clockStop) {
  const s = nextClockTs(start)
  if (!s) return false
  const e = nextClockTs(stop, s + 60000)
  if (!e) return false
  timer.mode = 'clock'
  timer.clockStart = start
  timer.clockStop = stop
  timer.startAt = s
  timer.stopAt = e
  timer.enabled = true
  return true
}

// 相对延时：X 分钟后开始播，播 Y 分钟后结束（X=0 即立即开始）
export function applyDelay(delayMin = timer.delayMin, playMin = timer.playMin) {
  const d = clampMin(delayMin, 0, 1440, 30)
  const p = clampMin(playMin, 1, 1440, 60)
  timer.mode = 'delay'
  timer.delayMin = d
  timer.playMin = p
  timer.startAt = Date.now() + d * 60000
  timer.stopAt = timer.startAt + p * 60000
  timer.enabled = true
  return true
}

// 快捷倒计时：只控结束时间，不干预开始（睡前随手设一个）
export function startCountdown(minutes) {
  const m = clampMin(minutes, 1, 1440, 30)
  timer.mode = 'countdown'
  timer.minutes = m
  timer.startAt = 0
  timer.stopAt = Date.now() + m * 60000
  timer.enabled = true
}

// 取消定时
export function stopTimer() {
  timer.enabled = false
  timer.startAt = 0
  timer.stopAt = 0
}
export const stopCountdown = stopTimer // 兼容旧调用名

// 开关被直接拨开时（侧栏/定时页的 switch），按当前模式生效一次；未设定过则默认倒计时 30 分钟
watch(
  () => timer.enabled,
  (on) => {
    if (on) {
      if (timer.startAt || timer.stopAt) return
      if (timer.mode === 'clock') applyClock()
      else if (timer.mode === 'delay') applyDelay()
      else startCountdown(timer.minutes || 30)
    } else {
      timer.startAt = 0
      timer.stopAt = 0
    }
  },
)

/* ---------- 供 UI 展示 ---------- */
// 当前定时的摘要，如「22:00 开始 · 23:30 停止 · 还有 45 分钟起播」「23:10 停止 · 剩余 42:15」
export function timerSummary(now = Date.now()) {
  if (!timer.enabled) return '未启用'
  const parts = []
  if (timer.startAt) parts.push(`${hhmm(timer.startAt)} 开始`)
  if (timer.stopAt) parts.push(`${hhmm(timer.stopAt)} 停止`)
  if (timer.startAt && now < timer.startAt) {
    parts.push(`还有 ${Math.max(1, Math.round((timer.startAt - now) / 60000))} 分钟起播`)
  } else if (timer.stopAt) {
    const left = Math.max(0, timer.stopAt - now)
    const m = Math.floor(left / 60000)
    const s = Math.floor((left % 60000) / 1000)
    parts.push(`剩余 ${m}:${String(s).padStart(2, '0')}`)
  }
  return parts.join(' · ') || '未设定'
}

// 播放器控制句柄：RecommendPage 挂载时注册、卸载时清空，供定时调度器与媒体键消费（未挂载时为 null，调用侧判空）
// pause 供定时结束；play 供定时开始；toggle/next/prev/volumeStep/toggleMute 供硬件媒体键
export const playbackHandle = {
  pause: null,
  play: null,
  toggle: null,
  next: null,
  prev: null,
  volumeStep: null,
  toggleMute: null,
  isPlaying: null, // 当前是否有视频正在播放
  onEnded: null,   // 当前视频自然播完时回调（供“播完当前视频关机”）
}
