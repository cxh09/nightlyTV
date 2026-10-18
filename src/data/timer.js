import { reactive, watch } from 'vue'

// 定时关闭：倒计时模式——N 分钟后停止播放（可选关闭程序/关机）
const KEY = 'douyin-clone:timer'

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

watch(
  timer,
  (t) => {
    try {
      localStorage.setItem(KEY, JSON.stringify(t))
    } catch {
      /* 存储满/隐私模式下忽略 */
    }
  },
  { deep: true },
)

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

// 播放器暂停句柄：RecommendPage 挂载时注册，供调度器到点调用（未挂载时为 null，调用侧判空）
export const playbackHandle = { pause: null }
