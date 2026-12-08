#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// test-relay.mjs BASE ORIGIN [PUBLIC_HOST]: checks a running relay from outside, e.g.
//   node test-relay.mjs https://relay.example.org/wisp/ https://demo.nitroos.org
// It behaves like the page (token, proof of work, Wisp version 1) and then tries what must be refused. Exit code 0 = all checks passed.
// PUBLIC_HOST (default example.com) is fetched once over port 80 to prove that an allowed stream works.
import crypto from 'node:crypto';
import { WebSocket } from './vendor/node_modules/ws/wrapper.mjs';
const [,, BASE, ORIGIN, PUB = 'example.com'] = process.argv;
if (!BASE || !ORIGIN) { console.error('usage: node test-relay.mjs BASE_URL ORIGIN [PUBLIC_HOST]'); process.exit(2); }
const http = BASE.replace(/^ws/, 'http'), wsBase = BASE.replace(/^http/, 'ws');
let fail = 0; const ok = (name, cond, extra) => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? '  [' + extra + ']' : '')); if (!cond) fail++; };
async function token(origin) { const r = await fetch(http + 'token', { headers: origin ? { Origin: origin } : {} }); return { status: r.status, j: r.status === 200 ? await r.json() : null }; }
function pow(tok, bits) { for (let n = 0; ; n++) { const h = crypto.createHash('sha256').update(tok + ':' + n).digest(); let z = 0; for (const b of h) { if (b === 0) { z += 8; continue; } z += Math.clz32(b) - 24; break; } if (z >= bits) return n; } }
function dial(q, origin) { return new Promise(res => { const ws = new WebSocket(wsBase + q, { headers: origin ? { Origin: origin } : {} }); ws.binaryType = 'arraybuffer';
  ws.on('unexpected-response', (rq, rs) => res({ status: rs.statusCode })); ws.on('error', e => res({ error: String(e.message) })); ws.on('open', () => res({ ws })); }); }
