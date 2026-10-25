import { reactive, watch } from 'vue'

// 媒体库 → 播放器 → 标题栏的共享状态
// playlist: [{ name, path }]，startIndex: 进入播放器时的起始条目
// nowPlaying/playing: 当前播放标题与播放态，供标题栏频谱与“正在播放”展示
export const playerStore = reactive({
  playlist: [],
  startIndex: 0,
  nowPlaying: '',
  playing: false,
})

/* ---------- 跨 frame 同步：playlist / startIndex ----------
 * 视频库/合集详情已拆到各自 iframe，与父窗口播放器不共享内存；
 * 以 localStorage 为中间层同步这两个字段（nowPlaying/playing 为实时态，不跨 frame）。*/
const LIST_KEY = 'evening-news:playlist-sync'

// 导航前显式落盘：避免依赖 storage 事件到达时机造成目标页读到旧值
export function syncPlaylistToStorage() {
  try {
    localStorage.setItem(
      LIST_KEY,
      JSON.stringify({ playlist: playerStore.playlist, startIndex: playerStore.startIndex }),
    )
  } catch {
    /* 忽略 */
  }
}
// 导航到播放器前显式拉取：把其它 frame 写入的 playlist 同步进本地实例供 RecommendPage 消费
export function pullPlaylistFromStorage() {
  try {
    const d = JSON.parse(localStorage.getItem(LIST_KEY))
    if (d && Array.isArray(d.playlist)) {
      playerStore.playlist = d.playlist
      if (Number.isInteger(d.startIndex)) playerStore.startIndex = d.startIndex
    }
  } catch {
    /* 忽略 */
  }
}

// 本地 playlist/startIndex 变化 → 落盘；其它 frame 变化 → 通过 storage 事件拉取（兵底实时同步）
let pullFromRemote = false
watch(
  () => [playerStore.playlist, playerStore.startIndex],
  () => {
    if (pullFromRemote) {
      pullFromRemote = false
      return
    }
    syncPlaylistToStorage()
  },
  { deep: true },
)
window.addEventListener('storage', (e) => {
  if (e.key !== LIST_KEY) return
  pullFromRemote = true
  pullPlaylistFromStorage()
})

// 上次关闭时的播放会话（列表 + 当前条目），供下次启动直接续播
export const SESSION_KEY = 'evening-news:last-session'
// 每个视频的断点进度与音量/静音记忆
export const PLAYBACK_MEMORY_KEY = 'evening-news:playback-memory'

export function saveSession(index) {
  if (!playerStore.playlist.length) return
  try {
    localStorage.setItem(
      SESSION_KEY,
      JSON.stringify({ playlist: playerStore.playlist, index: index || 0 }),
    )
  } catch {
    /* 存储满/隐私模式下忽略 */
  }
}

// 启动即恢复：命中则填充 playlist/startIndex，供路由判定与播放器消费
export function restoreLastSession() {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY))
    if (s && Array.isArray(s.playlist) && s.playlist.length) {
      playerStore.playlist = s.playlist
      playerStore.startIndex = Number.isInteger(s.index) ? s.index : 0
      return true
    }
  } catch {
    /* 无存档或损坏 */
  }
  return false
}

// 本地文件 → media 协议 URL（需带 host：空 host 的标准协议 URL 会被 Chromium 判为非法）
export const mediaUrl = (p) =>
  'media://localhost/' +
  p
    .split(/[\\/]+/)
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')

/* ---------- 播放记录：供设置页查看与清除 ---------- */
// 汇总当前持久化的上次会话与进度记忆（不依赖播放器实例，直接读 localStorage）
export function readPlaybackRecord() {
  let session = null
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY))
    if (s && Array.isArray(s.playlist) && s.playlist.length) session = s
  } catch {
    /* 无存档或损坏 */
  }

  let positions = {}
  try {
    positions = JSON.parse(localStorage.getItem(PLAYBACK_MEMORY_KEY))?.positions || {}
  } catch {
    positions = {}
  }
  const rememberedCount = Object.keys(positions).length

  if (!session) return { hasSession: false, rememberedCount }

  const item =
    session.playlist[Math.min(session.index || 0, session.playlist.length - 1)] || session.playlist[0]
  const pos = positions[item?.cloudKey || item?.path]
  return {
    hasSession: true,
    name: item?.name || '',
    source: item?.cloudKey ? '云端' : '本地',
    position: typeof pos === 'number' ? pos : null,
    rememberedCount,
  }
}

// 清除上次会话与全部进度记忆：下次打开回到视频库
export function clearPlaybackRecord() {
  playerStore.playlist = []
  playerStore.startIndex = 0
  try {
    localStorage.removeItem(SESSION_KEY)
    localStorage.removeItem(PLAYBACK_MEMORY_KEY)
  } catch {
    /* 忽略 */
  }
}
