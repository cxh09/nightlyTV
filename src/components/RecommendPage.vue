<template>
  <div class="recommend-page" tabindex="0" ref="pageEl">
    <!-- 氛围光：双图层镜像主视频画面，重模糊投影到页面背景（仅深色模式且设置开启；云端同样生效，会额外拉流） -->
    <template v-if="isDark && settings.ambient">
      <video ref="elA" class="ambient" :src="urlA" :style="styleA" muted loop playsinline></video>
      <video ref="elB" class="ambient" :src="urlB" :style="styleB" muted loop playsinline></video>
    </template>

    <!-- ArtPlayer 挂载点 -->
    <div class="stage">
      <div ref="playerRef" class="player"></div>
      <!-- 初始加载失败占位：可重试，避免静默黑屏 -->
      <div v-if="loadFailed" class="load-fail">
        <div class="lf-text">视频加载失败：文件可能已被移动，或网络不可用</div>
        <button type="button" class="lf-retry" @click="initPlayer">重试</button>
      </div>
      <!-- 倍速选择菜单：锚在控制条倍速按钮上方 -->
      <div v-if="speedMenu.open" class="speed-menu" :style="speedMenu.style">
        <div class="speed-smart" :class="{ on: settings.rateMode === 'smart' }" @click="toggleSmart">
          <span>智能倍速</span>
          <SvgIcon class="help-btn" name="helpCircle" :size="16" :filled="false" @click.stop="openHelp" />
        </div>
        <div class="speed-divider"></div>
        <div
          v-for="r in RATES"
          :key="r"
          class="speed-opt"
          :class="{ on: settings.rateMode !== 'smart' && r === RATES[rateIdx] }"
          @click="chooseRate(r)"
        >{{ r }}x</div>
      </div>
    </div>

    <!-- 智能倍速说明：居中弹窗 -->
    <div v-if="helpOpen" class="help-mask" @click="closeHelp">
      <div class="help-card" @click.stop>
        <div class="help-title">什么是智能倍速？</div>
        <div class="help-desc">根据视频总时长自动选择合适倍速：</div>
        <ul class="help-list">
          <li><span>0–18 分钟</span><span>1x</span></li>
          <li><span>18–27 分钟</span><span>1.5x</span></li>
          <li><span>27–36 分钟</span><span>1x</span></li>
          <li><span>36–54 分钟</span><span>1.5x</span></li>
          <li><span>54 分钟以上</span><span>1.5x</span></li>
        </ul>
        <div class="help-note">手动选择固定档会关闭智能倍速</div>
        <button class="help-close" @click="closeHelp">知道了</button>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, reactive, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import Artplayer from 'artplayer'
import SvgIcon from './SvgIcon.vue'
import { playerStore, mediaUrl, saveSession, PLAYBACK_MEMORY_KEY } from '../data/playerStore'
import { settings } from '../data/settings'
import { playbackHandle } from '../data/timer'
import { recordPlayback, markWatched, historyMap, setHistoryThumb } from '../data/history'
import { captureFrame } from '../utils/thumb'

const props = defineProps({ isDark: Boolean })

const router = useRouter()
const index = ref(0)
const pageEl = ref(null)
const playerRef = ref(null)
let art = null

// 氛围光：双图层交叉淡入淡出，换片时颜色平滑过渡、不跟跳也不闪黑；强度由设置页控制（0-100）
const ambientOpacity = () => settings.ambientIntensity / 100
const AMBIENT_FADE = '1.4s ease'
const elA = ref(null)
const elB = ref(null)
const urlA = ref('')
const urlB = ref('')
const frontKey = ref('A') // 当前可见图层
const ambientOn = ref(false) // 是否已淡入（首帧挂载后触发）
const styleA = computed(() => ({
  opacity: ambientOn.value && frontKey.value === 'A' ? ambientOpacity() : 0,
  transition: `opacity ${AMBIENT_FADE}`,
}))
const styleB = computed(() => ({
  opacity: ambientOn.value && frontKey.value === 'B' ? ambientOpacity() : 0,
  transition: `opacity ${AMBIENT_FADE}`,
}))

const hasList = computed(() => playerStore.playlist.length > 0)
const total = computed(() => playerStore.playlist.length)
const currentItem = computed(() => playerStore.playlist[index.value])
const isCloud = computed(() => !!currentItem.value?.cloudKey)

