// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Adapter for the emulator of the NitroOS browser demo: Bochs 3.1 compiled to WebAssembly (an
// interpreter; the emulator itself is LGPL-2.1-or-later, its patches are in emulator/patches). Interface: the page's adapter interface.
// This file = this engine part + a wrapper (disk prefetch with real progress, the start button, nitro:progress,
// the state manifest check, the watchdog, the page note) + the fzstd decoder (third party, MIT; see the marked block at the end).
//
// Bochs runs in a dedicated Worker (cfg.worker) whose wasm memory is a SharedArrayBuffer. This part reads the framebuffer (nogui
// "nitrofb" header: magic, width, height, pitch, counter, textmode, bpp, pixels offset) every animation frame and writes input
// events into the module's input ring (type 1 key, 2 absolute pointer, 4 wheel). The guest NIC (e1000, "nitro" back end) uses the
// ring layout js/nitronet64.js reads. Disk: the worker asks this page for each disk piece it needs (see piece service below), so
// the pieces travel through the page's fetch path like the QEMU engine's (browser cache of pieces, prefetch, "waiting" marker).
//
// config emulator section: adapter, worker, script (bochs.js), files [{ role, url, bytes, label, gunzip | zstd + raw_bytes +
// raw_sha256, fs | pack }] (role "wasm" = the module; pack: the saved-state container), disk_manifest, cache_mb, args (Bochs command
// line), drop_after_start, memory_mb, serial_file (tests only).
(function () {
  const N = (window.Nitro = window.Nitro || {});
  N.adapters = N.adapters || {};
  const KEY = {
    Escape: 'ESC', Space: 'SPACE', Quote: 'SINGLE_QUOTE', Comma: 'COMMA', Period: 'PERIOD', Slash: 'SLASH', Semicolon: 'SEMICOLON',
    Equal: 'EQUALS', BracketLeft: 'LEFT_BRACKET', Backslash: 'BACKSLASH', BracketRight: 'RIGHT_BRACKET', Minus: 'MINUS', Backquote: 'GRAVE',
    Backspace: 'BACKSPACE', Enter: 'ENTER', Tab: 'TAB', IntlBackslash: 'LEFT_BACKSLASH', PrintScreen: 'PRINT', ScrollLock: 'SCRL_LOCK',
    Pause: 'PAUSE', Insert: 'INSERT', Delete: 'DELETE', Home: 'HOME', End: 'END', PageUp: 'PAGE_UP', PageDown: 'PAGE_DOWN',
    NumpadAdd: 'KP_ADD', NumpadSubtract: 'KP_SUBTRACT', Numpad1: 'KP_END', Numpad2: 'KP_DOWN', Numpad3: 'KP_PAGE_DOWN', Numpad4: 'KP_LEFT',
    Numpad5: 'KP_5', Numpad6: 'KP_RIGHT', Numpad7: 'KP_HOME', Numpad8: 'KP_UP', Numpad9: 'KP_PAGE_UP', Numpad0: 'KP_INSERT',
    NumpadDecimal: 'KP_DELETE', NumpadEnter: 'KP_ENTER', NumpadMultiply: 'KP_MULTIPLY', NumpadDivide: 'KP_DIVIDE',
    ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT', MetaLeft: 'WIN_L', MetaRight: 'WIN_R', OSLeft: 'WIN_L',
    OSRight: 'WIN_R', ContextMenu: 'MENU', ControlLeft: 'CTRL_L', ControlRight: 'CTRL_R', ShiftLeft: 'SHIFT_L', ShiftRight: 'SHIFT_R',
    AltLeft: 'ALT_L', AltRight: 'ALT_R', CapsLock: 'CAPS_LOCK', NumLock: 'NUM_LOCK',
  };
  for (let c = 65; c <= 90; c++) KEY['Key' + String.fromCharCode(c)] = String.fromCharCode(c);
  for (let d = 0; d <= 9; d++) KEY['Digit' + d] = String(d);
  for (let f = 1; f <= 12; f++) KEY['F' + f] = 'F' + f;
  const KEY_NAMES = [...new Set(Object.values(KEY))].map(n => 'BX_KEY_' + n);
  const BTN = [1, 4, 2];            // page button 0 left, 1 middle, 2 right -> Bochs mask bits
  // Without wasm tail calls (Safari before 18.2 and others) the site offers a second build of the same engine: files of role
  // "wasm" carry "tail_call": true | false, and the one this browser can compile is used. Smallest module that uses
  // return_call: type () -> (), one function whose body is return_call 0.
  const TAILCALL = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 18, 0, 11]);
  N.wasmTailCallSupported = () => { try { return WebAssembly.validate(TAILCALL); } catch (e) { return false; } };

  N.adapters.bochsw = function createAdapter(cfg) {
    const tail = N.wasmTailCallSupported();
    const files = (cfg.files || []).filter(f => f.role !== 'wasm' || f.tail_call === undefined || f.tail_call === tail);
    const A = { name: 'Bochs wasm (NitroOS)' + (tail ? '' : ', build without tail calls'), cfg, screenSize: null, files,
      caps: { sound: false, clipboardOut: false, clipboardIn: false, saveState: false, absoluteMouse: true, screenshot: true, pause: true, resetNeedsReload: true },
      needs: Object.assign({ wasm: true, threads: true, sharedArrayBuffer: true, memory64: false, memoryMB: cfg.memory_mb || 1024 }, cfg.needs || {}) };
    const handlers = {};
    A.on = (n, f) => ((handlers[n] = handlers[n] || []).push(f), A);
    A.off = (n, f) => { handlers[n] = (handlers[n] || []).filter(x => x !== f); };
    const emit = (n, p) => (handlers[n] || []).slice().forEach(f => { try { f(p); } catch (e) { console.error(e); } });
    A.emit = emit;                                  // as the QEMU adapter: the wrapper raises "error" for a damaged disk piece
    A.log = []; A.timing = {};
    const loadedOf = {}, sizeOf = {}; files.forEach(f => { sizeOf[f.url] = f.bytes || 0; });
    const overallTotal = () => files.reduce((a, f) => a + (sizeOf[f.url] || 0), 0) || cfg.start_bytes || 0;
    const overallLoaded = () => Object.values(loadedOf).reduce((a, b) => a + b, 0);
    const prog = (stage, label, loaded, total) => emit('progress', { stage, label, loaded, total, overallLoaded: overallLoaded(), overallTotal: Math.max(overallTotal(), overallLoaded()) });
    let W = null, buf = null, hdr = 0, q = 0, keys = null, canvas = null, ctx = null, img = null, raf = 0, last = -1, paused = false, stopped = false;
    let gx = 0, gy = 0, buttons = 0;

    function dl(f, why) { const e = new Error('Could not download ' + f.url + ' (' + why + ')'); e.code = 'download'; e.reason = 'network'; e.file = f.url; return e; }
    async function fetchBuf(f) {
      let r; try { r = await fetch(f.url); } catch (e) { throw dl(f, e.message); }   // window.fetch: the wrapper below answers emu-*/state-* from the browser's copy
      if (!r.ok) throw dl(f, 'HTTP ' + r.status);
      const len = +r.headers.get('content-length') || sizeOf[f.url] || 0; if (len) sizeOf[f.url] = len;
      const chunks = []; let n = 0; loadedOf[f.url] = 0;
      try { const rd = r.body.getReader(); for (;;) { const { done, value } = await rd.read(); if (done) break; chunks.push(value); n += value.length; loadedOf[f.url] = n; prog('download', f.label || f.url, n, len); } }
      catch (e) { throw dl(f, e.message); }
      const out = new Uint8Array(n); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; }
      return out.buffer;
    }
    // zstd (browsers have no built-in decoder): the fzstd decoder at the end of this file, in a worker so that the page keeps painting;
    // on the page itself when a worker cannot be made. The same code as the QEMU engine's adapter.
    function unzstd(b) {
      const here = () => { if (!self.fzstd) NitroFzstd.call(self); const o = self.fzstd.decompress(new Uint8Array(b)); return o.byteOffset === 0 && o.byteLength === o.buffer.byteLength ? o.buffer : o.slice().buffer; };
      return new Promise((ok, bad) => {
        let w, u;
        try { u = URL.createObjectURL(new Blob(['(' + NitroFzstd.toString() + ').call(self);onmessage=function(e){try{var o=self.fzstd.decompress(new Uint8Array(e.data));if(o.byteOffset!==0||o.byteLength!==o.buffer.byteLength)o=o.slice();postMessage({b:o.buffer},[o.buffer])}catch(x){postMessage({err:String(x&&x.message||x)})}}'], { type: 'text/javascript' })); w = new Worker(u); }
        catch (x) { try { ok(here()); } catch (y) { bad(y); } return; }
        const end = () => { try { w.terminate(); URL.revokeObjectURL(u); } catch (x) {} };
        w.onmessage = e => { end(); if (e.data && e.data.b) { A.timing.unzstdWorker = true; ok(e.data.b); } else bad(new Error(e.data && e.data.err || 'decoder failed')); };
        w.onerror = () => { end(); try { ok(here()); } catch (y) { bad(y); } };
        w.postMessage(b);                          // a copy goes over: the page keeps its own in case the worker fails
      });
    }
    // unpack, then CHECK before use: length and sha256 as the site config states them; a mismatch is an error with Retry, never a wrong PC
    async function unpack(f, b) {
      const t = performance.now(), bad = (why, reason) => { try { if (self.caches) caches.open('nitro-files').then(c => c.delete(new URL(f.url, document.baseURI).href)).catch(() => {}); } catch (x) {}
        const e = new Error('Could not unpack ' + f.url + ' (' + why + ')'); e.code = 'download'; e.reason = reason; e.file = f.url; return e; };
      if (f.gunzip) { try { return await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer(); } catch (x) { throw bad(String(x && x.message || x).slice(0, 120), 'decode'); } }
      if (!f.zstd) return b;
      try { b = await unzstd(b); } catch (x) { throw bad(String(x && x.message || x).slice(0, 120), 'decode'); }
      if (!f.raw_bytes || !f.raw_sha256) throw bad('the site configuration does not state its length and checksum', 'config');
      if (b.byteLength !== f.raw_bytes) throw bad(b.byteLength + ' bytes instead of ' + f.raw_bytes, 'length');
      const t1 = performance.now(); let hex = null;
      try { hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map(x => x.toString(16).padStart(2, '0')).join(''); } catch (x) { throw bad('the checksum could not be computed here', 'checksum-unavailable'); }
      if (hex !== f.raw_sha256) throw bad('checksum mismatch', 'checksum');
      A.timing.unzstdMs = (A.timing.unzstdMs || 0) + t1 - t; A.timing.shaMs = (A.timing.shaMs || 0) + performance.now() - t1;
      return b;
    }
    // Decode ahead: the start download hands over each zstd file (the saved PC) as soon as it is complete; it is unpacked and
    // checked here exactly as in A.start (same length and sha256 check, same error on a mismatch) while the disk pieces the start needs still
    // download, and A.start takes the result instead of reading the file back and decoding it then. Measured at 20 Mbit/s: the
    // decode and check took 0.71 s (Chromium) / 0.76 s (Firefox) after the start download, and the pieces after the saved PC take 1.2 s.
    // Once A.start has begun nothing new is decoded ahead (a "Skip pre-load" start reads the file itself, as before).
    const pre = new Map(); pre.started = false;
    N.preUnpack = (url, b) => { const f = files.find(x => x.url === url); if (!f || !f.zstd || pre.started || pre.has(url)) return false;
      pre.ran = true; const p = unpack(f, b); p.catch(() => {}); pre.set(url, p); return true; };
    // Piece service: the worker posts { type: 'piece', i } and blocks; the answer goes into a shared buffer (Int32 state, length,
    // HTTP status; bytes from offset 16). A piece that fails is tried 3 times (1 s, 3 s apart) before the worker gets the error.
    // A piece the wrapper's fetch rejects as damaged (reason "checksum": it already downloaded it twice and told the page) is not
    // tried again: status -3, and the worker ends that disk read with an I/O error (the guest's disk driver sees a failed read).
    const SAB_BYTES = 16 + (1 << 21);
    let sab = null, sabCtl = null, sabData = null, diskBase = '';
    async function servePiece(i) {
      let st = -1, n = 0;
      for (let k = 0; k < 3 && st !== 200; k++) {
        if (k) await new Promise(r => setTimeout(r, k === 1 ? 1000 : 3000));
        try { const r = await fetch(diskBase + i + '.bin.gz'); st = r.status; if (r.ok) { const b = new Uint8Array(await r.arrayBuffer()); if (b.length > SAB_BYTES - 16) { st = -2; break; } sabData.set(b); n = b.length; } }
        catch (e) { st = -1; if (e && e.reason === 'checksum') { st = -3; break; } }
        if (stopped) return;
      }
      sabCtl[1] = n; sabCtl[2] = st; Atomics.store(sabCtl, 0, 1); Atomics.notify(sabCtl, 0);
    }
    const u32 = (o, n) => new Uint32Array(buf, o, n);
    // Input goes through a 256-entry ring in the emulator's memory, which the emulator empties only as fast as the guest reads
    // its keyboard. Events that do not fit wait here, in order, instead of being dropped (a dropped make or break code is a lost
    // or stuck key in the guest); consecutive pointer moves with the same buttons are merged while they wait.
    const pend = []; let drainT = 0;
    function drain() {
      drainT = 0; if (!q || stopped) return;
      const r = new Int32Array(buf, q, 2 + 256 * 4); let head = Atomics.load(r, 0); const tl = Atomics.load(r, 1); let n = 0;
      while (n < pend.length && ((head - tl) >>> 0) < 256) {
        const e = pend[n++], k = 2 + ((head >>> 0) % 256) * 4; r[k] = e[0]; r[k + 1] = e[1]; r[k + 2] = e[2]; r[k + 3] = e[3]; head = (head + 1) | 0;
      }
      if (n) { pend.splice(0, n); Atomics.store(r, 0, head); }
      if (pend.length && !drainT) drainT = setTimeout(drain, 8);
    }
    function push(t, a, b, c) {
      if (!q) return false;
      const l = pend[pend.length - 1];
      if (t === 2 && l && l[0] === 2 && l[3] === c) { l[1] = a; l[2] = b; }
      else { if (pend.length >= 65536) return false; pend.push([t, a, b, c]); }
      drain(); return true;
    }
    // The emulator writes the next screen update into the shared frame while the page may copy it. Take turns: mark the frame busy
    // (word 12), then check that no update is being written (word 13); otherwise wait for it (at most 2 ms,
    // an update takes well under that) and give way to the next animation frame only after that.
    let tc = 0;   // the counter of the frame being copied, read once the page has its turn
    function takeTurn(h) { const t0 = performance.now(); for (;;) { Atomics.store(h, 12, 1); if (Atomics.load(h, 13) === 0) { tc = h[4]; return true; } Atomics.store(h, 12, 0); if (performance.now() - t0 > 2) return false; } }
    function frame() {
      raf = 0; if (stopped) return;
      const h = u32(hdr, 14), w = h[1], ht = h[2], counter = h[4], off = h[7], turn = off >= 56;   // turn: the engine has the turn-taking words (header words 12, 13)
      if (w >= 8 && ht >= 8 && counter !== last && (!turn || takeTurn(h))) {
        if (canvas.width !== w || canvas.height !== ht) { canvas.width = w; canvas.height = ht; img = ctx.createImageData(w, ht); A.screenSize = { w, h: ht }; emit('screen-size', A.screenSize); }
        const src = new Uint32Array(buf, hdr + off, w * ht), dst = new Uint32Array(img.data.buffer);
        for (let i = 0; i < src.length; i++) { const p = src[i]; dst[i] = 0xff000000 | ((p & 0xff) << 16) | (p & 0xff00) | ((p >>> 16) & 0xff); }
        if (turn) Atomics.store(h, 12, 0); ctx.putImageData(img, 0, 0); last = turn ? tc : counter;
      }
      if (!paused) raf = requestAnimationFrame(frame);
    }
    const fail = (message, code, reason) => Object.assign(new Error(message), { code: code || 'emulator' }, reason ? { reason } : {});

    A.start = async function () {
      if (W) { try { W.terminate(); } catch (e) {} W = null; }              // Try again on the page: a fresh worker
      stopped = false; buf = null; q = 0; A.screenSize = null;
      { const old = A.timing || {}; A.timing = { t0: performance.now() }; if (pre.ran) { pre.ran = false; A.timing.preDecode = true; for (const k of ['unzstdMs', 'shaMs', 'unzstdWorker']) if (old[k] !== undefined) A.timing[k] = old[k]; } }
      pre.started = true;
      const bufs = []; let wasm = null, pack = null, packDir = '/st', workerSrc = null, scriptSrc = null;
      for (const f of files) {
        const p = pre.get(f.url); pre.delete(f.url); const b = p ? await p : await unpack(f, await fetchBuf(f));
        if (f.role === 'wasm') wasm = b; else if (f.pack) { pack = b; packDir = f.pack; } else if (f.fs) bufs.push({ fs: f.fs, buf: b });
        else if (f.role === 'worker') workerSrc = b; else if (f.role === 'script') scriptSrc = b;
      }
      // the worker and the emulator's script start from the bytes fetched above (the browser's copy of them on a later visit)
      const blobUrl = b => URL.createObjectURL(new Blob([b], { type: 'text/javascript' }));
      const workerUrl = workerSrc ? blobUrl(workerSrc) : new URL(cfg.worker, document.baseURI).href;
      const scriptUrl = scriptSrc ? blobUrl(scriptSrc) : new URL(cfg.script, document.baseURI).href;
      if (!wasm) throw fail('The site configuration has no emulator build for this browser.', 'emulator');
      A.timing.downloaded = performance.now() - A.timing.t0;
      prog('restore', N.T ? N.T.progress.starting : 'Starting the emulator', 0, null);
      let man = null; try { man = await (await fetch(cfg.disk_manifest)).json(); } catch (e) { throw dl({ url: cfg.disk_manifest }, e.message); }
      diskBase = new URL(cfg.disk_manifest, document.baseURI).href.replace(/[^/]*$/, '');
      sab = new SharedArrayBuffer(SAB_BYTES); sabCtl = new Int32Array(sab, 0, 4); sabData = new Uint8Array(sab, 16);
      const disk = { base: diskBase, size: man.size, piece: man.piece, zero: man.zero || [], cacheMB: cfg.cache_mb || 96, sab };
      try { W = new Worker(workerUrl); } catch (e) { throw fail('The emulator worker could not be started: ' + e.message); }
      const ready = new Promise((ok, bad) => {
        W.onmessage = (m) => {
          const d = m.data;
          if (d.type === 'piece') servePiece(d.i);
          else if (d.type === 'mem') { buf = d.buffer; hdr = d.hdr; q = d.q; keys = d.keys; A.timing.restoreMs = d.restoreMs;
            A.Module = { HEAPU8: new Uint8Array(buf), _nitro_net_shared: () => d.net, _nitro_net_kick: () => {}, nitroNetWake: null,
              onAbort: w => emit('error', { code: 'emulator', message: 'The emulator aborted: ' + w, retryable: false }) };   // as the QEMU adapter's Module.onAbort
            ok(); }
          else if (d.type === 'netwake') { if (A.Module && A.Module.nitroNetWake) A.Module.nitroNetWake(); }
          else if (d.type === 'serial') { for (const l of d.text.split('\n')) if (l) { A.log.push(l); emit('serial', l); } if (A.log.length > 800) A.log.splice(0, 200); }
          else if (d.type === 'log') { A.log.push(d.text); if (A.log.length > 800) A.log.splice(0, 200); }
          else if (d.type === 'diskstats') A.diskStats = d.stats;
          else if (d.type === 'error') {
            const code = d.code || 'emulator';
            if (!buf) bad(fail(d.message, code, d.reason));                  // during the start: the page's problem card (Try again)
            emit('error', { code, reason: d.reason, message: code === 'download' ? 'The connection to the demo site was lost: ' + d.message : 'The emulator stopped: ' + d.message, retryable: code === 'download' });
          }
        };
        W.onerror = (e) => { const m = 'The emulator worker failed: ' + (e.message || e); if (!buf) bad(fail(m, /memory|allocat/i.test(m) ? 'oom' : 'emulator')); else emit('error', { code: 'emulator', message: m, retryable: false }); };
      });
      W.postMessage({ type: 'init', script: scriptUrl, wasm, files: bufs, pack, packDir, disk, args: cfg.args || [], keyNames: KEY_NAMES,
        dropAfterStart: cfg.drop_after_start || [], serial: cfg.serial_file || null }, [wasm, ...(pack ? [pack] : []), ...bufs.map(b => b.buf)]);
      prog('restore', N.T ? N.T.progress.restoring : 'Restoring the saved state', 0, null);
      await ready;
      A.timing.running = performance.now() - A.timing.t0;
      canvas = document.createElement('canvas'); cfg.container.innerHTML = ''; cfg.container.appendChild(canvas); ctx = canvas.getContext('2d', { alpha: false });
      canvas.width = 1; canvas.height = 1; last = -1;
      raf = requestAnimationFrame(frame);
      prog('frame', N.T ? N.T.fill(N.T.progress.firstPicture, { t: '0 s' }) : 'Waiting for the first picture', 0, null);
      const tf = performance.now();
      while (!(A.screenSize && A.screenSize.w >= 640) && performance.now() - tf < 90000) await new Promise(r => setTimeout(r, 200));
      A.timing.firstFrame = performance.now() - A.timing.t0;
      emit('ready', {});
    };

    A.sendKey = function (code, down) { const n = KEY[code]; if (!n || !keys) return; const k = keys['BX_KEY_' + n]; if (k >= 0) push(1, k, down ? 1 : 0, 0); };
    A.sendText = async function (s) {
      const C = N.keys && N.keys.chars; if (!C) return;
      for (const ch of s) { const m = C[ch]; if (!m) continue; if (m[1]) A.sendKey('ShiftLeft', true); A.sendKey(m[0], true); A.sendKey(m[0], false); if (m[1]) A.sendKey('ShiftLeft', false); await new Promise(r => setTimeout(r, 15)); }
    };
    A.mouseMove = function (x, y) { gx = Math.round(x); gy = Math.round(y); push(2, gx, gy, buttons); };
    A.mouseMoveRel = function (dx, dy) { const s = A.screenSize || { w: 1024, h: 768 }; A.mouseMove(Math.max(0, Math.min(s.w - 1, gx + dx)), Math.max(0, Math.min(s.h - 1, gy + dy))); };
    A.mouseButton = function (b, down) { const bit = BTN[b] || 1; buttons = down ? (buttons | bit) : (buttons & ~bit); push(2, gx, gy, buttons); };
    A.mouseWheel = function (dy) { const n = Math.max(1, Math.abs(Math.round(dy))); for (let i = 0; i < n; i++) push(4, dy < 0 ? 1 : -1, 0, 0); };
    A.getClipboardText = async () => null;
    A.setClipboardText = async () => {};
    A.setSound = () => {};
    A.screenshot = () => new Promise((ok, bad) => { if (!canvas) return bad(new Error('no picture')); canvas.toBlob(b => b ? ok(b) : bad(new Error('no picture')), 'image/png'); });
    A.pause = async function () { if (!W || paused) return; paused = true; W.postMessage({ type: 'pause' }); if (raf) cancelAnimationFrame(raf); raf = 0; };
    A.resume = function () { if (!W || !paused) return; paused = false; W.postMessage({ type: 'resume' }); last = -1; raf = requestAnimationFrame(frame); };
    A.reset = async function () {};
    A.stop = function () { stopped = true; if (raf) cancelAnimationFrame(raf); if (W) W.terminate(); };
    A.saveState = async function () { throw new Error('Keeping a session is not offered by this engine.'); };
    A.memoryInfo = () => ({ usedMB: buf ? Math.round(buf.byteLength / 1048576) : 0 });
    // Liveness for the page's freeze detector (same fields as the QEMU adapter): qemuFrames = the emulator's own clock (system ticks
    // of the nogui header, 100 per guest second at the machine's 200M ips; it stops only when the emulator itself stops), seq = the
    // screen update counter, head = how many input events the emulator has taken in, state 2 = paused.
    A.guestStats = () => {
      if (!buf) return { qemuFrames: 0, seq: 0, head: 0, state: 0 };
      const h = u32(hdr, 12), r = new Int32Array(buf, q, 2);
      return { qemuFrames: Math.floor((h[10] + h[11] * 4294967296) / 2e6), seq: h[4], head: Atomics.load(r, 1), state: paused ? 2 : 1 };
    };
    return A;
  };
})();
// Wrapper around the engine part above (the page's adapter interface; see docs/display-input.md). It adds:
//  * a memory64 check before any download (a build that needs a 64-bit memory cannot run in Safari / iOS),
//  * the saved-state start: the machine restores from the saved state and this resumes it,
//  * disk prefetch with real progress, the start button, the watchdog, the state manifest check.
// Config keys (emulator block): see config/site.example.json and docs/run-locally.md.
(function () {
  const N = (window.Nitro = window.Nitro || {}); N.adapters = N.adapters || {};
  // smallest module with a 64-bit memory: magic, version, memory section (1 entry, flags 0x04 = memory64, min 0)
  const MEM64 = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 0]);
  N.memory64Supported = () => { try { return WebAssembly.validate(MEM64); } catch (e) { return false; } };
  // low-memory warning (Chrome/Edge report navigator.deviceMemory, rounded, at most 8)
  const lowmem = () => { const gb = navigator.deviceMemory; if (gb && gb < 8) { const n = document.getElementById('notice'); if (n && !n.querySelector('.lowmem')) { const p = document.createElement('p'); p.className = 'lowmem'; p.textContent = TX('lowmem', { gb }, 'This computer reports ' + gb + ' GB of memory. The demo needs about 2 to 2.5 GB for this tab: close other tabs and programs first, or the browser may stop the page.'); n.appendChild(p); } } };
  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', lowmem); else lowmem();

  // ---------------------------------------------------------------------------------------------------------------------------------------------
  // Disk prefetch with real progress (bytes actually fetched over the known total of the disk pieces).
  // * Pieces go into the Cache API (persist across visits; one cache per disk image, old ones deleted). The lazy-disk driver's own fetch() of a piece is
  //   answered from that cache, or waits for a prefetch already in flight, or goes to the network at once (the piece the guest waits for is never queued).
  // * All-zero pieces are never downloaded (synthesised in the page). Order: the recorded hot list (Start menu, Notepad, Explorer, PowerShell, the other
  //   programs), then the rest of the disk. Background concurrency 4, paused while the tab is hidden and while the start files download.
  // * UI: the page's one Start button downloads everything first (see below); after a "start now" a slim bar above the screen with percent and MB
  //   that goes away when the disk is complete, and a "loading from the network" marker while the guest waits for a piece.
  const sleep0 = ms => new Promise(r => setTimeout(r, ms));
  const PF = N.prefetch = { state: 'init', done: new Set(), doneBytes: 0, totalBytes: 0, fg: 0, fgSince: 0, inflight: new Map(), claimed: new Set(), verified: new Set(), readCheck: { n: 0, ms: 0, bad: 0 }, badFetch: 0, conc: 0, paused: false, t0: 0, b0: 0 };
  const ofetch = window.fetch.bind(window);
  // data saver / metered connection: Chrome-family browsers expose navigator.connection (saveData, effectiveType, type); Firefox and Safari do not
  const NC = navigator.connection || {}; PF.metered = !!(NC.saveData || /(^|-)2g|3g/.test(NC.effectiveType || '') || NC.type === 'cellular');
  const TX = (k, v, dflt) => { const T = N.T && N.T.progress; let t = T && T[k]; if (!t) return dflt; return T && N.T.fill ? N.T.fill(t, v || {}) : t; };
  const fmtMB = b => (b / 1048576).toFixed(b < 10485760 ? 1 : 0);
  async function pfInit(cfgE) {
    if (PF.state !== 'init' || !cfgE.disk_manifest) return; PF.state = 'loading';
    try {
      const man = await (await ofetch(cfgE.disk_manifest, { cache: 'no-cache' })).json(); PF.man = man;
      PF.base = new URL(cfgE.disk_manifest, document.baseURI).href.replace(/[^/]*$/, '');
      PF.zero = new Set(man.zero || []); PF.sizes = man.sizes || [];
      for (let i = 0; i < man.count; i++) if (!PF.zero.has(i)) PF.totalBytes += PF.sizes[i] || 0;
      let hot = []; try { hot = await (await ofetch(cfgE.hot_url ? new URL(cfgE.hot_url, document.baseURI).href : PF.base + 'hot.json')).json(); /* hot_url: content-hashed name (version.py) */ } catch (e) {}
      const seen = new Set(), order = []; for (const i of hot.concat([...Array(man.count).keys()])) if (!seen.has(i) && !PF.zero.has(i)) { seen.add(i); order.push(i); }
      PF.order = order; PF.hotCount = hot.length;
      const z = new Uint8Array(man.piece); PF.zeroGz = await new Response(new Blob([z]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
      if (self.caches) { const name = 'nitro-disk-' + man.raw_sha256.slice(0, 16); for (const k of await caches.keys()) if (k.startsWith('nitro-disk-') && k !== name) await caches.delete(k);
        PF.cache = await caches.open(name); for (const r of await PF.cache.keys()) { const m = /\/(\d+)\.bin\.gz$/.exec(r.url); if (m && !PF.zero.has(+m[1])) { PF.done.add(+m[1]); PF.doneBytes += PF.sizes[+m[1]] || 0; } } }
      PF.state = 'ready'; ui();
    } catch (e) { PF.state = 'off'; PF.err = String(e); }
  }
  const pieceOf = url => { if (!PF.base) return -1; const u = new URL(url, document.baseURI).href; if (!u.startsWith(PF.base)) return -1; const m = /^(\d+)\.bin\.gz$/.exec(u.slice(PF.base.length)); return m ? +m[1] : -1; };
  // PIECE CHECK. The disk manifest carries piece_sha256[i] = the first 12 hex digits (48 bits) of the SHA-256 of the piece FILE (the .bin.gz
  // bytes as served), null for all-zero pieces (never downloaded). This is an integrity check against DAMAGE (a proxy or CDN that rewrites or
  // truncates a body, a bad stored copy, a file replaced on the host without its manifest): 48 bits leave a damaged piece a 1 in 2.8e14 chance
  // to pass. It is NOT a defence against an attacker; that is what https is for (the manifest and the pieces come over the same connection).
  // A piece is checked (a) before it is stored in this browser or handed to the PC, and (b) the first time in a page session it is read
  // back from this browser's store (so a copy stored damaged, also by an older version of this page, is found, deleted and fetched again).
  // A manifest without the field, or without an entry, means no check for that piece.
  const pieceWant = i => (PF.man && PF.man.piece_sha256 && PF.man.piece_sha256[i]) || null;
  const pieceOk = async (i, buf) => { const want = pieceWant(i); if (!want) return true;
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', buf)); let x = ''; for (let j = 0; j < 6; j++) x += h[j].toString(16).padStart(2, '0'); return x === want; };
  const READ_CHECK = true;                        // measured 2026-12-07 (600 stored pieces, 71 KB average): the check adds 0.21 ms per piece in Chromium and 0.23 ms in Firefox to the read itself (0.5 ms); PF.readCheck counts it live
  async function cachedPiece(i) {                 // the stored copy of piece i as a Response, or null (none, or it failed the check and was deleted)
    if (!PF.cache) return null; const url = PF.base + i + '.bin.gz'; const h = await PF.cache.match(url); if (!h) return null;
    if (!READ_CHECK || PF.verified.has(i) || !pieceWant(i)) return h;
    const t = performance.now(), buf = await h.arrayBuffer(), ok = await pieceOk(i, buf); PF.readCheck.n++; PF.readCheck.ms += performance.now() - t;
    if (ok) { PF.verified.add(i); return new Response(buf); }
    PF.readCheck.bad++; try { await PF.cache.delete(url); } catch (e) {}
    if (PF.done.has(i)) { PF.done.delete(i); PF.doneBytes -= PF.sizes[i] || 0; } return null;
  }
  const pieceBad = e => { if (PF.badTold || !PF.onBad) return; PF.badTold = true; PF.onBad(e); };   // the PC waited for this piece: tell the page once
  async function getPiece(i, fg) {
    const url = PF.base + i + '.bin.gz';
    let h = await cachedPiece(i); if (h) return h;
    if (PF.inflight.has(i)) { await PF.inflight.get(i).catch(() => {}); h = await cachedPiece(i); if (h) return h; }
    const job = (async () => { let buf;
      for (let k = 0; ; k++) {                    // checked BEFORE it is stored or handed on; one more fetch past the browser's HTTP cache, then an error
        const r = await ofetch(url, k ? { cache: 'reload' } : undefined); if (!r.ok) throw new Error('HTTP ' + r.status); buf = await r.arrayBuffer(); if (await pieceOk(i, buf)) break;
        PF.badFetch++;
        if (k) throw Object.assign(new Error('Could not use ' + url + ' (disk piece ' + i + ' does not match its checksum, also after a second download)'), { code: 'download', reason: 'checksum', file: url, piece: i }); }
      PF.verified.add(i);
      if (PF.cache) { try { await PF.cache.put(url, new Response(buf, { headers: { 'Content-Type': 'application/octet-stream' } })); } catch (e) { PF.cacheErr = String(e); PF.cache = null; } }
      if (!PF.done.has(i)) { PF.done.add(i); PF.doneBytes += PF.sizes[i] || buf.byteLength; } return buf; })();
    PF.inflight.set(i, job); try { const buf = await job; return new Response(buf); } finally { PF.inflight.delete(i); ui(); }
  }
  // Emulator and saved-state files (hashed directory names emu-XXXXXXXX/, state-XXXXXXXX/ never change content): cache-first in the Cache API, so a
  // second visit downloads nothing even when the host sends a short max-age. Entries of other (older) directories are deleted on the first use.
  const FILES_RE = /\/(emu|state)-[0-9a-f]{8}\/[^?#]*$/;
  let filesCache = null, filesClean = false; const filesInflight = new Map(), filesPut = new Map();
  async function filesFetch(url, input, init) {
    try { if (!filesCache && self.caches) filesCache = await caches.open('nitro-files'); } catch (e) { filesCache = null; }
    if (!filesCache) return ofetch(input, init);
    const abs = new URL(url, document.baseURI).href, dir = abs.replace(/[^/]*$/, '');
    if (!filesClean) { filesClean = true; (async () => { const keep = new Set(); for (const f of (N.app && N.app.cfg && N.app.cfg.emulator.files) || []) keep.add(new URL(f.url, document.baseURI).href.replace(/[^/]*$/, '')); keep.add(dir);
      for (const r of await filesCache.keys()) if (!keep.has(r.url.replace(/[^/]*$/, ''))) await filesCache.delete(r); })().catch(() => {}); }
    if (filesPut.has(abs)) await filesPut.get(abs);
    const hit = await filesCache.match(abs); if (hit) return hit;
    if (filesInflight.has(abs)) { await filesInflight.get(abs).catch(() => {}); const h2 = await filesCache.match(abs); if (h2) return h2; }
    // the response goes back at once (the caller sees the bytes stream in: real progress); the cache copy is written alongside
    const job = (async () => { const r = await ofetch(input, init); if (r.ok && r.status === 200) { filesPut.set(abs, filesCache.put(abs, r.clone()).catch(() => {}).finally(() => filesPut.delete(abs))); } return r; })();
    filesInflight.set(abs, job); try { return await job; } finally { filesInflight.delete(abs); }
  }
  window.fetch = async function (input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    if (FILES_RE.test(new URL(url, document.baseURI).pathname)) return filesFetch(url, input, init);
    const i = pieceOf(url);
    if (i < 0 || PF.state !== 'ready') return ofetch(input, init);
    if (PF.zero.has(i)) return new Response(PF.zeroGz.slice(0));
    const cached = PF.done.has(i) ? await cachedPiece(i) : null; if (cached) return cached;
    PF.fg++; if (PF.fg === 1) PF.fgSince = performance.now(); ui();               // the guest is waiting for this piece
    try { return await getPiece(i, true); } catch (e) { if (e && e.reason === 'checksum') pieceBad(e); throw e; /* the emulator's disk driver ends this read with an I/O error; it does not wait for ever */ } finally { PF.fg--; ui(); }
  };
  async function pfRun(conc) {
    PF.conc = conc; if (PF.running) return; PF.running = true; PF.t0 = performance.now(); PF.b0 = PF.doneBytes;
    const work = async () => { while (PF.conc > 0) { if (document.hidden || PF.paused || PF.userPaused) { await sleep0(400); continue; } const lim = PF.started || PF.all ? PF.order.length : PF.hotCount; let i; for (let j = 0; j < lim; j++) { const x = PF.order[j]; if (!PF.done.has(x) && !PF.inflight.has(x) && !PF.claimed.has(x)) { i = x; break; } } if (i === undefined) return; PF.claimed.add(i); try { await getPiece(i, false); } catch (e) { if (e && e.reason === 'checksum' && !PF.started) PF.bad = e; /* the start below reports it */ await sleep0(2000); } ui(); } };
    const ws = []; for (let k = 0; k < 6; k++) ws.push((async () => { while (PF.conc > 0) { if (k >= PF.conc) { await sleep0(500); continue; } await work(); return; } })());
    await Promise.all(ws); PF.running = false; ui();
  }
  N.prefetchAll = () => { PF.all = true; PF.running = false; return pfRun(6); };
  // Durations shown to the visitor: under 60 s in seconds, then minutes ("1 min 30 s" below 2 minutes); never "187 s".
  // The page's own formatter (landing.js: "45 s" / "3 min") when it is there, so the whole page writes durations one way.
  const fmtDur0 = s => { s = Math.max(0, Math.round(s)); return s < 60 ? s + ' s' : s < 120 ? '1 min' + (s > 60 ? ' ' + (s - 60) + ' s' : '') : Math.round(s / 60) + ' min'; };
  const fmtDur = s => (typeof N.fmtDur === 'function' ? N.fmtDur(s) : fmtDur0(s));
  // Start screen: ONE button, "Start". Pressing it downloads everything (emulator and state files, then the whole disk) with a real progress bar
  // (MB done of MB total, speed, time left) and then starts the system by itself. Everything already in this browser: starts at once.
  // A small link under the bar starts at once and keeps loading in the background (for slow lines). Data saver / mobile connection: nothing is
  // downloaded before the press and the button shows the size.
  const FS = { list: [], bytes: 0, done: new Set(), doneBytes: 0, part: 0 };
  async function filesInit(files) {
    FS.list = files || []; FS.bytes = FS.list.reduce((a, f) => a + (f.bytes || 0), 0);
    try { const c = self.caches && await caches.open('nitro-files'); if (c) for (const f of FS.list) if (await c.match(new URL(f.url, document.baseURI).href)) { FS.done.add(f.url); FS.doneBytes += f.bytes || 0; } } catch (e) {}
  }
  async function filesAll() {
    for (const f of FS.list) { if (FS.done.has(f.url)) continue;
      for (let k = 0; ; k++) { try { const r = await window.fetch(f.url); if (!r.ok) throw new Error('HTTP ' + r.status); const rd = r.body.getReader(); FS.part = 0;
          const keep = f.zstd && N.preUnpack ? [] : null; for (;;) { const { done, value } = await rd.read(); if (done) break; FS.part += value.byteLength; if (keep) keep.push(value); }
          if (keep) { const out = new Uint8Array(FS.part); let o = 0; for (const c of keep) { out.set(c, o); o += c.length; } N.preUnpack(f.url, out.buffer); }   /* decode ahead (see unpack) */
          FS.part = 0; FS.done.add(f.url); FS.doneBytes += f.bytes || 0; ui(); break; } catch (e) { FS.part = 0; if (k > 5) throw e; await sleep0(2000); } } }
  }
  const allBytes = () => FS.bytes + PF.totalBytes, haveBytes = () => FS.doneBytes + Math.min(FS.part, 1e12) + PF.doneBytes;
  const allDone = () => PF.state === 'ready' && FS.list.every(f => FS.done.has(f.url)) && PF.order.every(x => PF.done.has(x));
  // Start after the HOT SET (cfg.start_after_hot): the start files plus the disk pieces every desktop and Start-menu program reads (hot.json, traced),
  // then the system starts and the rest of the disk loads in the background (slim bar). Everything that follows a program start is then in the browser.
  // emulator.start_after_hot_count (optional): the start waits only for the first N pieces of the hot list (for example what the desktop
  // and the Start menu read, from the traced list); the rest of the hot list still loads first, in the background, before the rest of the disk.
  const hotIdx = () => PF.order.slice(0, Math.min(PF.hotCount || 0, (N.app && N.app.cfg && N.app.cfg.emulator && N.app.cfg.emulator.start_after_hot_count) || PF.hotCount || 0));
  const hotBytes = () => hotIdx().reduce((a, x) => a + (PF.sizes[x] || 0), 0), hotHave = () => hotIdx().reduce((a, x) => a + (PF.done.has(x) ? PF.sizes[x] || 0 : 0), 0);
  const filesDone = () => FS.list.every(f => FS.done.has(f.url));
  const hotFirst = () => !!(N.app && N.app.cfg && N.app.cfg.emulator && N.app.cfg.emulator.start_after_hot) && (PF.hotCount || 0) > 0;
  const startReady = () => PF.state === 'ready' && filesDone() && (hotFirst() ? hotIdx().every(x => PF.done.has(x)) : allDone());
  const phaseTot = () => hotFirst() ? FS.bytes + hotBytes() : allBytes(), phaseHave = () => hotFirst() ? FS.doneBytes + Math.min(FS.part, 1e12) + hotHave() : haveBytes();
  let barStart = null, barRun = null, dl = null;
  function el(tag, css, txt) { const e = document.createElement(tag); if (css) e.style.cssText = css; if (txt) e.textContent = txt; return e; }
  function makeBar() { const w = el('div', 'margin:6px 0;max-width:720px'); const o = el('div', 'height:10px;background:#2a3140;border-radius:5px;overflow:hidden'); const i = el('div', 'height:100%;width:0;background:#4f8ef7'); o.appendChild(i); const t = el('div', 'font-size:12px;opacity:.85;margin-top:2px'); w.append(o, t); return { w, i, t }; }
  const startBtn = () => document.getElementById('btn-start');
  function goStart() { PF.go = true; const b = startBtn(); if (b) { b.disabled = false; b.textContent = 'Start'; b.click(); } }
  async function downloadThenStart() {
    if (dl) return dl; const b = startBtn(); if (b) { b.disabled = true; b.textContent = 'Downloading...'; }
    PF.metered = false; PF.paused = false; PF.dlT0 = performance.now(); PF.dlB0 = phaseHave();
    dl = (async () => {
      try { await filesAll(); N.prefetchAll(); while (!startReady()) { if (PF.go) return; if (PF.bad) break; /* a piece the start needs is damaged: A.start() throws it (code "download", reason "checksum") */ await sleep0(300); ui(); } }
      catch (e) { if (barStart) console.warn('download', e); barStart.t.textContent = TX('downloadStopped', null, 'The download stopped. Starting now; the rest loads when the system needs it.'); { const d = document.createElement('details'), sm = document.createElement('summary'), pr = document.createElement('pre'); sm.textContent = 'Details'; pr.textContent = String((e && e.message) || e); d.append(sm, pr); barStart.t.appendChild(d); } }
      if (!PF.go) goStart();
    })(); ui(); return dl;
  }
  document.addEventListener('click', e => {
    const b = e.target && e.target.closest && e.target.closest('#btn-start'); if (!b || PF.go) return;
    const fsAsk = () => { const fs = document.getElementById('full-start'); if (fs && fs.checked && document.documentElement.requestFullscreen && !document.fullscreenElement) { try { document.documentElement.requestFullscreen().catch(() => {}); } catch (x) {} } };   // the page's 'Full screen' box: only the real click may ask
    if (PF.state === 'loading' && !PF.off) {                                          // the disk list is still on its way (slow line): wait for it (at most 20 s) instead of starting the old way without the download bar
      e.preventDefault(); e.stopImmediatePropagation(); fsAsk(); if (PF.waitList) return; PF.waitList = true; b.disabled = true; b.textContent = 'Downloading...';
      (async () => { const t = performance.now(); while (PF.state === 'loading' && performance.now() - t < 20000) await sleep0(200); PF.waitList = false; if (PF.state === 'ready' && !startReady()) downloadThenStart(); else goStart(); })();
      return;
    }
    if (PF.state !== 'ready' || PF.off) { PF.go = true; return; }                     // no disk manifest (or prefetch off): the page starts as before
    if (startReady()) { PF.go = true; return; }                                       // what the start needs is in this browser: start at once (the rest loads behind)
    e.preventDefault(); e.stopImmediatePropagation();
    fsAsk();
    downloadThenStart();
  }, true);
  function ui() {
    if (PF.state !== 'ready') return; const tot = phaseTot(), have = Math.min(tot, phaseHave()), pct = tot ? 100 * have / tot : 0, complete = startReady(), restMB = fmtMB(Math.max(0, allBytes() - haveBytes() - (tot - have)));
    const t0 = PF.dlT0 || PF.t0, b0 = PF.dlT0 ? PF.dlB0 : PF.b0, dt = (performance.now() - t0) / 1000, sp = dt > 1 ? (have - b0) / dt : 0, left = sp > 0 ? (tot - have) / sp : 0;
    const line = `${fmtMB(have)} of ${fmtMB(tot)} MB (${pct.toFixed(0)} %)` + (!complete && sp > 0 && dt > 2 ? ` - ${fmtMB(sp)} MB/s - about ${fmtDur(left)} left` : '') + (complete ? ' - complete, stored in this browser' : '');
    const intro = document.getElementById('intro'), b = startBtn();
    { const ns = document.getElementById('need-size'); if (ns) ns.dataset.nitro = '1'; if (ns) ns.textContent = complete ? 'already in this browser' : 'about ' + fmtMB(tot - have) + ' MB'; }
    if (b && !dl && !PF.go) b.textContent = complete || !PF.metered ? 'Start' : `Start (downloads ${fmtMB(tot - have)} MB)`;
    if (intro && !barStart) { barStart = makeBar(); barStart.w.hidden = true;
      const info = el('p', 'font-size:12px;opacity:.85;margin:4px 0'); info.id = 'dl-info'; barStart.info = info;
      const now = el('a', 'font-size:12px', 'Skip pre-load'); now.href = '#'; now.id = 'dl-now'; now.hidden = true;
      now.onclick = ev => { ev.preventDefault(); now.hidden = true; goStart(); }; barStart.now = now;
      const box = el('div', 'margin:8px 0'); box.id = 'dl-box'; barStart.w.id = 'dl-bar'; barStart.t.id = 'dl-text'; box.append(info, barStart.w, now); intro.appendChild(box); }
    if (barStart) {
      barStart.info.textContent = complete ? (allDone() ? 'Everything is already in this browser: Start opens the system at once.' : `Start opens the system at once; the rest (${restMB} MB) keeps loading in the background.`) : (hotFirst() ? `Start downloads ${fmtMB(tot - have)} MB (the emulator, the saved PC and what the desktop and the Start menu need), opens the system, then loads the rest (${restMB} MB) in the background. All of it stays in this browser for the next visit.` : `Start downloads ${fmtMB(tot - have)} MB (the emulator, the saved PC and the whole disk; kept in this browser for the next visit), then opens the system by itself.`);
      barStart.info.hidden = !!dl; barStart.w.hidden = !dl; barStart.now.hidden = !dl || complete || PF.go;
      barStart.i.style.width = pct + '%'; if (dl && !PF.go) barStart.t.textContent = 'Downloading: ' + line; }
    const stage = document.getElementById('stagewrap'), dpct = PF.totalBytes ? Math.min(100, 100 * PF.doneBytes / PF.totalBytes) : 0, dcomplete = PF.order.every(x => PF.done.has(x));
    if (PF.started && stage && !barRun && !dcomplete) { barRun = makeBar(); barRun.w.style.cssText = 'margin:2px auto;max-width:1024px;height:24px;overflow:hidden;white-space:nowrap';   /* fixed height: its text may never change the layout */ barRun.i.parentNode.style.height = '4px'; barRun.w.id = 'run-bar'; stage.parentNode.insertBefore(barRun.w, stage);
      const pb = el('button', 'font-size:11px;margin-left:8px;padding:0 6px', 'Pause download'); pb.type = 'button'; pb.id = 'btn-prefetch-pause';
      pb.onclick = () => { PF.userPaused = !PF.userPaused; pb.textContent = PF.userPaused ? 'Resume download' : 'Pause download'; ui(); }; barRun.w.appendChild(pb); barRun.pb = pb; }
    /* When the disk is complete the bar's CONTENT goes but its box stays: removing the box moved and rescaled the screen under the pointer, and a
       double-click across that move was lost (integration, 12-05). The bar is inserted at start, under the start overlay, where a move is harmless. */
    if (barRun) { if (dcomplete) { if (barRun.w.style.visibility !== 'hidden') barRun.w.style.visibility = 'hidden'; } else { barRun.i.style.width = dpct + '%'; const wait = PF.fg > 0 && performance.now() - PF.fgSince > 250; const dsp = sp;
        barRun.t.textContent = TX('diskLine', { pct: dpct.toFixed(0), have: fmtMB(PF.doneBytes), tot: fmtMB(PF.totalBytes) }, `Loading the rest of the system: ${dpct.toFixed(0)} % (${fmtMB(PF.doneBytes)} of ${fmtMB(PF.totalBytes)} MB)`) + (dsp > 0 && !PF.userPaused ? TX('diskLeft', { t: fmtDur((PF.totalBytes - PF.doneBytes) / dsp) }, `, about ${fmtDur((PF.totalBytes - PF.doneBytes) / dsp)} left`) : '') + (PF.userPaused ? TX('diskPaused', null, ', paused') : '') + (wait ? TX('diskWait', null, '  -  waiting for the network...') : ''); barRun.t.style.color = wait ? '#ffcf5a' : ''; } }
  }
  // The page's interface to the download (stable; the boxes above also carry the ids dl-box, dl-bar, dl-text, run-bar):
  // Nitro.prefetch.progress() -> null until the disk list is known, then { phase, have, total, bytesPerSec, etaSec, complete, downloading, paused }
  //   phase 'start': before the PC runs; have/total = what Start needs (bytes). 'rest': the PC runs, the rest of the disk loads; have/total = the
  //   whole disk. 'done': everything is in this browser. bytesPerSec and etaSec are 0 when unknown. complete: this phase's bytes are all here.
  // window event "nitro:progress" (detail = the same object) whenever a rounded value changes, at most every 300 ms while something loads.
  PF.progress = () => {
    if (PF.state !== 'ready') return null;
    const run = !!(PF.go || PF.started), all = run ? PF.order.every(x => PF.done.has(x)) : allDone();
    const tot = run ? PF.totalBytes : phaseTot(), have = run ? Math.min(PF.totalBytes, PF.doneBytes) : Math.min(tot, phaseHave());
    const t0 = run ? PF.t0 : (PF.dlT0 || PF.t0), b0 = run ? PF.b0 : (PF.dlT0 ? PF.dlB0 : PF.b0), dt = t0 ? (performance.now() - t0) / 1000 : 0, sp = dt > 2 ? Math.max(0, (have - b0) / dt) : 0;
    const complete = run ? all : startReady();
    return { phase: run ? (all ? 'done' : 'rest') : (all ? 'done' : 'start'), have, total: tot, bytesPerSec: complete ? 0 : Math.round(sp), etaSec: !complete && sp > 0 ? Math.round((tot - have) / sp) : 0, complete, downloading: !!(dl && !PF.go) || (run && !all && !PF.userPaused), paused: !!PF.userPaused };
  };
  let progSig = '';
  const progTick = () => { let p = null; try { p = PF.progress(); } catch (e) { return; } if (!p) return; const sig = [p.phase, Math.round(p.have / 65536), p.total, p.etaSec, p.complete, p.downloading, p.paused].join(); if (sig === progSig) return; progSig = sig; try { window.dispatchEvent(new CustomEvent('nitro:progress', { detail: p })); } catch (e) {} };
  setInterval(progTick, 300);
  setInterval(() => { if (PF.fg > 0 || (dl && !PF.go)) ui(); }, 300);   // also refreshes the start screen's bar while a file streams in
  // start the module as soon as the page's config is known (the adapter factory runs before the visitor clicks Start)
  N.prefetchInit = pfInit;
  const pageNote = text => { const n = document.getElementById('notice'); if (n && text && !n.querySelector('.demonote')) { const p = document.createElement('p'); p.className = 'demonote'; p.textContent = text; n.appendChild(p); } };
  N.adapters.nitrobx = function (cfg) {
    if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', () => pageNote(cfg.page_note)); else pageNote(cfg.page_note);
    if (cfg.prefetch === false) PF.off = true;
    Promise.all([pfInit(cfg), filesInit((cfg.files || []).filter(f => f.role !== 'wasm' || f.tail_call === undefined || f.tail_call === N.wasmTailCallSupported()))]).then(() => ui());   /* only the wasm build this browser runs, as the engine part picks it */   // nothing is downloaded before Start is pressed (only the small disk manifest)
    // Guest clock: the image's clock helper sets the system time from the page's pointer code (page js/clock.js). The image keeps UTC as its
    // time zone, so the page sends the visitor's LOCAL wall-clock time as if it were UTC: the taskbar then shows the visitor's own time.
    // The helper sleeps between pointer reads, and a sleeping guest in this emulator wakes only every 200-350 ms: marker A is held ~1 s
    // first (helper then reads without sleeping for the rest of the frame); the frame itself follows unchanged (it starts at A again).
    if (cfg.clock_local && N.clock && !N.clock.localWrapped) { const send0 = N.clock.send; N.clock.send = async (Ad, d, o) => { const wasP = PF.paused; PF.paused = true; /* no background download during the 3 s frame: its Cache API work delayed the pointer steps (1 of 7 runs missed with the hot-set start) */ try { Ad.mouseMove(24, 24); await new Promise(r => setTimeout(r, cfg.clock_wake_ms || 1000)); return await send0(Ad, new Date(d.getTime() + (cfg.clock_wake_ms || 1000) - d.getTimezoneOffset() * 60000), o); } finally { PF.paused = wasP; } }; /* + the hold, so the time set is the time when the frame is read */ N.clock.localWrapped = true; }
    const inner = N.adapters.bochsw(cfg);
    // a disk piece the running PC reads stays damaged after a second download: the PC cannot go on with that part of its disk
    PF.badTold = false; PF.onBad = e => { if (inner.emit) inner.emit('error', { code: 'download', reason: 'checksum', retryable: false, piece: e.piece, file: e.file, message: 'A part of the PC\'s disk arrived damaged, also on a second download (disk piece ' + e.piece + '). The PC cannot go on. Restart downloads it again.' }); };
    const A = Object.create(inner);
    Object.defineProperty(A, 'screenSize', { get: () => inner.screenSize });
    // Keyboard: the inner adapter has the one ordered key queue (hold/gap/settle); this wrapper adds no pacing of its own.
    A.sendKey = (code, down) => inner.sendKey(code, down); A.sendText = s => inner.sendText(s);
    A.name = inner.name;
    /* Quiet start (cfg.quiet_overlay, emulator patch 0106): the page keeps its start overlay until the emulator compiled no batch of guest code for
       quiet_ms (default 500), at most max_ms (default 1500) longer; a compile runs on the vCPU thread and a double-click that falls into one can be lost. */
    if (cfg.quiet_overlay) A.waitQuiet = async () => {
      const q = cfg.quiet_overlay === true ? {} : cfg.quiet_overlay, qms = q.quiet_ms || 500, max = q.max_ms || 1500;
      const M = inner.Module; if (!M || !M._nitro_batch_count_addr) return { ok: false, why: 'no counter' };
      const heap = M.nitroHeap || M.HEAPU8 || (M.wasmMemory && new Uint8Array(M.wasmMemory.buffer)); const v = new Uint32Array(heap.buffer); const at = Math.floor(Number(M._nitro_batch_count_addr()) / 4);
      const t0 = performance.now(); let last = Atomics.load(v, at), since = t0, n0 = last;
      while (performance.now() - t0 < max) { await new Promise(r => setTimeout(r, 50)); const c = Atomics.load(v, at); if (c !== last) { last = c; since = performance.now(); } else if (performance.now() - since >= qms) return { ok: true, waitedMs: Math.round(performance.now() - t0), batches: c - n0 }; }
      return { ok: false, waitedMs: Math.round(performance.now() - t0), batches: last - n0 }; };
    A.needs = Object.assign({}, inner.needs, cfg.needs || {}, { memory64: !(cfg.needs && cfg.needs.memory64 === false) });   /* the 32-bit-memory build needs no memory64 */
    const own = {}; let holdReady = true;
    A.on = (n, f) => { if (n === 'ready') { (own.ready = own.ready || []).push(f); return A; } inner.on(n, f); return A; };
    A.off = (n, f) => { if (n === 'ready') own.ready = (own.ready || []).filter(x => x !== f); else inner.off(n, f); };
    inner.on('ready', p => { if (!holdReady) (own.ready || []).forEach(f => f(p)); });
    const emitProgress = label => inner.emit ? inner.emit('progress', { stage: 'restore', label, loaded: null, total: null }) : null;
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    function grid() {
      const c = cfg.container && cfg.container.querySelector('canvas'); if (!c || !c.width) return null;
      const g = c.getContext('2d'), w = c.width, h = c.height, d = g.getImageData(0, 0, w, h).data, G = 20, gw = Math.ceil(w / G), gh = Math.ceil(h / G);
      const s = new Float64Array(gw * gh * 3), n = new Float64Array(gw * gh);
      for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) { const k = 4 * (y * w + x), c2 = ((y / G) | 0) * gw + ((x / G) | 0); s[3 * c2] += d[k]; s[3 * c2 + 1] += d[k + 1]; s[3 * c2 + 2] += d[k + 2]; n[c2]++; }
      for (let i = 0; i < n.length; i++) for (let k = 0; k < 3; k++) s[3 * i + k] /= n[i];
      return s;
    }
    const nd = (a, b, th = 24) => { if (!a || !b || a.length !== b.length) return 1e9; let c = 0; for (let i = 0; i < a.length; i += 3) if (Math.abs(a[i] - b[i]) > th || Math.abs(a[i + 1] - b[i + 1]) > th || Math.abs(a[i + 2] - b[i + 2]) > th) c++; return c; };
    async function waitCells(base, cells, limit, below) { const t = performance.now(); for (;;) { const d = nd(grid(), base); if (below ? d < cells : d > cells) return Math.round(performance.now() - t); if (performance.now() - t > limit) return null; await sleep(50); } }
    async function combo(mods, key) { for (const m of mods) A.sendKey(m, true); A.sendKey(key, true); A.sendKey(key, false); for (const m of mods.slice().reverse()) A.sendKey(m, false); await sleep(60 + 25 * (2 * mods.length + 2)); }
    async function typeText(s) {   // slower than the adapter's sendText (4 ms): 25 ms per character, so a guest that is still busy does not drop keys
      for (const ch of s) { const m = N.keys && N.keys.chars[ch]; if (!m) continue; if (m[1]) inner.sendKey('ShiftLeft', true); inner.sendKey(m[0], true); await sleep(12); inner.sendKey(m[0], false); if (m[1]) inner.sendKey('ShiftLeft', false); await sleep(25); } }
    // bounding box (in 20 px cells) of the cells that differ from base
    function bbox(g, base) { const c = cfg.container.querySelector('canvas'), gw = Math.ceil(c.width / 20); let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1, n = 0;
      for (let i = 0; i < g.length; i += 3) if (Math.abs(g[i] - base[i]) > 24 || Math.abs(g[i + 1] - base[i + 1]) > 24 || Math.abs(g[i + 2] - base[i + 2]) > 24) { const k = i / 3, x = k % gw, y = (k / gw) | 0; n++; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      return n ? { n, w: x1 - x0 + 1, h: y1 - y0 + 1, x0, y0 } : { n: 0 }; }
    async function settle(ms) { let last = grid(), t = performance.now(), q = performance.now(); for (;;) { await sleep(60); const g = grid(); if (nd(g, last) > 0) { last = g; q = performance.now(); } if (performance.now() - q > ms) return g; if (performance.now() - t > 15000) return g; } }
    A.warmup = async function () {
      const R = { steps: [] }, T = performance.now(), log = s => R.steps.push(s);
      // 1. a mouse click on an empty part of the desktop first (the first input after a restore should be a pointer event)
      const S = A.screenSize || { w: 1024, h: 768 }; inner.mouseMove(Math.round(S.w * 0.6), Math.round(S.h * 0.35)); await sleep(80); inner.mouseButton(0, true); await sleep(60); inner.mouseButton(0, false);
      const desk = await settle(800);
      // 2. Start menu open/close (the code the visitor's first click needs)
      for (let i = 0; i < 3 && !R.start_open; i++) { await combo(['ControlLeft'], 'Escape'); R.start_open = await waitCells(desk, 40, 12000); log('start try ' + (i + 1) + ': ' + R.start_open); }
      await sleep(400); await combo([], 'Escape'); R.start_close = await waitCells(desk, 8, 8000, true);
      if (R.start_close === null) { await combo([], 'Escape'); await waitCells(desk, 8, 4000, true); }
      // 3. Run box: only if it really opened (a dialog-sized region changed), type the clock command, check the text appeared, then Enter
      if (cfg.clock !== false) {
        let box = null;
        for (let i = 0; i < 3 && !box; i++) { await combo(['MetaLeft'], 'KeyR'); const t = await waitCells(desk, 40, 5000); if (t === null) { log('run try ' + (i + 1) + ': no change'); continue; }
          const g = await settle(500), bb = bbox(g, desk); log('run try ' + (i + 1) + ': ' + JSON.stringify(bb));
          if (bb.n > 40 && bb.w >= 12 && bb.w <= 26 && bb.h >= 6 && bb.h <= 11) box = { g, bb, t }; else { await combo([], 'Escape'); await waitCells(desk, 8, 4000, true); } }
        R.run_open = box ? box.t : null;
        if (box) {
          // the edit field must have the focus: type one probe character, check it shows, remove it (up to 4 tries, the first Run box after a restore is slow)
          let focus = false; const g0 = await settle(1500);
          for (let i = 0; i < 4 && !focus; i++) { await typeText('c'); const g1 = await settle(500); if (nd(g1, g0, 5) >= 1) focus = true; else await sleep(1000); log('probe char ' + (i + 1) + ': ' + focus); }
          if (focus) await combo([], 'Backspace');
          if (!focus) { log('Run box has no keyboard focus: Escape, nothing typed'); await combo([], 'Escape'); box.skip = true; }
        }
        if (box && !box.skip) {
          box.g = await settle(400);
          const p = n => String(n).padStart(2, '0'), d0 = new Date();
          await typeText(`cmd /c date ${p(d0.getMonth() + 1)}-${p(d0.getDate())}-${d0.getFullYear()} & time `);
          const d = new Date(Date.now() + 700); await typeText(`${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`);
          const g2 = await settle(400), typed = nd(g2, box.g, 5); R.typed_cells = typed;
          if (typed >= 4) { await combo([], 'Enter'); R.clock_set_to = d.toISOString(); const te = performance.now(); await settle(1500); await waitCells(desk, 8, 20000, true); R.back_to_desktop = Math.round(performance.now() - te); }
          else { log('typed text not visible (' + typed + ' cells): Escape, no Enter'); await combo([], 'Escape'); }
        }
      }
      // 4. leave the desktop as it was
      const left = nd(await settle(600), desk); if (left >= 8) { log('not back at the desktop (' + left + ' cells): Escape'); await combo([], 'Escape'); await sleep(800); }
      R.final_cells = nd(grid(), desk); R.total_ms = Math.round(performance.now() - T); A.lastWarmup = R; return R;
    };
    A.start = async function (opt) {
      if (A.needs.memory64 && !N.memory64Supported()) throw Object.assign(new Error('This browser cannot run the 64-bit demo: it lacks WebAssembly memory64 (Safari and every browser on iPhone and iPad). Chrome, Edge or Firefox on a computer can.'), { code: 'unsupported' });
      // A disk piece the start needs failed its check twice: the start ends with that error (the page's "damaged file" panel, Try again).
      // Try again comes back here: the pieces still missing are fetched again (each checked), and the start goes on when they are good.
      if (PF.again && !startReady()) { for (const x of [...PF.claimed]) if (!PF.done.has(x)) PF.claimed.delete(x); PF.paused = false; N.prefetchAll(); while (!startReady() && !PF.bad) await sleep(300); }
      PF.again = false;
      if (PF.bad) { const e = PF.bad; PF.bad = null; if (!startReady()) { PF.again = true; throw e; } }
      holdReady = true; PF.paused = true;
      const t0 = performance.now();
      // the saved state belongs to one emulator build + one argument list + one disk image: refuse a mismatch with a readable error
      if (cfg.state_manifest) {
        const sm = await (await fetch(cfg.state_manifest)).json(); const dm = cfg.disk_manifest ? await (await fetch(cfg.disk_manifest)).json() : null;
        const wf = inner.files.find(f => f.role === 'wasm');   /* the build this browser runs (tail calls or not) */ let wbuf = await (await fetch(new URL(wf.url, document.baseURI))).arrayBuffer();
        if (wf.gunzip) wbuf = await new Response(new Blob([wbuf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
        const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
        const wsha = hex(await crypto.subtle.digest('SHA-256', wbuf)); const bad = [];
        if (wsha !== sm.emulator_wasm_sha256 && !(sm.emulator_wasm_sha256_also || []).includes(wsha)) bad.push('emulator build');
        if (JSON.stringify(sm.args_template) !== JSON.stringify(cfg.args_template)) bad.push('machine line');
        if (dm && dm.raw_sha256 !== sm.image_sha256) bad.push('disk image');
        A.manifestCheck = { wasm: wsha === sm.emulator_wasm_sha256, args: !bad.includes('machine line'), disk: !bad.includes('disk image') };
        if (bad.length) throw Object.assign(new Error('The demo files on this site do not match each other, so the PC cannot start. Please try again later.\nDetails: the saved PC state does not belong to this ' + bad.join(' and ') + '.'), { code: 'emulator' });
      }
      await inner.start(opt);
      // watchdog: a state/disk/build mismatch that got past the check shows only a blank 640x480 screen: wait for a desktop-sized frame
      { const tw = performance.now(); while (!(A.screenSize && A.screenSize.w >= 800)) { if (performance.now() - tw > (cfg.watchdog_s || 25) * 1000) throw Object.assign(new Error('The PC did not start. Reloading the page usually helps.\nDetails: no desktop-sized screen within ' + (cfg.watchdog_s || 25) + ' s of the restore (saved state and emulator out of step?).'), { code: 'emulator' }); await sleep(200); } }
      A.timings = { inner_start_ms: Math.round(performance.now() - t0) };
      if (cfg.restore) { await inner.pause(); await sleep(50); inner.resume(); A.timings.resumed_ms = Math.round(performance.now() - t0); }
      if (cfg.nitro_warmup === true) { emitProgress('Preparing the desktop'); await sleep(500); await A.warmup(); A.timings.warm_done_ms = Math.round(performance.now() - t0); }
      holdReady = false; (own.ready || []).forEach(f => f({}));
      // Guest clock over COM1 (cfg.serial_clock): one short line "T<unix seconds><+|-><UTC offset minutes>" (at most 16 bytes = one UART FIFO); the image's serialclock.exe sets the clock. Again after a pause.
      if (cfg.serial_clock && inner.serialWrite) { const sendClock = () => { const d = new Date(); const o = -d.getTimezoneOffset(); inner.serialWrite('T' + Math.round(d.getTime() / 1000) + (o < 0 ? '-' : '+') + Math.abs(o) + '\n'); N.serialClockSentAt = Date.now(); }; sendClock();
        const r0 = A.resume; A.resume = function () { const r = r0.apply(this, arguments); setTimeout(sendClock, 1500); return r; }; }
      PF.started = true; PF.paused = false;
      // Guest clock first: the background download (hot-set start) made the clock frame fail in 4 of 7 runs; hold it until the frame is sent (at most 30 s).
      if (cfg.page_clock && !allDone()) { PF.paused = true; const th = performance.now(); const rel = setInterval(() => { if (N.clockSentAt || performance.now() - th > 30000) { clearInterval(rel); PF.paused = false; ui(); } }, 500); } if (cfg.prefetch !== false && PF.state === 'ready') { PF.all = true; PF.conc = Math.max(PF.conc, 2); pfRun(Math.max(PF.conc, 2)); } ui();   // after Start: hot list, then the rest, low priority (2 at a time), only while visible
    };
    return A;
  };
})();
window.Nitro.adapters['bochs'] = window.Nitro.adapters.nitrobx;

// ---- third-party code: fzstd 0.1.1 (https://github.com/101arrowz/fzstd), file umd/index.js of the npm package, unchanged between the two marker lines ----
/*
MIT License

Copyright (c) 2020 Arjun Barrett

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
function NitroFzstd() {
/*FZSTD-BEGIN*/
!function(f){typeof module!='undefined'&&typeof exports=='object'?module.exports=f():typeof define!='undefined'&&define.amd?define(['fzstd',f]):(typeof self!='undefined'?self:this).fzstd=f()}(function(){var _e={};"use strict";var r=ArrayBuffer,t=Uint8Array,e=Uint16Array,n=Int16Array,a=Uint32Array,s=Int32Array,i=function(r,e,n){if(t.prototype.slice)return t.prototype.slice.call(r,e,n);(null==e||e<0)&&(e=0),(null==n||n>r.length)&&(n=r.length);var a=new t(n-e);return a.set(r.subarray(e,n)),a},o=function(r,e,n,a){if(t.prototype.fill)return t.prototype.fill.call(r,e,n,a);for((null==n||n<0)&&(n=0),(null==a||a>r.length)&&(a=r.length);n<a;++n)r[n]=e;return r},u=function(r,e,n,a){if(t.prototype.copyWithin)return t.prototype.copyWithin.call(r,e,n,a);for((null==n||n<0)&&(n=0),(null==a||a>r.length)&&(a=r.length);n<a;)r[e++]=r[n++]};_e.ZstdErrorCode={InvalidData:0,WindowSizeTooLarge:1,InvalidBlockType:2,FSEAccuracyTooHigh:3,DistanceTooFarBack:4,UnexpectedEOF:5};var h=["invalid zstd data","window size too large (>2046MB)","invalid block type","FSE accuracy too high","match distance too far back","unexpected EOF"],f=function(r,t,e){var n=Error(t||h[r]);if(n.code=r,Error.captureStackTrace&&Error.captureStackTrace(n,f),!e)throw n;return n},l=function(r,t,e){for(var n=0,a=0;n<e;++n)a|=r[t++]<<(n<<3);return a},v=function(r,t){return(r[t]|r[t+1]<<8|r[t+2]<<16|r[t+3]<<24)>>>0},c=function(r,e){var n=r[0]|r[1]<<8|r[2]<<16;if(3126568==n&&253==r[3]){var a=r[4],i=a>>5&1,o=a>>2&1,u=3&a,h=a>>6;8&a&&f(0);var c=6-i,b=3==u?4:u,y=l(r,c,b),p=h?1<<h:i,w=l(r,c+=b,p)+(1==h&&256),g=w;if(!i){var d=1<<10+(r[5]>>3);g=d+(d>>3)*(7&r[5])}g>2145386496&&f(1);var m=new t((1==e?w||g:e?0:g)+12);return m[0]=1,m[4]=4,m[8]=8,{b:c+p,y:0,l:0,d:y,w:e&&1!=e?e:m.subarray(12),e:g,o:new s(m.buffer,0,3),u:w,c:o,m:Math.min(131072,g)}}if(25481893==(n>>4|r[3]<<20))return v(r,4)+8;f(0)},b=function(r){for(var t=0;1<<t<=r;++t);return t-1},y=function(a,s,i){var o=4+(s<<3),u=5+(15&a[s]);u>i&&f(3);for(var h=1<<u,l=h,v=-1,c=-1,y=-1,p=h,w=new r(512+(h<<2)),g=new n(w,0,256),d=new e(w,0,256),m=new e(w,512,h),z=512+(h<<1),E=new t(w,z,h),k=new t(w,z+h);v<255&&l>0;){var A=b(l+1),T=o>>3,x=(1<<A+1)-1,F=(a[T]|a[T+1]<<8|a[T+2]<<16)>>(7&o)&x,S=(1<<A)-1,B=x-l-1,I=F&S;if(I<B?(o+=A,F=I):(o+=A+1,F>S&&(F-=B)),g[++v]=--F,-1==F?(l+=F,E[--p]=v):l-=F,!F)do{var U=o>>3;c=(a[U]|a[U+1]<<8)>>(7&o)&3,o+=2,v+=c}while(3==c)}(v>255||l)&&f(0);for(var D=0,M=(h>>1)+(h>>3)+3,W=h-1,O=0;O<=v;++O){var j=g[O];if(j<1)d[O]=-j;else for(y=0;y<j;++y){E[D]=O;do{D=D+M&W}while(D>=p)}}for(D&&f(0),y=0;y<h;++y){var C=d[E[y]]++,H=k[y]=u-b(C);m[y]=(C<<H)-h}return[o+7>>3,{b:u,s:E,n:k,t:m}]},p=function(r,n){var a=0,s=-1,i=new t(292),u=r[n],h=i.subarray(0,256),l=i.subarray(256,268),v=new e(i.buffer,268);if(u<128){var c=y(r,n+1,6),p=c[1],w=c[0]<<3,g=r[n+=u];g||f(0);for(var d=0,m=0,z=p.b,E=z,k=(++n<<3)-8+b(g);!((k-=z)<w);){var A=k>>3;if(h[++s]=p.s[d+=(r[A]|r[A+1]<<8)>>(7&k)&(1<<z)-1],(k-=E)<w)break;h[++s]=p.s[m+=(r[A=k>>3]|r[A+1]<<8)>>(7&k)&(1<<E)-1],z=p.n[d],d=p.t[d],E=p.n[m],m=p.t[m]}++s>255&&f(0)}else{for(s=u-127;a<s;a+=2){var T=r[++n];h[a]=T>>4,h[a+1]=15&T}++n}var x=0;for(a=0;a<s;++a)(I=h[a])>11&&f(0),x+=I&&1<<I-1;var F=b(x)+1,S=1<<F,B=S-x;for(B&B-1&&f(0),h[s++]=b(B)+1,a=0;a<s;++a){var I;++l[h[a]=(I=h[a])&&F+1-I]}var U=new t(S<<1),D=U.subarray(0,S),M=U.subarray(S);for(v[F]=0,a=F;a>0;--a){var W=v[a];o(M,a,W,v[a-1]=W+l[a]*(1<<F-a))}for(v[0]!=S&&f(0),a=0;a<s;++a){var O=h[a];if(O){var j=v[O];o(D,a,j,v[O]=j+(1<<F-O))}}return[n,{n:M,b:F,s:D}]},w=y(new t([81,16,99,140,49,198,24,99,12,33,196,24,99,102,102,134,70,146,4]),0,6)[1],g=y(new t([33,20,196,24,99,140,33,132,16,66,8,33,132,16,66,8,33,68,68,68,68,68,68,68,68,36,9]),0,6)[1],d=y(new t([32,132,16,66,102,70,68,68,68,68,36,73,2]),0,5)[1],m=function(r,t){for(var e=r.length,n=new s(e),a=0;a<e;++a)n[a]=t,t+=1<<r[a];return n},z=new t(new s([0,0,0,0,16843009,50528770,134678020,202050057,269422093]).buffer,0,36),E=m(z,0),k=new t(new s([0,0,0,0,0,0,0,0,16843009,50528770,117769220,185207048,252579084,16]).buffer,0,53),A=m(k,3),T=function(r,t,e){var n=r.length,a=t.length,s=r[n-1],i=(1<<e.b)-1,o=-e.b;s||f(0);for(var u=0,h=e.b,l=(n<<3)-8+b(s)-h,v=-1;l>o&&v<a;){var c=l>>3;t[++v]=e.s[u=(u<<h|(r[c]|r[c+1]<<8|r[c+2]<<16)>>(7&l))&i],l-=h=e.n[u]}l==o&&v+1==a||f(0)},x=function(r,t,e){var n=6,a=t.length+3>>2,s=a<<1,i=a+s;T(r.subarray(n,n+=r[0]|r[1]<<8),t.subarray(0,a),e),T(r.subarray(n,n+=r[2]|r[3]<<8),t.subarray(a,s),e),T(r.subarray(n,n+=r[4]|r[5]<<8),t.subarray(s,i),e),T(r.subarray(n),t.subarray(i),e)},F=function(r,n,a){var s,u=n.b,h=r[u],l=h>>1&3;n.l=1&h;var v=h>>3|r[u+1]<<5|r[u+2]<<13,c=(u+=3)+v;if(1==l){if(u>=r.length)return;return n.b=u+1,a?(o(a,r[u],n.y,n.y+=v),a):o(new t(v),r[u])}if(!(c>r.length)){if(0==l)return n.b=c,a?(a.set(r.subarray(u,c),n.y),n.y+=v,a):i(r,u,c);if(2==l){var m=r[u],F=3&m,S=m>>2&3,B=m>>4,I=0,U=0;F<2?1&S?B|=r[++u]<<4|(2&S&&r[++u]<<12):B=m>>3:(U=S,S<2?(B|=(63&r[++u])<<4,I=r[u]>>6|r[++u]<<2):2==S?(B|=r[++u]<<4|(3&r[++u])<<12,I=r[u]>>2|r[++u]<<6):(B|=r[++u]<<4|(63&r[++u])<<12,I=r[u]>>6|r[++u]<<2|r[++u]<<10)),++u;var D=a?a.subarray(n.y,n.y+n.m):new t(n.m),M=D.length-B;if(0==F)D.set(r.subarray(u,u+=B),M);else if(1==F)o(D,r[u++],M);else{var W=n.h;if(2==F){var O=p(r,u);I+=u-(u=O[0]),n.h=W=O[1]}else W||f(0);(U?x:T)(r.subarray(u,u+=I),D.subarray(M),W)}var j=r[u++];if(j){255==j?j=32512+(r[u++]|r[u++]<<8):j>127&&(j=j-128<<8|r[u++]);var C=r[u++];3&C&&f(0);for(var H=[g,d,w],L=2;L>-1;--L){var Z=C>>2+(L<<1)&3;if(1==Z){var q=new t([0,0,r[u++]]);H[L]={s:q.subarray(2,3),n:q.subarray(0,1),t:new e(q.buffer,0,1),b:0}}else 2==Z?(u=(s=y(r,u,9-(1&L)))[0],H[L]=s[1]):3==Z&&(n.t||f(0),H[L]=n.t[L])}var G=n.t=H,J=G[0],K=G[1],N=G[2],P=r[c-1];P||f(0);var Q=(c<<3)-8+b(P)-N.b,R=Q>>3,V=0,X=(r[R]|r[R+1]<<8)>>(7&Q)&(1<<N.b)-1,Y=(r[R=(Q-=K.b)>>3]|r[R+1]<<8)>>(7&Q)&(1<<K.b)-1,$=(r[R=(Q-=J.b)>>3]|r[R+1]<<8)>>(7&Q)&(1<<J.b)-1;for(++j;--j;){var _=N.s[X],rr=N.n[X],tr=J.s[$],er=J.n[$],nr=K.s[Y],ar=K.n[Y],sr=1<<nr,ir=sr+((r[R=(Q-=nr)>>3]|r[R+1]<<8|r[R+2]<<16|r[R+3]<<24)>>>(7&Q)&sr-1);R=(Q-=k[tr])>>3;var or=A[tr]+((r[R]|r[R+1]<<8|r[R+2]<<16)>>(7&Q)&(1<<k[tr])-1);R=(Q-=z[_])>>3;var ur=E[_]+((r[R]|r[R+1]<<8|r[R+2]<<16)>>(7&Q)&(1<<z[_])-1);if(R=(Q-=rr)>>3,X=N.t[X]+((r[R]|r[R+1]<<8)>>(7&Q)&(1<<rr)-1),R=(Q-=er)>>3,$=J.t[$]+((r[R]|r[R+1]<<8)>>(7&Q)&(1<<er)-1),R=(Q-=ar)>>3,Y=K.t[Y]+((r[R]|r[R+1]<<8)>>(7&Q)&(1<<ar)-1),ir>3)n.o[2]=n.o[1],n.o[1]=n.o[0],n.o[0]=ir-=3;else{var hr=ir-(0!=ur);hr?(ir=3==hr?n.o[0]-1:n.o[hr],hr>1&&(n.o[2]=n.o[1]),n.o[1]=n.o[0],n.o[0]=ir):ir=n.o[0]}for(L=0;L<ur;++L)D[V+L]=D[M+L];M+=ur;var fr=(V+=ur)-ir;if(fr<0){var lr=-fr,vr=n.e+fr;for(lr>or&&(lr=or),L=0;L<lr;++L)D[V+L]=n.w[vr+L];V+=lr,or-=lr,fr=0}for(L=0;L<or;++L)D[V+L]=D[fr+L];V+=or}if(V!=M)for(;M<D.length;)D[V++]=D[M++];else V=D.length;a?n.y+=V:D=i(D,0,V)}else if(a){if(n.y+=B,M)for(L=0;L<B;++L)D[L]=D[M+L]}else M&&(D=i(D,M));return n.b=c,D}f(2)}},S=function(r,e){if(1==r.length)return r[0];for(var n=new t(e),a=0,s=0;a<r.length;++a){var i=r[a];n.set(i,s),s+=i.length}return n};function B(r,t){for(var e=[],n=+!t,a=0,s=0;r.length;){var i=c(r,n||t);if("object"==typeof i){for(n?(t=null,i.w.length==i.u&&(e.push(t=i.w),s+=i.u)):(e.push(t),i.e=0);!i.l;){var o=F(r,i,t);o||f(5),t?i.e=i.y:(e.push(o),s+=o.length,u(i.w,0,o.length),i.w.set(o,i.w.length-o.length))}a=i.b+4*i.c}else a=i;r=r.subarray(a)}return S(e,s)}_e.decompress=B;var I=function(){function r(r){this.ondata=r,this.c=[],this.l=0,this.z=0}return r.prototype.push=function(r,e){if("number"==typeof this.s){var n=Math.min(r.length,this.s);r=r.subarray(n),this.s-=n}var a=r.length+this.l;if(!this.s){if(e){if(!a)return void this.ondata(new t(0),!0);a<5&&f(5)}else if(a<18)return this.c.push(r),void(this.l=a);if(this.l&&(this.c.push(r),r=S(this.c,a),this.c=[],this.l=0),"number"==typeof(this.s=c(r)))return this.push(r,e)}if("number"!=typeof this.s){if(a<(this.z||3))return e&&f(5),this.c.push(r),void(this.l=a);if(this.l&&(this.c.push(r),r=S(this.c,a),this.c=[],this.l=0),!this.z&&a<(this.z=2&r[this.s.b]?4:3+(r[this.s.b]>>3|r[this.s.b+1]<<5|r[this.s.b+2]<<13)))return e&&f(5),this.c.push(r),void(this.l=a);for(this.z=0;;){var s=F(r,this.s);if(!s){e&&f(5);var i=r.subarray(this.s.b);return this.s.b=0,this.c.push(i),void(this.l+=i.length)}if(this.ondata(s,!1),u(this.s.w,0,s.length),this.s.w.set(s,this.s.w.length-s.length),this.s.l){var o=r.subarray(this.s.b);return this.s=4*this.s.c,void this.push(o,e)}}}else e&&f(5)},r}();_e.Decompress=I;return _e})
/*FZSTD-END*/
}
