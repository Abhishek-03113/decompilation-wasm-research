// PSPCore: the browser runtime for PPSSPP's libretro core (build/ppsspp-core.js, built by
// `sh build.sh core`). It owns the canvas, the frame loop, audio and input, and talks to the core
// only through the host shim's exported functions (core/host.c). No PPSSPP menus are involved:
// load() boots the game directly.
//
//   const core = await PSPCore.create({ canvas, log })
//   await core.mountStorage()                 // the browser's private storage at /opfs
//   core.setOption('ppsspp_internal_resolution', '960x544')
//   await core.load('/opfs/uploads/game.iso')
//   core.start()                              // call from a click, so audio may start
'use strict'

// libretro joypad ids (RETRO_DEVICE_ID_JOYPAD_*), in the host's input array.
const PAD = { B: 0, Y: 1, SELECT: 2, START: 3, UP: 4, DOWN: 5, LEFT: 6, RIGHT: 7, A: 8, X: 9, L: 10, R: 11, L2: 12, R2: 13, L3: 14, R3: 15 }
// PSP buttons as libretro sees them: Cross = B, Circle = A, Square = Y, Triangle = X.

// PPSSPP's default keyboard layout.
const DEFAULT_KEYS = {
  ArrowUp: PAD.UP, ArrowDown: PAD.DOWN, ArrowLeft: PAD.LEFT, ArrowRight: PAD.RIGHT,
  KeyZ: PAD.B, KeyX: PAD.A, KeyA: PAD.Y, KeyS: PAD.X,
  KeyQ: PAD.L, KeyW: PAD.R, Space: PAD.START, Enter: PAD.SELECT,
}
// Analog stick on I / J / K / L: [axis index in the input array, direction].
const STICK_KEYS = { KeyI: [17, -1], KeyK: [17, 1], KeyJ: [16, -1], KeyL: [16, 1] }

// The browser's "standard" gamepad layout → libretro ids (face buttons by position, as on a DualShock).
const STANDARD_PAD = { 0: PAD.B, 1: PAD.A, 2: PAD.Y, 3: PAD.X, 4: PAD.L, 5: PAD.R, 6: PAD.L2, 7: PAD.R2,
  8: PAD.SELECT, 9: PAD.START, 10: PAD.L3, 11: PAD.R3, 12: PAD.UP, 13: PAD.DOWN, 14: PAD.LEFT, 15: PAD.RIGHT }

class PSPCore {
  static async create({ canvas, base = 'build/', log = console.log }) {
    if (typeof createPPSSPPCore !== 'function') {
      await new Promise((resolve, reject) => {
        const s = document.createElement('script')
        s.src = base + 'ppsspp-core.js'
        s.onload = resolve
        s.onerror = () => reject(new Error(base + 'ppsspp-core.js is missing. Build it with: sh build.sh core'))
        document.head.appendChild(s)
      })
    }
    const quiet = /mprotect|Heap resize|Registered VFS|CreateDir/
    const M = await createPPSSPPCore({
      canvas,
      print: (t) => { console.log(t); log(t) },
      printErr: (t) => { console.warn(t); if (!quiet.test(t)) log(t) },
      locateFile: (p) => base + p,
    })
    return new PSPCore(M, canvas, log)
  }

  constructor(M, canvas, log) {
    this.M = M
    this.canvas = canvas
    this.log = log
    this.keys = { ...DEFAULT_KEYS }
    this.keyState = new Set()
    this.running = false
    this.raf = 0
    this.audio = null
    this.listeners = {}
    this.lastMessage = 0
    this.statsBase = null
    this.snapshotWaiters = []
    this.menuHeld = false
    this.firstFrameAt = 0     // performance.now() when the core first presented a frame
    this.firstPictureAt = 0   // ... and when that frame first had something other than black
    this.fastBoot = true      // fast-forward the black frames at the start of a game (see start())
    this.touch = { buttons: 0, x: 0, y: 0 }   // on-screen controls (touch-controls.js), merged each frame
  }

  // From the touch controls: PSP_CTRL_* bits and the stick (-1..1, y up).
  setTouch(state) { this.touch = state }

  on(name, fn) { (this.listeners[name] ||= []).push(fn) }
  emit(name, value) { for (const fn of this.listeners[name] || []) fn(value) }