// 当前播放地址：本地走 media 协议，云端按需预签名（仅切到该条时才取）
const api = typeof window !== 'undefined' ? window.electronAPI : null
const currentUrl = ref('')

async function resolveUrl() {
  const item = currentItem.value
  if (!item) return ''
  if (item.cloudKey) return (await api?.cloudSign(item.cloudKey)) || ''
  return mediaUrl(item.path)
}
async function refreshUrl() {
  currentUrl.value = await resolveUrl()
  return currentUrl.value
}

/* ---------- 播放记忆：以视频路径/云端 key 为 key 持久化断点与音量 ---------- */
const STORE_KEY = PLAYBACK_MEMORY_KEY

function loadMemory() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY)) || {}
  } catch {
    return {}
  }
}
const memory = loadMemory()
if (typeof memory.positions !== 'object' || !memory.positions) memory.positions = {}

const memKey = () => currentItem.value?.cloudKey || currentItem.value?.path || ''

// 从当前播放画面直接抓一帧小封面（本地 media 协议可读；云端跨域污染时抛异常返回 null）
function grabCurrentFrame() {
  const v = art?.video
  if (!v || !v.videoWidth || !v.videoHeight) return null
  try {
    const W = 160
    const H = 90
    const c = document.createElement('canvas')
    c.width = W
    c.height = H
    const ctx = c.getContext('2d')
    const s = Math.max(W / v.videoWidth, H / v.videoHeight)
    const w = v.videoWidth * s
    const h = v.videoHeight * s
    ctx.drawImage(v, (W - w) / 2, (H - h) / 2, w, h)
    return c.toDataURL('image/jpeg', 0.55)
  } catch {
    return null
  }
}

const thumbTried = new Set()
// 保存历史时补抓封面：已有则跳过；每个条目每会话只尝试一次，避免失败后反复重试
function ensureHistoryThumb(key, url) {
  if (!key || historyMap[key]?.thumb || thumbTried.has(key)) return
  const direct = grabCurrentFrame()
  if (direct) {
    thumbTried.add(key)
    setHistoryThumb(key, direct)
    return
  }
  if (!url) return
  thumbTried.add(key)
  captureFrame(url, 1, 160, 90, 0.55).then((t) => {
    if (t) setHistoryThumb(key, t)
  })
}

function saveMemory() {
  const v = art?.video
  const key = memKey()
  if (v && v.duration && key) {
    memory.positions[key] = v.currentTime
    memory.volume = v.volume
    memory.muted = v.muted
    // 观看历史：记录当前条目的断点/时长/是否看完（供历史页与库内角标）
    const it = currentItem.value
    recordPlayback({
      key,
      name: it?.name,
      cloudKey: it?.cloudKey || null,
      path: it?.path || null,
      pos: v.currentTime,
      duration: v.duration,
    })
    // 同一时刻把封面存进历史条目，历史列表可直接显示缩略图
    ensureHistoryThumb(key, currentUrl.value)
  }
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(memory))
  } catch {
    /* 存储满/隐私模式下忽略 */
  }
  saveSession(index.value) // 记录上次收盘的条目与位置，供下次启动直接续播
}

function restorePosition() {
  const v = art?.video
  if (!v || !v.duration) return
  const saved = settings.resume ? memory.positions[memKey()] : undefined
  if (saved > 1 && saved < v.duration - 2) {
    v.currentTime = saved
    const m = String(Math.floor(saved / 60)).padStart(2, '0')
    const s = String(Math.floor(saved % 60)).padStart(2, '0')
    art.notice.show = `已从上次位置继续播放 ${m}:${s}`
  }
}

// 只有可见层在播；隐藏层保持静止，省一份重模糊解码，避免可见层追不上帧
const frontEl = () => (frontKey.value === 'A' ? elA.value : elB.value)
const hiddenEl = () => (frontKey.value === 'A' ? elB.value : elA.value)

function syncAmbient() {
  const v = art?.video
  const f = frontEl()
  if (v && f && !f.seeking) f.currentTime = v.currentTime
}

// 播放/暂停/倍速只作用于可见层
function playAmbient() {
  if (art?.video?.paused) return
  frontEl()?.play?.()?.catch?.(() => {})
}
function pauseAmbient() {
  frontEl()?.pause?.()
  hiddenEl()?.pause?.()
}
function setAmbientRate(r) {
  const f = frontEl()
  if (f) f.playbackRate = r
}

