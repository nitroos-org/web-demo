// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// test-tls.mjs CA.json
// Checks net/nitrotls.js against a real TLS client: Node's own tls module connects to a Session of the page's in-page TLS server over an
// in-memory pipe, trusting only the demo CA from CA.json (made by tools/make-demo-ca.sh), and exchanges data in both directions.
// Prints PASS/FAIL lines; exit code 0 = all passed. No network is used.
import { createRequire } from 'node:module';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import net from 'node:net';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const NT = createRequire(import.meta.url)(path.join(here, 'nitrotls.js'));
const ca = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const caPem = '-----BEGIN CERTIFICATE-----\n' + ca.cert.match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n';
let fail = 0;
const ok = (name, cond, extra) => { console.log((cond ? 'PASS ' : 'FAIL ') + name + (extra ? '  [' + extra + ']' : '')); if (!cond) fail++; };

async function run(host) {
  const au = new NT.Authority({ cert: ca.cert, key: ca.key });
  await au.init();
  let sess;
  const gotFromClient = [];
  // the "wire": client writes go into the Session, the Session's output goes to the client
  const client = new Duplex({ read() {}, write(chunk, enc, cb) { sess.input(new Uint8Array(chunk)); cb(); } });
  sess = new NT.Session(au, {
    send: d => client.push(Buffer.from(d)),
    data: d => { gotFromClient.push(Buffer.from(d)); sess.write(Buffer.from('pong:' + Buffer.concat(gotFromClient).toString())); },
    close: () => client.push(null),
    hostFor: () => host,
  });
  const sock = tls.connect({ socket: client, servername: net.isIP(host) ? undefined : host, ca: caPem, checkServerIdentity: (h, cert) => tls.checkServerIdentity(host, cert) });
  return new Promise(res => {
    const out = []; let err = null;
    sock.on('secureConnect', () => { sock.write('ping'); });
    sock.on('data', d => { out.push(d); sock.end(); });
    sock.on('error', e => { err = e; res({ err }); });
    sock.on('close', () => res({ out: Buffer.concat(out).toString(), cipher: sock.getCipher && sock.getCipher(), protocol: sock.getProtocol && sock.getProtocol(), authorized: sock.authorized, err }));
    setTimeout(() => res({ err: new Error('timeout') }), 15000);
  });
}

const r1 = await run('example.org');
ok('handshake with a host name, certificate verified against the demo CA and the name', !r1.err && r1.authorized === true, r1.err ? String(r1.err.message) : r1.protocol + ' ' + (r1.cipher && r1.cipher.name));
ok('data goes both ways', r1.out === 'pong:ping', r1.out);
const r2 = await run('192.0.2.7');
ok('handshake for an IP address name (certificate verified against the demo CA)', !r2.err && r2.authorized === true, r2.err ? String(r2.err.message) : '');
// a client that does not trust the demo CA must be refused
const au3 = new NT.Authority({ cert: ca.cert, key: ca.key }); await au3.init();
let sess3;
const c3 = new Duplex({ read() {}, write(ch, e, cb) { sess3.input(new Uint8Array(ch)); cb(); } });
sess3 = new NT.Session(au3, { send: d => c3.push(Buffer.from(d)), data: () => {}, close: () => c3.push(null), hostFor: () => 'example.org' });
const r3 = await new Promise(res => { const s = tls.connect({ socket: c3, servername: 'example.org' }); s.on('secureConnect', () => res('connected')); s.on('error', e => res('refused: ' + e.code)); setTimeout(() => res('timeout'), 15000); });
ok('a client with the system trust store (without the demo CA) refuses it', /^refused/.test(r3), r3);
console.log(fail ? 'RESULT: failures' : 'RESULT: all checks passed');
process.exit(fail ? 1 : 0);
