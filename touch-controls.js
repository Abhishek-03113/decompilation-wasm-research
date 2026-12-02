// On-screen PSP controls for touch screens, shared by both pages: the server library (index.html,
// PPSSPP's SDL build) and Your games (play.html, the libretro core). The page passes callbacks and
// gets the PSP controller state; it decides how to hand that to its emulator.
//
//   const touch = new TouchControls({ root, onChange: ({ buttons, x, y, stickChanged }) => ..., onMenu: () => ... })
//   touch.setActive(true)        // in game; the controls show when the mode says so (auto: touch screens)
//   touch.edit()                 // the layout editor: move, resize, remap, add combo buttons
//
// buttons is a bitmask of PSP_CTRL_* values (as sceCtrl uses them); x, y is the analog stick in
// -1..1 with y up. Everything is drawn with SVG, so it stays sharp at any pixel density. Layouts are
// kept per orientation (landscape, portrait) in localStorage, per device: a phone and a tablet differ.
'use strict'

const PSP = {
  SELECT: 0x1, START: 0x8, UP: 0x10, RIGHT: 0x20, DOWN: 0x40, LEFT: 0x80,
  L: 0x100, R: 0x200, TRIANGLE: 0x1000, CIRCLE: 0x2000, CROSS: 0x4000, SQUARE: 0x8000,
}
const PSP_NAMES = ['CROSS', 'CIRCLE', 'SQUARE', 'TRIANGLE', 'L', 'R', 'START', 'SELECT', 'UP', 'DOWN', 'LEFT', 'RIGHT']
const LABEL = { CROSS: '✕', CIRCLE: '○', SQUARE: '□', TRIANGLE: '△', L: 'L', R: 'R', START: 'Start', SELECT: 'Select', UP: '↑', DOWN: '↓', LEFT: '←', RIGHT: '→' }
// PlayStation's symbol colours.
const SYMBOL_COLOR = { TRIANGLE: '#3ec9a7', CIRCLE: '#ff6b6b', CROSS: '#7aa6ff', SQUARE: '#ff8fd0' }

const STORE_KEY = 'ppsspp-touch-v1'
const STORE_VERSION = 1

// Control types and their default size, as a fraction of the screen's shorter side.
//   dpad   eight-way, slide to change direction       stick  analog, follows the finger
//   face   the four face buttons as one cluster        button one or more PSP buttons (L, R, Start, Select, combos)
//   menu   opens the page's menu (hold it to edit the layout)
const DEFAULT_CONTROLS = [
  { id: 'dpad', type: 'dpad', size: 0.36 },
  { id: 'stick', type: 'stick', size: 0.26 },
  { id: 'face', type: 'face', size: 0.38, map: { TOP: ['TRIANGLE'], RIGHT: ['CIRCLE'], BOTTOM: ['CROSS'], LEFT: ['SQUARE'] } },
  { id: 'l', type: 'button', shape: 'shoulder', size: 0.2, map: ['L'], label: 'L' },
  { id: 'r', type: 'button', shape: 'shoulder', size: 0.2, map: ['R'], label: 'R' },
  { id: 'select', type: 'button', shape: 'pill', size: 0.13, map: ['SELECT'], label: 'Select' },
  { id: 'start', type: 'button', shape: 'pill', size: 0.13, map: ['START'], label: 'Start' },
  { id: 'menu', type: 'menu', size: 0.1 },
]
// Centres as fractions of the viewport. Landscape: the classic handheld layout. Portrait: the game
// sits at the top (the pages put the canvas there), controls in the lower half.
const DEFAULT_LAYOUTS = {
  landscape: {
    dpad: { x: 0.11, y: 0.56 }, stick: { x: 0.2, y: 0.84 }, face: { x: 0.89, y: 0.58 },
    l: { x: 0.08, y: 0.13 }, r: { x: 0.92, y: 0.13 }, select: { x: 0.41, y: 0.93 }, start: { x: 0.59, y: 0.93 }, menu: { x: 0.5, y: 0.07 },
  },
  portrait: {
    dpad: { x: 0.24, y: 0.66 }, stick: { x: 0.5, y: 0.82 }, face: { x: 0.76, y: 0.66 },
    l: { x: 0.14, y: 0.49 }, r: { x: 0.86, y: 0.49 }, select: { x: 0.25, y: 0.955 }, start: { x: 0.75, y: 0.955 }, menu: { x: 0.5, y: 0.49 },
  },
}

