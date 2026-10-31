<template>
  <div class="library-page">
    <div class="toolbar">
      <div v-if="hasApi" class="mode-switch">
        <button class="seg" :class="{ active: !isCloud }" @click="setMode('local')">本地</button>
        <button class="seg" :class="{ active: isCloud }" @click="setMode('cloud')">云端</button>
      </div>
      <div class="crumb">
        <template v-if="isCloud">
          <span>云端 · {{ cloudLabel }}</span>
        </template>
        <template v-else>
          <SvgIcon name="folder" :size="16" :filled="false" />
          <span :title="root">{{ rootName || '未选择媒体库' }}</span>
        </template>
      </div>
      <template v-if="isCloud">
        <button class="btn" :disabled="!cloudReady" @click="openUpload">上传</button>
        <button class="btn ghost" :disabled="loading || !cloudReady" @click="scan">刷新</button>
      </template>
      <template v-else>
        <button class="btn" :disabled="!apiReady" @click="choose">
          {{ root ? '更换文件夹' : '选择文件夹' }}
        </button>
        <button v-if="root" class="btn ghost" :disabled="loading" @click="scan">重新扫描</button>
      </template>
    </div>

    <div v-if="!hasApi" class="empty">媒体库功能需在 Electron 桌面端中使用</div>
    <div v-else-if="!isCloud && !root" class="empty">
      <p>选择一个包含 mp4 视频的文件夹</p>
      <p class="sub">子文件夹会被识别为视频集，单独的 mp4 作为独立视频</p>
    </div>
    <div v-else-if="loading" class="empty">扫描中…</div>
    <div v-else-if="isEmpty" class="empty">{{ isCloud ? '云端没有视频' : '该文件夹下没有找到视频' }}</div>

    <div v-else class="sections">
      <section v-if="data.videos.length">
        <h3>独立视频</h3>
        <div class="grid">
          <div v-for="v in data.videos" :key="v.cloudKey || v.path" class="card" @click="play(v, data.videos)">
            <div class="cover">
              <img v-if="v.thumb" :src="v.thumb" :class="{ show: v.shown }" alt="" @load="v.shown = true" @error="v.thumb = null" />
              <span v-else class="ph"></span>
              <span v-if="progressFor(v)?.watched" class="watched-tag">已看完</span>
              <span v-else-if="progressFor(v)" class="progress-bar">
                <span class="progress-fill" :style="{ width: progressFor(v).pct + '%' }"></span>
              </span>
            </div>
            <div class="name" :title="v.name">{{ v.name }}</div>
          </div>
        </div>
      </section>

      <section v-for="c in data.collections" :key="cKey(c)">
        <h3>
          {{ c.name }}<span class="count">{{ c.videos.length }}</span>
          <button v-if="overflow(c)" type="button" class="view-all" @click="openCollection(c)">
            <span>查看合集</span>
            <span class="chev"></span>
          </button>
        </h3>
        <div class="grid">
          <div v-for="v in visibleVideos(c)" :key="v.cloudKey || v.path" class="card" @click="play(v, c.videos)">
            <div class="cover">
              <img v-if="v.thumb" :src="v.thumb" :class="{ show: v.shown }" alt="" @load="v.shown = true" @error="v.thumb = null" />
              <span v-else class="ph"></span>
              <span v-if="progressFor(v)?.watched" class="watched-tag">已看完</span>
              <span v-else-if="progressFor(v)" class="progress-bar">
                <span class="progress-fill" :style="{ width: progressFor(v).pct + '%' }"></span>
              </span>
            </div>
            <div class="name" :title="v.name">{{ v.name }}</div>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount, nextTick, watch } from 'vue'
import { useRouter } from 'vue-router'
import SvgIcon from './SvgIcon.vue'
import { playerStore, mediaUrl } from '../data/playerStore'
import { collectionStore } from '../data/collectionStore'
import { progressFor } from '../data/history'
import { captureFrame } from '../utils/thumb'

const ROOT_KEY = 'evening-news:library-root'
const MODE_KEY = 'evening-news:library-mode'
const api = typeof window !== 'undefined' ? window.electronAPI : null
const hasApi = !!api?.scanLibrary
const apiReady = hasApi
const cloudReady = !!api?.cloudScan

