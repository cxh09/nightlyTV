<template>
  <div class="history-page">
    <div class="head">
      <h2 class="page-title">观看历史<span v-if="items.length" class="count">{{ items.length }}</span></h2>
      <button v-if="items.length" class="btn ghost" @click="onClear">清空历史</button>
    </div>

    <div v-if="!items.length" class="empty">
      <p>还没有观看记录</p>
      <p class="sub">从视频库或合集播放视频后，这里会记下播放进度</p>
    </div>

    <ul v-else class="rows">
      <li v-for="h in items" :key="h.key" class="row" @click="resume(h)">
        <div class="thumb">
          <img v-if="h.thumb" class="thumb-img" :src="h.thumb" alt="" />
          <SvgIcon v-else name="play" :size="20" />
        </div>
        <div class="meta">
          <div class="name" :title="h.name">{{ h.name || '未命名视频' }}</div>
          <div class="sub">
            <span class="src">{{ h.cloudKey ? '云端' : '本地' }}</span>
            <span v-if="h.watched" class="tag done">已看完</span>
            <span v-else class="tag">看到 {{ fmt(h.pos) }} / {{ fmt(h.duration) }}</span>
            <span class="time">{{ ago(h.updatedAt) }}</span>
          </div>
          <div v-if="!h.watched && h.duration" class="bar">
            <span class="fill" :style="{ width: pct(h) + '%' }"></span>
          </div>
        </div>
        <button class="del" title="从历史移除" @click.stop="onRemove(h.key)">
          <SvgIcon name="close" :size="16" :filled="false" />
        </button>
      </li>
    </ul>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useRouter } from 'vue-router'
import SvgIcon from './SvgIcon.vue'
import { playerStore } from '../data/playerStore'
import { recentHistory, clearHistory, removeHistoryItem } from '../data/history'

const router = useRouter()
// 依赖响应式 historyMap：播放页写入后本页即时更新
const items = computed(() => recentHistory())

function fmt(sec) {
  sec = Math.max(0, Math.floor(sec || 0))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}
function pct(h) {
  return h.duration > 0 ? Math.min(100, Math.round((h.pos / h.duration) * 100)) : 0
}
function ago(ts) {
  if (!ts) return ''
  const d = Date.now() - ts
  const min = Math.floor(d / 60000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const day = Math.floor(hr / 24)
  if (day < 30) return `${day} 天前`
  return new Date(ts).toLocaleDateString()
}

// 单条续播：以该视频建临时播放列表，断点由播放记忆自动恢复
function resume(h) {
  playerStore.playlist = [{ name: h.name, path: h.path, cloudKey: h.cloudKey }]
  playerStore.startIndex = 0
  router.push('/recommend')
}
function onRemove(key) {
  removeHistoryItem(key)
}
function onClear() {
  clearHistory()
}
</script>

<style scoped>
.history-page { padding: 12px var(--jx-margin-gap) 40px; }

.head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 16px;
}
.page-title {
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
.btn {
  margin-left: auto;
  height: 32px;
  padding: 0 14px;
  border-radius: 12px;
  font-size: 13px;
  color: var(--color-text-t1);
  background: var(--color-secondary-default);
  transition: background 0.15s, color 0.15s;
}
.btn:hover { background: var(--color-secondary-hover); }
.btn.ghost { background: transparent; border: 1px solid var(--color-line-l3); }

.empty {
  padding: 80px 0;
  text-align: center;
  font-size: 15px;
  color: var(--color-text-t2);
}
.empty .sub { margin-top: 8px; font-size: 13px; color: var(--color-text-t4); }

.rows { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.row {
  display: flex;
  align-items: center;
  gap: 14px;
  padding: 10px 12px;
  border-radius: 12px;
  cursor: pointer;
  transition: background 0.15s;
}
.row:hover { background: var(--color-fill-hover); }

.thumb {
  position: relative;
  width: 56px;
  height: 34px;
  border-radius: 8px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #fff;
  background: linear-gradient(135deg, #2b2f3a, #1a1d24);
  overflow: hidden;
}
.thumb-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.meta { flex: 1; min-width: 0; }
.name {
  font-size: 14px;
  line-height: 20px;
  color: var(--color-text-t1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.sub {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 3px;
  font-size: 12px;
  color: var(--color-text-t3);
}
.src {
  padding: 1px 6px;
  border-radius: 6px;
  background: var(--color-secondary-default);
  color: var(--color-text-t2);
}
.tag.done { color: var(--color-primary); }
.time { margin-left: auto; }
.bar {
  margin-top: 6px;
  height: 3px;
  border-radius: 2px;
  background: var(--color-line-l1);
  overflow: hidden;
}
.fill {
  display: block;
  height: 100%;
  background: var(--color-primary);
}

.del {
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-t3);
  transition: background 0.15s, color 0.15s;
}
.del:hover { background: var(--color-fill-hover); color: var(--color-text-t0); }
</style>
