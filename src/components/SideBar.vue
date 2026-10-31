<template>
  <nav class="sidebar">
    <div class="nav-list">
      <router-link
        v-for="item in mainNav"
        :key="item.key"
        class="nav-item"
        :class="{ active: isActive(item) }"
        :to="item.path"
      >
        <span class="icon"><SvgIcon :name="item.icon" :size="24" /></span>
        <span class="label">{{ item.label }}</span>
      </router-link>
    </div>

    <div class="bottom-tools">
      <router-link class="tool" :class="{ active: route.path === '/history' }" to="/history" title="历史">
        <SvgIcon name="history" :size="22" :filled="false" />
      </router-link>
      <div class="timer-wrap" ref="timerWrap">
        <button ref="timerBtn" class="tool" :class="{ active: timerActive }" title="定时关闭" @click="togglePanel">
          <SvgIcon name="timer" :size="22" :filled="false" />
        </button>
        <div v-if="timerOpen" class="timer-panel" :style="panelStyle">
          <div class="tp-head">
            <span>定时关闭</span>
            <label class="tp-switch">
              <input type="checkbox" v-model="timer.enabled" />
              <span class="tp-knob"></span>
            </label>
          </div>
          <div class="tp-body" :class="{ off: !timer.enabled }">
            <div class="tp-cap">多少分钟后停止播放</div>
            <div class="tp-chips">
              <button
                v-for="m in TIMER_MINUTES"
                :key="m"
                type="button"
                class="tp-chip"
                :class="{ on: timer.enabled && timer.minutes === m }"
                @click="startCountdown(m)"
              >{{ m }}分</button>
            </div>
            <div class="tp-custom">
              <input
                type="number"
                v-model.number="customMin"
                min="1"
                max="1440"
                placeholder="自定义"
                title="1-1440 分钟"
                @keyup.enter="applyCustom"
              />
              <span class="tp-unit">分</span>
              <button type="button" class="tp-go" @click="applyCustom">开始</button>
            </div>
            <div v-if="timer.enabled && timer.endAt" class="tp-remain">剩余 {{ timerRemain }}</div>
            <div class="tp-sep"></div>
            <div class="tp-cap">停止播放后</div>
            <label class="tp-opt"><input type="radio" value="none" v-model="timer.afterStop" /><span>保持原样</span></label>
            <label class="tp-opt"><input type="radio" value="close" v-model="timer.afterStop" /><span>关闭程序</span></label>
            <label class="tp-opt"><input type="radio" value="shutdown" v-model="timer.afterStop" /><span>关机</span></label>
          </div>
          <router-link class="tp-more" to="/timer" @click="timerOpen = false">定时详情页</router-link>
        </div>
      </div>
      <router-link class="tool" :class="{ active: route.path === '/settings' }" to="/settings" title="设置">
        <SvgIcon name="settings" :size="22" :filled="false" />
      </router-link>
      <button class="tool" :title="isFullscreen ? '退出全屏' : '全屏'" @click="toggleFullscreen">
        <SvgIcon :name="isFullscreen ? 'minimize' : 'maximize'" :size="22" :filled="false" />
      </button>
      <button class="tool" :class="{ active: isDark }" title="深色/浅色模式" @click="$emit('toggle-theme')">
        <SvgIcon :name="isDark ? 'sun' : 'moon'" :size="22" :filled="false" />
      </button>
      <!-- 工具：独立窗口打开服务器配置工具页 -->
      <button class="tool" title="工具" @click="openTools">
        <SvgIcon name="wrench" :size="22" :filled="false" />
      </button>
    </div>
  </nav>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { useRoute } from 'vue-router'
import SvgIcon from './SvgIcon.vue'
import { timer, startCountdown } from '../data/timer'

defineProps({ isDark: Boolean })
defineEmits(['toggle-theme'])

const route = useRoute()

