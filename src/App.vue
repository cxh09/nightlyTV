<template>
  <div class="app-root">
    <TitleBar v-if="inElectron" :loading="chunkLoading" />
    <div class="shell">
      <SideBar :is-dark="isDark" @toggle-theme="toggleTheme" />
      <div class="main-col">
        <main class="content" :class="isPlayer ? 'flush' : 'panel'">
          <Transition name="page-fade" mode="out-in">
            <router-view :is-dark="isDark" />
          </Transition>
        </main>
      </div>
    </div>

    <!-- 定时结束动作确认弹窗：倒计时归零自动执行，可取消 -->
    <Transition name="page-fade">
      <div v-if="stopConfirm" class="stop-mask">
        <div class="stop-dialog">
          <div class="stop-title">定时播放结束，{{ stopConfirm.action === 'shutdown' ? '即将关机' : '即将关闭程序' }}</div>
          <button type="button" class="stop-cancel" @click="cancelStopConfirm">取消（{{ stopConfirm.remain }}s）</button>
        </div>
      </div>
    </Transition>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import SideBar from './components/SideBar.vue'
import TitleBar from './components/TitleBar.vue'
import { timer, playbackHandle, stopCountdown } from './data/timer'
import { settings } from './data/settings'

// 仅在 Electron 内显示自绘标题栏，普通浏览器保持原布局
const inElectron = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent)

const route = useRoute()
const router = useRouter()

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

/* ---------- 定时关闭调度：倒计时到点触发 ---------- */
const api = typeof window !== 'undefined' ? window.electronAPI : null
// 定时关闭：倒计时归零即触发（1 秒轮询，误差 ≤1s），触发后自动关闭开关
function timerTick() {
  if (!timer.enabled || !timer.endAt) return
  if (Date.now() >= timer.endAt) {
    stopCountdown()
    playbackHandle.pause?.()
    if (timer.afterStop === 'close' || timer.afterStop === 'shutdown') openStopConfirm(timer.afterStop)
  }
}
let timerIv = null

/* ---------- 关闭程序/关机前的倒计时确认弹窗：用户可取消，倒计时结束自动执行 ---------- */
const STOP_COUNTDOWN_S = 30
const stopConfirm = ref(null) // { action: 'close' | 'shutdown', remain: 秒 }
let confirmIv = null

function openStopConfirm(action) {
  api?.showWindow?.() // 托盘隐藏状态下先把窗口唤回，用户才能看到并取消
  clearInterval(confirmIv)
  stopConfirm.value = { action, remain: STOP_COUNTDOWN_S }
  confirmIv = setInterval(() => {
    if (!stopConfirm.value) return
    stopConfirm.value.remain -= 1
    if (stopConfirm.value.remain <= 0) execStopAction()
  }, 1000)
}
function execStopAction() {
  clearInterval(confirmIv)
  const action = stopConfirm.value?.action
  stopConfirm.value = null
  if (action === 'close') api?.quitApp?.()
  else if (action === 'shutdown') api?.shutdownSystem?.()
}
function cancelStopConfirm() {
  clearInterval(confirmIv)
  stopConfirm.value = null // 仅取消动作，播放保持已暂停，可手动恢复
}

// 托盘模式开关同步主进程：启动即推送设置值，改动实时生效
watch(
  () => settings.trayMode,
  (on) => api?.setTrayMode?.(!!on),
  { immediate: true },
)

// 播放器页（自带播放容器）不加灰底面板，其余页面内容统一装进面板
const isPlayer = computed(() => route.path === '/recommend')

// 路由默认主题：播放器页深色，其余页面浅色
const darkForRoute = (path) => path === '/recommend'
const isDark = ref(darkForRoute(route.path))

// 同步原生窗口控制按钮区配色
function syncOverlay(dark) {
  window.electronAPI?.setWindowTheme?.(dark)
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
  timerIv = setInterval(timerTick, 1000)
  timerTick()
})
onUnmounted(() => {
  clearInterval(timerIv)
  clearInterval(confirmIv)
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
/* 非播放器页：内容装进灰底圆角容器，边距对齐播放器容器（上/右/下 10~14px，左 0） */
.content.panel {
  height: calc(100% - 20px);
  margin: 10px 14px 10px 0;
  padding-top: 0;
  background: var(--color-panel-bg);
  border-radius: 12px;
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