// 切到新 url：先让隐藏图层加载好新封面，再交叉淡入淡出（避免闪黑/生硬）
function switchAmbient(url) {
  const backKey = frontKey.value === 'A' ? 'B' : 'A'
  const backEl = backKey === 'A' ? elA.value : elB.value
  const backUrl = backKey === 'A' ? urlA : urlB
  if (!backEl) {
    backUrl.value = url
    frontKey.value = backKey
    return
  }
  let flipped = false
  const doFlip = () => {
    if (flipped) return
    flipped = true
    backEl.removeEventListener('loadeddata', doFlip)
    backEl.currentTime = art?.video?.currentTime || 0
    const oldFront = backKey === 'A' ? elB.value : elA.value
    frontKey.value = backKey // 触发两图层 opacity 交叉过渡
    playAmbient()
    oldFront?.pause?.() // 旧可见层转为隐藏后暂停，不再消耗解码
  }
  backEl.addEventListener('loadeddata', doFlip, { once: true })
  backUrl.value = url
  setTimeout(doFlip, 700) // 兜底：url 未变或事件丢失时也能切换
}

/* ---------- 倍速控制：点击按钮弹出菜单（固定档 + 智能倍速） ---------- */
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]
// 初始档：手动→设默认档，不开/智能→先给 1x（智能在拿到时长后重算）
const initialRate = settings.rateMode === 'manual' ? settings.defaultRate : 1
const rateIdx = ref(Math.max(RATES.indexOf(initialRate), 0))
const speedMenu = reactive({ open: false, style: {} })
const helpOpen = ref(false) // 智能倍速说明弹窗
function openHelp() {
  speedMenu.open = false // 居中弹窗独立展示，先收起边缘菜单
  helpOpen.value = true
}
function closeHelp() {
  helpOpen.value = false
}

// 智能倍速档位：按视频总时长（分钟）自动选档
const SMART_RULES = [
  { max: 18, rate: 1 },
  { max: 27, rate: 1.5 },
  { max: 36, rate: 1 },
  { max: 54, rate: 1.5 },
  { max: Infinity, rate: 1.5 },
]
function smartRateFor(sec) {
  if (!sec || !isFinite(sec)) return 1
  const m = sec / 60
  return (SMART_RULES.find((r) => m < r.max) || SMART_RULES[0]).rate
}

function applyRate() {
  if (!art) return
  const r = RATES[rateIdx.value]
  art.video.playbackRate = r
  setAmbientRate(r) // 氛围光同速，避免频繁追帧
  const el = playerRef.value?.querySelector('.art-control-speed')
  if (el) el.innerHTML = `${r}x`
}

// 开启智能倍速时，按当前视频时长重算并应用档位
function applySmartRate() {
  const v = art?.video
  if (!v) return
  const i = RATES.indexOf(smartRateFor(v.duration))
  if (i >= 0) {
    rateIdx.value = i
    applyRate()
  }
}

function toggleSmart() {
  if (settings.rateMode === 'smart') {
    // 关掉智能 → 不开倍速（回到 1x）
    settings.rateMode = 'off'
    const i = RATES.indexOf(1)
    if (i >= 0) rateIdx.value = i
    applyRate()
  } else {
    settings.rateMode = 'smart'
    applySmartRate()
  }
}

// 弹出/收起菜单：不依赖回调参数，直接查按钮 DOM 定位到其正上方
function toggleSpeedMenu() {
  if (speedMenu.open) {
    speedMenu.open = false
    helpOpen.value = false
    return
  }
  // 菜单绝对定位在 .stage 内，以 stage 的 rect 为基准（含其内边距）
  const stage = playerRef.value?.parentElement?.getBoundingClientRect()
  const btn = playerRef.value?.querySelector('.art-control-speed')?.getBoundingClientRect()
  if (stage && btn) {
    speedMenu.style = {
      right: `${Math.round(stage.right - btn.right)}px`,
      bottom: `${Math.round(stage.bottom - btn.top + 8)}px`,
    }
  }
  helpOpen.value = false
  speedMenu.open = true
}

function chooseRate(r) {
  settings.rateMode = 'manual' // 选固定档→切手动，并同步为设置页的手动倍速档
  settings.defaultRate = r
  const i = RATES.indexOf(r)
  if (i >= 0 && i !== rateIdx.value) {
    rateIdx.value = i
    applyRate()
  }
  speedMenu.open = false
}

