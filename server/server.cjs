// 晚间新闻 · 自建媒体服务器（零依赖，仅用 Node 内置模块）
// 作用：替代腾讯云 COS —— 浏览器上传/管理视频（会话密码校验）+ 客户端拉取列表与按 Range 取流播放。
//
// 启动：  node server/server.cjs
// 环境变量（可选）：
//   PORT             监听端口，默认 8420
//   HOST             监听地址，默认 0.0.0.0（对外可被局域网 IP 访问）
//   MEDIA_DIR        视频存储目录，默认 ./media（相对本文件）
//   UPLOAD_PASSWORD  访问/管理密码，默认 075627（网页端为 6 位数字）
//   SESSION_TTL_HOURS 登录会话有效期（小时），默认 12
//
// 网页端鉴权流程：
//   GET  /            密码门（6 格输入）→ POST /api/auth 校验 → 下发 HttpOnly 会话 Cookie
//                     校验通过后才渲染「上传 + 视频库」；GET /api/session 用于免密续用会话
//   POST /api/logout  退出登录，清 Cookie
//   兼容：原有 x-upload-password 请求头依然被所有写接口接受；
//         /api/list 与 /media/* 默认公开，供 Electron 客户端匿名获取片单与播放。
//
// 客户端（Electron）对接：把 electron/main.cjs 里的 SERVER_BASE 改成本机局域网 IP，
//   例如 http://192.168.1.100:8420 —— 云端模式下 cloudScan/cloudSign 全部走这里。
const http = require('http')
const fs = require('fs')
const fsp = require('fs/promises')
const path = require('path')
const crypto = require('crypto')

const PORT = Number(process.env.PORT || 8420)
const HOST = process.env.HOST || '0.0.0.0'
const MEDIA_DIR = path.resolve(__dirname, process.env.MEDIA_DIR || 'media')
const UPLOAD_PASSWORD = String(process.env.UPLOAD_PASSWORD || '075627')
// 片单/取流默认公开（客户端 Electron 匿名拉列表与播放不需要密码）；
// 只有上传/删除/重命名/改封面这些管理操作才校验密码。
// 若要连片单也锁上，启动时加 PROTECT_LIST=1（届时客户端需带 x-upload-password 头）。
const PROTECT_LIST = process.env.PROTECT_LIST === '1'

/* ---------- 测速样本：固定文件，与片库解耦（稀疏文件，不占实际磁盘） ---------- */
const TEST_FILE = path.resolve(__dirname, process.env.TEST_FILE || 'test.mp4')
const TEST_SIZE = Number(process.env.TEST_FILE_BYTES || 1024 * 1024 * 1024) // 1 GiB
let TEST_FILE_SIZE = 0
function ensureTestFile() {
  try {
    const st = fs.statSync(TEST_FILE)
    if (st.isFile() && st.size >= 1024 * 1024) {
      TEST_FILE_SIZE = st.size
      return
    }
  } catch {
    /* 不存在，下面创建 */
  }
  try {
    fs.writeFileSync(TEST_FILE, '')
    fs.truncateSync(TEST_FILE, TEST_SIZE) // 稀疏扩展，读取时为零字节，几乎不占空间
    TEST_FILE_SIZE = TEST_SIZE
    console.log(`  测速样本已创建: ${TEST_FILE} (${TEST_SIZE} bytes)`)
  } catch (e) {
    console.warn('  测速样本创建失败:', e.message)
  }
}

/* ---------- 会话：内存 Map<token, 过期时间戳>，服务重启即全部失效 ---------- */
const COOKIE_NAME = 'ms_sid'
const SESSION_TTL = Number(process.env.SESSION_TTL_HOURS || 12) * 3600 * 1000
const sessions = new Map()
const LOGIN_FAILS = new Map() // ip -> { n, until }
const MAX_FAILS = 5
const LOCK_MS = 60 * 1000

function issueSession() {
  const token = crypto.randomBytes(24).toString('hex')
  sessions.set(token, Date.now() + SESSION_TTL)
  return token
}

function readCookie(req, name) {
  const raw = req.headers.cookie || ''
  const m = new RegExp('(?:^|;\\s*)' + name + '=([^;]+)').exec(raw)
  return m ? decodeURIComponent(m[1]) : ''
}

// 返回有效会话 token；命中即滑动续期，过期则顺手清理
function sessionOf(req) {
  const token = readCookie(req, COOKIE_NAME)
  if (!token) return ''
  const exp = sessions.get(token)
  if (!exp) return ''
  if (exp < Date.now()) {
    sessions.delete(token)
    return ''
  }
  sessions.set(token, Date.now() + SESSION_TTL)
  return token
}

function sessionCookie(token, maxAgeSec) {
  const base = `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax`
  return maxAgeSec ? `${base}; Max-Age=${maxAgeSec}` : `${base}; Max-Age=0`
}

const VIDEO_EXT = /\.(mp4|webm|mkv|mov|m4v)$/i
const MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
}

// 把请求里的相对 key 安全解析成 media 下的绝对路径，越界（.. / 绝对路径）返回 null
function safeResolve(rel) {
  const clean = decodeURIComponent(String(rel || ''))
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
  if (!clean || clean.includes('..')) return null
  const abs = path.resolve(MEDIA_DIR, clean)
  const rootWithSep = MEDIA_DIR.endsWith(path.sep) ? MEDIA_DIR : MEDIA_DIR + path.sep
  if (abs !== MEDIA_DIR && !abs.startsWith(rootWithSep)) return null // 逃出 media 目录
  return abs
}

/* ---------- 列视频：扫描 media 根，根层文件=独立视频，子目录=合集 ---------- */
async function buildItem(relKey) {
  const name = path.basename(relKey).replace(VIDEO_EXT, '')
  const posixKey = relKey.split(path.sep).join('/')
  const coverRel = '.player/' + posixKey.replace(/\.[^.]+$/, '') + '.jpg'
  let coverKey = null
  try {
    await fsp.access(path.join(MEDIA_DIR, coverRel))
    coverKey = coverRel
  } catch {
    /* 无封面 */
  }
  let size = 0
  try {
    size = (await fsp.stat(path.join(MEDIA_DIR, relKey))).size
  } catch {
    /* 取不到大小就给 0，前端测速会退回单线程 */
  }
  return { name, cloudKey: posixKey, coverKey, size }
}

async function listTree() {
  const byName = (a, b) => a.name.localeCompare(b.name, 'zh')
  const out = { videos: [], collections: [] }
  let entries
  try {
    entries = await fsp.readdir(MEDIA_DIR, { withFileTypes: true })
  } catch {
    return out
  }
  const colMap = new Map()
  for (const e of entries) {
    if (e.name === '.player') continue
    const abs = path.join(MEDIA_DIR, e.name)
    if (e.isFile() && VIDEO_EXT.test(e.name)) {
      out.videos.push(await buildItem(e.name))
    } else if (e.isDirectory()) {
      try {
        const sub = await fsp.readdir(abs, { withFileTypes: true })
        const vids = []
        for (const s of sub) {
          if (s.isFile() && VIDEO_EXT.test(s.name)) {
            vids.push(await buildItem(path.join(e.name, s.name)))
          }
        }
        vids.sort(byName)
        // 空目录也列出来：新建的空合集需要在管理页可见、可上传
        colMap.set(e.name, { name: e.name, videos: vids })
      } catch {
        /* 不可读子目录跳过 */
      }
    }
  }
  out.videos.sort(byName)
  out.collections = [...colMap.values()].sort(byName)
  return out
}

/* ---------- 主题协同：外部页跟随宿主窗口（Electron 主窗口）的深浅 ----------
 * 信号优先级：URL ?theme=dark|light  >  父窗口 postMessage({__theme:true|false})  >  系统 prefers-color-scheme
 * 页内色板统一挂到 :root[data-theme="dark|light"]；本脚本在 <style> 之前同步执行，避免首帧闪烁。*/
const THEME_BOOT = `<script>(function(){
var q=new URLSearchParams(location.search).get('theme');
function apply(t){document.documentElement.setAttribute('data-theme',t)}
apply(q==='dark'||q==='light'?q:(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light'));
window.__setTheme=apply;
addEventListener('message',function(e){var d=e.data;if(d&&typeof d.__theme==='boolean')apply(d.__theme?'dark':'light')});
})();</script>`

/* ---------- 滚动条自绘：对齐产品样式（8px 细条 + 圆头 + 透明轨道） ----------
 * 默认给深色半透明值，data-theme="light" 时换浅色，与各页“深色为底、浅色覆盖”的结构一致；
 * 只用 ::-webkit-scrollbar 系列：Chromium 121+ 一旦设了 scrollbar-color 会改走标准绘制并忽略 webkit 规则。*/
const SCROLL_CSS = `
  :root{--sb:rgba(255,255,255,.34);--sb-h:rgba(255,255,255,.6)}
  :root[data-theme="light"]{--sb:rgba(22,24,35,.34);--sb-h:rgba(22,24,35,.6)}
  ::-webkit-scrollbar{width:8px;height:8px}
  ::-webkit-scrollbar-thumb{background:var(--sb);border-radius:4px}
  ::-webkit-scrollbar-thumb:hover{background:var(--sb-h)}
  ::-webkit-scrollbar-track,::-webkit-scrollbar-corner{background:transparent}
`

