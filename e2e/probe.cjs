// E2E 探针：用 Playwright 驱动真实 Electron，验证 iframe 拆分后的关键 bug 修复
// 运行：node e2e/probe.cjs （需先 vite build）
const { _electron } = require('playwright-core')
const os = require('os')
const path = require('path')
const fs = require('fs')

const ROOT = path.resolve(__dirname, '..')
const UDD = fs.mkdtempSync(path.join(os.tmpdir(), 'evening-e2e-'))

const results = []
const consoleErrors = []
const pageErrors = []

function record(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`)
}
async function check(name, fn) {
  try {
    await fn()
    record(name, true)
  } catch (e) {
    record(name, false, String(e.message || e).split('\n')[0])
  }
}
// 断言式抛错
function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

;(async () => {
  const app = await _electron.launch({
    executablePath: require('electron'),
    args: [ROOT, `--user-data-dir=${UDD}`],
  })
  const win = await app.firstWindow()
  win.on('console', (m) => {
    if (m.type() === 'error') consoleErrors.push(m.text())
  })
  win.on('pageerror', (e) => pageErrors.push(String(e.message || e)))

  await win.waitForSelector('.app-root', { timeout: 15000 })

  // 取 iframe 对应的 frame（按 URL 片段匹配），轮询直到出现
  async function getFrame(urlRe, timeout = 8000) {
    const t0 = Date.now()
    while (Date.now() - t0 < timeout) {
      const f = win.frames().find((fr) => urlRe.test(fr.url()))
      if (f) return f
      await win.waitForTimeout(120)
    }
    throw new Error(`未找到匹配 ${urlRe} 的 iframe`)
  }

  // ---------- 0. 基础外壳仍在主窗口 ----------
  await check('侧栏主导航含 播放器/视频库，历史在下方工具区', async () => {
    await win.waitForSelector('.sidebar .nav-list', { timeout: 8000 })
    for (const t of ['播放器', '视频库']) {
      assert(await win.locator(`.sidebar .nav-item >> text=${t}`).count(), `缺少导航项 ${t}`)
    }
    assert(!(await win.locator('.sidebar .nav-item >> text=历史').count()), '历史不应再在主导航')
    assert(await win.locator('.sidebar .bottom-tools button[title="观看历史"]').count(), '下方工具区缺少历史入口')
  })

  // ---------- 1. 核心 bug：视频库 iframe 首屏初始化不应冒泡弹回播放器 ----------
  await check('有会话时加载视频库 iframe 不弹回播放器', async () => {
    // 种一个有效上次会话：reload 开机 restoreLastSession 会填充父窗口 playerStore.playlist（旧 bug 的触发条件）
    await win.evaluate(() => {
      localStorage.setItem(
        'evening-news:last-session',
        JSON.stringify({ playlist: [{ name: 'x', path: 'C:/demo/x.mp4' }], index: 0 }),
      )
    })
    await win.reload()
    await win.waitForSelector('.app-root')
    // reload 保留原 hash；确保停在库页（playlist 已在开机时填充）
    await win.evaluate(() => {
      if (!location.hash.includes('/library')) location.hash = '#/library'
    })
    // 等 library iframe 挂载并渲染
    const frame = await getFrame(/library\.html/)
    await frame.waitForSelector('.library-page', { timeout: 8000 })
    // 关键：iframe 首屏导航（旧 bug 会向父窗口冒泡 '/'）后，hash 必须仍停在 /library
    await win.waitForTimeout(1200)
    const hash = await win.evaluate(() => location.hash)
    assert(hash.includes('/library'), `加载视频库 iframe 后弹回了 ${hash}`)
  })

  // ---------- 2. iframe 能拿到 electronAPI（RPC 桥接），视频库渲染本地/云端切换 ----------
  await check('视频库 iframe 通过 API 桥接渲染出本地/云端切换', async () => {
    const frame = await getFrame(/library\.html/)
    // 无 API 会显示"需在 Electron"；有 API 才显示 mode-switch
    await frame.waitForSelector('.mode-switch .seg', { timeout: 8000 })
    assert(await frame.locator('.mode-switch .seg', { hasText: '本地' }).count(), '缺本地切换')
    assert(await frame.locator('.mode-switch .seg', { hasText: '云端' }).count(), '缺云端切换')
    // 切本地 → 空态文案
    await frame.locator('.mode-switch .seg', { hasText: '本地' }).click()
    await frame.waitForSelector('text=选择一个包含 mp4 视频的文件夹', { timeout: 6000 })
  })

  // ---------- 3. iframe 主题跟随父窗口切换 ----------
  await check('视频库 iframe 浅色；父切深色后 iframe 同步变深', async () => {
    const frame = await getFrame(/library\.html/)
    // 非播放器页默认浅色
    const dark0 = await frame.evaluate(() => document.documentElement.hasAttribute('dark'))
    assert(dark0 === false, '视频库 iframe 初始应为浅色')
    // 父窗口点主题切换按钮 → 深色
    await win.locator('.bottom-tools .tool[title="深色/浅色模式"]').click()
    await win.waitForFunction(() => document.documentElement.hasAttribute('dark'), null, { timeout: 5000 })
    // 轮询等待 iframe 收到 postMessage 应用深色
    await win.waitForFunction(
      () => {
        const f = document.querySelector('.page-iframe')
        return f && f.contentDocument && f.contentDocument.documentElement.hasAttribute('dark')
      },
      null,
      { timeout: 6000 },
    ).catch(async () => {
      // file:// 主窗口可能无法直接读 contentDocument，则用 frame 句柄判定
      const d = await frame.evaluate(() => document.documentElement.hasAttribute('dark'))
      assert(d === true, '切深色后 iframe 应变为深色')
    })
    const darkNow = await frame.evaluate(() => document.documentElement.hasAttribute('dark'))
    assert(darkNow === true, '切深色后 iframe 未同步为深色')
    // 复位浅色
    await win.locator('.bottom-tools .tool[title="深色/浅色模式"]').click()
  })

  // ---------- 4. 合集详情跨 frame 数据同步 ----------
  await check('合集详情 iframe 读到跨 frame 的 collectionStore 并渲染', async () => {
    await win.evaluate(() => {
      localStorage.setItem(
        'evening-news:collection',
        JSON.stringify({
          name: '测试合集',
          isCloud: false,
          videos: [
            { name: 'P1', path: 'C:/demo/p1.mp4', relKey: 'c/p1.mp4', thumb: null },
            { name: 'P2', path: 'C:/demo/p2.mp4', relKey: 'c/p2.mp4', thumb: null },
          ],
        }),
      )
    })
    await win.evaluate(() => (location.hash = '#/collection'))
    const frame = await getFrame(/collection\.html/)
    await frame.waitForSelector('.collection-page', { timeout: 8000 })
    // 若数据没同步进来，CollectionPage 会 replace 回 /library；这里应停住并渲染 2 张卡
    await win.waitForFunction(() => location.hash.includes('/collection'), null, { timeout: 5000 })
    const cards = await frame.locator('.collection-page .card').count()
    assert(cards === 2, `合集卡片数 ${cards} ≠ 2（跨 frame 数据未同步？）`)
    await frame.waitForSelector('text=测试合集', { timeout: 5000 })
  })

  // ---------- 5. 设置页 iframe（已不含定时段）渲染 ----------
  await check('设置页 iframe 渲染且不含"定时关闭"段', async () => {
    await win.evaluate(() => (location.hash = '#/settings'))
    const frame = await getFrame(/settings\.html/)
    await frame.waitForSelector('.settings-page', { timeout: 8000 })
    await frame.waitForSelector('text=媒体键接管', { timeout: 5000 })
    // 定时关闭已拆到独立 timer 页
    const hasTimer = await frame.locator('text=启用定时关闭').count()
    assert(hasTimer === 0, '设置页不应再有定时关闭段（已拆到 timer 页）')
  })

  // ---------- 6. 定时器独立页 iframe 渲染 ----------
  await check('定时器 iframe 渲染"定时播放"页并可开关同步', async () => {
    await win.evaluate(() => (location.hash = '#/timer'))
    const frame = await getFrame(/timer\.html/)
    await frame.waitForSelector('.timer-page', { timeout: 8000 })
    await frame.waitForSelector('text=启用定时播放', { timeout: 5000 })
    // 打开开关 → localStorage timer.enabled 变 true
    await frame.locator('.row:has-text("启用定时播放") .switch .track').click()
    await win.waitForFunction(
      () => JSON.parse(localStorage.getItem('evening-news:timer') || '{}').enabled === true,
      null,
      { timeout: 5000 },
    )
    // 关闭复位
    await frame.locator('.row:has-text("启用定时播放") .switch .track').click()
    await win.waitForFunction(
      () => JSON.parse(localStorage.getItem('evening-news:timer') || '{}').enabled === false,
      null,
      { timeout: 5000 },
    )
  })

  // ---------- 7. 观看历史已改为侧栏居中弹层（遮罩 → loading → 面板），不再是路由页 ----------
  // Electron 窗口下 viewportSize() 为 null，视口尺寸从页面取 innerWidth/Height
  async function viewport() {
    return win.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
  }
  // 取居中弹层的几何中心与视口中心的偏差（px）
  async function centerOffset(sel) {
    const box = await win.locator(sel).boundingBox()
    if (!box) throw new Error(`${sel} 不可见，拿不到 boundingBox`)
    const vp = await viewport()
    return {
      dx: Math.round(box.x + box.width / 2 - vp.width / 2),
      dy: Math.round(box.y + box.height / 2 - vp.height / 2),
    }
  }
  await check('历史弹层：点图标先出遮罩与 loading，面板不在 loading 阶段提前出现', async () => {
    await win.locator('.sidebar .bottom-tools button[title="观看历史"]').click()
    await win.waitForSelector('.tp-mask', { timeout: 2000 })
    await win.waitForSelector('.tp-loading', { timeout: 2000 })
    assert(!(await win.locator('.history-panel').count()), 'loading 阶段就弹出了面板')
    await win.waitForSelector('.history-panel', { timeout: 3000 })
  })
  await check('历史面板全屏居中（中心偏差≤2px）且窗口内可点行续播', async () => {
    const { dx, dy } = await centerOffset('.history-panel')
    assert(Math.abs(dx) <= 2 && Math.abs(dy) <= 2, `历史面板未居中 dx=${dx} dy=${dy}`)
    assert(await win.locator('.history-panel .history-page').count(), '居中窗口内未渲染历史列表')
  })
  await check('点遮罩收起弹层，遮罩一并消失', async () => {
    const vp = await viewport()
    await win.mouse.click(vp.width - 12, vp.height - 12) // 遮罩区右下角，必在面板外
    await win.waitForSelector('.history-panel', { state: 'detached', timeout: 2000 })
    await win.waitForSelector('.tp-mask', { state: 'detached', timeout: 2000 })
  })
  await check('定时弹层同样居中，与历史互斥（不共存）且再点图标可收起', async () => {
    await win.locator('.sidebar .bottom-tools button[title="定时播放"]').click()
    await win.waitForSelector('.timer-panel', { timeout: 3000 })
    const { dx, dy } = await centerOffset('.timer-panel')
    assert(Math.abs(dx) <= 2 && Math.abs(dy) <= 2, `定时面板未居中 dx=${dx} dy=${dy}`)
    assert(!(await win.locator('.history-panel').count()), '两个弹层同时打开')
    await win.locator('.sidebar .bottom-tools button[title="定时播放"]').click()
    await win.waitForSelector('.timer-panel', { state: 'detached', timeout: 2000 })
  })
  await check('历史不再是路由页（#/history 走兜底重定向）', async () => {
    await win.evaluate(() => (location.hash = '#/history'))
    await win.waitForTimeout(600)
    assert(!(await win.locator('.history-page').count()), '#/history 仍渲染了历史页')
    const hash = await win.evaluate(() => location.hash)
    assert(hash !== '#/history', `#/history 未被兜底重定向，当前 ${hash}`)
  })
  await check('设置页 iframe 内渲染"关于"段与"云端"服务器地址段', async () => {
    await win.evaluate(() => (location.hash = '#/settings'))
    const frame = await getFrame(/settings\.html/)
    await frame.waitForSelector('.settings-page', { timeout: 8000 })
    await frame.waitForSelector('text=应用版本', { timeout: 5000 })
    await frame.waitForSelector('text=晚间新闻', { timeout: 5000 })
    await frame.waitForSelector('text=服务器地址', { timeout: 5000 })
  })

  // ---------- 7.5 工具按钮：主进程新窗口打开配置工具 ----------
  await check('点击工具按钮弹出新窗口(配置工具)', async () => {
    const before = app.windows().length
    // CSS 属性精确匹配 title="工具" 的按钮
    await win.locator('.sidebar .bottom-tools button[title="工具"]').click()
    const t0 = Date.now()
    while (Date.now() - t0 < 8000 && app.windows().length <= before) {
      await win.waitForTimeout(120)
    }
    assert(app.windows().length > before, '未弹出新窗口')
    const tools = app.windows()[app.windows().length - 1]
    await tools.waitForSelector('#bar', { timeout: 8000 })
    // shell 标题栏左上应有后退/前进两个导航按钮
    assert(await tools.locator('#bar #back').count(), '缺少后退按钮')
    assert(await tools.locator('#bar #fwd').count(), '缺少前进按钮')
    // 加载指示位于标题左侧（与标题同处居中组内）
    assert(await tools.locator('#title-wrap #loading').count(), '缺少标题左侧的加载指示')
    // 复制链接 / 浏览器打开两个动作位，且专用 preload 已挂上（否则点不动）
    assert(await tools.locator('#bar #copy').count(), '缺少复制链接按钮')
    assert(await tools.locator('#bar #browse').count(), '缺少浏览器打开按钮')
    await tools.waitForFunction(
      () => typeof window.shellHost?.copyText === 'function' && typeof window.shellHost?.openExternal === 'function',
      null,
      { timeout: 8000 },
    )
    // shell 已把主题写进内嵌页 URL（协同约定），据此确认外框与内页主题一致
    const src = await tools.locator('#wv').getAttribute('src')
    assert(/[?&]theme=(dark|light)/.test(src || ''), `webview src 未携带 theme 参数: ${src}`)
    await tools.close()
  })

  // ---------- 8. 播放器无会话守卫仍生效 ----------
  await check('播放器无会话时重定向到视频库', async () => {
    await win.evaluate(() => {
      localStorage.removeItem('evening-news:last-session')
      localStorage.removeItem('evening-news:playlist-sync')
    })
    await win.reload()
    await win.waitForSelector('.app-root')
    await win.evaluate(() => (location.hash = '#/recommend'))
    await win.waitForFunction(() => location.hash.includes('/library'), null, { timeout: 6000 })
  })

  // ---------- 9. 所有 iframe 页均被预加载（link[rel=prefetch] 注入） ----------
  await check('启动空闲后 4 个 iframe 页均注入 prefetch 链接', async () => {
    await win.waitForFunction(
      () => {
        const want = ['library.html', 'collection.html', 'settings.html', 'timer.html']
        const hrefs = Array.from(document.querySelectorAll('head link[rel=prefetch]')).map((l) => l.href)
        return want.every((f) => hrefs.some((h) => h.includes(f)))
      },
      null,
      { timeout: 8000 },
    )
    const n = await win.evaluate(
      () => document.querySelectorAll('head link[rel=prefetch]').length,
    )
    assert(n >= 4, `prefetch 链接数 ${n} < 4`)
  })

  await app.close()

  console.log('\n================ 运行时错误 ================')
  console.log('页面未捕获异常(pageerror):', pageErrors.length ? pageErrors : '无')
  const realConsole = consoleErrors.filter(
    (t) => !/ERR_(INTERNET|NETWORK|NAME|SOCKET)|404|Failed to load resource|net::|COS|RequestError|连接|timeout|abort/i.test(t),
  )
  console.log('控制台错误(排除网络类):', realConsole.length ? realConsole : '无')

  const passed = results.filter((r) => r.ok).length
  console.log(`\n结果：${passed}/${results.length} 通过`)
  const fails = results.filter((r) => !r.ok)
  if (fails.length) {
    console.log('\n失败项：')
    for (const f of fails) console.log(`  - ${f.name}: ${f.detail}`)
  }
  process.exit(0)
})().catch((e) => {
  console.error('探针自身异常：', e)
  process.exit(1)
})
