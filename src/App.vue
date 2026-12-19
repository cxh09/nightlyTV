<template>
  <div class="app-root">
    <TitleBar v-if="inElectron" :loading="chunkLoading" />
    <div class="shell">
      <SideBar :is-dark="isDark" @toggle-theme="toggleTheme" />
      <div class="main-col">
        <main
          ref="contentEl"
          class="content"
          :class="[isPlayer ? 'flush' : 'panel', { 'is-iframe': iframeSrc }]"
        >
          <!-- iframe 页面：视频库/合集详情/设置/定时器 -->
          <iframe
            v-if="iframeSrc"
            ref="iframeEl"
            :src="iframeSrc"
            class="page-iframe"
            frameborder="0"
            @load="pushThemeToFrame"
          />
          <!-- SPA 页面：播放器/历史/关于 -->
          <router-view v-else v-slot="{ Component }">
            <Transition name="page-fade" mode="out-in" @enter="resetScroll">
              <component :is="Component" :is-dark="isDark" />
            </Transition>
          </router-view>
        </main>
      </div>
    </div>

    <!-- 定时结束动作确认弹窗：倒计时归零自动执行，可取消 -->
    <Transition name="page-fade">
      <div v-if="stopConfirm" class="stop-mask">
        <div class="stop-dialog">
          <div class="stop-title">定时播放结束，{{ stopConfirm.action === 'shutdown' ? '即将关机' : '即将关闭程序' }}</div>
          <button v-if="!lockOpen" type="button" class="stop-cancel" @click="requestCancel">取消（{{ stopConfirm.remain }}s）</button>
          <form v-else class="lock-form" @submit.prevent="confirmLock">
            <div class="lock-desc">取消需验证「学生锁」</div>
            <input
              ref="lockInputEl"
              v-model="lockInput"
              class="lock-input"
              type="password"
              inputmode="numeric"
              maxlength="6"
              autocomplete="off"
              placeholder="输入 6 位数字密码"
            />
            <div v-if="lockErr" class="lock-err">{{ lockErr }}</div>
            <div class="lock-actions">
              <button type="button" class="stop-cancel" @click="backToCountdown">返回</button>
              <button type="submit" class="lock-ok">确认取消</button>
            </div>
          </form>
        </div>
      </div>
    </Transition>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import SideBar from './components/SideBar.vue'
import TitleBar from './components/TitleBar.vue'
import { timer, playbackHandle } from './data/timer'
import { settings } from './data/settings'
import {
  playerStore,
  pullPlaylistFromStorage,
  restoreLastSession,
} from './data/playerStore'
import { pullCollectionFromStorage } from './data/collectionStore'

// 仅在 Electron 内显示自绘标题栏，普通浏览器保持原布局
const inElectron = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent)

const route = useRoute()
const router = useRouter()

// .content 是全站共用的滚动容器，切页时容器不换、scrollTop 会被带到新页面；
// 在过渡 enter（新页挂载、淡入开始前）归顶：旧页原位淡出，新页从顶部淡入
const contentEl = ref(null)
function resetScroll() {
  contentEl.value?.scrollTo({ top: 0 })
}

// 顶栏“资源预加载中”胶囊：懒加载分片下载期间置真（beforeResolve 起、afterEach 止）
// 已加载过的分片不再闪烁；非懒加载页（播放器）不触发
const chunkLoading = ref(false)
const loadedLazy = new Set()
router.beforeResolve((to) => {
  if (to.meta.lazy && !loadedLazy.has(to.path)) chunkLoading.value = true
})
router.afterEach((to) => {
  if (to.meta.lazy) loadedLazy.add(to.path)
  chunkLoading.value = false
})
router.onError(() => {
  chunkLoading.value = false
})

// 真·预加载：启动后趁空闲提前下好懒加载分片，用户点过去时秒开、不再出现“资源预加载中”胶囊
// - iframe 页（视频库/合集/设置/定时器）：注入 <link rel=prefetch>，后台拉取独立 HTML
//   及其 preload 扫描到的子资源（构建产物已内联 modulepreload），命中缓存后切页秒开
// 观看历史已并入侧栏随主包加载，无需再预热分片
function prefetchLazyChunks() {
  prefetchIframePages()
}