/* ---------- 管理台页面：先密码门（6 格输入），通过后再显示上传 + 视频库 ---------- */
const UPLOAD_HTML = `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0f0f0f">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f2f3f6">
<title>媒体服务器 · 管理</title>${THEME_BOOT}
<style>${SCROLL_CSS}
  /* 语义色板：data-theme 由 THEME_BOOT 决议（宿主窗口优先，其次系统偏好） */
  :root,:root[data-theme="dark"]{
    --bg:#0f0f0f; --card:#252632; --line:#33343f;
    --fg:#ffffff; --fg2:#e6e6ea; --fg3:#dcdce2; --dim:#9a9aa0; --muted:#7a7a82;
    --acc:#fe2c55; --on-acc:#ffffff; --ok:#13c15a; --err:#ff4c13; --warn:#ff6a3d; --danger:#e5484d;
    --field:#161823; --track:#161823; --line-2:#3a3b47; --line-3:#4a4b58;
    --chip:#33343f; --chip-hover:#41424c; --hover:#2c2d3a;
    --sheet:#1b1c25; --sheet-line:#262733; --sheet-active:#252633;
    --code-bg:#1b1c26; --code-fg:#b9b9c2; --code-line:#2c2d38; --code-dim:#8f8f99;
    --overlay:rgba(0,0,0,.6); --scrim:rgba(0,0,0,.82); --shadow:rgba(0,0,0,.5);
    --player:#16161c; --player-line:#2c2d3a; --player-fg:#d8d8de;
    color-scheme:dark;
  }
  :root[data-theme="light"]{
      --bg:#f2f3f6; --card:#ffffff; --line:#e4e5e9;
      --fg:#17181c; --fg2:#2b2c31; --fg3:#3a3b40; --dim:#6b6c74; --muted:#8a8b93;
      --acc:#fe2c55; --on-acc:#ffffff; --ok:#0f9e48; --err:#d93a0b; --warn:#c2410c; --danger:#d92d20;
      --field:#f5f6f8; --track:#e9ebef; --line-2:#cfd2da; --line-3:#b9bdc7;
      --chip:#eceef2; --chip-hover:#e1e3e9; --hover:#f1f2f5;
      --sheet:#ffffff; --sheet-line:#eceef2; --sheet-active:#f2f3f6;
      --code-bg:#f1f2f5; --code-fg:#4b4c54; --code-line:#e1e3e9; --code-dim:#6b6c74;
      --overlay:rgba(18,18,22,.35); --scrim:rgba(12,12,15,.55); --shadow:rgba(20,20,24,.16);
      --player:#f7f8fa; --player-line:#e4e5e9; --player-fg:#2b2c31;
      color-scheme:light;
  }
  *{box-sizing:border-box}
  body{font-family:"HarmonyOS Sans SC","Microsoft YaHei",system-ui,sans-serif;background:var(--bg);color:var(--fg);margin:0;padding:0}
  [hidden]{display:none!important}
  /* --- 密码门 --- */
  .gate{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}
  .gatecard{width:100%;max-width:380px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:32px 26px 26px;text-align:center}
  .lock{width:52px;height:52px;margin:0 auto 16px;border-radius:15px;background:var(--acc);display:flex;align-items:center;justify-content:center;box-shadow:0 8px 22px rgba(254,44,85,.28)}
  .lock svg{width:24px;height:24px;stroke:var(--on-acc);stroke-width:2;fill:none;stroke-linecap:round;stroke-linejoin:round}
  .gatecard h1{font-size:19px;margin:0 0 6px;font-weight:600}
  .gatecard .tip{margin:0;font-size:13px;color:var(--dim)}
  .otp{display:flex;gap:9px;justify-content:center;margin:24px 0 0}
  .otp input{width:44px;height:56px;text-align:center;font-size:23px;font-weight:600;color:var(--fg);background:var(--field);border:1px solid var(--line-2);border-radius:12px;outline:none;padding:0;transition:border-color .15s,box-shadow .15s,transform .15s;-webkit-appearance:none;appearance:none}
  .otp input:focus{border-color:var(--acc);box-shadow:0 0 0 3px rgba(254,44,85,.16)}
  .otp input:not(:placeholder-shown){border-color:var(--line-3)}
  .otp.error input{border-color:var(--err)}
  .otp.error{animation:shake .34s}
  @keyframes shake{0%,100%{transform:translateX(0)}20%{transform:translateX(-7px)}40%{transform:translateX(7px)}60%{transform:translateX(-4px)}80%{transform:translateX(4px)}}
  .hint{min-height:19px;margin:12px 0 0;font-size:12.5px;color:var(--dim);transition:color .15s}
  .hint.bad{color:var(--warn)}
  /* --- 主体 --- */
  .wrap{max-width:760px;margin:40px auto;padding:0 20px}
  .top{display:flex;align-items:center;gap:12px;margin-bottom:4px}
  .top h1{font-size:20px;margin:0}
  .sub{color:var(--dim);font-size:13px;margin:0 0 8px}
  .card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px;margin-top:16px}
  .card h2{font-size:15px;margin:0 0 14px;font-weight:600}
  label{font-size:13px;color:var(--fg2);display:block;margin-bottom:6px}
  input[type=file]{color:var(--muted);font-size:13px;margin-bottom:10px;max-width:100%}
  input[type=file]::file-selector-button{margin-right:10px;padding:6px 12px;border-radius:8px;border:1px solid var(--line-2);background:var(--chip);color:var(--fg2);font-size:12.5px;font-family:inherit;cursor:pointer;transition:background .15s}
  input[type=file]::file-selector-button:hover{background:var(--chip-hover)}
  button{padding:8px 14px;border-radius:9px;border:none;background:var(--acc);color:var(--on-acc);font-size:13px;cursor:pointer;font-family:inherit}
  button:disabled{opacity:.5;cursor:not-allowed}
  button.mini,.acts a.mini{background:var(--chip);color:var(--fg2);padding:5px 10px;font-size:12px;border-radius:9px;border:none;cursor:pointer;font-family:inherit;line-height:1.5;text-decoration:none}
  button.mini:hover,.acts a.mini:hover{background:var(--chip-hover)}
  .row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}
  .grow{flex:1}
  .qsum{color:var(--dim);font-size:12px;margin:12px 0 2px}
  #queue{display:flex;flex-direction:column;gap:10px}
  .grp{display:flex;flex-direction:column;gap:2px}
  .grphead{display:flex;align-items:baseline;gap:8px;font-size:12.5px;color:var(--fg2);font-weight:600;margin-top:6px}
  .gname{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .gp{color:var(--dim);font-size:11.5px;font-weight:400;flex-shrink:0}
  .qrow{display:flex;flex-direction:column;gap:6px;padding:5px 0}
  .qrow.skip{opacity:.45}
  .qtop{display:flex;align-items:baseline;gap:10px}
  .qname{flex:1;min-width:0;font-size:13px;color:var(--fg3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .qsize{font-size:11.5px;color:var(--muted);flex-shrink:0}
  .qbot{display:flex;align-items:center;gap:10px}
  .qbot .bar{flex:1}
  .qst{font-size:11.5px;color:var(--dim);width:96px;text-align:right;flex-shrink:0}
  .chk{display:flex;align-items:center;gap:6px;font-size:13px;color:var(--fg2);margin:0}
  .bar{height:8px;border-radius:4px;background:var(--track);overflow:hidden}
  .bar i{display:block;height:100%;width:0;background:var(--acc);transition:width .15s}
  .bar i.ok{background:var(--ok)}.bar i.err{background:var(--err)}
  .sec{display:flex;align-items:center;flex-wrap:wrap;gap:10px;margin:16px 0 8px;font-size:14px;color:var(--fg);font-weight:600}
  .sec:first-child{margin-top:0}
  .sec .sectitle{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}
  .sec .acts{margin-left:auto}
  .cnt{font-size:12px;color:var(--dim);background:var(--field);border-radius:8px;padding:1px 7px;font-weight:400}
  .vrow{display:flex;align-items:center;gap:12px;padding:8px;border-radius:10px}
  .vrow:hover{background:var(--hover)}
  .vrow img,.vrow .noimg{width:96px;height:54px;border-radius:8px;object-fit:cover;background:var(--field);flex-shrink:0}
  .vmeta{flex:1;min-width:0;display:flex;flex-direction:column}
  .vname{font-size:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .vpath{font-size:11px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .acts{display:flex;gap:6px;flex-shrink:0}
  .empty{color:var(--muted);font-size:13px;text-align:center;padding:24px 0}
  /* --- 测速 --- */
  .seg{display:inline-flex;background:var(--track);border-radius:10px;padding:3px;gap:2px}
  .segbtn{padding:6px 10px;border-radius:8px;border:none;background:none;color:var(--dim);font-size:12px;font-family:inherit;cursor:pointer;transition:background .15s,color .15s;white-space:nowrap}
  .segbtn.on{background:var(--card);color:var(--fg);font-weight:600;box-shadow:0 1px 3px rgba(0,0,0,.12)}
  .segbtn{min-width:30px;text-align:center}
  .seglabel{font-size:12px;color:var(--dim)}
  .segpair{display:inline-flex;align-items:center;gap:8px}
  .spgrid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-top:14px}
  .spbox{background:var(--field);border-radius:10px;padding:10px 12px}
  .spk{font-size:11.5px;color:var(--dim)}
  .spv{font-size:18px;font-weight:600;margin-top:3px;font-variant-numeric:tabular-nums;letter-spacing:-.2px}
  .spv small{font-size:11px;color:var(--dim);font-weight:400;letter-spacing:0}
  #spchart{width:100%;height:76px;display:block;margin-top:12px;border-radius:10px;background:var(--field)}
  .spsrc{font-size:12px;color:var(--dim);margin-top:6px}
  .spsrc code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px;color:var(--code-fg);background:var(--code-bg);border-radius:5px;padding:1px 6px}
  .spsrc .proto{margin-left:8px;padding:1px 6px;border-radius:5px;background:var(--code-bg);color:var(--code-dim);font-size:11px;border:1px solid var(--code-line);font-family:ui-monospace,Menlo,Consolas,monospace}
  .spsrc .proto:empty{display:none}
  /* --- 自定义选择器（替代原生 select） --- */
  .picker{width:100%;display:flex;align-items:center;gap:8px;padding:11px 14px;border-radius:11px;border:1px solid var(--line-2);background:var(--field);color:var(--fg2);font-size:13.5px;font-family:inherit;text-align:left;cursor:pointer;margin-bottom:14px}
  .picker span:first-child{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .picker .chev{color:var(--muted);font-size:11px;flex-shrink:0}
  .sheetwrap{position:fixed;inset:0;background:var(--overlay);z-index:60;display:flex;align-items:flex-end;animation:fadein .16s ease}
  .sheet{width:100%;max-height:72vh;background:var(--sheet);border-radius:20px 20px 0 0;padding:0 0 calc(10px + env(safe-area-inset-bottom));overflow-y:auto;box-shadow:0 -12px 40px var(--shadow);animation:slideup .24s cubic-bezier(.2,.85,.3,1)}
  .sheetbar{width:38px;height:4px;border-radius:2px;background:var(--line-2);margin:8px auto 4px}
  .sheettitle{font-size:12px;color:var(--dim);text-align:center;padding:6px 0 10px;border-bottom:1px solid var(--sheet-line)}
  .sheetlist{display:flex;flex-direction:column;padding:4px 0 6px}
  .sheetitem{display:flex;align-items:center;gap:10px;padding:15px 22px;font-size:15px;color:var(--fg2);background:none;border:none;font-family:inherit;text-align:left;cursor:pointer;transition:background .12s}
  .sheetitem:active{background:var(--sheet-active)}
  .sheetitem em{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-style:normal}
  .sheetitem .check{color:var(--acc);font-size:14px;opacity:0;flex-shrink:0}
  .sheetitem.on .check{opacity:1}
  .sheetitem.on{font-weight:600}
  .sheetitem.new{color:var(--acc)}
  @keyframes fadein{from{opacity:0}to{opacity:1}}
  @keyframes slideup{from{transform:translateY(100%)}to{transform:translateY(0)}}
  /* --- 通用对话框（替代 alert / confirm / prompt） --- */
  .dlgsheet{padding:0 0 calc(14px + env(safe-area-inset-bottom))}
  .dlgtitle{font-size:15px;font-weight:600;padding:16px 22px 0}
  .dlgmsg{font-size:13.5px;color:var(--fg2);line-height:1.65;padding:10px 22px 2px;word-break:break-word;max-height:42vh;overflow-y:auto}
  .dlginput{display:block;width:calc(100% - 44px);margin:14px 22px 2px;padding:12px 13px;border-radius:10px;border:1px solid var(--line-2);background:var(--field);color:var(--fg);font-size:14px;font-family:inherit;outline:none}
  .dlginput:focus{border-color:var(--acc)}
  .dlgbtns{display:flex;gap:10px;padding:18px 22px 6px}
  .dlgbtn{flex:1;padding:13px 0;border-radius:12px;border:none;background:var(--chip);color:var(--fg2);font-size:15px;font-family:inherit;cursor:pointer}
  .dlgbtn:active{background:var(--chip-hover)}
  .dlgbtn.primary{background:var(--acc);color:var(--on-acc);font-weight:600}
  .dlgbtn.danger{background:var(--danger);color:#fff;font-weight:600}
  /* --- 预览弹层 --- */
  .playwrap{position:fixed;inset:0;background:var(--scrim);backdrop-filter:blur(6px);display:flex;align-items:center;justify-content:center;padding:20px;z-index:50}
  .playbox{width:100%;max-width:960px;background:var(--player);border:1px solid var(--player-line);border-radius:16px;overflow:hidden;box-shadow:0 24px 60px var(--shadow)}
  .playhead{display:flex;align-items:center;gap:12px;padding:12px 14px;font-size:13px;color:var(--player-fg)}
  .playhead span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  #playv{display:block;width:100%;aspect-ratio:16/9;max-height:72vh;object-fit:contain;background:#000}
  .acts a.mini{display:inline-flex;align-items:center}
  @media(max-width:560px){
    .playwrap{padding:8px}
  }
  @media(max-width:560px){
    .wrap{margin:20px auto}
    .otp{gap:7px}
    .otp input{width:40px;height:50px;font-size:20px}
    .vrow{flex-wrap:wrap}
    .vrow img,.vrow .noimg{width:84px;height:47px}
    .vmeta{flex:1 1 120px}
    .acts{width:100%;justify-content:flex-end;margin-top:6px}
    .spgrid{grid-template-columns:repeat(2,1fr)}
  }
</style></head><body>

<div id="gate" class="gate" hidden>
  <div class="gatecard">
    <div class="lock"><svg viewBox="0 0 24 24"><rect x="4" y="10.5" width="16" height="10.5" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15.8" r="1.1"/></svg></div>
    <h1>媒体服务器</h1>
    <p class="tip">请输入 6 位访问密码</p>
    <div class="otp" id="otp">
      <input type="password" inputmode="numeric" maxlength="1" autocomplete="off" placeholder="&nbsp;">
      <input type="password" inputmode="numeric" maxlength="1" autocomplete="off" placeholder="&nbsp;">
      <input type="password" inputmode="numeric" maxlength="1" autocomplete="off" placeholder="&nbsp;">
      <input type="password" inputmode="numeric" maxlength="1" autocomplete="off" placeholder="&nbsp;">
      <input type="password" inputmode="numeric" maxlength="1" autocomplete="off" placeholder="&nbsp;">
      <input type="password" inputmode="numeric" maxlength="1" autocomplete="off" placeholder="&nbsp;">
    </div>
    <p class="hint" id="ghint"></p>
  </div>
</div>

<div id="main" class="wrap" hidden>
  <div class="top"><h1 class="grow">媒体服务器 · 管理</h1><button id="logout" class="mini">退出</button></div>
  <p class="sub">上传（多文件/整个文件夹，逐个进度）与云端管理（删除、重命名）。</p>
  <div class="card">
    <h2>上传视频</h2>
    <label>上传到</label>
    <input type="hidden" id="target" value="">
    <button type="button" id="targetBtn" class="picker">
      <span id="targetLabel">根目录（作为独立视频）</span>
      <span class="chev">▾</span>
    </button>
    <label>选择视频文件（可多选）</label>
    <input id="files" type="file" multiple accept="video/*,.mkv">
    <label>或选择整个文件夹（文件夹名=合集名，会覆盖上面的选择）</label>
    <input id="dir" type="file" webkitdirectory multiple>
    <div class="row" style="margin-top:8px">
      <label class="chk"><input type="checkbox" id="force"> 覆盖已存在的视频</label>
      <span class="grow"></span>
      <button id="go">开始上传</button>
    </div>
    <div id="qsum" class="qsum"></div>
    <div id="queue"></div>
  </div>
  <div class="card">
    <div class="row"><h2 class="grow" style="margin:0">视频库</h2><button id="refresh" class="mini">刷新</button></div>
    <div id="lib" style="margin-top:8px">加载中…</div>
  </div>
  <div class="card">
    <h2 style="margin:0">下载测速</h2>
    <div class="spsrc">样本 <code>test.mp4</code><span class="proto" id="spproto"></span></div>
    <div class="row" style="margin-top:12px">
      <span class="segpair">
        <span class="seglabel">线程</span>
        <span class="seg" id="spthreads" data-v="8">
          <button type="button" class="segbtn" data-v="2">2</button>
          <button type="button" class="segbtn" data-v="4">4</button>
          <button type="button" class="segbtn on" data-v="8">8</button>
          <button type="button" class="segbtn" data-v="16">16</button>
        </span>
      </span>
      <span class="segpair">
        <span class="seglabel">时长</span>
        <span class="seg" id="sptime" data-v="8000">
          <button type="button" class="segbtn" data-v="5000">5s</button>
          <button type="button" class="segbtn on" data-v="8000">8s</button>
          <button type="button" class="segbtn" data-v="15000">15s</button>
        </span>
      </span>
      <button id="spgo">开始测速</button>
    </div>
    <div class="spgrid">
      <div class="spbox"><div class="spk">当前</div><div class="spv" id="spnow">—</div></div>
      <div class="spbox"><div class="spk">平均</div><div class="spv" id="spavg">—</div></div>
      <div class="spbox"><div class="spk">峰值</div><div class="spv" id="spmax">—</div></div>
      <div class="spbox"><div class="spk">已下载</div><div class="spv" id="spdone">—</div></div>
    </div>
    <canvas id="spchart"></canvas>
  </div>
</div>

<div id="dlg" class="sheetwrap" hidden>
  <div class="sheet dlgsheet" role="dialog" aria-modal="true">
    <div class="sheetbar"></div>
    <div class="dlgtitle" id="dlgTitle"></div>
    <div class="dlgmsg" id="dlgMsg"></div>
    <input id="dlgInput" class="dlginput" type="text" autocomplete="off" hidden>
    <div class="dlgbtns">
      <button type="button" id="dlgCancel" class="dlgbtn">取消</button>
      <button type="button" id="dlgOk" class="dlgbtn primary">确定</button>
    </div>
  </div>
</div>

<div id="sheet" class="sheetwrap" hidden>
  <div class="sheet" role="dialog" aria-modal="true">
    <div class="sheetbar"></div>
    <div class="sheettitle">上传到</div>
    <div id="sheetlist" class="sheetlist"></div>
  </div>
</div>

<div id="playwrap" class="playwrap" hidden>
  <div class="playbox">
    <div class="playhead"><span id="playname"></span><button id="playclose" class="mini">关闭</button></div>
    <video id="playv" controls playsinline preload="metadata"></video>
  </div>
</div>

<script>
(function(){
  var $ = function(s){ return document.querySelector(s) }
  function esc(s){ return String(s).replace(/[&<>"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c] }) }
  var gateEl = $('#gate'), mainEl = $('#main'), otpEl = $('#otp'), hintEl = $('#ghint'), sheetEl = $('#sheet')
  var cells = Array.prototype.slice.call(otpEl.querySelectorAll('input'))
  var logging = false

  /* ---------- 视图切换 ---------- */
  function toGate(msg){
    mainEl.hidden = true; gateEl.hidden = false;
    cells.forEach(function(c){ c.value = '' });
    hintEl.textContent = msg || ''; hintEl.className = 'hint' + (msg ? ' bad' : '');
    setTimeout(function(){ cells[0].focus() }, 50);
  }
  async function toMain(){
    gateEl.hidden = true; mainEl.hidden = false;
    hintEl.textContent = ''; hintEl.className = 'hint';
    await load();
    initSpProto();
  }

  /* ---------- 登录 ---------- */
  function shake(){
    otpEl.classList.add('error');
    setTimeout(function(){ otpEl.classList.remove('error') }, 400);
  }
  function bad(msg){
    shake();
    hintEl.textContent = msg; hintEl.className = 'hint bad';
    cells.forEach(function(c){ c.value = '' });
    cells[0].focus();
  }
  async function login(){
    if(logging) return;
    var pass = cells.map(function(c){ return c.value }).join('');
    if(pass.length < 6){ bad('请输入完整的 6 位密码'); return }
    logging = true; hintEl.textContent = '验证中…'; hintEl.className = 'hint';
    try{
      var r = await fetch('/api/auth', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ password: pass }) });
      if(r.ok){ logging = false; await toMain(); return }
      var d = {};
      try{ d = await r.json() }catch(e){}
      if(r.status === 429) bad('尝试次数过多，请 ' + (d.retryAfter || 60) + ' 秒后再试');
      else if(r.status === 401) bad('密码错误，请重试');
      else bad('验证失败（' + r.status + '）');
    }catch(e){
      bad('网络异常，请重试');
    }
    logging = false;
  }

  /* ---------- 6 格输入交互：自动跳格 / 退格回退 / 粘贴分发 / 填满自动提交 ---------- */
  cells.forEach(function(c, i){
    c.addEventListener('input', function(){
      var v = c.value.replace(/\\D/g, '');
      c.value = v ? v.slice(-1) : '';
      if(c.value && i < cells.length - 1) cells[i + 1].focus();
      if(cells.every(function(x){ return x.value })) login();
    });
    c.addEventListener('keydown', function(e){
      if(e.key === 'Backspace'){
        if(!c.value && i > 0){ cells[i - 1].value = ''; cells[i - 1].focus(); e.preventDefault() }
        return;
      }
      if(e.key === 'ArrowLeft' && i > 0){ cells[i - 1].focus(); e.preventDefault() }
      else if(e.key === 'ArrowRight' && i < cells.length - 1){ cells[i + 1].focus(); e.preventDefault() }
      else if(e.key === 'Enter'){ login(); e.preventDefault() }
    });
    c.addEventListener('focus', function(){ try{ c.select() }catch(e){} });
    c.addEventListener('paste', function(e){
      e.preventDefault();
      var t = ((e.clipboardData || window.clipboardData).getData('text') || '').replace(/\\D/g, '').slice(0, 6);
      if(!t) return;
      t.split('').forEach(function(ch, k){ if(cells[k]) cells[k].value = ch });
      cells[Math.min(t.length, 5)].focus();
      if(t.length === 6) login();
    });
  });

  $('#logout').onclick = async function(){
    try{ await fetch('/api/logout', { method:'POST' }) }catch(e){}
    toGate('已退出登录');
  };

  /* ---------- 上传队列 ---------- */
  function force(){ return $('#force').checked }
  function fmtSize(n){ if(n>=1073741824) return (n/1073741824).toFixed(2)+' GB'; if(n>=1048576) return (n/1048576).toFixed(1)+' MB'; if(n>=1024) return (n/1024).toFixed(0)+' KB'; return n+' B' }
  function pickFiles(){
    var d = $('#dir').files;
    var src = (d && d.length) ? d : $('#files').files;
    return Array.prototype.filter.call(src, function(f){ return /\\.(mp4|webm|mkv|mov|m4v)$/i.test(f.name) })
  }
  // 选了目标合集：所有文件平铺进该合集；没选：文件夹上传保持「文件夹名=合集名」
  function relPath(f, target){
    var rel = (f.webkitRelativePath || f.name).replace(/^\\/+/, '');
    if(target) return target + '/' + f.name;
    return rel;
  }
  function groupOf(p){ var i = p.indexOf('/'); return i < 0 ? '独立视频' : p.slice(0, i) }

  var existing = {}, queue = [], groupEls = {};
  async function refreshExisting(){
    try{
      var r = await fetch('/api/list');
      if(r.status === 401){ toGate('登录已过期，请重新输入密码'); return }
      var d = await r.json(); existing = {};
      (d.videos||[]).forEach(function(v){ existing[v.cloudKey] = 1 });
      (d.collections||[]).forEach(function(c){ c.videos.forEach(function(v){ existing[v.cloudKey] = 1 }) });
    }catch(e){}
  }
  async function onPick(){
    await refreshExisting();
    var t = $('#target').value;
    if(t === '__new__') t = '';
    queue = pickFiles().map(function(f){
      var p = relPath(f, t);
      return { file:f, path:p, size:f.size, group:groupOf(p), exists:!!existing[p], loaded:0 };
    });
    renderQueue();
  }
  function renderQueue(){
    groupEls = {};
    if(!queue.length){ $('#queue').innerHTML=''; $('#qsum').textContent=''; return }
    var groups = {}, order = [];
    queue.forEach(function(it, i){ it._i = i; if(!groups[it.group]){ groups[it.group] = []; order.push(it.group) } groups[it.group].push(it) });
    var skipped = queue.filter(function(x){ return x.exists && !force() }).length;
    var bytes = queue.reduce(function(a, x){ return a + x.size }, 0);
    var sum = queue.length + ' 个文件 · ' + fmtSize(bytes);
    if(skipped) sum += ' · ' + skipped + ' 个已存在将跳过';
    $('#qsum').textContent = sum;

    var html = '';
    order.forEach(function(g){
      var items = groups[g];
      // 只有一个文件时不显示组标题：避免「独立视频」这种没信息量的行，也避免进度重复两遍
      var showHead = items.length > 1;
      html += '<div class="grp">';
      if(showHead){
        html += '<div class="grphead"><span class="gname">' + esc(g) + '</span><span class="gp">0%</span></div>';
      }
      items.forEach(function(it){
        var skip = it.exists && !force();
        html += '<div class="qrow' + (skip ? ' skip' : '') + '" data-i="' + it._i + '">'
          + '<div class="qtop"><span class="qname" title="' + esc(it.path) + '">' + esc(it.path.split('/').pop()) + '</span>'
          + '<span class="qsize">' + fmtSize(it.size) + '</span></div>'
          + '<div class="qbot"><div class="bar"><i></i></div>'
          + '<span class="qst">' + (it.exists ? '已存在' : '待上传') + '</span></div></div>';
      });
      html += '</div>';
    });
    $('#queue').innerHTML = html;
    var gEls = document.querySelectorAll('#queue .grp');
    order.forEach(function(g, idx){ groupEls[g] = gEls[idx] });
    queue.forEach(function(it){
      var r = document.querySelector('#queue .qrow[data-i="' + it._i + '"]');
      it.rowEl = r; it.barEl = r.querySelector('.bar i'); it.stEl = r.querySelector('.qst');
    });
  }
  function refreshGroupBar(g){
    var el = groupEls[g]; if(!el) return;
    var gp = el.querySelector('.gp'); if(!gp) return; // 单个文件时没有组标题
    var tot = 0, acc = 0;
    queue.forEach(function(x){ if(x.group===g){ tot += x.size; acc += x.size * (x.loaded||0) / 100 } });
    gp.textContent = (tot ? Math.round(acc/tot*100) : 0) + '%';
  }
  function makeThumb(file){
    return new Promise(function(resolve){
      var url = URL.createObjectURL(file), v = document.createElement('video'), settled = false
      var done = function(val){ if(settled) return; settled = true; v.removeAttribute('src'); v.load(); URL.revokeObjectURL(url); resolve(val) }
      v.muted = true; v.preload = 'metadata'
      v.onloadedmetadata = function(){ if(!isFinite(v.duration) || !v.videoWidth) return done(null); try{ v.currentTime = Math.min(1, v.duration*0.1) }catch(e){ done(null) } }
      v.onseeked = function(){ try{ var c = document.createElement('canvas'); c.width=480; c.height=270; var ctx=c.getContext('2d'); var s=Math.max(480/v.videoWidth, 270/v.videoHeight), w=v.videoWidth*s, h=v.videoHeight*s; ctx.drawImage(v,(480-w)/2,(270-h)/2,w,h); done(c.toDataURL('image/jpeg',0.75)) }catch(e){ done(null) } }
      v.onerror = function(){ done(null) }
      setTimeout(function(){ done(null) }, 10000)
      v.src = url
    })
  }
  async function uploadThumb(it){
    var dataUrl = await makeThumb(it.file); if(!dataUrl) return
    try{ await fetch('/api/thumb?path=' + encodeURIComponent(it.path), { method:'POST', body:dataUrl }) }catch(e){}
  }
  var SEG_MIN = 8 * 1048576; // ≥8MB 走分片并发
  var SEG_PARTS = 4;

  function fmtRate(bps){
    if(bps >= 1048576) return (bps / 1048576).toFixed(1) + 'M/s';
    return Math.max(1, Math.round(bps / 1024)) + 'K/s';
  }
  function paint(it, loaded, total, spd){
    it.loaded = total ? Math.round(loaded / total * 100) : 0;
    it.barEl.style.width = it.loaded + '%';
    it.stEl.textContent = it.loaded + '%' + (spd > 0 ? ' · ' + fmtRate(spd) : '');
    refreshGroupBar(it.group);
  }

  // 单请求整段上传（小文件）
  function uploadSingle(it){
    return new Promise(function(res){
      var fill = it.barEl, em = it.stEl;
      var xhr = new XMLHttpRequest();
      xhr.open('POST', '/api/upload?path=' + encodeURIComponent(it.path));
      // 实时速率：每 0.6s 用增量算一次，让「慢」能看出是网络慢还是卡住
      var lastT = 0, lastB = 0, spd = 0;
      xhr.upload.onprogress = function(e){
        if(!e.lengthComputable) return;
        var now = performance.now();
        if(!lastT){ lastT = now; lastB = e.loaded }
        if(now - lastT >= 600){ spd = (e.loaded - lastB) / ((now - lastT) / 1000); lastT = now; lastB = e.loaded }
        paint(it, e.loaded, e.total, spd);
      };
      xhr.onload = function(){
        if(xhr.status === 200){ fill.style.width='100%'; fill.classList.add('ok'); em.textContent='完成'; it.loaded=100; uploadThumb(it) }
        else if(xhr.status === 401){ fill.classList.add('err'); em.textContent='未登录'; toGate('登录已过期，请重新输入密码') }
        else { fill.classList.add('err'); em.textContent='失败 '+xhr.status }
        refreshGroupBar(it.group); res(xhr.status===200)
      };
      xhr.onerror = function(){ fill.classList.add('err'); em.textContent='网络错误'; res(false) };
      xhr.send(it.file);
    })
  }

  // 分片并发上传（大文件）：按字节切成 N 段同时发，服务端按偏移写入临时文件，成功后原子改名
  function uploadSegmented(it){
    return new Promise(function(resolve){
      var size = it.file.size;
      var parts = [], i, chunk = Math.ceil(size / SEG_PARTS);
      for(i = 0; i < SEG_PARTS; i++){
        var s = i * chunk, e = Math.min(size, s + chunk);
        if(s >= size) break;
        parts.push({ start: s, end: e, loaded: 0 });
      }
      var loaded = 0, lastT = 0, lastB = 0, spd = 0, done = false;
      var enc = encodeURIComponent(it.path);

      function tally(){
        var sum = 0;
        for(var k = 0; k < parts.length; k++) sum += parts[k].loaded;
        loaded = sum;
        var now = performance.now();
        if(!lastT){ lastT = now }
        if(now - lastT >= 600){ spd = (loaded - lastB) / ((now - lastT) / 1000); lastT = now; lastB = loaded }
        paint(it, loaded, size, spd);
      }
      function finish(ok){
        if(done) return; done = true;
        if(ok){ it.barEl.style.width='100%'; it.barEl.classList.add('ok'); it.stEl.textContent='完成'; it.loaded=100; uploadThumb(it) }
        else { it.barEl.classList.add('err'); it.stEl.textContent='上传失败' }
        refreshGroupBar(it.group); resolve(ok);
      }
      function post(part){
        return new Promise(function(ok){
          var xhr = new XMLHttpRequest();
          xhr.open('POST', '/api/upload/part?path=' + enc + '&offset=' + part.start);
          xhr.upload.onprogress = function(e){
            if(e.lengthComputable){ part.loaded = e.loaded; tally() }
          };
          xhr.onload = function(){
            if(xhr.status === 200){ part.loaded = part.end - part.start; tally(); ok(true) }
            else { if(xhr.status === 401) toGate('登录已过期，请重新输入密码'); ok(false) }
          };
          xhr.onerror = function(){ ok(false) };
          xhr.send(it.file.slice(part.start, part.end));
        });
      }

      (async function(){
        try{
          var r = await fetch('/api/upload/init?path=' + enc + '&size=' + size, { method:'POST' });
          if(!r.ok) return finish(false);
        }catch(e){ return finish(false) }

        var results = await Promise.all(parts.map(post));
        if(results.every(function(x){ return x })){
          try{
            var d = await fetch('/api/upload/done?path=' + enc + '&size=' + size, { method:'POST' });
            return finish(d.ok);
          }catch(e){ return finish(false) }
        }
        try{ await fetch('/api/upload/abort?path=' + enc, { method:'POST' }) }catch(e){}
        finish(false);
      })();
    });
  }

  function uploadOne(it){
    it.loaded = 0; it.rowEl.classList.remove('skip'); it.stEl.textContent = '0%';
    return it.file.size >= SEG_MIN ? uploadSegmented(it) : uploadSingle(it);
  }
  $('#files').onchange = onPick;
  $('#dir').onchange = onPick;
  $('#force').onchange = renderQueue;
  $('#targetBtn').onclick = openSheet;
  sheetEl.onclick = function(e){ if(e.target === sheetEl) closeSheet() };
  document.addEventListener('keydown', function(e){
    if(e.key !== 'Escape') return;
    if(!dlgEl.hidden){ closeDlg(dlgCur ? dlgCur.cancelValue : null); return }
    if(!sheetEl.hidden) closeSheet();
  });
  $('#go').onclick = async function(){
    if(!queue.length){ await uiAlert('请先选择要上传的文件'); return }
    var todo = queue.filter(function(x){ return !x.exists || force() });
    if(!todo.length){ await uiAlert('所选文件都已存在（勾选“覆盖已存在”可强制重传）'); return }
    $('#go').disabled = true;
    for(var i=0;i<todo.length;i++){ await uploadOne(todo[i]) }
    $('#go').disabled = false;
    await refreshExisting();
    // 只刷新视频库，不重排队列：重排会把刚传完的行改成「已存在」并置灰，看起来像没传成功
    queue.forEach(function(it){ it.exists = !!existing[it.path]; });
    load();
  }

  /* ---------- 视频库 ---------- */
  function videoRow(v){
    var img = v.coverKey ? '<img src="/media/' + encodeURIComponent(v.coverKey) + '" alt="">' : '<span class="noimg"></span>';
    var url = '/media/' + encodeURIComponent(v.cloudKey);
    var file = esc(v.cloudKey.split('/').pop());
    return '<div class="vrow">' + img +
      '<div class="vmeta"><span class="vname">' + esc(v.name) + '</span><span class="vpath">' + esc(v.cloudKey) + '</span></div>' +
      '<span class="acts">' +
        '<button class="mini pv" data-k="' + esc(v.cloudKey) + '" data-n="' + esc(v.name) + '">预览</button>' +
        '<a class="mini" href="' + url + '" download="' + file + '">下载</a>' +
        '<button class="mini rn" data-k="' + esc(v.cloudKey) + '">重命名</button>' +
        '<button class="mini del" data-k="' + esc(v.cloudKey) + '">删除</button>' +
      '</span></div>'
  }
  function render(d){
    var vs = d.videos || [], cs = d.collections || [], html = '';
    if(vs.length){ html += '<div class="sec">独立视频</div>'; vs.forEach(function(v){ html += videoRow(v) }) }
    cs.forEach(function(c){
      html += '<div class="sec"><span class="sectitle">' + esc(c.name) + '</span> <span class="cnt">' + c.videos.length + '</span>'
        + '<span class="acts">'
        + '<button class="mini upto" data-dir="' + esc(c.name) + '">上传到此</button>'
        + '<button class="mini rndir" data-dir="' + esc(c.name) + '">重命名</button>'
        + '<button class="mini deldir" data-dir="' + esc(c.name) + '">删除合集</button>'
        + '</span></div>';
      c.videos.forEach(function(v){ html += videoRow(v) });
    });
    if(!vs.length && !cs.length) html = '<p class="empty">暂无视频，请在上方上传</p>';
    $('#lib').innerHTML = html; bind();
    refreshTargets(d);
  }
  // 上传目标下拉：根目录 / 各合集 / 新建合集
  // 上传目标：自定义底部抽屉，不用原生 select（系统弹窗与深色主题完全脱节）
  var spTargets = [];
  function refreshTargets(d){
    var cur = $('#target').value;
    var cs = (d && d.collections) || [];
    spTargets = [{ value: '', label: '根目录（作为独立视频）' }];
    cs.forEach(function(c){ spTargets.push({ value: c.name, label: '合集：' + c.name }) });
    if(cur && !cs.some(function(c){ return c.name === cur })) cur = '';
    setTarget(cur);
  }
  function setTarget(v){
    v = v || '';
    $('#target').value = v;
    var hit = null;
    for(var i = 0; i < spTargets.length; i++){ if(spTargets[i].value === v) hit = spTargets[i] }
    $('#targetLabel').textContent = hit ? hit.label : '根目录（作为独立视频）';
  }
  // sheetEl 已在顶部缓存
  function openSheet(){
    var cur = $('#target').value;
    var html = spTargets.map(function(t){
      return '<button class="sheetitem' + (t.value === cur ? ' on' : '') + '" data-v="' + esc(t.value) + '">'
        + '<em>' + esc(t.label) + '</em><span class="check">✓</span></button>';
    }).join('');
    html += '<button class="sheetitem new" data-v="__new__"><em>＋ 新建合集…</em><span class="check"></span></button>';
    $('#sheetlist').innerHTML = html;
    Array.prototype.forEach.call(document.querySelectorAll('#sheetlist .sheetitem'), function(b){
      b.onclick = function(){ pickSheet(b.getAttribute('data-v')) };
    });
    sheetEl.hidden = false;
    document.body.style.overflow = 'hidden';
  }
  function closeSheet(){
    sheetEl.hidden = true;
    document.body.style.overflow = '';
  }
  async function pickSheet(v){
    closeSheet();
    if(v === '__new__'){
      var name = await uiPrompt('新合集名称', '', { title: '新建合集', ok: '创建' });
      if(name === null) return;
      name = name.trim();
      if(!name) return;
      var made = await doMkdir(name);
      if(made && queue.length) onPick();
      return;
    }
    setTarget(v);
    if(queue.length) onPick();
  }

  /* ---------- 通用对话框：替代 alert / confirm / prompt ---------- */
  var dlgEl = $('#dlg'), dlgCur = null;
  function openDlg(o){
    return new Promise(function(resolve){
      dlgCur = { resolve: resolve, input: o.input === true, cancelValue: o.cancelValue };
      $('#dlgTitle').textContent = o.title || '';
      $('#dlgTitle').hidden = !o.title;
      $('#dlgMsg').textContent = o.msg || '';
      $('#dlgMsg').hidden = !o.msg;
      var inp = $('#dlgInput');
      inp.hidden = !o.input;
      inp.value = o.value || '';
      var c = $('#dlgCancel');
      c.hidden = !o.cancel;
      c.textContent = o.cancel || '取消';
      var ok = $('#dlgOk');
      ok.textContent = o.ok || '确定';
      ok.className = 'dlgbtn ' + (o.danger ? 'danger' : 'primary');
      dlgEl.hidden = false;
      document.body.style.overflow = 'hidden';
      if(o.input){ setTimeout(function(){ inp.focus(); inp.select() }, 80) }
    });
  }
  function closeDlg(val){
    dlgEl.hidden = true;
    document.body.style.overflow = '';
    var c = dlgCur; dlgCur = null;
    if(c) c.resolve(val);
  }
  function uiAlert(msg, title){
    return openDlg({ title: title || '提示', msg: msg, ok: '知道了', cancelValue: true });
  }
  function uiConfirm(msg, o){
    o = o || {};
    return openDlg({ title: o.title || '确认', msg: msg, ok: o.ok || '确定', cancel: o.cancel || '取消', danger: !!o.danger, cancelValue: false });
  }
  function uiPrompt(msg, value, o){
    o = o || {};
    return openDlg({ title: o.title || '输入', msg: msg, ok: o.ok || '确定', cancel: o.cancel || '取消', input: true, value: value, cancelValue: null });
  }
  $('#dlgOk').onclick = function(){ closeDlg(dlgCur && dlgCur.input ? $('#dlgInput').value.trim() : true) };
  $('#dlgCancel').onclick = function(){ closeDlg(dlgCur ? dlgCur.cancelValue : null) };
  dlgEl.onclick = function(e){ if(e.target === dlgEl) closeDlg(dlgCur ? dlgCur.cancelValue : null) };
  $('#dlgInput').addEventListener('keydown', function(e){ if(e.key === 'Enter'){ e.preventDefault(); $('#dlgOk').click() } });
  async function doMkdir(name){
    var r = await fetch('/api/mkdir?name=' + encodeURIComponent(name), { method:'POST' });
    if(r.status === 401){ toGate('登录已过期，请重新输入密码'); return null }
    if(r.status === 409){ await uiAlert('已存在同名文件或合集'); return null }
    if(!r.ok){ await uiAlert('创建合集失败 ' + r.status); return null }
    await load();
    setTarget(name);
    return name;
  }
  async function doRenDir(name){
    var n = await uiPrompt('合集新名称', name, { title: '重命名合集' });
    if(n === null) return;
    n = n.trim();
    if(!n || n === name) return;
    var r = await fetch('/api/rename?from=' + encodeURIComponent(name) + '&to=' + encodeURIComponent(n), { method:'POST' });
    if(r.status === 401){ toGate('登录已过期，请重新输入密码'); return }
    if(r.status === 409){ await uiAlert('已存在同名文件或合集，请换一个名称'); return }
    if(!r.ok){ await uiAlert('重命名失败 ' + r.status); return }
    await load();
    setTarget(n);
  }
  function useTarget(name){
    setTarget(name);
    onPick();
    var fi = $('#files');
    fi.scrollIntoView({ block:'center' });
    try{ fi.click() }catch(e){}
  }
  function bind(){
    Array.prototype.forEach.call(document.querySelectorAll('#lib .del'), function(b){ b.onclick = function(){ doDel(b.getAttribute('data-k')) } });
    Array.prototype.forEach.call(document.querySelectorAll('#lib .deldir'), function(b){ b.onclick = function(){ doDel(b.getAttribute('data-dir')) } });
    Array.prototype.forEach.call(document.querySelectorAll('#lib .rn'), function(b){ b.onclick = function(){ doRen(b.getAttribute('data-k')) } });
    Array.prototype.forEach.call(document.querySelectorAll('#lib .rndir'), function(b){ b.onclick = function(){ doRenDir(b.getAttribute('data-dir')) } });
    Array.prototype.forEach.call(document.querySelectorAll('#lib .upto'), function(b){ b.onclick = function(){ useTarget(b.getAttribute('data-dir')) } });
    Array.prototype.forEach.call(document.querySelectorAll('#lib .pv'), function(b){ b.onclick = function(){ openPlay(b.getAttribute('data-k'), b.getAttribute('data-n')) } });
  }

  /* ---------- 在线预览：弹层内直接播，关闭即断开取流 ---------- */
  var playWrap = $('#playwrap'), playV = $('#playv'), playName = $('#playname');
  function openPlay(key, name){
    playName.textContent = name || key;
    playV.src = '/media/' + encodeURIComponent(key);
    playWrap.hidden = false;
    var p = playV.play();
    if(p && p.catch) p.catch(function(){});
  }
  function closePlay(){
    try{ playV.pause() }catch(e){}
    playV.removeAttribute('src');
    try{ playV.load() }catch(e){}
    playWrap.hidden = true;
  }
  $('#playclose').onclick = closePlay;
  playWrap.onclick = function(e){ if(e.target === playWrap) closePlay() };
  document.addEventListener('keydown', function(e){ if(e.key === 'Escape' && !playWrap.hidden) closePlay() });
  async function doDel(path){
    if(!(await uiConfirm('确认删除 ' + path + ' ？此操作不可恢复', { ok: '删除', danger: true }))) return;
    var r = await fetch('/api/delete?path=' + encodeURIComponent(path), { method:'POST' });
    if(r.status===401){ toGate('登录已过期，请重新输入密码'); return }
    if(!r.ok){ await uiAlert('删除失败 '+r.status); return }
    load();
  }
  async function doRen(k){
    var old = k.split('/').pop().replace(/\\.[^.]+$/, '');
    var name = await uiPrompt('新名称（不含扩展名）', old, { title: '重命名' });
    if(name===null || name.trim()==='') return;
    var r = await fetch('/api/rename?from=' + encodeURIComponent(k) + '&to=' + encodeURIComponent(name.trim()), { method:'POST' });
    if(r.status===401){ toGate('登录已过期，请重新输入密码'); return }
    if(r.status===409){ await uiAlert('重命名失败：已存在同名视频，请换一个名称'); return }
    if(!r.ok){ await uiAlert('重命名失败 '+r.status); return }
    load();
  }
  async function load(){
    try{
      var r = await fetch('/api/list');
      if(r.status === 401){ toGate('登录已过期，请重新输入密码'); return }
      render(await r.json());
    }catch(e){ $('#lib').innerHTML = '<p class="empty">加载失败</p>' }
  }
  $('#refresh').onclick = load;

  /* ---------- 下载测速：固定样本 test.mp4，按字节切成 N 段并发 Range ---------- */
  var SP_URL = '/speedtest.mp4';
  var spSize = Number('__SPEEDTEST_BYTES__') || 0;
  var spRunning = false, spCtl = null, spTick = null, spStop = null;
  // 内联分段选择器（替代原生 select）
  function setSeg(id, v){
    var el = document.getElementById(id);
    if(!el) return;
    el.setAttribute('data-v', v);
    Array.prototype.forEach.call(el.querySelectorAll('.segbtn'), function(b){
      b.classList.toggle('on', b.getAttribute('data-v') === String(v));
    });
  }
  function bindSeg(id, onChange){
    var el = document.getElementById(id);
    if(!el) return;
    Array.prototype.forEach.call(el.querySelectorAll('.segbtn'), function(b){
      b.onclick = function(){
        setSeg(id, b.getAttribute('data-v'));
        if(onChange) onChange(b.getAttribute('data-v'));
      };
    });
  }
  function fmtSpeed(bps){
    var mb = bps / 1048576;
    if(!bps) return '0 <small>MB/s</small>';
    return (mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)) + ' <small>MB/s</small>';
  }
  function drawChart(samples){
    var cv = $('#spchart'), dpr = window.devicePixelRatio || 1;
    var w = cv.clientWidth || 600, h = cv.clientHeight || 76;
    if(cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)){ cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr) }
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if(samples.length < 2) return;
    var max = Math.max.apply(null, samples) || 1;
    var px = function(i){ return 1 + i / (samples.length - 1) * (w - 2) };
    var py = function(v){ return h - 6 - (v / max) * (h - 12) };
    var i;
    ctx.beginPath(); ctx.moveTo(px(0), py(samples[0]));
    for(i = 1; i < samples.length; i++) ctx.lineTo(px(i), py(samples[i]));
    ctx.lineTo(px(samples.length - 1), h); ctx.lineTo(px(0), h); ctx.closePath();
    var g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, 'rgba(254,44,85,.42)'); g.addColorStop(1, 'rgba(254,44,85,0)');
    ctx.fillStyle = g; ctx.fill();
    ctx.beginPath(); ctx.moveTo(px(0), py(samples[0]));
    for(i = 1; i < samples.length; i++) ctx.lineTo(px(i), py(samples[i]));
    ctx.strokeStyle = '#fe2c55'; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.stroke();
  }
  function resetSp(){
    $('#spnow').innerHTML = '—'; $('#spavg').innerHTML = '—';
    $('#spmax').innerHTML = '—'; $('#spdone').innerHTML = '—';
    drawChart([]);
  }
  async function runSp(){
    if(spRunning){ if(spStop) spStop(); return }
    var size = spSize;
    if(!size){ await uiAlert('测速样本不可用，检查服务器上的 test.mp4'); return }
    var threads = Math.max(1, Number($('#spthreads').getAttribute('data-v')) || 8);
    var dur = Number($('#sptime').getAttribute('data-v')) || 8000;
    spRunning = true;
    $('#spgo').textContent = '停止';
    resetSp();
    var ctl = new AbortController(); spCtl = ctl;
    spStop = function(){ try{ ctl.abort() }catch(e){} }; // 预热阶段点「停止」也能中断
    var total = 0, last = 0, peak = 0, samples = [], t0 = 0, spTimer = null;
    var per = Math.ceil(size / threads);

    // 预热：先完整收下 16KB，把 TCP 慢启动 / TLS 握手 / 首包 RTT 排除在计时之外
    // （HTTPS 下这段开销最明显，直接算进去会把平均值压低 5%~10%）
    try{
      var w = await fetch(SP_URL + '?warm=' + Date.now(), { headers: { Range: 'bytes=0-16383' }, signal: ctl.signal, cache: 'no-store' });
      await w.arrayBuffer();
    }catch(e){}
    if(ctl.signal.aborted){ spRunning = false; spCtl = null; spStop = null; $('#spgo').textContent = '开始测速'; return }

    // 计时从「第一个字节到达」开始，而不是从点击开始
    function markFirstByte(){
      if(t0) return;
      t0 = performance.now();
      spTimer = setTimeout(stopNow, dur);
    }

    async function worker(a, b){
      try{
        var r = await fetch(SP_URL + '?_t=' + Date.now(), { headers: { Range: 'bytes=' + a + '-' + (b - 1) }, signal: ctl.signal, cache: 'no-store' });
        if(!r.ok && r.status !== 206) return;
        var reader = r.body.getReader();
        while(true){
          var c = await reader.read();
          if(c.done) break;
          if(!t0) markFirstByte();
          total += c.value.length;
          if(ctl.signal.aborted){ try{ reader.cancel() }catch(e){} break }
        }
      }catch(e){ /* 超时中止或网络错误，按已下载量结算 */ }
      finally{ if(--pending <= 0) finish() }
    }

    var jobs = [], i, pending = 0, finished = false, hardStop = null;

    // 收尾不依赖 Promise.all：慢链路下 abort 后 reader 可能迟迟不返回，
    // 那样按钮会卡在「停止」十几秒 —— 看起来就像测速卡死。
    function finish(){
      if(finished) return;
      finished = true;
      if(spTimer){ clearTimeout(spTimer); spTimer = null }
      if(hardStop){ clearTimeout(hardStop); hardStop = null }
      if(spTick){ clearInterval(spTick); spTick = null }
      var el = t0 ? (performance.now() - t0) / 1000 : 0;
      $('#spnow').innerHTML = '—';
      $('#spavg').innerHTML = fmtSpeed(el > 0 ? total / el : 0);
      $('#spmax').innerHTML = fmtSpeed(peak);
      $('#spdone').innerHTML = fmtSize(total);
      drawChart(samples);
      spRunning = false; spCtl = null; spStop = null; $('#spgo').textContent = '开始测速';
    }
    function stopNow(){
      if(ctl.signal.aborted) return;
      try{ ctl.abort() }catch(e){}
      setTimeout(finish, 200); // 留 200ms 结算已到达的尾巴数据
    }
    spStop = stopNow;

    for(i = 0; i < threads; i++){
      var a = i * per, b = Math.min(size, a + per);
      if(a >= size) break;
      pending++;
      jobs.push(worker(a, b));
    }

    spTick = setInterval(function(){
      if(!t0) return; // 还在等首字节，不计入
      var el = (performance.now() - t0) / 1000;
      var cur = (total - last) / 0.2;
      last = total;
      samples.push(cur);
      // 峰值取 1 秒滑动平均：200ms 瞬时值受 TCP 突发/缓冲区影响，会虚高好几倍
      var win = samples.slice(-5);
      var roll = win.reduce(function(a, b){ return a + b }, 0) / win.length;
      if(roll > peak) peak = roll;
      $('#spnow').innerHTML = fmtSpeed(cur);
      $('#spavg').innerHTML = fmtSpeed(el > 0 ? total / el : 0);
      $('#spmax').innerHTML = fmtSpeed(peak);
      $('#spdone').innerHTML = fmtSize(total);
      drawChart(samples);
    }, 200);

    // 兜底：一个字节都没回来时，也别让按钮永远卡住
    hardStop = setTimeout(stopNow, dur + 20000);
  }
  bindSeg('sptime', function(){ if(!spRunning) resetSp() });
  $('#spgo').onclick = runSp;

  /* ---------- 协议识别：h2/h3 是单连接多路复用，需要更多流才能填满带宽 ---------- */
  var spUserThreads = false;
  function initSpProto(){
    var p = '';
    try{
      var nav = performance.getEntriesByType('navigation')[0];
      p = (nav && nav.nextHopProtocol) || '';
    }catch(e){}
    if(!p) return;
    $('#spproto').textContent = p;
    if(!spUserThreads && /^h[23]/i.test(p)) setSeg('spthreads', '16');
  }
  bindSeg('spthreads', function(){ spUserThreads = true; if(!spRunning) resetSp() });

  /* ---------- 启动：先探会话，有则直接进库，无则进门 ---------- */
  (async function boot(){
    try{
      var r = await fetch('/api/session', { cache:'no-store' });
      if(r.ok){ await toMain(); return }
    }catch(e){}
    toGate();
  })();
})();
</script></body></html>`

