// SPDX-License-Identifier: GPL-3.0-only
// The ad hoc packet relay for browsers: a TypeScript implementation of the aemu_postoffice protocol
// (https://github.com/Kethen/aemu_postoffice, GPL-3.0-only; see LICENSE-GPL-3.0.txt next to this file).
//
// Browsers can't open UDP or TCP sockets, so players can't send each other packets directly. In
// PPSSPP's relay mode every ad hoc socket is instead a stream to this server (TCP port 27313 in
// native PPSSPP, here a WebSocket carrying the same bytes, opened by sock_impl_web.c), and the server
// passes the packets on.
//
// Every stream opens with an init packet (24 bytes, little endian, packed):
//   int32 type | src mac[8] (6 used) | uint16 sport | dst mac[8] | uint16 dport
// type 0 / 4  PDP (datagrams): then [mac[8] port u16 size u32][data] both ways; the server rewrites
//             the address from destination to sender when forwarding.
// type 1      PTP listen: the server sends [mac[8] port u16] for every connection request.
// type 2      PTP connect to dst: the listener is told; once it accepts, the server sends
//             [mac[8] port u16] of the listener and from then on just pipes bytes.
// type 3      PTP accept (src = listener, dst = the connecting player): the same ack, then piping.

export interface Stream {
  send(data: Uint8Array): void
  close(): void
}

const INIT_SIZE = 24
const PDP_HEADER = 14
const PDP_MAX = 10 * 1024
const PTP_CONNECT_TIMEOUT_MS = 30_000

type Kind = 'init' | 'pdp' | 'listen' | 'connect' | 'accept' | 'pipe'

interface Conn {
  stream: Stream
  kind: Kind
  buf: Uint8Array
  key: string             // own mac:port
  dstKey: string
  mac: Uint8Array
  port: number
  peer: Conn | null       // the other end of a PTP pipe
  timer: ReturnType<typeof setTimeout> | null
}

const macHex = (b: Uint8Array) => Array.from(b.subarray(0, 6), (x) => x.toString(16).padStart(2, '0')).join(':')
const keyOf = (mac: Uint8Array, port: number) => macHex(mac) + '/' + port

function addr(mac: Uint8Array, port: number): Uint8Array {
  const out = new Uint8Array(10)
  out.set(mac.subarray(0, 6))
  new DataView(out.buffer).setUint16(8, port, true)
  return out
}

export class PostOffice {
  private conns = new Map<Stream, Conn>()
  private pdp = new Map<string, Conn>()
  private listeners = new Map<string, Conn>()
  private pending = new Map<string, Conn>()   // "connector->listener" waiting for an accept
  log: (line: string) => void = () => {}
  packets = 0
  bytes = 0

  open(stream: Stream) {
    this.conns.set(stream, { stream, kind: 'init', buf: new Uint8Array(0), key: '', dstKey: '', mac: new Uint8Array(6), port: 0, peer: null, timer: null })
  }

  data(stream: Stream, chunk: Uint8Array) {
    const c = this.conns.get(stream)
    if (!c) return
    this.bytes += chunk.length
    if (c.kind === 'pipe') { c.peer?.stream.send(chunk); return }
    const buf = new Uint8Array(c.buf.length + chunk.length)
    buf.set(c.buf)
    buf.set(chunk, c.buf.length)
    c.buf = buf
    if (c.kind === 'init') {
      if (c.buf.length < INIT_SIZE) return
      const init = c.buf.slice(0, INIT_SIZE)
      c.buf = c.buf.slice(INIT_SIZE)
      if (!this.init(c, init)) return
    }
    if (c.kind === 'pdp') this.pumpPdp(c)
    else if (c.kind === 'pipe' && c.buf.length) { c.peer?.stream.send(c.buf); c.buf = new Uint8Array(0) }
    else if (c.kind === 'listen') c.buf = new Uint8Array(0)   // listeners don't talk
  }

