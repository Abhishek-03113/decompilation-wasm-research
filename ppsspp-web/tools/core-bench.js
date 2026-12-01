// Benchmark of the libretro runtime ("Your games", play.html) in Chromium.
//
// Boots a game the same way every run (added once to the profile's browser storage), waits a fixed
// time into it (or presses keys on a schedule), then for `seconds` samples once a second:
//   PSP speed (% of 59.94 vblanks/s), game fps, emulated frames/s, and per emulated frame the time on
//   the emulation thread split into begin / run (PSP CPU + GPU commands) / end / present (waiting for
//   the page), plus the page thread's time in retro_run (GL replay) per call and its longest call.
// With --profile it also records a CPU profile of every thread through Chrome's tracing and prints
// each thread's hottest functions (build with WASM_PROFILE=ON for C++ names).
//
// --state N loads save-state slot N (made in the page's menu, kept in the profile's storage) a few
// seconds after boot, so every run measures the same scene; --wait then counts from the load.
//
//   bun tools/core-bench.js <game.iso> [--out dir] [--state 1] [--wait 45] [--seconds 20] [--keys '[[4,"z"]]'] [--profile] [--url ...] [--gpu]
const { chromium } = require('playwright')
const fs = require('fs')
const path = require('path')

const args = process.argv.slice(2)
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : def }
const iso = args[0]
if (!iso || iso.startsWith('--')) { console.error('usage: bun tools/core-bench.js <game.iso> [--out dir] [--wait s] [--seconds s] [--keys json] [--profile] [--url u] [--gpu]'); process.exit(2) }
const out = opt('out', 'bench-out')
const wait = +opt('wait', '45')
const seconds = +opt('seconds', '20')
const keys = JSON.parse(opt('keys', '[[4,"z"]]'))
const url = opt('url', 'http://localhost:8080/play.html')
const profile = args.includes('--profile')
const state = opt('state', '')
// --option key=value (repeatable): core settings for this run, written to the page's saved settings.
const options = {}
args.forEach((a, i) => { if (a === '--option') { const [k, ...v] = args[i + 1].split('='); options[k] = v.join('=') } })
fs.mkdirSync(out, { recursive: true })

