// Checks the multiplayer servers (server/adhoc.ts, server/postoffice.ts) with two fake players over
// WebSockets: lobby login, rooms, scan, PDP datagrams, PTP connect / accept / piping.
//   bun start, then: bun tools/adhoc-protocol.ts [base URL, default ws://localhost:8080]
const root = (process.argv[2] || 'ws://localhost:8080').replace(/\/$/, '')
const base = root + '/adhoc/'
const open = (port: number) => new Promise<{ ws: WebSocket; got: Uint8Array[] }>((res, rej) => {
  const ws = new WebSocket(base + port); ws.binaryType = 'arraybuffer'; const got: Uint8Array[] = []
  ws.onmessage = (e) => got.push(new Uint8Array(e.data as ArrayBuffer)); ws.onopen = () => res({ ws, got }); ws.onerror = rej })
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const mac = (n: number) => new Uint8Array([2, 0, 0, 0, 0, n])
function login(m: Uint8Array, name: string) { const p = new Uint8Array(144); p[0] = 1; p.set(m, 1); p.set(new TextEncoder().encode(name), 7); p.set(new TextEncoder().encode('ULUS10466'), 135); return p }
const a = await open(27312), b = await open(27312)
a.ws.send(login(mac(1), 'Alice')); b.ws.send(login(mac(2), 'Bob'))
const g = new Uint8Array(9); g[0] = 2; g.set(new TextEncoder().encode('GRP1'), 1)
a.ws.send(g); await wait(100); b.ws.send(new Uint8Array([4])); await wait(100)
console.log('bob scan ops', b.got.map((x) => x[0]))
b.ws.send(g); await wait(150)
console.log('alice got', a.got.map((x) => [x[0], x.length]), 'bob got', b.got.map((x) => [x[0], x.length]))
console.log(await (await fetch(root.replace(/^ws/, 'http') + '/adhoc/status')).json())
// relay pdp
function init(type: number, src: Uint8Array, sp: number, dst = new Uint8Array(6), dp = 0) { const p = new Uint8Array(24); const v = new DataView(p.buffer); v.setInt32(0, type, true); p.set(src, 4); v.setUint16(12, sp, true); p.set(dst, 14); v.setUint16(22, dp, true); return p }
const pa = await open(27313), pb = await open(27313)
pa.ws.send(init(0, mac(1), 100)); pb.ws.send(init(0, mac(2), 100)); await wait(50)
const pk = new Uint8Array(14 + 3); pk.set(mac(2)); new DataView(pk.buffer).setUint16(8, 100, true); new DataView(pk.buffer).setUint32(10, 3, true); pk.set([7, 8, 9], 14)
pa.ws.send(pk.slice(0, 5)); pa.ws.send(pk.slice(5)); await wait(100)
console.log('pdp to bob', pb.got.map((x) => Array.from(x)))
// ptp
const L = await open(27313); L.ws.send(init(1, mac(1), 200)); await wait(50)
const C = await open(27313); C.ws.send(init(2, mac(2), 300, mac(1), 200)); await wait(100)
console.log('listener got', L.got.map((x) => Array.from(x)))
const A = await open(27313); A.ws.send(init(3, mac(1), 200, mac(2), 300)); await wait(100)
console.log('accept ack', A.got.map((x) => Array.from(x)), 'connect ack', C.got.map((x) => Array.from(x)))
C.ws.send(new Uint8Array([1, 2, 3])); await wait(100); console.log('piped', A.got.slice(1).map((x) => Array.from(x)))
const check = (name: string, ok: boolean) => { console.log((ok ? 'ok   ' : 'FAIL ') + name); if (!ok) process.exitCode = 1 }
check('scan lists the open room, then completes', b.got[0]?.[0] === 4 && b.got[1]?.[0] === 5)
check('both players are told about each other', a.got.some((x) => x[0] === 2 && x.length === 139) && b.got.some((x) => x[0] === 2 && x.length === 139))
check('joining sends the room BSSID', a.got.some((x) => x[0] === 6) && b.got.some((x) => x[0] === 6))
check('a PDP packet arrives from the sender\'s address', pb.got.length === 1 && pb.got[0][5] === 1 && pb.got[0].slice(14).join() === '7,8,9')
check('the listener hears about the connection', L.got[0]?.length === 10 && L.got[0][5] === 2)
check('accept and connect are both acknowledged', A.got[0]?.[5] === 2 && C.got[0]?.[5] === 1)
check('PTP data is piped through', A.got[1]?.join() === '1,2,3')
setTimeout(() => process.exit(), 50)
