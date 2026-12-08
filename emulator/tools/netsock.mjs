// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// netsock.mjs PORT NITRONET_JS SECONDS : the demo page's own network core (net/nitronet64.js, NitroNet.Stack) answering a native Bochs guest over Bochs' "socket" network module: Bochs receives on
// UDP PORT and sends to PORT+1 (127.0.0.1). Used while a saved state is made, so the guest holds the same DHCP lease the page's
// stack gives (192.168.86.100, gateway .1). No relay, no fetch (local DNS only). Prints the stack's stats at the end.
// Usage: node netsock.mjs PORT path/to/net/nitronet64.js SECONDS
import dgram from 'node:dgram';
import { createRequire } from 'node:module';
const [,, PORT, NN_JS, SECS = '600'] = process.argv;
const NN = createRequire(import.meta.url)(NN_JS);
const sock = dgram.createSocket('udp4');
const stack = new NN.Stack({ dns: 'local', fetch: async () => { throw new Error('no network while the state is made'); },
  log: (s) => console.log(new Date().toISOString(), s),
  sendFrame: (f) => sock.send(Buffer.from(f), +PORT, '127.0.0.1') });
let rx = 0;
setInterval(() => console.log(new Date().toISOString(), 'frames-from-guest', rx, JSON.stringify(stack.stats)), 15000);
sock.on('message', (m) => { rx++; try { stack.input(new Uint8Array(m)); } catch (e) { console.log('input error', e.message); } });
sock.bind(+PORT + 1, '127.0.0.1', () => console.log('listening', +PORT + 1));
setTimeout(() => { console.log('stats', JSON.stringify(stack.stats), 'lease', stack.leaseAt); sock.close(); stack.stop && stack.stop(); process.exit(0); }, +SECS * 1000);