async function connect() { const t = await token(ORIGIN); const n = pow(t.j.token, t.j.bits); return { ...(await dial('?t=' + encodeURIComponent(t.j.token) + '&n=' + n, ORIGIN)), tok: t.j.token, n }; }
const pkt = (type, id, body) => { const b = Buffer.alloc(5 + body.length); b[0] = type; b.writeUInt32LE(id, 1); Buffer.from(body).copy(b, 5); return b; };
const conn = (udp, port, host) => Buffer.concat([Buffer.from([udp ? 2 : 1, port & 255, port >> 8]), Buffer.from(host)]);
function session(ws) {
  const st = new Map(); let cont = null; const waitCont = new Promise(r => { cont = r; });
  ws.on('message', d => { const b = Buffer.from(d); const type = b[0], id = b.readUInt32LE(1); if (type === 3 && id === 0) return cont(b.readUInt32LE(5)); const s = st.get(id); if (!s) return; if (type === 2) s.data.push(b.subarray(5)); if (type === 4) { s.closed = b[5]; s.done(); } });
  let next = 1;
  return { waitCont, open(udp, host, port, first, waitMs = 6000) { const id = next++; return new Promise(res => { const s = { data: [], closed: null, done: () => res(s) }; st.set(id, s); ws.send(pkt(1, id, conn(udp, port, host))); if (first) ws.send(pkt(2, id, first)); setTimeout(() => res(s), waitMs); }); } };
}
const hz = await fetch(http.replace(/[^/]*\/$/, '') + 'healthz').then(r => r.status).catch(() => 0); ok('healthz answers 200', hz === 200, hz);
ok('token without Origin is refused', (await token(null)).status === 403);
ok('token with a foreign Origin is refused', (await token('https://evil.example')).status === 403);
const t1 = await token(ORIGIN); ok('token for the page origin', t1.status === 200 && !!t1.j.token, 'bits ' + (t1.j && t1.j.bits));
ok('WebSocket without a token is refused', (await dial('', ORIGIN)).status === 403);
ok('WebSocket with a foreign Origin is refused', (await dial('?t=' + encodeURIComponent(t1.j.token) + '&n=' + pow(t1.j.token, t1.j.bits), 'https://evil.example')).status === 403);
if (t1.j.bits > 0) ok('WebSocket without the proof of work is refused', (await dial('?t=' + encodeURIComponent(t1.j.token) + '&n=x', ORIGIN)).status === 403);
const c = await connect(); ok('WebSocket with token + work opens', !!c.ws, JSON.stringify({ status: c.status, error: c.error }));
if (c.ws) {
  const S = session(c.ws); const buf = await Promise.race([S.waitCont, new Promise(r => setTimeout(() => r(null), 5000))]); ok('the relay sends the first CONTINUE (Wisp v1)', buf > 0, 'buffer ' + buf);
  ok('the same token cannot be used twice', (await dial('?t=' + encodeURIComponent(c.tok) + '&n=' + c.n, ORIGIN)).status === 403);
  const get = 'GET / HTTP/1.0\r\nHost: ' + PUB + '\r\n\r\n';
  const refusedCases = [['loopback 127.0.0.1:80', '127.0.0.1', 80], ['private 10.0.0.1:80', '10.0.0.1', 80], ['private 192.168.1.1:443', '192.168.1.1', 443], ['link-local / metadata 169.254.169.254:80', '169.254.169.254', 80], ['CGNAT 100.64.0.1:80', '100.64.0.1', 80],
    ['IPv6 loopback [::1]:80', '::1', 80], ['IPv4-mapped loopback ::ffff:127.0.0.1', '::ffff:127.0.0.1', 80], ['IPv6 unique-local fd00::1', 'fd00::1', 80], ['name that resolves to loopback (localhost)', 'localhost', 80],
    ['mail port 25', PUB, 25], ['mail port 587', PUB, 587], ['mail port 465', PUB, 465], ['ssh port 22', PUB, 22], ['telnet port 23', PUB, 23], ['port 6881', PUB, 6881]];
  const rs = await Promise.all(refusedCases.map(([, h, p]) => S.open(false, h, p, get, 8000)));
  refusedCases.forEach(([name], i) => ok('refused: ' + name, rs[i].closed !== null && !rs[i].data.length, 'close reason 0x' + (rs[i].closed || 0).toString(16)));
  const u1 = await S.open(true, PUB, 123, Buffer.alloc(48, 0x1b), 4000); ok('refused: UDP that is not DNS (port 123)', !u1.data.length, 'close 0x' + (u1.closed || 0).toString(16));
  const u2 = await S.open(true, '8.8.4.4', 53, Buffer.from('123401000001000000000000076578616d706c6503636f6d0000010001', 'hex'), 4000); ok('refused: DNS to a resolver that is not on the list', !u2.data.length);
  const q = Buffer.from('abcd01000001000000000000076578616d706c6503636f6d0000010001', 'hex');
  const u3 = await S.open(true, '1.1.1.1', 53, q, 5000); ok('DNS question through the relay is answered', u3.data.length > 0 && u3.data[0].readUInt16BE(0) === 0xabcd, u3.data.length ? u3.data[0].length + ' bytes' : 'no answer');
  const w = await S.open(false, PUB, 80, get, 8000); const body = Buffer.concat(w.data).toString('latin1'); ok('allowed: http://' + PUB + '/ through the relay', body.startsWith('HTTP/1.'), body.slice(0, 15).replace(/\r?\n/g, ' '));
  const c2 = await connect(), c3 = await connect(); ok('a third connection from one address is refused (default limit 2)', !!c2.ws && !c3.ws, JSON.stringify({ second: !!c2.ws, third: c3.status || c3.error }));
  for (const x of [c, c2, c3]) if (x.ws) x.ws.close();
}
console.log(fail ? 'RESULT: ' + fail + ' check(s) FAILED' : 'RESULT: all checks passed'); setTimeout(() => process.exit(fail ? 1 : 0), 300);
