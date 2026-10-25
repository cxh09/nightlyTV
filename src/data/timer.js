import { reactive, watch } from 'vue'
import { linkStorage } from './linkStorage'

// 定时关闭：倒计时模式——N 分钟后停止播放（可选关闭程序/关机）
const KEY = 'evening-news:timer'

const DEFAULTS = {
  enabled: false,     // 定时总开关
  minutes: 0,         // 选定的时长（分钟）
  endAt: 0,           // 倒计时生效时的实际结束时间戳(ms)；0=未开始
  afterStop: 'none',  // 停止后动作：none 保持原样 | close 关闭程序 | shutdown 关机
}

function load() {
  try {
    const t = { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY)) || {}) }
    // 旧版"HH:MM 时刻"字段直接丢弃（定时开始功能已移除）
    delete t.startAt
    delete t.stopAt
    // 启动时若已过期或没有结束时间：视为未运行，避免开机补触发关机等动作
    if (!t.enabled || !t.endAt || t.endAt <= Date.now()) {
      t.enabled = false
      t.endAt = 0
    }
    return t
  } catch {
    return { ...DEFAULTS }
  }
}

export const timer = reactive(load())

// 定时状态：localStorage 持久化 + 跨 frame 双向同步（定时器页已拆到 iframe，
// 父窗口的 timerTick 调度与侧栏定时面板都需实时看到子页的改动）
linkStorage(timer, KEY)

// 开始/重新开始倒计时：选定时长即立刻生效
export function startCountdown(minutes) {
  timer.minutes = minutes
  timer.endAt = Date.now() + minutes * 60000
  timer.enabled = true
}

// 停止倒计时（取消定时）
export function stopCountdown() {
  timer.enabled = false
  timer.endAt = 0
}

// 开关被直接拨开时（侧栏/设置页的 switch），按已选时长启动；未选过默认 30 分钟
watch(
  () => timer.enabled,
  (on) => {
    if (on) {
      if (!timer.endAt || timer.endAt <= Date.now()) startCountdown(timer.minutes || 30)
    } else {
      timer.endAt = 0
    }
  },
)

// 播放器控制句柄：RecommendPage 挂载时注册、卸载时清空，供定时调度器与媒体键消费（未挂载时为 null，调用侧判空）
// pause 供定时关闭；toggle/next/prev/volumeStep/toggleMute 供硬件媒体键
export const playbackHandle = {
  pause: null,
  toggle: null,
  next: null,
  prev: null,
  volumeStep: null,
  toggleMute: null,
}
