import { watch } from 'vue'

// 跨 frame（同源 iframe）状态同步：以 localStorage 为单一真相源。
// - 本地 state 变化 → 写入 localStorage（external 标志位避免被远端同步触发的回写形成乒乓）
// - 其它 frame 写入 → 触发 storage 事件 → 拉取覆盖本地 state
// storage 事件只在"其它"同源 frame/tab 派发，本 frame 的 setItem 不会回触自身，天然单向。
export function linkStorage(state, key) {
  let external = false
  watch(
    state,
    (s) => {
      if (external) {
        external = false
        return
      }
      try {
        localStorage.setItem(key, JSON.stringify(s))
      } catch {
        /* 存储满/隐私模式忽略 */
      }
    },
    { deep: true },
  )
  window.addEventListener('storage', (e) => {
    if (e.key !== key || !e.newValue) return
    external = true
    try {
      Object.assign(state, JSON.parse(e.newValue))
    } catch {
      /* 解析失败忽略 */
    }
  })
}