// 工具按钮：主进程新窗口打开"配置工具"（服务器 /tools）
function openTools() {
  window.electronAPI?.openToolsWindow?.()
}

// 定时关闭：倒计时分钟快捷选项 + 自定义时长
const TIMER_MINUTES = [10, 15, 20, 30]
const customMin = ref(null)
function applyCustom() {
  const m = Math.floor(Number(customMin.value))
  if (Number.isFinite(m) && m >= 1 && m <= 1440) startCountdown(m)
}
// 面板打开时每秒刷新"剩余"显示
const nowTick = ref(Date.now())
let tickIv = null
function timerRemainFn() {
  if (!timer.endAt) return ''
  const diff = Math.max(0, timer.endAt - nowTick.value)
  const m = Math.floor(diff / 60000)
  const s = Math.floor((diff % 60000) / 1000)
  return `${m}分${String(s).padStart(2, '0')}秒`
}
const timerRemain = computed(timerRemainFn)

// 定时面板：点击图标展开/收起，fixed 定位以脱离侧栏 overflow 裁切；点面板外关闭
const timerWrap = ref(null)
const timerBtn = ref(null)
const timerOpen = ref(false)
const panelStyle = ref({})
const timerActive = computed(() => timer.enabled)
watch(timerOpen, (open) => {
  clearInterval(tickIv)
  if (open) {
    nowTick.value = Date.now()
    tickIv = setInterval(() => (nowTick.value = Date.now()), 1000)
  }
})
function positionPanel() {
  const r = timerBtn.value?.getBoundingClientRect()
  if (r) panelStyle.value = { left: `${r.right + 8}px`, bottom: `${window.innerHeight - r.bottom}px` }
}
function togglePanel() {
  timerOpen.value = !timerOpen.value
  if (timerOpen.value) positionPanel()
}
function onDocDown(e) {
  if (timerOpen.value && timerWrap.value && !timerWrap.value.contains(e.target)) timerOpen.value = false
}

// 全屏切换（Web Fullscreen API，Electron 下同样生效）
const isFullscreen = ref(false)
function onFsChange() {
  isFullscreen.value = !!document.fullscreenElement
}
function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen()
  else document.documentElement.requestFullscreen().catch(() => {})
}
onMounted(() => {
  document.addEventListener('fullscreenchange', onFsChange)
  document.addEventListener('mousedown', onDocDown)
})
onBeforeUnmount(() => {
  document.removeEventListener('fullscreenchange', onFsChange)
  document.removeEventListener('mousedown', onDocDown)
  clearInterval(tickIv)
})

const isActive = (item) =>
  item.path ? route.path === item.path : false

const mainNav = [
  { key: 'player', label: '播放器', icon: 'tv', path: '/recommend' },
  { key: 'library', label: '视频库', icon: 'library', path: '/library' },
]
</script>

<style scoped>
.sidebar {
  position: relative;
  z-index: 2; /* 内容浮在氛围光层之上 */
  width: var(--navigation-width);
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
  flex-shrink: 0;
  background: transparent;
  padding-top: 10px;
  padding-bottom: 12px;
  overflow-y: auto;
  overflow-x: hidden;
  scrollbar-width: none;
  /* 侧栏禁止选中文字 */
  user-select: none;
  -webkit-user-select: none;
}
/* 链接禁止拖拽（router-link 渲染为 a[href]，默认会被拖出 URL 预览） */
.sidebar a {
  -webkit-user-drag: none;
  user-drag: none;
}
/* 定时面板里的数字输入框需要能选中/编辑，恢复可选 */
.timer-panel input {
  user-select: text;
  -webkit-user-select: text;
}
.sidebar::-webkit-scrollbar { display: none; }

.nav-list { display: flex; flex-direction: column; gap: 8px; }

