// Electron 预加载脚本：向渲染端暴露最小 API
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
  // 主题切换时同步原生窗口控制按钮覆盖层(titleBarOverlay)配色
  setWindowTheme: (isDark) => ipcRenderer.send('window:set-theme', isDark),
  // 媒体库：选择文件夹 / 扫描视频集 / 回存封面缓存
  chooseFolder: () => ipcRenderer.invoke('library:choose-folder'),
  scanLibrary: (dir) => ipcRenderer.invoke('library:scan', dir),
  saveThumb: (payload) => ipcRenderer.invoke('library:save-thumb', payload),
  // 云端模式：列桶建库 / 为对象 key 生成预签名 URL
  cloudScan: () => ipcRenderer.invoke('cloud:scan'),
  cloudSign: (key) => ipcRenderer.invoke('cloud:sign', key),
  // 云端视频边播边缓存：缓存概况 / 清除（播放走 cloudcache:// 协议，无需额外 API）
  cloudCacheInfo: () => ipcRenderer.invoke('cloud:cache-info'),
  clearCache: () => ipcRenderer.invoke('cloud:clear-cache'),
  // 播放/扫描前登记 media:// 协议可读路径（主进程白名单）
  allowMedia: (paths) => ipcRenderer.invoke('media:allow-paths', paths),
  // 托盘模式开关 / 唤回主窗口（定时确认弹窗前调用）
  setTrayMode: (on) => ipcRenderer.invoke('app:set-tray-mode', on),
  showWindow: () => ipcRenderer.invoke('window:show'),
  // 定时结束动作：关闭程序 / 关机
  quitApp: () => ipcRenderer.invoke('app:quit'),
  shutdownSystem: () => ipcRenderer.invoke('system:shutdown'),
})
