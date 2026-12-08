// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// NitroOS browser demo: the page's end of the guest's TLS connections (a small TLS 1.2 server in the page).
//
// Why this exists: a web page cannot open a TCP connection, so the guest's "https://host/..." cannot travel to the host as it is.
// The page therefore answers the guest's TLS itself, reads the HTTP request inside, and performs the real request with the browser's own
// https (fetch). For the guest to accept the page as "host", the page shows a certificate for that name signed by a DEMO-ONLY authority
// whose PRIVATE KEY IS PUBLIC (it is in this page's config/demo-ca.json: it has to be, the page signs with it). Only the demo's disk
// overlay trusts that authority; no NitroOS image, ISO or default trust store contains it. The hop that crosses the internet is the
// browser's own verified https, never this one: this hop never leaves the visitor's tab.
//
// Scope: TLS 1.2 only, one cipher suite (ECDHE-RSA with AES-128-GCM and SHA-256, P-256), extended master secret, no resumption, no
// renegotiation, no client certificates. All secret-key operations use the browser's WebCrypto. The same file runs in node (tests and
// the state-making helper).
(function (root) {
  'use strict';
  const subtle = (root.crypto && root.crypto.subtle) || null;
  const rnd = n => root.crypto.getRandomValues(new Uint8Array(n));
  const enc = new TextEncoder();
  function cat() {
    let n = 0; for (let i = 0; i < arguments.length; i++) n += arguments[i].length;
    const o = new Uint8Array(n); let p = 0;
    for (let i = 0; i < arguments.length; i++) { o.set(arguments[i], p); p += arguments[i].length; }
    return o;
  }
  const u8 = a => (a instanceof Uint8Array ? a : new Uint8Array(a));
  const b64 = s => { if (typeof atob === 'function') { const b = atob(s), o = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) o[i] = b.charCodeAt(i); return o; } return new Uint8Array(Buffer.from(s, 'base64')); };
  const u16 = v => new Uint8Array([(v >> 8) & 255, v & 255]);
  const u24 = v => new Uint8Array([(v >> 16) & 255, (v >> 8) & 255, v & 255]);

  // ---------- DER (just enough to write one certificate and to read two fields of the authority's) ----------
  function derLen(n) { if (n < 128) return new Uint8Array([n]); if (n < 256) return new Uint8Array([0x81, n]); return new Uint8Array([0x82, n >> 8, n & 255]); }
  function der(tag) { const body = cat.apply(null, Array.prototype.slice.call(arguments, 1)); return cat(new Uint8Array([tag]), derLen(body.length), body); }
  function oid(s) {
    const p = s.split('.').map(Number), o = [p[0] * 40 + p[1]];
    for (let i = 2; i < p.length; i++) { let v = p[i]; const t = [v & 127]; while ((v = Math.floor(v / 128)) > 0) t.unshift((v & 127) | 128); o.push.apply(o, t); }
    return der(6, new Uint8Array(o));
  }
  function derRead(b, at) {                        // -> { tag, start (of the value), end, raw }
    const tag = b[at]; let l = b[at + 1], p = at + 2;
    if (l & 128) { const k = l & 127; l = 0; for (let i = 0; i < k; i++) l = l * 256 + b[p++]; }
    return { tag, start: p, end: p + l, raw: b.subarray(at, p + l) };
  }
  const ALG_SHA256_RSA = der(0x30, oid('1.2.840.113549.1.1.11'), der(5));

  // ---------- the demo authority: signs one certificate per host name, on demand ----------
  class Authority {
    constructor(cfg) { this.cfg = cfg; this.certs = new Map(); this.ready = null; }
    init() {
      if (!this.ready) this.ready = (async () => {
        const caDer = b64(this.cfg.cert), tbs = derRead(caDer, derRead(caDer, 0).start);
        let f = derRead(caDer, tbs.start); if (f.tag === 0xa0) f = derRead(caDer, f.end);       // [0] version
        f = derRead(caDer, f.end);                                                              // serial -> signature algorithm
        f = derRead(caDer, f.end);                                                              // issuer
        const validity = derRead(caDer, f.end), subject = derRead(caDer, validity.end);
        this.issuer = subject.raw.slice(); this.validity = validity.raw.slice();                // leaves live exactly as long as the authority
        this.caKey = await subtle.importKey('pkcs8', b64(this.cfg.key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
        const kp = await subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, false, ['sign']);
        this.leafKey = kp.privateKey; this.leafSpki = new Uint8Array(await subtle.exportKey('spki', kp.publicKey));
        const ek = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
        // one key-exchange key for the page's lifetime: this hop stays inside the visitor's tab, so there is nothing for forward secrecy to protect
        this.ecdhKey = ek.privateKey; this.ecdhPub = new Uint8Array(await subtle.exportKey('raw', ek.publicKey));
      })();
      return this.ready;
    }
    certFor(host) {
      host = String(host || 'unknown.invalid').toLowerCase();
      if (!this.certs.has(host)) this.certs.set(host, this.issue(host));
      return this.certs.get(host);
    }
    async issue(host) {
      await this.init();
      const ip = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
      const san = ip ? der(0x87, new Uint8Array([+ip[1], +ip[2], +ip[3], +ip[4]])) : der(0x82, enc.encode(host));
      const ext = (id, critical, value) => der(0x30, oid(id), critical ? der(1, new Uint8Array([255])) : new Uint8Array(0), der(4, value));
      const exts = der(0x30,
        ext('2.5.29.17', false, der(0x30, san)),
        ext('2.5.29.19', true, der(0x30)),                                                      // not an authority
        ext('2.5.29.15', true, der(3, new Uint8Array([5, 0xa0]))),                              // digitalSignature, keyEncipherment
        ext('2.5.29.37', false, der(0x30, oid('1.3.6.1.5.5.7.3.1'))));                          // server authentication only
      const serial = rnd(16); serial[0] = (serial[0] & 0x7f) | 0x40;
      const subject = der(0x30, der(0x31, der(0x30, oid('2.5.4.3'), der(0x0c, enc.encode(host.slice(0, 64))))));
      const tbs = der(0x30, der(0xa0, der(2, new Uint8Array([2]))), der(2, serial), ALG_SHA256_RSA, this.issuer, this.validity, subject, this.leafSpki, der(0xa3, exts));
      const sig = new Uint8Array(await subtle.sign('RSASSA-PKCS1-v1_5', this.caKey, tbs));
      return der(0x30, tbs, ALG_SHA256_RSA, der(3, new Uint8Array([0]), sig));
    }
  }

  // ---------- TLS 1.2 ----------
  async function hmac(key, data) { const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); return new Uint8Array(await subtle.sign('HMAC', k, data)); }
  async function prf(secret, label, seed, n) {
    const k = await subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const ls = cat(enc.encode(label), seed); let a = ls, out = new Uint8Array(0);
    while (out.length < n) { a = new Uint8Array(await subtle.sign('HMAC', k, a)); out = cat(out, new Uint8Array(await subtle.sign('HMAC', k, cat(a, ls)))); }
    return out.subarray(0, n);
  }
  const sha256 = async d => new Uint8Array(await subtle.digest('SHA-256', d));
  const SUITE = 0xc02f;                            // TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256
  const MAX_PLAIN = 16384;

  // cb: { send(Uint8Array): bytes for the guest, data(Uint8Array): decrypted bytes from the guest, close(reason), hostFor(): name when the client sends none }
  class Session {
    constructor(authority, cb) {
      this.au = authority; this.cb = cb; this.buf = new Uint8Array(0); this.hs = new Uint8Array(0); this.msgs = [];
      this.state = 'hello'; this.chain = Promise.resolve(); this.closed = false; this.rseq = 0; this.wseq = 0; this.rkey = null; this.wkey = null;
      this.host = null; this.t0 = Date.now(); this.handshakeMs = 0;
    }
    queue(fn) { this.chain = this.chain.then(() => (this.closed ? undefined : fn())).catch(e => this.fail(String(e && e.message || e))); return this.chain; }
    fail(reason, alert) {
      if (this.closed) return;
      try { if (alert !== 0) this.cb.send(new Uint8Array([21, 3, 3, 0, 2, 2, alert || 80])); } catch (e) {}
      this.closed = true; this.cb.close(reason || 'tls error');
    }
    input(d) { this.queue(() => this.process(u8(d))); }
    write(d) { d = u8(d); return this.queue(async () => { for (let o = 0; o < d.length; o += MAX_PLAIN) this.cb.send(await this.seal(23, d.subarray(o, Math.min(d.length, o + MAX_PLAIN)))); }); }
    close() { return this.queue(async () => { if (this.wkey) this.cb.send(await this.seal(21, new Uint8Array([1, 0]))); this.closed = true; this.cb.close(null); }); }

    async process(d) {
      this.buf = this.buf.length ? cat(this.buf, d) : d;
      while (!this.closed && this.buf.length >= 5) {
        const type = this.buf[0], len = (this.buf[3] << 8) | this.buf[4];
        if (type < 20 || type > 23 || this.buf[1] !== 3 || len > MAX_PLAIN + 2048) return this.fail('not a TLS record', this.state === 'hello' ? 0 : 10);
        if (this.buf.length < 5 + len) return;
        let body = this.buf.subarray(5, 5 + len); this.buf = this.buf.slice(5 + len);
        if (this.rkey) { body = await this.open(type, body); if (!body) return this.fail('bad record MAC', 20); }
        if (type === 22) { this.hs = cat(this.hs, body); await this.handshake(); }
        else if (type === 20) { if (this.state !== 'ccs') return this.fail('unexpected ChangeCipherSpec', 10); this.rkey = this.keys.cKey; this.rseq = 0; this.state = 'finished'; }
        else if (type === 23) { if (this.state !== 'open') return this.fail('early application data', 10); if (body.length) this.cb.data(body); }
        else if (type === 21) { if (this.wkey && body[1] === 0) { try { this.cb.send(await this.seal(21, new Uint8Array([1, 0]))); } catch (e) {} } this.closed = true; return this.cb.close(body[1] === 0 ? null : 'alert ' + body[1] + ' from the guest'); }
      }
    }
    async handshake() {
      while (!this.closed && this.hs.length >= 4) {
        const t = this.hs[0], l = (this.hs[1] << 16) | (this.hs[2] << 8) | this.hs[3];
        if (this.hs.length < 4 + l) return;
        const msg = this.hs.slice(0, 4 + l), b = msg.subarray(4); this.hs = this.hs.slice(4 + l);
        if (t === 1 && this.state === 'hello') { this.msgs.push(msg); await this.clientHello(b); }
        else if (t === 16 && this.state === 'kx') { this.msgs.push(msg); await this.clientKx(b); }
        else if (t === 20 && this.state === 'finished') await this.clientFinished(msg);
        else return this.fail('unexpected handshake message ' + t + ' in state ' + this.state, this.state === 'open' ? 100 : 10);   // 100: no renegotiation
      }
    }
    async clientHello(b) {
      if (b.length < 38) return this.fail('short ClientHello', 50);
      const ver = (b[0] << 8) | b[1]; this.cRandom = b.slice(2, 34);
      let p = 34; p += 1 + b[p];
      const csLen = (b[p] << 8) | b[p + 1]; p += 2; const suites = new Set(); for (let i = 0; i < csLen; i += 2) suites.add((b[p + i] << 8) | b[p + i + 1]); p += csLen;
      p += 1 + b[p];
      const x = { reneg: suites.has(0x00ff), ems: false, pf: false, alpn: null, sigs: null, groups: null };
      if (p + 2 <= b.length) {
        const end = p + 2 + ((b[p] << 8) | b[p + 1]); p += 2;
        while (p + 4 <= end) {
          const et = (b[p] << 8) | b[p + 1], el = (b[p + 2] << 8) | b[p + 3], e = b.subarray(p + 4, p + 4 + el); p += 4 + el;
          if (et === 0 && el > 5 && e[2] === 0) this.host = new TextDecoder().decode(e.subarray(5, 5 + ((e[3] << 8) | e[4]))).toLowerCase();
          else if (et === 0xff01) x.reneg = true;
          else if (et === 23) x.ems = true;
          else if (et === 11) x.pf = true;
          else if (et === 10) { x.groups = new Set(); for (let i = 2; i + 1 < el; i += 2) x.groups.add((e[i] << 8) | e[i + 1]); }
          else if (et === 13) { x.sigs = new Set(); for (let i = 2; i + 1 < el; i += 2) x.sigs.add((e[i] << 8) | e[i + 1]); }
          else if (et === 16) { x.alpn = []; for (let i = 2; i < el;) { x.alpn.push(new TextDecoder().decode(e.subarray(i + 1, i + 1 + e[i]))); i += 1 + e[i]; } }
        }
      }
      if (ver < 0x0303) return this.fail('the client offers no TLS 1.2', 70);
      if (!suites.has(SUITE) || (x.groups && !x.groups.has(23)) || (x.sigs && !x.sigs.has(0x0401))) return this.fail('no common cipher suite (needs ECDHE-RSA-AES128-GCM-SHA256, P-256, RSA-SHA256)', 40);
      if (!this.host) this.host = (this.cb.hostFor && this.cb.hostFor()) || null;
      this.ems = x.ems;
      await this.au.init();
      const cert = await this.au.certFor(this.host);
      this.sRandom = rnd(32);
      let ext = new Uint8Array(0);
      const addExt = (t, d) => { ext = cat(ext, u16(t), u16(d.length), d); };
      if (x.reneg) addExt(0xff01, new Uint8Array([0]));
      if (x.ems) addExt(23, new Uint8Array(0));
      if (x.pf) addExt(11, new Uint8Array([1, 0]));
      if (x.alpn && x.alpn.includes('http/1.1')) addExt(16, cat(u16(9), new Uint8Array([8]), enc.encode('http/1.1')));
      const hsMsg = (t, body) => cat(new Uint8Array([t]), u24(body.length), body);
      const sh = hsMsg(2, cat(new Uint8Array([3, 3]), this.sRandom, new Uint8Array([0]), u16(SUITE), new Uint8Array([0]), ext.length ? cat(u16(ext.length), ext) : new Uint8Array(0)));
      const certMsg = hsMsg(11, cat(u24(cert.length + 3), u24(cert.length), cert));
      const params = cat(new Uint8Array([3, 0, 23, this.au.ecdhPub.length]), this.au.ecdhPub);
      const sig = new Uint8Array(await subtle.sign('RSASSA-PKCS1-v1_5', this.au.leafKey, cat(this.cRandom, this.sRandom, params)));
      const ske = hsMsg(12, cat(params, new Uint8Array([4, 1]), u16(sig.length), sig));
      const done = hsMsg(14, new Uint8Array(0));
      this.msgs.push(sh, certMsg, ske, done);
      const flight = cat(sh, certMsg, ske, done);
      for (let o = 0; o < flight.length; o += MAX_PLAIN) { const part = flight.subarray(o, Math.min(flight.length, o + MAX_PLAIN)); this.cb.send(cat(new Uint8Array([22, 3, 3]), u16(part.length), part)); }
      this.state = 'kx';
    }
    async clientKx(b) {
      if (b.length < 66 || b[0] !== 65 || b[1] !== 4) return this.fail('bad ClientKeyExchange', 47);
      let pms;
      try {
        const pub = await subtle.importKey('raw', b.slice(1, 66), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
        pms = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: pub }, this.au.ecdhKey, 256));
      } catch (e) { return this.fail('bad key share', 47); }
      const all = cat.apply(null, this.msgs);
      const master = this.ems ? await prf(pms, 'extended master secret', await sha256(all), 48) : await prf(pms, 'master secret', cat(this.cRandom, this.sRandom), 48);
      const kb = await prf(master, 'key expansion', cat(this.sRandom, this.cRandom), 40);
      const imp = k => subtle.importKey('raw', k, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
      this.keys = { master, cKey: { k: await imp(kb.slice(0, 16)), iv: kb.slice(32, 36) }, sKey: { k: await imp(kb.slice(16, 32)), iv: kb.slice(36, 40) } };
      this.state = 'ccs';
    }
    async clientFinished(msg) {
      const want = await prf(this.keys.master, 'client finished', await sha256(cat.apply(null, this.msgs)), 12);
      const got = msg.subarray(4); let diff = got.length ^ 12; for (let i = 0; i < 12; i++) diff |= got[i] ^ want[i];
      if (diff) return this.fail('the client Finished does not verify', 51);
      this.msgs.push(msg);
      const vd = await prf(this.keys.master, 'server finished', await sha256(cat.apply(null, this.msgs)), 12);
      this.cb.send(new Uint8Array([20, 3, 3, 0, 1, 1]));
      this.wkey = this.keys.sKey; this.wseq = 0;
      this.cb.send(await this.seal(22, cat(new Uint8Array([20, 0, 0, 12]), vd)));
      this.state = 'open'; this.msgs = null; this.handshakeMs = Date.now() - this.t0;
      if (this.cb.open) this.cb.open(this);
    }
    seqBytes(n) { const s = new Uint8Array(8); let v = n; for (let i = 7; i >= 0; i--) { s[i] = v % 256; v = Math.floor(v / 256); } return s; }
    async seal(type, plain) {
      const seq = this.seqBytes(this.wseq++), iv = cat(this.wkey.iv, seq), aad = cat(seq, new Uint8Array([type, 3, 3]), u16(plain.length));
      const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, this.wkey.k, plain));
      return cat(new Uint8Array([type, 3, 3]), u16(8 + ct.length), seq, ct);
    }
    async open(type, body) {
      if (body.length < 24) return null;
      const seq = this.seqBytes(this.rseq++), iv = cat(this.rkey.iv, body.subarray(0, 8)), aad = cat(seq, new Uint8Array([type, 3, 3]), u16(body.length - 24));
      try { return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 }, this.rkey.k, body.subarray(8))); } catch (e) { return null; }
    }
  }

  const NT = { Authority, Session, available: !!subtle };
  root.NitroTls = NT;
  if (typeof module !== 'undefined' && module.exports) module.exports = NT;
})(typeof globalThis !== 'undefined' ? globalThis : this);
