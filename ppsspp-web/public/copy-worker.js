// Copies part of a chosen disc image into the browser's Origin Private File System, for
// play.js addFile(). Several of these run at once, each writing the ranges it is handed into the
// same OPFS file through its own sync access handle, opened with mode "readwrite-unsafe" (several
// writers on one file; Chrome and Edge 121+). Where that mode isn't available, one worker opens the
// file the usual exclusive way and copies everything.
//
// Messages from the page:
//   {open: {file, name, dir, size, unsafe}}  open uploads/<name>; with size, the first worker sets the length
//   {range: [start, end]}                    copy file[start, end) to the same offset
//   {close: true}                            flush and close
// Replies: {opened, unsafe} | {copied: bytes} | {closed: true} | {error}
'use strict'

let file = null
let handle = null

self.onmessage = async ({ data }) => {
  try {
    if (data.open) {
      const { name, dir, size, unsafe } = data.open
      file = data.open.file
      let d = await navigator.storage.getDirectory()
      for (const part of dir) d = await d.getDirectoryHandle(part, { create: true })
      const fh = await d.getFileHandle(name, { create: true })
      if (unsafe) {
        try { handle = await fh.createSyncAccessHandle({ mode: 'readwrite-unsafe' }) } catch { handle = null }
      }
      if (!handle) handle = await fh.createSyncAccessHandle()
      // A browser that ignores the option returns an exclusive handle (no `mode`, or another one).
      const opened = handle.mode === 'readwrite-unsafe'
      if (size !== undefined) handle.truncate(size)
      self.postMessage({ opened: true, unsafe: opened })
    } else if (data.range) {
      const [start, end] = data.range
      const buf = new Uint8Array(await file.slice(start, end).arrayBuffer())
      let at = start, off = 0
      while (off < buf.length) {
        const n = handle.write(off ? buf.subarray(off) : buf, { at })
        if (n <= 0) throw new Error('Write failed at byte ' + at + ' (browser storage full?)')
        off += n; at += n
      }
      self.postMessage({ copied: buf.length })
    } else if (data.close) {
      if (handle) { handle.flush(); handle.close(); handle = null }
      self.postMessage({ closed: true })
    }
  } catch (e) {
    try { if (handle) { handle.close(); handle = null } } catch {}
    self.postMessage({ error: (e && e.name ? e.name + ': ' : '') + (e && e.message ? e.message : String(e)) })
  }
}
