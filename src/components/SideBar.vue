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
      <!-- 弹层灰色遮罩：只铺内容区（避开顶部拖拽标题栏与左侧导航栏），点遮罩由全局 mousedown 收起 -->
      <div v-if="popPhase !== 'closed'" class="tp-mask"></div>
      <div class="hist-wrap" ref="histWrap">
        <button class="tool" :class="{ active: popOpen && popKind === 'history' }" title="观看历史" @click="togglePop('history')">
          <SvgIcon name="history" :size="22" :filled="false" />
        </button>
        <div v-if="popPhase === 'loading' && popKind === 'history'" class="tp-loading" role="status" aria-label="加载中"></div>
        <div v-if="popOpen && popKind === 'history'" class="pop-panel history-panel">
          <HistoryPage />
        </div>
      </div>
      <div class="timer-wrap" ref="timerWrap">
        <button class="tool" :class="{ active: timerActive }" title="定时播放" @click="togglePop('timer')">
          <SvgIcon name="timer" :size="22" :filled="false" />
        </button>
        <!-- 过渡期：居中转个小圈，0.5s 后换成面板 -->
        <div v-if="popPhase === 'loading' && popKind === 'timer'" class="tp-loading" role="status" aria-label="加载中"></div>
        <div v-if="popOpen && popKind === 'timer'" class="pop-panel timer-panel">
          <div class="tp-head">
            <span>定时播放</span>
            <label class="tp-switch">
              <input type="checkbox" v-model="timer.enabled" />
              <span class="tp-knob"></span>
            </label>
          </div>
          <div class="tp-body" :class="{ off: !timer.enabled }">
            <!-- 定时方式：固定时刻 / 相对延时 / 快捷倒计时 -->
            <div class="tp-modes">
              <button
                v-for="m in TIMER_MODES"
                :key="m.value"
                type="button"
                class="tp-chip sm"
                :class="{ on: timer.mode === m.value }"
                @click="setMode(m.value)"
              >{{ m.label }}</button>
            </div>

            <template v-if="timer.mode === 'clock'">
              <div class="tp-cap">什么时候开始 / 结束播放</div>
              <div class="tp-times">
                <input type="time" v-model="clockStart" @change="applyClockNow" />
                <span class="tp-arrow">→</span>
                <input type="time" v-model="clockStop" @change="applyClockNow" />
              </div>
              <div class="tp-hint">结束早于开始算作次日；到点各触发一次</div>
            </template>

            <template v-else-if="timer.mode === 'delay'">
              <div class="tp-cap">延时开始，播够自动结束</div>
              <div class="tp-times">
                <input type="number" v-model.number="delayMin" min="0" max="1440" @change="applyDelayNow" />
                <span class="tp-unit">分后开始</span>
                <input type="number" v-model.number="playMin" min="1" max="1440" @change="applyDelayNow" />
                <span class="tp-unit">分结束</span>
              </div>
            </template>

            <template v-else>
              <div class="tp-cap">多少分钟后停止播放</div>
              <div class="tp-modes">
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
            </template>

            <div v-if="timer.enabled" class="tp-remain">{{ summary }}</div>
            <div class="tp-sep"></div>
            <div class="tp-cap">停止播放后</div>
            <label class="tp-opt"><input type="radio" value="none" v-model="timer.afterStop" /><span>保持原样</span></label>
            <label class="tp-opt"><input type="radio" value="close" v-model="timer.afterStop" /><span>关闭程序</span></label>
            <label class="tp-opt"><input type="radio" value="shutdown" v-model="timer.afterStop" /><span>关机</span></label>
            <label class="tp-opt"><input type="radio" value="end-shutdown" v-model="timer.afterStop" /><span>播完当前视频关机</span></label>
          </div>
          <div v-if="timer.enabled" class="tp-note">需保持程序运行（可开启托盘）</div>
          <router-link class="tp-more" to="/timer" @click="closePop">定时详情页</router-link>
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
      <!-- 工具：居中弹窗展示工具列表 -->
      <div class="tools-wrap" ref="toolsWrap">
        <button class="tool" :class="{ active: popOpen && popKind === 'tools' }" title="工具" @click="togglePop('tools')">
          <SvgIcon name="menu" :size="22" :filled="false" />
        </button>
        <div v-if="popPhase === 'loading' && popKind === 'tools'" class="tp-loading" role="status" aria-label="加载中"></div>
        <div v-if="popOpen && popKind === 'tools'" class="pop-panel tools-panel">
          <div class="tl-head">
            <h2 class="tl-title">工具箱<span class="tl-count">{{ TOOL_ITEMS.length }}</span></h2>
          </div>
          <div class="tl-list">
            <button v-for="t in TOOL_ITEMS" :key="t.key" type="button" class="tl-item" @click="openTool(t.key)">
              <span class="tl-ico"><SvgIcon :name="t.icon" :size="21" :filled="false" /></span>
              <span class="tl-meta">
                <span class="tl-name">{{ t.name }}<span class="tl-badge">{{ t.badge }}</span></span>
                <span class="tl-desc">{{ t.desc }}</span>
              </span>
              <span class="tl-arrow">{{ t.arrow }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </nav>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { useRoute } from 'vue-router'
import SvgIcon from './SvgIcon.vue'
import HistoryPage from './HistoryPage.vue'
import { timer, startCountdown, applyClock, applyDelay, timerSummary } from '../data/timer'
import { playerStore } from '../data/playerStore'

defineProps({ isDark: Boolean })
defineEmits(['toggle-theme'])

const route = useRoute()

// 工具列表（本地渲染，对应服务器 /tools 页的几个入口）
const TOOL_ITEMS = [
  { key: 'probe', name: '链路对比探针', badge: '网络', desc: '六路径测速与延迟，定位限速层级', icon: 'toolProbe', arrow: '→' },
  { key: 'media', name: '媒体库', badge: '存储', desc: '上传预览与管理媒体文件', icon: 'toolStorage', arrow: '→' },
]
function openTool(key) {
  closePop()
  const api = window.electronAPI
  if (key === 'probe') {
    if (api?.openProbeWindow) api.openProbeWindow()
    else window.open('/probe', '_blank')
  } else if (key === 'media') {
    if (api?.openUploadWindow) api.openUploadWindow()
    else window.open('/', '_blank')
  }
}

// 定时播放：三种方式——固定时刻 / 相对延时 / 快捷倒计时（都只触发一次）
const TIMER_MODES = [
  { value: 'clock', label: '时刻' },
  { value: 'delay', label: '延时' },
  { value: 'countdown', label: '倒计时' },
]
const TIMER_MINUTES = [10, 15, 20, 30]
const customMin = ref(null)
function applyCustom() {
  const m = Math.floor(Number(customMin.value))
  if (Number.isFinite(m) && m >= 1 && m <= 1440) startCountdown(m)
}

// 输入框绑定本地 ref，改动即折算成绝对时间戳生效
const clockStart = ref(timer.clockStart)
const clockStop = ref(timer.clockStop)
const delayMin = ref(timer.delayMin)
const playMin = ref(timer.playMin)
function applyClockNow() {
  applyClock(clockStart.value, clockStop.value)
}
function applyDelayNow() {
  applyDelay(delayMin.value, playMin.value)
}
// 切模式即按该模式现有参数生效一次
function setMode(m) {
  if (timer.mode === m) return
  timer.mode = m
  if (m === 'clock') applyClockNow()
  else if (m === 'delay') applyDelayNow()
  else startCountdown(timer.minutes || 30)
}
// 定时页（子 iframe）改动会经 linkStorage 同步过来，回写到输入框
watch(
  () => [timer.clockStart, timer.clockStop, timer.delayMin, timer.playMin],
  ([cs, cp, dm, pm]) => {
    clockStart.value = cs
    clockStop.value = cp
    delayMin.value = dm
    playMin.value = pm
  },
)

// 面板展开时每秒刷新“剩余”等实时摘要（tick 由下方 timerPhase 监听驱动）
const nowTick = ref(Date.now())
let tickIv = null
const summary = computed(() => timerSummary(nowTick.value))

// 侧栏弹层（观看历史 / 定时播放）共用一套分阶段状态：点图标先出遮罩 + 居中 loading，0.5s 后展开面板
const timerWrap = ref(null)
const histWrap = ref(null)
const toolsWrap = ref(null)
const popPhase = ref('closed') // closed 收起 | loading 遮罩+加载中 | open 面板已展开
const popKind = ref(null) // 'history' | 'timer'
const popOpen = computed(() => popPhase.value === 'open')
const timerActive = computed(() => timer.enabled)
const LOADING_DELAY_MS = 500
let openTimer = null

function openPop(kind) {
  clearTimeout(openTimer)
  popKind.value = kind
  popPhase.value = 'loading'
  openTimer = setTimeout(() => {
    nowTick.value = Date.now()
    popPhase.value = 'open'
  }, LOADING_DELAY_MS)
}
function closePop() {
  clearTimeout(openTimer)
  popPhase.value = 'closed'
}
// 同一图标：开→关 / 关→开；另一图标：直接切过去
function togglePop(kind) {
  if (popKind.value === kind && popPhase.value !== 'closed') closePop()
  else openPop(kind)
}
// 定时面板展开期间每秒刷新“剩余”等实时摘要
watch(popPhase, (phase) => {
  clearInterval(tickIv)
  if (phase === 'open' && popKind.value === 'timer') tickIv = setInterval(() => (nowTick.value = Date.now()), 1000)
})
// 切页（历史续播进播放器、定时详情页等）后自动收起弹层
watch(() => route.path, closePop)
// 同页从观看历史点选条目（播放列表被替换）时也收起历史弹层
watch(() => playerStore.playlist, () => {
  if (popKind.value === 'history') closePop()
})
// 点弹层内部（含所属按钮）不关闭；其余区域与遮罩一律收起
function onDocDown(e) {
  if (popPhase.value === 'closed') return
  if (timerWrap.value?.contains(e.target) || histWrap.value?.contains(e.target) || toolsWrap.value?.contains(e.target)) return
  closePop()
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
  clearTimeout(openTimer)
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

/* 定时面板遮罩：灰色半透明，覆盖内容区（避开 40px 可拖拽标题栏与 72px 导航栏） */
.tp-mask {
  position: fixed;
  left: var(--navigation-width);
  right: 0;
  top: var(--titlebar-height);
  bottom: 0;
  z-index: 55;
  background: rgba(0, 0, 0, 0.45);
}
/* 浅色模式下同样背景压深一点更聚焦，但比深色温和 */
:root:not([dark]) .tp-mask { background: rgba(0, 0, 0, 0.28); }

/* 过渡期 loading：与工具窗标题栏同款弧圈（主色整圈 + 顶部透明缺口），居中旋转 */
.tp-loading {
  position: fixed;
  left: 50%;
  top: 50%;
  z-index: 60;
  width: 22px;
  height: 22px;
  margin: -11px 0 0 -11px;
  border-radius: 50%;
  border: 2px solid var(--color-primary);
  border-top-color: transparent;
  animation: tp-spin 0.7s linear infinite;
}
@keyframes tp-spin {
  to { transform: rotate(360deg); }
}
/* 降级：偏好减少动效时转慢，不直接去掉动画 */
@media (prefers-reduced-motion: reduce) {
  .tp-loading { animation-duration: 2.4s; }
  .timer-panel { animation: none; }
}

/* 侧栏弹层通用：fixed 脱离侧栏裁切，全屏居中弹出 */
.timer-wrap,
.hist-wrap,
.tools-wrap { display: flex; }
.pop-panel {
  position: fixed;
  z-index: 60;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  padding: 14px;
  border-radius: 14px;
  background: var(--color-bg-b1);
  border: 1px solid var(--color-line-l3);
  box-shadow: 0 16px 48px rgba(0, 0, 0, 0.36);
  animation: tp-pop 0.18s ease-out;
}
/* 定时面板：窄卡片，字段纵向堆叠 */
.timer-panel {
  width: 240px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
/* 观看历史：大号居中窗口，记录多时窗口内部滚动 */
.history-panel {
  width: min(620px, calc(100vw - 160px));
  max-height: min(680px, calc(100vh - 120px));
  padding: 16px 18px;
  overflow-y: auto;
  scrollbar-width: thin;
}
/* 嵌入弹层时去掉页级外边距，由窗口内边距控制 */
.history-panel :deep(.history-page) { padding: 0; }
/* loading → 面板：轻微缩放淡入，衔接不生硬 */
@keyframes tp-pop {
  from {
    opacity: 0;
    transform: translate(-50%, -50%) scale(0.96);
  }
  to {
    opacity: 1;
    transform: translate(-50%, -50%) scale(1);
  }
}
.tp-modes {
  display: flex;
  gap: 6px;
}
.tp-chip {
  flex: 1;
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
/* 时刻 / 延时 输入行 */
.tp-times {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tp-times input {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0 6px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--color-text-t0);
  background: var(--color-bg-b2);
  border: 1px solid var(--color-line-l3);
}
.tp-times input:focus { outline: none; border-color: var(--color-primary); }
.tp-times input::-webkit-outer-spin-button,
.tp-times input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.tp-times input[type='number'] { -moz-appearance: textfield; appearance: textfield; }
.tp-arrow { font-size: 12px; color: var(--color-text-t3); }
.tp-hint {
  font-size: 11px;
  line-height: 15px;
  color: var(--color-text-t4);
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
.tp-note {
  font-size: 11px;
  text-align: center;
  color: var(--color-text-t4);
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

/* 工具箱弹窗：尺寸/留白/标题/列表行与观看历史面板保持一致 */
.tools-panel {
  width: min(620px, calc(100vw - 160px));
  max-height: min(680px, calc(100vh - 120px));
  padding: 16px 18px;
  overflow-y: auto;
  scrollbar-width: thin;
  display: flex;
  flex-direction: column;
}
.tl-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 16px;
}
.tl-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 18px;
  font-weight: 600;
  color: var(--color-text-t1);
  margin: 0;
}
.tl-count {
  font-size: 12px;
  font-weight: 400;
  color: var(--color-text-t3);
  padding: 1px 8px;
  border-radius: 8px;
  background: var(--color-secondary-default);
}
.tl-list { display: flex; flex-direction: column; gap: 4px; }
.tl-item {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 10px 12px;
  border-radius: 12px;
  text-align: left;
  color: var(--color-text-t1);
  background: transparent;
  border: none;
  transition: background 0.15s;
}
.tl-item:hover { background: var(--color-fill-hover); }
.tl-ico {
  flex: 0 0 56px;
  width: 56px;
  height: 34px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
}
.tl-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
.tl-name {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  line-height: 20px;
  color: var(--color-text-t1);
}
.tl-badge {
  font-size: 12px;
  font-weight: 400;
  color: var(--color-text-t3);
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--color-secondary-default);
}
.tl-desc {
  font-size: 12px;
  color: var(--color-text-t3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tl-arrow {
  flex-shrink: 0;
  width: 28px;
  text-align: center;
  color: var(--color-text-t3);
  font-size: 16px;
  transition: color 0.15s;
}
.tl-item:hover .tl-arrow { color: var(--color-text-t0); }
</style>
