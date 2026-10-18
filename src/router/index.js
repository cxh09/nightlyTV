import { createRouter, createWebHashHistory } from 'vue-router'
import RecommendPage from '../components/RecommendPage.vue'
import { playerStore } from '../data/playerStore'

const MODE_KEY = 'douyin-clone:library-mode'

// Electron file:// 环境下用 hash 路由
export default createRouter({
  history: createWebHashHistory(),
  routes: [
    {
      path: '/:pathMatch(.*)*',
      redirect: () => {
        // 有上次会话 → 直接续播；否则（首次打开）→ 跳转视频库云端
        if (playerStore.playlist.length) return '/recommend'
        localStorage.setItem(MODE_KEY, 'cloud')
        return '/library'
      },
    },
    { path: '/recommend', component: RecommendPage },
    // 原生动态 import：vue-router 会在导航时等待分片下载完，配合 App 里的守卫计时在顶栏显示加载胶囊
    { path: '/library', component: () => import('../components/LibraryPage.vue'), meta: { lazy: true } },
    { path: '/settings', component: () => import('../components/SettingsPage.vue'), meta: { lazy: true } },
  ],
})
