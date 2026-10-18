// Electron 主进程：加载 Vite 构建产物（dist/index.html）
const { app, BrowserWindow, Menu, ipcMain, protocol, net, dialog, Tray, nativeImage } = require('electron')
const path = require('path')
const fs = require('fs/promises')
const crypto = require('crypto')
const { pathToFileURL } = require('url')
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

// 云端视频边播边缓存：userData/video-cache，按 cloudKey 哈希命名。
// 播放器请求哪段字节就从 COS 取哪段并落盘（.idx.json 记录已缓存区间），
// 下次从断点续播时命中已缓存段直接本地返回，只拉未看过的部分（省流量）。
let CACHE_DIR = null
const getCacheDir = () => (CACHE_DIR ||= path.join(app.getPath('userData'), 'video-cache'))
const cacheBaseFor = (key) => {
  const ext = path.extname(String(key).split('?')[0]) || '.mp4'
  const hash = crypto.createHash('md5').update(String(key)).digest('hex')
  return { file: path.join(getCacheDir(), hash + ext), idx: path.join(getCacheDir(), hash + '.idx.json') }
}

const CHUNK = 4 * 1024 * 1024 // 开放区间单次最多预取 4MB，按播放进度渐进缓存

// 内存元数据：key -> { total, ranges:[[start,endInclusive],...] }（按区间合并）
const cacheMeta = new Map()
// 每个 key 串行处理并发范围请求，避免重复拉取与索引竞争
const cacheLocks = new Map()
function withLock(key, fn) {
  const prev = cacheLocks.get(key) || Promise.resolve()
  const run = prev.then(fn, fn)
  cacheLocks.set(key, run.then(() => {}, () => {}))
  return run
}

// 将 [s,e] 并入有序区间列表并合并相邻/重叠段
function mergeRanges(ranges, s, e) {
  const out = []
  let ns = s, ne = e
  for (const [a, b] of ranges) {
    if (b + 1 < ns - 0 || a > ne + 1) { out.push([a, b]); continue }
    ns = Math.min(ns, a); ne = Math.max(ne, b)
  }
  out.push([ns, ne])
  return out.sort((x, y) => x[0] - y[0])
}
// 返回 [s,e] 中尚未被 ranges 覆盖的缺口区间
function missingRanges(ranges, s, e) {
  const gaps = []
  let cur = s
  for (const [a, b] of ranges) {
    if (b < cur) continue
    if (a > e) break
    if (a > cur) { gaps.push([cur, Math.min(a - 1, e)]); }
    cur = Math.max(cur, b + 1)
    if (cur > e) break
  }
  if (cur <= e) gaps.push([cur, e])
  return gaps
}

async function loadMeta(key) {
  if (cacheMeta.has(key)) return cacheMeta.get(key)
  const { idx } = cacheBaseFor(key)
  let m = { total: 0, ranges: [] }
  try {
    const j = JSON.parse(await fs.readFile(idx, 'utf8'))
    if (j && typeof j.total === 'number') m = { total: j.total, ranges: j.ranges || [] }
  } catch { /* 无索引，视为空 */ }
  cacheMeta.set(key, m)
  return m
}
async function saveMeta(key, m) {
  const { idx } = cacheBaseFor(key)
  await fs.writeFile(idx, JSON.stringify(m)).catch(() => {})
}

// 从 COS 抓取 [start,end] 并写入文件对应偏移，更新区间索引
async function fetchAndStore(key, start, end) {
  const url = await signUrl(key)
  if (!url) throw new Error('签名失败')
  const res = await net.fetch(url, { headers: { range: `bytes=${start}-${end}` } })
  if (res.status !== 206 && res.status !== 200) throw new Error('拉取失败 ' + res.status)
  const buf = Buffer.from(await res.arrayBuffer())
  if (!buf.length) return null
  const { file } = cacheBaseFor(key)
  await fs.mkdir(getCacheDir(), { recursive: true })
  let fh
  try { fh = await fs.open(file, 'r+') }
  catch { await fs.writeFile(file, ''); fh = await fs.open(file, 'r+') }
  try { await fh.write(buf, 0, buf.length, start) } finally { await fh.close() }
  return buf.length
}

// 保证 [start,end] 全部落到磁盘缓存：算缺口→逐段拉取→合并区间并持久化
async function ensureRegion(key, start, end) {
  const m = await loadMeta(key)
  const gaps = missingRanges(m.ranges, start, end)
  for (const [a, b] of gaps) {
    const wrote = await fetchAndStore(key, a, b)
    if (wrote == null) throw new Error('空响应')
    m.ranges = mergeRanges(m.ranges, a, b)
  }
  await saveMeta(key, m)
  return m
}

// 查询文件总大小（用 bytes=0-0 拿 content-range 的 total，同时缓存首字节）
async function discoverTotal(key) {
  const url = await signUrl(key)
  if (!url) throw new Error('签名失败')
  const res = await net.fetch(url, { headers: { range: 'bytes=0-0' } })
  const cr = res.headers.get('content-range')
  const total = cr ? Number(cr.split('/')[1]) : 0
  const buf = Buffer.from(await res.arrayBuffer())
  const { file } = cacheBaseFor(key)
  await fs.mkdir(getCacheDir(), { recursive: true })
  let fh
  try { fh = await fs.open(file, 'r+') }
  catch { await fs.writeFile(file, ''); fh = await fs.open(file, 'r+') }
  try { await fh.write(buf, 0, buf.length, 0) } finally { await fh.close() }
  const m = await loadMeta(key)
  m.total = total
  m.ranges = mergeRanges(m.ranges, 0, buf.length - 1)
  await saveMeta(key, m)
  return m
}

