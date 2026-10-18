<template>
  <!-- 多元素描边图标（Lucide 风格） -->
  <svg
    v-if="raw"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    v-html="raw"
  ></svg>
  <!-- 单 path 图标 -->
  <svg v-else :width="size" :height="size" viewBox="0 0 24 24" fill="none">
    <path v-if="filled" :d="path" :fill="color || 'currentColor'" />
    <path v-else :d="path" stroke="currentColor" :stroke-width="stroke" stroke-linecap="round" stroke-linejoin="round" />
  </svg>
</template>

<script setup>
import { computed } from 'vue'
import { ICONS, RAW_ICONS } from '../data/icons'

const props = defineProps({
  name: { type: String, required: true },
  size: { type: [Number, String], default: 24 },
  filled: { type: Boolean, default: true },
  stroke: { type: [Number, String], default: 1.8 },
  color: { type: String, default: '' },
})

const raw = computed(() => RAW_ICONS[props.name])
const path = computed(() => ICONS[props.name] || ICONS.more)
</script>
