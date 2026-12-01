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
    const handle = await dir.getFileHandle(name, { create: true })
    const writable = await handle.createWritable()
    const reader = file.stream().getReader()
    let done = 0, last = 0
    try {
      for (;;) {
        const { value, done: end } = await reader.read()
        if (end) break
        await writable.write(value)
        done += value.byteLength
        if (performance.now() - last > 100) {
          last = performance.now()
          fill.style.width = (done / file.size * 100).toFixed(1) + '%'
          $('drop-note').textContent = `Copying ${file.name}: ${formatSize(done)} of ${formatSize(file.size)}`
        }
      }
      fill.style.width = '100%'
      $('drop-note').textContent = 'Saving…'
      await writable.close()
    } catch (e) {
      await writable.abort().catch(() => {})
      await dir.removeEntry(name).catch(() => {})
      throw e
    }
    $('drop-note').textContent = `Added ${name} (${formatSize(file.size)}).`
    log(`Copied ${file.name} into browser storage as ${UPLOADS}/${name}`)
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
    box.style.display = 'block'
    box.appendChild(el('div', 'empty', 'Games you add appear here.'))
    return
  }
  box.style.display = ''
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

    const start = () => startGame({ fileName: g.name, title: name.textContent, discId: g.discId })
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
      if (hasPic) art.style.backgroundImage = `url(${URL.createObjectURL(pic)})`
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
let started = false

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
  $('booting').hidden = false
  $('booting').textContent = 'Starting ' + title + '…'
  try {
    log('Loading the core…')
    core = await PSPCore.create({ canvas: $('canvas'), log })
    window.ppssppCore = core   // for debugging and tools/play-menu.js
    await core.mountStorage()
    menu = new GameMenu({ core, game, root: $('menu'), toast, log, onQuit: () => location.reload() })
    await menu.applySavedSettings()
    core.bindKeyboard()
    core.on('message', toast)
    core.on('menu', () => menu.show())
    core.on('resize', () => $('canvas').style.setProperty('--ar', core.M._host_aspect().toFixed(4)))
    core.on('shutdown', () => { log('The game stopped.'); location.reload() })
    await core.load('/opfs/' + UPLOADS + '/' + fileName)
    $('canvas').style.setProperty('--ar', core.M._host_aspect().toFixed(4))
    core.start()
    $('canvas').focus()
    startHud()
  } catch (e) {
    log('Failed to start: ' + (e.stack || e.message))
    $('stage').classList.remove('on')
    $('launcher').hidden = false
    $('diag').open = true
    $('drop-note').textContent = 'Could not start the game: ' + e.message
    started = false
  }
}

function startHud() {
  const stage = $('stage'), stats = $('stats')
  let moved = 0, shown = 0
  addEventListener('mousemove', () => { moved = performance.now() })
  setInterval(() => {
    const s = core.stats()
    if (s.fps > 1) shown++
    if (shown > 0) $('booting').hidden = true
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

if (checkBrowser()) showGames().catch((e) => log('Could not list games: ' + e.message))