/* ---------- 链路对比探针 /probe：一次点击依次测 80 / 443 / 8443 三条路径 ---------- */
const PROBE_HTML = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>链路对比探针</title><link rel="icon" href="data:,">${THEME_BOOT}<style>${SCROLL_CSS}
:root,:root[data-theme="dark"]{--bg:#0f0f0f;--card:#252632;--line:#33343f;--fg:#ffffff;--dim:#9a9aa0;--acc:#fe2c55}
:root[data-theme="light"]{--bg:#f9f9fa;--card:#fff;--line:#e4e4e6;--fg:#161823;--dim:#6b6c74}
*{box-sizing:border-box}
body{margin:0;padding:22px 18px 44px;background:var(--bg);color:var(--fg);
  font:15px/1.6 "HarmonyOS Sans SC","PingFang SC",-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;-webkit-text-size-adjust:100%}
h1{font-size:17px;margin:0 0 4px;font-weight:600}
p.sub{color:var(--dim);margin:0 0 4px;font-size:12.5px;line-height:1.6}
.grp{font-size:11.5px;letter-spacing:.09em;color:var(--dim);margin:20px 0 7px;text-transform:uppercase}
.grp i{font-style:normal;text-transform:none;letter-spacing:0;opacity:.7}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 15px;margin-bottom:8px}
.row{display:flex;justify-content:space-between;align-items:baseline;gap:10px}
.tag{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;color:var(--dim)}
.val{font-size:19px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
.val small{font-size:11px;font-weight:400;color:var(--dim)}
.sub2{font-size:11.5px;color:var(--dim);margin-top:3px;font-variant-numeric:tabular-nums}
.flow{display:flex;justify-content:space-between;gap:12px}
.flow .tm{color:var(--dim);opacity:.75}
.bar{height:3px;background:var(--line);border-radius:2px;margin-top:8px;overflow:hidden}
.bar i{display:block;height:100%;width:0;background:var(--acc);transition:width .18s linear}
button{width:100%;padding:14px;border:0;border-radius:12px;background:var(--acc);color:#fff;
  font-size:15.5px;font-weight:600;margin-top:16px;cursor:pointer}
button:disabled{opacity:.55}
.warn{display:none;align-items:center;gap:10px;margin:12px 0 0;padding:7px 8px 7px 11px;border-radius:9px;
  background:rgba(254,44,85,.06);border:1px solid rgba(254,44,85,.2);color:var(--dim);font-size:11.5px;line-height:1.5}
.warn b{color:var(--fg);font-weight:600}
.warn a{color:var(--acc);text-decoration:none;border-bottom:1px solid rgba(254,44,85,.4);white-space:nowrap}
.warn .x{flex:0 0 auto;width:22px;height:22px;margin:0;padding:0;border:0;border-radius:6px;
  background:transparent;color:var(--dim);font-size:15px;line-height:1;font-weight:400;cursor:pointer}
.warn .x:hover{color:var(--fg);background:rgba(128,128,128,.14)}
.warn.on{display:flex}
/* 自绘滚动条：隐藏原生滚动条，用固定右侧细条 + 可拖拽滑块代替 */
html{scrollbar-width:none}
::-webkit-scrollbar{display:none;width:0;height:0}
.sb{position:fixed;top:8px;right:3px;bottom:8px;width:6px;z-index:99;display:none;touch-action:none}
.sb i{position:absolute;left:0;top:0;width:6px;border-radius:3px;background:rgba(255,255,255,.26);
  transition:background .15s}
.sb:hover i,.sb.dragging i{background:rgba(255,255,255,.5)}
:root[data-theme="light"] .sb i{background:rgba(22,24,35,.24)}
:root[data-theme="light"] .sb:hover i,:root[data-theme="light"] .sb.dragging i{background:rgba(22,24,35,.46)}
</style></head><body>
<h1>链路对比探针</h1>
<p class="sub">同一设备、同一时段依次跑 6 条测速（每条 20 秒 / 8 并发）+ 3 条延迟（各 9 次小请求）</p>

<div class="warn" id="warn">
  <span>HTTPS 下测不了 <b>http://IP:80</b>，<a href="http://155.103.157.26/probe" id="hlink">切到 HTTP 版</a></span>
  <button class="x" id="wx" aria-label="关闭">×</button>
</div>

<div class="grp">视频样本 <i>video/mp4 · .mp4</i></div>
<div class="card"><div class="row"><span class="tag">http://IP :80</span><span class="val" id="v1">—</span></div><div class="bar"><i id="b1"></i></div><div class="sub2 flow"><span id="v1s">已用 0 MB</span><span class="tm" id="v1t">0.0s / 20s</span></div></div>
<div class="card"><div class="row"><span class="tag">https://域名 :443</span><span class="val" id="v2">—</span></div><div class="bar"><i id="b2"></i></div><div class="sub2 flow"><span id="v2s">已用 0 MB</span><span class="tm" id="v2t">0.0s / 20s</span></div></div>
<div class="card"><div class="row"><span class="tag">https://域名 :8443</span><span class="val" id="v3">—</span></div><div class="bar"><i id="b3"></i></div><div class="sub2 flow"><span id="v3s">已用 0 MB</span><span class="tm" id="v3t">0.0s / 20s</span></div></div>

<div class="grp">二进制样本 <i>application/octet-stream · .bin</i></div>
<div class="card"><div class="row"><span class="tag">http://IP :80</span><span class="val" id="v4">—</span></div><div class="bar"><i id="b4"></i></div><div class="sub2 flow"><span id="v4s">已用 0 MB</span><span class="tm" id="v4t">0.0s / 20s</span></div></div>
<div class="card"><div class="row"><span class="tag">https://域名 :443</span><span class="val" id="v5">—</span></div><div class="bar"><i id="b5"></i></div><div class="sub2 flow"><span id="v5s">已用 0 MB</span><span class="tm" id="v5t">0.0s / 20s</span></div></div>
<div class="card"><div class="row"><span class="tag">https://域名 :8443</span><span class="val" id="v6">—</span></div><div class="bar"><i id="b6"></i></div><div class="sub2 flow"><span id="v6s">已用 0 MB</span><span class="tm" id="v6t">0.0s / 20s</span></div></div>

<div class="grp">延迟 <i>32 字节小请求 × 9</i></div>
<div class="card"><div class="row"><span class="tag">http://IP :80</span><span class="val" id="l1">—</span></div><div class="sub2" id="l1s">等待测试</div></div>
<div class="card"><div class="row"><span class="tag">https://域名 :443</span><span class="val" id="l2">—</span></div><div class="sub2" id="l2s">等待测试</div></div>
<div class="card"><div class="row"><span class="tag">https://域名 :8443</span><span class="val" id="l3">—</span></div><div class="sub2" id="l3s">等待测试</div></div>

<button id="go">开始探测（约 130 秒）</button>
<div class="sub2" id="tot" style="text-align:center;margin-top:10px"></div>
<div class="sb" id="sb" aria-hidden="true"><i id="sbi"></i></div>

<script>
/* 自绘滚动条：跟随内容高度/滚动位置，支持点击轨道跳转与拖拽滑块 */
(function(){
  var sb=document.getElementById('sb'), th=document.getElementById('sbi');
  var dragging=false, startY=0, startTop=0;
  function maxTop(){return Math.max(0, document.documentElement.scrollHeight - innerHeight)}
  function upd(){
    var m=maxTop();
    if(m<=0){ sb.style.display='none'; return }
    sb.style.display='block';
    var track=sb.clientHeight;
    var h=Math.max(36, Math.round(track * innerHeight / (innerHeight + m)));
    var top=Math.round((document.documentElement.scrollTop / m) * (track - h));
    th.style.height=h+'px';
    th.style.transform='translateY('+top+'px)';
  }
  addEventListener('scroll',upd,{passive:true});
  addEventListener('resize',upd);
  if(window.ResizeObserver) new ResizeObserver(upd).observe(document.body);
  sb.addEventListener('pointerdown',function(e){
    e.preventDefault();
    var track=sb.clientHeight, thH=th.offsetHeight, m=maxTop();
    var rect=th.getBoundingClientRect(), sbRect=sb.getBoundingClientRect();
    var y=e.clientY-sbRect.top;
    var curTop=rect.top-sbRect.top;
    if(y<curTop || y>curTop+thH){
      curTop=Math.max(0, Math.min(track-thH, y-thH/2));
      document.documentElement.scrollTop=(curTop/Math.max(1,track-thH))*m;
    }
    startY=e.clientY; startTop=curTop; dragging=true;
    sb.classList.add('dragging');
    try{ sb.setPointerCapture(e.pointerId) }catch(err){}
  });
  sb.addEventListener('pointermove',function(e){
    if(!dragging) return;
    var track=sb.clientHeight, thH=th.offsetHeight, m=maxTop();
    var top=Math.max(0, Math.min(track-thH, startTop + (e.clientY-startY)));
    document.documentElement.scrollTop=(top/Math.max(1,track-thH))*m;
  });
  function end(){ dragging=false; sb.classList.remove('dragging') }
  sb.addEventListener('pointerup',end);
  sb.addEventListener('pointercancel',end);
  upd();
})();
var D=[['http://155.103.157.26/speedtest.mp4','v1','b1','v1s'],
       ['https://static.cxhhh.cn/speedtest.mp4','v2','b2','v2s'],
       ['https://static.cxhhh.cn:8443/speedtest.mp4','v3','b3','v3s'],
       ['http://155.103.157.26/speedtest.bin','v4','b4','v4s'],
       ['https://static.cxhhh.cn/speedtest.bin','v5','b5','v5s'],
       ['https://static.cxhhh.cn:8443/speedtest.bin','v6','b6','v6s']];
var L=[['http://155.103.157.26/ping.txt','l1','l1s'],
       ['https://static.cxhhh.cn/ping.txt','l2','l2s'],
       ['https://static.cxhhh.cn:8443/ping.txt','l3','l3s']];
var btn=document.getElementById('go');
var used=0;
var isHttps=location.protocol==='https:';
if(isHttps){
  var warnEl=document.getElementById('warn');
  var hid=false;
  try{ hid=localStorage.getItem('probe_warn')==='off' }catch(e){}
  if(!hid) warnEl.className='warn on';
  document.getElementById('hlink').href='http://155.103.157.26/probe'+location.search;
  document.getElementById('wx').onclick=function(){
    warnEl.className='warn';
    try{ localStorage.setItem('probe_warn','off') }catch(e){}
  };
}
function blocked(u){return isHttps&&u.indexOf('http://')===0}

var CONC=8, CHUNK=67108864, FILE=1073741824;
(function(){
  var q=location.search.indexOf('c=');
  if(q>=0){
    var n=parseInt(location.search.slice(q+2),10);
    if(n>=1&&n<=32) CONC=n;
  }
  if(CONC!==8){
    document.querySelector('p.sub').textContent='并发 '+CONC+' 路 · 每条 20 秒 · 读数取最后 5 秒的均值';
  }
})();

function fmtB(b){
  if(b>=1073741824) return (b/1073741824).toFixed(2)+' GB';
  if(b>=104857600) return Math.round(b/1048576)+' MB';
  return (b/1048576).toFixed(1)+' MB';
}
function fmt(b){var m=b/1048576;return (m>=10?m.toFixed(1):m.toFixed(2))+' <small>MB/s</small>'}
function ms(n){return Math.round(n)+' <small>ms</small>'}

async function one(url,vi,bi,si){
  var v=document.getElementById(vi), bar=document.getElementById(bi), s=document.getElementById(si);
  var tm=document.getElementById(si.slice(0,-1)+'t');
  s.textContent='已用 0 MB'; tm.textContent='0.0s / 20s';
  v.innerHTML='<small>连接中…</small>'; bar.style.width='0%';
  var t0=0,total=0,stop=false,ctl=new AbortController();
  var end=performance.now()+20000;
  var mark=-1,markT=0;   // mark：跑满 15 秒时的累计字节，用来只算最后 5 秒
  async function w(k){
    var base=(k*CHUNK)%FILE;
    while(!stop&&performance.now()<end){
      try{
        var r=await fetch(url+'?r='+k+'_'+Date.now(),
          {headers:{Range:'bytes='+base+'-'+Math.min(base+CHUNK-1,FILE-1)},cache:'no-store',signal:ctl.signal});
        if(!r.ok) throw 0;
        var rd=r.body.getReader();
        for(;;){
          var c=await rd.read();
          if(c.done) break;
          if(!t0) t0=performance.now();
          total+=c.value.length;
          var el=(performance.now()-t0)/1000;
          if(el>0.2) v.innerHTML=fmt(total/el);
          if(el>0.2) s.textContent='已用 '+fmtB(total);
          if(el>0.1) tm.textContent=el.toFixed(1)+'s / 20s';
          if(mark<0&&el>=15){mark=total;markT=performance.now()}
          if(performance.now()>end){stop=true;try{ctl.abort()}catch(e){}break}
        }
        base=(base+CHUNK*CONC)%FILE;
      }catch(e){break}
    }
  }
  var ps=[];for(var i=0;i<CONC;i++)ps.push(w(i));
  await Promise.all(ps);
  stop=true;
  var el=(performance.now()-t0)/1000;
  var last;
  if(mark>=0&&el>15.3) last=(total-mark)/((performance.now()-markT)/1000);
  else last=el>0.2?total/el:0;
  v.innerHTML=fmt(last);
  s.textContent='已用 '+fmtB(total);
  tm.textContent=el.toFixed(1)+'s / 20s';
  bar.style.width='100%';
  used+=total;
  return last;
}

function abortIn(t){
  var c=new AbortController();
  setTimeout(function(){try{c.abort()}catch(e){}},t);
  return c.signal;
}

async function lat(url,vi,si){
  var v=document.getElementById(vi), s=document.getElementById(si);
  v.innerHTML='<small>测试中…</small>'; s.textContent='';
  var first=-1, arr=[], fail=0, i, t0, d, r;
  for(i=0;i<9;i++){
    t0=performance.now();
    try{
      r=await fetch(url+'?n='+i+'_'+Date.now(),{cache:'no-store',signal:abortIn(8000)});
      await r.text();
      d=performance.now()-t0;
      if(i===0) first=d; else arr.push(d);
    }catch(e){fail++}
  }
  arr.sort(function(a,b){return a-b});
  var med=arr.length?arr[Math.floor(arr.length/2)]:0;
  var jit=arr.length>1?arr[arr.length-1]-arr[0]:0;
  if(arr.length) v.innerHTML=ms(med);
  else v.innerHTML='<small>全部失败</small>';
  var txt='首包 '+(first>=0?Math.round(first)+' ms':'—')+' · 抖动 '+Math.round(jit)+' ms';
  if(fail) txt+=' · 失败 '+fail+' 次';
  s.textContent=txt;
  return med;
}

btn.onclick=async function(){
  btn.disabled=true;
  used=0; document.getElementById('tot').textContent='';
  var i;
  for(i=0;i<D.length;i++){
    if(blocked(D[i][0])){
      document.getElementById(D[i][1]).innerHTML='<small>跳过</small>';
      document.getElementById(D[i][3]).textContent='需 HTTP 版';
      document.getElementById(D[i][3].slice(0,-1)+'t').textContent='—';
      document.getElementById(D[i][2]).style.width='0%';
      continue;
    }
    var lab=D[i][0].replace(/^https?:\\/\\//,'').replace(/:8443/,' :8443').replace(/\\/speedtest\\.(mp4|bin)$/,'');
    btn.textContent=(i+1)+'/'+D.length+' · '+lab;
    await one(D[i][0],D[i][1],D[i][2],D[i][3]);
  }
  for(i=0;i<L.length;i++){
    if(blocked(L[i][0])){
      document.getElementById(L[i][1]).innerHTML='<small>跳过</small>';
      document.getElementById(L[i][2]).textContent='需 HTTP 版';
      continue;
    }
    var lab2=L[i][0].replace(/^https?:\\/\\//,'').replace(/:8443/,' :8443').replace(/\\/ping\\.txt$/,'');
    btn.textContent='延迟 '+(i+1)+'/'+L.length+' · '+lab2;
    await lat(L[i][0],L[i][1],L[i][2]);
  }
  document.getElementById('tot').textContent='本次共消耗 '+fmtB(used);
  btn.textContent='重新测试';btn.disabled=false;
};
</script></body></html>
`

/* ---------- /tools：工具箱入口页 ---------- */
const TOOLS_HTML = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0f0f0f">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f9f9fa">
<title>工具箱</title><link rel="icon" href="data:,">${THEME_BOOT}<style>${SCROLL_CSS}
:root,:root[data-theme="dark"]{--bg:#0f0f0f;--card:#252632;--card2:#33343f;--line:#33343f;--fg:#ffffff;--dim:#9a9aa0;
  --acc:#fe2c55;--accbg:rgba(254,44,85,.13)}
:root[data-theme="light"]{--bg:#f9f9fa;--card:#fff;--card2:#f2f2f4;--line:#e4e4e6;
  --fg:#161823;--dim:#6b6c74;--accbg:rgba(254,44,85,.08)}
*{box-sizing:border-box}
body{margin:0;padding:34px 18px 46px;background:var(--bg);color:var(--fg);
  font:15px/1.6 "HarmonyOS Sans SC","PingFang SC",-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",system-ui,sans-serif;-webkit-text-size-adjust:100%}
.wrap{max-width:560px;margin:0 auto}
.eyebrow{font-size:10.5px;letter-spacing:.17em;color:var(--dim);text-transform:uppercase;opacity:.8}
h1{font-size:26px;line-height:1.3;margin:9px 0 5px;font-weight:600;letter-spacing:-.01em}
p.sub{color:var(--dim);margin:0 0 26px;font-size:13px}
.grid{display:flex;flex-direction:column;gap:10px}
a.item{display:flex;align-items:center;gap:14px;padding:15px 16px;text-decoration:none;color:inherit;
  background:var(--card);border:1px solid var(--line);border-radius:14px;
  transition:background .18s ease,border-color .18s ease,transform .18s ease}
a.item:hover{background:var(--card2);border-color:rgba(254,44,85,.45);transform:translateY(-1px)}
a.item:active{transform:translateY(0) scale(.995)}
.ico{flex:0 0 42px;width:42px;height:42px;border-radius:11px;background:var(--accbg);color:var(--acc);
  display:flex;align-items:center;justify-content:center}
.ico svg{width:21px;height:21px;display:block}
.meta{flex:1;min-width:0}
.name{display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600}
.badge{font-size:10px;font-weight:500;letter-spacing:.04em;color:var(--dim);
  border:1px solid var(--line);border-radius:5px;padding:1px 5px;line-height:1.5;transform:translateY(-1px)}
.desc{font-size:12.5px;color:var(--dim);margin-top:3px;line-height:1.5;
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.arrow{flex:0 0 auto;color:var(--dim);opacity:.55;font-size:17px;
  transition:opacity .18s ease,transform .18s ease,color .18s ease}
a.item:hover .arrow{opacity:1;color:var(--acc);transform:translateX(2px)}
</style></head><body><div class="wrap">
<div class="eyebrow">CXHHH · TOOLS</div>
<h1>工具箱</h1>
<p class="sub">自建服务上的一些小工具</p>
<div class="grid">

<a class="item" href="/probe">
  <span class="ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h3l2.4-6 3.6 12 3-8 2 2h4"/></svg></span>
  <span class="meta">
    <span class="name">链路对比探针<span class="badge">网络</span></span>
    <span class="desc">六路径测速与延迟，定位限速层级</span>
  </span>
  <span class="arrow">→</span>
</a>

<a class="item" href="https://erma.cxhhh.cn">
  <span class="ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round"><path d="M5 7h14M5 12h14M5 17h14"/>
    <circle cx="9" cy="7" r="2.2" fill="currentColor" stroke="none"/>
    <circle cx="15" cy="12" r="2.2" fill="currentColor" stroke="none"/>
    <circle cx="8" cy="17" r="2.2" fill="currentColor" stroke="none"/></svg></span>
  <span class="meta">
    <span class="name">滑动变冯器<span class="badge">趣味</span></span>
    <span class="desc">思考强度滑条，六档可选</span>
  </span>
  <span class="arrow">↗</span>
</a>

<a class="item" href="/">
  <span class="ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"
    stroke-linecap="round" stroke-linejoin="round"><path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h3.2l1.8 2h6A2.5 2.5 0 0 1 20 10.5v6A2.5 2.5 0 0 1 17.5 19h-11A2.5 2.5 0 0 1 4 16.5z"/></svg></span>
  <span class="meta">
    <span class="name">媒体库<span class="badge">存储</span></span>
    <span class="desc">上传预览与管理媒体文件</span>
  </span>
  <span class="arrow">→</span>
</a>

</div>
</div></body></html>`

/* ---------- erma.cxhhh.cn：滑动变冯器（独立单页） ---------- */
const RHEO_HTML = `<!doctype html><html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>滑动变冯器</title>
<meta name="theme-color" content="#0b0b0f" media="(prefers-color-scheme: dark)">
<meta name="theme-color" content="#f6f7fb" media="(prefers-color-scheme: light)">
<style>
:root{
  --bg:#0b0b0f;
  --panel:linear-gradient(160deg,#0e0a16 0%,#140e20 50%,#0c0818 100%);
  --line:rgba(168,85,247,.22);
  --fg:#f2eefc;
  --dim:#8880a0;
  --dim2:#6a6080;
  --tone:#3b82f6;
  --glow:rgba(140,80,240,.30);
  --coil:#4a2f18;
  --coilHi:#d09a5c;
  --rail:#9aa0b4;
  --cell:rgba(127,127,127,.06);
  --shadow:0 26px 70px -26px rgba(120,60,220,.55);
}
@media (prefers-color-scheme:light){
  :root{
    --bg:#f6f7fb;
    --panel:linear-gradient(160deg,#fbfcff 0%,#f2f5ff 50%,#f7f4ff 100%);
    --line:rgba(140,160,255,.34);
    --fg:#1a2344;
    --dim:#5a6180;
    --dim2:#8f95ac;
    --tone:#3b5bd8;
    --glow:rgba(130,150,255,.26);
    --coil:#c08d55;
    --coilHi:#f0d3ac;
    --rail:#b9bdc9;
    --cell:rgba(120,140,200,.07);
    --shadow:0 26px 70px -30px rgba(100,120,200,.30);
  }
}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{
  margin:0;min-height:100svh;padding:34px 18px 46px;
  background:var(--bg);color:var(--fg);
  font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",system-ui,sans-serif;
  display:flex;align-items:center;justify-content:center;
  overflow-x:hidden;
}
body::before{
  content:"";position:fixed;inset:0;pointer-events:none;z-index:0;
  background:radial-gradient(820px 460px at 50% -8%,var(--glow),transparent 66%);
  opacity:.85;
}
main{width:100%;max-width:560px;position:relative;z-index:1}
header{margin-bottom:16px}
h1{
  margin:0;font-size:23px;font-weight:700;letter-spacing:.01em;
  background:linear-gradient(92deg,#2EA86C 0%,#3b82f6 38%,#a855f7 70%,#f472b6 100%);
  background-size:230% 100%;
  -webkit-background-clip:text;background-clip:text;color:transparent;
  animation:hue 11s linear infinite;
}
@keyframes hue{to{background-position:230% 0}}
.sub{margin:5px 0 0;font-size:10.5px;letter-spacing:.2em;text-transform:uppercase;color:var(--dim2)}
.panel{
  position:relative;overflow:hidden;
  background:var(--panel);border:1px solid var(--line);border-radius:20px;
  padding:19px 20px 16px;box-shadow:var(--shadow);
}
.panel::before{
  content:"";position:absolute;left:0;right:0;top:0;height:1px;
  background:linear-gradient(90deg,transparent,rgba(168,85,247,.75),transparent);
}
.head{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.lv{
  font-size:40px;font-weight:700;line-height:.95;letter-spacing:-.025em;
  color:var(--tone);transition:color .34s ease;
  text-shadow:0 0 26px color-mix(in srgb,var(--tone) 45%,transparent);
}
.meta{text-align:right;font-size:11px;color:var(--dim2);letter-spacing:.06em}
.rheo{position:relative;margin-top:30px;padding-top:20px}
.rail{
  position:absolute;left:5%;right:5%;top:9px;height:5px;border-radius:3px;
  background:linear-gradient(180deg,var(--rail) 0%,rgba(0,0,0,.5) 100%);
  box-shadow:inset 0 1px 0 rgba(255,255,255,.35);
}
.post{
  position:absolute;top:-9px;width:9px;height:15px;border-radius:2.5px;
  background:linear-gradient(180deg,#f0d5a2,#a8763a);
  box-shadow:0 2px 7px rgba(0,0,0,.45),inset 0 0 0 1px rgba(0,0,0,.22);
}
.coilWrap{
  position:relative;height:78px;margin-top:14px;border-radius:11px;
  touch-action:none;cursor:pointer;user-select:none;-webkit-user-select:none;
  outline:none;
}
.coilWrap:focus-visible{box-shadow:0 0 0 2px color-mix(in srgb,var(--tone) 60%,transparent)}
canvas{display:block;width:100%;height:100%;border-radius:11px}
.wiper{
  position:absolute;top:-24px;bottom:0;width:20px;transform:translateX(-50%);
  pointer-events:none;transition:none;
}
.wiper::before{
  content:"";position:absolute;left:50%;top:0;width:3px;height:27px;transform:translateX(-50%);
  border-radius:2px;background:linear-gradient(180deg,#e6eaf4,#7c8296);
  box-shadow:0 0 8px rgba(0,0,0,.35);
}
.wiper::after{
  content:"";position:absolute;left:50%;top:23px;width:17px;height:36px;transform:translateX(-50%);
  border-radius:5px;
  background:linear-gradient(180deg,#f4f7fc 0%,#c6cbdb 55%,#8d93a8 100%);
  box-shadow:0 0 16px var(--tone),0 3px 9px rgba(0,0,0,.5),inset 0 1px 0 rgba(255,255,255,.85);
}
.wiper i{position:absolute;left:50%;top:39px;width:5px;height:14px;transform:translateX(-50%);
  border-radius:2px;background:var(--tone);box-shadow:0 0 10px var(--tone);opacity:.9}
.scale{position:relative;height:34px;margin-top:4px;font-variant-numeric:tabular-nums}
.scale .dot{position:absolute;top:2px;width:5px;height:5px;border-radius:50%;
  background:var(--dim2);transform:translateX(-50%);transition:background .3s,box-shadow .3s,transform .3s}
.scale .dot.on{background:var(--tone);box-shadow:0 0 10px var(--tone);transform:translateX(-50%) scale(1.5)}
.scale .lb{position:absolute;top:13px;transform:translateX(-50%);font-size:10px;
  letter-spacing:.06em;color:var(--dim2);transition:color .3s,font-weight .3s;white-space:nowrap}
.scale .lb.on{color:var(--tone);font-weight:600}
.hint{margin-top:13px;font-size:11px;color:var(--dim2);line-height:1.6}
kbd{font:inherit;font-size:10px;padding:1px 5px;border-radius:4px;border:1px solid var(--line);
  background:var(--cell);color:var(--dim)}
.foot{margin-top:14px;font-size:10.5px;letter-spacing:.1em;color:var(--dim2);text-align:center}
@media (max-width:400px){
  .lv{font-size:31px}
  .panel{padding:16px 15px 12px;border-radius:16px}
  .coilWrap{height:68px}
  h1{font-size:20px}
}
</style></head><body>
<main>
  <header>
    <h1>滑动变冯器</h1>
    <p class="sub">Sliding Rheostat · Effort Control</p>
  </header>

  <section class="panel">
    <div class="head">
      <div class="lv" id="lvName">一马先生</div>
      <div class="meta">思考强度</div>
    </div>

    <div class="rheo" id="rheo">
      <div class="rail" id="rail"></div>
      <div class="coilWrap" id="coilWrap" tabindex="0" role="slider"
           aria-label="思考强度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="40" aria-valuetext="一马先生">
        <canvas id="coil"></canvas>
        <div class="wiper" id="wiper"><i></i></div>
      </div>
      <div class="scale" id="scale"></div>
    </div>

    <div class="hint">拖动滑片调节，或按 <kbd>←</kbd> <kbd>→</kbd> <kbd>Home</kbd> <kbd>End</kbd></div>
  </section>

  <div class="foot">ERMA · CXHHH</div>
</main>

<script>
(function(){
  var LEVELS = [
    { name:'扫码先生', short:'扫码', pct:0,   tone:[120,126,140] },
    { name:'零马先生', short:'零马', pct:20,  tone:[46,168,108]  },
    { name:'一马先生', short:'一马', pct:40,  tone:[34,176,180]  },
    { name:'二马先生', short:'二马', pct:60,  tone:[59,130,246]  },
    { name:'马神',     short:'马神', pct:80,  tone:[120,92,246]  },
    { name:'马圣',     short:'马圣', pct:100, tone:[214,66,178]  }
  ];

  var wrap    = document.getElementById('coilWrap');
  var cv      = document.getElementById('coil');
  var ctx     = cv.getContext('2d');
  var wiper   = document.getElementById('wiper');
  var rail    = document.getElementById('rail');
  var scaleEl = document.getElementById('scale');
  var lvName  = document.getElementById('lvName');

  var idx = 2;
  var pos = LEVELS[2].pct;
  var target = pos;
  var W = 0, H = 0, DPR = 1;
  var T0 = performance.now();
  var raf = 0;
  var dragging = false;

  var mqLight = window.matchMedia('(prefers-color-scheme: light)');
  var mqReduce = window.matchMedia('(prefers-reduced-motion: reduce)');
  var isLight = mqLight.matches;

  var COIL_DARK  = [74,47,24];
  var COIL_LIGHT = [192,141,85];

  /* ---------- 色板插值 ---------- */
  function mix(a, b, k){
    return [ a[0]+(b[0]-a[0])*k, a[1]+(b[1]-a[1])*k, a[2]+(b[2]-a[2])*k ];
  }
  function toneAt(p){
    var i, s, e, k;
    for (i = 0; i < LEVELS.length - 1; i++){
      s = LEVELS[i]; e = LEVELS[i+1];
      if (p <= e.pct){
        k = (p - s.pct) / Math.max(e.pct - s.pct, 1);
        return mix(s.tone, e.tone, Math.max(0, Math.min(1, k)));
      }
    }
    return LEVELS[LEVELS.length-1].tone.slice();
  }
  function rgba(c, a){
    return 'rgba(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + a + ')';
  }

  /* ---------- 档位与读数 ---------- */
  function nearestIndex(p){
    var best = 0, bd = 1e9, i, d;
    for (i = 0; i < LEVELS.length; i++){
      d = Math.abs(p - LEVELS[i].pct);
      if (d < bd){ bd = d; best = i; }
    }
    return best;
  }
  var lastIdx = -1, lastTone = '';
  function syncUI(){
    var p = Math.max(0, Math.min(100, pos));
    var tone = toneAt(p);
    var toneStr = 'rgb(' + Math.round(tone[0]) + ',' + Math.round(tone[1]) + ',' + Math.round(tone[2]) + ')';
    if (toneStr !== lastTone){
      document.documentElement.style.setProperty('--tone', toneStr);
      lastTone = toneStr;
    }
    wiper.style.left = (5 + p * 0.9) + '%';

    var near = nearestIndex(p);
    if (near !== lastIdx){
      lastIdx = near;
      var labels = scaleEl.querySelectorAll('.lb');
      var dots = scaleEl.querySelectorAll('.dot');
      var i;
      for (i = 0; i < labels.length; i++){
        labels[i].classList.toggle('on', i === near);
        dots[i].classList.toggle('on', i === near);
      }
      lvName.textContent = LEVELS[near].name;
      wrap.setAttribute('aria-valuetext', LEVELS[near].name);
    }
    wrap.setAttribute('aria-valuenow', Math.round(p));
  }

  /* ---------- 刻度 ---------- */
  (function buildScale(){
    var i, d, l, lp, sp;
    var frag = document.createDocumentFragment();
    for (i = 0; i < LEVELS.length; i++){
      lp = LEVELS[i].pct;
      sp = 5 + lp * 0.9;                 /* 对齐导轨 5%–95% 的跨度 */
      d = document.createElement('span');
      d.className = 'dot';
      d.style.left = sp + '%';
      frag.appendChild(d);

      l = document.createElement('span');
      l.className = 'lb';
      l.style.left = sp + '%';
      l.textContent = LEVELS[i].short;
      frag.appendChild(l);
    }
    scaleEl.appendChild(frag);

    var postPos = [5, 12, 88, 95];
    for (i = 0; i < postPos.length; i++){
      var p = document.createElement('span');
      p.className = 'post';
      p.style.left = postPos[i] + '%';
      rail.appendChild(p);
    }
  })();

  /* ---------- 尺寸 ---------- */
  function resize(){
    var r = wrap.getBoundingClientRect();
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    W = Math.max(1, Math.round(r.width));
    H = Math.max(1, Math.round(r.height));
    cv.width = Math.round(W * DPR);
    cv.height = Math.round(H * DPR);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  }

  /* ---------- 粒子 ---------- */
  var parts = [];
  (function seed(){
    var i;
    for (i = 0; i < 30; i++){
      parts.push({
        x: Math.random(),
        v: 0.10 + Math.random() * 0.26,
        s: 0.6 + Math.random() * 1.5,
        ph: Math.random() * 6.283,
        y: 0.18 + Math.random() * 0.64
      });
    }
  })();

  /* ---------- 渲染 ---------- */
  var lastT = 0;
  function render(now){
    var dt = lastT ? Math.min((now - lastT) / 1000, 0.05) : 0.016;
    lastT = now;
    var t = (now - T0) / 1000;

    if (!dragging){
      pos += (target - pos) * Math.min(1, dt * 14);
      if (Math.abs(target - pos) < 0.05) pos = target;
    }

    var p = Math.max(0, Math.min(100, pos));
    var tone = toneAt(p);
    var x0 = W * 0.05, x1 = W * 0.95;
    var px = x0 + (x1 - x0) * (p / 100);

    ctx.clearRect(0, 0, W, H);

    var coil = isLight ? COIL_LIGHT : COIL_DARK;
    var PITCH = 8.6;
    var WIRE = 5.2;
    var padY = 9;
    var hh = H - padY * 2;
    var i, x, on, heat, c, a;

    for (i = 0, x = x0 + PITCH * 0.5; x < x1; x += PITCH, i++){
      on = x <= px;
      if (on){
        heat = 0.46 + 0.54 * Math.pow((x - x0) / Math.max(px - x0, 1), 1.25);
        heat *= 0.90 + 0.10 * Math.sin(t * 2.1 + i * 0.55);
        c = mix(tone, [255, 255, 255], Math.max(0, heat - 0.82) * 1.9);
        a = 0.42 + 0.58 * heat;
      } else {
        c = mix(coil, isLight ? [255, 250, 240] : [120, 80, 40], 0.35);
        a = 0.9;
      }
      ctx.fillStyle = rgba(c, a);
      if (ctx.roundRect){
        ctx.beginPath();
        ctx.roundRect(x - WIRE / 2, padY, WIRE, hh, 2.4);
        ctx.fill();
      } else {
        ctx.fillRect(x - WIRE / 2, padY, WIRE, hh);
      }
    }

    /* 流光带 */
    if (px > x0 + 4){
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      var bandW = Math.max(70, (x1 - x0) * 0.32);
      var bx = ((t * 0.16) % 1.25) * (px - x0 + bandW) - bandW * 0.5 + x0;
      var g = ctx.createLinearGradient(bx, 0, bx + bandW, 0);
      g.addColorStop(0, rgba(tone, 0));
      g.addColorStop(0.45, rgba(tone, 0.16));
      g.addColorStop(0.62, rgba([255,255,255], 0.16));
      g.addColorStop(1, rgba(tone, 0));
      ctx.fillStyle = g;
      ctx.fillRect(Math.max(x0, bx), padY, Math.min(bandW, px - Math.max(x0, bx)), hh);
      ctx.restore();
    }

    /* 粒子 */
    if (px > x0 + 10){
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      for (i = 0; i < parts.length; i++){
        var pt = parts[i];
        pt.x += pt.v * dt * (0.55 + p / 90);
        if (pt.x > 1) pt.x -= 1;
        var ax = x0 + pt.x * (px - x0);
        if (ax > px || ax < x0) continue;
        var fade = 1 - Math.abs(pt.x - 0.5) * 0.3;
        ctx.fillStyle = rgba([255,255,255], 0.55 * fade);
        ctx.beginPath();
        ctx.arc(ax, padY + pt.y * hh, pt.s, 0, 6.283);
        ctx.fill();
        ctx.fillStyle = rgba(tone, 0.22 * fade);
        ctx.beginPath();
        ctx.arc(ax, padY + pt.y * hh, pt.s * 3.1, 0, 6.283);
        ctx.fill();
      }
      ctx.restore();
    }

    /* 前沿光波 */
    if (px > x0 + 2){
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      var fw = 54;
      var fg = ctx.createLinearGradient(px - fw, 0, px + 4, 0);
      fg.addColorStop(0, rgba(tone, 0));
      fg.addColorStop(0.62, rgba(tone, 0.30));
      fg.addColorStop(0.93, rgba([255,255,255], 0.55));
      fg.addColorStop(1, rgba([255,255,255], 0.05));
      ctx.fillStyle = fg;
      ctx.fillRect(Math.max(x0, px - fw), padY - 1, Math.min(fw + 4, px - x0 + 4), hh + 2);
      ctx.restore();
    }

    /* 上下暗角，做出圆管立体感 */
    var vg = ctx.createLinearGradient(0, 0, 0, H);
    var dk = isLight ? 'rgba(90,70,40,' : 'rgba(0,0,0,';
    vg.addColorStop(0, dk + (isLight ? '0.16' : '0.62') + ')');
    vg.addColorStop(0.30, dk + '0)');
    vg.addColorStop(0.72, dk + '0)');
    vg.addColorStop(1, dk + (isLight ? '0.22' : '0.70') + ')');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, W, H);

    syncUI();

    if (!mqReduce.matches){
      raf = requestAnimationFrame(render);
    }
  }

  function ensureLoop(){
    if (mqReduce.matches){
      if (raf){ cancelAnimationFrame(raf); raf = 0; }
      render(performance.now());
      return;
    }
    if (!raf) raf = requestAnimationFrame(render);
  }

  /* ---------- 交互 ---------- */
  function posFromEvent(e){
    var r = wrap.getBoundingClientRect();
    var x = (e.clientX - r.left) / Math.max(r.width, 1) * 100;
    return Math.max(0, Math.min(100, x));
  }

  wrap.addEventListener('pointerdown', function(e){
    dragging = true;
    try { wrap.setPointerCapture(e.pointerId); } catch (err) {}
    target = posFromEvent(e);
    pos = pos > target ? pos : target;
    ensureLoop();
    e.preventDefault();
  });

  wrap.addEventListener('pointermove', function(e){
    if (!dragging) return;
    target = posFromEvent(e);
    pos = target;
    ensureLoop();
    e.preventDefault();
  });

  function endDrag(){
    if (!dragging) return;
    dragging = false;
    target = LEVELS[nearestIndex(pos)].pct;
    ensureLoop();
  }
  wrap.addEventListener('pointerup', endDrag);
  wrap.addEventListener('pointercancel', endDrag);

  wrap.addEventListener('keydown', function(e){
    var k = e.key;
    var i = nearestIndex(pos);
    if (k === 'ArrowLeft' || k === 'ArrowDown'){
      idx = Math.max(0, i - 1); target = LEVELS[idx].pct; e.preventDefault();
    } else if (k === 'ArrowRight' || k === 'ArrowUp'){
      idx = Math.min(LEVELS.length - 1, i + 1); target = LEVELS[idx].pct; e.preventDefault();
    } else if (k === 'Home'){
      target = LEVELS[0].pct; e.preventDefault();
    } else if (k === 'End'){
      target = LEVELS[LEVELS.length - 1].pct; e.preventDefault();
    } else {
      return;
    }
    ensureLoop();
  });

  mqLight.addEventListener('change', function(e){
    isLight = e.matches;
    ensureLoop();
  });
  mqReduce.addEventListener('change', ensureLoop);

  window.addEventListener('resize', function(){
    resize();
    ensureLoop();
  });

  resize();
  syncUI();
  ensureLoop();
})();
</script>
</body></html>
`


/* ---------- 鉴权：会话 Cookie 优先，兼容旧的 x-upload-password 请求头 ---------- */
function authorized(req) {
  if (sessionOf(req)) return true
  return String(req.headers['x-upload-password'] || '') === UPLOAD_PASSWORD
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let raw = ''
    req.on('data', (c) => {
      raw += c
      if (raw.length > limit) {
        req.destroy()
        reject(new Error('body too large'))
      }
    })
    req.on('end', () => resolve(raw))
    req.on('error', reject)
  })
}

function clientIp(req) {
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '')
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' }

/* ---------- 登录：校验密码 → 下发 HttpOnly 会话 Cookie；同 IP 连错 5 次锁 60 秒 ---------- */
async function handleAuth(req, res) {
  const ip = clientIp(req)
  const rec = LOGIN_FAILS.get(ip)
  if (rec && rec.until > Date.now()) {
    const wait = Math.ceil((rec.until - Date.now()) / 1000)
    return send(res, 429, JSON.stringify({ error: 'locked', retryAfter: wait }), JSON_HEADERS)
  }
  let password = ''
  try {
    const body = await readBody(req, 1024)
    password = String((JSON.parse(body) || {}).password || '')
  } catch {
    return send(res, 400, JSON.stringify({ error: 'bad_request' }), JSON_HEADERS)
  }
  if (password !== UPLOAD_PASSWORD) {
    const r = LOGIN_FAILS.get(ip) || { n: 0, until: 0 }
    r.n += 1
    if (r.n >= MAX_FAILS) {
      r.until = Date.now() + LOCK_MS
      r.n = 0
      LOGIN_FAILS.set(ip, r)
      return send(res, 429, JSON.stringify({ error: 'locked', retryAfter: Math.ceil(LOCK_MS / 1000) }), JSON_HEADERS)
    }
    LOGIN_FAILS.set(ip, r)
    return send(res, 401, JSON.stringify({ error: 'bad_password', remaining: MAX_FAILS - r.n }), JSON_HEADERS)
  }
  LOGIN_FAILS.delete(ip)
  const token = issueSession()
  return send(res, 200, JSON.stringify({ ok: true }), {
    ...JSON_HEADERS,
    'Set-Cookie': sessionCookie(token, Math.floor(SESSION_TTL / 1000)),
    'Cache-Control': 'no-store',
  })
}

/* ---------- 分片并发上传：init 预分配 → N 个 part 按偏移写入临时文件 → done 校验大小后原子改名 ----------
   为什么要分段：HTTP/2/单连接下每个流有独立流控窗口，单流容易被窗口卡住，多流并发才能吃满上行。
   为什么写临时文件：中途失败时不会在视频库里留下「大小正常但内容是空的」残片。 */
const UPLOAD_TMP_SUFFIX = '.uploading'
const MAX_UPLOAD_SIZE = 8 * 1024 * 1024 * 1024 // 8 GiB 上限，防止 ftruncate 撑爆磁盘

function tmpOf(abs) {
  return abs + UPLOAD_TMP_SUFFIX
}

function uploadTarget(req) {
  const u = new URL(req.url, 'http://x')
  const abs = safeResolve(u.searchParams.get('path') || '')
  if (!abs || !VIDEO_EXT.test(abs)) return null
  return abs
}

async function handleUploadInit(req, res) {
  if (!authorized(req)) return send(res, 401, 'Forbidden: bad password')
  const abs = uploadTarget(req)
  if (!abs) return send(res, 400, 'Bad path')
  const u = new URL(req.url, 'http://x')
  const size = Number(u.searchParams.get('size'))
  if (!Number.isFinite(size) || size <= 0 || size > MAX_UPLOAD_SIZE) return send(res, 400, 'Bad size')
  try {
    await fsp.mkdir(path.dirname(abs), { recursive: true })
    const fh = await fsp.open(tmpOf(abs), 'w')
    await fh.truncate(size) // 稀疏预分配，最终大小由 done 校验
    await fh.close()
    send(res, 200, JSON.stringify({ ok: true, size }))
  } catch (e) {
    send(res, 500, 'Init failed: ' + (e.message || e))
  }
}

async function handleUploadPart(req, res) {
  if (!authorized(req)) return send(res, 401, 'Forbidden: bad password')
  const abs = uploadTarget(req)
  if (!abs) return send(res, 400, 'Bad path')
  const u = new URL(req.url, 'http://x')
  const offset = Number(u.searchParams.get('offset'))
  if (!Number.isFinite(offset) || offset < 0) return send(res, 400, 'Bad offset')
  let st
  try {
    st = await fsp.stat(tmpOf(abs))
  } catch {
    return send(res, 404, 'No upload session')
  }
  if (offset >= st.size) return send(res, 400, 'Bad offset')
  try {
    let bytes = 0
    req.on('data', (c) => { bytes += c.length })
    await new Promise((resolve, reject) => {
      // r+ 打开已预分配的文件，从 offset 开始写；各分片偏移不重叠，可安全并发
      const ws = fs.createWriteStream(tmpOf(abs), { flags: 'r+', start: offset })
      req.on('error', reject)
      ws.on('error', reject)
      ws.on('finish', resolve)
      req.pipe(ws)
    })
    if (offset + bytes > st.size) return send(res, 400, 'Overflow')
    send(res, 200, JSON.stringify({ ok: true, offset, bytes }))
  } catch (e) {
    send(res, 500, 'Part failed: ' + (e.message || e))
  }
}

async function handleUploadDone(req, res) {
  if (!authorized(req)) return send(res, 401, 'Forbidden: bad password')
  const abs = uploadTarget(req)
  if (!abs) return send(res, 400, 'Bad path')
  const u = new URL(req.url, 'http://x')
  const size = Number(u.searchParams.get('size'))
  const tmp = tmpOf(abs)
  let st
  try {
    st = await fsp.stat(tmp)
  } catch {
    return send(res, 404, 'No upload session')
  }
  if (st.size !== size) {
    await fsp.unlink(tmp).catch(() => {})
    return send(res, 400, `Size mismatch: ${st.size} != ${size}`)
  }
  try {
    await fsp.rename(tmp, abs) // 原子覆盖，成功后才出现在视频库
    console.log(`[upload] ${path.relative(MEDIA_DIR, abs)} | ${(size / 1048576).toFixed(1)} MB | 分片并发`)
    send(res, 200, JSON.stringify({ ok: true, path: path.relative(MEDIA_DIR, abs) }))
  } catch (e) {
    send(res, 500, 'Finalize failed: ' + (e.message || e))
  }
}

async function handleUploadAbort(req, res) {
  if (!authorized(req)) return send(res, 401, 'Forbidden: bad password')
  const abs = uploadTarget(req)
  if (!abs) return send(res, 400, 'Bad path')
  await fsp.unlink(tmpOf(abs)).catch(() => {})
  send(res, 200, JSON.stringify({ ok: true }))
}

// 启动时清掉中断的分片上传残片（服务重启后这些上传必然已断，留着只会占盘）
async function sweepUploadTmp() {
  const walk = async (dir) => {
    let es
    try {
      es = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of es) {
      const p = path.join(dir, e.name)
      if (e.isDirectory()) await walk(p)
      else if (e.name.endsWith(UPLOAD_TMP_SUFFIX)) await fsp.unlink(p).catch(() => {})
    }
  }
  await walk(MEDIA_DIR)
}

/* ---------- 上传处理：单请求整段落盘（小文件走这条，支持子目录=合集） ---------- */
async function handleUpload(req, res) {
  if (!authorized(req)) return send(res, 401, 'Forbidden: bad password')
  const u = new URL(req.url, 'http://x')
  const abs = safeResolve(u.searchParams.get('path') || '')
  if (!abs || !VIDEO_EXT.test(abs)) return send(res, 400, 'Bad path')
  try {
    await fsp.mkdir(path.dirname(abs), { recursive: true })
    // 记一笔上传速率，便于排查「上传慢」到底卡在哪一段（journalctl -u evening-news-media | grep upload）
    const t0 = Date.now()
    let bytes = 0
    req.on('data', (c) => { bytes += c.length })
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(abs)
      req.on('error', reject)
      ws.on('error', reject)
      ws.on('finish', resolve)
      req.pipe(ws)
    })
    const sec = Math.max((Date.now() - t0) / 1000, 0.001)
    const mb = bytes / 1048576
    console.log(`[upload] ${path.relative(MEDIA_DIR, abs)} | ${mb.toFixed(1)} MB | ${sec.toFixed(1)}s | ${(mb / sec).toFixed(2)} MB/s`)
    send(res, 200, JSON.stringify({ ok: true, path: path.relative(MEDIA_DIR, abs) }))
  } catch (e) {
    fs.unlink(abs, () => {})
    send(res, 500, 'Upload failed: ' + (e.message || e))
  }
}

