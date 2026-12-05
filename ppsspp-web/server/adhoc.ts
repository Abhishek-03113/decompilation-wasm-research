// SPDX-License-Identifier: GPL-2.0-or-later
// The ad hoc lobby ("adhocctl" or "pro ad hoc" server, TCP port 27312 in native PPSSPP) for browsers.
//
// A PSP finds other players nearby by Wi-Fi. PPSSPP replaces that with a server every player logs in
// to: it groups players by game and by the network ("group") a game creates, and tells each member
// who else is there. This is the same protocol as PPSSPP's built-in server (Core/HLE/proAdhocServer.cpp),
// spoken over a WebSocket that carries the TCP byte stream (see sock_impl_web.c in the WebAssembly build).
//
// Packets (packed, little endian), client to server:
//   PING 0 | LOGIN 1 mac[6] nickname[128] game[9] | CONNECT 2 group[8] | DISCONNECT 3 | SCAN 4 | CHAT 7 message[64]
// server to client:
//   CONNECT 2 nickname[128] mac[6] ip[4] | DISCONNECT 3 ip[4] | SCAN 4 group[8] bssid[6] | SCAN_COMPLETE 5
//   CONNECT_BSSID 6 bssid[6] | CHAT 7 message[64] nickname[128]

export interface Stream {
  send(data: Uint8Array): void
  close(): void
}

const OP = { PING: 0, LOGIN: 1, CONNECT: 2, DISCONNECT: 3, SCAN: 4, SCAN_COMPLETE: 5, CONNECT_BSSID: 6, CHAT: 7 } as const
const C2S_SIZE: Record<number, number> = { 0: 1, 1: 144, 2: 9, 3: 1, 4: 1, 7: 65 }

interface Player {
  stream: Stream
  mac: Uint8Array
  macKey: string
  name: Uint8Array      // 128 bytes, NUL padded
  game: string          // e.g. ULUS10466
  ip: Uint8Array        // 10.mac[3].mac[4].mac[5]: what the browser build reports as its own address
  group: Group | null
  since: number
}

interface Group {
  game: string
  name: Uint8Array      // 8 bytes
  bssid: Uint8Array
  players: Player[]     // newest first, as PPSSPP's server keeps them
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join(':')
const cstr = (b: Uint8Array) => new TextDecoder().decode(b.subarray(0, b.indexOf(0) < 0 ? b.length : b.indexOf(0)))
const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i])

