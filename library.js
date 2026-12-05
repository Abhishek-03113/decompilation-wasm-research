// The server Library: games on this server, synced into the browser and played with PPSSPP.
//
// Games come from the server's memory stick (ISO/ and PSP/GAME/) and are synced into the browser's
// Origin Private File System (OPFS) under memstick/. The WebAssembly side mounts OPFS at /opfs, so
// PPSSPP's memory stick is /opfs/memstick: the synced games plus this player's own saves and
// settings. Each game shows its title and art read from the disc; picking one boots it directly
// (classic.js), skipping PPSSPP's own menu.
'use strict'

const $ = (id) => document.getElementById(id)
const log = (line) => Classic.log(line)

function formatSize(bytes) {
  if (bytes >= 1 << 30) return (bytes / (1 << 30)).toFixed(2) + ' GB'
  if (bytes >= 1 << 20) return (bytes / (1 << 20)).toFixed(1) + ' MB'
  return Math.round(bytes / 1024) + ' KB'
}

// --- Syncing games from the server ----------------------------------------------------------
// The server lists its memory stick's ISO/ and PSP/GAME/ folders in memstick/manifest.json. Each
// file is copied into OPFS at memstick/<path> once, and again only if the server's copy changes.
// Downloads are written in place by a worker and saved every 64 MB, so a closed tab resumes where
// it stopped. Files removed on the server are removed here. Saves and settings are never touched.

// At the OPFS root, outside the memory stick. v2: files written by the old writable-stream sync
// could be incomplete after an interrupted download, so every browser downloads them once more.
const SYNC_STATE = '.sync-state-v2.json'
const FINGERPRINT = '#manifest'   // key in the sync state: fingerprint of the last fully synced list

async function sha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('')
}

async function readJson(dir, name) {
  try { return JSON.parse(await (await (await dir.getFileHandle(name)).getFile()).text()) } catch { return {} }
}

async function writeJson(dir, name, value) {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable()
  await w.write(JSON.stringify(value))
  await w.close()
}

async function dirFor(root, parts, create) {
  let dir = root
  for (const p of parts) dir = await dir.getDirectoryHandle(p, { create })
  return dir
}

async function localSize(fileHandle) {
  try { return (await fileHandle.getFile()).size } catch { return 0 }
}

// Removes files under `dir` (relative path `prefix`) that aren't in `keep`.
// With a pattern, only files directly in `dir` whose names match are the server's to remove
// (PSP/SYSTEM holds the player's own settings next to the server's per-game ones).
async function prune(dir, prefix, keep, pattern) {
  for await (const [name, handle] of dir.entries()) {
    const rel = prefix + name
    if (handle.kind === 'directory') {
      if (!pattern) await prune(handle, rel + '/', keep)
    } else if (!keep.has(rel) && (!pattern || pattern.test(name))) {
      await dir.removeEntry(name)
      log('Removed ' + rel + ' (no longer on the server)')
    }
  }
}

// Runs the download in sync-worker.js, which writes the file in place (see there for why).
// Downloads run in sync-worker.js, which writes each file in place (see there for why). A small
// pool of workers is reused across files, so a pack of thousands of small files (an HD texture
// pack fetched from GitHub) doesn't pay for a new worker per file and downloads a few at a time.
// `pieces` ([{url, size}]) comes from a manifest whose files are stored as parts or remote links.
class DownloadPool {
  constructor(size) {
    this.idle = []
    this.waiting = []
    for (let i = 0; i < size; i++) this.idle.push(new Worker('/sync-worker.js'))
  }
  async run(job, onBytes, onPiece) {
    const worker = this.idle.pop() || await new Promise((r) => this.waiting.push(r))
    try {
      await new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => {
          if (data.bytes) onBytes(data.bytes)
          else if (data.pieceDone !== undefined) onPiece && onPiece(data.pieceDone)
          else data.done ? resolve() : reject(new Error(data.error))
        }
        worker.onerror = (e) => reject(new Error(e.message || 'sync worker failed'))
        worker.postMessage(job)
      })
    } finally {
      const next = this.waiting.shift()
      if (next) next(worker); else this.idle.push(worker)
    }
  }
  close() { for (const w of this.idle) w.terminate() }
}

