import { reactive } from 'vue'
import { linkStorage } from './linkStorage'

// 全局设置：响应式 + localStorage 持久化，设置页与播放器共同消费
const KEY = 'evening-news:settings'

const DEFAULTS = {
  resume: true,          // 断点续播
  pauseOnEnd: false,     // 播放完当前视频后结束播放（不自动切下一条/重播）
  rateMode: 'off',       // 倍速模式：off=不开倍速(恒 1x) / manual=手动固定档 / smart=智能按时长
  defaultRate: 1,        // 手动模式下的固定倍速档位（仅 rateMode==='manual' 生效）
  defaultVolume: 60,     // 默认音量（0-100，播放器按 /100 使用）
  ambient: true,         // 氛围光开关
  ambientIntensity: 25,  // 氛围光强度（设置页 5-60，映射 opacity 0.05-0.6）
  trayMode: false,       // 关窗最小化到托盘（定时播放在后台仍可触发）
  mediaKeys: true,       // 接管硬件媒体键（播放/暂停、上下曲、音量、静音）
}

function load() {
  let saved = {}
  try {
    saved = JSON.parse(localStorage.getItem(KEY)) || {}
  } catch {
    saved = {}
  }
  // 旧存档迁移：smartRate(布尔) → rateMode 三态
  if (saved.rateMode === undefined && 'smartRate' in saved) {
    saved.rateMode = saved.smartRate ? 'smart' : 'off'
  }
  return { ...DEFAULTS, ...saved }
}

export const settings = reactive(load())

// 全局设置：响应式 + localStorage 持久化；因设置页已拆到 iframe，这里跨 frame 双向同步
linkStorage(settings, KEY)