function packet(op: number, ...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(1 + parts.reduce((n, p) => n + p.length, 0))
  out[0] = op
  let o = 1
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

export class AdhocLobby {
  private players = new Map<Stream, Player>()
  private groups = new Map<string, Group>()    // key: game + '/' + group name
  private buffers = new Map<Stream, Uint8Array>()
  log: (line: string) => void = () => {}

  open(stream: Stream) {
    this.buffers.set(stream, new Uint8Array(0))
  }

  data(stream: Stream, chunk: Uint8Array) {
    const prev = this.buffers.get(stream)
    if (!prev) return
    let buf = new Uint8Array(prev.length + chunk.length)
    buf.set(prev)
    buf.set(chunk, prev.length)
    while (buf.length) {
      const size = C2S_SIZE[buf[0]]
      if (!size) { this.log(`adhoc: unknown opcode ${buf[0]}, dropping the connection`); stream.close(); return }
      if (buf.length < size) break
      this.handle(stream, buf.subarray(0, size))
      if (!this.buffers.has(stream)) return   // logged out while handling
      buf = buf.slice(size)
    }
    this.buffers.set(stream, buf)
  }

  close(stream: Stream) {
    this.buffers.delete(stream)
    const p = this.players.get(stream)
    if (!p) return
    this.leave(p)
    this.players.delete(stream)
    this.log(`adhoc: ${cstr(p.name)} (${p.macKey}) left`)
  }

  private handle(stream: Stream, pkt: Uint8Array) {
    const op = pkt[0]
    const p = this.players.get(stream)
    if (op === OP.LOGIN) {
      if (p) return
      const mac = pkt.slice(1, 7), name = pkt.slice(7, 135), game = cstr(pkt.slice(135, 144))
      if (!/^[A-Z0-9]{9}$/.test(game) || mac.every((x) => x === 0)) { this.log('adhoc: bad login'); stream.close(); return }
      const macKey = hex(mac)
      // The same MAC logged in twice (a reconnect): the older session goes.
      for (const other of this.players.values()) if (other.macKey === macKey) other.stream.close()
      const ip = new Uint8Array([10, mac[3], mac[4], mac[5]])
      this.players.set(stream, { stream, mac, macKey, name, game, ip, group: null, since: Date.now() })
      this.log(`adhoc: ${cstr(name)} (${macKey}) logged in playing ${game}`)
      return
    }
    if (!p) { stream.close(); return }   // everything else needs a login first
    switch (op) {
      case OP.PING: break
      case OP.CONNECT: this.join(p, pkt.slice(1, 9)); break
      case OP.DISCONNECT: this.leave(p); break
      case OP.SCAN: this.scan(p); break
      case OP.CHAT: this.chat(p, pkt.slice(1, 65)); break
    }
  }

  private join(p: Player, name: Uint8Array) {
    const valid = Array.from(name).every((c, i) => c === 0 ? name.subarray(i).every((z) => z === 0) : /[A-Za-z0-9]/.test(String.fromCharCode(c)))
    if (!valid || p.group) { this.log(`adhoc: ${cstr(p.name)} tried to join "${cstr(name)}"${p.group ? ' while already in a group' : ''}`); p.stream.close(); return }
    const key = p.game + '/' + cstr(name)
    let g = this.groups.get(key)
    if (!g) {
      const bssid = crypto.getRandomValues(new Uint8Array(6))
      bssid[0] = (bssid[0] & 0xfc) | 0x02   // locally administered, unicast
      g = { game: p.game, name, bssid, players: [] }
      this.groups.set(key, g)
    }
    for (const peer of g.players) {
      peer.stream.send(packet(OP.CONNECT, p.name, p.mac, p.ip))
      p.stream.send(packet(OP.CONNECT, peer.name, peer.mac, peer.ip))
    }
    g.players.unshift(p)
    p.group = g
    p.stream.send(packet(OP.CONNECT_BSSID, g.bssid))
    this.log(`adhoc: ${cstr(p.name)} joined ${p.game} group ${cstr(name)} (${g.players.length} player${g.players.length === 1 ? '' : 's'})`)
  }

  private leave(p: Player) {
    const g = p.group
    if (!g) return
    g.players = g.players.filter((x) => x !== p)
    p.group = null
    for (const peer of g.players) peer.stream.send(packet(OP.DISCONNECT, p.ip))
    if (!g.players.length) this.groups.delete(g.game + '/' + cstr(g.name))
  }

  private scan(p: Player) {
    if (p.group) { p.stream.close(); return }
    for (const g of this.groups.values()) if (g.game === p.game) p.stream.send(packet(OP.SCAN, g.name, g.bssid))
    p.stream.send(packet(OP.SCAN_COMPLETE))
  }

  private chat(p: Player, message: Uint8Array) {
    if (!p.group) return
    message[63] = 0
    for (const peer of p.group.players) if (peer !== p) peer.stream.send(packet(OP.CHAT, message, p.name))
  }

  // Who's online, for the pages (GET /adhoc/status). Nicknames and games only: no addresses.
  status() {
    const games = new Map<string, { id: string; players: number; groups: { name: string; players: string[] }[]; lobby: string[] }>()
    const game = (id: string) => {
      let g = games.get(id)
      if (!g) games.set(id, g = { id, players: 0, groups: [], lobby: [] })
      return g
    }
    for (const p of this.players.values()) {
      const g = game(p.game)
      g.players++
      if (!p.group) g.lobby.push(cstr(p.name))
    }
    for (const grp of this.groups.values()) {
      game(grp.game).groups.push({ name: cstr(grp.name), players: grp.players.map((x) => cstr(x.name)) })
    }
    return { players: this.players.size, games: [...games.values()].sort((a, b) => b.players - a.players) }
  }
}

export { sameBytes }