const router = useRouter()
const root = ref(localStorage.getItem(ROOT_KEY) || '')
const mode = ref(localStorage.getItem(MODE_KEY) === 'cloud' ? 'cloud' : 'local')
const data = ref({ videos: [], collections: [] })
const loading = ref(false)

const isCloud = computed(() => mode.value === 'cloud')
const cloudLabel = '媒体服务器'
const rootName = computed(() => (root.value ? root.value.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : ''))
const isEmpty = computed(() => !data.value.videos.length && !data.value.collections.length)
const allVideos = (d) => [...d.videos, ...d.collections.flatMap((c) => c.videos)]

function setMode(m) {
  if (mode.value === m) return
  mode.value = m
  localStorage.setItem(MODE_KEY, m)
  scan()
}

async function choose() {
  const dir = await api.chooseFolder()
  if (dir) {
    root.value = dir
    localStorage.setItem(ROOT_KEY, dir)
    await scan()
  }
}

function scan() {
  return isCloud.value ? scanCloud() : scanLocal()
}

// 云端上传：用独立 Electron 窗口打开媒体服务器管理台（主进程负责开窗）
function openUpload() {
  api?.openUploadWindow?.()
}

async function scanLocal() {
  if (!apiReady || !root.value) return
  loading.value = true
  try {
    const d = await api.scanLibrary(root.value)
    // 已有磁盘封面的直接上屏，缺的后台补
    for (const v of allVideos(d)) {
      if (v.thumb) v.thumb = mediaUrl(v.thumb)
    }
    // 媒体库根与视频路径登记进 media 协议白名单（封面 .player 在根目录下，随根放行）
    await api.allowMedia?.([d.path, ...allVideos(d).map((v) => v.path)])
    data.value = d
  } finally {
    loading.value = false
  }
  fillThumbs()
}

async function scanCloud() {
  if (!cloudReady) return
  loading.value = true
  try {
    const d = await api.cloudScan()
    data.value = d
    // 只预签名封面小图，视频等点击播放时再取（省流量）
    await Promise.all(
      allVideos(d).map(async (v) => {
        if (v.coverKey) v.thumb = await api.cloudSign(v.coverKey)
      }),
    )
  } finally {
    loading.value = false
  }
}

// 小并发抓帧→按相对路径原名回存 .player，下次扫描直接读图
let filling = false
async function fillThumbs() {
  if (filling) return
  filling = true
  try {
    const todo = allVideos(data.value).filter((v) => !v.thumb && v.coverRel)
    const POOL = 2
    const worker = async () => {
      for (let v = todo.shift(); v; v = todo.shift()) {
        const dataUrl = await captureFrame(mediaUrl(v.path))
        if (dataUrl) {
          const file = await api.saveThumb({ dir: root.value, rel: v.coverRel, dataUrl })
          if (file) v.thumb = mediaUrl(file)
        }
      }
    }
    await Promise.all(Array.from({ length: POOL }, worker))
  } finally {
    filling = false
  }
}

function play(video, list) {
  playerStore.playlist = isCloud.value
    ? list.map((v) => ({ name: v.name, cloudKey: v.cloudKey }))
    : list.map((v) => ({ name: v.name, path: v.path }))
  playerStore.startIndex = Math.max(list.indexOf(video), 0)
  router.push('/recommend')
}

/* ---------- 合集折叠：超过一横排默认只展示首行，点标题右侧"查看合集"进入详情页 ---------- */
// 网格为响应式 auto-fill，每行列数随宽度变化；运行时量一次真实列数，按列数切首行
const colsPerRow = ref(Infinity)
const cKey = (c) => c.path || c.name

function measureCols() {
  const el = document.querySelector('.library-page .grid')
  if (!el) return
  // auto-fill 会按容器宽度生成固定数量的轨道，与条目数无关，gridTemplateColumns 会列出全部轨道尺寸
  const n = getComputedStyle(el)
    .gridTemplateColumns.split(' ')
    .filter(Boolean).length
  if (n > 0) colsPerRow.value = n
}

const overflow = (c) => c.videos.length > colsPerRow.value
const visibleVideos = (c) => (overflow(c) ? c.videos.slice(0, colsPerRow.value) : c.videos)

// 把整个合集（含已解析的封面）写入共享 store，导航到详情页铺开展示
function openCollection(c) {
  collectionStore.name = c.name
  collectionStore.videos = c.videos
  collectionStore.isCloud = isCloud.value
  router.push('/collection')
}

