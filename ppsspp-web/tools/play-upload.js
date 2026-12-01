// Tests "Your games" (play.html) in headless Chromium: adds a disc image through the file picker,
// checks its card, boots it with the libretro core, presses keys on a schedule and saves screenshots.
//   bun tools/play-upload.js <game.iso> [outdir] [seconds] [keys as [[second, key], ...]]
// Needs the server running (bun start) and `sh build.sh core`.
const { chromium } = require('playwright')
const [, , iso, outdir = 'play-shots', seconds = '40', keysJson = '[]'] = process.argv
if (!iso) { console.error('usage: bun tools/play-upload.js <game.iso> [outdir] [seconds] [keys]'); process.exit(2) }
const fs = require('fs')
fs.mkdirSync(outdir, { recursive: true })

;(async () => {
  const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--autoplay-policy=no-user-gesture-required'] })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const lines = []
  page.on('console', (m) => lines.push(m.type() + ' ' + m.text()))
  page.on('pageerror', (e) => lines.push('PAGEERROR ' + e.message))
  await page.goto('http://localhost:8080/play.html')
  await page.waitForSelector('#games')
  await page.screenshot({ path: outdir + '/1-empty.png' })

  const t0 = Date.now()
  await page.setInputFiles('#file', iso)
  await page.waitForFunction(() => /Added /.test(document.querySelector('#drop-note').textContent) || /Could not/.test(document.querySelector('#drop-note').textContent), null, { timeout: 600000 })
  console.log('copy:', await page.textContent('#drop-note'), `(${((Date.now() - t0) / 1000).toFixed(1)} s)`)
  await page.waitForFunction(() => document.querySelector('.game .art')?.style.backgroundImage || document.querySelector('.game .icon'), null, { timeout: 30000 }).catch(() => {})
  console.log('card:', (await page.textContent('.game .meta')).trim().replace(/\s+/g, ' '))
  await page.screenshot({ path: outdir + '/2-library.png', fullPage: true })

  await page.click('.game .btn.primary')
  const t1 = Date.now()
  await page.waitForFunction(() => /Game: [1-9]/.test(document.querySelector('#stats').textContent), null, { timeout: 180000 })
  console.log('first frames after', ((Date.now() - t1) / 1000).toFixed(1), 's')
  await page.evaluate(() => { document.querySelector('#stats').hidden = false })

  const keys = JSON.parse(keysJson)
  const start = Date.now()
  let shot = 3
  for (let s = 0; s <= +seconds; s++) {
    for (const [at, key] of keys) if (at === s) { await page.keyboard.down(key); await page.waitForTimeout(120); await page.keyboard.up(key) }
    if (s % 10 === 0) {
      await page.screenshot({ path: `${outdir}/${shot++}-play-${s}s.png` })
      console.log(`${s}s`, (await page.textContent('#stats')).replace(/\n/g, ' | '))
    }
    await page.waitForTimeout(Math.max(0, start + (s + 1) * 1000 - Date.now()))
  }
  fs.writeFileSync(outdir + '/console.log', lines.join('\n'))
  console.log(lines.filter((l) => /PAGEERROR|error|Abort|core\]/i.test(l)).slice(0, 40).join('\n'))
  await browser.close()
})()
