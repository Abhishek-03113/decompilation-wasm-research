// The in-game menu of "Your games" (play.html): opened with Esc or a gamepad's Home / PS button,
// it pauses the game and offers Resume, save states, settings, fullscreen and quitting. Everything
// PPSSPP's own pause menu did for a player, without PPSSPP's UI.
//
// Storage, all in the browser's private storage (OPFS):
//   states/<game>/<slot>.state.gz   the core's save state, gzip-compressed
//   states/<game>/<slot>.webp       the frame shown when it was saved
//   states/<game>/<slot>.json       {at, size, title}
//   options/global.json             the player's settings: {key: value}, only those changed from the default
'use strict'

const SLOTS = 4
// Where this page's defaults differ from the core's: 2x rendering looks much better and is cheap
// with WebGL. "Reset all to defaults" returns to these.
const PAGE_DEFAULTS = { ppsspp_internal_resolution: '960x544' }
const CATEGORIES = [
  ['video', 'Video'], ['system', 'System'], ['input', 'Input'], ['hacks', 'Speed hacks'],
]
// Not useful in a browser tab (no ad hoc networking, no VR here).
const HIDDEN_OPTION = /^ppsspp_(vr_|enable_wlan|wlan_channel|enable_builtin_pro_ad_hoc|change_pro_ad_hoc|pro_ad_hoc|enable_upnp|upnp_|port_offset|minimum_timeout|forced_first_connect|change_mac_address)/

// ---- Storage -----------------------------------------------------------------------------------

async function opfsDir(path) {
  let dir = await navigator.storage.getDirectory()
  for (const part of path) dir = await dir.getDirectoryHandle(part, { create: true })
  return dir
}

async function readFile(dir, name) {
  try { return await (await dir.getFileHandle(name)).getFile() } catch { return null }
}

async function writeFile(dir, name, data) {
  const w = await (await dir.getFileHandle(name, { create: true })).createWritable()
  try { await w.write(data); await w.close() } catch (e) { await w.abort().catch(() => {}); throw e }
}

async function gzip(bytes) {
  return new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).blob()
}

async function gunzip(blob) {
  return new Uint8Array(await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer())
}

const Settings = {
  async load() {
    const f = await readFile(await opfsDir(['options']), 'global.json')
    try { return f ? JSON.parse(await f.text()) : {} } catch { return {} }
  },
  async save(values) {
    await writeFile(await opfsDir(['options']), 'global.json', JSON.stringify(values, null, 1))
  },
}

// Game folder names for save states: the disc ID when known (ULUS10466), else the file name.
function stateKey(game) {
  return (game.discId || game.fileName).replace(/[^\w.-]+/g, '_').slice(0, 80)
}

const States = {
  async list(game) {
    const dir = await opfsDir(['states', stateKey(game)])
    const slots = []
    for (let n = 1; n <= SLOTS; n++) {
      const meta = await readFile(dir, n + '.json')
      if (!meta) { slots.push({ n, empty: true }); continue }
      const info = JSON.parse(await meta.text())
      const shot = await readFile(dir, n + '.webp')
      slots.push({ n, ...info, shot })
    }
    return slots
  },
  async save(game, n, bytes, shot) {
    const dir = await opfsDir(['states', stateKey(game)])
    await writeFile(dir, n + '.state.gz', await gzip(bytes))
    if (shot) await writeFile(dir, n + '.webp', shot)
    else await dir.removeEntry(n + '.webp').catch(() => {})
    await writeFile(dir, n + '.json', JSON.stringify({ at: new Date().toISOString(), size: bytes.byteLength, title: game.title }))
  },
  async read(game, n) {
    const f = await readFile(await opfsDir(['states', stateKey(game)]), n + '.state.gz')
    if (!f) throw new Error('Slot ' + n + ' is empty')
    return gunzip(f)
  },
}

// ---- The menu ----------------------------------------------------------------------------------