// iframe 独立页预加载：用 link[rel=prefetch] 预热缓存，不真正执行页面逻辑（避免后台触发扫描/RPC）
const iframePrefetched = new Set()
function prefetchIframePages() {
  for (const file of Object.values(IFRAME_ROUTES)) {
    if (iframePrefetched.has(file)) continue
    iframePrefetched.add(file)
    const link = document.createElement('link')
    link.rel = 'prefetch'
    link.href = `./${file}`
    document.head.appendChild(link)
  }
}
const schedulePrefetch = () => {
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(prefetchLazyChunks, { timeout: 3000 })
  } else {
    setTimeout(prefetchLazyChunks, 1500)
  }
}

/* ---------- 定时调度：到点开始 / 到点结束（均只触发一次） ---------- */
const api = typeof window !== 'undefined' ? window.electronAPI : null

// 到点开始：唤回窗口并续播上次会话（列表 + 条目进度），播放器自带 autoplay
function startScheduledPlayback() {
  api?.showWindow?.()
  // 优先内存会话 → 上次收盘会话（带断点索引）→ 其它 frame 刚写入的列表
  if (!playerStore.playlist.length) {
    if (!restoreLastSession()) pullPlaylistFromStorage()
  }
  if (!playerStore.playlist.length) return // 从未播过：无内容可续，仅不执行播放
  if (route.path === '/recommend') playbackHandle.play?.() // 已在播放器页：直接继续播
  else router.push('/recommend')
}

// 定时到点且动作为“播完当前视频关机”时置真：等当前视频自然播完再直接关机
let endShutdownPending = false

// 当前视频自然播完 → 若在等待“播完关机”，直接执行关机
function onPlayerEnded() {
  if (!endShutdownPending) return
  endShutdownPending = false
  api?.shutdownSystem?.()
}

// 1 秒轮询：startAt / stopAt 到点各自消费一次，两者都耗尽即自动关闭开关（不隔天重复）
function timerTick() {
  if (!timer.enabled) return
  const now = Date.now()
  if (timer.startAt && now >= timer.startAt) {
    timer.startAt = 0
    startScheduledPlayback()
  }
  if (timer.stopAt && now >= timer.stopAt) {
    timer.stopAt = 0
    if (timer.afterStop === 'end-shutdown') {
      // 正在播放：不打断，等当前视频播完再直接关机；没有播放任务则立即关机
      if (playbackHandle.isPlaying?.()) endShutdownPending = true
      else api?.shutdownSystem?.()
    } else {
      playbackHandle.pause?.()
      if (timer.afterStop === 'close' || timer.afterStop === 'shutdown') openStopConfirm(timer.afterStop)
    }
  }
  if (!timer.startAt && !timer.stopAt) timer.enabled = false
}
let timerIv = null

/* ---------- 关闭程序/关机前的倒计时确认弹窗：用户可取消，倒计时结束自动执行 ---------- */
const STOP_COUNTDOWN_S = 30
const stopConfirm = ref(null) // { action: 'close' | 'shutdown', remain: 秒 }
let confirmIv = null

// 取消关机/关闭程序需验证「学生锁」密码；验证界面打开期间暂停倒计时
const LOCK_PASSWORD = '075627'
const lockOpen = ref(false)
const lockInput = ref('')
const lockErr = ref('')
const lockInputEl = ref(null)

function openStopConfirm(action) {
  api?.showWindow?.() // 托盘隐藏状态下先把窗口唤回，用户才能看到并取消
  clearInterval(confirmIv)
  lockOpen.value = false
  lockInput.value = ''
  lockErr.value = ''
  stopConfirm.value = { action, remain: STOP_COUNTDOWN_S }
  confirmIv = setInterval(() => {
    if (!stopConfirm.value || lockOpen.value) return
    stopConfirm.value.remain -= 1
    if (stopConfirm.value.remain <= 0) execStopAction()
  }, 1000)
}
function execStopAction() {
  clearInterval(confirmIv)
  lockOpen.value = false
  const action = stopConfirm.value?.action
  stopConfirm.value = null
  if (action === 'close') api?.quitApp?.()
  else if (action === 'shutdown') api?.shutdownSystem?.()
}
function cancelStopConfirm() {
  clearInterval(confirmIv)
  lockOpen.value = false
  stopConfirm.value = null // 仅取消动作，播放保持已暂停，可手动恢复
}
function requestCancel() {
  lockOpen.value = true
  lockInput.value = ''
  lockErr.value = ''
  nextTick(() => lockInputEl.value?.focus())
}
function backToCountdown() {
  lockOpen.value = false
  lockErr.value = ''
}
function confirmLock() {
  if (lockInput.value.trim() !== LOCK_PASSWORD) {
    lockErr.value = '密码错误'
    lockInput.value = ''
    nextTick(() => lockInputEl.value?.focus())
    return
  }
  cancelStopConfirm()
}