// 点菜单外部关闭（点倍速按钮自身由 toggleSpeedMenu 负责切换）
function onDocMousedown(e) {
  if (!speedMenu.open) return
  if (e.target.closest?.('.speed-menu') || e.target.closest?.('.art-control-speed')) return
  speedMenu.open = false
  helpOpen.value = false
}

function createPlayer() {
  art = new Artplayer({
    container: playerRef.value,
    url: currentUrl.value,
    volume: memory.volume ?? settings.defaultVolume / 100,
    // Electron 允许带声自动播放，默认不静音；浏览器受 autoplay 策略限制仍默认静音
    muted: memory.muted ?? !/Electron/i.test(navigator.userAgent),
    autoplay: true,
    loop: false,
    theme: '#fe2c55',
    // 只保留播放/暂停、进度、音量：关掉其余全部入口
    setting: false,
    screenshot: false,
    pip: false,
    fullscreen: false,
    fullscreenWeb: false,
    mini: false,
    contextmenu: [],
    hotkey: true, // 空格/回车 播放暂停，←→ 快进回退，↑↓ 音量
    controls: [
      {
        name: 'speed',
        html: `${RATES[rateIdx.value]}x`,
        tooltip: '播放速度',
        position: 'right',
        index: 0,
        click: () => toggleSpeedMenu(),
      },
    ],
  })

  art.on('video:loadedmetadata', () => {
    restorePosition()
    syncAmbient()
    // 重建/换源后：智能模式按新时长重算，否则保留当前固定档
    if (settings.rateMode === 'smart') {
      const i = RATES.indexOf(smartRateFor(art.video.duration))
      if (i >= 0) rateIdx.value = i
    }
    applyRate()
    playAmbient()
  })
  art.on('video:play', () => {
    playAmbient()
    playerStore.playing = true
  })
  art.on('video:pause', () => {
    pauseAmbient()
    playerStore.playing = false
    saveMemory() // 暂停即落盘，不丢进度
  })
  art.on('video:seeked', syncAmbient)
  // 播完：先标记当前条已看完；通知定时调度器；设置为“播放完结束”则直接结束播放
  art.on('video:ended', () => {
    markWatched(memKey())
    playbackHandle.onEnded?.()
    if (settings.pauseOnEnd) {
      playerStore.playing = false
      pauseAmbient()
      return
    }
    if (index.value < total.value - 1) {
      go(1)
    } else {
      art.video.currentTime = 0
      art.video.play().catch(() => {})
    }
  })
  // 氛围光偏差校正：仅可见层、seeking 中不重复触发、偏差≥1s 且每 2s 最多一次，
  // 避免重模糊层“seek 未完又被 seek”的连环跳帧（表现为柔光闪烁）；每 2s 节流保存记忆
  let lastSave = 0
  let lastAmbFix = 0
  art.on('video:timeupdate', () => {
    const v = art?.video
    if (!v) return
    const f = frontEl()
    if (
      !v.paused && f && !f.seeking &&
      Date.now() - lastAmbFix > 2000 &&
      Math.abs(f.currentTime - v.currentTime) > 1
    ) {
      f.currentTime = v.currentTime
      lastAmbFix = Date.now()
    }
    if (Date.now() - lastSave > 2000) {
      lastSave = Date.now()
      saveMemory()
    }
  })

  // 整页即播放器：ArtPlayer 只在点击播放器区域内时才维持键盘焦点（isFocus），
  // 点侧栏/倍速菜单后方向键就失效；这里建好即聚焦，配合 onPageClick 保持
  art.isFocus = true
}

async function go(step) {
  const next = Math.min(Math.max(index.value + step, 0), total.value - 1)
  if (next === index.value) return
  saveMemory() // 先记住当前条目当前位置
  const prev = index.value
  index.value = next
  // 本地/云端都重新解析当前 URL（云端才预签名）
  const url = await refreshUrl()
  // 取址失败：回退 index，保持画面与索引一致，避免"索引已前进却仍停在上一条"的静默错位
  if (!url) {
    index.value = prev
    if (art) art.notice.show = '该视频加载失败，已保留上一条'
  }
}

// 媒体库换片：URL 变化 → ArtPlayer 切源；氛围光双图层先加载新封面再交叉淡入淡出
watch(currentUrl, (url, oldUrl) => {
  if (!url) return // 预签名失败/空地址时保持当前源
  if (art && hasList.value) art.switchUrl(url)
  if (oldUrl) switchAmbient(url)
})

