// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// NitroOS browser demo: the in-page network stack. The guest's network goes either through the visitor's own browser (the "page"
// route, described here) or through a relay (the "relay" route, a Wisp client further down in this file).
//
// The emulator's "nitro" network back end (emulator/patches/0010) hands the guest NIC's Ethernet frames to this file through two rings in
// the WebAssembly memory. This file answers them itself: ARP, DHCP, DNS (DNS-over-HTTPS, or a local answer), ping of the gateway, and TCP:
// a guest connection to port 80 (or 8080) is ended here, its HTTP request is turned into a fetch() by THIS browser (https on the wire,
// the browser's own cross-origin rules), and the answer is streamed back to the guest. Every other TCP port is refused at once (RST),
// other UDP is dropped. On this route nothing goes to a server of the page's operator: the traffic leaves from the visitor's computer.
// The same core runs in node (NitroNet.Stack with a frame callback) to give the guest its lease while the saved state is made.
(function (root) {
  'use strict';
  const NN = {};
  const GW_IP = [192, 168, 86, 1], GUEST_IP = [192, 168, 86, 100], MASK = [255, 255, 255, 0];
  const GW_MAC = [0x52, 0x55, 0xc0, 0xa8, 0x56, 0x01], BCAST = [255, 255, 255, 255, 255, 255];
  const LEASE_S = 7 * 86400, MSS = 1460, RX_WINDOW = 65535, MAX_UNSENT = 256 * 1024;
  const HTTP_PORTS = new Set([80, 8080]), TLS_PORT = 443;
  const NT = root.NitroTls || (typeof require === 'function' ? require('./nitrotls.js') : null);   // the page's end of the guest's TLS (nitrotls.js)
  const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const ipStr = a => a.join('.');
  const be16 = (b, o) => (b[o] << 8) | b[o + 1];
  const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const w16 = (b, o, v) => { b[o] = (v >>> 8) & 255; b[o + 1] = v & 255; };
  const w32 = (b, o, v) => { b[o] = (v >>> 24) & 255; b[o + 1] = (v >>> 16) & 255; b[o + 2] = (v >>> 8) & 255; b[o + 3] = v & 255; };
  const sdiff = (a, b) => (a - b) | 0;            // sequence-number difference, mod 2^32
  const enc = new TextEncoder(), dec = new TextDecoder('latin1');

  function csum(b, o, n, init) {
    let s = init || 0;
    for (let i = 0; i + 1 < n; i += 2) s += (b[o + i] << 8) | b[o + i + 1];
    if (n & 1) s += b[o + n - 1] << 8;
    while (s >>> 16) s = (s & 0xffff) + (s >>> 16);
    return s;
  }
  const fin = s => (~s) & 0xffff;
  function pseudo(src, dst, proto, len) { return ((src[0] << 8) | src[1]) + ((src[2] << 8) | src[3]) + ((dst[0] << 8) | dst[1]) + ((dst[2] << 8) | dst[3]) + proto + len; }

  // private / loopback / link-local / multicast targets are never fetched (Local Network Access prompts, the visitor's own router)
  function privateHost(h) {
    h = String(h || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '' ) return true;
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(h);
    if (m) { const a = +m[1], b = +m[2]; return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b < 32) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b < 128) || a >= 224; }
    if (h.includes(':')) return true;             // IPv6 literals: not offered
    return false;
  }

  class ByteQueue {                                // bytes from snd_una on: unacknowledged + unsent
    constructor() { this.chunks = []; this.bytes = 0; this.off = 0; }
    push(u8) { if (u8.length) { this.chunks.push(u8); this.bytes += u8.length; } }
    drop(n) { this.bytes -= n; while (n > 0) { const c = this.chunks[0], left = c.length - this.off; if (n >= left) { n -= left; this.chunks.shift(); this.off = 0; } else { this.off += n; n = 0; } } }
    peek(at, n) {
      const out = new Uint8Array(n); let o = 0, skip = at + this.off;
      for (const c of this.chunks) { if (skip >= c.length) { skip -= c.length; continue; } const k = Math.min(n - o, c.length - skip); out.set(c.subarray(skip, skip + k), o); o += k; skip = 0; if (o >= n) break; }
      return out;
    }
  }

  // ---------- relay route: a Wisp client (TCP and UDP streams over one WebSocket to a relay server named in config/site.json) ----------
  // Wisp packet: type (1 byte), stream id (4 bytes, little-endian), payload. 1 CONNECT (stream type 1 TCP / 2 UDP, port LE16, host name),
  // 2 DATA, 3 CONTINUE (LE32: packets the client may still send on a TCP stream), 4 CLOSE (reason), 5 INFO (version 2 servers; ignored).
  class Wisp {
    constructor(url, cb, tokenUrl) { this.url = url; this.tokenUrl = tokenUrl || null; this.cb = cb || {}; this.ws = null; this.up = false; this.streams = new Map(); this.nextId = 1; this.credit0 = 0; this.retry = 0; this.want = false; this.timer = 0; this.bytesIn = 0; this.bytesOut = 0; this.lastError = null;
      // held: the relay closed an idle connection; no new one until the PC inside sends something that needs it (wake). demand: the PC asked
      // since the last dial. nextOk: no dial before this time (back-off after a failure). otherTabs: tabs of this browser running the demo
      this.held = false; this.demand = false; this.nextOk = 0; this.otherTabs = 0; this.bc = null; this.tabQ = null;
      try { if (root.BroadcastChannel) { this.bc = new root.BroadcastChannel('nitro-demo-tabs'); this.bc.onmessage = e => { const m = e.data || {}; if (m.q) this.bc.postMessage({ a: m.q }); else if (m.a && this.tabQ && m.a === this.tabQ.id) this.tabQ.n++; }; } } catch (e) { this.bc = null; }
    }
    start() { this.want = true; this.held = false; this.dial(); }
    stop() { this.want = false; this.held = false; clearTimeout(this.timer); this.timer = 0; if (this.ws) try { this.ws.close(); } catch (e) {} this.down('switched off'); }
    async token() {                                                            // the relay hands out a short-lived token for this address and asks for a little work (it keeps other programs' clients out)
      const r = await fetch(this.tokenUrl, { credentials: 'omit', cache: 'no-store' }), j = await r.json();
      if (!j.token) throw new Error(j.error || 'no token');
      const bits = j.bits | 0, S = root.crypto.subtle;
      for (let n = 0; ; n += 32) {
        const hs = await Promise.all(Array.from({ length: 32 }, (_, i) => S.digest('SHA-256', enc.encode(j.token + ':' + (n + i)))));
        for (let i = 0; i < 32; i++) { const h = new Uint8Array(hs[i]); let z = 0; for (const b of h) { if (b === 0) { z += 8; continue; } z += Math.clz32(b) - 24; break; } if (z >= bits) return '?t=' + encodeURIComponent(j.token) + '&n=' + (n + i); }
        if (n > 4e6) throw new Error('proof of work too hard');
      }
    }
    async dial() {
      if (!this.want || this.ws || this.dialing) return;
      let q = ''; this.demand = false; this.gotToken = !this.tokenUrl;
      if (this.tokenUrl) { this.dialing = true; try { q = await this.token(); } catch (e) { this.dialing = false; this.lastError = 'no token (' + String(e && e.message || e) + ')'; this.again(); if (this.cb.state) this.cb.state(false, this.lastError); return; } this.dialing = false; this.gotToken = true; if (!this.want) return; }
      let ws; try { ws = new WebSocket(this.url + q); } catch (e) { this.lastError = String(e && e.message || e); return this.again(); }
      ws.binaryType = 'arraybuffer'; this.ws = ws;
      ws.onmessage = ev => { if (ev.data instanceof ArrayBuffer) this.packet(new Uint8Array(ev.data)); };
      ws.onclose = ev => {
        if (this.ws !== ws) return; this.ws = null;
        // The relay closes a connection that carried nothing for 5 minutes. That is not a fault, and the page does NOT dial again by itself:
        // the next connection opens when the PC inside sends something that needs the relay (wake). An idle or hidden tab holds no connection,
        // so it never takes one of the few connections the relay allows per address.
        if (this.up && !this.streams.size && this.want && !this.timer) { this.lastError = null; this.retry = 0; this.nextOk = 0; this.held = true; this.down('idle'); return; }
        // A dial that never came up although the relay gave a token: the relay refused the WebSocket (it answers the upgrade with 429/503:
        // connections per address, connection rate, daily amount, full). The browser does not show that status, so say what is likely.
        const wasUp = this.up, refused = !wasUp && this.gotToken;
        this.lastError = refused ? 'refused' : 'closed' + (ev && ev.code ? ' (' + ev.code + (ev.reason ? ' ' + ev.reason : '') + ')' : ''); this.held = false; this.down(this.lastError); this.again();
        if (!wasUp) { if (refused) this.countTabs(); else if (this.cb.state) this.cb.state(false, this.lastError); }
      };
      ws.onerror = () => { this.lastError = 'could not connect'; };
    }
    // after a failure: wait at least 30 s, doubling up to 10 min, and dial again only if the PC inside asked for the network meanwhile
    again() { if (!this.want || this.timer) return; const d = Math.min(600000, 30000 * Math.pow(2, this.retry++)); this.nextOk = Date.now() + d; this.timer = setTimeout(() => { this.timer = 0; if (this.demand) this.dial(); }, d); if (this.timer.unref) this.timer.unref(); }
    // the PC inside sent something the relay would carry while it is not up: dial now, or when the back-off allows
    wake() { this.demand = true; if (!this.want || this.ws || this.dialing || this.timer) return; const w = this.nextOk - Date.now(); if (w > 0) { this.timer = setTimeout(() => { this.timer = 0; this.dial(); }, w); if (this.timer.unref) this.timer.unref(); } else this.dial(); }
    // how many other tabs of this browser run the demo (each asks the relay for its own connection): asked once after a refusal
    countTabs() { const done = () => { this.otherTabs = this.tabQ ? this.tabQ.n : 0; this.tabQ = null; if (this.cb.state) this.cb.state(false, this.lastError); };
      if (!this.bc) return done(); this.tabQ = { id: Math.random().toString(36).slice(2), n: 0 }; try { this.bc.postMessage({ q: this.tabQ.id }); } catch (e) {} setTimeout(done, 500); }
    down(why) { const was = this.up; this.up = false; clearInterval(this.alive); this.alive = 0; const all = Array.from(this.streams.values()); this.streams.clear(); for (const st of all) st.cb.close(0x03); if (was && this.cb.state) this.cb.state(false, why); }
    packet(p) {
      if (p.length < 5) return;
      const type = p[0], id = (p[1] | (p[2] << 8) | (p[3] << 16) | (p[4] << 24)) >>> 0, body = p.subarray(5);
      if (type === 3 && body.length >= 4) {
        const n = (body[0] | (body[1] << 8) | (body[2] << 16) | (body[3] << 24)) >>> 0;
        if (id === 0) { this.credit0 = n; if (!this.up) { this.up = true; this.retry = 0; this.held = false; this.nextOk = 0; this.lastError = null; this.keepAlive(); if (this.cb.state) this.cb.state(true); } return; }
        const st = this.streams.get(id); if (st) { st.credit = n; this.flush(st); }
      } else if (type === 2) { const st = this.streams.get(id); if (st) { this.bytesIn += body.length; st.cb.data(body); } }
      else if (type === 4) { const st = this.streams.get(id); if (st) { this.streams.delete(id); st.cb.close(body[0] || 1); } }
    }
    // A proxy in front of the relay may close a WebSocket that is silent for 100 s. Every 40 s without anything sent, one empty DATA packet for a
    // stream number that is never used goes out: the relay ignores it (it does not count as activity for the relay's own idle rule).
    keepAlive() { clearInterval(this.alive); this.sentAt = Date.now(); this.alive = setInterval(() => { if (this.up && Date.now() - this.sentAt >= 40000) this.raw(2, 0xfffffff1, new Uint8Array(0)); }, 10000); if (this.alive.unref) this.alive.unref(); }
    raw(type, id, body) { this.sentAt = Date.now(); const p = new Uint8Array(5 + body.length); p[0] = type; p[1] = id & 255; p[2] = (id >>> 8) & 255; p[3] = (id >>> 16) & 255; p[4] = (id >>> 24) & 255; p.set(body, 5); try { this.ws.send(p); } catch (e) {} }
    open(udp, host, port, cb) {                                               // -> stream { send(u8), close() } or null when the relay is not up
      if (!this.up) return null;
      const id = this.nextId++; if (this.nextId > 0xfffffff0) this.nextId = 1;
      const st = { id, udp, cb, credit: udp ? Infinity : this.credit0, q: [], send: d => { if (!this.streams.has(id)) return; st.q.push(d); this.flush(st); }, close: () => { if (this.streams.delete(id)) this.raw(4, id, new Uint8Array([2])); } };
      this.streams.set(id, st);
      const h = enc.encode(host), b = new Uint8Array(3 + h.length); b[0] = udp ? 2 : 1; b[1] = port & 255; b[2] = port >> 8; b.set(h, 3); this.raw(1, id, b);
      return st;
    }
    flush(st) { while (st.q.length && st.credit > 0) { const d = st.q.shift(); st.credit--; this.bytesOut += d.length; this.raw(2, st.id, d); } }
  }
  NN.Wisp = Wisp;

  // ---------- extension route: requests made by the visitor's browser through the NitroOS network extension (any web site, no cookies) ----------
  // The extension's content script (only on this page's origin) passes window messages { nitroNet: 1, dir: 'req' | 'res', t: ... } on.
  class ExtChannel {
    constructor(onState) {
      this.present = false; this.enabled = false; this.blocked = false; this.wanted = false; this.version = null; this.reqs = new Map(); this.nextId = 1; this.onState = onState || (() => {});
      root.addEventListener('message', e => { if (e.source !== root || e.origin !== root.location.origin) return; const m = e.data; if (m && m.nitroNet === 1 && m.dir === 'res') this.recv(m); });
      this.post({ t: 'hello' });
    }
    post(m) { root.postMessage(Object.assign({ nitroNet: 1, dir: 'req' }, m), root.location.origin); }
    get up() { return this.present && this.enabled; }
    want(on) { this.wanted = !!on; if (this.present) this.post({ t: 'enable', on: this.wanted }); }
    recv(m) {
      if (m.t === 'present') return this.post({ t: 'hello' });
      if (m.t === 'hello' || m.t === 'state') { const first = !this.present; this.present = true; if (m.version) this.version = m.version; this.enabled = !!m.enabled; this.blocked = !!m.blocked;
        if ((first || m.t === 'hello') && this.wanted !== this.enabled && !(this.wanted && this.blocked)) this.post({ t: 'enable', on: this.wanted }); return this.onState(); }
      if (m.t === 'gone') { const was = this.present; this.present = false; this.enabled = false; for (const r of Array.from(this.reqs.values())) r.fail(new Error('the extension went away'));
        // the browser stops an idle extension and starts it again on the next message: ask again (a few times, in case it was removed)
        if (was) this.retries = 0; if ((this.retries = (this.retries || 0) + 1) <= 4) setTimeout(() => this.post({ t: 'hello' }), 300 * this.retries * this.retries);
        return this.onState(); }
      const r = this.reqs.get(m.id); if (!r) return;
      if (m.t === 'head') r.head(m); else if (m.t === 'data') r.data(m); else if (m.t === 'end') r.end(); else if (m.t === 'error') r.fail(new Error(m.message || 'failed'));
    }
    fetch(url, init) {
      return new Promise((resolve, reject) => {
        const id = this.nextId++, q = []; let ended = false, err = null, wake = null, gotHead = false;
        const done = () => { this.reqs.delete(id); };
        const b64u = s => { const b = atob(s), o = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) o[i] = b.charCodeAt(i); return o; };
        const r = {
          head: m => { gotHead = true; const map = new Map(); for (const [k, v] of m.headers || []) map.set(k.toLowerCase(), map.has(k.toLowerCase()) ? map.get(k.toLowerCase()) + ', ' + v : v);
            resolve({ status: m.status, statusText: m.statusText || '', url: m.url, redirected: !!m.redirected, allHeaders: m.headers || [], headers: { get: k => (map.has(k.toLowerCase()) ? map.get(k.toLowerCase()) : null) },
              body: { getReader: () => ({ read: async () => { for (;;) { if (q.length) { const c = q.shift(); this.post({ t: 'ack', id, seq: c.seq }); return { done: false, value: c.u8 }; } if (err) throw err; if (ended) return { done: true }; await new Promise(w => { wake = w; }); } }, cancel: async () => { if (!ended && !err) this.post({ t: 'abort', id }); done(); } }) } }); },
          data: m => { q.push({ seq: m.seq, u8: b64u(m.b64) }); if (wake) { const w = wake; wake = null; w(); } },
          end: () => { ended = true; done(); if (wake) { const w = wake; wake = null; w(); } },
          fail: e => { err = e; done(); if (!gotHead) reject(e); if (wake) { const w = wake; wake = null; w(); } },
        };
        this.reqs.set(id, r);
        if (init.signal) init.signal.addEventListener('abort', () => { if (this.reqs.has(id)) { this.post({ t: 'abort', id }); r.fail(new Error('aborted')); } });
        let body = null; if (init.body && init.body.length) { let t = ''; for (let i = 0; i < init.body.length; i += 0x8000) t += String.fromCharCode.apply(null, init.body.subarray(i, i + 0x8000)); body = btoa(t); }
        this.post({ t: 'fetch', id, url, method: init.method || 'GET', headers: init.headers || [], body });
      });
    }
  }
  NN.ExtChannel = ExtChannel;

  class Stack {
    constructor(opts) {
      // pace_burst/pace_ms: at most this many segments per connection every pace_ms (a bound on how fast the page fills the guest's card, 4 MB/s).
      // It was 2 / 4 ms until 2026-12-06: what looked like the guest dropping bursts was this sender writing into the guest's closed window
      // (see pump); with the window obeyed 20 MB arrive without one retransmission at 8, 16 or unlimited segments per burst, 1.2-1.3 MB/s
      // (the guest's program is the limit), against 0.65 MB/s at 2 / 4 ms. min_rto: the guest's ACKs come within ~10-100 ms.
      this.o = Object.assign({ upgrade: true, dns: 'local', doh_url: 'https://cloudflare-dns.com/dns-query', fetch: null, log: null, pace_burst: 8, pace_ms: 4, min_rto: 300 }, opts || {});
      this.send = this.o.sendFrame;                // (Uint8Array) -> void
      this.fetch = this.o.fetch || ((typeof fetch !== 'undefined') ? fetch.bind(root) : null);
      this.guestMac = null; this.conns = new Map(); this.names = new Map(); this.fakeNext = 1;
      this.stats = { framesIn: 0, framesOut: 0, arp: 0, dhcp: 0, dns: 0, icmp: 0, tcpConns: 0, rst: 0, http: 0, httpFail: 0, bytesToGuest: 0, udpDropped: 0, retrans: 0 };
      this.requests = []; this.leaseAt = null; this.dnsLog = [];
      // tls: { cert, key } (base64 DER) = the demo-only authority whose certificates the demo's disk overlay trusts; without it port 443 is refused as before
      this.tlsAu = (this.o.tls && this.o.tls.cert && this.o.tls.key && NT && NT.available) ? new NT.Authority(this.o.tls) : null; this.tlsLog = [];
      if (this.tlsAu) this.tlsAu.init().catch(e => { this.log('tls: authority unusable: ' + e); this.tlsAu = null; });
      this.stats.tls = 0; this.stats.tlsFail = 0; this.stats.relayConns = 0; this.stats.relayDns = 0;
      // relay: { url: 'wss://...', dns: '1.1.1.1' }: when the relay answers, every guest TCP connection and the DNS questions go through it as they
      // are (the guest's own TLS end to end; the traffic leaves from the relay's address). When it does not, the page route below is used.
      this.relay = null; this.relayOn = false; this.ext = null;
      if (this.o.extension === true && typeof root.addEventListener === 'function' && root.location && typeof root.postMessage === 'function') this.ext = new ExtChannel(() => { this.log('extension: ' + (this.ext.present ? (this.ext.enabled ? 'on' : 'installed, switched off') : 'gone')); if (this.o.onRoute) this.o.onRoute(); });
      if (this.o.relay && this.o.relay.url && (typeof WebSocket !== 'undefined')) { this.relay = new Wisp(this.o.relay.url, { state: (up, why) => { this.log('relay: ' + (up ? 'connected' : 'down: ' + why)); if (this.o.onRoute) this.o.onRoute(); } }, this.o.relay.token === false ? null : (this.o.relay.token_url || this.o.relay.url.replace(/^ws/, 'http') + 'token')); if (this.o.relay.enabled !== false) this.setRelay(true); }
      this.timer = 0;                                                         // the 100 ms TCP timer runs only while a connection exists (idle page: no timer)
    }
    log(s) { if (this.o.log) this.o.log(s); }
    setRelay(on) { if (!this.relay) return; this.relayOn = !!on; this.netNote = null; if (on) this.relay.start(); else this.relay.stop(); if (this.o.onRoute) this.o.onRoute(); }
    relayUp() { return !!(this.relay && this.relayOn && this.relay.up); }
    // a guest packet the relay would carry: when the relay is not up, wake it; true = drop the packet (the relay closed an idle connection and
    // is dialing again: the guest sends its DNS question or SYN again within seconds, then through the relay)
    relayHold() { const R = this.relay; if (!R || !this.relayOn || R.up) return false; R.wake(); return R.held; }
    extUp() { return !!(this.ext && this.ext.up && this.tlsAu); }
    route() { return this.relayUp() ? 'relay' : this.extUp() ? 'ext' : 'page'; }
    armTimer() { if (!this.timer && this.conns.size) { this.timer = setInterval(() => { this.tick(); if (!this.conns.size) { clearInterval(this.timer); this.timer = 0; } }, 100); if (this.timer.unref) this.timer.unref(); } }
    stop() { clearInterval(this.timer); this.timer = 0; for (const c of this.conns.values()) this.closeConn(c); }

    // ---------- Ethernet ----------
    input(f) {
      this.stats.framesIn++;
      if (f.length < 14) return;
      const type = be16(f, 12);
      if (!this.guestMac) this.guestMac = Array.from(f.subarray(6, 12));
      if (type === 0x0806) return this.arp(f);
      if (type === 0x0800) return this.ip(f);
    }
    eth(dstMac, type, payloadLen) {
      const f = new Uint8Array(14 + payloadLen); f.set(dstMac, 0); f.set(GW_MAC, 6); w16(f, 12, type); return f;
    }
    out(f) { this.stats.framesOut++; this.send(f); }

    arp(f) {
      if (f.length < 42 || be16(f, 20) !== 1) return;                        // requests only
      const tip = Array.from(f.subarray(38, 42)), sip = Array.from(f.subarray(28, 32));
      if (ipStr(tip) === ipStr(GUEST_IP) || ipStr(tip) === ipStr(sip) || ipStr(sip) === '0.0.0.0') return;   // never answer for the guest's own address (duplicate check)
      if (tip[0] !== GW_IP[0] || tip[1] !== GW_IP[1] || tip[2] !== GW_IP[2]) return;
      this.stats.arp++;
      const r = this.eth(f.subarray(6, 12), 0x0806, 28), p = 14;
      w16(r, p, 1); w16(r, p + 2, 0x0800); r[p + 4] = 6; r[p + 5] = 4; w16(r, p + 6, 2);
      r.set(GW_MAC, p + 8); r.set(tip, p + 14); r.set(f.subarray(22, 28), p + 18); r.set(sip, p + 24);
      this.out(r);
    }

    // ---------- IPv4 ----------
    ip(f) {
      const p = 14, ihl = (f[p] & 15) * 4, tot = be16(f, p + 2), proto = f[p + 9];
      if ((f[p] >> 4) !== 4 || tot < ihl || 14 + tot > f.length) return;
      if (be16(f, p + 6) & 0x3fff) return;                                   // fragments: not handled
      const src = Array.from(f.subarray(p + 12, p + 16)), dst = Array.from(f.subarray(p + 16, p + 20));
      const body = f.subarray(p + ihl, p + tot);
      if (proto === 1) return this.icmp(src, dst, body, f.subarray(p, p + tot), ihl);
      if (proto === 17) return this.udp(src, dst, body);
      if (proto === 6) return this.tcpIn(src, dst, body);
    }
    ipOut(dstMac, src, dst, proto, payload, ttl) {
      const f = this.eth(dstMac, 0x0800, 20 + payload.length), p = 14;
      f[p] = 0x45; w16(f, p + 2, 20 + payload.length); w16(f, p + 4, (this.ipId = ((this.ipId || 0) + 1) & 0xffff)); f[p + 8] = ttl || 64; f[p + 9] = proto;
      f.set(src, p + 12); f.set(dst, p + 16); w16(f, p + 10, fin(csum(f, p, 20)));
      f.set(payload, p + 20);
      return f;
    }
    toGuest(src, proto, payload, ttl) { this.out(this.ipOut(this.guestMac || BCAST, src, GUEST_IP, proto, payload, ttl)); }

    // ---------- ICMP echo (ping) ----------
    // The gateway (this page's own virtual router) answers itself. An echo to an internet address is real or it is nothing: on the relay route
    // the page asks the relay for ONE real echo to that address (GET <relay>ping) and builds the reply from what came back there: the TTL of
    // the real reply as it arrived at the relay, the guest's own identifier, sequence number and data (an echo reply is a copy by definition;
    // the relay's echo carried the same number of bytes, its own pattern). A lost echo stays lost. The time the PC inside prints is its own
    // clock from send to reply: the whole way guest -> page -> relay -> target and back, never less than the relay measured. Without the relay
    // (page route) a browser cannot send an echo: nothing is answered and a note says why. Echoes with a small TTL (tracert) are refused by
    // the gateway with a real ICMP error instead of a made-up path.
    icmp(src, dst, b, pkt, ihl) {
      if (b.length < 8 || b[0] !== 8) return;                                 // echo requests only
      this.stats.icmp++;
      if (ipStr(dst) === ipStr(GW_IP)) { const r = new Uint8Array(b); r[0] = 0; r[2] = r[3] = 0; w16(r, 2, fin(csum(r, 0, r.length))); return this.toGuest(dst, 1, r); }
      if (dst[0] === GW_IP[0] && dst[1] === GW_IP[1] && dst[2] === GW_IP[2]) return;   // the virtual network has no other machines
      const to = ipStr(dst), ttl = pkt[8], len = b.length - 8, P = this.o.relay && this.o.relay.ping;
      if (!this.relayUp() || !P) return this.note(this.relayUp() ? 'ping: this relay does not offer ping; only the gateway (' + ipStr(GW_IP) + ') answers.' : 'ping: ' + to + ' was not asked. ping needs the NitroOS relay server; through your own browser only the gateway (' + ipStr(GW_IP) + ') answers, a browser cannot send an echo.');
      if (ttl < 32) { this.icmpErr(GW_IP, 3, 13, pkt, ihl); return this.note('tracert does not work in the demo: the gateway refuses echoes with a small TTL (the path would be the relay\'s, not yours). ping works.'); }
      if (len > (P.max_payload || 64)) return this.note('ping: at most ' + (P.max_payload || 64) + ' bytes of data go through the relay; this echo (' + len + ' bytes) was not sent.');
      if ((this.pingOpen | 0) >= 4) return;                                   // the relay allows 2 a second for one visitor; more would only be refused there
      this.pingOpen = (this.pingOpen | 0) + 1; this.stats.ping = (this.stats.ping | 0) + 1;
      const req = new Uint8Array(b), quote = new Uint8Array(pkt), base = (P.url || this.o.relay.url.replace(/^ws/, 'http')) + 'ping', t0 = now();
      const rec = { t: new Date().toISOString(), method: 'PING', url: 'relay://' + to, status: 0, bytes: len, ms: 0, closed_ms: 0 }; this.requests.push(rec); if (this.requests.length > 200) this.requests.shift();
      fetch(base + '?a=' + to + '&s=' + len, { credentials: 'omit', cache: 'no-store' }).then(r => r.json().then(j => [r.status, j])).then(([code, j]) => {
        rec.status = code; rec.ms = rec.closed_ms = Math.round(now() - t0);
        if (j && j.ok === true && j.from === to && j.ttl > 0 && j.ttl < 256) {
          const r = req; r[0] = 0; r[2] = r[3] = 0; w16(r, 2, fin(csum(r, 0, r.length))); this.toGuest(dst, 1, r, j.ttl); rec.rtt = j.ms; rec.ttl = j.ttl; this.stats.pingOk = (this.stats.pingOk | 0) + 1;
          return this.note('ping: ' + to + ' answered the relay' + (j.ms != null ? ' in ' + j.ms + ' ms' : '') + ' (TTL ' + j.ttl + '). The time the PC inside prints also includes the way from your browser to the relay.', 'ok');
        }
        rec.error = (j && (j.why || j.error)) || 'refused';
        if (j && j.why === 'unreachable' && /^\d+\.\d+\.\d+\.\d+$/.test(j.from || '')) {
          const m = { 'Destination Net Unreachable': [3, 0], 'Destination Host Unreachable': [3, 1], 'Destination Protocol Unreachable': [3, 2], 'Destination Port Unreachable': [3, 3], 'Destination Net Prohibited': [3, 9], 'Destination Host Prohibited': [3, 10], 'Packet filtered': [3, 13], 'Time to live exceeded': [11, 0] }[j.text];
          if (m) this.icmpErr(j.from.split('.').map(Number), m[0], m[1], quote, ihl);
          return this.note('ping: ' + j.from + ' told the relay: ' + j.text + '.');
        }
        if (j && j.why === 'timeout') return this.note('ping: ' + to + ' did not answer the relay within ' + (P.timeout_s || 2) + ' s.');
        this.note(code === 429 && j && /daily/.test(j.error || '') ? 'ping: the relay has sent the day\'s number of echoes for your address; no more today.' : code === 429 ? 'ping: too many echoes (the relay sends 2 a second and 60 a minute for one visitor); this one was not sent.' : code === 403 && j && /destination/.test(j.error || '') ? 'ping: the relay sends echoes to public internet addresses only; ' + to + ' was refused.' : 'ping: the relay did not send this echo (' + rec.error + ').');
      }).catch(e => { rec.status = 502; rec.error = String(e && e.message || e); rec.ms = Math.round(now() - t0); this.note('ping: the relay could not be asked (' + rec.error + ').'); }).then(() => { this.pingOpen--; });
    }
    icmpErr(from, type, code, pkt, ihl) {                                     // ICMP error to the guest about ITS packet: header + the first 8 bytes of that packet, as a router sends it
      const q = pkt.subarray(0, Math.min(pkt.length, ihl + 8)), m = new Uint8Array(8 + q.length); m[0] = type; m[1] = code; m.set(q, 8); w16(m, 2, fin(csum(m, 0, m.length)));
      this.toGuest(from, 1, m);
    }
    note(text, kind) {                                                        // one sentence for the network panel; it goes away after a minute. An answered ping does not replace an explanation
      const t = now(); if (kind === 'ok' && this.netNote && this.netNote.kind !== 'ok' && t - this.netNote.t < 15000) return;
      const same = this.netNote && this.netNote.text === text; this.netNote = { text, kind: kind || 'info', t };
      clearTimeout(this.noteTimer); this.noteTimer = setTimeout(() => { this.netNote = null; if (this.o.onRoute) this.o.onRoute(); }, 60000);
      if (!same) { this.log(text); if (this.o.onRoute) this.o.onRoute(); }
    }

    // ---------- UDP: DHCP, DNS ----------
    udp(src, dst, b) {
      if (b.length < 8) return;
      const sp = be16(b, 0), dp = be16(b, 2), data = b.subarray(8, be16(b, 4));
      if (dp === 67) return this.dhcp(data);
      if (dp === 53) { if (ipStr(dst) === ipStr(GW_IP) && this.relayHold()) return; if (this.relayUp() && ipStr(dst) === ipStr(GW_IP) && this.relayDns(src, dst, sp, data)) return; return this.dns(src, dst, sp, data); }
      this.stats.udpDropped++;
    }
    udpOut(srcIp, sp, dstIp, dp, data, dstMac) {
      const u = new Uint8Array(8 + data.length); w16(u, 0, sp); w16(u, 2, dp); w16(u, 4, u.length); u.set(data, 8);
      w16(u, 6, fin(csum(u, 0, u.length, pseudo(srcIp, dstIp, 17, u.length))) || 0xffff);
      this.out(this.ipOut(dstMac || this.guestMac || BCAST, srcIp, dstIp, 17, u));
    }
    dhcp(d) {
      if (d.length < 240 || d[0] !== 1 || be32(d, 236) !== 0x63825363) return;
      let type = 0, i = 240;
      while (i < d.length && d[i] !== 255) { if (d[i] === 0) { i++; continue; } const t = d[i], l = d[i + 1]; if (t === 53) type = d[i + 2]; i += 2 + l; }
      const reply = { 1: 2, 3: 5, 8: 5 }[type];                              // DISCOVER -> OFFER, REQUEST -> ACK, INFORM -> ACK
      if (!reply) return;
      this.stats.dhcp++;
      const r = new Uint8Array(300); r[0] = 2; r[1] = 1; r[2] = 6; r.set(d.subarray(4, 8), 4); r.set(d.subarray(10, 12), 10);
      if (type !== 8) r.set(GUEST_IP, 16); else r.set(d.subarray(12, 16), 12);
      r.set(GW_IP, 20); r.set(d.subarray(28, 44), 28); w32(r, 236, 0x63825363);
      const opts = [[53, [reply]], [54, GW_IP], [51, [LEASE_S >>> 24, (LEASE_S >>> 16) & 255, (LEASE_S >>> 8) & 255, LEASE_S & 255]], [1, MASK], [3, GW_IP], [6, GW_IP],
        [58, [0, 3, 0x75, 0x80]], [59, [0, 5, 0x46, 0]], [15, Array.from(enc.encode('demo'))]];
      let o = 240; for (const [t, v] of opts) { r[o++] = t; r[o++] = v.length; r.set(v, o); o += v.length; } r[o++] = 255;
      this.udpOut(GW_IP, 67, [255, 255, 255, 255], 68, r.subarray(0, Math.max(o, 300)), BCAST);
      if (reply === 5 && type === 3) { this.leaseAt = now(); this.log('dhcp: lease ' + ipStr(GUEST_IP)); if (this.o.onLease) this.o.onLease(); }
    }
    fakeIp(name) {                                                           // local answers: one address per name in 198.18.0.0/15 (benchmark range)
      if (!this.names.has(name)) { const n = this.fakeNext++; this.names.set(name, [198, 18 + ((n >> 16) & 1), (n >> 8) & 255, n & 255]); }
      return this.names.get(name);
    }
    async dns(src, dst, sp, q) {
      if (q.length < 12) return;
      let i = 12; const labels = [];
      while (i < q.length && q[i]) { if (q[i] >= 64) return; labels.push(dec.decode(q.subarray(i + 1, i + 1 + q[i]))); i += 1 + q[i]; }
      const qend = i + 5; if (qend > q.length) return;
      const name = labels.join('.').toLowerCase(), qtype = be16(q, i + 1);
      this.stats.dns++;
      const t0 = now(); let addrs = [], rcode = 0, ptr = null;
      if (qtype === 1) {
        if (name === 'localhost') addrs = [[127, 0, 0, 1]];
        else if (privateHost(name) || !name.includes('.')) rcode = 3;          // single-label names (NetBIOS style) and local names: NXDOMAIN
        else if (this.o.dns === 'doh' && this.fetch) {
          try {
            const r = await this.fetch(this.o.doh_url + '?name=' + encodeURIComponent(name) + '&type=A', { headers: { accept: 'application/dns-json' }, credentials: 'omit', signal: AbortSignal.timeout(5000) });
            const j = await r.json(); rcode = j.Status | 0;
            for (const a of j.Answer || []) if (a.type === 1) { const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a.data); if (m) addrs.push([+m[1], +m[2], +m[3], +m[4]]); }
          } catch (e) { addrs = [this.fakeIp(name)]; }                       // resolver unreachable: a local answer keeps http working
        } else addrs = [this.fakeIp(name)];
        for (const a of addrs) this.names.set('#' + ipStr(a), name);       // address -> name, for HTTP/1.0 requests without a Host line
      }
      if (qtype === 12 && name === GW_IP.slice().reverse().join('.') + '.in-addr.arpa') ptr = 'gateway.demo';
      this.dnsLog.push({ name, qtype, ms: Math.round(now() - t0), answers: addrs.map(ipStr), rcode }); if (this.dnsLog.length > 200) this.dnsLog.shift();
      const ans = addrs.slice(0, 8), pn = ptr ? [].concat(...ptr.split('.').map(l => [l.length, ...enc.encode(l)]), 0) : [];
      const r = new Uint8Array(qend + ans.length * 16 + (ptr ? 12 + pn.length : 0)); r.set(q.subarray(0, qend), 0);
      r[2] = 0x80 | (q[2] & 0x01); r[3] = 0x80 | rcode; w16(r, 4, 1); w16(r, 6, ans.length + (ptr ? 1 : 0)); w16(r, 8, 0); w16(r, 10, 0);
      let o = qend; for (const a of ans) { w16(r, o, 0xc00c); w16(r, o + 2, 1); w16(r, o + 4, 1); w32(r, o + 6, 60); w16(r, o + 10, 4); r.set(a, o + 12); o += 16; }
      if (ptr) { w16(r, o, 0xc00c); w16(r, o + 2, 12); w16(r, o + 4, 1); w32(r, o + 6, 60); w16(r, o + 10, pn.length); r.set(pn, o + 12); }
      this.udpOut(dst, 53, src, sp, r);
    }

    // ---------- TCP ----------
    tcpOut(c, flags, seq, payload, opts) {
      const ol = opts ? opts.length : 0, t = new Uint8Array(20 + ol + (payload ? payload.length : 0));
      w16(t, 0, c.rport); w16(t, 2, c.gport); w32(t, 4, seq >>> 0); w32(t, 8, (flags & 0x10) ? c.rcvNxt >>> 0 : 0);
      t[12] = ((20 + ol) / 4) << 4; t[13] = flags; w16(t, 14, RX_WINDOW);
      if (ol) t.set(opts, 20); if (payload) t.set(payload, 20 + ol);
      w16(t, 16, fin(csum(t, 0, t.length, pseudo(c.rip, GUEST_IP, 6, t.length))));
      this.toGuest(c.rip, 6, t);
    }
    rstFor(src, dst, b) {
      const sp = be16(b, 0), dp = be16(b, 2), seq = be32(b, 4), ack = be32(b, 8), flags = b[13], dl = b.length - (b[12] >> 4) * 4;
      if (flags & 0x04) return;
      this.stats.rst++;
      const c = { rport: dp, gport: sp, rip: dst, rcvNxt: (seq + dl + ((flags & 0x02) ? 1 : 0) + ((flags & 0x01) ? 1 : 0)) >>> 0 };
      if (flags & 0x10) this.tcpOut(c, 0x04, ack, null); else this.tcpOut(c, 0x14, 0, null);
    }
    tcpIn(src, dst, b) {
      if (b.length < 20) return;
      const sp = be16(b, 0), dp = be16(b, 2), seq = be32(b, 4), ack = be32(b, 8), off = (b[12] >> 4) * 4, flags = b[13], wnd = be16(b, 14);
      const data = b.subarray(off), key = ipStr(dst) + ':' + dp + ':' + sp;
      let c = this.conns.get(key);
      if (flags & 0x02 && !(flags & 0x10)) {                                    // SYN
        if (c && c.irs === seq) { this.tcpOut(c, 0x12, c.iss, null, c.synOpts); return; }   // repeated SYN
        if (!privateHost(ipStr(dst)) && this.relayHold()) return;           // held relay: woken, the guest's next SYN goes through it
        const viaRelay = this.relayUp() && !privateHost(ipStr(dst));
        if (!viaRelay && !HTTP_PORTS.has(dp) && !(dp === TLS_PORT && this.tlsAu)) return this.rstFor(src, dst, b);
        let mss = 536, sackOk = false; for (let i = 20; i < off;) { const k = b[i]; if (k === 0) break; if (k === 1) { i++; continue; } if (k === 2) mss = be16(b, i + 2); if (k === 4) sackOk = true; i += b[i + 1] || 1; }
        c = { key, rip: dst, rport: dp, gport: sp, irs: seq, rcvNxt: (seq + 1) >>> 0, iss: (Math.random() * 0xffffffff) >>> 0, peerWnd: wnd, mss: Math.min(mss, MSS),
          q: new ByteQueue(), sndUna: 0, sndNxt: 0, finQueued: false, finSent: false, guestFin: false, req: [], reqBytes: 0, started: false, lastAck: now(), rto: 1000, srtt: 0, rttvar: 0, rttSeq: null, rttT: 0, cwnd: 8 * MSS, ssthresh: 64 * 1024, dup: 0, backAt: -1, born: now(), done: false, wndT: now(),
          // Selective acknowledgements are accepted when the guest offers them: its duplicate acknowledgements then carry a SACK block, which tells them
          // apart from its window updates (no window scaling here: an update often repeats the same window value and would look like a duplicate)
          sackOk, synOpts: sackOk ? [2, 4, MSS >> 8, MSS & 255, 1, 1, 4, 2] : [2, 4, MSS >> 8, MSS & 255] };
        c.sndUna = (c.iss + 1) >>> 0; c.sndNxt = c.sndUna; c.sndMax = c.sndUna;
        this.conns.set(key, c); this.stats.tcpConns++; this.armTimer();
        if (viaRelay) this.relayStart(c); else if (dp === TLS_PORT) this.tlsStart(c);
        this.tcpOut(c, 0x12, c.iss, null, c.synOpts);
        return;
      }
      if (!c) return this.rstFor(src, dst, b);
      if (flags & 0x04) return this.closeConn(c);
      if (flags & 0x10) {                                                      // ACK
        const acked = sdiff(ack, c.sndUna), inflight = sdiff(c.sndMax, c.sndUna);   // sndMax: highest sequence ever sent (an ACK may cover data sent before a go-back)
        let sack = false; if (c.sackOk) for (let i = 20; i < off;) { const k = b[i]; if (k === 0) break; if (k === 1) { i++; continue; } if (k === 5) { sack = true; break; } i += b[i + 1] || 1; }
        if (acked === 0 && inflight > 0 && !data.length && !(flags & 0x01) && wnd === c.peerWnd && (!c.sackOk || sack)) {   // duplicate ACK (a window update is not one): the guest's stack drops what follows a lost segment
          // Three duplicates: the guest holds what came after a hole (its stack keeps out-of-order segments), so ONLY the missing segment is
          // sent again (fast retransmit, RFC 6582); sending the whole window again made every repeated segment a new duplicate and so a new go-back.
          // Not while a recovery is under way: the duplicates of segments that were repeated say nothing new.
          if (++c.dup === 3 && !c.inRec && !(c.rtoRec != null && sdiff(c.sndUna, c.rtoRec) < 0)) {
            this.stats.fastRetrans = (this.stats.fastRetrans || 0) + 1; c.inRec = true; c.recover = c.sndMax; c.rttSeq = null;
            c.ssthresh = Math.max(inflight >> 1, 4 * c.mss); c.cwnd = c.ssthresh; this.resendOne(c);
          }
        }
        if (acked > 0 && acked <= inflight) {
          c.dup = 0; if (!c.inRec) c.cwnd += c.cwnd < c.ssthresh ? Math.min(acked, c.mss) : Math.max(1, (c.mss * c.mss / c.cwnd) | 0);
          let dataAcked = acked; if (c.finSent && ack === c.sndMax) dataAcked--;
          c.q.drop(Math.min(dataAcked, c.q.bytes)); c.sndUna = ack; c.lastAck = now(); if (sdiff(c.sndNxt, ack) < 0) c.sndNxt = ack;
          if (c.inRec) { if (sdiff(ack, c.recover) >= 0) c.inRec = false; else { this.stats.partialAcks = (this.stats.partialAcks || 0) + 1; this.resendOne(c); } }   // a partial acknowledgement: the next hole, at once
          if (c.rtoRec != null && sdiff(ack, c.rtoRec) >= 0) c.rtoRec = null;
          if (c.rttSeq !== null && sdiff(ack, c.rttSeq) >= 0) {              // one RTT sample at a time (Karn: none across a retransmission)
            const m = now() - c.rttT; c.rttSeq = null;
            if (!c.srtt) { c.srtt = m; c.rttvar = m / 2; } else { c.rttvar = 0.75 * c.rttvar + 0.25 * Math.abs(c.srtt - m); c.srtt = 0.875 * c.srtt + 0.125 * m; }
          }
          c.rto = Math.min(Math.max(this.o.min_rto || 1000, c.srtt + 4 * c.rttvar), 5000);
          if (c.finSent && c.sndUna === c.sndMax && c.guestFin) return this.closeConn(c);
        }
        if (wnd !== c.peerWnd || acked > 0) c.wndT = now();
        c.peerWnd = wnd;
      }
      if (data.length) {
        if (seq === c.rcvNxt) { c.rcvNxt = (c.rcvNxt + data.length) >>> 0; this.tcpOut(c, 0x10, c.sndNxt, null); if (c.rs) c.rs.send(new Uint8Array(data)); else if (c.tls) c.tls.input(new Uint8Array(data)); else { c.req.push(new Uint8Array(data)); c.reqBytes += data.length; this.httpMaybe(c); } }
        else this.tcpOut(c, 0x10, c.sndNxt, null);                             // out of order / repeat: duplicate ACK
      }
      if (flags & 0x01) {
        if (sdiff((seq + data.length) >>> 0, c.rcvNxt) === 0 && !c.guestFin) { c.rcvNxt = (c.rcvNxt + 1) >>> 0; c.guestFin = true; }
        this.tcpOut(c, 0x10, c.sndNxt, null);
        if (c.finSent && c.sndUna === c.sndMax) return this.closeConn(c);
        if (c.rs) { if (!c.rsFinT) { c.rsIn = 0; c.rsFinT = setInterval(() => { if (c.done) return clearInterval(c.rsFinT); if (c.rsIn) { c.rsIn = 0; return; } clearInterval(c.rsFinT); c.rs.close(); this.finish(c); }, 2000); } }   // Wisp has no half-close: the far end is closed once it has been quiet for 2 s
        else if (!c.started) { if (c.tls && !c.tlsOpen) this.finish(c); else this.httpMaybe(c, true); }
      }
      this.pump(c);
    }
    pump(c) {
      if (c.done) return;
      // Never past the window the guest announced. It was 'at least one segment' before: the guest's window closes whenever its program reads slower
      // than the page sends (a download program with a 16 KB socket buffer: every 16 KB), the segment sent into the closed window was dropped by
      // the guest, what followed arrived out of order, and the recovery halved the congestion window each time: the 0.7-1 MB/s ceiling (2026-12-06).
      const wnd = Math.min(c.peerWnd, Math.max(c.cwnd, c.mss), this.o.max_inflight || 1e9);
      const burst = this.o.pace_burst || 1e9; let nsent = 0;                  // pacing: at most pace_burst segments, then pace_ms later again
      if (c.paceT) return;
      for (;;) {
        if (nsent >= burst) { c.paceT = setTimeout(() => { c.paceT = 0; this.pump(c); }, this.o.pace_ms || 1); break; }
        const sent = sdiff(c.sndNxt, c.sndUna) - (c.finSent ? 1 : 0), avail = c.q.bytes - sent;
        if (avail <= 0 || sdiff(c.sndNxt, c.sndUna) >= wnd) break;
        const n = Math.min(c.mss, avail, wnd - sdiff(c.sndNxt, c.sndUna)); if (n <= 0) break;
        if (n < c.mss && n < avail && sdiff(c.sndNxt, c.sndUna) > 0) break;     // a sliver of window with data still in flight: wait for the window to open (no tiny segments)
        if (c.rttSeq === null) { c.rttSeq = (c.sndNxt + n) >>> 0; c.rttT = now(); }
        this.tcpOut(c, 0x18, c.sndNxt, c.q.peek(sent, n)); c.sndNxt = (c.sndNxt + n) >>> 0; this.stats.bytesToGuest += n; nsent++;
        if (sdiff(c.sndNxt, c.sndMax) > 0) c.sndMax = c.sndNxt;
        if (!c.sendT) c.sendT = now();
      }
      if (c.finQueued && !c.finSent && sdiff(c.sndNxt, c.sndUna) === c.q.bytes) { this.tcpOut(c, 0x11, c.sndNxt, null); c.sndNxt = (c.sndNxt + 1) >>> 0; c.finSent = true; if (sdiff(c.sndNxt, c.sndMax) > 0) c.sndMax = c.sndNxt; }
      if (c.resume && c.q.bytes - (sdiff(c.sndNxt, c.sndUna) - (c.finSent ? 1 : 0)) < MAX_UNSENT / 2 && c.q.bytes < MAX_UNSENT) { const r = c.resume; c.resume = null; r(); }
    }
    tick() {
      const t = now();
      for (const c of this.conns.values()) {
        if (sdiff(c.sndMax, c.sndUna) > 0 && t - c.lastAck > c.rto) {      // retransmission timeout: back to snd_una with a small window
          this.stats.retrans++; c.rto = Math.min(c.rto * 2, 8000); c.lastAck = t; c.cwnd = 2 * c.mss; c.inRec = false; c.rtoRec = c.sndMax; this.goBack(c, true);
        }
        // closed (or nearly closed) window, nothing in flight, data waiting, and no word from the guest for a while: one byte asks for its window again
        else if (sdiff(c.sndMax, c.sndUna) === 0 && c.peerWnd < c.mss && c.q.bytes > (c.finSent ? 1 : 0) && c.q.bytes > c.peerWnd && t - c.wndT > 1000) {
          c.wndT = t; this.stats.wndProbes = (this.stats.wndProbes || 0) + 1; if (c.peerWnd > 0) this.pump(c); else this.tcpOut(c, 0x10, (c.sndUna - 1) >>> 0, null);
        }
        if (t - c.born > 15 * 60e3 || (c.guestFin && c.finSent && t - c.lastAck > 10e3)) this.closeConn(c);
      }
    }
    resendOne(c) {                                                             // the first unacknowledged segment again; nothing else moves
      const data = Math.min(c.mss, c.q.bytes, sdiff(c.sndMax, c.sndUna) - (c.finSent ? 1 : 0));
      if (data > 0) this.tcpOut(c, 0x18, c.sndUna, c.q.peek(0, data)); else if (c.finSent) this.tcpOut(c, 0x11, c.sndUna, null);
    }
    goBack(c, timeout) {                                                       // go-back-N from snd_una (the guest keeps no out-of-order segments)
      const inflight = sdiff(c.sndMax, c.sndUna); c.ssthresh = Math.max(inflight >> 1, 8 * c.mss); if (!timeout) c.cwnd = c.ssthresh;
      c.rttSeq = null; c.dup = 0; c.backAt = c.sndUna; const wasFin = c.finSent; c.sndNxt = c.sndUna; c.finSent = false; if (wasFin) c.finQueued = true; this.pump(c);
    }
    closeConn(c) { if (c.done) return; c.done = true; if (c.rs) { clearInterval(c.rsFinT); c.rs.close(); } if (c.rec) { c.rec.closed_ms = Math.round(now() - c.t0); c.rec.srtt_ms = Math.round(c.srtt); c.rec.peer_wnd = c.peerWnd; c.rec.cwnd = c.cwnd; } this.conns.delete(c.key); if (c.abort) try { c.abort.abort(); } catch (e) {} if (c.resume) { const r = c.resume; c.resume = null; r(); } }
    write(c, u8) { if (!c.done) { c.q.push(u8); this.pump(c); } }
    waitDrain(c) { return new Promise(r => { if (c.done || c.q.bytes < MAX_UNSENT) return r(); c.resume = r; }); }
    finish(c) { if (!c.done) { c.finQueued = true; this.pump(c); } }

    // ---------- relay route ----------
    relayStart(c) {
      const ip = ipStr(c.rip), name = (c.rip[0] === 198 && (c.rip[1] & 0xfe) === 18) ? this.names.get('#' + ip) : null;   // a local (made-up) address stands for a name
      const rec = { t: new Date().toISOString(), method: 'TCP', url: 'relay://' + (name || ip) + ':' + c.rport, status: 0, bytes: 0, ms: 0, closed_ms: 0 }; c.rec = rec; c.t0 = now(); this.requests.push(rec); if (this.requests.length > 200) this.requests.shift();
      this.stats.relayConns++;
      c.rs = this.relay.open(false, name || ip, c.rport, {
        data: d => { rec.bytes += d.length; c.rsIn = (c.rsIn || 0) + d.length; this.write(c, d); },
        close: reason => { rec.status = reason; rec.ms = Math.round(now() - c.t0); c.rs = { send() {}, close() {} }; if (reason > 2 && !rec.bytes) { this.closeConn(c); this.rstGuest(c); } else this.finish(c); },
      });
      if (!c.rs) { c.rs = { send() {}, close() {} }; this.closeConn(c); this.rstGuest(c); }
    }
    relayDns(src, dst, sp, q) {                                              // the guest's DNS question as it is, to the resolver named in the config, through the relay (UDP stream)
      let done = false; const t0 = now();
      const st = this.relay.open(true, (this.o.relay && this.o.relay.dns) || '1.1.1.1', 53, {
        data: d => { if (done) return; done = true; clearTimeout(tm); st.close(); this.dnsLog.push({ name: '(relay)', qtype: 0, ms: Math.round(now() - t0), answers: [], rcode: d[3] & 15 }); if (this.dnsLog.length > 200) this.dnsLog.shift(); this.udpOut(dst, 53, src, sp, d); },
        close: () => { if (!done) { done = true; clearTimeout(tm); } },
      });
      if (!st) return false;
      const tm = setTimeout(() => { if (!done) { done = true; st.close(); } }, 5000);
      this.stats.relayDns++; st.send(new Uint8Array(q)); return true;
    }

    // ---------- TLS from the guest, ended in the page (port 443) ----------
    tlsStart(c) {
      const rec = { t: new Date().toISOString(), host: null, ok: false, ms: 0, error: null }; this.tlsLog.push(rec); if (this.tlsLog.length > 200) this.tlsLog.shift();
      c.tls = new NT.Session(this.tlsAu, {
        send: d => this.write(c, d),
        data: d => { c.req.push(d); c.reqBytes += d.length; this.httpMaybe(c); },
        open: s => { c.tlsOpen = true; rec.ok = true; rec.host = s.host; rec.ms = s.handshakeMs; this.stats.tls++; },
        close: reason => { if (reason) { rec.error = reason; rec.host = c.tls.host; if (!rec.ok) this.stats.tlsFail++; this.log('tls: ' + reason); } this.finish(c); },
        hostFor: () => this.names.get('#' + ipStr(c.rip)) || ipStr(c.rip),
      });
    }
    appWrite(c, u8) { if (c.tls) return c.tls.write(u8); this.write(c, u8); }
    appFinish(c) { if (c.tls) return c.tls.close(); this.finish(c); }

    // ---------- HTTP -> fetch ----------
    httpMaybe(c, eof) {
      if (c.started) return;
      const all = new Uint8Array(c.reqBytes); let o = 0; for (const x of c.req) { all.set(x, o); o += x.length; } c.req = [all];
      const text = dec.decode(all), he = text.indexOf('\r\n\r\n');
      if (he < 0) { if (eof || c.reqBytes > 64 * 1024) { c.started = true; this.respondText(c, 400, 'Bad Request', 'The request could not be read.'); } return; }
      const lines = text.slice(0, he).split('\r\n'), m = /^([A-Z]+) (\S+) HTTP\/(1\.[01])$/.exec(lines[0]);
      if (!m) { c.started = true; return this.respondText(c, 400, 'Bad Request', 'The request could not be read.'); }
      const hdr = new Map(); for (const l of lines.slice(1)) { const k = l.indexOf(':'); if (k > 0) hdr.set(l.slice(0, k).trim().toLowerCase(), l.slice(k + 1).trim()); }
      if (hdr.get('transfer-encoding')) { c.started = true; return this.respondText(c, 501, 'Not Implemented', 'Chunked request bodies are not supported by the browser network.'); }
      const blen = parseInt(hdr.get('content-length') || '0', 10) || 0;
      if (all.length - (he + 4) < blen) return;                                // wait for the body
      c.started = true;
      this.http(c, m[1], m[2], m[3], hdr, all.slice(he + 4, he + 4 + blen));
    }
    respondText(c, status, reason, msg) {
      const body = enc.encode(msg + '\r\n');
      this.appWrite(c, enc.encode('HTTP/1.1 ' + status + ' ' + reason + '\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ' + body.length + '\r\nConnection: close\r\n\r\n'));
      this.appWrite(c, body); this.appFinish(c);
    }
    async http(c, method, target, ver, hdr, body) {
      const t0 = now(); let host = hdr.get('host') || (c.tls && c.tls.host) || this.names.get('#' + ipStr(c.rip)) || ipStr(c.rip), path = target;
      if (/^https?:\/\//i.test(target)) { const u = new URL(target); host = u.host; path = u.pathname + u.search; }   // proxy form
      const hn = host.replace(/:\d+$/, '');
      const port = /:(\d+)$/.exec(host); const viaExt = this.extUp(); const url = (((this.o.upgrade && !viaExt) || c.tls) ? 'https://' : 'http://') + hn + (port && port[1] !== '80' && port[1] !== '443' ? ':' + port[1] : '') + path;
      const rec = { t: new Date().toISOString(), method, url, status: 0, bytes: 0, ms: 0, closed_ms: 0 }; if (viaExt) rec.via = 'ext'; c.rec = rec; c.t0 = t0; this.requests.push(rec); if (this.requests.length > 200) this.requests.shift();
      this.stats.http++;
      if (privateHost(hn)) { rec.status = 403; this.stats.httpFail++; return this.respondText(c, 403, 'Forbidden', 'The browser demo does not reach addresses on your own network.'); }
      const h = {};                                                              // CORS-safelisted request headers only: anything else would need a preflight
      for (const k of ['accept', 'accept-language', 'content-language']) if (hdr.has(k)) h[k] = hdr.get(k);
      const ct = hdr.get('content-type'); if (ct && /^(application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)/i.test(ct)) h['content-type'] = ct;
      const rg = hdr.get('range'); if (rg && /^bytes=\d+-\d*$/.test(rg)) h.range = rg;
      c.abort = new AbortController();
      let r;
      try {
        if (viaExt) { const all = []; for (const [k, v] of hdr) if (!/^(host|connection|keep-alive|proxy-connection|content-length|transfer-encoding|upgrade|te|expect)$/.test(k)) all.push([k, v]);   // the guest's own headers; the extension drops what a browser may not send (cookies among them)
          r = await this.ext.fetch(url, { method, headers: all, body: (method === 'GET' || method === 'HEAD') ? null : body, signal: c.abort.signal }); }
        else r = await this.fetch(url, { method, headers: h, body: (method === 'GET' || method === 'HEAD') ? undefined : body, credentials: 'omit', redirect: 'follow', cache: 'no-store', mode: 'cors', signal: c.abort.signal });
      } catch (e) {
        rec.status = 502; rec.ms = Math.round(now() - t0); rec.error = String(e && e.message || e); this.stats.httpFail++;
        return this.respondText(c, 502, 'Bad Gateway', viaExt ? 'The browser extension of the demo could not fetch this: ' + rec.error.replace(/[^\x20-\x7e]/g, '?') + '.'
          : 'This download cannot be made from the browser demo on this network route: ' + hn + ' does not let web pages read its files, or it cannot be reached. It works with the other network routes below the screen, and on an installed system.');
      }
      if (r.status === 503 && !r.statusText) {                                // the page's own service worker answers a failed fetch with 503 "Network error: ..."
        const peek = await r.clone().text().catch(() => '');
        if (peek.startsWith('Network error:')) { rec.status = 502; rec.ms = Math.round(now() - t0); rec.error = peek.slice(15, 120); this.stats.httpFail++;
          return this.respondText(c, 502, 'Bad Gateway', 'This download cannot be made from the browser demo on this network route: ' + hn + ' does not let web pages read its files, or it cannot be reached. It works with the other network routes below the screen, and on an installed system.'); }
      }
      rec.status = r.status;
      if (c.done) return;
      if (viaExt && r.redirected && r.url && r.url !== url && (method === 'GET' || method === 'HEAD')) {   // the browser followed a redirect: tell the guest, so that its program asks for the new address itself (relative links, the address bar)
        rec.status = 302; rec.ms = Math.round(now() - t0); rec.redirect = r.url; try { r.body.getReader().cancel(); } catch (e) {}
        await this.appWrite(c, enc.encode('HTTP/1.1 302 Found\r\nLocation: ' + r.url.replace(/[\r\n]/g, '') + '\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')); return this.appFinish(c);
      }
      let head = 'HTTP/1.1 ' + r.status + ' ' + (r.statusText || 'OK').replace(/[\r\n]/g, ' ') + '\r\n', hasLen = false;
      if (viaExt) { for (const [k, v] of r.allHeaders) { if (/^(connection|keep-alive|transfer-encoding|content-encoding)$/i.test(k) || /[\r\n]/.test(v)) continue; if (/^content-length$/i.test(k)) hasLen = true; head += k.replace(/(^|-)\w/g, s => s.toUpperCase()) + ': ' + v + '\r\n'; } }
      else for (const k of ['content-type', 'last-modified', 'content-language', 'expires', 'content-range']) { const v = r.headers.get(k); if (v) head += k.replace(/(^|-)\w/g, s => s.toUpperCase()) + ': ' + v + '\r\n'; }
      const chunked = ver === '1.1' && method !== 'HEAD' && !hasLen;
      head += (chunked ? 'Transfer-Encoding: chunked\r\n' : '') + 'Connection: close\r\n\r\n';
      await this.appWrite(c, enc.encode(head));
      if (method !== 'HEAD' && r.body) {
        const rd = r.body.getReader();
        try {
          for (;;) {
            await this.waitDrain(c); if (c.done) { rd.cancel().catch(() => {}); break; }
            const { done, value } = await rd.read(); if (done) break;
            if (!value || !value.length) continue;
            rec.bytes += value.length;
            if (chunked) { const h = enc.encode(value.length.toString(16) + '\r\n'), b = new Uint8Array(h.length + value.length + 2); b.set(h, 0); b.set(value, h.length); b[b.length - 2] = 13; b[b.length - 1] = 10; await this.appWrite(c, b); }
            else await this.appWrite(c, value);
          }
        } catch (e) { rec.error = String(e && e.message || e); this.closeConn(c); this.rstGuest(c); return; }
        if (chunked) this.appWrite(c, enc.encode('0\r\n\r\n'));
      }
      rec.ms = Math.round(now() - t0);
      this.appFinish(c);
    }
    rstGuest(c) { this.tcpOut(c, 0x14, c.sndNxt, null); }
  }
  NN.Stack = Stack; NN.privateHost = privateHost;

  // ---------- browser glue: the QEMU wasmnet rings ----------
  NN.attachQemu = function (Module, opts) {
    let ptr = 0; try { ptr = Number(Module._nitro_net_shared()); } catch (e) { return null; }
    if (!ptr) return null;
    const heap = Module.nitroHeap || Module.HEAPU8, u8 = heap, i32 = new Int32Array(heap.buffer), b = ptr / 4;
    const F = { magic: 0, ring: 1, tx: 2, txHi: 3, rx: 4, rxHi: 5, txHead: 6, txTail: 7, rxHead: 8, rxTail: 9, wait: 10, linkReq: 11, linkUp: 12 };
    const R = i32[b + F.ring] >>> 0, tx = (i32[b + F.tx] >>> 0) + (i32[b + F.txHi] >>> 0) * 4294967296, rx = (i32[b + F.rx] >>> 0) + (i32[b + F.rxHi] >>> 0) * 4294967296;
    const get = (base, off, n) => { const at = off & (R - 1), first = Math.min(n, R - at), out = new Uint8Array(n); out.set(u8.subarray(base + at, base + at + first)); if (n > first) out.set(u8.subarray(base, base + n - first), first); return out; };
    const put = (base, off, src) => { const at = off & (R - 1), first = Math.min(src.length, R - at); u8.set(src.subarray(0, first), base + at); if (src.length > first) u8.set(src.subarray(first), base); };
    const pend = []; let kickQ = false, enabled = true;
    const kick = () => { if (!kickQ) { kickQ = true; queueMicrotask(() => { kickQ = false; try { Module._nitro_net_kick(); } catch (e) {} }); } };
    function flushOut() {
      while (pend.length) {
        const f = pend[0], need = 4 + ((f.length + 3) & ~3), head = Atomics.load(i32, b + F.rxHead) >>> 0, tail = i32[b + F.rxTail] >>> 0;
        if (R - ((tail - head) >>> 0) < need) { setTimeout(flushOut, 2); break; }
        const l = new Uint8Array(4); new DataView(l.buffer).setUint32(0, f.length, true);
        put(rx, tail, l); put(rx, (tail + 4) >>> 0, f); Atomics.store(i32, b + F.rxTail, (tail + need) | 0); pend.shift();
      }
      kick();
    }
    const stack = new Stack(Object.assign({}, opts, { sendFrame: f => { if (!enabled) return; pend.push(f); if (pend.length === 1) flushOut(); } }));
    function drain() {
      for (;;) {
        const head = i32[b + F.txHead] >>> 0, tail = Atomics.load(i32, b + F.txTail) >>> 0;
        if (head === tail) { Atomics.store(i32, b + F.wait, 1); if ((Atomics.load(i32, b + F.txTail) >>> 0) !== tail) continue; break; }
        const len = new DataView(get(tx, head, 4).buffer).getUint32(0, true);
        const f = get(tx, (head + 4) >>> 0, len);
        Atomics.store(i32, b + F.txHead, (head + 4 + ((len + 3) & ~3)) | 0);
        if (enabled) try { stack.input(f); } catch (e) { console.warn('nitronet', e); }
      }
    }
    Module.nitroNetWake = drain;
    const poll = setInterval(drain, 1000);                                     // fallback only: QEMU wakes the page for every frame it queues
    drain();
    const api = {
      stack, stats: stack.stats, requests: stack.requests, dnsLog: stack.dnsLog, tlsLog: stack.tlsLog,
      setEnabled(on) { enabled = !!on; Atomics.store(i32, b + F.linkReq, on ? 1 : 2); kick(); },
      get enabled() { return enabled; },
      shared: () => ({ tx_frames: i32[b + 13] >>> 0, tx_drops: i32[b + 14] >>> 0, rx_frames: i32[b + 15] >>> 0, rx_queued: i32[b + 16] >>> 0, wakes: i32[b + 17] >>> 0, link_up: i32[b + F.linkUp] }),
      stop() { clearInterval(poll); stack.stop(); Module.nitroNetWake = null; },
    };
    return api;
  };

  // ---------- page hook: attach when the demo's adapter has started; a one-line status under the screen ----------
  if (typeof window !== 'undefined' && window.document) {
    const N = (window.Nitro = window.Nitro || {});
    let inst = N.adapterInstance;
    Object.defineProperty(N, 'adapterInstance', { configurable: true, get: () => inst, set(v) {
      inst = v; if (!v || v.__netWrapped) return; v.__netWrapped = true;
      const start = v.start;
      v.start = async function () {
        const r = await start.apply(this, arguments);
        try {
          const cfg = (N.app && N.app.cfg && N.app.cfg.emulator && N.app.cfg.emulator.network) || {};
          const Mod = v.Module || (Object.getPrototypeOf(v) && Object.getPrototypeOf(v).Module);
          if (cfg.enabled !== false && Mod) {
            N.net = NN.attachQemu(Mod, cfg);
            if (N.net) { if (cfg.start_off) N.net.setEnabled(false); NN.ui(N.net, cfg); }
          }
        } catch (e) { console.warn('nitronet attach failed', e); }
        return r;
      };
    } });
    // The notice BEFORE Start must say where the traffic leaves from. The text in index.html is true for the routes through the visitor's
    // own browser; when the site's configuration names a relay server (the default route then), it is replaced with the relay's truth.
    // before Start: NitroNet.notice(siteConfig) -> { route: 'relay' | 'page' | 'off', short, details } (the same truth the page writes into its notice)
    NN.relayOthers = function (r) {
      r = r || {}; const cf = /^(1\.1\.1\.1|1\.0\.0\.1)$/.test(r.dns || '1.1.1.1'), g = /^(8\.8\.8\.8|8\.8\.4\.4)$/.test(r.dns || ''), who = cf ? 'Cloudflare\'s public DNS service' : g ? 'Google\'s public DNS service' : 'the DNS service at ' + r.dns;
      return (typeof r.via === 'string' && /^[A-Za-z0-9 .\-]{2,40}$/.test(r.via) ? ' The connection between this page and the relay is carried by ' + r.via + ', which can see the same as the relay.' : '') + ' The names the PC looks up are asked by the relay at ' + who + '.';
    };
    NN.notice = function (cfg) {
      const n = cfg && cfg.emulator && cfg.emulator.network; if (!n || n.enabled === false) return { route: 'off', short: 'Network: none. Everything runs on your own computer.', details: 'The PC inside has no network connection. Everything runs on your own computer.' };
      if (n.relay && n.relay.url && n.relay.enabled !== false) { let host = ''; try { host = new URL(n.relay.url).hostname; } catch (e) {}
        return { route: 'relay', short: 'The PC runs on your computer; its internet goes through the NitroOS relay server.', details: 'The PC itself runs on your own computer. Network: the PC inside can go online. Unless you choose otherwise in the Network panel of this page, its connections (web sites, downloads) go from this page to the NitroOS relay server (' + host + ') and leave from that server\'s address, not yours. The relay sees which hosts the PC contacts and how much is sent, not what is inside https; it keeps that with a shortened form of your address for 14 days.' + NN.relayOthers(n.relay) + ' When the relay cannot be reached, the web requests of the PC are made by your browser instead and leave from your own computer; the Network panel of this page says which of the two is in use. There you can also choose "my own browser" yourself or switch the network off.' }; }
      return { route: 'page', short: 'Everything runs on your computer; the PC inside goes online through your browser.', details: 'Everything runs on your own computer. The PC inside can go online through your browser: its web requests (http and https) are made by your browser and leave from your own computer, and the names it looks up are sent to Cloudflare\'s public DNS service. Secure (https) connections of the PC inside end in this page, which shows it a demo-only certificate; your browser then makes the real, verified https request. You can switch the network off below the screen.' };
    };
    if (N.landing && N.landing.fill && !N.landing.__net) {
      N.landing.__net = true; const fill0 = N.landing.fill;
      N.landing.fill = function (cfg) {
        fill0.apply(this, arguments);
        try {
          const n = cfg && cfg.emulator && cfg.emulator.network; if (!n || n.enabled === false || !n.relay || !n.relay.url || n.relay.enabled === false) return;
          const host = new URL(n.relay.url).hostname;
          const tx = 'the PC inside can go online. Unless you choose otherwise in the Network panel of this page, its connections (web sites, downloads) go from this page to the NitroOS relay server (' + host + ') and leave from that server\'s address, not yours. The relay sees which hosts the PC contacts and how much is sent, not what is inside https; it keeps that with a shortened form of your address for 14 days.' + NN.relayOthers(n.relay) + ' When the relay cannot be reached, the web requests of the PC are made by your browser instead and leave from your own computer; the Network panel of this page says which of the two is in use. There you can also choose "my own browser" yourself or switch the network off.';
          const a = document.querySelector('.n-long'); if (a) a.textContent = 'The PC itself runs on your own computer. Network: ' + tx;
          const li = document.getElementById('net-fact'); if (li) { while (li.childNodes.length > 1) li.removeChild(li.lastChild); li.appendChild(document.createTextNode(' ' + tx)); }
        } catch (e) {}
      };
    }
    NN.ui = function (net, cfg) {
      const scr = document.getElementById('screen'); if (!scr || document.getElementById('net-line')) return;
      const d = document.createElement('div'); d.id = 'net-line'; d.style.cssText = 'font:13px system-ui,sans-serif;margin:4px 0;color:#c9d1d9';
      const t = document.createElement('span'), btn = document.createElement('button'); btn.style.cssText = 'margin-left:8px;font-size:12px';
      const resolver = (() => { try { return new URL(cfg.doh_url || net.stack.o.doh_url).hostname; } catch (e) { return 'a public DNS service'; } })();
      const who = /cloudflare/i.test(resolver) ? 'Cloudflare (' + resolver + ')' : /dns\.google/i.test(resolver) ? 'Google (' + resolver + ')' : resolver;
      const st = net.stack, store = (() => { try { return window.localStorage; } catch (e) { return null; } })();
      const pageText = () => {
        const https = !!st.tlsAu;
        return 'Web requests of the PC inside (' + (https ? 'http and https' : 'http only') + ') are made by your browser and leave from your own computer. Only downloads from sites that let other web pages read them work (NitroOS Features does; most web sites do not); other programs (ssh, ftp, ping) cannot connect. '
          + (https ? 'https from inside ends in this page (it shows the PC a demo-only certificate); your browser then makes the real, verified https request. ' : '') + 'Names the PC looks up are sent to ' + who + '.';
      };
      const extText = () => 'Web requests of the PC inside (http and https, any web site) are made by your browser through the NitroOS network extension and leave from your own computer, without your cookies or logins. Other programs (ssh, ftp, ping) cannot connect. https from inside ends in this page (it shows the PC a demo-only certificate); your browser then makes the real, verified https request. Names the PC looks up are sent to ' + who + '.';
      const extHint = () => !(st.ext && st.ext.present && st.tlsAu) ? '' : st.ext.blocked ? ' The NitroOS network extension is installed but blocked with its toolbar button: click it again to reach any web site from your own computer.' : '';
      const relayWhy = () => { const e = (st.relay && st.relay.lastError) || ''; return e === 'refused' ? 'refused' : /switched off/.test(e) ? 'relay-off' : /used up/.test(e) ? 'used-up' : 'fallback'; };
      const retryIn = () => { const s = st.relay ? Math.max(0, Math.round((st.relay.nextOk - Date.now()) / 1000)) : 0; return s > 0 ? 'in about ' + s + ' s' : 'now'; };
      const refusedText = () => { const n = st.relay ? st.relay.otherTabs : 0; return 'Network: unavailable for this tab: the NitroOS relay server refused the connection. '
        + (n > 0 ? 'The demo is open in ' + n + ' other tab' + (n > 1 ? 's' : '') + ' of this browser, and the relay allows only a few connections from one address: close the other tabs. '
                 : 'The relay allows only a few connections from one address (the demo may be open in other tabs, windows or browsers on your network) and a daily amount per address. ')
        + 'It tries again ' + retryIn() + ' when the PC inside needs the network. Until then only web pages work, through this browser. '; };
      const state = () => !net.enabled ? 'off' : st.route() === 'relay' ? 'online' : (st.relay && st.relayOn) ? (st.relay.lastError ? relayWhy() : st.relay.held ? 'standby' : 'connecting') : 'online';
      const short = () => {
        if (!net.enabled) return 'Network: off';
        const r = st.route(); if (r === 'relay') return 'Network: on, through the NitroOS relay server';
        if (st.relay && st.relayOn) { const w = state(); return w === 'standby' ? 'Network: on, through the NitroOS relay server (connects again when the PC inside sends something)' : w === 'refused' ? 'Network: unavailable (the NitroOS relay server refused this tab; ' + ((st.relay.otherTabs | 0) > 0 ? 'the demo is open in ' + st.relay.otherTabs + ' other tab' + (st.relay.otherTabs > 1 ? 's' : '') : 'too many connections from your address or the daily amount is used up') + ')' : w === 'connecting' ? 'Network: connecting to the NitroOS relay server (through this browser until then)' : w === 'relay-off' ? 'Network: on, through this browser (the NitroOS relay server is switched off)' : w === 'used-up' ? 'Network: on, through this browser (the relay\'s daily amount is used up)' : 'Network: on, through this browser for now (the NitroOS relay server does not answer)'; }
        return 'Network: on, through this browser';
      };
      const text = () => text0() + (st.netNote && net.enabled ? ' ' + st.netNote.text : '');
      const text0 = () => {
        if (!net.enabled) return 'Network: off (cable unplugged).';
        const r = st.route();
        if (r === 'relay') return 'Network: on, through the NitroOS relay server. Connections of the PC inside (web sites, downloads) go from this page to that server and leave from ITS address, not yours. It sees which hosts and ports the PC contacts and how much is sent, not what is inside https; it keeps that with a shortened form of your address for 14 days.' + NN.relayOthers(st.o.relay) + ' Web ports only, limited speed.' + (st.o.relay && st.o.relay.ping ? ' ping works too: each echo is sent by the relay and the answer is the real one (the time includes the way from your browser to the relay); tracert does not work.' : '');
        if (st.relay && st.relayOn && state() === 'standby') return 'Network: on, through the NitroOS relay server. Nothing was sent for 5 minutes, so the relay closed the connection; it connects again by itself as soon as the PC inside sends something (the first try may take a few seconds).';
        if (st.relay && st.relayOn && state() === 'refused') return refusedText() + pageText() + extHint();
        if (st.relay && st.relayOn && (state() === 'relay-off' || state() === 'used-up')) return (state() === 'relay-off' ? 'Network: unavailable through the NitroOS relay server: it is switched off at the moment. ' : 'Network: unavailable through the NitroOS relay server: the daily amount for your address (or the relay\'s own) is used up. ')
          + 'It tries again ' + retryIn() + ' when the PC inside needs the network. Until then only web pages work, through this browser. ' + pageText() + extHint();
        const pre = (st.relay && st.relayOn) ? 'Network: on, through this browser for now (the NitroOS relay server does not answer' + (st.relay.lastError ? ': ' + st.relay.lastError : '') + '; trying again). ' : 'Network: on, through this browser. ';
        return pre + (r === 'ext' ? extText() : pageText() + extHint());
      };
      // the route choice: the relay server (when the site names one) or the visitor's own browser (with the extension when it is installed)
      const sel = document.createElement('select'); sel.id = 'net-route'; sel.style.cssText = 'margin-left:8px;font-size:12px'; sel.setAttribute('aria-label', 'Network route');
      const opt = (v, label) => { const o = document.createElement('option'); o.value = v; o.textContent = label; sel.append(o); };
      if (st.relay) opt('relay', 'Route: NitroOS relay server'); opt('own', 'Route: my own browser'); if (st.ext) opt('plain', 'Route: my own browser, without the extension');
      const oPlain = st.ext ? sel.options[sel.options.length - 1] : { }, oOwn = Array.from(sel.options).find(o => o.value === 'own'), extThere = () => !!(st.ext && st.ext.present && st.tlsAu);
      const setMode = m => { if (m === 'relay' && !st.relay) m = 'own'; sel.value = m; if (st.relay) st.setRelay(m === 'relay'); if (st.ext) st.ext.want(m === 'own'); };
      const paint = () => { t.textContent = text(); btn.textContent = net.enabled ? 'Turn network off' : 'Turn network on'; oPlain.hidden = oPlain.disabled = !extThere() && sel.value !== 'plain'; oOwn.textContent = extThere() ? 'Route: my own browser, with the NitroOS network extension' : 'Route: my own browser'; sel.hidden = !net.enabled || (!st.relay && !extThere() && sel.value !== 'plain'); };
      sel.onchange = () => { setMode(sel.value); if (store) try { store.setItem('nitro-net-route', sel.value); } catch (e) {} paint2(); };
      { let pref = null; if (store) try { pref = store.getItem('nitro-net-route'); } catch (e) {} setMode(pref === 'own' || pref === 'relay' || (pref === 'plain' && st.ext) ? pref : (st.relay && st.relayOn ? 'relay' : 'own')); }
      // where to get the extension: only when the site's configuration names an address (config/site.json emulator.network.extension_url; https only)
      const more = document.createElement('a'); more.id = 'net-ext-link'; more.style.cssText = 'margin-left:8px;font-size:12px;color:#8ab4f8'; more.target = '_blank'; more.rel = 'noopener noreferrer'; more.textContent = 'Reach any web site: add the NitroOS network extension'; more.hidden = true;
      if (typeof cfg.extension_url === 'string' && /^https:\/\//.test(cfg.extension_url)) more.href = cfg.extension_url;
      const paint0 = paint, paint1 = () => { paint0(); more.hidden = !more.href || !net.enabled || extThere() || st.route() !== 'page'; };
      // the page's interface (stable): Nitro.net.status() and the window event "nitro-net" (detail = the same object) after every change
      net.status = () => ({ enabled: !!net.enabled, route: !net.enabled ? 'off' : st.route() === 'relay' ? 'relay' : 'page', state: state(), choice: sel.value === 'relay' ? 'relay' : 'page', choices: Array.from(sel.options).filter(o => !o.disabled && (o.value === 'relay' || o.value === 'own')).map(o => o.value === 'relay' ? 'relay' : 'page'), relay_host: st.relay ? (() => { try { return new URL(st.o.relay.url).hostname; } catch (e) { return ''; } })() : null, short: short(), details: text() });
      net.choose = c => { const m = c === 'relay' ? 'relay' : 'own'; if (m === 'relay' && !st.relay) return false; setMode(m); if (store) try { store.setItem('nitro-net-route', m); } catch (e) {} if (!net.enabled) net.setEnabled(true); paint2(); return true; };
      net.setOn = on => { net.setEnabled(!!on); paint2(); };
      let lastSig = ''; const paint2 = () => { paint1(); const s0 = net.status(), sig = JSON.stringify(s0); if (sig !== lastSig) { lastSig = sig; try { window.dispatchEvent(new CustomEvent('nitro-net', { detail: s0 })); } catch (e) {} } };
      st.o.onRoute = paint2; setInterval(() => { if (st.relay && st.relayOn && st.relay.lastError && net.enabled) paint2(); }, 5000);   // the retry time in the line stays true
      btn.onclick = () => { net.setEnabled(!net.enabled); paint2(); }; d.append(t, btn);
      d.append(sel, more); paint2();
      const slot = document.getElementById('net-line-slot');                  // a page that has an element with this id gets the line there (never inside the stage)
      if (slot) slot.appendChild(d); else scr.parentNode.insertBefore(d, scr.nextSibling);
    };
  }
  root.NitroNet = NN;
  if (typeof module !== 'undefined' && module.exports) module.exports = NN;
})(typeof globalThis !== 'undefined' ? globalThis : this);