/* ---------- 删除：视频文件或整个合集目录，连带清理 .player 封面 ---------- */
async function handleDelete(req, res) {
  if (!authorized(req)) return send(res, 401, 'Forbidden: bad password')
  const u = new URL(req.url, 'http://x')
  const abs = safeResolve(u.searchParams.get('path') || '')
  if (!abs || abs === MEDIA_DIR) return send(res, 400, 'Bad path')
  let st
  try {
    st = await fsp.stat(abs)
  } catch {
    return send(res, 404, 'Not Found')
  }
  try {
    const rel = path.relative(MEDIA_DIR, abs).split(path.sep).join('/')
    if (st.isDirectory()) {
      await fsp.rm(abs, { recursive: true, force: true })
      await fsp.rm(path.join(MEDIA_DIR, '.player', rel), { recursive: true, force: true }).catch(() => {})
    } else {
      await fsp.unlink(abs)
      await fsp.rm(path.join(MEDIA_DIR, '.player', rel.replace(/\.[^.]+$/, '') + '.jpg'), { force: true }).catch(() => {})
    }
    send(res, 200, JSON.stringify({ ok: true }))
  } catch (e) {
    send(res, 500, 'Delete failed: ' + (e.message || e))
  }
}

/* ---------- 重命名：仅视频文件，同目录换名，保留扩展名并连带移动封面 ---------- */
async function handleRename(req, res) {
  if (!authorized(req)) return send(res, 401, 'Forbidden: bad password')
  const u = new URL(req.url, 'http://x')
  const from = safeResolve(u.searchParams.get('from') || '')
  const to = String(u.searchParams.get('to') || '').trim().replace(/[\\/]/g, '')
  if (!from || !to) return send(res, 400, 'Bad args')
  let st
  try {
    st = await fsp.stat(from)
  } catch {
    return send(res, 404, 'Not Found')
  }
  if (!st.isFile() && !st.isDirectory()) return send(res, 400, 'Only file or collection rename')
  const isDir = st.isDirectory()
  let newName
  if (isDir) {
    newName = to // 合集名不做扩展名补全，避免把「S1.第1季」这类名字误判成有后缀
  } else {
    const ext = path.extname(from)
    newName = to.toLowerCase().endsWith(ext.toLowerCase()) ? to : to + ext
  }
  const target = path.join(path.dirname(from), newName)
  if (target === from) return send(res, 200, JSON.stringify({ ok: true, path: path.relative(MEDIA_DIR, target) }))
  // 目标已存在则拒绝：fsp.rename 在 POSIX 下会静默覆盖同名文件，媒体库场景会丢片子
  try {
    await fsp.stat(target)
    return send(res, 409, JSON.stringify({ error: 'exists', message: '已存在同名' + (isDir ? '合集：' : '视频：') + newName }))
  } catch {
    /* 目标不存在，可安全改名 */
  }
  try {
    await fsp.rename(from, target)
    const relFrom = path.relative(MEDIA_DIR, from).split(path.sep).join('/')
    const relTo = path.relative(MEDIA_DIR, target).split(path.sep).join('/')
    if (isDir) {
      // 合集改名要连带搬走 .player 下同名封面目录
      await fsp.mkdir(path.dirname(path.join(MEDIA_DIR, '.player', relTo)), { recursive: true }).catch(() => {})
      await fsp.rename(path.join(MEDIA_DIR, '.player', relFrom), path.join(MEDIA_DIR, '.player', relTo)).catch(() => {})
    } else {
      const covFrom = path.join(MEDIA_DIR, '.player', relFrom.replace(/\.[^.]+$/, '') + '.jpg')
      const covTo = path.join(MEDIA_DIR, '.player', relTo.replace(/\.[^.]+$/, '') + '.jpg')
      await fsp.mkdir(path.dirname(covTo), { recursive: true }).catch(() => {})
      await fsp.rename(covFrom, covTo).catch(() => {})
    }
    send(res, 200, JSON.stringify({ ok: true, path: relTo }))
  } catch (e) {
    send(res, 500, 'Rename failed: ' + (e.message || e))
  }
}