class GameMenu {
  // extraItems: [{label, fn}] added to the main screen before Quit; onOpenChange(open) on open/close.
  constructor({ core, game, root, toast, onQuit, log, extraItems = [], onOpenChange = () => {} }) {
    Object.assign(this, { core, game, root, toast, onQuit, log, extraItems, onOpenChange })
    this.open = false
    this.screen = 'main'
    this.shot = null
    this.busy = false
    this.settings = {}
    this.category = 'video'
    this.padPrev = {}
    this.padRepeat = 0
    this.raf = 0
    root.addEventListener('keydown', (e) => this.onKey(e))
  }

  // Applies the player's saved settings; call before the game loads.
  async applySavedSettings() {
    this.settings = await Settings.load()
    for (const [k, v] of Object.entries({ ...PAGE_DEFAULTS, ...this.settings })) this.core.setOption(k, v)
    if (Object.keys(this.settings).length) this.log('Settings: ' + Object.entries(this.settings).map(([k, v]) => k.replace('ppsspp_', '') + '=' + v).join(', '))
  }

  async show(screen = 'main') {
    if (!this.open) {
      this.open = true
      this.shot = await this.core.snapshot()   // before pausing: the frame to save with a state
      this.core.stop()
      this.root.hidden = false
      this.onOpenChange(true)
      this.pollPad()
    }
    this.render(screen)
  }

  close() {
    if (!this.open || this.busy) return
    this.open = false
    this.root.hidden = true
    cancelAnimationFrame(this.raf)
    this.onOpenChange(false)
    this.core.resume()
    document.getElementById('canvas').focus()
  }

  back() {
    if (this.busy) return
    if (this.screen === 'main') this.close()
    else this.render('main')
  }

  // ---- Screens ----
  render(screen) {
    this.screen = screen
    const panel = el('div', 'menu-panel')
    panel.setAttribute('role', 'dialog')
    panel.setAttribute('aria-label', 'Game menu')
    const head = el('div', 'menu-head')
    head.append(el('p', 'menu-eyebrow', this.game.title), el('h2', '', { main: 'Paused.', save: 'Save state.', load: 'Load state.', settings: 'Settings.' }[screen]))
    panel.append(head)
    if (screen === 'main') this.renderMain(panel)
    else if (screen === 'save' || screen === 'load') this.renderSlots(panel, screen)
    else if (screen === 'settings') this.renderSettings(panel)
    const foot = el('p', 'menu-foot', screen === 'main' ? 'Esc or Circle closes the menu' : 'Esc or Circle goes back')
    panel.append(foot)
    this.root.replaceChildren(panel)
    const first = panel.querySelector('[data-nav]:not([disabled])')
    if (first) first.focus()
  }

  renderMain(panel) {
    const list = el('div', 'menu-list')
    const item = (label, fn, hint) => {
      const b = navButton('menu-item', label, fn)
      if (hint) b.append(el('span', 'menu-hint', hint))
      list.append(b)
    }
    item('Resume', () => this.close(), 'Esc')
    item('Save state', () => this.render('save'))
    item('Load state', () => this.render('load'))
    item('Settings', () => this.render('settings'))
    item(document.fullscreenElement ? 'Exit fullscreen' : 'Fullscreen', () => this.toggleFullscreen())
    for (const x of this.extraItems) item(x.label, () => x.fn())
    item('Quit to your games', () => this.onQuit())
    panel.append(list)
  }

