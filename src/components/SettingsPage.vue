<template>
  <div class="settings-page">
    <h2 class="page-title">设置</h2>

    <section>
      <h3>播放</h3>
      <div class="row">
        <div class="info">
          <div class="name">断点续播</div>
          <div class="desc">打开视频时自动从上次播放位置继续</div>
        </div>
        <label class="switch">
          <input type="checkbox" v-model="settings.resume" />
          <span class="track"></span>
        </label>
      </div>
      <div class="row">
        <div class="info">
          <div class="name">倍速模式</div>
          <div class="desc">决定视频播放时采用的倍速方式</div>
        </div>
        <div class="seg-group">
          <button
            v-for="m in RATE_MODES"
            :key="m.value"
            class="seg"
            :class="{ active: settings.rateMode === m.value }"
            @click="settings.rateMode = m.value"
          >{{ m.label }}</button>
        </div>
      </div>
      <div v-if="settings.rateMode === 'manual'" class="row">
        <div class="info">
          <div class="name">手动倍速档</div>
          <div class="desc">所有视频都以该固定倍速播放</div>
        </div>
        <div class="seg-group">
          <button
            v-for="r in RATES"
            :key="r"
            class="seg"
            :class="{ active: settings.defaultRate === r }"
            @click="settings.defaultRate = r"
          >{{ r }}x</button>
        </div>
      </div>
      <div v-else-if="settings.rateMode === 'smart'" class="row">
        <div class="info">
          <div class="name">智能倍速规则</div>
          <div class="desc">按视频总时长自动选档：0–18 分钟 1x · 18–27 分钟 1.5x · 27–36 分钟 1x · 36–54 分钟 1.5x · 54 分钟以上 1.5x</div>
        </div>
      </div>
      <div class="row">
        <div class="info">
          <div class="name">默认音量</div>
          <div class="desc">首次播放使用的音量，播放中的调节仍会记忆</div>
        </div>
        <div class="slider-wrap">
          <input type="range" min="0" max="100" step="5" v-model.number="settings.defaultVolume" />
          <span class="value">{{ settings.defaultVolume }}%</span>
        </div>
      </div>
      <div class="row">
        <div class="info">
          <div class="name">媒体键接管</div>
          <div class="desc">全局接管键盘播放/暂停、上一首/下一首、音量与静音键；接管后音量键控制播放器而非系统主音量，关掉本开关即交还系统</div>
        </div>
        <label class="switch">
          <input type="checkbox" v-model="settings.mediaKeys" />
          <span class="track"></span>
        </label>
      </div>
    </section>

    <section>
      <h3>播放记录</h3>
      <div class="row">
        <div class="info">
          <div class="name">上次播放</div>
          <div class="desc">{{ recordDesc }}</div>
        </div>
        <button class="btn-clear" :disabled="!hasRecord" @click="clearRecord">清除记录</button>
      </div>
      <div class="row">
        <div class="info">
          <div class="name">观看历史</div>
          <div class="desc">已记录 {{ historyCount }} 个视频的观看进度，在侧栏“历史”页可续播</div>
        </div>
        <button class="btn-clear" :disabled="!historyCount" @click="clearHis">清空历史</button>
      </div>
    </section>

    <section>
      <h3>显示</h3>
      <div class="row">
        <div class="info">
          <div class="name">氛围光</div>
          <div class="desc">播放页背景随视频画面晕染光影（仅深色模式生效）</div>
        </div>
        <label class="switch">
          <input type="checkbox" v-model="settings.ambient" />
          <span class="track"></span>
        </label>
      </div>
      <div class="row" :class="{ disabled: !settings.ambient }">
        <div class="info">
          <div class="name">氛围光强度</div>
          <div class="desc">光影投射到背景的亮度</div>
        </div>
        <div class="slider-wrap">
          <input type="range" min="5" max="60" step="5" v-model.number="settings.ambientIntensity" :disabled="!settings.ambient" />
          <span class="value">{{ settings.ambientIntensity }}</span>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup>
import { ref, computed } from 'vue'
import { settings } from '../data/settings'
import { readPlaybackRecord, clearPlaybackRecord } from '../data/playerStore'
import { historyMap, clearHistory } from '../data/history'

// 与播放器倍速档位保持一致
const RATES = [0.5, 0.75, 1, 1.25, 1.5, 2]
// 倍速三态：不开 / 手动 / 智能
const RATE_MODES = [
  { value: 'off', label: '不开倍速' },
  { value: 'manual', label: '手动倍速' },
  { value: 'smart', label: '智能倍速' },
]