  async mountStorage() {
    this.M._host_mount_storage()
    for (let i = 0; i < 400; i++) {
      const s = this.M._host_storage_state()
      if (s === 1) return
      if (s === -1) throw new Error('Could not open browser storage (OPFS)')
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error('Timed out opening browser storage')
  }

  setOption(key, value) { this.M.ccall('host_set_option', null, ['string', 'string'], [key, String(value)]) }

  options() { return JSON.parse(this.M.UTF8ToString(this.M._host_options_json())) }

  // Boots the game at `path` (a file under /opfs). Creates the AudioContext first, so call this
  // from a click or key press.
  async load(path) {
    this.createAudio()
    const ok = this.M.ccall('host_load', 'number', ['string'], [path])
    if (!ok) throw new Error('The core could not start ' + path.split('/').pop() + '. See the log for why.')
    this.log(`Loaded ${path} at ${this.M._host_width()}x${this.M._host_height()}, ${this.M._host_fps().toFixed(2)} fps, ${this.M._host_sample_rate()} Hz`)
    await this.startAudio()
  }

  // ---- Audio: an AudioWorklet reads the host's ring buffer through shared memory -------------
  createAudio() {
    if (this.audio) return
    try {
      // The core mixes at 44100 Hz; the worklet doesn't resample, so the context runs at that rate.
      const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 44100 })
      const ready = ctx.audioWorklet.addModule('audio-worklet.js').then(() => {
        const node = new AudioWorkletNode(ctx, 'ppsspp-audio', { numberOfInputs: 0, outputChannelCount: [2] })
        node.connect(ctx.destination)
        return node
      })
      this.audio = { ctx, ready, ring: 0 }
    } catch (e) {
      this.log('Audio unavailable: ' + e.message)
    }
  }

  async startAudio() {
    if (!this.audio) return
    try {
      const node = await this.audio.ready
      this.audio.ring = this.M._host_audio_ring(8192)
      // ~60 ms queued before playing: a bit over three frames of audio, which arrives once per frame.
      node.port.postMessage({ buffer: this.M.HEAPU8.buffer, ptr: this.audio.ring, prebuffer: 2646 })
      if (this.audio.ctx.state !== 'running') await this.audio.ctx.resume()
    } catch (e) {
      this.log('Audio failed to start: ' + e.message)
    }
  }

  audioBuffered() {
    if (!this.audio || !this.audio.ring) return null
    const h = new Uint32Array(this.M.HEAPU8.buffer, this.audio.ring, 4)
    return { ms: ((h[0] - h[1]) >>> 0) / 44.1, underruns: h[2] }
  }

  // ---- Input: keyboard and gamepads write the host's input array each frame -----------------
  bindKeyboard(target = window) {
    const down = (e) => {
      if (!this.running) return
      if (this.keys[e.code] !== undefined || STICK_KEYS[e.code]) { this.keyState.add(e.code); e.preventDefault() }
    }
    const up = (e) => { this.keyState.delete(e.code) }
    target.addEventListener('keydown', down)
    target.addEventListener('keyup', up)
    window.addEventListener('blur', () => this.keyState.clear())
  }

  pollInput() {
    const input = new Int16Array(this.M.HEAPU8.buffer, this.M._host_input(), 20)
    input.fill(0)
    for (const code of this.keyState) {
      const id = this.keys[code]
      if (id !== undefined) input[id] = 1
      const stick = STICK_KEYS[code]
      if (stick) input[stick[0]] = stick[1] * 32767
    }
    const pads = navigator.getGamepads ? navigator.getGamepads() : []
    let menu = false
    for (const pad of pads) {
      if (!pad || pad.mapping !== 'standard') continue
      if (pad.buttons[16] && pad.buttons[16].pressed) menu = true   // Home / PS button: the page's menu
      pad.buttons.forEach((b, i) => { if (b.pressed && STANDARD_PAD[i] !== undefined) input[STANDARD_PAD[i]] = 1 })
      const axis = (v) => (Math.abs(v) < 0.15 ? 0 : Math.round(Math.max(-1, Math.min(1, v)) * 32767))
      for (let a = 0; a < 4 && a < pad.axes.length; a++) if (axis(pad.axes[a])) input[16 + a] = axis(pad.axes[a])
    }
    const t = this.touch
    if (t.buttons) for (const [name, id] of Object.entries(TouchControls.toLibretro)) if (t.buttons & TouchControls.PSP[name]) input[id] = 1
    if (t.x || t.y) { input[16] = Math.round(t.x * 32767); input[17] = Math.round(-t.y * 32767) }   // libretro: y down
    if (menu && !this.menuHeld) this.emit('menu')
    this.menuHeld = menu
  }

  // ---- Frame loop ---------------------------------------------------------------------------
  // One retro_run per PSP frame (59.94 Hz), driven by requestAnimationFrame. On a faster screen
  // (120 Hz) some animation frames are skipped, so the game doesn't run fast.
  start() {
    if (this.running) return
    this.running = true
    if (!this.startedAt) this.startedAt = performance.now()
    const frameMs = 1000 / this.M._host_fps()
    let next = performance.now()
    const tick = (now) => {
      if (!this.running) return
      this.raf = requestAnimationFrame(tick)
      if (now + 2 < next) return
      next = Math.max(next + frameMs, now - frameMs)
      this.pollInput()
      // Keep the drawing buffer at the size the core renders (it changes with the resolution setting).
      const w = this.M._host_width(), h = this.M._host_height()
      if (w && h && (this.canvas.width !== w || this.canvas.height !== h)) { this.canvas.width = w; this.canvas.height = h; this.emit('resize', { w, h }) }
      const presented = this.M._host_frames_presented()
      this.M._host_run()
      // Fast boot: games start with seconds of black frames while they load and set up. Until the
      // first real picture (at most 15 s), run extra frames within ~8 ms of this animation frame, like
      // PPSSPP's fast-forward: the game's own clock is emulated, so it just gets there sooner.
      if (this.fastBoot && !this.firstPictureAt && now - this.startedAt < 15000) {
        for (let i = 0; i < 8 && performance.now() - now < 8; i++) {
          const before = this.M._host_frames_presented()
          this.M._host_run()
          if (this.M._host_frames_presented() !== before) this.checkFirstFrames()
          if (this.firstPictureAt) break
        }
      }
      if (this.M._host_frames_presented() !== presented) this.checkFirstFrames()
      // A WebGL canvas can only be read in the same task that drew it: take requested snapshots now.
      if (this.snapshotWaiters.length && this.M._host_frames_presented() !== presented) {
        const waiters = this.snapshotWaiters.splice(0)
        this.canvas.toBlob((blob) => { for (const w of waiters) w(blob) }, 'image/webp', 0.85)
      }
      const serial = this.M._host_message_serial()
      if (serial !== this.lastMessage) { this.lastMessage = serial; this.emit('message', this.M.UTF8ToString(this.M._host_message())) }
      if (this.M._host_state() === 2) { this.stop(); this.emit('shutdown') }
    }
    this.raf = requestAnimationFrame(tick)
  }

  stop() {
    this.running = false
    cancelAnimationFrame(this.raf)
    if (this.audio) this.audio.ctx.suspend().catch(() => {})
  }

  resume() {
    this.keyState.clear()
    this.menuHeld = true   // the button that closed the menu may still be down
    if (this.audio) this.audio.ctx.resume().catch(() => {})
    this.start()
  }

  // Startup timing: the first frame, and the first frame that isn't all black (games start on black
  // screens of their own). Reads 5 pixels per new frame until then; nothing afterwards.
  checkFirstFrames() {
    if (this.firstPictureAt) return
    const now = performance.now()
    if (!this.firstFrameAt) { this.firstFrameAt = now; this.emit('firstframe', now) }
    const gl = this.canvas.getContext('webgl2')
    if (!gl) return
    const px = new Uint8Array(4), w = this.canvas.width, h = this.canvas.height
    for (const [x, y] of [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]]) {
      gl.readPixels(Math.floor(w * x), Math.floor(h * y), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
      if (px[0] > 8 || px[1] > 8 || px[2] > 8) { this.firstPictureAt = now; this.emit('firstpicture', now); return }
    }
  }

  // A picture of the next frame the core draws (a Blob), or null if the game isn't running.
  snapshot(timeoutMs = 1000) {
    if (!this.running) return Promise.resolve(null)
    return new Promise((resolve) => {
      const done = (b) => { clearTimeout(timer); resolve(b) }
      const timer = setTimeout(() => { this.snapshotWaiters = this.snapshotWaiters.filter((w) => w !== done); resolve(null) }, timeoutMs)
      this.snapshotWaiters.push(done)
    })
  }

  // Save states: the core's own serialized state (retro_serialize). Call between frames.
  saveState() {
    const size = this.M._host_save_state()
    if (!size) throw new Error('The core could not save a state yet. Try again once the game is running.')
    const ptr = this.M._host_state_buffer()
    return this.M.HEAPU8.slice(ptr, ptr + size)   // a copy outside the shared memory
  }

  loadState(bytes) {
    const ptr = this.M._host_alloc(bytes.byteLength)
    if (!ptr) throw new Error('Not enough memory to load the state')
    try {
      this.M.HEAPU8.set(bytes, ptr)
      if (!this.M._host_load_state(ptr, bytes.byteLength)) throw new Error('The core did not accept this state (saved by another version, or damaged).')
    } finally {
      this.M._host_free(ptr)
    }
  }

  // Frames per second the core presented and the loop ran, since the last call.
  stats() {
    const now = performance.now()
    const cur = { t: now, presented: this.M._host_frames_presented(), runs: this.M._host_runs() }
    const prev = this.statsBase || cur
    this.statsBase = cur
    const dt = (cur.t - prev.t) / 1000 || 1
    return { fps: (cur.presented - prev.presented) / dt, runs: (cur.runs - prev.runs) / dt, audio: this.audioBuffered(),
      dropped: this.M._host_audio_dropped(), size: [this.M._host_width(), this.M._host_height()] }
  }
}

window.PSPCore = PSPCore
