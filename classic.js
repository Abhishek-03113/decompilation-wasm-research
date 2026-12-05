// Runs the PPSSPP WebAssembly build (build/PPSSPPSDL.js, PPSSPP's own SDL frontend) on a page: the
// server Library (library.js) and the PPSSPP page (ppsspp.js) both start games through Classic.start.
//
// Browser storage (OPFS) is mounted at /opfs before main() runs, so PPSSPP's memory stick is
// /opfs/memstick (the server's games plus this player's saves and settings); games players add
// themselves are in /opfs/uploads. The game goes on the command line, so PPSSPP boots it directly
// instead of opening its menu. Multiplayer settings come from net.js (--appendconfig).
//
// The page provides: #launcher, #stage with #hud (#touch-edit, #copy-stats, #fs, #reload, #net-chip),
// #booting, #stats, #canvas, #touch, and #log; and loads diagnostics.js, touch-controls.js, net.js.
'use strict'
;(function () {
  const $ = (id) => document.getElementById(id)

  function log(line) {
    const el = $('log')
    if (!el) return
    el.textContent += line + '\n'
    el.scrollTop = el.scrollHeight
  }

  function checks() {
    const canvas = document.createElement('canvas')
    return [
      ['Cross-origin isolated (threads)', window.crossOriginIsolated === true, 'Serve the page with the COOP/COEP headers (bun start does this).'],
      ['SharedArrayBuffer', typeof SharedArrayBuffer === 'function', 'Needs cross-origin isolation.'],
      ['WebGL 2', !!canvas.getContext('webgl2'), 'Turn on hardware acceleration in the browser.'],
      ['Private file storage (OPFS)', !!(navigator.storage && navigator.storage.getDirectory), 'Use a current Chrome, Edge, Firefox or Safari.'],
    ]
  }

  // Fills #checks (diagnostics) and #check-box (a visible notice) and says whether all is well.
  function runChecks() {
    const box = $('checks'), fails = $('check-fails')
    if (box) box.textContent = ''
    let allOk = true
    for (const [name, ok, fix] of checks()) {
      const div = document.createElement('div')
      div.className = ok ? 'ok' : 'bad'
      div.textContent = (ok ? '✓ ' : '✗ ') + name + (ok ? '' : ': ' + fix)
      if (box) box.appendChild(div)
      if (!ok && fails) fails.appendChild(div.cloneNode(true))
      allOk = allOk && ok
    }
    if ($('check-box')) $('check-box').hidden = allOk
    if (!allOk) log('Some browser features are missing; PPSSPP may not start.')
    return allOk
  }

  // ---- Loading -----------------------------------------------------------------------------

  let started = false
  let failed = false

  function loadRuntime() {
    return new Promise((resolve, reject) => {
      window.Module = {
        canvas: $('canvas'),
        print: (t) => { console.log(t); log(t) },
        printErr: (t) => { console.warn(t); if (!/mprotect|Heap resize|CreateDir|Registered VFS/.test(t)) log(t) },
        locateFile: (p) => '/build/' + p,
        preRun: [() => { window.Module.ENV.HOME = '/opfs' }],
        onRuntimeInitialized: () => resolve(window.Module),
        onAbort: (what) => {
          log('PPSSPP stopped: ' + what)
          startFailed(new Error('PPSSPP stopped: ' + what))
          reject(new Error(String(what)))
        },
      }
      const s = document.createElement('script')
      s.src = '/build/PPSSPPSDL.js'
      s.onerror = () => reject(new Error('build/PPSSPPSDL.js is missing. Run build.sh first.'))
      document.body.appendChild(s)
    })
  }

  async function mountOPFS(Module) {
    Module._PPSSPPWeb_MountOPFS()
    for (let i = 0; i < 200; i++) {
      const state = Module._PPSSPPWeb_OPFSState()
      if (state === 1) return
      if (state === -1) throw new Error('Could not mount browser storage at /opfs')
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('Timed out mounting browser storage')
  }

  // ---- Audio: created inside the Play click (browsers only allow audio from a gesture) ------
  let audio = null

  function createAudio() {
    try {
      const ctx = new AudioContext({ latencyHint: 'interactive' })
      const ready = ctx.audioWorklet.addModule('/audio-worklet.js').then(() => {
        const node = new AudioWorkletNode(ctx, 'ppsspp-audio', { numberOfInputs: 0, outputChannelCount: [2] })
        node.connect(ctx.destination)
        return node
      })
      audio = { ctx, ready, ring: 0 }
      window.ppssppAudio = audio
    } catch (e) {
      log('Audio unavailable: ' + e.message)
    }
  }

  async function startAudio(Module) {
    if (!audio) return
    try {
      const node = await audio.ready
      // ~50 ms ahead of the audio thread: low enough for a fighting game, with room for hiccups.
      const targetFrames = Math.round(audio.ctx.sampleRate * 0.05)
      audio.ring = Module._PPSSPPWeb_StartAudio(audio.ctx.sampleRate, targetFrames)
      node.port.postMessage({ buffer: Module.HEAPU8.buffer, ptr: audio.ring })
      if (audio.ctx.state !== 'running') await audio.ctx.resume()
      log(`Audio: ${audio.ctx.sampleRate} Hz AudioWorklet, ${Math.round(targetFrames / audio.ctx.sampleRate * 1000)} ms buffer`)
    } catch (e) {
      log('Audio failed to start: ' + e.message)
    }
  }

  // ---- Stats (F2) and the HUD ----------------------------------------------------------------
  let lastCounts = null

  function readStats(Module) {
    const now = performance.now()
    const counts = { t: now, page: Module._PPSSPPWeb_Stat(0), emu: Module._PPSSPPWeb_Stat(1), drawn: Module._PPSSPPWeb_Stat(2) }
    const s = { inGame: Module._PPSSPPWeb_Perf(4) > 0, vps: Module._PPSSPPWeb_Perf(0), fps: Module._PPSSPPWeb_Perf(1), speed: Module._PPSSPPWeb_Perf(3) }
    if (lastCounts) {
      const dt = (now - lastCounts.t) / 1000
      s.pageHz = (counts.page - lastCounts.page) / dt
      s.emuHz = (counts.emu - lastCounts.emu) / dt
      s.drawnHz = (counts.drawn - lastCounts.drawn) / dt
    }
    lastCounts = counts
    if (audio && audio.ring) {
      const h = new Uint32Array(Module.HEAPU8.buffer, audio.ring, 4)
      s.audioMs = ((h[0] - h[1]) >>> 0) / audio.ctx.sampleRate * 1000
      s.underruns = h[2]
    }
    const pads = Array.from(navigator.getGamepads ? navigator.getGamepads() : []).filter(Boolean)
    s.pad = pads.length ? pads[0].id + (pads[0].mapping === 'standard' ? '' : ' (non-standard mapping)') : 'none'
    s.net = window.Net ? Net.traffic() : null
    return s
  }

  function formatStats(s) {
    const lines = []
    if (s.inGame) lines.push(`Game: ${s.fps.toFixed(0)} fps · speed ${s.speed.toFixed(0)}% (${s.vps.toFixed(1)} vblanks/s)`)
    else lines.push('Game: not running (menu)')
    if (s.emuHz !== undefined) lines.push(`Threads: page ${s.pageHz.toFixed(0)} Hz · emulator ${s.emuHz.toFixed(0)} Hz · drawn ${s.drawnHz.toFixed(0)} Hz`)
    if (s.audioMs !== undefined) lines.push(`Audio: ${s.audioMs.toFixed(0)} ms buffered · ${s.underruns} silent frames`)
    if (s.net && s.net.open) lines.push(`Ad hoc: ${s.net.open} connection${s.net.open === 1 ? '' : 's'} · ${(s.net.bytesIn / 1024).toFixed(0)} KB in · ${(s.net.bytesOut / 1024).toFixed(0)} KB out`)
    lines.push(`Gamepad: ${s.pad}`)
    return lines.join('\n')
  }

  function graphicsReport() {
    const c = $('canvas')
    const lines = [`Canvas: ${c.width}x${c.height} drawn at ${c.clientWidth}x${c.clientHeight} css px, devicePixelRatio ${devicePixelRatio}`]
    const gl = c.getContext('webgl2')
    if (!gl) return lines.concat('WebGL 2: no context on the canvas').join('\n')
    const info = gl.getExtension('WEBGL_debug_renderer_info')
    lines.push(`WebGL 2: ${info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)} · ${gl.isContextLost() ? 'CONTEXT LOST' : 'context ok'}`)
    return lines.join('\n')
  }

  function startStats(Module) {
    const box = $('stats')
    $('canvas').addEventListener('webglcontextlost', () => {
      log('WebGL context lost: the GPU process reset or ran out of memory. Reload the page.')
      box.hidden = false
    })
    // The HUD stays out of the way while a game runs; it shows when the mouse moves, and whenever
    // PPSSPP isn't running the game (its pause menu).
    const stage = $('stage'), chip = $('net-chip')
    let moved = 0
    addEventListener('mousemove', () => { moved = performance.now() })
    const tick = () => {
      const s = readStats(Module)
      box.textContent = formatStats(s)
      if (s.inGame) $('booting').hidden = true
      stage.classList.toggle('chrome', !s.inGame || performance.now() - moved < 2500)
      if (chip) {
        const on = s.net && s.net.open > 0
        chip.hidden = !(window.Net && Net.settings().enabled)
        chip.querySelector('.dot').className = 'dot' + (on ? ' on' : '')
        chip.querySelector('span:last-child').textContent = on ? 'Ad hoc connected' : 'Ad hoc ready'
      }
    }
    tick()
    setInterval(tick, 500)
    addEventListener('keydown', (e) => { if (e.code === 'F2') { box.hidden = !box.hidden; e.preventDefault() } }, true)
    $('copy-stats').addEventListener('click', async () => {
      const recent = ($('log').textContent || '').trim().split('\n').slice(-40).join('\n')
      const report = formatStats(readStats(Module)) + '\n' + graphicsReport() + '\n' + navigator.userAgent + '\n--- last log lines ---\n' + recent
      try { await navigator.clipboard.writeText(report); $('copy-stats').textContent = 'Copied' } catch { log(report); $('copy-stats').textContent = 'Copied to log' }
      setTimeout(() => { $('copy-stats').textContent = 'Copy stats' }, 1500)
    })
  }

  // On-screen touch controls; the menu button opens PPSSPP's pause menu.
  function startTouch(Module) {
    if (!Module._PPSSPPWeb_SetTouchInput) { log('This build has no touch input (rebuild with build.sh).'); return }
    const touch = new TouchControls({
      root: $('touch'),
      onChange: (s) => Module._PPSSPPWeb_SetTouchInput(s.buttons, s.x, s.y, s.stickChanged ? 1 : 0),
      onMenu: () => Module._PPSSPPWeb_PressBack(),
    })
    window.ppssppTouch = touch
    let inGame = null
    setInterval(() => {
      const now = Module._PPSSPPWeb_Perf(4) > 0
      if (now !== inGame && !touch.editing) { inGame = now; touch.setActive(now) }
    }, 250)
    $('touch-edit').addEventListener('click', () => { touch.setActive(true); touch.edit() })
  }

  // ---- Starting a game -----------------------------------------------------------------------
  // game: { path: '/opfs/...' or '' for PPSSPP's own menu, title, cover (image URL or '') }
  async function start(game) {
    if (started || !game) return
    started = true
    createAudio()
    if (TouchControls.isTouchDevice() && $('stage').requestFullscreen) $('stage').requestFullscreen({ navigationUI: 'hide' }).catch(() => {})
    const boot = $('booting')
    boot.textContent = ''
    boot.style.backgroundImage = game.cover ? `url(${game.cover})` : ''
    boot.append(Object.assign(document.createElement('span'), { textContent: game.path ? 'Starting ' + game.title + '…' : 'Opening PPSSPP…' }))
    boot.hidden = false
    boot.classList.remove('done')
    $('launcher').hidden = true
    $('stage').classList.add('on')
    if (window.UI) UI.inGame(true)
    try {
      const args = ['--memstick=/opfs/memstick']
      if (window.Net) {
        try { args.push(await Net.prepare(window.Module = window.Module || {})) } catch (e) { log('Multiplayer settings not written: ' + e.message) }
      }
      const netUrl = window.Module && window.Module.ppssppNetUrl
      log('Loading PPSSPP…')
      const Module = await loadRuntime()
      if (netUrl) Module.ppssppNetUrl = netUrl
      await mountOPFS(Module)
      for (const d of ['/opfs/memstick', '/opfs/memstick/ISO']) { try { Module.FS.mkdir(d) } catch {} }
      $('canvas').focus()
      if (game.path) {
        if (!/^\/opfs\/[\w .()\[\]/-]+$/.test(game.path) || game.path.split('/').includes('..')) throw new Error('Bad game path ' + game.path)
        args.push(game.path)
      }
      log('Starting PPSSPP ' + args.join(' '))
      Module.callMain(args)
      await startAudio(Module)
      startStats(Module)
      startTouch(Module)
      setTimeout(() => { if (Module._PPSSPPWeb_Stat(2) === 0) startFailed(new Error('PPSSPP started but drew nothing for 60 seconds.')) }, 60000)
    } catch (e) {
      startFailed(e)
    }
  }

  // Shown on screen (phones have no console), with Copy diagnostics; the log has the details.
  function startFailed(e) {
    if (failed) return
    failed = true
    log('Failed to start: ' + (e.stack || e.message || e))
    $('launcher').hidden = false
    $('stage').classList.remove('on')
    if (window.UI) UI.inGame(false)
    Diagnostics.showFailure(e.message || String(e), () => location.reload())
  }

  Diagnostics.getLog = () => ($('log') ? $('log').textContent : '')
  Diagnostics.watch((msg) => {
    if (started && !failed && !(window.Module && window.Module._PPSSPPWeb_Stat && window.Module._PPSSPPWeb_Stat(2) > 0)) startFailed(new Error(msg))
  })

  function wire() {
    $('copy-diag')?.addEventListener('click', async () => {
      const text = await Diagnostics.report()
      try { await navigator.clipboard.writeText(text); $('copy-diag').textContent = 'Copied' } catch { log(text); $('copy-diag').textContent = 'Added to the log below' }
    })
    $('fs')?.addEventListener('click', () => { $('stage').requestFullscreen?.().catch(() => {}) })
    $('reload')?.addEventListener('click', () => location.reload())
  }
  wire()

  window.Classic = { start, runChecks, log, get started() { return started } }
})()