// 托盘模式开关同步主进程：启动即推送设置值，改动实时生效
watch(
  () => settings.trayMode,
  (on) => api?.setTrayMode?.(!!on),
  { immediate: true },
)

// 媒体键接管开关同步主进程（注册/注销全局硬件媒体键快捷键）
watch(
  () => settings.mediaKeys,
  (on) => api?.setMediaKeys?.(!!on),
  { immediate: true },
)

// 主进程下发的硬件媒体键事件 → 转发给当前挂载的播放器控制句柄（未挂载则忽略）
api?.onMediaKey?.((action) => {
  const h = playbackHandle
  switch (action) {
    case 'play-pause': h.toggle?.(); break
    case 'next': h.next?.(); break
    case 'prev': h.prev?.(); break
    case 'volume-up': h.volumeStep?.(0.05); break
    case 'volume-down': h.volumeStep?.(-0.05); break
    case 'mute': h.toggleMute?.(); break
    case 'stop': h.pause?.(); break
  }
})

// 拆分为 iframe 的路由路径
const IFRAME_ROUTES = { '/library': 'library.html', '/collection': 'collection.html', '/settings': 'settings.html', '/timer': 'timer.html' }
const iframeSrc = computed(() => {
  const file = IFRAME_ROUTES[route.path]
  return file ? `./${file}` : null
})
const iframeEl = ref(null)

// 监听 iframe 发来的导航消息 / IPC RPC 请求
function onIframeMessage(e) {
  if (e.data && e.data.__nav) {
    // 切页前把其它 frame 写入的播放列表/合集数据拉取进本地实例，
    // 目标页（尤其父窗口的 RecommendPage）挂载时即可读到，规避 storage 事件时序竞态
    pullPlaylistFromStorage()
    pullCollectionFromStorage()
    router.push(e.data.__nav)
  }
  // iframe 内的 electronAPI 调用 → 由父窗口的真实 API 执行后回传
  if (e.data && e.data.__ipc) {
    const { id, method, args } = e.data.__ipc
    const reply = (payload) => e.source?.postMessage(payload, '*')
    ;(async () => {
      try {
        const fn = api?.[method]
        const result = typeof fn === 'function' ? await fn(...(args || [])) : undefined
        reply({ __ipcRes: { id, result } })
      } catch (err) {
        reply({ __ipcRes: { id, error: String(err?.message || err) } })
      }
    })()
  }
}
onMounted(() => window.addEventListener('message', onIframeMessage))
onUnmounted(() => window.removeEventListener('message', onIframeMessage))

// 向当前 iframe 推送主题（iframe 为独立 document，需显式同步）
function pushThemeToFrame() {
  iframeEl.value?.contentWindow?.postMessage({ __theme: isDark.value }, '*')
}

// 播放器页（自带播放容器）不加灰底面板，其余页面内容统一装进面板
const isPlayer = computed(() => route.path === '/recommend')

// 路由默认主题：播放器页深色，其余页面浅色
const darkForRoute = (path) => path === '/recommend'
const isDark = ref(darkForRoute(route.path))

// 同步原生窗口控制按钮区配色；主题变化时一并推送给当前 iframe
function syncOverlay(dark) {
  window.electronAPI?.setWindowTheme?.(dark)
  if (iframeSrc.value) pushThemeToFrame()
}
watch(isDark, syncOverlay)

// 切换主题态并让颜色变化产生渐变；instant=true 时跳过渐变（进入播放器页用，避免黑视频与渐变背景错位突兀）
function applyTheme(dark, instant = false) {
  isDark.value = dark
  const root = document.documentElement
  if (!instant) root.classList.add('theme-transition')
  requestAnimationFrame(() => {
    if (dark) root.setAttribute('dark', 'true')
    else root.removeAttribute('dark')
    document.body.setAttribute('theme-mode', dark ? 'dark' : 'light')
  })
  if (!instant) setTimeout(() => root.classList.remove('theme-transition'), 350)
}

// 手动切换按钮：在当前基础上取反（离开/回到页面时会被路由默认主题重置）
function toggleTheme() {
  applyTheme(!isDark.value)
}

