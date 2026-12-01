// Tests the in-game menu of "Your games" (play.html) in headless Chromium: opens it with Esc, saves
// a state to slot 1, changes a setting, plays on, loads slot 1, then reloads the page and checks the
// state and the setting are still there. Saves screenshots of each step.
//   bun tools/play-menu.js <game.iso> [outdir] [page URL]
// Needs the server running (bun start) and `sh build.sh core`.
const { chromium } = require('playwright')
const fs = require('fs')
const [, , iso, outdir = 'menu-shots', url = 'http://localhost:8080/play.html'] = process.argv
if (!iso) { console.error('usage: bun tools/play-menu.js <game.iso> [outdir] [url]'); process.exit(2) }
fs.mkdirSync(outdir, { recursive: true })

;(async () => {
  const ctx = await chromium.launchPersistentContext(outdir + '/profile', {
    viewport: { width: 1280, height: 800 },
    args: ['--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--autoplay-policy=no-user-gesture-required'] })
  const page = await ctx.newPage()
  const lines = []
  page.on('console', (m) => lines.push(m.type() + ' ' + m.text()))
  page.on('pageerror', (e) => lines.push('PAGEERROR ' + e.message))
  const shot = (name) => page.screenshot({ path: `${outdir}/${name}.png` })
  const step = (...a) => console.log(...a)
  const press = async (key, wait = 300) => { await page.keyboard.press(key); await page.waitForTimeout(wait) }
  const stats = () => page.textContent('#stats').then((t) => t.replace(/\n/g, ' | '))

  await page.goto(url)
  await page.waitForSelector('#games')
  if (!(await page.$('.game'))) {
    await page.setInputFiles('#file', iso)
    await page.waitForFunction(() => /Added |Could not/.test(document.querySelector('#drop-note').textContent), null, { timeout: 600000 })
  }
  await page.waitForFunction(() => !!document.querySelector('.game .meta small')?.textContent.includes('-'), null, { timeout: 30000 }).catch(() => {})

  // 1. Boot and reach the title screen (Cross on the autosave notice).
  await page.click('.game .btn.primary')
  await page.waitForFunction(() => /Game: [1-9]/.test(document.querySelector('#stats').textContent), null, { timeout: 180000 })
  await page.evaluate(() => { document.querySelector('#stats').hidden = false })
  await page.waitForTimeout(4000); await press('z')
  await page.waitForTimeout(16000)
  step('title screen:', await stats())
  await shot('1-title')

  // 2. Open the menu, save to slot 1.
  await press('Escape', 800)
  step('menu open:', await page.isVisible('#menu'), '| paused:', await page.evaluate(() => !window.ppssppCore?.running))
  await shot('2-menu')
  await page.click('#menu .menu-item:has-text("Save state")'); await page.waitForTimeout(600)
  await page.click('.slot >> nth=0')
  await page.waitForFunction(() => /Saved to slot|Could not/.test(document.querySelector('#toast').textContent), null, { timeout: 60000 })
  step('save:', await page.textContent('#toast'))
  await page.waitForTimeout(800)
  await shot('3-saved')

  // 3. Settings: Video tab, rendering resolution down to 1x with the keyboard (focus the value, ArrowLeft).
  await press('Escape', 400)
  await page.click('#menu .menu-item:has-text("Settings")'); await page.waitForTimeout(600)
  await shot('4-settings')
  await page.focus('[data-option="ppsspp_internal_resolution"]')
  await press('ArrowLeft', 400)
  step('resolution setting now:', await page.textContent('[data-option="ppsspp_internal_resolution"] .opt-current'))
  await shot('5-setting-changed')
  await press('Escape', 300); await press('Escape', 800)   // back to main, then close (resume)
  await page.waitForTimeout(3000)
  step('after setting change:', await stats())

  // 4. Play on (Start, then Cross into the menus), then load slot 1: back at the title screen.
  await press('Space', 3000); await press('z', 3000); await press('z', 4000)
  await shot('6-played-on')
  await press('Escape', 800)
  await page.click('#menu .menu-item:has-text("Load state")'); await page.waitForTimeout(800)
  await shot('7-load-screen')
  await page.click('.slot >> nth=0')
  await page.waitForFunction(() => /Loaded slot|Could not/.test(document.querySelector('#toast').textContent), null, { timeout: 60000 })
  step('load:', await page.textContent('#toast'))
  await page.waitForTimeout(3000)
  await shot('8-after-load')

  // 5. Reload: the slot and the setting are still there.
  await page.reload()
  await page.waitForSelector('.game .btn.primary')
  await page.click('.game .btn.primary')
  await page.waitForFunction(() => /Game: [1-9]/.test(document.querySelector('#stats').textContent), null, { timeout: 180000 })
  await page.evaluate(() => { document.querySelector('#stats').hidden = false })
  await page.waitForTimeout(6000)
  step('after reload:', await stats())
  await press('Escape', 800)
  await page.click('#menu .menu-item:has-text("Load state")'); await page.waitForTimeout(800)
  step('slot 1 after reload:', (await page.textContent('.slot >> nth=0')).trim())
  await shot('9-slots-after-reload')

  step('page log:', (await page.textContent('#log')).split('\n').filter((l) => /Saved slot|Loaded slot|Settings:/.test(l)).join(' / '))
  fs.writeFileSync(outdir + '/console.log', lines.join('\n'))
  console.log(lines.filter((l) => /PAGEERROR|Saved slot|Loaded slot|Settings:|Could not|SaveState|error/i.test(l)).slice(0, 30).join('\n'))
  await ctx.close()
})()
