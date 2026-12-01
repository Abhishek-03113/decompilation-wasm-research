// Measures how long "Your games" (play.html) takes to copy a disc image into browser storage, and
// checks the stored copy is byte-identical to the original (a 32-bit checksum of every word,
// computed in the page from OPFS and here from the file on disk).
//   bun tools/copy-bench.js <game.iso> [runs] [page URL]
const { chromium } = require('playwright')
const fs = require('fs')
const os = require('os')
const path = require('path')
const [, , iso, runs = '3', url = 'http://localhost:8080/play.html'] = process.argv
if (!iso) { console.error('usage: bun tools/copy-bench.js <game.iso> [runs] [url]'); process.exit(2) }

// FNV-1a over little-endian 32-bit words (and the trailing bytes), the same in both places.
function checksumFile(file) {
  const fd = fs.openSync(file, 'r')
  const buf = Buffer.alloc(16 << 20)
  let h = 0x811c9dc5, n
  while ((n = fs.readSync(fd, buf, 0, buf.length)) > 0) {
    const words = n >> 2
    for (let i = 0; i < words; i++) h = Math.imul(h ^ buf.readUInt32LE(i * 4), 16777619)
    for (let i = words * 4; i < n; i++) h = Math.imul(h ^ buf[i], 16777619)
  }
  fs.closeSync(fd)
  return (h >>> 0).toString(16)
}

;(async () => {
  const expected = checksumFile(iso)
  const name = path.basename(iso).replace(/[^\w .()\[\]-]+/g, '_')
  const size = fs.statSync(iso).size
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'copy-bench-')), { args: ['--enable-unsafe-swiftshader'] })
  const page = await ctx.newPage()
  console.log(`${name}: ${(size / 1048576).toFixed(0)} MB, checksum ${expected}, ${os.cpus().length} cores`)
  for (let r = 1; r <= +runs; r++) {
    await page.goto(url)
    await page.waitForSelector('#games')
    await page.evaluate(async (n) => { await (await (await navigator.storage.getDirectory()).getDirectoryHandle('uploads', { create: true })).removeEntry(n).catch(() => {}) }, name)
    const t0 = Date.now()
    await page.setInputFiles('#file', iso)
    await page.waitForFunction(() => /Added |Could not/.test(document.querySelector('#drop-note').textContent), null, { timeout: 600000 })
    const secs = (Date.now() - t0) / 1000
    const note = await page.textContent('#drop-note')
    const log = (await page.textContent('#log')).trim().split('\n').filter((l) => /Copied/.test(l)).pop() || ''
    const got = await page.evaluate(async (n) => {
      const f = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle('uploads')).getFileHandle(n)).getFile()
      let h = 0x811c9dc5
      for (let off = 0; off < f.size; off += 16 << 20) {
        const b = new Uint8Array(await f.slice(off, off + (16 << 20)).arrayBuffer())
        const dv = new DataView(b.buffer), words = b.length >> 2
        for (let i = 0; i < words; i++) h = Math.imul(h ^ dv.getUint32(i * 4, true), 16777619)
        for (let i = words * 4; i < b.length; i++) h = Math.imul(h ^ b[i], 16777619)
      }
      return { sum: (h >>> 0).toString(16), size: f.size }
    }, name)
    console.log(`run ${r}: ${secs.toFixed(1)} s (${(size / 1048576 / secs).toFixed(0)} MB/s) | ${note} | ${log.replace(/^.*Copied/, 'Copied')} | ${got.sum === expected && got.size === size ? 'identical' : 'MISMATCH ' + got.sum + ' ' + got.size}`)
  }
  await ctx.close()
})()
