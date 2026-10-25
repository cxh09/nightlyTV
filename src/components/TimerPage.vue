<template>
  <div class="timer-page">
    <h2 class="page-title">定时关闭</h2>

    <section>
      <div class="row">
        <div class="info">
          <div class="name">启用定时关闭</div>
          <div class="desc">关闭后以下定时设置不生效</div>
        </div>
        <label class="switch">
          <input type="checkbox" v-model="timer.enabled" />
          <span class="track"></span>
        </label>
      </div>
      <div class="row">
        <div class="info">
          <div class="name">关窗后最小化到托盘</div>
          <div class="desc">关闭窗口不退出应用，定时关闭在后台仍可触发；托盘右键可退出</div>
        </div>
        <label class="switch">
          <input type="checkbox" v-model="settings.trayMode" />
          <span class="track"></span>
        </label>
      </div>
      <div class="row" :class="{ disabled: !timer.enabled }">
        <div class="info">
          <div class="name">倒计时停止播放</div>
          <div class="desc">选定时长后立即开始计时{{ timer.enabled && timer.endAt ? `，剩余 ${timerRemain}` : '' }}</div>
        </div>
        <div class="seg-group wrap">
          <button v-for="m in TIMER_MINUTES" :key="m" class="seg" :class="{ active: timer.enabled && timer.minutes === m }" @click="startCountdown(m)">{{ m }}分</button>
        </div>
      </div>
      <div class="row" :class="{ disabled: !timer.enabled }">
        <div class="info">
          <div class="name">自定义时长</div>
          <div class="desc">输入 1~1440 分钟，回车或点开始即计时</div>
        </div>
        <div class="custom-min">
          <input type="number" v-model.number="customMin" min="1" max="1440" @keyup.enter="applyCustom" />
          <span class="unit">分</span>
          <button class="seg" @click="applyCustom">开始</button>
        </div>
      </div>
      <div class="row" :class="{ disabled: !timer.enabled }">
        <div class="info">
          <div class="name">停止播放后</div>
          <div class="desc">倒计时结束时执行的动作</div>
        </div>
        <div class="seg-group">
          <button class="seg" :class="{ active: timer.afterStop === 'none' }" @click="timer.afterStop = 'none'">保持原样</button>
          <button class="seg" :class="{ active: timer.afterStop === 'close' }" @click="timer.afterStop = 'close'">关闭程序</button>
          <button class="seg" :class="{ active: timer.afterStop === 'shutdown' }" @click="timer.afterStop = 'shutdown'">关机</button>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { settings } from '../data/settings'
import { timer, startCountdown } from '../data/timer'

const TIMER_MINUTES = [10, 15, 20, 30]
const customMin = ref(null)
function applyCustom() {
  const m = Math.floor(Number(customMin.value))
  if (Number.isFinite(m) && m >= 1 && m <= 1440) startCountdown(m)
}
const nowTick = ref(Date.now())
let tickIv = null
onMounted(() => {
  tickIv = setInterval(() => (nowTick.value = Date.now()), 1000)
})
onBeforeUnmount(() => clearInterval(tickIv))
const timerRemain = computed(() => {
  if (!timer.endAt) return ''
  const diff = Math.max(0, timer.endAt - nowTick.value)
  const m = Math.floor(diff / 60000)
  const s = Math.floor((diff % 60000) / 1000)
  return `${m}分${String(s).padStart(2, '0')}秒`
})
</script>

<style scoped>
.timer-page {
  padding: 20px 28px 40px;
}
.page-title {
  font-size: 18px;
  font-weight: 700;
  color: var(--color-text-t0);
  margin-bottom: 20px;
}

section { margin-bottom: 28px; }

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

/* 分段选择 */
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
</style>
