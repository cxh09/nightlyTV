<template>
  <div class="about-page">
    <div class="brand">
      <img class="logo" :src="logoSrc" alt="" />
      <div class="pname">晚间新闻</div>
      <div class="ptag">本地/云端视频播放器</div>
    </div>

    <ul class="info-rows">
      <li><span class="k">应用版本</span><span class="v">{{ info.version || '—' }}</span></li>
      <li><span class="k">Electron</span><span class="v">{{ info.electron || '—' }}</span></li>
      <li><span class="k">Chromium</span><span class="v">{{ info.chrome || '—' }}</span></li>
      <li><span class="k">Node.js</span><span class="v">{{ info.node || '—' }}</span></li>
      <li><span class="k">运行平台</span><span class="v">{{ info.platform || '—' }}</span></li>
    </ul>

    <div class="tech">技术栈：Vue 3 · ArtPlayer · Electron · 腾讯云 COS</div>
    <div class="copy">© {{ year }} 晚间新闻 · 仅供个人本地使用</div>
  </div>
</template>

<script setup>
import { reactive, onMounted } from 'vue'

const api = typeof window !== 'undefined' ? window.electronAPI : null
const info = reactive({ version: '', electron: '', chrome: '', node: '', platform: '' })
const year = new Date().getFullYear()

// public/ 静态资源：运行时拼 URL，避开 Vite 编译期 import 解析
const logoSrc =
  typeof window !== 'undefined' && window.location.protocol === 'file:'
    ? new URL('logo.png', window.location.href).href
    : '/logo.png'

onMounted(async () => {
  const d = await api?.appInfo?.()
  if (d) Object.assign(info, d)
})
</script>

<style scoped>
.about-page {
  padding: 32px 28px 40px;
  max-width: 520px;
  margin: 0 auto;
  user-select: text;
}
.brand { display: flex; flex-direction: column; align-items: center; gap: 8px; }
.logo {
  width: 84px;
  height: 84px;
  border-radius: 20px;
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.18);
}
.pname { font-size: 22px; font-weight: 700; color: var(--color-text-t0); }
.ptag { font-size: 13px; color: var(--color-text-t3); }

.info-rows {
  list-style: none;
  margin: 28px 0 0;
  padding: 0;
  border-radius: 12px;
  overflow: hidden;
  background: var(--color-bg-b1);
  border: 1px solid var(--color-line-l3);
}
.info-rows li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  font-size: 14px;
}
.info-rows li + li { border-top: 1px solid var(--color-line-l3); }
.k { color: var(--color-text-t2); }
.v { color: var(--color-text-t0); font-variant-numeric: tabular-nums; }

.tech { margin-top: 20px; font-size: 12px; color: var(--color-text-t3); text-align: center; }
.copy { margin-top: 6px; font-size: 12px; color: var(--color-text-t4); text-align: center; }
</style>
