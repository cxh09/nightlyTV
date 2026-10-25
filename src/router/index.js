import { createRouter, createWebHashHistory } from 'vue-router'
import RecommendPage from '../components/RecommendPage.vue'
import { playerStore } from '../data/playerStore'

const MODE_KEY = 'evening-news:library-mode'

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
    // 以下页面已拆分为独立 HTML，路由仅做路径占位，App.vue 会渲染 iframe
    { path: '/library', component: { render: () => null } },
    { path: '/collection', component: { render: () => null } },
    { path: '/settings', component: { render: () => null } },
    { path: '/timer', component: { render: () => null } },
    // 仍由 SPA router-view 渲染的页面
    { path: '/history', component: () => import('../components/HistoryPage.vue'), meta: { lazy: true } },
    { path: '/about', component: () => import('../components/AboutPage.vue'), meta: { lazy: true } },
  ],
})