;(async () => {
  // --gpu: use the machine's GPU (on a desktop); default is SwiftShader, which is all a container has.
  const gl = args.includes('--gpu') ? [] : ['--enable-unsafe-swiftshader', '--use-angle=swiftshader']
  const ctx = await chromium.launchPersistentContext(path.join(out, 'profile'), {
    viewport: { width: 1280, height: 800 }, args: [...gl, '--autoplay-policy=no-user-gesture-required'] })
  const page = await ctx.newPage()
  await page.goto(url)
  await page.waitForSelector('#games')
  const name = path.basename(iso).replace(/[^\w .()\[\]-]+/g, '_')
  const have = await page.evaluate(async (n) => {
    try { await (await (await navigator.storage.getDirectory()).getDirectoryHandle('uploads')).getFileHandle(n); return true } catch { return false }
  }, name)
  if (!have) {
    await page.setInputFiles('#file', iso)
    await page.waitForFunction(() => /Added |Could not/.test(document.querySelector('#drop-note').textContent), null, { timeout: 600000 })
  }
  await page.evaluate(async (o) => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('options', { create: true })
    const w = await (await dir.getFileHandle('global.json', { create: true })).createWritable()
    await w.write(JSON.stringify(o)); await w.close()
  }, options)
  const renderer = await page.evaluate(() => {
    const gl = document.createElement('canvas').getContext('webgl2'); const i = gl && gl.getExtension('WEBGL_debug_renderer_info')
    return gl ? (i ? gl.getParameter(i.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : 'no WebGL2'
  })
  const info = { game: name, options, renderer, cores: await page.evaluate(() => navigator.hardwareConcurrency), ua: await page.evaluate(() => navigator.userAgent) }
  console.log(JSON.stringify(info))

  await page.click(`.game:has-text("${name.replace(/\.[^.]+$/, '').slice(0, 20)}") .btn.primary, .game .btn.primary`)
  await page.waitForFunction(() => window.ppssppCore && window.ppssppCore.running, null, { timeout: 180000 })
  if (state) {
    await page.waitForTimeout(5000)
    await page.keyboard.press('Escape'); await page.waitForTimeout(1200)
    await page.click('#menu .menu-item:has-text("Load state")'); await page.waitForTimeout(800)
    await page.click(`.slot >> nth=${+state - 1}`)
    await page.waitForFunction(() => /Loaded slot|Could not/.test(document.querySelector('#toast').textContent), null, { timeout: 60000 })
    console.log('state:', await page.textContent('#toast'))
  }
  const t0 = Date.now()
  for (let s = 0; s < wait; s++) {
    for (const [at, key] of keys) if (at === s) { await page.keyboard.down(key); await page.waitForTimeout(120); await page.keyboard.up(key) }
    await page.waitForTimeout(Math.max(0, t0 + (s + 1) * 1000 - Date.now()))
  }
  await page.screenshot({ path: path.join(out, 'scene.png') })

  const read = () => page.evaluate(() => {
    const M = window.ppssppCore.M, S = (i) => M._PPSSPPWebCore_Stat(i)
    return { t: performance.now(), frames: S(0), begin: S(1), run: S(2), end: S(3), present: S(4), vps: S(10), fps: S(11), speed: S(12),
      runs: M._host_runs(), runMs: M._host_run_ms(), runMax: M._host_run_max_ms(), presented: M._host_frames_presented(),
      w: M._host_width(), h: M._host_height() }
  })

  let cdp = null
  if (profile) {
    cdp = await ctx.newCDPSession(page)
    await cdp.send('Tracing.start', { transferMode: 'ReturnAsStream', traceConfig: {
      includedCategories: ['disabled-by-default-v8.cpu_profiler', 'v8.execute', '__metadata'], recordMode: 'recordContinuously' } })
  }

  const rows = []
  let prev = await read()
  for (let s = 0; s < seconds; s++) {
    await page.waitForTimeout(1000)
    const cur = await read()
    const dt = (cur.t - prev.t) / 1000, df = cur.frames - prev.frames || 1, dr = cur.runs - prev.runs || 1
    rows.push({
      speed: cur.speed, vps: cur.vps, fps: cur.fps, emuFps: (cur.frames - prev.frames) / dt, shownFps: (cur.presented - prev.presented) / dt,
      beginMs: (cur.begin - prev.begin) / 1000 / df, runMs: (cur.run - prev.run) / 1000 / df, endMs: (cur.end - prev.end) / 1000 / df,
      presentMs: (cur.present - prev.present) / 1000 / df, pageHz: (cur.runs - prev.runs) / dt, retroRunMs: (cur.runMs - prev.runMs) / dr, retroRunMax: cur.runMax,
      size: cur.w + 'x' + cur.h })
    prev = cur
  }
  await page.screenshot({ path: path.join(out, 'scene-end.png') })

  const avg = (k) => rows.reduce((n, r) => n + r[k], 0) / rows.length
  const pct = (k, p) => { const v = rows.map((r) => r[k]).sort((a, b) => a - b); return v[Math.min(v.length - 1, Math.floor(p * v.length))] }
  const summary = {
    speedPct: avg('speed'), gameFps: avg('fps'), emuFramesPerS: avg('emuFps'), shownFps: avg('shownFps'), pageLoopHz: avg('pageHz'),
    emuMsPerFrame: { begin: avg('beginMs'), run: avg('runMs'), end: avg('endMs'), present: avg('presentMs'), total: avg('beginMs') + avg('runMs') + avg('endMs') + avg('presentMs') },
    pageRetroRunMs: { avg: avg('retroRunMs'), worst: Math.max(...rows.map((r) => r.retroRunMax)) },
    speedP10: pct('speed', 0.1), size: rows[rows.length - 1].size,
  }
  console.log('per second:')
  for (const r of rows) console.log(`  speed ${r.speed.toFixed(0)}% fps ${r.fps.toFixed(0)} | emu ${r.emuFps.toFixed(0)}/s: run ${r.runMs.toFixed(1)} begin ${r.beginMs.toFixed(1)} end ${r.endMs.toFixed(1)} present ${r.presentMs.toFixed(1)} ms | page ${r.pageHz.toFixed(0)} Hz retro_run ${r.retroRunMs.toFixed(1)} ms (max ${r.retroRunMax.toFixed(1)})`)
  console.log('summary: ' + JSON.stringify(summary, (k, v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : v)))

  const result = { info, state, wait, seconds, keys, summary, rows }
  if (cdp) {
    const done = new Promise((r) => cdp.once('Tracing.tracingComplete', r))
    await cdp.send('Tracing.end')
    const { stream } = await done
    let text = ''
    for (;;) { const c = await cdp.send('IO.read', { handle: stream, size: 1 << 22 }); text += c.data; if (c.eof) break }
    await cdp.send('IO.close', { handle: stream })
    const trace = JSON.parse(text)
    const events = trace.traceEvents || trace
    fs.writeFileSync(path.join(out, 'trace.json'), JSON.stringify(events))
    result.hotspots = hotspots(events)
    for (const t of result.hotspots) {
      console.log(`\nthread ${t.thread} (${t.samples} samples, ${(t.busy * 100).toFixed(0)}% busy):`)
      for (const f of t.top) console.log(`  ${(f.share * 100).toFixed(1).padStart(5)}%  ${f.name}`)
    }
  }
  fs.writeFileSync(path.join(out, 'result.json'), JSON.stringify(result, null, 1))
  await ctx.close()
})()

// Self time per function per thread, from the trace's ProfileChunk events.
function hotspots(events) {
  const names = {}
  for (const e of events) if (e.name === 'thread_name' && e.args) names[e.pid + ':' + e.tid] = e.args.name
  const threads = {}
  for (const e of events) {
    if (e.name !== 'ProfileChunk' || !e.args || !e.args.data || !e.args.data.cpuProfile) continue
    const key = e.pid + ':' + e.tid
    const t = threads[key] || (threads[key] = { nodes: {}, counts: {}, samples: 0, idle: 0 })
    const p = e.args.data.cpuProfile
    for (const n of p.nodes || []) t.nodes[n.id] = n.callFrame.functionName || '(anonymous ' + (n.callFrame.url || '').split('/').pop() + ')'
    for (const id of p.samples || []) {
      const fn = t.nodes[id] || '?'
      t.samples++
      if (fn === '(idle)' || fn === '(program)' || fn === '(garbage collector)') { if (fn === '(idle)') t.idle++ }
      t.counts[fn] = (t.counts[fn] || 0) + 1
    }
  }
  return Object.entries(threads).filter(([, t]) => t.samples > 50).map(([key, t]) => ({
    thread: names[key] || key, samples: t.samples, busy: 1 - t.idle / t.samples,
    top: Object.entries(t.counts).filter(([n]) => n !== '(idle)').sort((a, b) => b[1] - a[1]).slice(0, 15).map(([name, c]) => ({ name, share: c / t.samples })),
  })).sort((a, b) => b.samples * b.busy - a.samples * a.busy)
}
