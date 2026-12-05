// Multiplayer (PSP ad hoc) for the PPSSPP pages.
//
// A PSP plays with others nearby over Wi-Fi ad hoc. PPSSPP does the same through a server: a lobby
// that groups players by game, and a relay that passes their packets on (server/adhoc.ts and
// server/postoffice.ts, reached over WebSockets at /adhoc/27312 and /adhoc/27313). Both players
// start the same game and pick its ad hoc / multiplayer mode; the game finds the other player itself.
//
// Settings live in this browser (localStorage). Before PPSSPP starts, they're written to
// /opfs/web-net.ini and passed with --appendconfig, which PPSSPP merges over its own settings,
// even a game's own settings file. config.json can point at another server: {"adhocServer": "wss://..."}.
'use strict'
;(function () {
  const KEY = 'ppsspp-net-v1'
  const INI = 'web-net.ini'
  let server = ''          // '' = this site; else e.g. "wss://play.example.com"
  let configLoaded = null

  function loadConfig() {
    if (configLoaded) return configLoaded
    configLoaded = fetch('/config.json', { cache: 'no-store' }).then((r) => (r.ok ? r.json() : {})).catch(() => ({}))
      .then((cfg) => { if (cfg && cfg.adhocServer) server = String(cfg.adhocServer).replace(/\/+$/, ''); return cfg })
    return configLoaded
  }

  function defaultName() {
    return 'Player' + Math.floor(100 + Math.random() * 900)
  }

  function settings() {
    let s = {}
    try { s = JSON.parse(localStorage.getItem(KEY) || '{}') } catch {}
    if (typeof s.enabled !== 'boolean') s.enabled = true
    if (!s.nickname) { s.nickname = defaultName(); save(s) }
    return s
  }

  function save(s) {
    try { localStorage.setItem(KEY, JSON.stringify({ enabled: !!s.enabled, nickname: s.nickname })) } catch {}
  }

  // PSP nicknames: plain characters, short enough for game menus.
  function cleanName(name) {
    return String(name || '').replace(/[^\p{L}\p{N} ._-]+/gu, '').trim().slice(0, 16)
  }

  function wsUrl(port) {
    if (server) return server.replace(/^http/, 'ws') + '/adhoc/' + port
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/adhoc/' + port
  }

  function statusUrl() {
    return (server ? server.replace(/^ws/, 'http') : '') + '/adhoc/status'
  }

  async function status() {
    await loadConfig()
    try {
      const r = await fetch(statusUrl(), { cache: 'no-store' })
      if (!r.ok) return null
      return await r.json()
    } catch { return null }
  }

  // Writes the settings PPSSPP should use and returns the command-line argument that loads them.
  // The lobby and relay are reached through Module.ppssppNetUrl, so the server address in the file
  // only has to be something PPSSPP accepts (not localhost: that would switch it to local-server mode).
  async function prepare(Module) {
    await loadConfig()
    const s = settings()
    const lines = ['[Network]']
    if (s.enabled) {
      lines.push('EnableWlan = True', 'EnableAdhocServer = False', 'proAdhocServer = 10.0.0.1', 'AdhocServerRelayMode = 1',
        'AdhocUseUdp = False', 'EnableNetworkChat = True', 'EnableUPnP = False')
    } else {
      lines.push('EnableWlan = False')
    }
    lines.push('', '[SystemParam]', 'NickName = ' + (cleanName(s.nickname) || 'PPSSPP'), '')
    const root = await navigator.storage.getDirectory()
    const w = await (await root.getFileHandle(INI, { create: true })).createWritable()
    await w.write(lines.join('\n'))
    await w.close()
    Module.ppssppNetUrl = wsUrl
    return '--appendconfig=/opfs/' + INI
  }

  // Live traffic, read from the WebSocket layer in the emulator (sock_impl_web.c).
  function traffic() {
    const n = globalThis.ppssppNet
    if (!n) return { open: 0, bytesIn: 0, bytesOut: 0 }
    return { open: Object.keys(n.socks).length, bytesIn: n.bytesIn, bytesOut: n.bytesOut }
  }

  // ---- The Multiplayer panel (same on every page that has one) ------------------------------
  const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="8" cy="9" r="3"/><circle cx="16.5" cy="9.5" r="2.5"/><path d="M3 19c.6-3 2.6-5 5-5s4.4 2 5 5M14 14.6c.8-.4 1.6-.6 2.5-.6 2 0 3.7 1.6 4.2 4.5"/></svg>'

  function gameName(id, names) {
    return (names && names[id]) || id.replace(/^([A-Z]{4})(\d+)$/, '$1-$2')
  }

  // `names` maps disc IDs to titles the page knows (from its library), for nicer room names.
  function mountPanel(root, opts = {}) {
    const s = settings()
    root.classList.add('panel', 'mp')
    root.innerHTML = `
      <div class="mp-head">
        <span class="mp-icon">${ICON}</span>
        <div class="mp-text"><b>Multiplayer</b><small class="mp-line">Checking the lobby…</small></div>
      </div>
      <button class="toggle" type="button" role="switch" aria-label="Play online (ad hoc)"></button>
      <div class="mp-body">
        <label>Nickname<input class="field" maxlength="16" autocomplete="nickname" spellcheck="false"></label>
        <div class="rooms" aria-live="polite"></div>
      </div>
      <p class="mp-note" style="grid-column:1/-1">Start the same game as your friends, then choose its ad hoc or multiplayer mode. The game finds the others through this site's lobby. Works for games with PSP ad hoc play.</p>`
    const toggle = root.querySelector('.toggle'), input = root.querySelector('input'), line = root.querySelector('.mp-line'), rooms = root.querySelector('.rooms')
    const paint = () => {
      const cur = settings()
      toggle.setAttribute('aria-checked', String(cur.enabled))
      root.querySelector('.mp-body').style.opacity = cur.enabled ? '' : '.45'
    }
    input.value = s.nickname
    paint()
    toggle.addEventListener('click', () => {
      const cur = settings()
      cur.enabled = !cur.enabled
      save(cur)
      paint()
      if (window.UI) UI.toast(cur.enabled ? 'Ad hoc multiplayer on' : 'Ad hoc multiplayer off')
    })
    input.addEventListener('change', () => {
      const cur = settings()
      const name = cleanName(input.value)
      if (!name) { input.value = cur.nickname; return }
      cur.nickname = input.value = name
      save(cur)
      if (window.UI) UI.toast('Nickname saved: ' + name)
    })
    const refresh = async () => {
      const st = await status()
      if (window.UI) UI.setOnline(st)
      if (opts.onStatus) opts.onStatus(st)
      rooms.textContent = ''
      if (!st) { line.textContent = 'Lobby unreachable: multiplayer needs the Bun server (bun start) or an adhocServer in config.json.'; return }
      if (st.players === null) { line.textContent = 'Connected to ' + st.upstream + '.'; return }
      line.textContent = st.players ? `${st.players} player${st.players === 1 ? '' : 's'} online now.` : 'Lobby online. Nobody else is playing right now.'
      for (const g of st.games) {
        const row = UI.el('div', 'room')
        const left = UI.el('div', '')
        left.append(Object.assign(document.createElement('b'), { textContent: gameName(g.id, opts.names && opts.names()) }))
        left.append(document.createElement('br'), Object.assign(document.createElement('small'), {
          textContent: g.groups.length ? `${g.groups.length} room${g.groups.length === 1 ? '' : 's'} open` : 'In the menus' }))
        const who = UI.el('div', 'who')
        who.textContent = [...g.groups.flatMap((r) => r.players), ...g.lobby].slice(0, 6).join(', ')
        row.append(left, who)
        rooms.appendChild(row)
      }
      if (!st.games.length) rooms.appendChild(Object.assign(UI.el('div', 'room'), { textContent: 'No rooms yet. Start a game and host one.' }))
    }
    refresh()
    setInterval(refresh, 8000)
    return { refresh }
  }

  window.Net = { settings, save, prepare, status, traffic, mountPanel, wsUrl, loadConfig }
})()

// Keep the top bar's "players online" chip current on every page.
;(function () {
  const tick = async () => { if (window.UI && !document.body.classList.contains('in-game')) UI.setOnline(await Net.status()) }
  tick()
  setInterval(tick, 15000)
})()