  close(stream: Stream) {
    const c = this.conns.get(stream)
    if (!c) return
    this.conns.delete(stream)
    if (c.timer) clearTimeout(c.timer)
    if (c.kind === 'pdp' && this.pdp.get(c.key) === c) this.pdp.delete(c.key)
    if (c.kind === 'listen' && this.listeners.get(c.key) === c) this.listeners.delete(c.key)
    if (c.kind === 'connect') this.pending.delete(c.key + '>' + c.dstKey)
    if (c.peer) { const p = c.peer; c.peer = null; p.peer = null; p.stream.close() }
  }

  private init(c: Conn, init: Uint8Array): boolean {
    const v = new DataView(init.buffer, init.byteOffset, init.length)
    const type = v.getInt32(0, true)
    const src = init.slice(4, 10), sport = v.getUint16(12, true)
    const dst = init.slice(14, 20), dport = v.getUint16(22, true)
    c.mac = src
    c.port = sport
    c.key = keyOf(src, sport)
    c.dstKey = keyOf(dst, dport)
    switch (type) {
      case 0: case 4: {
        const old = this.pdp.get(c.key)
        if (old && old !== c) old.stream.close()
        this.pdp.set(c.key, c)
        c.kind = 'pdp'
        return true
      }
      case 1: {
        const old = this.listeners.get(c.key)
        if (old && old !== c) old.stream.close()
        this.listeners.set(c.key, c)
        c.kind = 'listen'
        return true
      }
      case 2: {
        const listener = this.listeners.get(c.dstKey)
        if (!listener) { c.stream.close(); return false }
        c.kind = 'connect'
        this.pending.set(c.key + '>' + c.dstKey, c)
        c.timer = setTimeout(() => c.stream.close(), PTP_CONNECT_TIMEOUT_MS)
        listener.stream.send(addr(src, sport))
        return true
      }
      case 3: {
        // src is the listener, dst the player who connected.
        const connector = this.pending.get(c.dstKey + '>' + c.key)
        if (!connector) { c.stream.close(); return false }
        this.pending.delete(c.dstKey + '>' + c.key)
        if (connector.timer) { clearTimeout(connector.timer); connector.timer = null }
        c.stream.send(addr(connector.mac, connector.port))
        connector.stream.send(addr(src, sport))
        c.kind = connector.kind = 'pipe'
        c.peer = connector
        connector.peer = c
        if (connector.buf.length) { c.stream.send(connector.buf); connector.buf = new Uint8Array(0) }
        return true
      }
    }
    this.log(`relay: unknown init type ${type}`)
    c.stream.close()
    return false
  }

  // Forwards complete PDP packets: [dst mac[8] dport u16 size u32][data] -> [src mac[8] sport u16 size u32][data].
  private pumpPdp(c: Conn) {
    let off = 0
    const b = c.buf
    while (b.length - off >= PDP_HEADER) {
      const v = new DataView(b.buffer, b.byteOffset + off, PDP_HEADER)
      const size = v.getUint32(10, true)
      if (size > PDP_MAX) { this.log('relay: oversized PDP packet'); c.stream.close(); return }
      if (b.length - off < PDP_HEADER + size) break
      const to = this.pdp.get(keyOf(b.subarray(off, off + 6), v.getUint16(8, true)))
      if (to) {
        const out = new Uint8Array(PDP_HEADER + size)
        out.set(addr(c.mac, c.port))
        new DataView(out.buffer).setUint32(10, size, true)
        out.set(b.subarray(off + PDP_HEADER, off + PDP_HEADER + size), PDP_HEADER)
        to.stream.send(out)
        this.packets++
      }
      off += PDP_HEADER + size
    }
    c.buf = off ? b.slice(off) : b
  }

  status() {
    return { streams: this.conns.size, pdpSockets: this.pdp.size, listeners: this.listeners.size, packets: this.packets, bytes: this.bytes }
  }
}
