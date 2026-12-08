#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// serve.mjs DIR [PORT=8080] [HOST=127.0.0.1]
// A small static file server for trying the page locally. It sends the two headers that make the page "cross-origin isolated"
// (Cross-Origin-Opener-Policy: same-origin, Cross-Origin-Embedder-Policy: require-corp), which the emulator needs for shared memory.
// It supports Range requests and never sets Content-Encoding (the page unpacks .gz and .zst files itself). Not for production use:
// put a real web server in front of a real deployment and send the same two headers from it.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] || '.');
const port = Number(process.argv[3] || 8080), host = process.argv[4] || '127.0.0.1';
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm' };

http.createServer((req, res) => {
  const h = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin', 'Cache-Control': 'no-cache' };
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { res.writeHead(400, h); return res.end(); }
  if (p.endsWith('/')) p += 'index.html';
  const f = path.resolve(root, '.' + p);
  if (f !== root && !f.startsWith(root + path.sep)) { res.writeHead(403, h); return res.end('forbidden\n'); }
  fs.stat(f, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, h); return res.end('not found\n'); }
    const type = TYPES[path.extname(f)] || 'application/octet-stream';
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    let a = 0, b = st.size - 1, code = 200;
    if (m && (m[1] || m[2])) {
      if (m[1]) { a = Number(m[1]); if (m[2]) b = Math.min(b, Number(m[2])); } else { a = Math.max(0, st.size - Number(m[2])); }
      if (a > b) { res.writeHead(416, { ...h, 'Content-Range': 'bytes */' + st.size }); return res.end(); }
      code = 206; h['Content-Range'] = 'bytes ' + a + '-' + b + '/' + st.size;
    }
    res.writeHead(code, { ...h, 'Content-Type': type, 'Content-Length': b - a + 1, 'Accept-Ranges': 'bytes' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(f, { start: a, end: b }).pipe(res);
  });
}).listen(port, host, () => console.log('serving ' + root + ' on http://' + host + ':' + port + '/'));