const SVG_NS = 'http://www.w3.org/2000/svg'
function svgEl(tag, attrs, parent) {
  const e = document.createElementNS(SVG_NS, tag)
  for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v)
  if (parent) parent.appendChild(e)
  return e
}
function htmlEl(tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text
  return e
}
const bitsOf = (names) => (names || []).reduce((n, k) => n | (PSP[k] || 0), 0)

// Whether this device should get touch controls by default: a touch screen as its main pointer.
function isTouchDevice() {
  try {
    return matchMedia('(pointer: coarse)').matches || (navigator.maxTouchPoints > 0 && !matchMedia('(pointer: fine)').matches)
  } catch { return false }
}

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY) || 'null')
    if (s && s.v === STORE_VERSION) return s
  } catch {}
  return null
}

class TouchControls {
  constructor({ root, onChange, onMenu, onEditChange }) {
    this.root = root
    this.onChange = onChange || (() => {})
    this.onMenu = onMenu || (() => {})
    this.onEditChange = onEditChange || (() => {})
    this.active = false
    this.editing = false
    this.pointers = new Map()      // pointerId -> { id: control id, sx, sy } (s* = stick start)
    this.state = { buttons: 0, x: 0, y: 0 }
    this.rects = {}                // control id -> { cx, cy, r } in CSS px, for hit tests
    this.nodes = {}                // control id -> { el, svg, parts }
    this.selected = null
    this.load()
    root.classList.add('touch-root')
    root.addEventListener('pointerdown', (e) => this.down(e))
    root.addEventListener('pointermove', (e) => this.move(e))
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) root.addEventListener(t, (e) => this.up(e))
    root.addEventListener('contextmenu', (e) => e.preventDefault())
    addEventListener('resize', () => this.layout())
    addEventListener('orientationchange', () => setTimeout(() => this.layout(), 100))
    // A real gamepad or keyboard takes over: hide in auto mode until the next touch.
    addEventListener('gamepadconnected', () => { if (this.settings.mode === 'auto') this.autoHidden = true; this.refresh() })
    addEventListener('touchstart', () => { if (this.autoHidden) { this.autoHidden = false; this.refresh() } }, { passive: true })
  }

  // ---- Settings ----------------------------------------------------------------------------------
  load() {
    const saved = loadSettings()
    this.settings = saved || { v: STORE_VERSION, mode: 'auto', opacity: 0.7, controls: [], layouts: { landscape: {}, portrait: {} } }
    // Controls: the defaults, with the player's maps and sizes over them, then their own combo buttons.
    const own = new Map((this.settings.controls || []).map((c) => [c.id, c]))
    this.controls = DEFAULT_CONTROLS.map((d) => ({ ...d, ...(own.get(d.id) || {}), map: JSON.parse(JSON.stringify((own.get(d.id) || {}).map || d.map || null)) }))
    for (const c of this.settings.controls || []) if (c.custom) this.controls.push(c)
  }

  save() {
    this.settings.controls = this.controls.map((c) => {
      const d = DEFAULT_CONTROLS.find((x) => x.id === c.id)
      if (!d) return c
      const diff = { id: c.id }
      if (c.size !== d.size) diff.size = c.size
      if (JSON.stringify(c.map) !== JSON.stringify(d.map)) diff.map = c.map
      return diff
    })
    try { localStorage.setItem(STORE_KEY, JSON.stringify(this.settings)) } catch {}
  }

  get mode() { return this.settings.mode }
  setMode(mode) { this.settings.mode = mode; this.save(); this.refresh() }

  orientation() { return innerWidth >= innerHeight ? 'landscape' : 'portrait' }

  position(id) {
    const o = this.orientation()
    return (this.settings.layouts[o] || {})[id] || DEFAULT_LAYOUTS[o][id] || { x: 0.5, y: 0.5 }
  }

  // ---- Showing -----------------------------------------------------------------------------------
  // The page says whether a game is running; the mode says whether controls show in it.
  setActive(on) { this.active = on; this.refresh() }

  visible() {
    if (!this.active) return false
    if (this.editing) return true
    if (this.settings.mode === 'on') return true
    if (this.settings.mode === 'off') return false
    return isTouchDevice() && !this.autoHidden
  }

  refresh() {
    const show = this.visible()
    this.root.hidden = !show
    document.documentElement.classList.toggle('touch-controls-on', show)
    document.documentElement.classList.toggle('touch-portrait', show && this.orientation() === 'portrait')
    if (!show) this.release()
    else this.layout()
  }

  // ---- Drawing -----------------------------------------------------------------------------------
  layout() {
    if (this.root.hidden) return
    const short = Math.min(innerWidth, innerHeight)
    this.root.style.setProperty('--touch-opacity', this.settings.opacity)
    document.documentElement.classList.toggle('touch-portrait', this.visible() && this.orientation() === 'portrait')
    const seen = new Set()
    for (const c of this.controls) {
      seen.add(c.id)
      let node = this.nodes[c.id]
      if (!node || node.version !== this.drawVersion(c)) { node && node.el.remove(); node = this.nodes[c.id] = this.draw(c) }
      const size = c.size * short
      const wide = c.shape === 'shoulder' ? 1.7 : c.shape === 'pill' ? 2.2 : 1
      const p = this.position(c.id)
      const w = size * wide, h = size
      const cx = Math.max(w / 2, Math.min(innerWidth - w / 2, p.x * innerWidth))
      const cy = Math.max(h / 2, Math.min(innerHeight - h / 2, p.y * innerHeight))
      Object.assign(node.el.style, { width: w + 'px', height: h + 'px', left: cx - w / 2 + 'px', top: cy - h / 2 + 'px' })
      node.el.classList.toggle('selected', this.editing && this.selected === c.id)
      this.rects[c.id] = { cx, cy, w, h, r: size / 2 }
    }
    for (const id of Object.keys(this.nodes)) if (!seen.has(id)) { this.nodes[id].el.remove(); delete this.nodes[id]; delete this.rects[id] }
    this.paint()
  }

  drawVersion(c) { return JSON.stringify([c.type, c.shape, c.map, c.label]) }

  draw(c) {
    const el = htmlEl('div', 'tc tc-' + c.type)
    el.dataset.control = c.id
    const svg = svgEl('svg', { viewBox: c.shape === 'shoulder' ? '0 0 170 100' : c.shape === 'pill' ? '0 0 220 100' : '0 0 100 100', 'aria-hidden': 'true' }, el)
    const parts = {}
    const disc = (cx, cy, r, cls) => svgEl('circle', { cx, cy, r, class: cls }, svg)
    if (c.type === 'dpad') {
      // A cross with four arms; each arm lights on its own.
      const arm = (d, x, y, w, h) => { parts[d] = svgEl('rect', { x, y, width: w, height: h, rx: 7, class: 'tc-key' }, svg) }
      arm('UP', 35, 4, 30, 36); arm('DOWN', 35, 60, 30, 36); arm('LEFT', 4, 35, 36, 30); arm('RIGHT', 60, 35, 36, 30)
      svgEl('rect', { x: 35, y: 35, width: 30, height: 30, class: 'tc-key tc-hub' }, svg)
      const tri = (pts) => svgEl('polygon', { points: pts, class: 'tc-glyph' }, svg)
      tri('50,12 43,24 57,24'); tri('50,88 43,76 57,76'); tri('12,50 24,43 24,57'); tri('88,50 76,43 76,57')
    } else if (c.type === 'stick') {
      parts.base = disc(50, 50, 46, 'tc-key tc-stick-base')
      parts.knob = disc(50, 50, 22, 'tc-knob')
    } else if (c.type === 'face') {
      const spots = { TOP: [50, 20], RIGHT: [80, 50], BOTTOM: [50, 80], LEFT: [20, 50] }
      for (const [slot, [x, y]] of Object.entries(spots)) {
        const g = svgEl('g', {}, svg)
        parts[slot] = svgEl('circle', { cx: x, cy: y, r: 16, class: 'tc-key' }, g)
        const names = c.map[slot] || []
        this.symbol(g, names, x, y, 16)
      }
    } else if (c.type === 'menu') {
      parts.key = disc(50, 50, 44, 'tc-key')
      for (const y of [36, 50, 64]) svgEl('rect', { x: 30, y: y - 3, width: 40, height: 6, rx: 3, class: 'tc-glyph' }, svg)
    } else {
      // button: shoulder (L/R), pill (Start/Select) or round (combo buttons)
      if (c.shape === 'shoulder') parts.key = svgEl('path', { d: c.id === 'r' ? 'M10 90 L10 40 Q10 10 60 10 L160 10 L160 90 Z' : 'M160 90 L160 40 Q160 10 110 10 L10 10 L10 90 Z', class: 'tc-key' }, svg)
      else if (c.shape === 'pill') parts.key = svgEl('rect', { x: 6, y: 22, width: 208, height: 56, rx: 28, class: 'tc-key' }, svg)
      else parts.key = disc(50, 50, 44, 'tc-key')
      const w = c.shape === 'shoulder' ? 170 : c.shape === 'pill' ? 220 : 100
      if (!c.label && (c.map || []).length && (c.map || []).every((n) => SYMBOL_COLOR[n])) this.symbol(svg, c.map, w / 2, 50, 28)
      else {
        const t = svgEl('text', { x: w / 2, y: 52, class: 'tc-label', 'font-size': c.shape === 'pill' ? 30 : c.shape === 'shoulder' ? 44 : 26 }, svg)
        t.textContent = c.label || (c.map || []).map((n) => LABEL[n]).join('+')
      }
    }
    this.root.appendChild(el)
    return { el, svg, parts, version: this.drawVersion(c) }
  }

  // PlayStation symbols drawn as shapes (no font needed): one symbol, or several side by side for combos.
  symbol(parent, names, cx, cy, r) {
    const shown = names.filter((n) => SYMBOL_COLOR[n])
    if (!shown.length || shown.length !== names.length) {
      const t = svgEl('text', { x: cx, y: cy + 1, class: 'tc-label', 'font-size': r * 0.8 }, parent)
      t.textContent = names.map((n) => LABEL[n]).join('+') || '?'
      return
    }
    const s = (r * 0.55) / Math.max(1, shown.length * 0.8)
    shown.forEach((n, i) => {
      const x = cx + (i - (shown.length - 1) / 2) * s * 2.3
      const a = { class: 'tc-symbol', stroke: SYMBOL_COLOR[n] }
      if (n === 'CIRCLE') svgEl('circle', { ...a, cx: x, cy, r: s }, parent)
      else if (n === 'SQUARE') svgEl('rect', { ...a, x: x - s * 0.9, y: cy - s * 0.9, width: s * 1.8, height: s * 1.8 }, parent)
      else if (n === 'TRIANGLE') svgEl('polygon', { ...a, points: `${x},${cy - s} ${x - s * 1.05},${cy + s * 0.75} ${x + s * 1.05},${cy + s * 0.75}` }, parent)
      else if (n === 'CROSS') svgEl('path', { ...a, d: `M${x - s} ${cy - s}L${x + s} ${cy + s}M${x + s} ${cy - s}L${x - s} ${cy + s}` }, parent)
    })
  }

  // Lights up what's pressed (from the state, so remapped and combo buttons light correctly).
  paint() {
    const b = this.state.buttons
    for (const c of this.controls) {
      const n = this.nodes[c.id]
      if (!n) continue
      const held = (id) => [...this.pointers.values()].some((p) => p.id === c.id && (id === undefined || (p.parts || []).includes(id)))
      if (c.type === 'dpad') for (const d of ['UP', 'DOWN', 'LEFT', 'RIGHT']) n.parts[d].classList.toggle('on', !!(b & PSP[d]) && held())
      else if (c.type === 'face') for (const s of ['TOP', 'RIGHT', 'BOTTOM', 'LEFT']) n.parts[s].classList.toggle('on', held(s))
      else if (c.type === 'stick') {
        const p = [...this.pointers.values()].find((q) => q.id === c.id)
        n.parts.knob.setAttribute('cx', 50 + (p ? p.kx : 0) * 26)
        n.parts.knob.setAttribute('cy', 50 + (p ? p.ky : 0) * 26)
        n.parts.base.classList.toggle('on', !!p)
      } else if (n.parts.key) n.parts.key.classList.toggle('on', held())
    }
  }

  // ---- Input -------------------------------------------------------------------------------------
  controlAt(x, y) {
    // The nearest control whose (slightly enlarged) box holds the point: generous for thumbs.
    let best = null, bestD = Infinity
    for (const c of this.controls) {
      const r = this.rects[c.id]
      if (!r) continue
      const dx = Math.abs(x - r.cx) / (r.w / 2 * 1.15), dy = Math.abs(y - r.cy) / (r.h / 2 * 1.15)
      const d = Math.max(dx, dy)
      if (d <= 1 && d < bestD) { best = c; bestD = d }
    }
    return best
  }

  // What a pointer at (x, y) presses on control c: the parts touched and the PSP bits they send.
  hit(c, x, y, p) {
    const r = this.rects[c.id]
    const dx = (x - r.cx) / r.r, dy = (y - r.cy) / r.r   // -1..1 across the control
    if (c.type === 'dpad') {
      if (Math.hypot(dx, dy) < 0.18) return { parts: [], bits: 0 }
      const a = Math.atan2(dy, dx) * 180 / Math.PI   // 0 = right, 90 = down
      let bits = 0
      if (a > -67.5 && a < 67.5) bits |= PSP.RIGHT
      if (a > 22.5 && a < 157.5) bits |= PSP.DOWN
      if (a > 112.5 || a < -112.5) bits |= PSP.LEFT
      if (a > -157.5 && a < -22.5) bits |= PSP.UP
      return { parts: [], bits }
    }
    if (c.type === 'face') {
      // Each button covers a circle; between two buttons both are pressed (as on a real pad).
      const spots = { TOP: [0, -0.6], RIGHT: [0.6, 0], BOTTOM: [0, 0.6], LEFT: [-0.6, 0] }
      const parts = []
      let bits = 0
      for (const [slot, [sx, sy]] of Object.entries(spots)) {
        if (Math.hypot(dx - sx, dy - sy) < 0.46) { parts.push(slot); bits |= bitsOf(c.map[slot]) }
      }
      return { parts, bits }
    }
    if (c.type === 'stick') {
      // Relative to where the thumb landed (as console touch sticks do), full tilt at 70% of the radius.
      const mx = (x - p.sx) / (r.r * 0.7), my = (y - p.sy) / (r.r * 0.7)
      const len = Math.hypot(mx, my), k = len > 1 ? 1 / len : 1
      p.kx = mx * k; p.ky = my * k
      return { parts: [], bits: 0 }
    }
    if (c.type === 'menu') return { parts: [], bits: 0 }
    return { parts: [], bits: bitsOf(c.map) }
  }

  down(e) {
    if (this.root.hidden) return
    e.preventDefault()
    if (this.editing) return this.editDown(e)
    const c = this.controlAt(e.clientX, e.clientY)
    if (!c) return
    this.root.setPointerCapture?.(e.pointerId)
    const p = { id: c.id, sx: e.clientX, sy: e.clientY, kx: 0, ky: 0, parts: [], bits: 0 }
    this.pointers.set(e.pointerId, p)
    if (c.type === 'menu') {
      // Tap: the page's menu. Hold for 0.6 s: the layout editor.
      p.timer = setTimeout(() => { p.held = true; this.pointers.delete(e.pointerId); this.edit() }, 600)
    }
    this.apply(e, p, c, true)
  }

  move(e) {
    if (this.editing) return this.editMove(e)
    const p = this.pointers.get(e.pointerId)
    if (!p) return
    e.preventDefault()
    let c = this.controls.find((x) => x.id === p.id)
    // Sliding: a finger on the D-pad or a button can slide onto another button (not off a stick).
    if (c.type !== 'stick' && c.type !== 'menu') {
      const under = this.controlAt(e.clientX, e.clientY)
      if (under && under.id !== c.id && under.type !== 'stick' && under.type !== 'menu') { p.id = under.id; c = under }
    }
    this.apply(e, p, c, false)
  }

  up(e) {
    if (this.editing) return this.editUp(e)
    const p = this.pointers.get(e.pointerId)
    if (!p) return
    this.pointers.delete(e.pointerId)
    if (p.timer) { clearTimeout(p.timer); if (!p.held) this.onMenu() }
    this.update()
  }

  apply(e, p, c, first) {
    const before = p.bits
    const h = this.hit(c, e.clientX, e.clientY, p)
    p.parts = h.parts
    p.bits = h.bits
    if (h.bits & ~before && navigator.vibrate) { try { navigator.vibrate(8) } catch {} }
    this.update()
  }

  release() {
    for (const p of this.pointers.values()) if (p.timer) clearTimeout(p.timer)
    this.pointers.clear()
    this.update()
  }

  update() {
    let buttons = 0, x = 0, y = 0
    for (const p of this.pointers.values()) {
      buttons |= p.bits
      const c = this.controls.find((q) => q.id === p.id)
      if (c && c.type === 'stick') {
        const len = Math.hypot(p.kx, p.ky)
        if (len > 0.12) { x = p.kx; y = -p.ky }   // dead zone; y up for the PSP
      }
    }
    const s = this.state
    const stickChanged = x !== s.x || y !== s.y
    if (buttons !== s.buttons || stickChanged) {
      this.state = { buttons, x, y }
      this.onChange({ buttons, x, y, stickChanged })
    }
    this.paint()
  }

  // ---- Layout editor -----------------------------------------------------------------------------
  edit() {
    if (this.editing) return
    this.release()
    this.editing = true
    this.selected = null
    this.root.classList.add('editing')
    this.refresh()
    this.toolbar = htmlEl('div', 'tc-toolbar')
    this.toolbar.addEventListener('pointerdown', (e) => e.stopPropagation())
    this.root.appendChild(this.toolbar)
    this.renderToolbar()
    this.onEditChange(true)
  }

  done() {
    this.editing = false
    this.selected = null
    this.root.classList.remove('editing')
    this.toolbar && this.toolbar.remove()
    this.toolbar = null
    this.save()
    this.refresh()
    this.onEditChange(false)
  }

  renderToolbar() {
    const t = this.toolbar
    t.textContent = ''
    // Keep the panel clear of the control being edited: at the bottom when it's in the top half.
    const sel = this.selected && this.rects[this.selected]
    t.classList.toggle('bottom', !!sel && sel.cy < innerHeight / 2)
    const c = this.controls.find((x) => x.id === this.selected)
    const row = htmlEl('div', 'tc-row')
    const btn = (label, fn, cls) => { const b = htmlEl('button', 'tc-btn' + (cls ? ' ' + cls : ''), label); b.type = 'button'; b.addEventListener('click', fn); row.append(b); return b }
    if (!c) {
      row.append(htmlEl('span', 'tc-title', `Edit ${this.orientation()} layout`))
      btn('Add button', () => this.addCustom())
      btn('Reset', () => this.reset())
      btn('Done', () => this.done(), 'primary')
      t.append(row, htmlEl('p', 'tc-hint', 'Drag a control to move it. Tap one to resize or remap it.'))
      const op = htmlEl('label', 'tc-range')
      op.append('Opacity')
      const r = Object.assign(htmlEl('input'), { type: 'range', min: 0.2, max: 1, step: 0.05, value: this.settings.opacity })
      r.addEventListener('input', () => { this.settings.opacity = +r.value; this.layout() })
      op.append(r)
      const mode = htmlEl('label', 'tc-range')
      mode.append('Show')
      const sel = htmlEl('select')
      for (const [v, l] of [['auto', 'On touch screens'], ['on', 'Always'], ['off', 'Never']]) sel.append(Object.assign(htmlEl('option', '', l), { value: v, selected: this.settings.mode === v }))
      sel.addEventListener('change', () => { this.settings.mode = sel.value; this.save() })
      mode.append(sel)
      t.append(op, mode)
      return
    }
    row.append(htmlEl('span', 'tc-title', c.label || ({ dpad: 'D-pad', stick: 'Analog stick', face: 'Face buttons', menu: 'Menu' }[c.type]) || 'Button'))
    if (c.custom) btn('Delete', () => { this.controls = this.controls.filter((x) => x !== c); this.selected = null; this.saveCustoms(); this.layout(); this.renderToolbar() })
    btn('Back', () => { this.selected = null; this.layout(); this.renderToolbar() })
    btn('Done', () => this.done(), 'primary')
    t.append(row)
    const size = htmlEl('label', 'tc-range')
    size.append('Size')
    const r = Object.assign(htmlEl('input'), { type: 'range', min: 0.06, max: 0.6, step: 0.01, value: c.size })
    r.addEventListener('input', () => { c.size = +r.value; this.layout() })
    size.append(r)
    t.append(size)
    // Remap: which PSP buttons each part sends (several = a combo).
    const slots = c.type === 'face' ? [['TOP', 'Top'], ['RIGHT', 'Right'], ['BOTTOM', 'Bottom'], ['LEFT', 'Left']] : (c.type === 'button' ? [[null, 'Sends']] : [])
    for (const [slot, name] of slots) {
      const line = htmlEl('div', 'tc-map')
      line.append(htmlEl('span', 'tc-map-name', name))
      const cur = slot ? c.map[slot] : c.map
      for (const n of PSP_NAMES) {
        const chip = htmlEl('button', 'tc-chip' + (cur.includes(n) ? ' on' : ''), LABEL[n])
        chip.type = 'button'
        chip.title = n
        chip.addEventListener('click', () => {
          const list = slot ? c.map[slot] : c.map
          const i = list.indexOf(n)
          if (i >= 0) { if (list.length > 1) list.splice(i, 1) } else list.push(n)
          if (c.type === 'button' && c.custom) c.label = ''
          this.saveCustoms(); this.layout(); this.renderToolbar()
        })
        line.append(chip)
      }
      t.append(line)
    }
  }

  addCustom() {
    const n = this.controls.filter((c) => c.custom).length + 1
    const id = 'custom-' + Date.now().toString(36)
    this.controls.push({ id, type: 'button', shape: 'round', size: 0.14, map: ['SQUARE', 'TRIANGLE'], label: '', custom: true })
    const o = this.orientation()
    this.settings.layouts[o] = { ...(this.settings.layouts[o] || {}), [id]: { x: 0.5, y: 0.5 } }
    this.selected = id
    this.saveCustoms()
    this.layout()
    this.renderToolbar()
  }

  saveCustoms() {
    this.save()
    this.settings.controls = this.settings.controls.filter((c) => !c.custom).concat(this.controls.filter((c) => c.custom))
    try { localStorage.setItem(STORE_KEY, JSON.stringify(this.settings)) } catch {}
  }

  reset() {
    const o = this.orientation()
    this.settings.layouts[o] = {}
    this.controls = DEFAULT_CONTROLS.map((d) => ({ ...d, map: JSON.parse(JSON.stringify(d.map || null)) })).concat(this.controls.filter((c) => c.custom))
    this.selected = null
    this.save()
    this.layout()
    this.renderToolbar()
  }

  editDown(e) {
    const c = this.controlAt(e.clientX, e.clientY)
    if (!c) { this.selected = null; this.layout(); this.renderToolbar(); return }
    this.root.setPointerCapture?.(e.pointerId)
    const r = this.rects[c.id]
    this.drag = { pointer: e.pointerId, id: c.id, ox: e.clientX - r.cx, oy: e.clientY - r.cy, moved: false, x0: e.clientX, y0: e.clientY }
  }

  editMove(e) {
    const d = this.drag
    if (!d || d.pointer !== e.pointerId) return
    if (Math.hypot(e.clientX - d.x0, e.clientY - d.y0) > 6) d.moved = true
    if (!d.moved) return
    const o = this.orientation()
    const layout = this.settings.layouts[o] = { ...(this.settings.layouts[o] || {}) }
    layout[d.id] = { x: Math.min(1, Math.max(0, (e.clientX - d.ox) / innerWidth)), y: Math.min(1, Math.max(0, (e.clientY - d.oy) / innerHeight)) }
    this.layout()
  }

  editUp(e) {
    const d = this.drag
    if (!d || d.pointer !== e.pointerId) return
    this.drag = null
    if (!d.moved) { this.selected = d.id; this.layout(); this.renderToolbar() }
    this.save()
  }
}

// Controller-state helpers for the libretro page: PSP bits -> libretro joypad ids.
TouchControls.PSP = PSP
TouchControls.toLibretro = { CROSS: 0, SQUARE: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7, CIRCLE: 8, TRIANGLE: 9, L: 10, R: 11 }
TouchControls.isTouchDevice = isTouchDevice
window.TouchControls = TouchControls
