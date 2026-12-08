// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// bochs-worker.js: the Bochs wasm engine of the NitroOS browser demo, in a dedicated Worker (started by js/adapter-bochs.js).
//
// Messages from the adapter:
//   init { script, wasm (ArrayBuffer), files: [{ fs, buf }], pack (state container, optional), packDir,
//          disk: { base, size, piece, zero: [indices], cacheMB, sab (optional: the page serves the pieces) }, args, serial }
//   (to the adapter, with disk.sab: piece { i } = "fetch piece i and answer in the shared buffer")
//   pause / resume
// Messages to the adapter: mem { buffer, hdr, q, keys, net, restoreMs }, netwake, serial { text }, error { message }, log { text }.
//
// The disk is a piece directory (N.bin.gz of 256 KiB, written by emulator/tools/mkpieces.py): a MEMFS file whose reads fetch the pieces
// with synchronous requests (a disk read in Bochs is synchronous) and inflate them in the wasm module (nitro_gunzip); zero pieces
// (from pieces-v3.json) are never fetched. A small LRU keeps recent pieces. Writes of the guest go to Bochs' volatile redolog.
'use strict';
var Module = null;   // var: bochs.js (importScripts, same global scope) declares "var Module" itself
const post = (m, t) => postMessage(m, t || []);

function pieceDisk(FS, dir, name, d) {
  const P = d.piece, size = d.size, zero = new Set(d.zero || []), cap = Math.max(8, Math.floor((d.cacheMB || 96) * 1048576 / P));
  const cache = new Map();           // index -> Uint8Array (insertion order = LRU order)
  let inPtr = 0, inCap = 0, outPtr = 0;
  const stats = { fetched: 0, fetchedBytes: 0, hits: 0, zero: 0, ms: 0 };
  // d.sab (the site adapter): the page fetches the piece (its own fetch path: the browser's disk-piece cache, the prefetch, the
  // "waiting for the network" marker) and answers through shared memory; this worker blocks until then (a disk read in Bochs is
  // synchronous). Layout: Int32 [0] state (0 asked, 1 answered), [1] length, [2] HTTP status (or -1 network error); bytes from 16.
  const ctl = d.sab ? new Int32Array(d.sab, 0, 4) : null, data = d.sab ? new Uint8Array(d.sab, 16) : null;
  function viaPage(i) {
    Atomics.store(ctl, 0, 0); post({ type: 'piece', i });
    const t = performance.now();
    while (Atomics.wait(ctl, 0, 0, 20000) === 'timed-out') {
      if (performance.now() - t > 300000) { post({ type: 'error', code: 'download', reason: 'network', message: 'disk piece ' + i + ': no answer for 5 min' }); throw new Error('disk piece ' + i + ': no answer'); }
    }
    if (ctl[2] === -3) throw new FS.ErrnoError(29);   // EIO: a damaged piece (the page has told the user); the read fails, Bochs goes on
    if (ctl[2] !== 200) { post({ type: 'error', code: 'download', reason: 'network', message: 'Could not download disk piece ' + i + (ctl[2] > 0 ? ' (HTTP ' + ctl[2] + ')' : ' (network)') }); throw new Error('disk piece ' + i + ': ' + ctl[2]); }
    return data.slice(0, ctl[1]);
  }
  function piece(i) {
    let b = cache.get(i);
    if (b) { cache.delete(i); cache.set(i, b); stats.hits++; return b; }
    if (zero.has(i)) { stats.zero++; return null; }
    const t = performance.now();
    let gz;
    if (ctl) gz = viaPage(i);
    else {
      const x = new XMLHttpRequest();
      x.open('GET', d.base + i + '.bin.gz', false); x.responseType = 'arraybuffer'; x.send();
      if (x.status !== 200) throw new Error('disk piece ' + i + ': HTTP ' + x.status);
      gz = new Uint8Array(x.response);
    }
    if (gz.length > inCap) { if (inPtr) Module._free(inPtr); inCap = gz.length * 2; inPtr = Module._malloc(inCap); }
    if (!outPtr) outPtr = Module._malloc(P);
    Module.HEAPU8.set(gz, inPtr);
    const n = Module._nitro_gunzip(inPtr, gz.length, outPtr, P);
    if (n !== P) throw new Error('disk piece ' + i + ': inflate gave ' + n);
    b = Module.HEAPU8.slice(outPtr, outPtr + P);
    cache.set(i, b); if (cache.size > cap) cache.delete(cache.keys().next().value);
    stats.fetched++; stats.fetchedBytes += gz.length; stats.ms += performance.now() - t;
    return b;
  }
  const node = FS.createFile(dir, name, {}, true, true);   // writable mode bits only: Bochs may open it read-write
  Object.defineProperty(node, 'usedBytes', { get: () => size });
  node.contents = null;
  const ops = Object.assign({}, node.stream_ops);
  ops.read = (stream, buffer, offset, length, position) => {
    if (position >= size) return 0;
    const n = Math.min(length, size - position);
    let done = 0;
    while (done < n) {
      const pos = position + done, i = Math.floor(pos / P), at = pos - i * P, k = Math.min(n - done, P - at), b = piece(i);
      if (b) buffer.set(b.subarray(at, at + k), offset + done); else buffer.fill(0, offset + done, offset + done + k);
      done += k;
    }
    return n;
  };
  ops.write = () => { throw new FS.ErrnoError(30); };   // EROFS: the base image is read-only (Bochs writes to its redolog)
  node.stream_ops = ops;
  return stats;
}

