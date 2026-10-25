import { reactive } from 'vue'
import { linkStorage } from './linkStorage'

// 合集详情页共享数据：从视频库点击"查看合集"时写入（含已解析好的封面 thumb），
// 详情页直接消费；为空（如刷新直达）时详情页回退到视频库，避免重新扫描。
// 因视频库与合集详情已拆到各自 iframe，内存不再共享，这里持久化到 localStorage 跨 frame 同步。
const KEY = 'evening-news:collection'

function load() {
  try {
    return { name: '', videos: [], isCloud: false, ...(JSON.parse(localStorage.getItem(KEY)) || {}) }
  } catch {
    return { name: '', videos: [], isCloud: false }
  }
}

export const collectionStore = reactive(load())

// 写入并即刻落盘 / 从盘拉取：供 iframe 导航前后显式同步，消除 storage 事件到达前的时序竞态
export function syncCollectionToStorage() {
  try {
    localStorage.setItem(
      KEY,
      JSON.stringify({ name: collectionStore.name, videos: collectionStore.videos, isCloud: collectionStore.isCloud }),
    )
  } catch {
    /* 忽略 */
  }
}
export function pullCollectionFromStorage() {
  try {
    const d = JSON.parse(localStorage.getItem(KEY))
    if (d) Object.assign(collectionStore, d)
  } catch {
    /* 忽略 */
  }
}

linkStorage(collectionStore, KEY)
