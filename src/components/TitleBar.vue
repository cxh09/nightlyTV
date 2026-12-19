<template>
  <!-- Electron 内自绘标题栏：整条可拖拽，右侧 138px 留给原生窗口控制按钮 -->
  <div class="title-bar">
    <img class="logo" :src="logoSrc" alt="" />
    <span class="title">晚间新闻</span>
    <div v-if="playerStore.nowPlaying" class="now-playing" :class="{ paused: !playerStore.playing }">
      <span class="eq"><i></i><i></i><i></i></span>
      <span class="now">正在播放 · {{ playerStore.nowPlaying }}</span>
    </div>
    <div v-if="timerText" class="now-playing timer-tip">
      <SvgIcon name="timer" :size="14" :filled="false" />
      <span class="now">{{ timerText }}</span>
    </div>
    <div v-if="loading" class="now-playing is-loading">
      <span class="spinner"></span>
      <span class="now">资源预加载中…</span>
    </div>
  </div>
</template>

<script setup>
import { computed, ref, onMounted, onBeforeUnmount } from 'vue'
import { playerStore } from '../data/playerStore'
import { timer } from '../data/timer'
import SvgIcon from './SvgIcon.vue'

// 定时播放运行中时，在“正在播放”右侧展示时间胶囊：未到开始时间提示多久起播，之后提示多久停止
const ACTION_LABEL = { none: '', close: '并关闭程序', shutdown: '并关机', 'end-shutdown': '并播完当前视频关机' }
const nowTick = ref(Date.now())
let tickIv = null
onMounted(() => {
  tickIv = setInterval(() => (nowTick.value = Date.now()), 1000)
})
onBeforeUnmount(() => clearInterval(tickIv))

function fmt(sec) {
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return h > 0 ? `${h}小时${m}分${s}秒` : `${m}分${s}秒`
}
const timerText = computed(() => {
  if (!timer.enabled) return ''
  const now = nowTick.value
  // 定时开始尚未触发：还有多久自动起播
  if (timer.startAt && now < timer.startAt) {
    return `${fmt(Math.floor((timer.startAt - now) / 1000))}后开始播放`
  }
  if (!timer.stopAt) return ''
  const sec = Math.max(0, Math.floor((timer.stopAt - now) / 1000))
  return `${fmt(sec)}后停止播放${ACTION_LABEL[timer.afterStop] || ''}`
})

// 懒加载额外分片期间，由 App 传入 loading，在“正在播放”胶囊右侧显示“资源预加载中”胶囊
defineProps({ loading: { type: Boolean, default: false } })

// public/ 静态资源：运行时拼 URL，避开 Vite 编译期 import 解析
const logoSrc =
  typeof window !== 'undefined' && window.location.protocol === 'file:'
    ? new URL('logo.png', window.location.href).href
    : '/logo.png'
</script>

<style scoped>
.title-bar {
  height: var(--titlebar-height);
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  padding-left: 22px; /* logo 中心落在 36px，与侧栏图标同列 */
  background: var(--color-bg-b0);
  -webkit-app-region: drag; /* 拖拽移动窗口，双击最大化/还原 */
  user-select: none;
}
.logo {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  pointer-events: none;
  flex-shrink: 0;
  transform: translateY(5px); /* 与文字一起，从居中位置整体下移 5px */
}
.title {
  font-size: 14px;
  font-weight: 500;
  color: var(--color-text-t1);
  pointer-events: none;
  transform: translateY(5px); /* 与 logo 一起整体下移 5px */
}

/* "正在播放"胶囊：频谱 + 标题同处一个透明底色圆角框，紧排在标题文字右侧 */
.now-playing {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  margin-left: 12px;
  padding: 7px 18px;
  border-radius: 14px;
  background: var(--color-fill-hover);
  transform: translateY(5px);
  pointer-events: none;
  max-width: 46vw;
}

/* 简化版三柱频谱：播放时跳动，暂停时静止 */
.eq {
  display: inline-flex;
  align-items: flex-end;
  gap: 2px;
  height: 14px;
  flex-shrink: 0;
}
.eq i {
  width: 3px;
  height: 100%;
  border-radius: 1px;
  background: var(--color-primary);
  transform-origin: bottom;
  transition: transform 0.25s ease;
  animation: eq-bounce 0.9s ease-in-out infinite;
}
.eq i:nth-child(1) { animation-delay: -0.4s; }
.eq i:nth-child(2) { animation-delay: -0.2s; }
.eq i:nth-child(3) { animation-delay: 0s; }
/* 暂停：直接去掉动画(而非 play-state:paused)，让静态 scaleY 生效并平滑回落，避免停在随机高度 */
.now-playing.paused .eq i { animation: none; transform: scaleY(0.3); }
@keyframes eq-bounce {
  0%, 100% { transform: scaleY(0.3); }
  50% { transform: scaleY(1); }
}
/* 降级：偏好减少动效时频谱柱静止不振荡 */
@media (prefers-reduced-motion: reduce) {
  .eq i { animation: none; transform: scaleY(0.6); }
}

.now {
  min-width: 0;
  font-size: 14px;
  color: var(--color-text-t2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 定时提示胶囊：图标与文字统一次级色 */
.timer-tip { color: var(--color-text-t2); flex-shrink: 0; }

/* 预加载胶囊里的旋转小圈 */
.is-loading { flex-shrink: 0; }
.spinner {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  border-radius: 50%;
  border: 2px solid var(--color-primary);
  border-top-color: transparent;
  animation: tp-spin 0.7s linear infinite;
}
@keyframes tp-spin {
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .spinner { animation-duration: 2.4s; }
}
</style>
