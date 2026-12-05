// "Your games": players choose PSP disc images from their own computer. Each is copied into the
// browser's Origin Private File System under uploads/ (outside memstick/, which the server library
// page keeps in step with the server and prunes), listed with its title and art, and booted directly
// with PPSSPP's libretro core (core/runtime.js). Saves go to memstick/PSP/SAVEDATA, shared with the
// server library page. In game, Esc or a gamepad's Home / PS button opens the menu (overlay.js):
// save states, settings, fullscreen, quit.
'use strict'

const $ = (id) => document.getElementById(id)
const UPLOADS = 'uploads'
const GAME_EXT = /\.(iso|cso|chd)$/i

function log(line) {
  const el = $('log')
  el.textContent += line + '\n'
  el.scrollTop = el.scrollHeight
}

function formatSize(bytes) {
  if (bytes >= 1 << 30) return (bytes / (1 << 30)).toFixed(2) + ' GB'
  if (bytes >= 1 << 20) return (bytes / (1 << 20)).toFixed(1) + ' MB'
  return Math.round(bytes / 1024) + ' KB'
}

function el(tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

async function uploadsDir() {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(UPLOADS, { create: true })
}

// File names go on the core's command line and into a path: keep them simple.
function safeName(name) {
  const base = name.replace(/[^\w .()\[\]-]+/g, '_').replace(/^\.+/, '').slice(0, 120)
  return base || 'game.iso'
}

// ---- Browser checks --------------------------------------------------------------------------

function checkBrowser() {
  const missing = []
  if (!window.crossOriginIsolated) missing.push('cross-origin isolation (the page must be served with COOP/COEP headers)')
  if (typeof SharedArrayBuffer !== 'function') missing.push('SharedArrayBuffer')
  if (!document.createElement('canvas').getContext('webgl2')) missing.push('WebGL 2 (turn on hardware acceleration)')
  if (!(navigator.storage && navigator.storage.getDirectory)) missing.push('private file storage (OPFS)')
  if (missing.length) {
    const box = $('check-box')
    box.innerHTML = '<strong>This browser is missing something PPSSPP needs.</strong> '
    box.append('Missing: ' + missing.join(', ') + '. Use a current Chrome or Edge.')
    box.hidden = false
  }
  return !missing.length
}

// ---- Adding games ----------------------------------------------------------------------------

let copying = false

async function addFile(file) {
  if (copying) return
  if (!GAME_EXT.test(file.name)) {
    $('drop-note').textContent = `${file.name} isn't a disc image. Choose an .iso, .cso or .chd file.`
    return
  }
  copying = true
  $('choose').disabled = true
  const bar = $('copy-bar'), fill = bar.firstElementChild
  bar.hidden = false
  const name = safeName(file.name)
  try {
    if (navigator.storage.persist) await navigator.storage.persist()
    const est = navigator.storage.estimate ? await navigator.storage.estimate() : null
    if (est && est.quota && est.quota - est.usage < file.size) {
      throw new Error(`Not enough browser storage: ${formatSize(file.size)} needed, ${formatSize(est.quota - est.usage)} free.`)
    }
    const dir = await uploadsDir()
    const t0 = performance.now()
    let shown = 0
    const progress = (done) => {
      if (performance.now() - shown < 100 && done < file.size) return
      shown = performance.now()
      fill.style.width = (done / file.size * 100).toFixed(1) + '%'
      $('drop-note').textContent = `Copying ${file.name}: ${formatSize(done)} of ${formatSize(file.size)}`
    }
    let workers
    try {
      workers = await copyParallel(file, name, progress)
    } catch (e) {
      await dir.removeEntry(name).catch(() => {})
      throw e
    }
    const secs = (performance.now() - t0) / 1000
    log(`Copied ${file.name} (${formatSize(file.size)}) in ${secs.toFixed(1)} s with ${workers} worker${workers === 1 ? '' : 's'}`)
    $('drop-note').textContent = `Added ${name} (${formatSize(file.size)}).`
    await showGames()
  } catch (e) {
    $('drop-note').textContent = 'Could not add the game: ' + e.message
    log(e.stack || e.message)
  } finally {
    copying = false
    $('choose').disabled = false
    bar.hidden = true
    fill.style.width = '0'
  }
}

// Copies `file` into OPFS uploads/<name> with several workers (copy-worker.js), each reading its own
// 8 MB pieces of the file and writing them at the same offsets through its own sync access handle.
// Reading the chosen file and writing to storage then overlap across threads instead of running one
// chunk at a time on the page. Needs "readwrite-unsafe" sync handles (Chrome and Edge 121+) for more
// than one writer; otherwise one worker copies everything. Returns the number of workers used.
const COPY_PIECE = 8 << 20

async function copyParallel(file, name, progress) {
  // ?copyworkers=N overrides the count, for measuring (1 = the single-worker fallback).
  const asked = parseInt(new URLSearchParams(location.search).get('copyworkers'), 10)
  const want = Math.max(1, Math.min(asked > 0 ? Math.min(asked, 8) : Math.min(4, navigator.hardwareConcurrency || 4), Math.ceil(file.size / COPY_PIECE)))
  const workers = []
  const call = (w, msg) => new Promise((resolve, reject) => {
    w.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data))
    w.onerror = (e) => reject(new Error(e.message || 'copy worker failed'))
    w.postMessage(msg)
  })
  try {
    // The first worker creates the file at its full size; the others then open it alongside.
    const first = new Worker('copy-worker.js')
    workers.push(first)
    const r = await call(first, { open: { file, name, dir: [UPLOADS], size: file.size, unsafe: want > 1 } })
    if (r.unsafe) {
      for (let i = 1; i < want; i++) {
        const w = new Worker('copy-worker.js')
        try { if ((await call(w, { open: { file, name, dir: [UPLOADS], unsafe: true } })).unsafe) { workers.push(w); continue } } catch {}
        w.terminate()
        break
      }
    }
    let next = 0, done = 0
    const lane = async (w) => {
      while (next < file.size) {
        const start = next
        next = Math.min(file.size, start + COPY_PIECE)
        done += (await call(w, { range: [start, next] })).copied
        progress(done)
      }
    }
    await Promise.all(workers.map(lane))
    progress(file.size)
    $('drop-note').textContent = 'Saving…'
    for (const w of workers) await call(w, { close: true })
    return workers.length
  } finally {
    for (const w of workers) w.terminate()
  }
}

