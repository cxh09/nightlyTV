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
  // 播放/扫描前登记 media:// 协议可读路径（主进程白名单）
  allowMedia: (paths) => ipcRenderer.invoke('media:allow-paths', paths),
  // 托盘模式开关 / 唤回主窗口（定时确认弹窗前调用）
  setTrayMode: (on) => ipcRenderer.invoke('app:set-tray-mode', on),
  showWindow: () => ipcRenderer.invoke('window:show'),
  // 云端上传：主进程用独立窗口打开媒体服务器管理台
  openUploadWindow: () => ipcRenderer.invoke('window:open-upload'),
  // 工具箱：主进程用独立窗口打开链路对比探针（服务器 /probe）
  openProbeWindow: () => ipcRenderer.invoke('window:open-probe'),
  // 媒体键接管开关 / 订阅主进程下发的硬件媒体键事件
  setMediaKeys: (on) => ipcRenderer.invoke('app:set-media-keys', on),
  onMediaKey: (cb) => ipcRenderer.on('media-key', (_e, action) => cb(action)),
  // 关于页：应用版本与运行时环境
  appInfo: () => ipcRenderer.invoke('app:info'),
  // 云端服务器地址：读取 / 修改（持久化，下次启动生效）
  getServerBase: () => ipcRenderer.invoke('app:get-server-base'),
  setServerBase: (url) => ipcRenderer.invoke('app:set-server-base', url),
  // 定时结束动作：关闭程序 / 关机
  quitApp: () => ipcRenderer.invoke('app:quit'),
  shutdownSystem: () => ipcRenderer.invoke('system:shutdown'),
})
