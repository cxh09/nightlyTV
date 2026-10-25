// Electron 主进程：加载 Vite 构建产物（dist/index.html）
const { app, BrowserWindow, Menu, ipcMain, protocol, dialog, Tray, nativeImage, globalShortcut } = require('electron')
const path = require('path')
const fs = require('fs/promises')
const { createReadStream } = require('fs')
const { Readable } = require('stream')
const COS = require('cos-nodejs-sdk-v5')

// 云端模式：腾讯云 COS 私有桶（只读 + 列桶权限）
// 注意：AK/SK 内嵌于桌面端源码，仅适用于个人本地使用；如需分发请改用临时密钥(STS)
const CLOUD = {
  SecretId: 'AKID5tVu64qTwCG7mETXQ7KNRZYKuGPG0Xt4',
  SecretKey: '1qRGtJYcVTCj5EAsOhniwynPnzzoW2NW',
  Bucket: 'video-1310313140',
  Region: 'ap-guangzhou',
  Prefix: '', // 媒体库根在桶内的前缀，空表示桶根
}
let cosClient = null
const getCos = () => (cosClient ||= new COS({ SecretId: CLOUD.SecretId, SecretKey: CLOUD.SecretKey }))

// 自定义 media 协议：以流式 + Range 支持向渲染端提供本地视频文件
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media',
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true },
  },
])

// 开发模式：electron . --dev 时直接连 Vite 热更新服务器
const isDev = process.argv.includes('--dev')

// 应用名与 Windows 任务栏显示
app.setName('晚间新闻')

const VIDEO_EXT = /\.(mp4|webm|mkv|mov|m4v)$/i

// 本地视频 Content-Type（供 <video> 正确识别容器并按 Range 分段解码）
const MEDIA_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
}

const OVERLAY = { height: 40 }
const overlayFor = (dark) =>
  dark
    ? { color: '#0f0f0f', symbolColor: '#ffffff', ...OVERLAY }
    : { color: '#f9f9fa', symbolColor: '#161823', ...OVERLAY }

/* ---------- 托盘模式：关窗仅隐藏，应用与定时调度继续运行 ---------- */
let tray = null
let trayModeOn = false
let forceQuit = false // 托盘"退出"/定时关程序时绕过 close 拦截

function showMainWindow() {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function createTray() {
  if (tray) return
  const iconPath = path.join(__dirname, isDev ? '../public/logo.png' : '../dist/logo.png')
  tray = new Tray(nativeImage.createFromPath(iconPath))
  tray.setToolTip('晚间新闻')
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '显示主窗口', click: showMainWindow },
      { type: 'separator' },
      { label: '退出', click: () => { forceQuit = true; app.quit() } },
    ]),
  )
  tray.on('double-click', showMainWindow)
}

function destroyTray() {
  tray?.destroy()
  tray = null
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0F0F0F', // 深色默认底色，避免启动白闪
    icon: path.join(__dirname, isDev ? '../public/logo.png' : '../dist/logo.png'),
    // 标题栏由网页自绘（可拖拽区），右侧仅保留 Windows 原生窗口控制按钮
    titleBarStyle: 'hidden',
    titleBarOverlay: overlayFor(true),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  Menu.setApplicationMenu(null)

  // 托盘模式：点关闭仅隐藏窗口（forceQuit 时放行真正退出）
  win.on('close', (e) => {
    if (trayModeOn && !forceQuit) {
      e.preventDefault()
      win.hide()
    }
  })

  if (isDev) {
    win.loadURL('http://localhost:5173')
  } else {
    win.loadFile(path.join(__dirname, '../dist/index.html'))
  }
}

// 单实例锁：第二实例聚焦已有窗口后退出，避免双开导致定时任务重复触发与存储并发写
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', showMainWindow)
}

// media 协议读取白名单：渲染端播放/扫描时通过 media:allow-paths 登记允许读取的目录
const allowedMediaDirs = new Set()

