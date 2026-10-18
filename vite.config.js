import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  base: './',
  plugins: [vue()],
  server: {
    port: 5173,
    // 大体积 mp4 不参与热更新监听，避免文件锁导致 watcher 崩溃
    watch: { ignored: ['**/*.mp4', '**/public/**'] },
  },
})