// 同路由下切换条目（如从观看历史弹窗点选新视频）：播放列表被替换时切到对应条目
watch(
  () => playerStore.playlist,
  async (list, oldList) => {
    if (!art || !list?.length) return
    const next = Math.min(playerStore.startIndex || 0, Math.max(list.length - 1, 0))
    playerStore.startIndex = 0
    const prevItem = oldList?.[index.value]
    const item = list[next]
    const sameItem =
      next === index.value &&
      prevItem && item &&
      (prevItem.cloudKey || prevItem.path) === (item.cloudKey || item.path)
    if (sameItem) return
    index.value = next
    loadFailed.value = false
    const url = await refreshUrl()
    if (!url) loadFailed.value = true
  },
)

// 同步当前播放标题到标题栏（供频谱与“正在播放”展示）
watch(
  currentItem,
  (it) => {
    playerStore.nowPlaying = it?.name || ''
  },
  { immediate: true },
)

function onKeydown(e) {
  if (e.key === 'Escape') speedMenu.open = false // Esc 收起倍速菜单
  // 避免页面级方向键滚动干扰播放器快捷键
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '].includes(e.key)) {
    if (e.target === document.body || e.target === pageEl.value) e.preventDefault()
  }
}

// 页面内任意点击都视为播放器获得焦点（window 冒泡晚于 ArtPlayer 的 document 处理，能覆盖其判定）
function onPageClick(e) {
  if (art && pageEl.value?.contains(e.target)) art.isFocus = true
}

// 浅色切回深色/氛围光重新开启时，氛围光重新挂载：同步时间与播放态
watch(
  () => props.isDark && settings.ambient,
  (on) => {
    if (on) {
      // 重新挂载：确保可见图层有源，同步进度后淡入
      nextTick(() => {
        const cur = currentUrl.value
        // 可见层保证有源；同时给隐藏层补上当前源，避免下次切素材时隐藏层为空
        if (!urlA.value) urlA.value = cur
        if (!urlB.value) urlB.value = cur
        syncAmbient()
        playAmbient()
        requestAnimationFrame(() => {
          ambientOn.value = true
        })
      })
    } else {
      ambientOn.value = false
    }
  }
)

// 初始加载失败占位（文件丢失/预签名失败），避免静默黑屏
const loadFailed = ref(false)

// 本地播放前先把文件路径登记进主进程 media 协议白名单
async function allowLocalMedia() {
  const paths = playerStore.playlist.map((i) => i.path).filter(Boolean)
  if (paths.length) await api?.allowMedia?.(paths)
}

async function initPlayer() {
  await allowLocalMedia()
  await refreshUrl() // 先解析出首条地址（云端才预签名）再建播放器
  if (!currentUrl.value) {
    loadFailed.value = true
    return
  }
  loadFailed.value = false
  urlA.value = currentUrl.value // 初始可见图层 A
  requestAnimationFrame(() => {
    ambientOn.value = true
  })
  createPlayer()
}

function onVisibility() {
  if (document.visibilityState === 'hidden') saveMemory()
}

onMounted(async () => {
  // 无播放会话（如从未播过）：不在播放器页停留，转去视频库
  if (!hasList.value) {
    router.replace('/library')
    return
  }
  index.value = Math.min(playerStore.startIndex || 0, Math.max(total.value - 1, 0))
  playerStore.startIndex = 0
  // 向定时调度器与媒体键暴露控制句柄
  playbackHandle.pause = () => art?.video.pause?.()
  playbackHandle.play = () => art?.video.play?.()?.catch?.(() => {})
  playbackHandle.toggle = () => {
    if (!art) return
    art.video.paused ? art.video.play().catch(() => {}) : art.video.pause()
  }
  playbackHandle.next = () => go(1)
  playbackHandle.prev = () => go(-1)
  playbackHandle.volumeStep = (delta) => {
    if (!art) return
    art.volume = Math.min(1, Math.max(0, Math.round((art.volume + delta) * 100) / 100))
  }
  playbackHandle.toggleMute = () => {
    if (art) art.muted = !art.muted
  }
  playbackHandle.isPlaying = () => !!art && !art.video.paused && !art.video.ended
  pageEl.value?.focus()
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('mousedown', onDocMousedown)
  window.addEventListener('click', onPageClick)
  // 关闭/隐藏窗口前落盘
  window.addEventListener('beforeunload', saveMemory)
  document.addEventListener('visibilitychange', onVisibility)
  await initPlayer()
})