// ---- Listing games ---------------------------------------------------------------------------

async function showGames() {
  const box = $('games')
  box.textContent = ''
  const dir = await uploadsDir()
  const games = []
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === 'file' && GAME_EXT.test(name)) games.push({ name, file: await handle.getFile() })
  }
  games.sort((a, b) => b.file.lastModified - a.file.lastModified)
  $('games-sub').textContent = games.length
    ? `${games.length} game${games.length === 1 ? '' : 's'}, ${formatSize(games.reduce((n, g) => n + g.file.size, 0))} in this browser.`
    : 'Nothing here yet.'
  if (!games.length) {
    box.appendChild(el('div', 'empty', 'Games you add appear here.'))
    return
  }
  for (const g of games) {
    const card = el('div', 'game')
    const art = el('button', 'art')
    art.type = 'button'
    const title = g.name.replace(GAME_EXT, '').replace(/_+/g, ' ')
    art.appendChild(el('span', 'initial', title.charAt(0).toUpperCase()))
    const meta = el('div', 'meta')
    const name = el('b', '', title)
    const sub = el('small', '', g.name.split('.').pop().toUpperCase() + ' · ' + formatSize(g.file.size))
    const actions = el('div', 'actions')
    const play = el('button', 'btn primary small', 'Play')
    const remove = el('button', 'btn small', 'Remove')
    play.type = remove.type = 'button'
    actions.append(play, remove)
    meta.append(el('div'), actions)
    meta.firstChild.append(name, sub)
    card.append(art, meta)
    box.appendChild(card)

    const start = () => startGame({ fileName: g.name, title: name.textContent, discId: g.discId, cover: g.cover })
    art.addEventListener('click', start)
    play.addEventListener('click', start)
    let confirming = false
    remove.addEventListener('click', async () => {
      if (!confirming) { confirming = true; remove.textContent = 'Remove for good?'; setTimeout(() => { confirming = false; remove.textContent = 'Remove' }, 3000); return }
      await (await uploadsDir()).removeEntry(g.name)
      log('Removed ' + g.name)
      showGames()
    })

    // Title, disc ID and art from the disc itself (psp-meta.js).
    gameInfo(g.file, g.name).then(({ sfo = {}, icon, pic }) => {
      if (sfo.TITLE) { name.textContent = sfo.TITLE.trim(); art.setAttribute('aria-label', 'Play ' + name.textContent) }
      if (sfo.DISC_ID) g.discId = sfo.DISC_ID
      if (sfo.DISC_ID) sub.textContent = sfo.DISC_ID.replace(/^([A-Z]{4})(\d+)$/, '$1-$2') + ' · ' + formatSize(g.file.size)
      const hasPic = pic && pic.size > 0
      if (hasPic) { g.cover = URL.createObjectURL(pic); art.style.backgroundImage = `url(${g.cover})` }
      if (icon && icon.size > 0) {
        const i = el('span', 'icon' + (hasPic ? '' : ' alone'))
        i.style.backgroundImage = `url(${URL.createObjectURL(icon)})`
        art.prepend(i)
      }
      if (hasPic || (icon && icon.size > 0)) art.querySelector('.initial')?.remove()
    }).catch((e) => log('Could not read the title of ' + g.name + ': ' + e.message))
  }
}

