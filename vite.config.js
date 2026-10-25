import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'

export default defineConfig({
  base: './',
  plugins: [vue()],
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        library: resolve(__dirname, 'library.html'),
        collection: resolve(__dirname, 'collection.html'),
        settings: resolve(__dirname, 'settings.html'),
        timer: resolve(__dirname, 'timer.html'),
      },
    },
  },
  server: {
    port: 5173,
    // 大体积 mp4 不参与热更新监听，避免文件锁导致 watcher 崩溃
    watch: { ignored: ['**/*.mp4', '**/public/**'] },
  },
})