.nav-item {
  width: 52px;
  height: 52px;
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  color: var(--color-text-t0);
  transition: background 0.15s;
}
.nav-item:hover { background: var(--color-fill-hover); }
.nav-item.active { background: var(--color-secondary-default); }
/* 浅色模式下选中项加深 */
:root:not([dark]) .nav-item.active { background: #E3E3E3; }
.nav-item .label { font-size: 12px; line-height: 16px; color: var(--color-text-t2); }
.nav-item.active .label { color: var(--color-text-t0); }

.bottom-tools {
  margin-top: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
}
.tool {
  position: relative;
  width: 40px;
  height: 40px;
  border-radius: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-t2);
  transition: background 0.15s, color 0.15s;
}
.tool:hover { background: var(--color-fill-hover); color: var(--color-text-t0); }
.tool.active { color: var(--color-primary); }

/* 定时面板：fixed 脱离侧栏裁切，锚在按钮右侧、底边对齐向上展开 */
.timer-wrap { display: flex; }
.timer-panel {
  position: fixed;
  z-index: 60;
  width: 216px;
  padding: 12px;
  border-radius: 12px;
  background: var(--color-bg-b1);
  border: 1px solid var(--color-line-l3);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tp-chips {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 6px;
}
.tp-chip {
  height: 30px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--color-text-t1);
  background: var(--color-bg-b2);
  border: 1px solid var(--color-line-l3);
  transition: background 0.15s, color 0.15s, border-color 0.15s;
}
.tp-chip:hover { background: var(--color-fill-hover); }
.tp-chip.on {
  color: #fff;
  background: var(--color-primary);
  border-color: var(--color-primary);
  font-weight: 600;
}
.tp-custom {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tp-custom input {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0 8px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--color-text-t0);
  background: var(--color-bg-b2);
  border: 1px solid var(--color-line-l3);
}
.tp-custom input:focus { outline: none; border-color: var(--color-primary); }
/* 隐藏 number 输入框的上下箭头 */
.tp-custom input::-webkit-outer-spin-button,
.tp-custom input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.tp-custom input[type='number'] { -moz-appearance: textfield; appearance: textfield; }
.tp-unit { font-size: 12px; color: var(--color-text-t3); }
.tp-go {
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--color-text-t0);
  background: var(--color-secondary-default);
  border: 1px solid var(--color-line-l3);
  transition: background 0.15s;
}
.tp-go:hover { background: var(--color-secondary-hover); }
.tp-remain {
  font-size: 12px;
  color: var(--color-primary);
  font-variant-numeric: tabular-nums;
}
.tp-sep { height: 1px; background: var(--color-line-l3); margin: 2px 0; }
.tp-cap { font-size: 12px; color: var(--color-text-t3); }
.tp-opt {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--color-text-t1);
  cursor: pointer;
}
.tp-opt input { accent-color: var(--color-primary); }
.tp-more {
  margin-top: 4px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 10px;
  font-size: 13px;
  color: var(--color-text-t1);
  background: var(--color-secondary-default);
  transition: background 0.15s, color 0.15s;
}
.tp-more:hover { background: var(--color-secondary-hover); }

.tp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 14px;
  font-weight: 600;
  color: var(--color-text-t0);
}
.tp-body { display: flex; flex-direction: column; gap: 8px; transition: opacity 0.2s; }
.tp-body.off { opacity: 0.45; pointer-events: none; }
.tp-switch { position: relative; display: inline-flex; width: 40px; height: 22px; flex-shrink: 0; cursor: pointer; }
.tp-switch input { position: absolute; opacity: 0; width: 100%; height: 100%; cursor: pointer; }
.tp-knob {
  width: 40px;
  height: 22px;
  border-radius: 11px;
  background: var(--color-line-l1);
  position: relative;
  transition: background 0.2s;
}
.tp-knob::after {
  content: '';
  position: absolute;
  top: 3px;
  left: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #fff;
  transition: transform 0.2s;
}
.tp-switch input:checked + .tp-knob { background: var(--color-primary); }
.tp-switch input:checked + .tp-knob::after { transform: translateX(18px); }
</style>