// ---- Playing ---------------------------------------------------------------------------------

let core = null
let menu = null
let touch = null
let started = false

// The emulator (29 MB: ppsspp-core.wasm and its assets) starts loading as soon as the game list is
// up, so clicking Play only has to boot the game. Native PPSSPP is already running when you pick a
// game; this is the browser equivalent.
let coreReady = null
function preloadCore() {
  if (coreReady) return coreReady
  coreReady = (async () => {
    const t0 = performance.now()
    const c = await PSPCore.create({ canvas: $('canvas'), log })
    await c.mountStorage()
    log(`Emulator loaded in the background in ${Math.round(performance.now() - t0)} ms`)
    return c
  })()
  coreReady.catch((e) => { log('Preloading the emulator failed: ' + e.message); Diagnostics.errors.push('Preload: ' + e.message); coreReady = null })
  return coreReady
}

function toast(text) {
  const t = $('toast')
  t.textContent = text
  t.hidden = false
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => { t.hidden = true }, 2500)
}

async function startGame(game) {
  const { fileName, title } = game
  if (started) return
  started = true
  $('launcher').hidden = true
  $('stage').classList.add('on')
  if (window.UI) UI.inGame(true)
  // The game's cover art stays up until its first real picture, instead of a black screen.
  // On phones and tablets, go fullscreen (this runs inside the Play tap, which browsers require).
  if (TouchControls.isTouchDevice() && $('stage').requestFullscreen) $('stage').requestFullscreen({ navigationUI: 'hide' }).catch(() => {})
  const boot = $('booting')
  boot.hidden = false
  boot.textContent = ''
  boot.style.backgroundImage = game.cover ? `url(${game.cover})` : ''
  boot.append(Object.assign(document.createElement('span'), { textContent: 'Starting ' + title + '…' }))
  // Startup timing, logged and kept in window.ppssppStartup (tools/start-bench.js reads it).
  const t = { click: performance.now() }
  window.ppssppStartup = t
  try {
    log('Loading the core…')
    t.preloaded = !!coreReady
    core = await preloadCore()
    t.core = performance.now()
    window.ppssppCore = core   // for debugging and tools/play-menu.js
    t.storage = performance.now()   // mounted during the preload
    touch = new TouchControls({ root: $('touch'), onChange: (s) => core.setTouch(s), onMenu: () => menu.show(),
      onEditChange: (editing) => { if (editing) core.stop(); else if (!menu.open) core.resume() } })
    window.ppssppTouch = touch   // for tools/touch-test.js
    menu = new GameMenu({ core, game, root: $('menu'), toast, log, onQuit: () => location.reload(),
      extraItems: [{ label: 'Edit touch controls', fn: () => { menu.close(); touch.edit() } }],
      onOpenChange: (open) => touch.setActive(!open) })
    await menu.applySavedSettings()
    core.bindKeyboard()
    core.on('message', toast)
    core.on('menu', () => menu.show())
    core.on('resize', () => $('canvas').style.setProperty('--ar', core.M._host_aspect().toFixed(4)))
    core.on('shutdown', () => { log('The game stopped.'); location.reload() })
    core.on('firstframe', (at) => { t.firstFrame = at })
    core.on('firstpicture', (at) => {
      t.firstPicture = at
      boot.classList.add('done')
      setTimeout(() => { boot.hidden = true }, 250)
      const ms = (a, b) => Math.round(t[b] - t[a])
      log(`Started in ${ms('click', 'firstPicture')} ms: core ${ms('click', 'core')}, storage ${ms('core', 'storage')}, ` +
        `load ${ms('storage', 'loaded')}, first frame ${ms('loaded', 'firstFrame')}, first picture ${ms('firstFrame', 'firstPicture')}`)
    })
    await core.load('/opfs/' + UPLOADS + '/' + fileName)
    t.loaded = performance.now()
    $('canvas').style.setProperty('--ar', core.M._host_aspect().toFixed(4))
    core.start()
    touch.setActive(true)
    $('canvas').focus()
    startHud()
  } catch (e) {
    startFailed(e)
  }
}