/* ---------- 新建合集：media 下建空目录，供「上传到合集」使用 ---------- */
async function handleMkdir(req, res) {
  if (!authorized(req)) return send(res, 401, 'Forbidden: bad password')
  const u = new URL(req.url, 'http://x')
  const name = String(u.searchParams.get('name') || '')
    .trim()
    .replace(/[\\/]/g, '')
  if (!name || name.startsWith('.')) return send(res, 400, 'Bad name')
  const abs = safeResolve(name)
  if (!abs) return send(res, 400, 'Bad name')
  try {
    await fsp.access(abs)
    return send(res, 409, JSON.stringify({ error: 'exists', message: '已存在同名文件或合集：' + name }), JSON_HEADERS)
  } catch {
    /* 不存在，可以创建 */
  }
  try {
    await fsp.mkdir(abs)
    send(res, 200, JSON.stringify({ ok: true, name }), JSON_HEADERS)
  } catch (e) {
    send(res, 500, 'Mkdir failed: ' + (e.message || e))
  }
}

/* ---------- 封面：接收客户端上传的 JPEG dataURL，写入 .player/<去扩展名>.jpg ---------- */
async function handleThumb(req, res) {
  if (!authorized(req)) return send(res, 401, 'Forbidden: bad password')
  const u = new URL(req.url, 'http://x')
  const videoAbs = safeResolve(u.searchParams.get('path') || '')
  if (!videoAbs) return send(res, 400, 'Bad path')
  const rel = path.relative(MEDIA_DIR, videoAbs).split(path.sep).join('/')
  const coverRel = '.player/' + rel.replace(/\.[^.]+$/, '') + '.jpg'
  const coverAbs = safeResolve(coverRel)
  if (!coverAbs) return send(res, 400, 'Bad path')
  let body = ''
  req.on('data', (c) => {
    body += c
    if (body.length > 4 * 1024 * 1024) req.destroy() // 封面 base64 上限 4MB，防滥用
  })
  req.on('error', () => {})
  req.on('end', async () => {
    try {
      const b64 = body.slice(body.indexOf(',') + 1)
      await fsp.mkdir(path.dirname(coverAbs), { recursive: true })
      await fsp.writeFile(coverAbs, Buffer.from(b64, 'base64'))
      send(res, 200, JSON.stringify({ ok: true, coverKey: coverRel }))
    } catch (e) {
      send(res, 500, 'Thumb failed: ' + (e.message || e))
    }
  })
}

