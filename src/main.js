import { createApp } from 'vue'
import App from './App.vue'
import router from './router'
import { restoreLastSession } from './data/playerStore'
import './styles/fonts.css'
import './styles/tokens.css'

// 启动先恢复上次播放会话，路由据此决定进播放器还是视频库
restoreLastSession()

createApp(App).use(router).mount('#app')
