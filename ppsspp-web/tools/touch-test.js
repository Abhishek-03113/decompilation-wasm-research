// Tests the on-screen touch controls (public/touch-controls.js) in an emulated phone (Pixel 7), with
// real multi-touch events sent through the DevTools protocol.
//   bun tools/touch-test.js play <game.iso> [outdir] [url]       Your games (libretro core)
//   bun tools/touch-test.js classic - [outdir] [url] [profile]    server library (SDL build); the profile
//                                                                  should already hold the synced games
// Checks: controls show automatically on the phone and not on a desktop; several buttons at once;
// sliding between face buttons; analog stick values; the game reacts; the menu button; the layout
// editor (move, remap, persist after reload); landscape and portrait screenshots.
const { chromium, devices } = require('playwright')
const fs = require('fs')
const os = require('os')
const path = require('path')
const [, , mode = 'play', iso, outdir = 'touch-shots', urlArg, profileArg] = process.argv
const url = urlArg || (mode === 'play' ? 'http://localhost:8080/play.html' : 'http://localhost:8080/library/')
fs.mkdirSync(outdir, { recursive: true })
const gl = ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--autoplay-policy=no-user-gesture-required']
const results = []
const check = (name, ok, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`) }

;(async () => {
  const profile = profileArg || fs.mkdtempSync(path.join(os.tmpdir(), 'touch-test-'))
  // Landscape phone: the usual way to play.
  const phone = devices['Pixel 7']
  const land = { width: phone.viewport.height, height: phone.viewport.width }
  const ctx = await chromium.launchPersistentContext(profile, { ...phone, viewport: land, screen: land, args: gl })
  const page = await ctx.newPage()
  const log = []
  page.on('console', (m) => log.push(m.type() + ' ' + m.text()))
  page.on('pageerror', (e) => log.push('PAGEERROR ' + e.message))
  const cdp = await ctx.newCDPSession(page)
  const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map((p, i) => ({ x: p.x, y: p.y, id: p.id ?? i })) })
  const rects = () => page.evaluate(() => window.ppssppTouch.rects)
  const state = () => page.evaluate(() => window.ppssppTouch.state)
  const shot = (n) => page.screenshot({ path: `${outdir}/${n}.png` })

  await page.goto(url)
  if (mode === 'play') {
    await page.waitForSelector('#games')
    if (!(await page.$('.game'))) {
      await page.setInputFiles('#file', iso)
      await page.waitForFunction(() => /Added |Could not/.test(document.querySelector('#drop-note').textContent), null, { timeout: 600000 })
    }
    await page.waitForSelector('.game .btn.primary')
    await page.tap('.game .btn.primary')
    await page.waitForFunction(() => window.ppssppCore && window.ppssppCore.running && window.ppssppTouch, null, { timeout: 180000 })
  } else {
    await page.waitForSelector('.game[aria-disabled="false"]', { timeout: 900000 })
    await page.tap('.game')
    await page.waitForFunction(() => window.ppssppTouch && !document.querySelector('#touch').hidden, null, { timeout: 180000 })
  }
  await page.waitForTimeout(4000)
  check('controls show automatically on the phone', !(await page.evaluate(() => document.querySelector('#touch').hidden)))
  await shot('1-landscape')

  // Two buttons at once: D-pad right + Cross.
  let r = await rects()
  const face = r.face, dpad = r.dpad
  const cross = { x: face.cx, y: face.cy + face.r * 0.6 }, square = { x: face.cx - face.r * 0.6, y: face.cy }, triangle = { x: face.cx, y: face.cy - face.r * 0.6 }
  await touch('touchStart', [{ x: dpad.cx + dpad.r * 0.7, y: dpad.cy, id: 1 }, { ...cross, id: 2 }])
  await page.waitForTimeout(150)
  let s = await state()
  check('multi-touch: D-pad right and Cross together', s.buttons === (0x20 | 0x4000), 'buttons 0x' + s.buttons.toString(16))
  if (mode === 'play') {
    const lr = await page.evaluate(() => { const M = window.ppssppCore.M; return Array.from(new Int16Array(M.HEAPU8.buffer, M._host_input(), 20)) })
    check('libretro input array gets them (RIGHT=7, B=0)', lr[7] === 1 && lr[0] === 1, `[${lr.slice(0, 12).join(',')}]`)
  }
  await shot('2-pressed')
  await touch('touchEnd', [])
  await page.waitForTimeout(100)
  check('released', (await state()).buttons === 0)

  // Slide from Square to Triangle without lifting.
  await touch('touchStart', [{ ...square, id: 3 }]); await page.waitForTimeout(80)
  const s1 = (await state()).buttons
  for (let i = 1; i <= 6; i++) { await touch('touchMove', [{ x: square.x + (triangle.x - square.x) * i / 6, y: square.y + (triangle.y - square.y) * i / 6, id: 3 }]); await page.waitForTimeout(30) }
  const s2 = (await state()).buttons
  await touch('touchEnd', [])
  check('slide from Square to Triangle', s1 === 0x8000 && s2 === 0x1000, `0x${s1.toString(16)} -> 0x${s2.toString(16)}`)

  // Analog stick: push up-right.
  const st = r.stick
  await touch('touchStart', [{ x: st.cx, y: st.cy, id: 4 }]); await page.waitForTimeout(50)
  await touch('touchMove', [{ x: st.cx + st.r * 0.5, y: st.cy - st.r * 0.5, id: 4 }]); await page.waitForTimeout(150)
  s = await state()
  check('analog stick: up-right gives x>0, y>0', s.x > 0.5 && s.y > 0.5, `x ${s.x.toFixed(2)} y ${s.y.toFixed(2)}`)
  await shot('3-stick')
  await touch('touchEnd', [])

  // The game reacts: Cross a few times (Tekken 6: the autosave notice, then the logos).
  const before = await page.screenshot()
  for (let i = 0; i < 3; i++) { await touch('touchStart', [{ ...cross, id: 5 }]); await page.waitForTimeout(150); await touch('touchEnd', []); await page.waitForTimeout(1500) }
  await page.waitForTimeout(3000)
  const after = await page.screenshot()
  check('the game reacts to touch input (screen changed)', Buffer.compare(before, after) !== 0)
  await shot('4-after-cross')

  // Menu button: Your games' own menu, or PPSSPP's pause menu on the server library page.
  const menu = r.menu
  await touch('touchStart', [{ x: menu.cx, y: menu.cy, id: 6 }]); await page.waitForTimeout(100); await touch('touchEnd', [])
  await page.waitForTimeout(1500)
  if (mode === 'play') check('menu button opens the game menu', await page.isVisible('#menu'))
  await shot('5-menu')
  if (mode === 'play') { await page.keyboard.press('Escape'); await page.waitForTimeout(800) }
  else { await page.keyboard.press('Escape'); await page.waitForTimeout(1500) }

  // Layout editor: move the D-pad, remap face Bottom to Circle, then reload and check both stuck.
  await page.evaluate(() => window.ppssppTouch.edit())
  await page.waitForTimeout(300)
  r = await rects()
  await touch('touchStart', [{ x: r.dpad.cx, y: r.dpad.cy, id: 7 }])
  for (let i = 1; i <= 8; i++) { await touch('touchMove', [{ x: r.dpad.cx + 120 * i / 8, y: r.dpad.cy - 40 * i / 8, id: 7 }]); await page.waitForTimeout(20) }
  await touch('touchEnd', [])
  await touch('touchStart', [{ x: r.face.cx, y: r.face.cy, id: 8 }]); await touch('touchEnd', [])
  await page.waitForTimeout(300)
  await shot('6-editor')
  // In the face editor: the Bottom row's Circle chip on, Cross off.
  await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.tc-map')]
    const bottom = rows.find((r) => r.querySelector('.tc-map-name').textContent === 'Bottom')
    bottom.querySelector('[title="CIRCLE"]').click()
    const again = [...document.querySelectorAll('.tc-map')].find((r) => r.querySelector('.tc-map-name').textContent === 'Bottom')
    again.querySelector('[title="CROSS"]').click()
  })
  await page.waitForTimeout(200)
  await shot('7-remapped')
  await page.evaluate(() => window.ppssppTouch.done())
  const moved = await page.evaluate(() => JSON.parse(localStorage.getItem('ppsspp-touch-v1')))
  await page.reload()
  if (mode === 'play') { await page.waitForSelector('.game .btn.primary'); await page.tap('.game .btn.primary'); await page.waitForFunction(() => window.ppssppTouch && window.ppssppCore.running, null, { timeout: 180000 }) }
  else { await page.waitForSelector('.game[aria-disabled="false"]', { timeout: 900000 }); await page.tap('.game'); await page.waitForFunction(() => window.ppssppTouch && !document.querySelector('#touch').hidden, null, { timeout: 180000 }) }
  await page.waitForTimeout(2500)
  const kept = await page.evaluate(() => ({ dpad: window.ppssppTouch.position('dpad'), bottom: window.ppssppTouch.controls.find((c) => c.id === 'face').map.BOTTOM }))
  check('layout and remap kept after reload', kept.dpad.x > 0.15 && kept.bottom.join() === 'CIRCLE', JSON.stringify(kept) + ' saved ' + JSON.stringify(moved.layouts.landscape.dpad || null))
  r = await rects()
  await touch('touchStart', [{ x: r.face.cx, y: r.face.cy + r.face.r * 0.6, id: 9 }]); await page.waitForTimeout(120)
  s = await state(); await touch('touchEnd', [])
  check('remapped Bottom now sends Circle', s.buttons === 0x2000, '0x' + s.buttons.toString(16))

  // Portrait: the game at the top, controls below.
  await page.evaluate(() => document.fullscreenElement && document.exitFullscreen()); await page.waitForTimeout(500)
  await page.setViewportSize({ width: land.height, height: land.width })
  await page.waitForTimeout(1200)
  await shot('8-portrait')
  check('portrait layout in use', await page.evaluate(() => window.ppssppTouch.orientation() === 'portrait' && document.documentElement.classList.contains('touch-portrait')))
  await ctx.close()

  // Desktop: no touch controls by default.
  const desk = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'touch-desk-')), { viewport: { width: 1280, height: 800 }, args: gl })
  const dp = await desk.newPage()
  await dp.goto(url)
  const deskTouch = await dp.evaluate(() => TouchControls.isTouchDevice())
  check('desktop is not treated as a touch device', deskTouch === false)
  await desk.close()

  fs.writeFileSync(`${outdir}/console.log`, log.join('\n'))
  fs.writeFileSync(`${outdir}/results.json`, JSON.stringify(results, null, 1))
  const failed = results.filter((x) => !x.ok).length
  console.log(`${results.length - failed}/${results.length} passed`)
  if (log.some((l) => l.startsWith('PAGEERROR'))) console.log(log.filter((l) => l.startsWith('PAGEERROR')).join('\n'))
  process.exit(failed ? 1 : 0)
})()