// Where the games come from: this site by default, or what config.json names, e.g. when this page
// is hosted on Vercel:
//   {"gamesServer": "https://..."}   another server running server.ts (paths under memstick/)
//   {"manifestUrl": "https://..."}   any endpoint returning the manifest with download links per
//                                     file (supabase/functions/games: a private Storage bucket)
// A games source with a key asks for it once; it's kept in this browser.
const KEY_ITEM = 'ppsspp-games-key'
let gamesBase = '/'   // this site, from any page
let manifestUrl = ''

async function loadConfig() {
  try {
    const res = await fetch('/config.json', { cache: 'no-store' })
    if (!res.ok) return
    const cfg = await res.json()
    if (cfg.gamesServer) gamesBase = String(cfg.gamesServer).replace(/\/*$/, '/')
    if (cfg.manifestUrl) manifestUrl = String(cfg.manifestUrl)
  } catch { /* no config: games come from this site */ }
}

function gamesKey() {
  try { return localStorage.getItem(KEY_ITEM) || '' } catch { return '' }
}

function authHeaders() {
  const key = gamesKey()
  return key ? { Authorization: 'Bearer ' + key } : {}
}

class NeedsKey extends Error {}

async function syncGames() {
  const label = $('sync-label')
  const bar = $('sync-bar')
  const res = await fetch(manifestUrl || gamesBase + 'memstick/manifest.json', { cache: 'no-store', headers: authHeaders() })
  if (res.status === 401) throw new NeedsKey(gamesKey() ? 'That key was not accepted.' : '')
  if (!res.ok) throw new Error('memstick/manifest.json: HTTP ' + res.status)
  const manifest = await res.json()
  showLibrary(manifest)
  const root = await navigator.storage.getDirectory()
  const memstick = await root.getDirectoryHandle('memstick', { create: true })
  const state = await readJson(root, SYNC_STATE)
  root.removeEntry('.sync-state.json').catch(() => {})   // v1 state, no longer used

  // Everything downloaded stays in this browser's storage. A file is fetched again only when the
  // server's copy changes (size or modification time). Files that finished downloading are marked
  // `done`, and a fingerprint of the whole list is kept, so a return visit to an unchanged server
  // skips looking at every file (a texture pack has thousands).
  const fingerprint = await sha256Hex(JSON.stringify([manifest.dirs, manifest.files.map((f) => [f.path, f.size, f.mtime])]))
  const allDone = () => manifest.files.every((f) => {
    const k = state[f.path]
    return k && k.done && k.size === f.size && k.mtime === f.mtime
  })
  const todo = []
  if (state[FINGERPRINT] !== fingerprint || !allDone()) {
    for (const f of manifest.files) {
      const known = state[f.path]
      const sameVersion = known && known.size === f.size && known.mtime === f.mtime
      if (sameVersion && known.done) continue
      const parts = f.path.split('/')
      const dir = await dirFor(memstick, parts.slice(0, -1), true)
      const handle = await dir.getFileHandle(parts[parts.length - 1], { create: true })
      const have = await localSize(handle)
      // A file in several pieces is given its full size before the pieces arrive (in parallel, in
      // any order), so its size says nothing; its finished pieces are listed in `known.pieces`.
      const multi = f.parts && f.parts.length > 1
      if (sameVersion && have === f.size && !known.pieces) { known.done = true; continue }
      todo.push({ f, handle,
        offset: !multi && sameVersion && have < f.size ? have : 0,
        donePieces: multi && sameVersion && known.pieces ? known.pieces.slice() : [] })
    }

    const keep = new Set(manifest.files.map((f) => f.path))
    for (const { dir, pattern } of manifest.dirs) {
      const re = pattern ? new RegExp(pattern) : null
      try { await prune(await dirFor(memstick, dir.split('/'), false), dir + '/', keep, re) } catch { /* folder absent */ }
    }
    for (const k of Object.keys(state)) if (k !== FINGERPRINT && !keep.has(k)) delete state[k]
  }

  const games = library.length
  const totalSize = manifest.files.reduce((n, f) => n + f.size, 0)
  if (todo.length) {
    for (const t of todo) {
      const g = byPath.get(t.f.path)
      if (g) {
        g.pending = true
        g.got = t.donePieces.length ? t.donePieces.reduce((n, i) => n + t.f.parts[i].size, 0) : t.offset
      }
    }
    if (navigator.storage.persist) {
      const persisted = await navigator.storage.persist()
      if (!persisted) log('Browser storage is best-effort here; the browser may clear it when space runs low.')
    }
    const remaining = (t) => t.donePieces.length
      ? t.f.size - t.donePieces.reduce((n, i) => n + t.f.parts[i].size, 0)
      : t.f.size - t.offset
    const total = todo.reduce((n, t) => n + remaining(t), 0)
    let done = 0, files = 0, failed = null
    bar.hidden = false
    // Save progress every few seconds rather than after every file: with thousands of files,
    // rewriting the state each time would cost more than the downloads.
    let lastSave = 0
    const saveState = async (force) => {
      if (!force && performance.now() - lastSave < 3000) return
      lastSave = performance.now()
      await writeJson(root, SYNC_STATE, state)
    }
    let lastLabel = 0
    const showProgress = () => {
      if (performance.now() - lastLabel < 200) return
      lastLabel = performance.now()
      bar.firstElementChild.style.width = (total ? done / total * 100 : 100).toFixed(1) + '%'
      for (const g of library) if (g.pending) setPill(g, 'Downloading ' + Math.floor((g.got || 0) / g.file.size * 100) + '%', 'busy')
      label.textContent = `Downloading: ${formatSize(done)} of ${formatSize(total)} (${files} of ${todo.length} files)`
    }
    // Parallel lanes, each a worker thread with its own file. Many small files (a texture pack)
    // are latency-bound, and HTTP/2 carries many requests at once, so they get more lanes; a few
    // big files are bandwidth-bound and need fewer. ?lanes=N overrides this for measuring.
    const avg = total / todo.length
    const asked = parseInt(new URLSearchParams(location.search).get('lanes'), 10)
    const lanes = Math.max(1, Math.min(todo.length, asked > 0 ? Math.min(asked, 64) : avg < 4 * 1024 * 1024 ? 24 : 4))
    const pool = new DownloadPool(lanes)
    const queue = todo.slice()
    const lane = async () => {
      while (queue.length && !failed) {
        const t = queue.shift()
        // `done` is added once it's complete; a file in pieces also lists its finished pieces.
        const entry = state[t.f.path] = { size: t.f.size, mtime: t.f.mtime }
        if (t.f.parts && t.f.parts.length > 1) entry.pieces = t.donePieces.slice()
        const url = gamesBase + 'memstick/' + t.f.path.split('/').map(encodeURIComponent).join('/')
        try {
          await pool.run({ parts: ['memstick', ...t.f.path.split('/')], url, size: t.f.size, offset: t.offset,
            headers: authHeaders(), pieces: t.f.parts, donePieces: t.donePieces },
            (n) => { done += n; const g = byPath.get(t.f.path); if (g) g.got += n; showProgress() },
            (i) => { entry.pieces.push(i); saveState(false) })
        } catch (e) {
          failed = e
          break
        }
        entry.done = true
        delete entry.pieces
        const g = byPath.get(t.f.path)
        if (g) { g.pending = false; setPill(g, 'Downloaded') }
        files++
        showProgress()
        if (t.f.size >= 8 * 1024 * 1024) log('Downloaded ' + t.f.path + ' (' + formatSize(t.f.size) + ')')
        await saveState(false)
      }
    }
    await Promise.all(Array.from({ length: lanes }, lane))
    pool.close()
    await saveState(true)
    if (failed) throw failed
    if (todo.length > 1) log(`Downloaded ${todo.length} files (${formatSize(total)}) with ${lanes} parallel downloads`)
    bar.hidden = true
  }
  if (allDone()) state[FINGERPRINT] = fingerprint
  await writeJson(root, SYNC_STATE, state)
  label.textContent = games
    ? `${games} game${games === 1 ? '' : 's'} ready, ${formatSize(totalSize)} in this browser.`
    : 'No games on this server yet.'
  await readLibrary(memstick)
}
// --- Library --------------------------------------------------------------------------------
// One card per game: disc images in ISO/ and homebrew in PSP/GAME/<name>/EBOOT.PBP. Until the
// files are in browser storage a card shows the file name; then its title, game ID and art are
// read from the disc (ISO 9660, or CSO with each block inflated) or from the PBP's header.

const LAST_ITEM = 'ppsspp-last-game'
let library = []
const byPath = new Map()

function gameFiles(manifest) {
  return manifest.files.filter((f) => /^ISO\/[^/]+\.(iso|cso|chd)$/i.test(f.path) || /^PSP\/GAME\/[^/]+\/EBOOT\.PBP$/i.test(f.path))
}

function titleFromPath(path) {
  const parts = path.split('/')
  const name = /EBOOT\.PBP$/i.test(path) ? parts[parts.length - 2] : parts[parts.length - 1].replace(/\.[^.]+$/, '')
  return name.replace(/_+/g, ' ')
}

const el = (tag, cls, text) => { const e = UI.el(tag, cls); if (text !== undefined) e.textContent = text; return e }
const PLAY_SVG = '<svg viewBox="0 0 12 14" aria-hidden="true"><path d="M2 1.5v11l9-5.5z" fill="currentColor"/></svg>'

function setPill(g, text, state) {
  g.pill.textContent = text
  g.pill.className = 'pill' + (state ? ' ' + state : '')
}

function showLibrary(manifest) {
  const box = $('games')
  box.textContent = ''
  library = []
  byPath.clear()
  for (const file of gameFiles(manifest)) {
    const g = { file, path: file.path, title: titleFromPath(file.path), ready: false, got: 0, discId: '' }
    const card = g.card = el('button', 'game')
    card.type = 'button'
    card.setAttribute('aria-disabled', 'true')
    const art = g.art = el('div', 'art')
    art.appendChild(el('span', 'initial', g.title.charAt(0).toUpperCase()))
    const play = el('span', 'play')
    play.innerHTML = PLAY_SVG
    g.badge = el('span', 'badge')
    g.badge.hidden = true
    art.append(play, g.badge)
    const meta = el('div', 'game-meta')
    const row = el('div', 'title-row')
    g.name = el('b', '', g.title)
    g.pill = el('span', 'pill', 'Checking')
    row.append(g.name, g.pill)
    g.kind = /EBOOT/i.test(file.path) ? 'Homebrew' : file.path.split('.').pop().toUpperCase()
    g.sub = el('small', '', g.kind + ' · ' + formatSize(file.size))
    meta.append(row, g.sub)
    card.append(art, meta)
    card.addEventListener('click', () => { if (g.ready) start(g); else UI.toast(g.title + ' is still downloading') })
    box.appendChild(card)
    library.push(g)
    byPath.set(file.path, g)
  }
  $('library-sub').textContent = library.length
    ? `${library.length} game${library.length === 1 ? '' : 's'} · ${formatSize(library.reduce((n, g) => n + g.file.size, 0))}`
    : ''
  if (!library.length) {
    const empty = el('div', 'empty')
    empty.append(el('b', '', 'No games on this server yet'), el('span', '', 'Put ISO, CSO or CHD files in the server\'s memstick/ISO folder, or add your own on the PPSSPP page.'))
    box.appendChild(empty)
  }
}

async function readLibrary(memstick) {
  for (const g of library) {
    try {
      const parts = g.path.split('/')
      const dir = await dirFor(memstick, parts.slice(0, -1), false)
      const file = await (await dir.getFileHandle(parts[parts.length - 1])).getFile()
      const { sfo = {}, icon, pic } = await gameInfo(file, g.path)
      if (sfo.TITLE) { g.title = sfo.TITLE.trim(); g.name.textContent = g.title }
      if (sfo.DISC_ID) { g.discId = sfo.DISC_ID; g.sub.textContent = sfo.DISC_ID.replace(/^([A-Z]{4})(\d+)$/, '$1-$2') + ' · ' + formatSize(g.file.size) }
      const hasPic = pic && pic.size > 0
      if (hasPic) { g.cover = URL.createObjectURL(pic); g.art.style.backgroundImage = `url(${g.cover})` }
      if (icon && icon.size > 0) {
        g.iconBlob = icon
        const i = el('span', 'icon' + (hasPic ? '' : ' alone'))
        i.style.backgroundImage = `url(${URL.createObjectURL(icon)})`
        g.art.prepend(i)
      }
      if (hasPic || (icon && icon.size > 0)) g.art.querySelector('.initial')?.remove()
    } catch (e) {
      log('Could not read the title of ' + g.path + ': ' + e.message)
    }
    g.ready = true
    g.card.setAttribute('aria-disabled', 'false')
    g.card.setAttribute('aria-label', 'Play ' + g.title)
    setPill(g, 'Ready', 'ready')
  }
  pickFeatured()
  showOnline(lastStatus)
}

// "N online" on the cards of games people are playing right now.
let lastStatus = null
function showOnline(st) {
  lastStatus = st
  const count = new Map((st && st.games ? st.games : []).map((x) => [x.id, x.players]))
  for (const g of library) {
    const n = g.discId ? count.get(g.discId) || 0 : 0
    g.badge.hidden = !n
    g.badge.innerHTML = `<span class="dot on"></span>${n} online`
  }
}

// The top Play button starts ?boot=<path> when given (tools/boot-game.js), else the last game played.
// ?menu opens PPSSPP's own menu with no game, for the tools that test the menu.
let featured = null
function pickFeatured() {
  const q = new URLSearchParams(location.search)
  if (q.has('menu')) {
    featured = { path: '', title: 'PPSSPP menu' }
    $('start').textContent = 'Open PPSSPP menu'
    $('start').disabled = false
    return
  }
  const boot = q.get('boot')
  let last = ''
  try { last = localStorage.getItem(LAST_ITEM) || '' } catch {}
  featured = (boot && (byPath.get(boot) || { path: boot, title: boot, ready: true })) || byPath.get(last) || library.find((g) => g.ready) || null
  $('start').lastChild.textContent = featured ? ' Play ' + featured.title : ' Play'
  $('start').disabled = !featured
}

// Remembered for the Home page's "Continue" card: title, where, and a small icon.
async function rememberPlayed(g, where, extra) {
  try {
    localStorage.setItem(LAST_ITEM, g.path)
    let icon = ''
    if (g.iconBlob && g.iconBlob.size < 120000) {
      icon = await new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.onerror = () => r(''); fr.readAsDataURL(g.iconBlob) })
    }
    localStorage.setItem('ppsspp-continue', JSON.stringify({ title: g.title, discId: g.discId || '', where, icon, at: Date.now(), ...extra }))
  } catch {}
}