// The saved state as ONE container (tools/bxpack.py; the site ships it zstd-compressed, the adapter unpacks and checks it):
// "NBXSTAT1", u32 LE length of a JSON index, the index { files: [{ name, size, ext: [[fileOffset, length, dataOffset], ...]] },
// then the data. Only non-zero 4 KiB runs are stored. Small files become ordinary files (views into the container, no copy).
// Guest RAM (memory.ram, 512 MB) becomes a read-only file whose reads give the stored runs and zeros elsewhere: it is never
// expanded in memory; the restore (patch 0012) leaves the zero blocks unbacked.
function unpackState(FS, buf, dir) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  if (new TextDecoder().decode(u8.subarray(0, 8)) !== 'NBXSTAT1') throw new Error('saved state: not a state container');
  const L = dv.getUint32(8, true), idx = JSON.parse(new TextDecoder().decode(u8.subarray(12, 12 + L))), D = 12 + L, names = [];
  FS.mkdirTree(dir);
  for (const f of idx.files) {
    const p = dir + '/' + f.name; names.push(p);
    if (f.size < (4 << 20) || f.name.endsWith('.image')) {      // small files and the disk's redolog (Bochs writes to it): a real file
      let a;
      if (f.ext.length === 1 && f.ext[0][0] === 0 && f.ext[0][1] === f.size) a = u8.subarray(D + f.ext[0][2], D + f.ext[0][2] + f.size);
      else { a = new Uint8Array(f.size); for (const [o, n, s] of f.ext) a.set(u8.subarray(D + s, D + s + n), o); }
      FS.writeFile(p, a, { canOwn: !f.name.endsWith('.image') });   // the redolog is copied (it grows), the rest is a view
      continue;
    }
    const ext = f.ext, size = f.size, node = FS.createFile(dir, f.name, {}, true, false);
    Object.defineProperty(node, 'usedBytes', { get: () => size });
    node.contents = null;
    const ops = Object.assign({}, node.stream_ops);
    ops.read = (stream, buffer, offset, length, position) => {
      if (position >= size) return 0;
      const n = Math.min(length, size - position), end = position + n;
      buffer.fill(0, offset, offset + n);
      let lo = 0, hi = ext.length;                                // first run that ends after position
      while (lo < hi) { const mid = (lo + hi) >> 1; if (ext[mid][0] + ext[mid][1] <= position) lo = mid + 1; else hi = mid; }
      for (let k = lo; k < ext.length && ext[k][0] < end; k++) {
        const a = Math.max(position, ext[k][0]), b = Math.min(end, ext[k][0] + ext[k][1]);
        buffer.set(u8.subarray(D + ext[k][2] + (a - ext[k][0]), D + ext[k][2] + (b - ext[k][0])), offset + (a - position));
      }
      return n;
    };
    ops.write = () => { throw new FS.ErrnoError(30); };
    node.stream_ops = ops;
  }
  return names;
}

onmessage = (e) => {
  const m = e.data;
  if (m.type === 'pause') { if (Module) Module.nitroPaused = true; return; }
  if (m.type === 'resume') {
    if (!Module) return;
    Module.nitroPaused = false;
    if (Module._nitro_clock_resume) Module._nitro_clock_resume();
    if (Module.nitroKick) Module.nitroKick();
    return;
  }
  if (m.type !== 'init') return;
  const T0 = performance.now();
  self.Module = Module = {
    wasmBinary: m.wasm,
    locateFile: (p) => { try { return new URL(p, m.script).href; } catch (x) { return p; } },   // m.script may be a blob: URL
    print: (t) => post({ type: 'log', text: t }),
    printErr: (t) => post({ type: 'log', text: 'E ' + t }),
    onAbort: (w) => post({ type: 'error', message: 'The emulator aborted: ' + w }),
    onRuntimeInitialized() {
      const FS = Module.FS;
      try {
        for (const f of m.files) {
          const dir = f.fs.replace(/\/[^/]*$/, '');
          if (dir) FS.mkdirTree(dir);
          FS.writeFile(f.fs, new Uint8Array(f.buf));
        }
        m.files = null;
        if (m.pack) { m.dropAfterStart = (m.dropAfterStart || []).concat(unpackState(FS, m.pack, m.packDir || '/st')); m.pack = null; }
        FS.mkdirTree('/bx');
        Module.diskStats = pieceDisk(FS, '/bx', 'disk.raw', m.disk);
        const keys = {};
        for (const n of m.keyNames || []) keys[n] = Module.ccall('nitro_bxkey', 'number', ['string'], [n]);
        const t1 = performance.now();
        Module.callMain(m.args);                      // NITRO_YIELD build: returns once the machine is set up (restored)
        const restoreMs = performance.now() - t1;
        // the restored state is in the emulator now: drop the copy in the file system
        if (m.dropAfterStart) for (const p of m.dropAfterStart) { try { FS.unlink(p); } catch (x) {} }
        post({ type: 'mem', buffer: Module.wasmMemory.buffer, hdr: Module._nitro_fb_header(), q: Module._nitro_input_queue(), keys,
          net: Module._nitro_net_shared ? Module._nitro_net_shared() : 0, restoreMs, initMs: t1 - T0 });
        if (m.serial) {
          let off = 0;
          setInterval(() => { let d; try { d = FS.readFile(m.serial); } catch (x) { return; }
            if (d.length > off) { post({ type: 'serial', text: new TextDecoder().decode(d.subarray(off)), at: Date.now() }); off = d.length; } }, 250);
        }
        setInterval(() => post({ type: 'diskstats', stats: Object.assign({ heapMB: Math.round(Module.wasmMemory.buffer.byteLength / 1048576) }, Module.diskStats) }), 5000);
      } catch (err) { const s = String((err && err.message) || err); post({ type: 'error', message: s, code: /memory|allocat|RangeError/i.test(s) ? 'oom' : 'emulator' }); }
    },
  };
  importScripts(m.script);
};