// Shown on screen (phones have no console), with Copy diagnostics; the log has the details.
function startFailed(e) {
  if (!started) return
  log('Failed to start: ' + (e.stack || e.message || e))
  $('stage').classList.remove('on')
  if (window.UI) UI.inGame(false)
  $('launcher').hidden = false
  $('diag').open = true
  $('drop-note').textContent = 'Could not start the game: ' + (e.message || e)
  started = false
  Diagnostics.showFailure(e.message || String(e), () => location.reload())
}
Diagnostics.getLog = () => $('log').textContent
// Errors while the emulator loads or boots (before its first frame) end the start, visibly.
Diagnostics.watch((msg) => { if (started && !(core && core.firstFrameAt)) startFailed(new Error(msg)) })
$('copy-diag').addEventListener('click', async () => {
  const text = await Diagnostics.report()
  try { await navigator.clipboard.writeText(text); $('copy-diag').textContent = 'Copied' } catch { log(text); $('copy-diag').textContent = 'Added to the log below' }
})

function startHud() {
  const stage = $('stage'), stats = $('stats')
  let moved = 0, shown = 0
  addEventListener('mousemove', () => { moved = performance.now() })
  setInterval(() => {
    const s = core.stats()
    if (s.fps > 1) shown++
    if (shown > 0 && core.firstPictureAt === 0 && performance.now() - core.startedAt > 15000) $('booting').hidden = true   // never stuck
    stats.textContent = `Game: ${s.fps.toFixed(0)} fps (loop ${s.runs.toFixed(0)} Hz) · ${s.size[0]}x${s.size[1]}` +
      (s.audio ? `\nAudio: ${s.audio.ms.toFixed(0)} ms buffered · ${s.audio.underruns} silent frames` : '')
    stage.classList.toggle('chrome', !core.running || performance.now() - moved < 2500)
  }, 500)
}

// ---- Wiring ----------------------------------------------------------------------------------

$('choose').addEventListener('click', () => $('file').click())
$('file').addEventListener('change', () => { const f = $('file').files[0]; if (f) addFile(f); $('file').value = '' })
const drop = $('drop')
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over') })
drop.addEventListener('dragleave', () => drop.classList.remove('over'))
drop.addEventListener('drop', (e) => {
  e.preventDefault()
  drop.classList.remove('over')
  const f = e.dataTransfer.files[0]
  if (f) addFile(f)
})
$('menu-btn').addEventListener('click', () => menu && menu.show())
$('fs').addEventListener('click', () => { $('stage').requestFullscreen?.().catch(() => {}) })
$('quit').addEventListener('click', () => location.reload())
addEventListener('keydown', (e) => {
  if (!started) return
  if (e.code === 'Escape' && menu && !menu.open && core.running) { menu.show(); e.preventDefault() }
  if (e.code === 'F2') { $('stats').hidden = !$('stats').hidden; e.preventDefault() }
})

if (checkBrowser()) {
  showGames().catch((e) => log('Could not list games: ' + e.message))
    .then(() => { if (document.querySelector('.game')) (window.requestIdleCallback || setTimeout)(() => preloadCore()) })
}
