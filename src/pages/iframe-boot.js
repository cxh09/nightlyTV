import { createApp } from 'vue'
import { createRouter, createWebHashHistory } from 'vue-router'
import '../styles/fonts.css'
import '../styles/tokens.css'
import { syncPlaylistToStorage } from '../data/playerStore'
import { syncCollectionToStorage } from '../data/collectionStore'
import regularUrl from '../assets/fonts/HarmonyOS_Sans_SC_Regular.ttf?url'
import mediumUrl from '../assets/fonts/HarmonyOS_Sans_SC_Medium.ttf?url'
import boldUrl from '../assets/fonts/HarmonyOS_Sans_SC_Bold.ttf?url'

// 字体预加载：HTML 解析阶段就发起字体下载（早于 CSSOM 应用到首绘），
// 配合 font-display:block 把字体就绪前的短暂空白压到最低；主窗口已缓存同一字体 URL 时近乎瞬时。
function preloadFonts() {
  for (const href of [regularUrl, mediumUrl, boldUrl]) {
    const link = document.createElement('link')
    link.rel = 'preload'
    link.as = 'font'
    link.type = 'font/ttf'
    link.crossOrigin = 'anonymous'
    link.href = href
    document.head.appendChild(link)
  }
}

// iframe 内容是独立 document，父窗口的 dark 属性 / 主题 CSS 变量不会自动传导过来。
// 这里让 iframe 跟随父窗口主题，并把 html/body 背景置透明以露出父窗口灰底面板。
function applyTheme(dark) {
  const root = document.documentElement
  root.style.background = 'transparent'
  document.body.style.background = 'transparent'
  if (dark) root.setAttribute('dark', 'true')
  else root.removeAttribute('dark')
  document.body.setAttribute('theme-mode', dark ? 'dark' : 'light')
}

function initTheme() {
  // 初始值：同源下直接读父窗口当前主题
  let dark = true
  try {
    dark = window.parent.document.documentElement.hasAttribute('dark')
  } catch {
    /* 跨域回退：用自身 HTML 预设 */
    dark = document.documentElement.hasAttribute('dark')
  }
  applyTheme(dark)
  // 后续：父窗口主题变化会 postMessage 过来
  window.addEventListener('message', (e) => {
    if (e.data && typeof e.data.__theme === 'boolean') applyTheme(e.data.__theme)
  })
}

// iframe 是独立 JS 上下文：Electron 的 contextBridge 只把 electronAPI 注入主 frame，
// iframe 里 window.electronAPI 为 undefined，会导致视频库本地/云端不可用。
// 优先同源直取父窗口 API；取不到（如 file:// 跨源）则降级为 postMessage RPC 代理。
function bridgeElectronApi() {
  let parentApi = null
  try {
    parentApi = window.parent.electronAPI || null
  } catch {
    /* 跨源访问 parent 报错 → 走 RPC */
  }
  if (parentApi) {
    try {
      window.electronAPI = parentApi
    } catch {
      /* window 只读时忽略，下面仍会用 RPC 覆盖 */
    }
    if (window.electronAPI) return
  }
  // RPC 代理：任意方法调用 → postMessage 到父窗口执行 → 回传结果
  const pending = new Map()
  let seq = 0
  window.addEventListener('message', (e) => {
    const d = e.data
    if (d && d.__ipcRes && pending.has(d.__ipcRes.id)) {
      const { resolve, reject } = pending.get(d.__ipcRes.id)
      pending.delete(d.__ipcRes.id)
      if (d.__ipcRes.error) reject(new Error(d.__ipcRes.error))
      else resolve(d.__ipcRes.result)
    }
  })
  window.electronAPI = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'onMediaKey') return () => {} // 媒体键仅父窗口消费
        return (...args) =>
          new Promise((resolve, reject) => {
            const id = ++seq
            pending.set(id, { resolve, reject })
            window.parent.postMessage({ __ipc: { id, method: String(prop), args } }, '*')
          })
      },
    },
  )
}

// 在 iframe 内挂载一个页面组件：
// - 组件内 useRouter().push/replace 会被 beforeEach 拦截，转发给父窗口真正切页
// - 关键：首屏导航只在本地完成、不通知父窗口（否则会把 '/' 发给父窗口触发 catch-all 重定向到播放器）
export function mountIframePage(component) {
  const router = createRouter({
    history: createWebHashHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component }],
  })

  let booted = false
  router.afterEach(() => {
    booted = true
  })
  router.beforeEach((to) => {
    if (!booted) return // 首屏导航放行，交由本地组件渲染
    // 导航前把播放列表 / 合集数据同步落盘，父窗口切页前会显式拉取，规避 storage 事件时序竞态
    syncPlaylistToStorage()
    syncCollectionToStorage()
    window.parent.postMessage({ __nav: to.fullPath }, '*')
    return false // 实际导航由父窗口完成
  })

  const app = createApp(component)
  app.use(router)
  preloadFonts()
  bridgeElectronApi()
  initTheme()
  app.mount('#app')
}