  async renderSlots(panel, mode) {
    const grid = el('div', 'slot-grid')
    panel.append(grid)
    let slots
    try { slots = await States.list(this.game) } catch (e) { grid.append(el('p', 'menu-error', 'Could not read save states: ' + e.message)); return }
    for (const s of slots) {
      const b = navButton('slot', '', () => (mode === 'save' ? this.saveSlot(s.n) : this.loadSlot(s.n)))
      const pic = el('span', 'slot-pic')
      if (s.shot) pic.style.backgroundImage = `url(${URL.createObjectURL(s.shot)})`
      else pic.append(el('span', 'slot-empty', s.empty ? 'Empty' : 'No picture'))
      const label = el('span', 'slot-label')
      label.append(el('b', '', 'Slot ' + s.n), el('small', '', s.empty ? (mode === 'save' ? 'Save here' : 'Nothing saved') : when(s.at)))
      b.append(pic, label)
      if (mode === 'load' && s.empty) b.disabled = true
      grid.append(b)
    }
    if (this.screen === mode) grid.querySelector('[data-nav]:not([disabled])')?.focus()
  }

  async saveSlot(n) {
    if (this.busy) return
    this.busy = true
    try {
      const t0 = performance.now()
      const bytes = this.core.saveState()
      await States.save(this.game, n, bytes, this.shot)
      this.log(`Saved slot ${n}: ${(bytes.byteLength / 1048576).toFixed(1)} MB in ${Math.round(performance.now() - t0)} ms`)
      this.toast('Saved to slot ' + n)
    } catch (e) {
      this.toast('Could not save: ' + e.message)
      this.log(e.stack || e.message)
    } finally {
      this.busy = false
    }
    this.render('save')
  }

  async loadSlot(n) {
    if (this.busy) return
    this.busy = true
    try {
      const t0 = performance.now()
      this.core.loadState(await States.read(this.game, n))
      this.log(`Loaded slot ${n} in ${Math.round(performance.now() - t0)} ms`)
      this.busy = false
      this.close()
      this.toast('Loaded slot ' + n)
    } catch (e) {
      this.busy = false
      this.toast('Could not load: ' + e.message)
      this.log(e.stack || e.message)
    }
  }

  renderSettings(panel) {
    let options
    try { options = this.options().filter((o) => !o.hidden && !HIDDEN_OPTION.test(o.key)) } catch (e) { options = [] }
    const tabs = el('div', 'menu-tabs')
    tabs.setAttribute('role', 'tablist')
    for (const [id, label] of CATEGORIES) {
      if (!options.some((o) => o.category === id)) continue
      const t = navButton('menu-tab', label, () => { this.category = id; this.render('settings') })
      t.setAttribute('role', 'tab')
      t.setAttribute('aria-selected', String(id === this.category))
      tabs.append(t)
    }
    panel.append(tabs)
    const list = el('div', 'opt-list')
    for (const o of options.filter((o) => o.category === this.category)) list.append(this.optionRow(o))
    panel.append(list)
    const actions = el('div', 'menu-actions')
    actions.append(navButton('btn small', 'Reset all to defaults', () => this.resetSettings()))
    panel.append(actions)
  }

  optionRow(o) {
    const row = el('div', 'opt')
    const text = el('div', 'opt-text')
    text.append(el('b', '', o.label))
    if (o.info) text.append(el('small', '', o.info))
    const idx = () => Math.max(0, o.values.findIndex(([v]) => v === o.value))
    const value = navButton('opt-value', '', () => step(1))
    value.dataset.option = o.key
    const show = () => {
      const [, label] = o.values[idx()] || ['', o.value]
      value.textContent = ''
      value.append(el('span', 'opt-arrow', '‹'), el('span', 'opt-current', label), el('span', 'opt-arrow', '›'))
      value.classList.toggle('changed', o.value !== o.default)
      value.setAttribute('aria-label', `${o.label}: ${label}`)
    }
    const step = (d) => {
      const i = (idx() + d + o.values.length) % o.values.length
      o.value = o.values[i][0]
      this.setOption(o.key, o.value, o.default)
      show()
    }
    value.step = step
    show()
    row.append(text, value)
    return row
  }

  // The core's options, with this page's defaults in place of the core's.
  options() {
    return this.core.options().map((o) => (PAGE_DEFAULTS[o.key] ? { ...o, default: PAGE_DEFAULTS[o.key] } : o))
  }