/* ---------- 取流：支持 Range（拖动进度）、CORS（封面 canvas 不被污染） ---------- */
function send(res, code, body, headers = {}) {
  res.writeHead(code, { 'Access-Control-Allow-Origin': '*', ...headers })
  res.end(res._head ? undefined : body)
}

async function handleMedia(req, res, key) {
  const abs = safeResolve(key)
  if (!abs) return send(res, 400, 'Bad key')
  return serveAbsolute(req, res, abs)
}

// 任意绝对路径取流（/media 与测速样本共用；调用方负责路径校验）
// opts.type：强制覆盖 Content-Type（探测页用同一份样本伪装成二进制文件）
async function serveAbsolute(req, res, abs, opts) {
  let stat
  try {
    stat = await fsp.stat(abs)
  } catch {
    return send(res, 404, 'Not Found')
  }
  if (!stat.isFile()) return send(res, 404, 'Not Found')
  const type = (opts && opts.type) || MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream'
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
  if (range) {
    let start = range[1] ? parseInt(range[1], 10) : 0
    let end = range[1] && range[2] ? parseInt(range[2], 10) : stat.size - 1
    if (!range[1] && range[2]) {
      start = Math.max(stat.size - parseInt(range[2], 10), 0)
      end = stat.size - 1
    }
    if (start >= stat.size || end >= stat.size || start > end) {
      return send(res, 416, '', { 'Content-Range': `bytes */${stat.size}` })
    }
    res.writeHead(206, {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Content-Length': end - start + 1,
      'Access-Control-Allow-Origin': '*',
      'Timing-Allow-Origin': '*',
    })
    if (res._head) return res.end()
    return fs.createReadStream(abs, { start, end }).pipe(res)
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Accept-Ranges': 'bytes',
    'Content-Length': stat.size,
    'Access-Control-Allow-Origin': '*',
    'Timing-Allow-Origin': '*',
  })
  if (res._head) return res.end()
  fs.createReadStream(abs).pipe(res)
}

