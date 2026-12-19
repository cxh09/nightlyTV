import { reactive } from 'vue'

/* ---------- 观看历史：每个视频一条，记录断点/时长/是否看完 ---------- */
// key 与播放器一致：cloudKey || path（本地用绝对路径，云端用对象 key）
// 结构：{ [key]: { key, name, cloudKey, path, pos, duration, watched, updatedAt } }
export const HISTORY_KEY = 'evening-news:history'
const MAX_ENTRIES = 200
// 看完判定：进度落在末尾 5s 内，或占总时长 ≥95%
const isFinished = (pos, duration) =>
  duration > 0 && (pos >= duration - 5 || pos / duration >= 0.95)

function load() {
  try {
    const raw = JSON.parse(localStorage.getItem(HISTORY_KEY))
    return raw && typeof raw === 'object' ? raw : {}
  } catch {
    return {}
  }
}

// 响应式历史表：播放页写入、视频库/合集读取角标，同一份内存数据双向共享
export const historyMap = reactive(load())

function persist() {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(historyMap))
  } catch {
    /* 存储满/隐私模式下忽略 */
  }
}

// 播放过程中记录断点（暂停/切条/落盘时调用）
export function recordPlayback({ key, name, cloudKey, path, pos, duration, thumb }) {
  if (!key || !duration) return
  const prev = historyMap[key]
  historyMap[key] = {
    key,
    name: name || prev?.name || '',
    cloudKey: cloudKey || null,
    path: path || null,
    pos: Math.max(0, Math.floor(pos)),
    duration: Math.floor(duration),
    watched: isFinished(pos, duration),
    thumb: thumb || prev?.thumb || null,
    updatedAt: Date.now(),
  }
  trim()
  persist()
}

// 回填/更新历史条目的封面（小尺寸 JPEG dataURL）
export function setHistoryThumb(key, thumb) {
  const h = historyMap[key]
  if (!h || !thumb || h.thumb) return
  h.thumb = thumb
  persist()
}

// 播完显式标记为已看完（video:ended）
export function markWatched(key) {
  const h = historyMap[key]
  if (!h) return
  h.watched = true
  h.pos = h.duration
  h.updatedAt = Date.now()
  persist()
}

// 单条删除
export function removeHistoryItem(key) {
  if (!(key in historyMap)) return
  delete historyMap[key]
  persist()
}

// 一键清空
export function clearHistory() {
  for (const k of Object.keys(historyMap)) delete historyMap[k]
  persist()
}

// 超过上限时按更新时间丢弃最旧的
function trim() {
  const keys = Object.keys(historyMap)
  if (keys.length <= MAX_ENTRIES) return
  keys
    .sort((a, b) => (historyMap[a].updatedAt || 0) - (historyMap[b].updatedAt || 0))
    .slice(0, keys.length - MAX_ENTRIES)
    .forEach((k) => delete historyMap[k])
}

// 供列表页读取：返回按最近观看倒序的条目数组
export function recentHistory() {
  return Object.values(historyMap).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
}

// 供视频库/合集卡片角标：传入视频项（含 cloudKey 或 path），返回 { watched, pct }
// 无记录返回 null；pct 为已看百分比（0-100）
export function progressFor(item) {
  if (!item) return null
  const key = item.cloudKey || item.path
  const h = key ? historyMap[key] : null
  if (!h) return null
  const pct = h.duration > 0 ? Math.min(100, Math.round((h.pos / h.duration) * 100)) : 0
  return { watched: !!h.watched, pct }
}