// 切换到不同页面时，套用该页面的默认主题（进入播放器页瞬间切换，避免渐变期黑视频与背景错位）
watch(
  () => route.path,
  (path) => {
    const want = darkForRoute(path)
    if (want !== isDark.value) applyTheme(want, want) // want=深色(进播放器)时 instant
  }
)

// 初始同步：确保 DOM 与原生按钮区配色和当前主题一致
onMounted(() => {
  const root = document.documentElement
  if (isDark.value) root.setAttribute('dark', 'true')
  else root.removeAttribute('dark')
  document.body.setAttribute('theme-mode', isDark.value ? 'dark' : 'light')
  syncOverlay(isDark.value)
  playbackHandle.onEnded = onPlayerEnded
  timerIv = setInterval(timerTick, 1000)
  timerTick()
  schedulePrefetch()
})
onUnmounted(() => {
  clearInterval(timerIv)
  clearInterval(confirmIv)
  if (playbackHandle.onEnded === onPlayerEnded) playbackHandle.onEnded = null
})
</script>

<style scoped>
/* 骨架：自绘标题栏（仅 Electron）+ 侧栏 72px + 内容区 */
.app-root {
  height: 100%;
  display: flex;
  flex-direction: column;
}

.shell {
  display: flex;
  flex-direction: row;
  flex: 1;
  min-height: 0;
  width: 100%;
  background: var(--color-bg-b0);
}

.main-col {
  flex-grow: 1;
  min-width: 0;
  position: relative;
  height: 100%;
}

.content {
  height: 100%;
  overflow-y: auto;
  padding-top: 4px;
}
.content.flush { padding-top: 0; }
/* iframe 页自带滚动，父容器不再滚，避免右侧出现双滚动条 */
.content.is-iframe { overflow: hidden; }

/* 定时结束动作确认弹窗 */
.stop-mask {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}
.stop-dialog {
  width: 340px;
  padding: 22px 24px;
  border-radius: 14px;
  background: var(--color-bg-b1);
  border: 1px solid var(--color-line-l3);
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.45);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.stop-title {
  font-size: 16px;
  font-weight: 700;
  color: var(--color-text-t0);
}
.stop-cancel {
  align-self: flex-end;
  margin-top: 6px;
  padding: 7px 18px;
  border-radius: 8px;
  font-size: 13px;
  color: var(--color-text-t0);
  background: var(--color-secondary-default);
  border: 1px solid var(--color-line-l3);
  transition: background 0.15s;
}
.stop-cancel:hover { background: var(--color-secondary-hover); }
/* 学生锁验证 */
.lock-form { display: flex; flex-direction: column; gap: 8px; }
.lock-desc { font-size: 13px; color: var(--color-text-t2, var(--color-text-t3)); }
.lock-input {
  width: 100%;
  height: 36px;
  padding: 0 12px;
  border-radius: 10px;
  font-size: 14px;
  letter-spacing: 2px;
  color: var(--color-text-t0);
  background: var(--color-bg-b2, var(--color-secondary-default));
  border: 1px solid var(--color-line-l3);
  outline: none;
}
.lock-input:focus { border-color: var(--color-primary); }
.lock-err { font-size: 12px; color: #ff4c13; }
.lock-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
.lock-actions .stop-cancel { align-self: auto; margin-top: 0; }
.lock-ok {
  padding: 7px 18px;
  border-radius: 8px;
  font-size: 13px;
  color: #fff;
  background: var(--color-primary);
  border: 1px solid var(--color-primary);
  transition: opacity 0.15s;
}
.lock-ok:hover { opacity: 0.88; }
/* 非播放器页：内容装进灰底圆角容器，边距对齐播放器容器（上/右/下 10~14px，左 0） */
.content.panel {
  height: calc(100% - 20px);
  margin: 10px 14px 10px 0;
  padding-top: 0;
  background: var(--color-panel-bg);
  border-radius: 12px;
}

/* iframe 页面填充整个内容区 */
.page-iframe {
  display: block; /* 去掉 inline 基线间隙，使 iframe 精确铺满父容器，不再撑出外层滚动条 */
  width: 100%;
  height: 100%;
  border: none;
  border-radius: 12px;
  background: transparent;
}
</style>

<style>
/* 路由切换淡入：out-in 保证旧页先淡出再新页淡入，避免两个播放器实例重叠 */
.page-fade-enter-active,
.page-fade-leave-active {
  transition: opacity 0.18s ease;
}
.page-fade-enter-from,
.page-fade-leave-to {
  opacity: 0;
}
</style>