const server = http.createServer(async (req, res) => {
  try {
    // HEAD 走 GET 的路由逻辑，但只回头不回体（播放器/下载器常用 HEAD 探测长度）
    if (req.method === 'HEAD') { res._head = true; req.method = 'GET' }
    const u = new URL(req.url, 'http://x')
    if (req.method === 'OPTIONS') {
      // 跨域预检：/probe 页会跨源请求 443 / 8443，必须显式放行 Range 头
      return send(res, 204, '', {
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Range, Content-Type, x-upload-password',
        'Access-Control-Max-Age': '86400',
      })
    }
    // erma.cxhhh.cn 是独立单页（滑动变冯器）：该域名下任何路径都只给这一页，
    // 避免 /upload 把媒体库管理入口暴露出去。想看工具箱就跳回主站。
    if (req.method === 'GET' && /^erma\./i.test(req.headers.host || '')
        && (u.pathname === '/tools' || u.pathname === '/tools/')) {
      res.writeHead(302, { Location: 'https://static.cxhhh.cn/tools', 'Cache-Control': 'no-store' })
      return res.end()
    }
    if (req.method === 'GET' && /^erma\./i.test(req.headers.host || '') && u.pathname !== '/favicon.ico') {
      return send(res, 200, RHEO_HTML, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    }
    if (req.method === 'GET' && (u.pathname === '/tools' || u.pathname === '/tools/')) {
      return send(res, 200, TOOLS_HTML, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    }
    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/upload')) {
      // 测速样本大小直接注入页面，省掉客户端开测前那次探测请求
      const html = UPLOAD_HTML.replace(/__SPEEDTEST_BYTES__/g, String(TEST_FILE_SIZE))
      return send(res, 200, html, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    }
    if (req.method === 'POST' && u.pathname === '/api/auth') return handleAuth(req, res)
    if (req.method === 'GET' && u.pathname === '/api/session') {
      const ok = !!sessionOf(req)
      return send(res, ok ? 200 : 401, JSON.stringify({ ok }), { ...JSON_HEADERS, 'Cache-Control': 'no-store' })
    }
    if (req.method === 'POST' && u.pathname === '/api/logout') {
      sessions.delete(sessionOf(req))
      return send(res, 200, JSON.stringify({ ok: true }), {
        ...JSON_HEADERS,
        'Set-Cookie': sessionCookie('', 0),
        'Cache-Control': 'no-store',
      })
    }
    if (req.method === 'GET' && u.pathname === '/api/list') {
      if (PROTECT_LIST && !authorized(req)) return send(res, 401, JSON.stringify({ error: 'unauthorized' }), JSON_HEADERS)
      const tree = await listTree()
      return send(res, 200, JSON.stringify(tree), { ...JSON_HEADERS, 'Cache-Control': 'no-store' })
    }
    if (req.method === 'POST' && u.pathname === '/api/upload') return handleUpload(req, res)
    if (req.method === 'POST' && u.pathname === '/api/upload/init') return handleUploadInit(req, res)
    if (req.method === 'POST' && u.pathname === '/api/upload/part') return handleUploadPart(req, res)
    if (req.method === 'POST' && u.pathname === '/api/upload/done') return handleUploadDone(req, res)
    if (req.method === 'POST' && u.pathname === '/api/upload/abort') return handleUploadAbort(req, res)
    if (req.method === 'POST' && u.pathname === '/api/delete') return handleDelete(req, res)
    if (req.method === 'POST' && u.pathname === '/api/rename') return handleRename(req, res)
    if (req.method === 'POST' && u.pathname === '/api/mkdir') return handleMkdir(req, res)
    if (req.method === 'POST' && u.pathname === '/api/thumb') return handleThumb(req, res)
    if (req.method === 'GET' && u.pathname === '/probe') {
      return send(res, 200, PROBE_HTML, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    }
    if (req.method === 'GET' && u.pathname === '/speedtest.mp4') {
      return serveAbsolute(req, res, TEST_FILE)
    }
    // 探测页专用：同一份样本（内容完全相同），只把扩展名与 Content-Type 换掉，
    // 用来判断中间设备是按「.mp4 / video/mp4」特征限速，还是按 IP、按流量体积。
    if (req.method === 'GET' && u.pathname === '/speedtest.bin') {
      return serveAbsolute(req, res, TEST_FILE, { type: 'application/octet-stream' })
    }
    // 探测页专用：延迟探针，32 字节、禁缓存，用于量首包与复用往返
    if (req.method === 'GET' && u.pathname === '/ping.txt') {
      return send(res, 200, 'pong\n', {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Timing-Allow-Origin': '*',
      })
    }
    if (req.method === 'GET' && u.pathname.startsWith('/media/')) {
      return handleMedia(req, res, u.pathname.slice('/media/'.length))
    }
    send(res, 404, 'Not Found')
  } catch (e) {
    send(res, 500, 'Server error: ' + (e.message || e))
  }
})

fs.mkdirSync(MEDIA_DIR, { recursive: true })
ensureTestFile()
sweepUploadTmp()
server.listen(PORT, HOST, () => {
  console.log(`[晚间新闻媒体服务器] http://${HOST}:${PORT}`)
  console.log(`  管理台: http://<本机IP>:${PORT}/   访问密码: ${UPLOAD_PASSWORD}（6 位）`)
  console.log(`  存储目录: ${MEDIA_DIR}`)
})