watch(data, () => nextTick(measureCols))
onMounted(() => window.addEventListener('resize', measureCols))
onBeforeUnmount(() => window.removeEventListener('resize', measureCols))

onMounted(scan)
</script>

<style scoped>
.library-page { padding: 12px var(--jx-margin-gap) 40px; }

.toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 16px;
}
.mode-switch {
  display: flex;
  border: 1px solid var(--color-line-l3);
  border-radius: 12px;
  overflow: hidden;
  flex-shrink: 0;
}
.seg {
  height: 32px;
  padding: 0 14px;
  font-size: 13px;
  color: var(--color-text-t2);
  background: transparent;
  transition: background 0.15s, color 0.15s;
}
.seg.active {
  color: var(--color-text-t1);
  background: var(--color-secondary-default);
}
.crumb {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  color: var(--color-text-t1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.btn {
  height: 32px;
  padding: 0 14px;
  border-radius: 12px;
  font-size: 13px;
  color: var(--color-text-t1);
  background: var(--color-secondary-default);
  flex-shrink: 0;
  transition: background 0.15s, color 0.15s;
}
.btn:hover { background: var(--color-secondary-hover); }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.btn.ghost { background: transparent; border: 1px solid var(--color-line-l3); }

.empty {
  padding: 80px 0;
  text-align: center;
  font-size: 15px;
  color: var(--color-text-t2);
}
.empty .sub { margin-top: 8px; font-size: 13px; color: var(--color-text-t4); }

section { margin-bottom: 26px; }
h3 {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 16px;
  font-weight: 600;
  color: var(--color-text-t1);
  margin-bottom: 12px;
}
.count {
  font-size: 12px;
  font-weight: 400;
  color: var(--color-text-t3);
  padding: 1px 8px;
  border-radius: 8px;
  background: var(--color-secondary-default);
}

/* 合集标题右侧的"查看合集"入口：靠右对齐，带右向箭头 */
.view-all {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 10px;
  border-radius: 13px;
  font-size: 13px;
  font-weight: 400;
  color: var(--color-text-t2);
  background: var(--color-secondary-default);
  transition: background 0.15s, color 0.15s;
}
.view-all:hover { background: var(--color-secondary-hover); color: var(--color-text-t0); }
.chev {
  width: 6px;
  height: 6px;
  border-top: 1.5px solid currentColor;
  border-right: 1.5px solid currentColor;
  transform: rotate(45deg);
}

/* 封面网格：与精选页同一套布局常量 */
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  row-gap: var(--jx-card-row-gap);
  column-gap: var(--jx-card-column-gap);
}
.card { cursor: pointer; }
.cover {
  position: relative;
  width: 100%;
  padding-top: 56.25%; /* 16:9 */
  border-radius: 12px;
  overflow: hidden;
  background: var(--color-bg-b1);
}
.cover img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  opacity: 0;
  transform: scale(1.05);
  transition: opacity 0.6s ease, transform 1s ease;
}
.cover img.show {
  opacity: 1;
  transform: none;
}
/* 库内观看进度角标：已看完标签 + 续播进度条 */
.watched-tag {
  position: absolute;
  top: 8px;
  right: 8px;
  padding: 2px 8px;
  border-radius: 8px;
  font-size: 11px;
  color: #fff;
  background: rgba(0, 0, 0, 0.6);
  pointer-events: none;
}
.progress-bar {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 3px;
  background: rgba(255, 255, 255, 0.28);
}
.progress-fill {
  display: block;
  height: 100%;
  background: var(--color-primary);
}
.ph {
  position: absolute;
  inset: 0;
  background: linear-gradient(110deg, var(--color-bg-b1) 45%, var(--color-bg-b2) 60%, var(--color-bg-b1) 75%);
  background-size: 200% 100%;
  animation: shimmer 1.6s infinite linear;
}
@keyframes shimmer {
  to { background-position: -200% 0; }
}
/* 降级：偏好减少动效时封面骨架不再流动，图片不再缩放淡入 */
@media (prefers-reduced-motion: reduce) {
  .ph { animation: none; }
  .cover img { transition: none; }
}

.name {
  margin-top: 8px;
  font-size: 14px;
  line-height: 20px;
  color: var(--color-text-t1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
