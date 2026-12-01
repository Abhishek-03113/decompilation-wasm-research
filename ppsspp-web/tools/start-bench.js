// How long "Your games" (play.html) takes from clicking Play to the game's first picture, split
// into: loading the core (script, .wasm download + compile, .data download), opening storage,
// loading the game, the first frame, and the first frame that isn't black. Runs cold (browser cache
// cleared) and warm (second visit) for each round.
//   bun tools/start-bench.js <game.iso> [rounds] [url]
const { chromium } = require('playwright')
const fs = require('fs')
const os = require('os')
const path = require('path')
// delay: milliseconds between the page showing its games and the click (the emulator preloads meanwhile).
const [, , iso, rounds = '2', url = 'http://localhost:8080/play.html', delay = '0'] = process.argv
if (!iso) { console.error('usage: bun tools/start-bench.js <game.iso> [rounds] [url]'); process.exit(2) }

;(async () => {
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'start-bench-')),
    { viewport: { width: 1280, height: 800 }, args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--autoplay-policy=no-user-gesture-required'] })
  let page = await ctx.newPage()
  await page.goto(url)
  await page.waitForSelector('#games')
  await page.setInputFiles('#file', iso)
  await page.waitForFunction(() => /Added |Could not/.test(document.querySelector('#drop-note').textContent), null, { timeout: 600000 })
  const cdp = await ctx.newCDPSession(page)

  const once = async (label) => {
    await page.goto(url)
    await page.waitForSelector('.game .btn.primary')
    await page.waitForTimeout(+delay)
    await page.evaluate(() => { window.__clickAt = performance.now() })
    await page.click('.game .btn.primary')
    // Pages without the timing marks (older deployments): time from the click to the first frame only.
    await page.waitForFunction(() => (window.ppssppStartup && window.ppssppStartup.firstPicture) ||
      (!window.ppssppStartup && window.ppssppCore && window.ppssppCore.M._host_frames_presented() > 0), null, { timeout: 180000 })
    const legacy = await page.evaluate(() => (window.ppssppStartup ? null : { firstFrame: Math.round(performance.now() - window.__clickAt),
      res: Object.fromEntries(performance.getEntriesByType('resource').filter((e) => /ppsspp-core\./.test(e.name))
        .map((e) => [e.name.split('.').pop(), { ms: Math.round(e.duration), kb: Math.round(e.transferSize / 1024) }])) }))
    if (legacy) { console.log(`${label.padEnd(5)} (page without timing marks) click to first frame ${legacy.firstFrame} ms | ${JSON.stringify(legacy.res)}`); return legacy }
    const r = await page.evaluate(() => {
      const t = window.ppssppStartup, ms = (a, b) => Math.round(t[b] - t[a])
      const res = {}
      for (const e of performance.getEntriesByType('resource')) {
        const m = /ppsspp-core\.(js|wasm|data)/.exec(e.name)
        if (m) res[m[1]] = { ms: Math.round(e.duration), kb: Math.round(e.transferSize / 1024) }
      }
      return { total: ms('click', 'firstPicture'), core: ms('click', 'core'), storage: ms('core', 'storage'), load: ms('storage', 'loaded'),
        firstFrame: ms('loaded', 'firstFrame'), firstPicture: ms('firstFrame', 'firstPicture'), res }
    })
    const f = (x) => (x ? `${x.ms} ms/${x.kb} KB` : '-')
    console.log(`${label.padEnd(5)} ${delay}ms wait | total ${String(r.total).padStart(5)} ms | core ${r.core} (js ${f(r.res.js)}, wasm ${f(r.res.wasm)}, data ${f(r.res.data)}) | storage ${r.storage} | load ${r.load} | first frame ${r.firstFrame} | first picture ${r.firstPicture}`)
    return r
  }

  for (let i = 1; i <= +rounds; i++) {
    await cdp.send('Network.clearBrowserCache')
    await once('cold')
    await once('warm')
  }
  await ctx.close()
})()