  setOption(key, value, def) {
    this.core.setOption(key, value)
    if (value === def) delete this.settings[key]
    else this.settings[key] = value
    Settings.save(this.settings).catch((e) => this.log('Could not save settings: ' + e.message))
  }

  resetSettings() {
    for (const o of this.options()) this.core.setOption(o.key, o.default)
    this.settings = {}
    Settings.save(this.settings).catch(() => {})
    this.toast('Settings reset to defaults')
    this.render('settings')
  }

  toggleFullscreen() {
    const p = document.fullscreenElement ? document.exitFullscreen() : document.getElementById('stage').requestFullscreen?.()
    Promise.resolve(p).catch(() => {}).finally(() => setTimeout(() => this.open && this.screen === 'main' && this.render('main'), 100))
  }

  // ---- Navigation: keyboard and gamepad ----
  move(dir) {
    const items = [...this.root.querySelectorAll('[data-nav]:not([disabled])')]
    if (!items.length) return
    const i = items.indexOf(document.activeElement)
    if (dir === 'left' || dir === 'right') {
      const a = document.activeElement
      if (a && a.step) { a.step(dir === 'right' ? 1 : -1); return }
      if (a && a.classList.contains('menu-tab')) { /* tabs: left/right move between them */ }
      else if (!a || !a.closest('.slot-grid')) return
    }
    const next = dir === 'up' || dir === 'left' ? (i <= 0 ? items.length - 1 : i - 1) : (i + 1) % items.length
    items[next].focus()
    items[next].scrollIntoView({ block: 'nearest' })
  }

  onKey(e) {
    if (!this.open) return
    const map = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' }
    if (map[e.code]) { this.move(map[e.code]); e.preventDefault() }
    else if (e.code === 'Escape' || e.code === 'Backspace') { this.back(); e.preventDefault() }
    e.stopPropagation()
  }

  pollPad() {
    const tick = () => {
      if (!this.open) return
      this.raf = requestAnimationFrame(tick)
      const pad = [...(navigator.getGamepads ? navigator.getGamepads() : [])].find((p) => p && p.mapping === 'standard')
      if (!pad) return
      const pressed = (i) => !!(pad.buttons[i] && pad.buttons[i].pressed)
      const now = { up: pressed(12) || pad.axes[1] < -0.6, down: pressed(13) || pad.axes[1] > 0.6,
        left: pressed(14) || pad.axes[0] < -0.6, right: pressed(15) || pad.axes[0] > 0.6,
        ok: pressed(0), back: pressed(1), home: pressed(16) }
      const t = performance.now()
      for (const dir of ['up', 'down', 'left', 'right']) {
        if (now[dir] && (!this.padPrev[dir] || t > this.padRepeat)) {
          this.move(dir)
          this.padRepeat = t + (this.padPrev[dir] ? 90 : 350)
        }
      }
      if (now.ok && !this.padPrev.ok) document.activeElement?.click()
      if (now.back && !this.padPrev.back) this.back()
      if (now.home && !this.padPrev.home) this.close()
      this.padPrev = now
    }
    // Buttons already down when the menu opened don't count until released.
    const pad = [...(navigator.getGamepads ? navigator.getGamepads() : [])].find((p) => p && p.mapping === 'standard')
    this.padPrev = pad ? { ok: !!pad.buttons[0]?.pressed, back: !!pad.buttons[1]?.pressed, home: !!pad.buttons[16]?.pressed } : {}
    this.raf = requestAnimationFrame(tick)
  }
}

function el(tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}

function navButton(cls, label, fn) {
  const b = el('button', cls, label)
  b.type = 'button'
  b.dataset.nav = ''
  b.addEventListener('click', fn)
  return b
}

function when(iso) {
  const d = new Date(iso)
  const today = new Date().toDateString() === d.toDateString()
  return (today ? 'Today ' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ') +
    d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
}

window.GameMenu = GameMenu
