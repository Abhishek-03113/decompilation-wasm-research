// The console shell shared by every page: top bar (pages, players online, gamepad, clock), ambient
// background, the hint bar, toasts, and moving around with arrow keys or a gamepad's D-pad and stick
// (Cross / A picks, Circle / B goes back, Start plays). Pages mark their body with data-page.
'use strict'
;(function () {
  const PAGES = [
    { id: 'home', href: '/', label: 'Home' },
    { id: 'library', href: '/library/', label: 'Library' },
    { id: 'ppsspp', href: '/ppsspp/', label: 'PPSSPP' },
    { id: 'quick', href: '/play.html', label: 'Quick play' },
  ]
  const icon = {
    mark: '<svg viewBox="0 0 16 16" fill="none"><rect x="1.5" y="4" width="13" height="8" rx="4" stroke="#fff" stroke-width="1.6"/><circle cx="5.2" cy="8" r="1.2" fill="#fff"/><path d="M10 7.2h2.4M11.2 6v2.4" stroke="#fff" stroke-width="1.4" stroke-linecap="round"/></svg>',
    pad: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M7 7h10a5 5 0 0 1 4.6 7l-1 2.4a2.5 2.5 0 0 1-4.2.6L14.6 15H9.4l-1.8 2a2.5 2.5 0 0 1-4.2-.6l-1-2.4A5 5 0 0 1 7 7Z"/><path d="M7.5 10v3M6 11.5h3"/><circle cx="16" cy="10.5" r=".6" fill="currentColor"/><circle cx="17.6" cy="12.4" r=".6" fill="currentColor"/></svg>',
  }

  const pageId = document.body.dataset.page || ''
  let lastInput = 'keys'

  function el(tag, cls, html) {
    const e = document.createElement(tag)
    if (cls) e.className = cls
    if (html !== undefined) e.innerHTML = html
    return e
  }

  // ---- Shell ---------------------------------------------------------------------------------
  function buildShell() {
    document.body.prepend(el('div', 'ambient', '<i></i>'))
    const host = document.getElementById('launcher') || document.body
    const bar = el('header', 'topbar')
    const brand = el('a', 'brand', `<span class="brand-mark">${icon.mark}</span>PPSSPP Web`)
    brand.href = '/'
    const tabs = el('nav', 'tabs')
    tabs.setAttribute('aria-label', 'Pages')
    for (const p of PAGES) {
      const a = el('a', '', p.label)
      a.href = p.href
      if (p.id === pageId) a.setAttribute('aria-current', 'page')
      tabs.appendChild(a)
    }
    const status = el('div', 'status')
    const online = el('a', 'chip', '<span class="dot"></span><span>Online</span>')
    online.id = 'online-chip'
    online.href = '/#online'
    online.title = 'Players online for ad hoc multiplayer'
    const pad = el('span', 'chip pad-chip', icon.pad)
    pad.id = 'pad-chip'
    pad.title = 'No gamepad: press a button on one to connect it'
    const clock = el('span', 'clock')
    status.append(online, pad, clock)
    bar.append(brand, tabs, status)
    host.prepend(bar)

    const hints = el('footer', 'hints')
    hints.innerHTML = '<div class="legend" id="hint-legend"></div><div class="foot">PPSSPP, the PSP emulator, in your browser · GPL-2.0-or-later</div>'
    host.appendChild(hints)
    document.body.appendChild(Object.assign(el('div', 'toast'), { id: 'ui-toast', role: 'status' }))

    const tick = () => { clock.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }
    tick()
    setInterval(tick, 10000)
    renderHints()
  }

  function renderHints() {
    const legend = document.getElementById('hint-legend')
    if (!legend) return
    const pad = lastInput === 'pad'
    const items = pad
      ? [['x', '✕', 'Select'], ['o', '○', 'Back'], ['t', 'START', 'Play']]
      : [['', '←↑→↓', 'Move'], ['', 'Enter', 'Select'], ['', 'Esc', 'Back']]
    legend.innerHTML = items.map(([c, g, t]) => `<span><span class="glyph-btn ${c}">${g}</span>${t}</span>`).join('')
  }

  // ---- Toasts --------------------------------------------------------------------------------
  let toastTimer = 0
  function toast(text, ms = 2600) {
    const t = document.getElementById('ui-toast')
    if (!t) return
    t.textContent = text
    t.classList.add('show')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => t.classList.remove('show'), ms)
  }

  // ---- Moving focus with arrows / D-pad ------------------------------------------------------
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([type=hidden]):not([disabled]), [tabindex="0"], summary'

  function navigating() {
    return !document.body.classList.contains('in-game') && !document.getElementById('diag-failure')?.isConnected
  }

  function candidates() {
    const root = document.getElementById('launcher') || document.body
    return Array.from(root.querySelectorAll(FOCUSABLE)).filter((e) => {
      if (e.closest('[hidden]') || e.closest('.hints')) return false
      const r = e.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })
  }

  // The nearest element in a direction: mostly in line with the current one, then closest.
  function move(dir) {
    const list = candidates()
    if (!list.length) return
    const cur = document.activeElement
    if (!cur || cur === document.body || !list.includes(cur)) { focus(list.find((e) => e.closest('.game, .tile, .hero, .add-tile')) || list[0]); return }
    const a = cur.getBoundingClientRect()
    const ax = a.left + a.width / 2, ay = a.top + a.height / 2
    let best = null, bestScore = Infinity
    for (const e of list) {
      if (e === cur || cur.contains(e) || e.contains(cur)) continue
      const b = e.getBoundingClientRect()
      const bx = b.left + b.width / 2, by = b.top + b.height / 2
      const dx = bx - ax, dy = by - ay
      const along = dir === 'left' ? -dx : dir === 'right' ? dx : dir === 'up' ? -dy : dy
      if (along <= 4) continue
      const across = dir === 'left' || dir === 'right' ? Math.abs(dy) : Math.abs(dx)
      const score = along + across * 2.2
      if (score < bestScore) { bestScore = score; best = e }
    }
    if (best) focus(best)
  }

  function focus(e) {
    e.focus({ preventScroll: true })
    e.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }

  function back() {
    if (pageId !== 'home') location.href = '/'
  }

  addEventListener('keydown', (e) => {
    if (!navigating() || e.altKey || e.ctrlKey || e.metaKey) return
    const t = e.target
    const typing = t && (t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'file')
    const dirs = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }
    if (dirs[e.key] && !(typing && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))) {
      lastInput = 'keys'; renderHints()
      move(dirs[e.key])
      e.preventDefault()
    } else if (e.key === 'Escape' && !typing) {
      back()
    }
  })

  // ---- Gamepads ------------------------------------------------------------------------------
  const held = new Map()   // button index -> time it went down (for repeats)
  let padCount = 0
  function pollPads(now) {
    const pads = navigator.getGamepads ? Array.from(navigator.getGamepads()).filter(Boolean) : []
    if (pads.length !== padCount) {
      padCount = pads.length
      const chip = document.getElementById('pad-chip')
      if (chip) { chip.classList.toggle('on', padCount > 0); chip.title = padCount ? pads[0].id : 'No gamepad: press a button on one to connect it' }
    }
    if (pads.length && navigating()) {
      const p = pads[0]
      const btn = (i) => !!(p.buttons[i] && p.buttons[i].pressed)
      const ax = p.axes[0] || 0, ay = p.axes[1] || 0
      const state = {
        up: btn(12) || ay < -0.55, down: btn(13) || ay > 0.55, left: btn(14) || ax < -0.55, right: btn(15) || ax > 0.55,
        a: btn(0), b: btn(1), start: btn(9),
      }
      for (const [k, on] of Object.entries(state)) {
        const since = held.get(k)
        if (on && since === undefined) {
          held.set(k, now)
          press(k)
        } else if (on && ['up', 'down', 'left', 'right'].includes(k) && now - since > 380) {
          held.set(k, now - 260)   // repeat every ~120 ms while held
          press(k)
        } else if (!on) {
          held.delete(k)
        }
      }
    }
    requestAnimationFrame(pollPads)
  }

  function press(k) {
    if (lastInput !== 'pad') { lastInput = 'pad'; renderHints() }
    if (k === 'a') { const f = document.activeElement; if (f && f !== document.body) f.click(); else move('down') }
    else if (k === 'b') back()
    else if (k === 'start') document.querySelector('[data-start]:not([disabled])')?.click()
    else move(k)
  }
  addEventListener('gamepadconnected', (e) => toast('Gamepad connected: ' + e.gamepad.id.replace(/\s*\(.*$/, '')))

  // ---- Players online chip -------------------------------------------------------------------
  function setOnline(status) {
    const chip = document.getElementById('online-chip')
    if (!chip) return
    const dot = chip.querySelector('.dot'), label = chip.querySelector('span:last-child')
    if (!status) { dot.className = 'dot'; label.textContent = 'Offline'; return }
    if (status.players === null) { dot.className = 'dot on'; label.textContent = 'Online'; return }
    dot.className = 'dot' + (status.players > 0 ? ' on' : '')
    label.textContent = status.players === 1 ? '1 player online' : `${status.players} players online`
  }

  window.UI = { toast, setOnline, el, focus, move, inGame: (on) => document.body.classList.toggle('in-game', !!on) }

  buildShell()
  requestAnimationFrame(pollPads)
})()