onBeforeUnmount(() => {
  saveMemory()
  playbackHandle.pause = null
  playbackHandle.play = null
  playbackHandle.toggle = null
  playbackHandle.next = null
  playbackHandle.prev = null
  playbackHandle.volumeStep = null
  playbackHandle.toggleMute = null
  playbackHandle.isPlaying = null
  playerStore.nowPlaying = ''
  playerStore.playing = false
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('mousedown', onDocMousedown)
  window.removeEventListener('click', onPageClick)
  window.removeEventListener('beforeunload', saveMemory)
  document.removeEventListener('visibilitychange', onVisibility)
  art?.destroy(false)
  art = null
})
</script>

<style scoped>
/* 氛围光层：铺满视口，低强度柔光；透明度由内联样式控制淡入淡出 */
.ambient {
  position: fixed;
  inset: -18%;
  z-index: 0;
  width: 136%;
  height: 136%;
  object-fit: cover;
  filter: blur(140px) saturate(1.3);
  opacity: 0;
  pointer-events: none;
}
/* 降级：用户偏好减少动效时关闭氛围光（持续变化的模糊层属于动效） */
@media (prefers-reduced-motion: reduce) {
  .ambient { display: none !important; }
}

.recommend-page {
  position: relative;
  height: 100%;
  outline: none;
  overflow: hidden;
}

.stage {
  position: absolute;
  inset: 0;
  z-index: 1;
  /* 左边距去掉：侧栏已自带间隔 */
  padding: 10px 14px 10px 0;
}

/* 倍速档位菜单：深色浮层，叠在控制条上方 */
.speed-menu {
  position: absolute;
  z-index: 20;
  min-width: 84px;
  padding: 6px;
  border-radius: 10px;
  background: rgba(22, 24, 35, 0.92);
  box-shadow: 0 4px 24px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.speed-opt {
  padding: 7px 12px;
  border-radius: 7px;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.75);
  text-align: center;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.speed-opt:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
.speed-opt.on { color: var(--color-primary); font-weight: 600; }

/* 智能倍速开关行 */
.speed-menu { min-width: 132px; }
.speed-smart {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 12px;
  border-radius: 7px;
  font-size: 13px;
  color: rgba(255, 255, 255, 0.85);
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.speed-smart:hover { background: rgba(255, 255, 255, 0.08); }
.speed-smart.on { color: var(--color-primary); font-weight: 600; }
.help-btn { color: rgba(255, 255, 255, 0.55); cursor: pointer; flex-shrink: 0; }
.help-btn:hover { color: #fff; }

/* 智能倍速说明：居中弹窗 */
.help-mask {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.55);
}
.help-card {
  width: 300px;
  padding: 18px 20px;
  border-radius: 14px;
  background: #1c1d26;
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
  color: rgba(255, 255, 255, 0.8);
}
.help-title { font-size: 15px; font-weight: 700; color: #fff; margin-bottom: 8px; }
.help-desc { font-size: 13px; margin-bottom: 6px; }
.help-list { list-style: none; margin: 6px 0; padding: 0; display: flex; flex-direction: column; gap: 4px; font-size: 13px; }
.help-list li { display: flex; justify-content: space-between; }
.help-note { margin-top: 10px; color: rgba(255, 255, 255, 0.5); font-size: 12px; }
.help-close { margin-top: 14px; width: 100%; height: 36px; border-radius: 10px; background: var(--color-primary); color: #fff; font-size: 14px; }

.speed-divider { height: 1px; margin: 4px 2px; background: rgba(255, 255, 255, 0.12); }

.player {
  width: 100%;
  height: 100%;
  border-radius: 12px;
  overflow: hidden;
  background: #000;
}

/* 加载失败占位：盖住播放器区域 */
.load-fail {
  position: absolute;
  inset: 0;
  z-index: 5;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  border-radius: 12px;
  background: #000;
  color: rgba(255, 255, 255, 0.75);
  font-size: 14px;
}
.lf-retry {
  padding: 8px 22px;
  border-radius: 10px;
  background: var(--color-primary);
  color: #fff;
  font-size: 14px;
}
</style>