app.whenReady().then(() => {
  if (!gotLock) return

  // 任务栏分组显示名称
  app.setAppUserModelId('com.local.eveningnews')

  // 主题切换同步原生按钮区配色（一次性注册，窗口重建不重复叠加）
  ipcMain.on('window:set-theme', (_e, dark) => {
    const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0]
    if (win) win.setTitleBarOverlay(overlayFor(!!dark))
  })

  // 登记可读路径：传入项既按目录也按其所在目录放行（视频文件 → 其文件夹）
  ipcMain.handle('media:allow-paths', (_e, paths) => {
    for (const p of Array.isArray(paths) ? paths : []) {
      if (typeof p === 'string' && p) {
        const norm = path.normalize(p)
        allowedMediaDirs.add(norm)
        allowedMediaDirs.add(path.dirname(norm))
      }
    }
    return true
  })

  // media://localhost/<逐段编码的绝对路径> → 本地文件
  // 手动实现 Range 分段（206 + Content-Range + Accept-Ranges），否则 Chromium 无法拖动进度（表现为 seek 跳回 00:00）
  protocol.handle('media', async (request) => {
    let p = decodeURIComponent(new URL(request.url).pathname)
    if (process.platform === 'win32') p = p.replace(/^\/+/, '').replace(/\//g, '\\')
    // 白名单校验：仅允许读取已登记目录内的文件，越界返回 403
    const real = path.resolve(p)
    let allowed = false
    for (const dir of allowedMediaDirs) {
      const rel = path.relative(dir, real)
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        allowed = true
        break
      }
    }
    if (!allowed) return new Response('Forbidden', { status: 403 })

    let size
    try {
      size = (await fs.stat(real)).size
    } catch {
      return new Response('Not Found', { status: 404 })
    }
    const type = MEDIA_MIME[path.extname(real).toLowerCase()] || 'application/octet-stream'
    const baseHeaders = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'access-control-allow-origin': '*',
    }

    // 无 Range：整文件响应（带长度与 Accept-Ranges，供播放器发起后续分段请求）
    const match = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '')
    if (!match) {
      return new Response(Readable.toWeb(createReadStream(real)), {
        status: 200,
        headers: { ...baseHeaders, 'Content-Length': String(size) },
      })
    }

    // 解析 bytes=start-end（含开区间与后缀区间 bytes=-N），越界返回 416
    let start = match[1] ? parseInt(match[1], 10) : 0
    let end = match[1] && match[2] ? parseInt(match[2], 10) : size - 1
    if (!match[1] && match[2]) {
      const n = parseInt(match[2], 10)
      start = Math.max(size - n, 0)
      end = size - 1
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start >= size || end >= size || start > end) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } })
    }
    return new Response(Readable.toWeb(createReadStream(real, { start, end })), {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${size}`,
      },
    })
  })

  registerLibraryIpc()
  registerCloudIpc()

  // 托盘模式开关（渲染端设置同步）
  ipcMain.handle('app:set-tray-mode', (_e, on) => {
    trayModeOn = !!on
    if (trayModeOn) createTray()
    else destroyTray()
    return true
  })
  // 定时确认弹窗前唤回窗口（隐藏状态下用户需能看到/取消）
  ipcMain.handle('window:show', () => showMainWindow())

  /* ---------- 硬件媒体键接管：全局快捷键 → 向渲染端下发 media-key ---------- */
  // 注：接管后音量/静音键控制播放器而非系统主音量；可在设置页关掉本开关交还系统
  const MEDIA_KEYS = [
    ['MediaPlayPause', 'play-pause'],
    ['MediaNextTrack', 'next'],
    ['MediaPreviousTrack', 'prev'],
    ['MediaStop', 'stop'],
    ['VolumeUp', 'volume-up'],
    ['VolumeDown', 'volume-down'],
    ['VolumeMute', 'mute'],
  ]
  let mediaKeysRegistered = false
  const sendMediaKey = (action) => {
    const win = BrowserWindow.getAllWindows()[0]
    win?.webContents.send('media-key', action)
  }
  function registerMediaKeys(on) {
    if (on && !mediaKeysRegistered) {
      for (const [code, action] of MEDIA_KEYS) {
        try {
          globalShortcut.register(code, () => sendMediaKey(action))
        } catch {
          /* 个别按键注册失败则跳过 */
        }
      }
      mediaKeysRegistered = true
    } else if (!on && mediaKeysRegistered) {
      globalShortcut.unregisterAll()
      mediaKeysRegistered = false
    }
  }
  ipcMain.handle('app:set-media-keys', (_e, on) => {
    registerMediaKeys(!!on)
    return true
  })

  // 关于页：应用版本与运行时环境
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
  }))

  // 定时结束后的动作：关闭程序 / 关机
  ipcMain.handle('app:quit', () => {
    forceQuit = true // 绕过托盘 close 拦截，真正退出
    app.quit()
  })
  ipcMain.handle('system:shutdown', () => {
    // /f 强制关闭应用：否则 Electron 窗口可能触发"程序正在阻止关机"等待，造成明显延迟
    if (process.platform === 'win32') require('child_process').exec('shutdown /s /t 0 /f')
    else if (process.platform === 'linux') require('child_process').exec('systemctl poweroff')
    else if (process.platform === 'darwin') require('child_process').exec('osascript -e \'tell app "System Events" to shut down\'')
  })

  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

/* ---------- 媒体库 IPC：选文件夹 / 扫描视频集 / 封面缓存 ---------- */
// 封面命名：.player/<相对路径去扩展名>.jpg（本地与云端统一，便于按名直接匹配）
async function buildVideoItem(dir, full) {
  const name = path.basename(full).replace(VIDEO_EXT, '')
  const relKey = path.relative(dir, full).split(/[\\/]+/).join('/')
  const coverRel = relKey.replace(/\.[^.]+$/, '') + '.jpg'
  let thumb = null
  try {
    await fs.access(path.join(dir, '.player', ...coverRel.split('/')))
    thumb = path.join(dir, '.player', ...coverRel.split('/'))
  } catch {
    /* 无封面，前端抓帧后按 coverRel 回存 */
  }
  return { name, path: full, relKey, coverRel, thumb }
}

function registerLibraryIpc() {
  ipcMain.handle('library:choose-folder', async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })

  ipcMain.handle('library:scan', async (_e, dir) => {
    const byName = (a, b) => a.name.localeCompare(b.name, 'zh')
    const out = { path: dir, videos: [], collections: [] }
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true })
      for (const e of entries) {
        const full = path.join(dir, e.name)
        if (e.isFile() && VIDEO_EXT.test(e.name)) {
          out.videos.push(await buildVideoItem(dir, full))
        } else if (e.isDirectory() && !e.name.startsWith('.')) {
          // 子文件夹 = 视频集，收集其中的视频（.player 已天然跳过）
          try {
            const sub = await fs.readdir(full, { withFileTypes: true })
            const files = sub.filter((s) => s.isFile() && VIDEO_EXT.test(s.name))
            const vids = []
            for (const s of files) vids.push(await buildVideoItem(dir, path.join(full, s.name)))
            vids.sort(byName)
            if (vids.length) out.collections.push({ name: e.name, path: full, videos: vids })
          } catch { /* 无权限子目录跳过 */ }
        }
      }
      out.videos.sort(byName)
    } catch { /* 目录不可读，返回空结构 */ }
    return out
  })

  // 前端抓帧后回存封面到 .player（按相对路径原名命名，与云端一致）
  ipcMain.handle('library:save-thumb', async (_e, { dir, rel, dataUrl }) => {
    const norm = String(rel || '').replace(/\\/g, '/')
    if (!dir || !norm.endsWith('.jpg') || norm.includes('..') || !String(dataUrl).startsWith('data:image/jpeg;base64,')) {
      return null
    }
    try {
      const file = path.join(dir, '.player', ...norm.split('/'))
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(file, Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'))
      return file
    } catch {
      return null
    }
  })
}

/* ---------- 云端模式 IPC：列桶建库 / 预签名 URL ---------- */
// 视频 relKey → 封面 key：.player/<去扩展名>.jpg，与本地命名规则一致
const coverKeyFor = (relKey) => '.player/' + relKey.replace(/\.[^.]+$/, '') + '.jpg'

// 分页列出前缀下全部对象 key（跳过目录占位）
async function listAllKeys(prefix) {
  const cos = getCos()
  const keys = []
  let marker
  do {
    const data = await new Promise((res, rej) =>
      cos.getBucket(
        { Bucket: CLOUD.Bucket, Region: CLOUD.Region, Prefix: prefix, Marker: marker, MaxKeys: 1000 },
        (err, d) => (err ? rej(err) : res(d)),
      ),
    )
    for (const it of data.Contents || []) if (!it.Key.endsWith('/')) keys.push(it.Key)
    marker = data.IsTruncated ? data.NextMarker : undefined
  } while (marker)
  return keys
}

function registerCloudIpc() {
  ipcMain.handle('cloud:scan', async () => {
    const prefix = CLOUD.Prefix
    const byName = (a, b) => a.name.localeCompare(b.name, 'zh')
    const out = { videos: [], collections: [] }
    const colMap = new Map()
    let keys = []
    try {
      keys = await listAllKeys(prefix)
    } catch {
      return out // 列桶失败，返回空结构
    }
    for (const fullKey of keys) {
      const relKey = prefix ? fullKey.slice(prefix.length) : fullKey
      if (relKey.startsWith('.player/')) continue // 封面目录不参与列表
      if (!VIDEO_EXT.test(relKey)) continue
      const segments = relKey.split('/')
      const name = segments[segments.length - 1].replace(VIDEO_EXT, '')
      const item = { name, cloudKey: fullKey, coverKey: coverKeyFor(relKey) }
      if (segments.length === 1) {
        out.videos.push(item)
      } else {
        const colName = segments[0]
        if (!colMap.has(colName)) colMap.set(colName, { name: colName, videos: [] })
        colMap.get(colName).videos.push(item)
      }
    }
    for (const c of colMap.values()) {
      c.videos.sort(byName)
      if (c.videos.length) out.collections.push(c)
    }
    out.videos.sort(byName)
    out.collections.sort(byName)
    return out
  })

  // 为单个 key 生成预签名 GET URL（封面小图 / 点击时才取视频）
  ipcMain.handle('cloud:sign', async (_e, key) => {
    if (!key) return null
    return new Promise((res) =>
      getCos().getObjectUrl(
        { Bucket: CLOUD.Bucket, Region: CLOUD.Region, Key: key, Expires: 3600 },
        (err, d) => res(err ? null : String(d.Url).replace(/^http:/, 'https:')),
      ),
    )
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

// 退出前释放全局媒体键快捷键
app.on('will-quit', () => globalShortcut.unregisterAll())