async function start(g) {
  if (!g || Classic.started) return
  if (g.path) await rememberPlayed(g, '/library/', { boot: g.path })
  Classic.start({ path: g.path ? '/opfs/memstick/' + g.path : '', title: g.title, cover: g.cover || '' })
}

// --- Wiring ---------------------------------------------------------------------------------

$('start').addEventListener('click', () => start(featured))
Classic.runChecks()
Net.mountPanel($('mp'), { names: () => Object.fromEntries(library.filter((g) => g.discId).map((g) => [g.discId, g.title])), onStatus: showOnline })

function sync() {
  $('key-box').hidden = true
  syncGames()
    .then(() => { if (!$('start').disabled) UI.focus(document.querySelector('.game[aria-disabled="false"]') || $('start')) })
    .catch((e) => {
      if (e instanceof NeedsKey) {
        $('sync-label').textContent = 'Locked.'
        $('key-label').innerHTML = '<strong>This library is private.</strong> '
        $('key-label').append((e.message ? e.message + ' ' : '') + 'Enter the key from its owner.')
        $('key-box').hidden = false
        $('key').focus()
        return
      }
      $('sync-label').textContent = 'Could not get the games: ' + e.message
      log(e.stack || e.message)
    })
}

$('key-form').addEventListener('submit', (e) => {
  e.preventDefault()
  try { localStorage.setItem(KEY_ITEM, $('key').value.trim()) } catch { log('This browser blocks local storage; the key can\'t be kept.') }
  $('key').value = ''
  sync()
})

if (navigator.storage && navigator.storage.getDirectory) loadConfig().then(sync)