/* ---------- 播放记录：展示上次会话与进度记忆，支持一键清除 ---------- */
const record = ref(readPlaybackRecord())
const hasRecord = computed(() => record.value.hasSession || record.value.rememberedCount > 0)
const fmtTime = (s) => {
  if (typeof s !== 'number') return null
  const m = String(Math.floor(s / 60)).padStart(2, '0')
  const sec = String(Math.floor(s % 60)).padStart(2, '0')
  return `${m}:${sec}`
}
const recordDesc = computed(() => {
  const r = record.value
  if (!r.hasSession) {
    return r.rememberedCount
      ? `暂无上次播放，已记忆 ${r.rememberedCount} 个视频的进度`
      : '暂无播放记录'
  }
  const pos = fmtTime(r.position)
  const extra = r.rememberedCount > 1 ? ` · 已记忆 ${r.rememberedCount} 个进度` : ''
  return `《${r.name}》 · ${r.source} · ${pos ? '停在 ' + pos : '从头'}${extra}`
})
function clearRecord() {
  clearPlaybackRecord()
  record.value = readPlaybackRecord()
}

/* ---------- 观看历史：展示条数，支持一键清空（依赖响应式 historyMap） ---------- */
const historyCount = computed(() => Object.keys(historyMap).length)
function clearHis() {
  clearHistory()
}
</script>

<style scoped>
.settings-page {
  padding: 20px 28px 40px;
}
.page-title {
  font-size: 18px;
  font-weight: 700;
  color: var(--color-text-t0);
  margin-bottom: 20px;
}

section { margin-bottom: 28px; }
section h3 {
  font-size: 13px;
  font-weight: 500;
  color: var(--color-text-t3);
  margin-bottom: 8px;
}

.row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 24px;
  padding: 14px 16px;
  border-radius: 10px;
}
.row:hover { background: var(--color-fill-hover); }
.row.disabled { opacity: 0.45; }
.name { font-size: 14px; color: var(--color-text-t0); }
.desc { font-size: 12px; color: var(--color-text-t3); margin-top: 3px; }

/* 开关 */
.switch { position: relative; display: inline-flex; flex-shrink: 0; cursor: pointer; }
.switch input { position: absolute; opacity: 0; width: 100%; height: 100%; cursor: pointer; }
.track {
  width: 40px;
  height: 22px;
  border-radius: 11px;
  background: var(--color-line-l1);
  transition: background 0.2s;
  position: relative;
}
.track::after {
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
.switch input:checked + .track { background: var(--color-primary); }
.switch input:checked + .track::after { transform: translateX(18px); }

/* 倍速分段选择 */
.seg-group { display: flex; gap: 4px; flex-shrink: 0; }
.seg-group.wrap { flex-wrap: wrap; justify-content: flex-end; max-width: 260px; }
.seg {
  min-width: 44px;
  padding: 5px 8px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--color-text-t2);
  background: var(--color-secondary-default);
  transition: background 0.15s, color 0.15s;
}
.seg:hover { background: var(--color-secondary-hover); }
.seg.active { background: var(--color-primary); color: #fff; }

/* 自定义时长输入 */
.custom-min { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.custom-min input {
  width: 76px;
  height: 30px;
  padding: 0 8px;
  border-radius: 8px;
  font-size: 12px;
  color: var(--color-text-t0);
  background: var(--color-bg-b2);
  border: 1px solid var(--color-line-l3);
}
.custom-min input:focus { outline: none; border-color: var(--color-primary); }
.custom-min input::-webkit-outer-spin-button,
.custom-min input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.custom-min input[type='number'] { -moz-appearance: textfield; appearance: textfield; }
.custom-min .unit { font-size: 12px; color: var(--color-text-t3); }

/* 滑杆 */
.slider-wrap { display: flex; align-items: center; gap: 10px; flex-shrink: 0; }
.slider-wrap input[type='range'] {
  -webkit-appearance: none;
  appearance: none;
  width: 140px;
  height: 4px;
  border-radius: 2px;
  background: var(--color-line-l2);
}
.slider-wrap input[type='range']::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--color-primary);
  cursor: pointer;
}
.slider-wrap .value {
  font-size: 12px;
  color: var(--color-text-t2);
  min-width: 32px;
  text-align: right;
}

/* 时间选择 */
.time-input {
  flex-shrink: 0;
  font-size: 13px;
  padding: 6px 10px;
  border-radius: 8px;
  color: var(--color-text-t0);
  background: var(--color-secondary-default);
  border: 1px solid var(--color-line-l3);
}

/* 清除记录按钮 */
.btn-clear {
  flex-shrink: 0;
  height: 32px;
  padding: 0 14px;
  border-radius: 10px;
  font-size: 13px;
  color: var(--color-primary);
  background: transparent;
  border: 1px solid var(--color-primary);
  transition: background 0.15s, color 0.15s, opacity 0.15s;
}
.btn-clear:hover:not(:disabled) { background: var(--color-primary); color: #fff; }
.btn-clear:disabled { opacity: 0.4; cursor: not-allowed; }
</style>
