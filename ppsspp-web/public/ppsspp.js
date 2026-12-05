// The PPSSPP page: players add PSP disc images from their own computer and play them with PPSSPP
// (the full emulator, classic.js), multiplayer included.
//
// A chosen file is copied into the browser's private storage (OPFS) under uploads/, which sits
// outside memstick/ (the server Library keeps memstick/ in step with the server and prunes it), and
// is shared with the Quick play page. Nothing is sent to a server. Saves go to memstick/PSP/SAVEDATA,
// shared by all pages.
'use strict'

const $ = (id) => document.getElementById(id)
const log = (line) => Classic.log(line)
const UPLOADS = 'uploads'
const GAME_EXT = /\.(iso|cso|chd|pbp)$/i
const PLAY_SVG = '<svg viewBox="0 0 12 14" aria-hidden="true"><path d="M2 1.5v11l9-5.5z" fill="currentColor"/></svg>'
const PLUS_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>'

function formatSize(bytes) {
  if (bytes >= 1 << 30) return (bytes / (1 << 30)).toFixed(2) + ' GB'
  if (bytes >= 1 << 20) return (bytes / (1 << 20)).toFixed(1) + ' MB'
  return Math.round(bytes / 1024) + ' KB'
}

const el = (tag, cls, text) => { const e = UI.el(tag, cls); if (text !== undefined) e.textContent = text; return e }

async function uploadsDir() {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(UPLOADS, { create: true })
}

// File names go on PPSSPP's command line: keep them simple.
function safeName(name) {
  const base = name.replace(/[^\w .()\[\]-]+/g, '_').replace(/^\.+/, '').slice(0, 120)
  return base || 'game.iso'
}

// ---- Adding games ----------------------------------------------------------------------------

let copying = false
let addTile = null

function addNote(text) {
  if (addTile) addTile.querySelector('small').textContent = text
}

async function addFile(file) {
  if (copying) return
  if (!GAME_EXT.test(file.name)) { UI.toast(`${file.name} isn't a PSP game. Choose an ISO, CSO, CHD or PBP file.`, 4000); return }
  copying = true
  const bar = addTile.querySelector('.track'), fill = bar.firstElementChild
  bar.hidden = false
  addTile.querySelector('b').textContent = 'Adding…'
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
      addNote(`${formatSize(done)} of ${formatSize(file.size)}`)
    }
    let workers
    try {
      workers = await copyParallel(file, name, progress)
    } catch (e) {
      await dir.removeEntry(name).catch(() => {})
      throw e
    }
    log(`Copied ${file.name} (${formatSize(file.size)}) in ${((performance.now() - t0) / 1000).toFixed(1)} s with ${workers} worker${workers === 1 ? '' : 's'}`)
    UI.toast('Added ' + name)
    await showGames()
  } catch (e) {
    UI.toast('Could not add the game: ' + e.message, 5000)
    log(e.stack || e.message)
    await showGames()
  } finally {
    copying = false
  }
}

// Copies `file` into OPFS uploads/<name> with several workers (copy-worker.js), each writing its own
// 8 MB pieces through its own sync access handle ("readwrite-unsafe", Chrome and Edge 121+; otherwise
// one worker copies everything). Returns the number of workers used.
const COPY_PIECE = 8 << 20

