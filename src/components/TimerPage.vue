<template>
  <div class="timer-page">
    <h2 class="page-title">定时播放</h2>

    <section>
      <div class="row">
        <div class="info">
          <div class="name">启用定时播放</div>
          <div class="desc">关闭后以下定时设置不生效；定时只触发一次，不每天重复</div>
        </div>
        <label class="switch">
          <input type="checkbox" v-model="timer.enabled" />
          <span class="track"></span>
        </label>
      </div>
      <div class="row">
        <div class="info">
          <div class="name">关窗后最小化到托盘</div>
          <div class="desc">关闭窗口不退出应用，定时到点才能在后台自动开始/结束；托盘右键可退出</div>
        </div>
        <label class="switch">
          <input type="checkbox" v-model="settings.trayMode" />
          <span class="track"></span>
        </label>
      </div>

      <div class="row" :class="{ disabled: !timer.enabled }">
        <div class="info">
          <div class="name">定时方式</div>
          <div class="desc">按钟表时刻，或按相对分钟数，或只设结束倒计时</div>
        </div>
        <div class="seg-group">
          <button
            v-for="m in TIMER_MODES"
            :key="m.value"
            class="seg"
            :class="{ active: timer.mode === m.value }"
            @click="setMode(m.value)"
          >{{ m.label }}</button>
        </div>
      </div>

      <!-- 固定时刻：同时设定开始与结束 -->
      <template v-if="timer.mode === 'clock'">
        <div class="row" :class="{ disabled: !timer.enabled }">
          <div class="info">
            <div class="name">开始播放时间</div>
            <div class="desc">到点自动唤回窗口并续播上次列表</div>
          </div>
          <input type="time" class="time-input" v-model="clockStart" @change="applyClockNow" />
        </div>
        <div class="row" :class="{ disabled: !timer.enabled }">
          <div class="info">
            <div class="name">结束播放时间</div>
            <div class="desc">到点停止播放；早于开始时间算作次日</div>
          </div>
          <input type="time" class="time-input" v-model="clockStop" @change="applyClockNow" />
        </div>
      </template>

      <!-- 相对延时：X 分钟后开始，播 Y 分钟 -->
      <template v-else-if="timer.mode === 'delay'">
        <div class="row" :class="{ disabled: !timer.enabled }">
          <div class="info">
            <div class="name">多少分钟后开始</div>
            <div class="desc">0 表示立即开始；范围 0~1440 分钟</div>
          </div>
          <div class="custom-min">
            <input type="number" v-model.number="delayMin" min="0" max="1440" @change="applyDelayNow" />
            <span class="unit">分</span>
          </div>
        </div>
        <div class="row" :class="{ disabled: !timer.enabled }">
          <div class="info">
            <div class="name">开始后播放多久</div>
            <div class="desc">从开始时间起算，播够即停止；范围 1~1440 分钟</div>
          </div>
          <div class="custom-min">
            <input type="number" v-model.number="playMin" min="1" max="1440" @change="applyDelayNow" />
            <span class="unit">分</span>
          </div>
        </div>
      </template>

      <!-- 快捷倒计时：只设结束 -->
      <template v-else>
        <div class="row" :class="{ disabled: !timer.enabled }">
          <div class="info">
            <div class="name">多少分钟后停止播放</div>
            <div class="desc">选定时长后立即开始计时，不干预何时开始播</div>
          </div>
          <div class="seg-group wrap">
            <button
              v-for="m in TIMER_MINUTES"
              :key="m"
              class="seg"
              :class="{ active: timer.enabled && timer.minutes === m }"
              @click="startCountdown(m)"
            >{{ m }}分</button>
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
      </template>

      <div class="row" :class="{ disabled: !timer.enabled }">
        <div class="info">
          <div class="name">当前定时</div>
          <div class="desc">{{ summary }}</div>
        </div>
        <button class="seg" :disabled="!timer.enabled" @click="stopTimer">取消</button>
      </div>

      <div class="row" :class="{ disabled: !timer.enabled }">
        <div class="info">
          <div class="name">停止播放后</div>
          <div class="desc">到达结束时间时执行的动作</div>
        </div>
        <div class="seg-group">
          <button class="seg" :class="{ active: timer.afterStop === 'none' }" @click="timer.afterStop = 'none'">保持原样</button>
          <button class="seg" :class="{ active: timer.afterStop === 'close' }" @click="timer.afterStop = 'close'">关闭程序</button>
          <button class="seg" :class="{ active: timer.afterStop === 'shutdown' }" @click="timer.afterStop = 'shutdown'">关机</button>
          <button class="seg" :class="{ active: timer.afterStop === 'end-shutdown' }" @click="timer.afterStop = 'end-shutdown'">播完当前视频关机</button>
        </div>
      </div>
    </section>
  </div>
</template>

<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount } from 'vue'
import { settings } from '../data/settings'
import { timer, startCountdown, applyClock, applyDelay, stopTimer, timerSummary } from '../data/timer'

const TIMER_MODES = [
  { value: 'clock', label: '固定时刻' },
  { value: 'delay', label: '相对延时' },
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
// 切方式即按现有参数生效一次
function setMode(m) {
  if (timer.mode === m) return
  timer.mode = m
  if (m === 'clock') applyClockNow()
  else if (m === 'delay') applyDelayNow()
  else startCountdown(timer.minutes || 30)
}
// 侧栏面板的改动经 linkStorage 同步过来后回写到输入框
watch(
  () => [timer.clockStart, timer.clockStop, timer.delayMin, timer.playMin],
  ([cs, cp, dm, pm]) => {
    clockStart.value = cs
    clockStop.value = cp
    delayMin.value = dm
    playMin.value = pm
  },
)

// 每秒刷新剩余时间显示
const nowTick = ref(Date.now())
let tickIv = null
onMounted(() => {
  tickIv = setInterval(() => (nowTick.value = Date.now()), 1000)
})
onBeforeUnmount(() => clearInterval(tickIv))
const summary = computed(() => timerSummary(nowTick.value))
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
.seg:disabled { opacity: 0.4; cursor: not-allowed; }

/* 时刻输入 */
.time-input {
  flex-shrink: 0;
  height: 32px;
  padding: 0 10px;
  border-radius: 8px;
  font-size: 13px;
  color: var(--color-text-t0);
  background: var(--color-bg-b2);
  border: 1px solid var(--color-line-l3);
}
.time-input:focus { outline: none; border-color: var(--color-primary); }

/* 分钟输入 */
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