const MAX_SPAN = 16 * 1024 * 1024 // 单次响应最多返 16MB，限制内存占用与一次性拉取
function ctypeFor(key) {
  const ext = (path.extname(String(key).split('?')[0]) || '.mp4').toLowerCase()
  return ({
    '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
    '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  })[ext] || 'video/mp4'
}

// 处理一次（可能的）范围请求：确定区间→保证已缓存→从本地文件读回并回 206
async function serveCloudRange(key, rangeHeader) {
  let m = await loadMeta(key)
  if (!m.total) m = await discoverTotal(key)
  const total = m.total
  if (!total) throw new Error('无法确定文件大小')

  let start = 0
  let end = total - 1
  const mt = rangeHeader && /bytes=(\d*)-(\d*)/.exec(rangeHeader)
  if (mt && (mt[1] || mt[2])) {
    if (mt[1] === '') {
      const n = Number(mt[2]); start = Math.max(0, total - n); end = total - 1
    } else {
      start = Number(mt[1])
      end = mt[2] ? Number(mt[2]) : start + CHUNK - 1
      end = Math.min(end, total - 1)
    }
  } else {
    end = Math.min(CHUNK - 1, total - 1) // 无 Range：返回首块，避免整片下载
  }
  if (end - start + 1 > MAX_SPAN) end = start + MAX_SPAN - 1
  if (start > end || start >= total) {
    return new Response(null, { status: 416, headers: { 'content-range': `bytes */${total}` } })
  }

  await ensureRegion(key, start, end)

  const { file } = cacheBaseFor(key)
  const len = end - start + 1
  const buf = Buffer.alloc(len)
  const fh = await fs.open(file, 'r')
  try { await fh.read(buf, 0, len, start) } finally { await fh.close() }
  return new Response(buf, {
    status: 206,
    headers: {
      'content-type': ctypeFor(key),
      'content-length': String(len),
      'content-range': `bytes ${start}-${end}/${total}`,
      'accept-ranges': 'bytes',
      'access-control-allow-origin': '*',
      'cache-control': 'no-store',
    },
  })
}

// 自定义 media 协议：以流式 + Range 支持向渲染端提供本地视频文件
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'media',
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true },
  },
  {
    // 云端视频边播边缓存协议：cloudcache://localhost/<逐段编码的 COS key>
    scheme: 'cloudcache',
    privileges: { standard: true, secure: true, stream: true, supportFetchAPI: true, corsEnabled: true },
  },
])

// 开发模式：electron . --dev 时直接连 Vite 热更新服务器
const isDev = process.argv.includes('--dev')

// 应用名与 Windows 任务栏显示
app.setName('晚间新闻')

const VIDEO_EXT = /\.(mp4|webm|mkv|mov|m4v)$/i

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

  // media://localhost/<逐段编码的绝对路径> → 本地文件（透传 Range，补 CORS 头供 canvas 抓帧）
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
    const headers = {}
    const range = request.headers.get('range')
    if (range) headers.Range = range
    const res = await net.fetch(pathToFileURL(real).toString(), { headers })
    const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers })
    out.headers.set('access-control-allow-origin', '*')
    return out
  })

  // cloudcache://localhost/<逐段编码的 COS key> → 按字节范围读穿缓存（边播边存，命中段不再拉云端）
  protocol.handle('cloudcache', async (request) => {
    const key = new URL(request.url).pathname
      .split('/')
      .filter(Boolean)
      .map((s) => decodeURIComponent(s))
      .join('/')
    if (!key) return new Response('Bad Request', { status: 400 })
    try {
      return await withLock(key, () => serveCloudRange(key, request.headers.get('range')))
    } catch {
      return new Response('Upstream Error', { status: 502 })
    }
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

// 为单个 key 生成预签名 GET URL（封面小图 / 边播边缓存的拉取源）
function signUrl(key) {
  if (!key) return Promise.resolve(null)
  return new Promise((res) =>
    getCos().getObjectUrl(
      { Bucket: CLOUD.Bucket, Region: CLOUD.Region, Key: key, Expires: 3600 },
      (err, d) => res(err ? null : String(d.Url).replace(/^http:/, 'https:')),
    ),
  )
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
  ipcMain.handle('cloud:sign', (_e, key) => signUrl(key))

  // 缓存概况：占用字节与已缓存视频数（索引文件不计入个数），供设置页展示
  ipcMain.handle('cloud:cache-info', async () => {
    const dir = getCacheDir()
    let size = 0
    let count = 0
    try {
      for (const name of await fs.readdir(dir)) {
        if (name.endsWith('.idx.json')) continue
        try {
          const s = await fs.stat(path.join(dir, name))
          size += s.size
          count++
        } catch {
          /* 跳过 */
        }
      }
    } catch {
      /* 目录不存在 */
    }
    return { size, count, path: dir }
  })

  // 清除全部缓存（含索引与临时文件），重置内存元数据，返回释放字节数
  ipcMain.handle('cloud:clear-cache', async () => {
    const dir = getCacheDir()
    let freed = 0
    try {
      for (const name of await fs.readdir(dir)) {
        const f = path.join(dir, name)
        try {
          freed += (await fs.stat(f)).size
        } catch {
          /* 忽略 */
        }
        await fs.rm(f, { force: true, recursive: true }).catch(() => {})
      }
    } catch {
      /* 目录不存在 */
    }
    cacheMeta.clear()
    cacheLocks.clear()
    return { freed }
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
