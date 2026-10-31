// 公用浏览器窗口 shell 的预加载脚本：只暴露标题栏需要的两项能力
// （主窗口的 preload.cjs 权限面更大，不复用，避免把媒体库/云端 API 交给承载远程页的窗口）
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('shellHost', {
  // 复制当前页链接到系统剪贴板
  copyText: (text) => ipcRenderer.invoke('shell:copy-text', text),
  // 用系统默认浏览器打开当前页
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
})
