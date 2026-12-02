// Startup diagnostics for both pages, mainly for phones where there's no console to look at.
//
// 1. Memory fallback. Both builds reserve their WebAssembly memory up front as shared memory with a
//    2 GB maximum (threads need shared memory). iOS WebKit, which every iOS browser uses (Safari,
//    Brave, Chrome), can refuse a shared reservation that large, and the emulator's script then
//    throws while loading. If the browser refuses, retry with a lower maximum: the game starts, and
//    only runs out if it would really have needed more.
// 2. Errors during startup (in the emulator's script, or anywhere) are shown on screen with what
//    failed, instead of a page that never gets past "Starting…".
// 3. "Copy diagnostics": browser, isolation, threads, WebGL, storage, memory probe and the recent log,
//    to paste into a bug report.
'use strict'

const Diagnostics = {
  notes: [],          // what this module did (memory fallback), for the report
  errors: [],
  getLog: () => '',   // set by the page: its log text

  installMemoryFallback() {
    const Orig = WebAssembly.Memory
    if (Orig.__ppsspp) return
    const Fallback = function Memory(desc) {
      try {
        return new Orig(desc)
      } catch (e) {
        if (!desc || !desc.shared || !desc.maximum) throw e
        // 64 KB pages: 1.5 GB, 1 GB, 768 MB, then the initial size (no growth).
        for (const max of [24576, 16384, 12288, desc.initial]) {
          if (max >= desc.maximum || max < desc.initial) continue
          try {
            const m = new Orig({ ...desc, maximum: max })
            Diagnostics.notes.push(`Shared memory with a ${desc.maximum / 16} MB maximum was refused (${e.message}); using ${max / 16} MB.`)
            return m
          } catch {}
        }
        Diagnostics.notes.push(`Shared memory refused at every size down to ${desc.initial / 16} MB: ${e.message}`)
        throw e
      }
    }
    Fallback.prototype = Orig.prototype
    Fallback.__ppsspp = true
    WebAssembly.Memory = Fallback
  },

  // Calls onError(message) for errors that happen while the game is starting.
  watch(onError) {
    const handle = (msg) => { Diagnostics.errors.push(msg); onError(msg) }
    addEventListener('error', (e) => handle((e.message || 'Error') + (e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno})` : '')))
    addEventListener('unhandledrejection', (e) => handle('Unhandled: ' + (e.reason && (e.reason.message || e.reason))))
  },

  // A memory probe like the builds' own reservation, with the real constructor (the fallback would
  // hide the failure we want to see). Nothing is kept.
  probeMemory() {
    const out = []
    for (const [initial, maximum] of [[8192, 32768], [8192, 16384], [8192, 8192]]) {
      try { new Diagnostics.realMemory({ initial, maximum, shared: true }); out.push(`${initial / 16}-${maximum / 16} MB ok`) }
      catch (e) { out.push(`${initial / 16}-${maximum / 16} MB refused (${e.message})`) }
    }
    return out.join('; ')
  },

  async report() {
    const lines = []
    const add = (k, v) => lines.push(`${k}: ${v}`)
    add('Page', location.href)
    add('Browser', navigator.userAgent)
    add('Cross-origin isolated', String(window.crossOriginIsolated))
    add('SharedArrayBuffer', typeof SharedArrayBuffer)
    add('Cores / device memory', `${navigator.hardwareConcurrency} / ${navigator.deviceMemory || '?'} GB`)
    try {
      const gl = document.createElement('canvas').getContext('webgl2')
      const i = gl && gl.getExtension('WEBGL_debug_renderer_info')
      add('WebGL 2', gl ? (i ? gl.getParameter(i.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)) : 'none')
    } catch (e) { add('WebGL 2', 'error ' + e.message) }
    add('OPFS', navigator.storage && navigator.storage.getDirectory ? 'yes' : 'no')
    try {
      const est = await navigator.storage.estimate()
      add('Storage', `${Math.round(est.usage / 1048576)} MB used of ${Math.round(est.quota / 1048576)} MB`)
      add('Persistent', String(navigator.storage.persisted ? await navigator.storage.persisted() : '?'))
    } catch (e) { add('Storage', 'error ' + e.message) }
    add('Sync access handles in workers', await Diagnostics.probeSyncHandle())
    add('Shared memory', Diagnostics.probeMemory())
    add('Fullscreen API', String(!!document.documentElement.requestFullscreen))
    for (const n of Diagnostics.notes) add('Note', n)
    for (const e of Diagnostics.errors.slice(-5)) add('Error', e)
    lines.push('--- log ---')
    lines.push(String(Diagnostics.getLog()).trim().split('\n').slice(-60).join('\n'))
    return lines.join('\n')
  },

  // Whether a worker can open an OPFS file with a sync access handle (the emulators' file system needs it).
  probeSyncHandle() {
    return new Promise((resolve) => {
      try {
        const src = `onmessage = async () => { try { const d = await navigator.storage.getDirectory(); const f = await d.getFileHandle('.probe', { create: true });
          const h = await f.createSyncAccessHandle(); h.close(); await d.removeEntry('.probe'); postMessage('yes') } catch (e) { postMessage('no: ' + e.message) } }`
        const w = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })))
        const t = setTimeout(() => { w.terminate(); resolve('no answer') }, 3000)
        w.onmessage = (e) => { clearTimeout(t); w.terminate(); resolve(e.data) }
        w.onerror = (e) => { clearTimeout(t); resolve('worker error ' + (e.message || '')) }
        w.postMessage(0)
      } catch (e) { resolve('error ' + e.message) }
    })
  },

  // A panel over everything: what failed, Copy diagnostics, and a way back.
  showFailure(message, onBack) {
    let panel = document.getElementById('diag-failure')
    if (!panel) {
      panel = document.createElement('div')
      panel.id = 'diag-failure'
      panel.setAttribute('role', 'alertdialog')
      Object.assign(panel.style, { position: 'fixed', left: '50%', top: '50%', transform: 'translate(-50%, -50%)', zIndex: 20,
        width: 'min(460px, calc(100vw - 32px))', maxHeight: 'calc(100vh - 32px)', overflow: 'auto', background: '#fffffd', color: '#2b2b29',
        borderRadius: '16px', padding: '18px', boxShadow: '0 20px 60px rgba(0,0,0,.45)', font: '400 14px/1.5 Inter, system-ui, sans-serif', display: 'grid', gap: '10px' })
      document.body.appendChild(panel)
    }
    panel.textContent = ''
    const h = document.createElement('strong')
    h.textContent = 'The game couldn’t start.'
    h.style.font = '500 22px/1.2 "EB Garamond", Garamond, serif'
    const p = document.createElement('p')
    p.style.margin = '0'
    p.textContent = message
    const why = document.createElement('p')
    why.style.cssText = 'margin:0;color:#6c6d6a;font-size:13px'
    why.textContent = 'Copy the diagnostics and send them along: they say what this browser supports and what went wrong.'
    const row = document.createElement('div')
    row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap'
    const btn = (label, primary, fn) => {
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = label
      b.style.cssText = `font:500 13px/20px Inter,system-ui,sans-serif;border:0;border-radius:8px;padding:8px 14px;cursor:pointer;${primary ? 'background:#181614;color:#fffffd' : 'background:#eeeeee;color:#2b2b29'}`
      b.addEventListener('click', fn)
      row.appendChild(b)
      return b
    }
    const out = document.createElement('textarea')
    out.readOnly = true
    out.style.cssText = 'width:100%;height:160px;font:11px/1.4 ui-monospace,Menlo,monospace;border:1px solid #dcdcdc;border-radius:8px;padding:8px;display:none'
    const copy = btn('Copy diagnostics', true, async () => {
      const text = await Diagnostics.report()
      out.value = text
      out.style.display = 'block'
      try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied' } catch { out.select(); copy.textContent = 'Select and copy below' }
    })
    if (onBack) btn('Back', false, () => { panel.remove(); onBack() })
    panel.append(h, p, why, row, out)
  },
}

Diagnostics.realMemory = WebAssembly.Memory
Diagnostics.installMemoryFallback()
window.Diagnostics = Diagnostics