async function copyParallel(file, name, progress) {
  const want = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 4, Math.ceil(file.size / COPY_PIECE)))
  const workers = []
  const call = (w, msg) => new Promise((resolve, reject) => {
    w.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data))
    w.onerror = (e) => reject(new Error(e.message || 'copy worker failed'))
    w.postMessage(msg)
  })
  try {
    const first = new Worker('/copy-worker.js')
    workers.push(first)
    const r = await call(first, { open: { file, name, dir: [UPLOADS], size: file.size, unsafe: want > 1 } })
    if (r.unsafe) {
      for (let i = 1; i < want; i++) {
        const w = new Worker('/copy-worker.js')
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
    addNote('Saving…')
    for (const w of workers) await call(w, { close: true })
    return workers.length
  } finally {
    for (const w of workers) w.terminate()
  }
}

// ---- Listing games ---------------------------------------------------------------------------

let games = []

function makeAddTile() {
  const tile = el('button', 'add-tile')
  tile.type = 'button'
  tile.innerHTML = `<span class="plus">${PLUS_SVG}</span><b>Add a game</b><small>Drop an ISO, CSO, CHD or PBP here, or choose one. It stays in this browser.</small><div class="track" hidden><i></i></div>`
  tile.addEventListener('click', () => { if (!copying) $('file').click() })
  tile.addEventListener('dragover', (e) => { e.preventDefault(); tile.classList.add('over') })
  tile.addEventListener('dragleave', () => tile.classList.remove('over'))
  tile.addEventListener('drop', (e) => { e.preventDefault(); tile.classList.remove('over'); const f = e.dataTransfer.files[0]; if (f) addFile(f) })
  return tile
}

async function showGames() {
  const box = $('games')
  box.textContent = ''
  addTile = makeAddTile()
  box.appendChild(addTile)
  const dir = await uploadsDir()
  games = []
  for await (const [name, handle] of dir.entries()) {
    if (handle.kind === 'file' && GAME_EXT.test(name)) games.push({ name, file: await handle.getFile() })
  }
  games.sort((a, b) => b.file.lastModified - a.file.lastModified)
  $('games-sub').textContent = games.length
    ? `${games.length} game${games.length === 1 ? '' : 's'} · ${formatSize(games.reduce((n, g) => n + g.file.size, 0))} in this browser`
    : 'Nothing added yet'
  for (const g of games) {
    g.title = g.name.replace(GAME_EXT, '').replace(/_+/g, ' ')
    const card = el('div', 'game')
    const art = el('button', 'art')
    art.type = 'button'
    art.setAttribute('aria-label', 'Play ' + g.title)
    art.appendChild(el('span', 'initial', g.title.charAt(0).toUpperCase()))
    const play = el('span', 'play')
    play.innerHTML = PLAY_SVG
    g.badge = el('span', 'badge')
    g.badge.hidden = true
    art.append(play, g.badge)
    const meta = el('div', 'game-meta')
    const row = el('div', 'title-row')
    const name = el('b', '', g.title)
    row.append(name, el('span', 'pill ready', g.name.split('.').pop().toUpperCase()))
    const sub = el('small', '', formatSize(g.file.size))
    meta.append(row, sub)
    const actions = el('div', 'game-actions')
    const playBtn = el('button', 'btn primary small', 'Play')
    const remove = el('button', 'btn ghost small danger', 'Remove')
    playBtn.type = remove.type = 'button'
    actions.append(playBtn, remove)
    card.append(art, meta, actions)
    box.appendChild(card)

    const start = () => startGame(g)
    art.addEventListener('click', start)
    playBtn.addEventListener('click', start)
    let confirming = false
    remove.addEventListener('click', async () => {
      if (!confirming) { confirming = true; remove.textContent = 'Remove for good?'; setTimeout(() => { confirming = false; remove.textContent = 'Remove' }, 3000); return }
      await (await uploadsDir()).removeEntry(g.name)
      log('Removed ' + g.name)
      UI.toast('Removed ' + g.title)
      showGames()
    })

    gameInfo(g.file, g.name).then(({ sfo = {}, icon, pic }) => {
      if (sfo.TITLE) { g.title = sfo.TITLE.trim(); name.textContent = g.title; art.setAttribute('aria-label', 'Play ' + g.title) }
      if (sfo.DISC_ID) { g.discId = sfo.DISC_ID; sub.textContent = sfo.DISC_ID.replace(/^([A-Z]{4})(\d+)$/, '$1-$2') + ' · ' + formatSize(g.file.size) }
      const hasPic = pic && pic.size > 0
      if (hasPic) { g.cover = URL.createObjectURL(pic); art.style.backgroundImage = `url(${g.cover})` }
      if (icon && icon.size > 0) {
        g.iconBlob = icon
        const i = el('span', 'icon' + (hasPic ? '' : ' alone'))
        i.style.backgroundImage = `url(${URL.createObjectURL(icon)})`
        art.prepend(i)
      }
      if (hasPic || (icon && icon.size > 0)) art.querySelector('.initial')?.remove()
      showOnline(lastStatus)
    }).catch((e) => log('Could not read the title of ' + g.name + ': ' + e.message))
  }
  const want = new URLSearchParams(location.search).get('boot')
  if (want) { const g = games.find((x) => x.name === want); if (g) $('start').onclick = () => startGame(g) }
}

let lastStatus = null
function showOnline(st) {
  lastStatus = st
  const count = new Map((st && st.games ? st.games : []).map((x) => [x.id, x.players]))
  for (const g of games) {
    if (!g.badge) continue
    const n = g.discId ? count.get(g.discId) || 0 : 0
    g.badge.hidden = !n
    g.badge.innerHTML = `<span class="dot on"></span>${n} online`
  }
}

// ---- Playing ---------------------------------------------------------------------------------

async function startGame(g) {
  if (Classic.started) return
  try {
    let icon = ''
    if (g.iconBlob && g.iconBlob.size < 120000) {
      icon = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.onerror = () => r(''); fr.readAsDataURL(g.iconBlob) })
    }
    localStorage.setItem('ppsspp-continue', JSON.stringify({ title: g.title, discId: g.discId || '', where: '/ppsspp/', boot: g.name, icon, at: Date.now() }))
  } catch {}
  Classic.start({ path: '/opfs/' + UPLOADS + '/' + g.name, title: g.title, cover: g.cover || '' })
}

// ---- Wiring ----------------------------------------------------------------------------------

$('file').addEventListener('change', () => { const f = $('file').files[0]; if (f) addFile(f); $('file').value = '' })
$('menu-open').addEventListener('click', () => Classic.start({ path: '', title: 'PPSSPP' }))
$('start').addEventListener('click', () => { if (!$('start').onclick) { if (games[0]) startGame(games[0]); else $('file').click() } })
// Drop a file anywhere on the page.
addEventListener('dragover', (e) => { if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) e.preventDefault() })
addEventListener('drop', (e) => { if (e.target.closest && e.target.closest('.add-tile')) return; e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) addFile(f) })

const ok = Classic.runChecks()
Net.mountPanel($('mp'), { names: () => Object.fromEntries(games.filter((g) => g.discId).map((g) => [g.discId, g.title])), onStatus: showOnline })
if (navigator.storage && navigator.storage.getDirectory) {
  showGames().then(() => UI.focus(document.querySelector('.game .art') || addTile)).catch((e) => log('Could not list games: ' + e.message))
}
if (!ok) log('This browser is missing features PPSSPP needs.')
