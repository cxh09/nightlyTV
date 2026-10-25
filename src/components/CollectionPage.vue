<template>
  <div class="collection-page">
    <div class="head">
      <button type="button" class="back" @click="goBack">
        <span class="arrow"></span>
        <span>返回</span>
      </button>
      <h2 class="title">{{ collectionStore.name }}<span class="count">{{ videos.length }}</span></h2>
    </div>

    <div v-if="!videos.length" class="empty">合集为空或已失效</div>
    <div v-else class="grid">
      <div v-for="v in videos" :key="v.cloudKey || v.path" class="card" @click="play(v)">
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
  </div>
</template>

<script setup>
import { computed, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { playerStore } from '../data/playerStore'
import { collectionStore } from '../data/collectionStore'
import { progressFor } from '../data/history'

const router = useRouter()
const videos = computed(() => collectionStore.videos)

// 点卡片：用整个合集建播放列表（与视频库进入合集的行为一致）
function play(video) {
  playerStore.playlist = collectionStore.isCloud
    ? videos.value.map((v) => ({ name: v.name, cloudKey: v.cloudKey }))
    : videos.value.map((v) => ({ name: v.name, path: v.path }))
  playerStore.startIndex = Math.max(videos.value.indexOf(video), 0)
  router.push('/recommend')
}

function goBack() {
  router.push('/library')
}

// 直达/刷新时 store 为空：回视频库重新进入，避免空白页
onMounted(() => {
  if (!collectionStore.videos.length) router.replace('/library')
})
</script>

<style scoped>
.collection-page { padding: 12px var(--jx-margin-gap) 40px; }

.head {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 16px;
}
.back {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px 0 10px;
  border-radius: 12px;
  font-size: 13px;
  color: var(--color-text-t1);
  background: var(--color-secondary-default);
  flex-shrink: 0;
  transition: background 0.15s, color 0.15s;
}
.back:hover { background: var(--color-secondary-hover); }
.arrow {
  width: 7px;
  height: 7px;
  border-left: 1.5px solid currentColor;
  border-bottom: 1.5px solid currentColor;
  transform: rotate(45deg);
}
.title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 18px;
  font-weight: 600;
  color: var(--color-text-t1);
}
.count {
  font-size: 12px;
  font-weight: 400;
  color: var(--color-text-t3);
  padding: 1px 8px;
  border-radius: 8px;
  background: var(--color-secondary-default);
}

.empty {
  padding: 80px 0;
  text-align: center;
  font-size: 15px;
  color: var(--color-text-t2);
}

/* 封面网格：与视频库同一套布局常量 */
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
.cover img.show { opacity: 1; transform: none; }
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
@keyframes shimmer { to { background-position: -200% 0; } }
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
