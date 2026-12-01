// Reads a PSP game's title, disc ID and art from the file itself, in the browser:
// ISO 9660 discs (and CSO, inflating each block), and homebrew EBOOT.PBP. Used by both pages.
'use strict'

// Random access to a disc image. ISO: plain slices. CSO: a block index; each block is raw deflate,
// or stored when the index entry's top bit is set.
async function discReader(file) {
  const raw = async (off, len) => new Uint8Array(await file.slice(off, off + len).arrayBuffer())
  const head = await raw(0, 24)
  if (String.fromCharCode(...head.subarray(0, 4)) !== 'CISO') return { read: raw, blob: async (off, len) => file.slice(off, off + len) }
  const dv = new DataView(head.buffer)
  const total = Number(dv.getBigUint64(8, true)), bs = dv.getUint32(16, true), align = head[21]
  const index = new DataView((await raw(24, (Math.ceil(total / bs) + 1) * 4)).buffer)
  const cache = new Map()
  const block = async (i) => {
    if (cache.has(i)) return cache.get(i)
    const a = index.getUint32(i * 4, true), b = index.getUint32(i * 4 + 4, true)
    const start = (a & 0x7fffffff) * 2 ** align, end = (b & 0x7fffffff) * 2 ** align
    let data = await raw(start, end - start)
    if (!(a & 0x80000000)) {
      const ds = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
      data = new Uint8Array(await new Response(ds).arrayBuffer())
    }
    cache.set(i, data)
    return data
  }
  const read = async (off, len) => {
    const out = new Uint8Array(len)
    for (let p = 0; p < len;) {
      const o = (off + p) % bs
      const d = await block(Math.floor((off + p) / bs))
      const n = Math.min(len - p, bs - o)
      out.set(d.subarray(o, o + n), p)
      p += n
    }
    return out
  }
  return { read, blob: async (off, len) => new Blob([await read(off, len)]) }
}

// Finds a file on an ISO 9660 disc by its folder path: [byte offset, size], or null.
async function isoFind(disc, path) {
  const pvd = await disc.read(16 * 2048, 2048)
  if (String.fromCharCode(...pvd.subarray(1, 6)) !== 'CD001') return null
  let dv = new DataView(pvd.buffer)
  let lba = dv.getUint32(156 + 2, true), size = dv.getUint32(156 + 10, true)
  for (const want of path) {
    const dir = await disc.read(lba * 2048, Math.min(size, 1 << 20))
    dv = new DataView(dir.buffer)
    let found = false
    for (let p = 0; p + 33 < dir.length;) {
      const len = dir[p]
      if (!len) { p = (Math.floor(p / 2048) + 1) * 2048; continue }
      const name = String.fromCharCode(...dir.subarray(p + 33, p + 33 + dir[p + 32])).replace(/;\d+$/, '')
      if (name.toUpperCase() === want) {
        lba = dv.getUint32(p + 2, true); size = dv.getUint32(p + 10, true); found = true
        break
      }
      p += len
    }
    if (!found) return null
  }
  return [lba * 2048, size]
}

// PARAM.SFO: a key table and a data table; strings are UTF-8, 0x0404 entries are 32-bit numbers.
function parseSfo(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  if (b.length < 20 || dv.getUint32(0, true) !== 0x46535000) return {}
  const keys = dv.getUint32(8, true), data = dv.getUint32(12, true), n = dv.getUint32(16, true)
  const str = (o, len) => new TextDecoder().decode(b.subarray(o, o + len)).replace(/\0[\s\S]*$/, '')
  const out = {}
  for (let i = 0; i < n; i++) {
    const e = 20 + i * 16
    const key = str(keys + dv.getUint16(e, true), 64)
    const fmt = dv.getUint16(e + 2, true), len = dv.getUint32(e + 4, true), off = data + dv.getUint32(e + 12, true)
    out[key] = fmt === 0x0404 ? dv.getUint32(off, true) : str(off, len)
  }
  return out
}

async function gameInfo(file, path) {
  if (/EBOOT\.PBP$/i.test(path)) {
    // PBP header: magic, version, then the offsets of PARAM.SFO, ICON0, ICON1, PIC0, PIC1, SND0, PSP, PSAR.
    const h = new DataView(await file.slice(0, 40).arrayBuffer())
    if (h.getUint32(0, true) !== 0x50425000) return {}
    const part = (i) => [h.getUint32(8 + i * 4, true), h.getUint32(12 + i * 4, true) - h.getUint32(8 + i * 4, true)]
    const [so, sl] = part(0), [io, il] = part(1), [po, pl] = part(4)
    const sfo = parseSfo(new Uint8Array(await file.slice(so, so + sl).arrayBuffer()))
    return { sfo, icon: il > 0 ? file.slice(io, io + il) : null, pic: pl > 0 ? file.slice(po, po + pl) : null }
  }
  if (/\.chd$/i.test(path)) return {}
  const disc = await discReader(file)
  const find = (name) => isoFind(disc, ['PSP_GAME', name])
  const sfoAt = await find('PARAM.SFO')
  if (!sfoAt) return {}
  const sfo = parseSfo(await disc.read(...sfoAt))
  const iconAt = await find('ICON0.PNG'), picAt = await find('PIC1.PNG')
  return { sfo, icon: iconAt && await disc.blob(...iconAt), pic: picAt && await disc.blob(...picAt) }
}
