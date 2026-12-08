#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// nitro-relay: the network relay of the NitroOS browser demo.
//
// A Wisp server (TCP/UDP streams over one WebSocket; protocol: github.com/MercuryWorkshop/wisp-protocol) for ONE web page. The Wisp protocol
// itself is the unmodified library wisp-js (vendor/wisp-js, LGPL-3.0-or-later, pinned); this file is the policy around it:
//   who may connect   Origin allow-list, a short-lived token bound to the caller's address (GET <path>token) plus a small proof of work,
//                     per-address and global connection caps and rates, a kill switch file
//   where to          public unicast addresses only, checked AFTER name resolution and connected by that address (wisp-js does both; a
//                     second independent check sits in the socket classes below), a port allow-list, never this host's own addresses,
//                     UDP only to the listed DNS resolvers
//   ping              GET <path>ping: ONE ICMP echo to a public IPv4 address for a visitor who has a relay connection open; sent by the
//                     system's ping program (node has no ICMP socket), never to a name, small, slow, counted (off unless ping.enabled)
//   how much          per-connection and global byte rates, per-address and global bytes per day, stream caps, idle and age limits
//   what is written   one line per finished stream and per refusal: time, shortened source address, destination host:port, bytes; no payload
// It listens on 127.0.0.1 behind a TLS front (Caddy, see README) and runs as an unprivileged user. Usage: node nitro-relay.mjs CONFIG.json
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { server as wisp, logging as wispLog } from './vendor/wisp-js/src/entrypoints/server.mjs';

const VERSION = '1.2';
const DEFAULTS = {
  listen_host: '127.0.0.1', listen_port: 6001,
  path: '/wisp/',                                   // the WebSocket path; the token is served at <path>token
  allowed_origins: ['https://demo.nitroos.org'],
  trust_proxy_from: ['127.0.0.1', '::1'],           // peers whose X-Forwarded-For (last entry) is believed: the TLS front on this host
  token: { max_age_s: 120, pow_bits: 12 },          // pow_bits 0 = no proof of work
  ports_allowed: [80, 443, 8080, 8443],             // TCP destination ports; everything else is refused (mail, ssh, telnet, databases, ...)
  dns_resolvers: ['1.1.1.1', '1.0.0.1'],            // UDP is allowed to port 53 of these and to nothing else
  limits: {
    conns_per_addr: 2, conns_new_per_addr_per_min: 12, conns_total: 200,
    streams_per_conn: 48, streams_per_host: 16, streams_new_per_conn_per_min: 600,
    down_bytes_per_s_per_conn: 1000000, up_bytes_per_s_per_conn: 250000, down_bytes_per_s_total: 25000000,
    bytes_per_day_per_addr: 2000000000, bytes_per_day_total: 150000000000,
    connect_timeout_s: 10, stream_idle_s: 120, conn_idle_s: 300, conn_max_age_s: 7200, udp_idle_s: 10,
  },
  ping: { enabled: false,                           // GET <path>ping?a=<IPv4 address>&s=<payload bytes>: one echo, answered with the real result
    per_addr_per_s: 2, per_addr_per_min: 60, per_addr_per_day: 3000, total_per_s: 20, concurrent_total: 16,
    max_payload: 64, timeout_s: 2, command: '/usr/bin/ping' },   // iputils ping; needs net.ipv4.ping_group_range to include this user's group
  kill_switch_file: '/etc/nitro-relay/STOP',        // while this file exists: no new connections, the open ones are closed
  log_addr: 'truncate',                             // 'truncate' (IPv4 /24, IPv6 /48) or 'hash' (keyed hash, new key at every start) or 'none'
  extra_blocked_cidrs: [],                          // more destinations to refuse, e.g. the provider's internal ranges
  allow_cidrs_for_testing: [],                      // TEST ONLY: destinations exempt from the address rules (a local stand-in host); must be empty in production
};

const cfgPath = process.argv[2];
if (!cfgPath) { console.error('usage: node nitro-relay.mjs CONFIG.json'); process.exit(2); }
const user = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const cfg = { ...DEFAULTS, ...user, token: { ...DEFAULTS.token, ...(user.token || {}) }, limits: { ...DEFAULTS.limits, ...(user.limits || {}) }, ping: { ...DEFAULTS.ping, ...(user.ping || {}) } };
const L = cfg.limits;
if (!cfg.path.startsWith('/') || !cfg.path.endsWith('/')) { console.error('config: path must start and end with "/"'); process.exit(2); }
const secret = crypto.randomBytes(32), logKey = crypto.randomBytes(16);   // tokens and hashed log addresses do not survive a restart

// ---------- log (stdout: journald keeps it; no payload, no full address) ----------
function shortAddr(ip) {
  if (cfg.log_addr === 'none') return '-';
  if (cfg.log_addr === 'hash') return crypto.createHmac('sha256', logKey).update(ip).digest('hex').slice(0, 12);
  if (net.isIPv4(ip)) return ip.split('.').slice(0, 3).join('.') + '.0/24';
  return expand6(ip).slice(0, 3).map(x => x.toString(16)).join(':') + '::/48';
}
function log(ev, o) { process.stdout.write(JSON.stringify({ t: new Date().toISOString(), ev, ...o }) + '\n'); }
const refusals = new Map(); let refusalT = 0;
function refused(why, ip) {                          // at most one line per reason per 10 s, with a count
  const k = why; refusals.set(k, (refusals.get(k) || 0) + 1); stats.refused++;
  if (Date.now() - refusalT > 10000) { refusalT = Date.now(); log('refused', { reasons: Object.fromEntries(refusals), last_from: shortAddr(ip) }); refusals.clear(); }
}

// ---------- addresses ----------
function expand6(ip) {
  let [h, t] = ip.split('%')[0].split('::'); const hs = h ? h.split(':') : [], ts = t !== undefined && t ? t.split(':') : [];
  const fix = a => { const o = []; for (const x of a) { if (x.includes('.')) { const p = x.split('.').map(Number); o.push((p[0] << 8) | p[1], (p[2] << 8) | p[3]); } else o.push(parseInt(x, 16)); } return o; };
  const H = fix(hs), T = fix(ts); return t === undefined ? H : [...H, ...new Array(Math.max(0, 8 - H.length - T.length)).fill(0), ...T];
}
function normIp(ip) {                                // IPv4-mapped IPv6 -> IPv4
  if (net.isIPv6(ip)) { const g = expand6(ip); if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.'); }
  return ip;
}
const addrKey = ip => (net.isIPv4(ip) ? ip : expand6(ip).slice(0, 4).map(x => x.toString(16)).join(':') + '::/64');   // one IPv6 /64 = one visitor
const blocked = new net.BlockList(), testAllow = new net.BlockList();
for (const c of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16',
  '198.18.0.0/15', '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4', ...cfg.extra_blocked_cidrs.filter(c => !c.includes(':'))]) { const [a, p] = c.split('/'); blocked.addSubnet(a, +p, 'ipv4'); }
// (IPv4-mapped IPv6 is turned into IPv4 by normIp() first; a '::ffff:0:0/96' rule here would match every IPv4 address in node's BlockList)
for (const c of ['::/127', '64:ff9b::/96', '64:ff9b:1::/48', '100::/64', '2001::/23', '2001:db8::/32', '2002::/16', 'fc00::/7', 'fe80::/10', 'ff00::/8',
  ...cfg.extra_blocked_cidrs.filter(c => c.includes(':'))]) { const [a, p] = c.split('/'); blocked.addSubnet(a, +p, 'ipv6'); }
for (const ifs of Object.values(os.networkInterfaces())) for (const a of ifs || []) blocked.addAddress(a.address.split('%')[0], a.family === 'IPv6' || a.family === 6 ? 'ipv6' : 'ipv4');   // never this host itself
for (const c of cfg.allow_cidrs_for_testing) { const [a, p] = c.split('/'); testAllow.addSubnet(a, +p, a.includes(':') ? 'ipv6' : 'ipv4'); }
function destAllowed(ip) {
  ip = normIp(ip); const fam = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
  if (!fam) return false;
  if (testAllow.check(ip, fam)) return true;
  return !blocked.check(ip, fam);
}

// ---------- budgets ----------
class Bucket {                                       // token bucket in bytes; take() waits while the bucket is in debt
  constructor(rate, burst) { this.rate = rate; this.burst = burst || rate; this.level = this.burst; this.t = Date.now(); }
  async take(n) {
    if (!this.rate) return;
    const now = Date.now(); this.level = Math.min(this.burst, this.level + (now - this.t) * this.rate / 1000); this.t = now; this.level -= n;
    if (this.level < 0) await new Promise(r => setTimeout(r, Math.min(5000, -this.level * 1000 / this.rate)));
  }
}
class Window { constructor(perMin, ms = 60000) { this.perMin = perMin; this.ms = ms; this.hits = []; } ok() { const now = Date.now(); while (this.hits.length && now - this.hits[0] > this.ms) this.hits.shift(); if (this.hits.length >= this.perMin) return false; this.hits.push(now); return true; } }
const addrs = new Map();                             // addrKey -> { conns, newConns: Window, tokens: Window, bytes, day }
const today = () => new Date().toISOString().slice(0, 10);
function addrState(k) { let a = addrs.get(k); if (!a) { a = { conns: 0, newConns: new Window(L.conns_new_per_addr_per_min), tokens: new Window(60), pingS: new Window(cfg.ping.per_addr_per_s, 1000), pingM: new Window(cfg.ping.per_addr_per_min), pings: 0, bytes: 0, day: today() }; addrs.set(k, a); } if (a.day !== today()) { a.day = today(); a.bytes = 0; a.pings = 0; } return a; }
const stats = { started: new Date().toISOString(), conns: 0, conns_total: 0, streams: 0, streams_total: 0, bytes_down: 0, bytes_up: 0, refused: 0, day: today(), bytes_day: 0, pings: 0, pings_total: 0, pings_answered: 0 };
const globalDown = new Bucket(L.down_bytes_per_s_total, L.down_bytes_per_s_total);
function count(ctx, n, dir) {
  if (stats.day !== today()) { stats.day = today(); stats.bytes_day = 0; }
  stats.bytes_day += n; if (dir === 'down') stats.bytes_down += n; else stats.bytes_up += n;
  const a = addrState(ctx.key); a.bytes += n;
  if (a.bytes > L.bytes_per_day_per_addr) ctx.end('the daily amount for this address is used up');
  else if (stats.bytes_day > L.bytes_per_day_total) ctx.end('the relay\'s daily amount is used up');
}
setInterval(() => { for (const [k, a] of addrs) if (!a.conns && (a.day !== today() || (!a.bytes && !a.pings)) && !a.newConns.hits.length) addrs.delete(k); }, 600000).unref();

// ---------- the socket classes handed to wisp-js (one pair per visitor connection, so that every byte is charged to it) ----------
function sockets(ctx) {
  class Tcp {
    constructor(hostname, port) { this.hostname = hostname; this.port = port; this.q = []; this.qBytes = 0; this.wake = null; this.closed = false; this.up = 0; this.down = 0; this.t0 = Date.now(); this.s = null; this.why = ''; }
    async connect(ip) {
      if (ctx.ended) throw new Error('connection ended');
      if (!ctx.newStreams.ok()) { this.why = 'stream rate'; this.done(); throw new Error('too many new streams'); }
      if (!destAllowed(ip) || (this.port === 53 && !cfg.dns_resolvers.includes(normIp(ip)))) { this.why = 'destination refused (' + (net.isIP(this.hostname) ? 'address' : 'resolved to a refused address') + ')'; this.done(); throw new Error('destination refused'); }
      this.ip = normIp(ip); ctx.streams++; stats.streams++; stats.streams_total++; this.counted = true;
      await new Promise((resolve, reject) => {
        const s = this.s = net.connect({ host: this.ip, port: this.port }); s.setNoDelay(true);
        const to = setTimeout(() => { this.why = 'connect timeout'; s.destroy(); reject(new Error('connect timeout')); }, L.connect_timeout_s * 1000);
        s.once('connect', () => { clearTimeout(to); s.setTimeout(L.stream_idle_s * 1000); resolve(); });
        s.on('timeout', () => { this.why = 'idle'; s.destroy(); });
        s.on('data', d => { this.q.push(d); this.qBytes += d.length; if (this.qBytes > 262144) s.pause(); if (this.wake) { const w = this.wake; this.wake = null; w(); } });
        s.on('error', e => { if (!this.why) this.why = e.code || 'error'; });
        s.on('close', () => { clearTimeout(to); this.closed = true; if (this.wake) { const w = this.wake; this.wake = null; w(); } this.done(); reject(new Error(this.why || 'closed')); });
      });
      ctx.live.add(this);
    }
    async recv() {
      while (!this.q.length) { if (this.closed || ctx.ended) return null; await new Promise(r => { this.wake = r; }); }
      const d = this.q.shift(); this.qBytes -= d.length; if (this.qBytes < 131072 && this.s && !this.closed) this.s.resume();
      await ctx.down.take(d.length); await globalDown.take(d.length);
      this.down += d.length; ctx.touch(); count(ctx, d.length, 'down');
      return ctx.ended ? null : d;
    }
    async send(data) {
      if (!this.s || this.closed) return;
      await ctx.up.take(data.length); this.up += data.length; ctx.touch(); count(ctx, data.length, 'up');
      await new Promise(r => this.s.write(data, r));
    }
    async close() { if (this.s && !this.closed) this.s.destroy(); if (this.wake) { const w = this.wake; this.wake = null; w(); } }
    done() { if (this.logged) return; this.logged = true; ctx.live.delete(this); if (this.counted) { ctx.streams--; stats.streams--; }
      log('stream', { from: ctx.short, to: this.hostname + ':' + this.port, proto: 'tcp', up: this.up, down: this.down, ms: Date.now() - this.t0, ...(this.why ? { end: this.why } : {}) }); }
    pause() {} resume() {}
  }
  class Udp {                                        // DNS only: one question, its answer(s), gone after udp_idle_s
    constructor(hostname, port) { this.hostname = hostname; this.port = port; this.q = []; this.wake = null; this.closed = false; this.up = 0; this.down = 0; this.t0 = Date.now(); this.s = null; }
    async connect(ip) {
      ip = normIp(ip);
      if (ctx.ended || this.port !== 53 || !cfg.dns_resolvers.includes(ip) || !ctx.newStreams.ok()) { this.closed = true; log('stream', { from: ctx.short, to: this.hostname + ':' + this.port, proto: 'udp', end: 'refused' }); throw new Error('udp destination refused'); }
      await new Promise((resolve, reject) => {
        const s = this.s = dgram.createSocket(net.isIPv6(ip) ? 'udp6' : 'udp4');
        s.on('error', () => { this.finish(); reject(new Error('udp error')); });
        s.on('message', d => { if (this.down > 65536) return; this.q.push(d); if (this.wake) { const w = this.wake; this.wake = null; w(); } });
        s.connect(53, ip, () => { this.timer = setTimeout(() => this.finish(), L.udp_idle_s * 1000); resolve(); });
      });
    }
    async recv() { while (!this.q.length) { if (this.closed || ctx.ended) return null; await new Promise(r => { this.wake = r; }); } const d = this.q.shift(); this.down += d.length; count(ctx, d.length, 'down'); return d; }
    async send(data) { if (!this.s || this.closed || this.up > 8192 || data.length > 1232) return; this.up += data.length; count(ctx, data.length, 'up'); try { this.s.send(data); } catch (e) {} }
    finish() { if (this.closed) return; this.closed = true; clearTimeout(this.timer); try { this.s.close(); } catch (e) {} if (this.wake) { const w = this.wake; this.wake = null; w(); }
      log('stream', { from: ctx.short, to: this.hostname + ':53', proto: 'udp', up: this.up, down: this.down, ms: Date.now() - this.t0 }); }
    async close() { this.finish(); }
    pause() {} resume() {}
  }
  return { TCPSocket: Tcp, UDPSocket: Udp };
}

// ---------- token (GET <path>token) and proof of work ----------
function mint(key) { const ts = Math.floor(Date.now() / 1000).toString(36), r = crypto.randomBytes(9).toString('base64url'); return ts + '.' + r + '.' + crypto.createHmac('sha256', secret).update(ts + '.' + r + '.' + key).digest('base64url').slice(0, 22); }
const used = new Map();                              // token -> expiry (one connection per token)
setInterval(() => { const now = Date.now(); for (const [t, e] of used) if (e < now) used.delete(t); }, 30000).unref();
function tokenOk(tok, nonce, key) {
  const p = String(tok || '').split('.'); if (p.length !== 3) return 'no token';
  const age = Date.now() / 1000 - parseInt(p[0], 36); if (!(age >= -5 && age <= cfg.token.max_age_s)) return 'token expired';
  const mac = crypto.createHmac('sha256', secret).update(p[0] + '.' + p[1] + '.' + key).digest('base64url').slice(0, 22);
  if (mac.length !== p[2].length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(p[2]))) return 'bad token';
  if (cfg.token.pow_bits > 0) { const h = crypto.createHash('sha256').update(tok + ':' + String(nonce || '')).digest(); let bits = 0; for (const b of h) { if (b === 0) { bits += 8; continue; } bits += Math.clz32(b) - 24; break; } if (bits < cfg.token.pow_bits) return 'no proof of work'; }
  if (used.has(tok)) return 'token already used';
  used.set(tok, Date.now() + (cfg.token.max_age_s + 10) * 1000); return null;
}

// ---------- ping (GET <path>ping): one real ICMP echo per request, by the system's ping program ----------
// The caller gives a NUMERIC IPv4 address (never a name) and a payload size. The address is rebuilt from its four numbers, checked by the same
// rule as every TCP destination (public unicast only, never this host) and handed to ping as one argument (execFile: no shell). The answer is
// what ping printed: the replying address, the TTL of the reply as it arrived HERE and the time measured HERE; nothing is made up, a lost
// echo is reported as lost. The payload of the echo is ping's own pattern of the requested size, not the visitor's bytes.
const pingGlobal = new Window(cfg.ping.total_per_s, 1000);
function ipv4Strict(a) { const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(a || '')); if (!m) return null; const n = m.slice(1).map(Number); return n.every(x => x <= 255) ? n.join('.') : null; }
function pingOnce(ip, size) {
  return new Promise(resolve => {
    execFile(cfg.ping.command, ['-4', '-n', '-c', '1', '-W', String(cfg.ping.timeout_s), '-s', String(size), ip],
      { timeout: (cfg.ping.timeout_s + 2) * 1000, killSignal: 'SIGKILL', maxBuffer: 4096, env: { LC_ALL: 'C', PATH: '/usr/bin:/bin' } }, (err, out) => {
        out = String(out || '');
        const ok = /^\d+ bytes from (\d+\.\d+\.\d+\.\d+): icmp_seq=1 ttl=(\d+)(?: time=([\d.]+) ms)?/m.exec(out);
        if (ok && ok[1] === ip) return resolve({ ok: true, from: ok[1], ttl: +ok[2], ms: ok[3] === undefined ? null : +ok[3] });
        const no = /^From (\d+\.\d+\.\d+\.\d+)(?: icmp_seq=1)? ([A-Za-z][A-Za-z ]{3,60})/m.exec(out);          // a router's ICMP error, e.g. "Destination Host Unreachable"
        if (no && destAllowed(no[1])) return resolve({ ok: false, why: 'unreachable', from: no[1], text: no[2].trim() });
        if (err && err.code === 'ENOENT') return resolve({ ok: false, why: 'unavailable' });
        if (err && err.code !== 1) return resolve({ ok: false, why: 'error' });   // ping itself failed (exit 2: no permission, no route; or killed: by this timeout or by the unit's system call filter): not a timeout of the target
        resolve({ ok: false, why: 'timeout' });
      });
  });
}
let pingsRunning = 0;
async function handlePing(req, res, url, ip) {
  const h = { 'Access-Control-Allow-Origin': req.headers.origin, 'Vary': 'Origin', 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
  const say = (code, o) => { res.writeHead(code, h); res.end(JSON.stringify(o)); };
  if (killed()) return say(503, { error: 'the relay is switched off' });
  const key = addrKey(ip), a = addrState(key);
  let ctx = null; for (const c of conns) if (c.key === key && !c.ended) { ctx = c; break; }
  if (!ctx) { refused('ping: no relay connection', ip); return say(403, { error: 'no relay connection from this address' }); }   // the visitor proved itself when it opened that connection (token, proof of work)
  const dst = ipv4Strict(url.searchParams.get('a')), size = Number(url.searchParams.get('s') || 32);
  if (!dst || !Number.isInteger(size) || size < 0 || size > cfg.ping.max_payload) { refused('ping: bad request', ip); return say(400, { error: 'address (numeric IPv4) or size refused' }); }
  if (a.pings >= cfg.ping.per_addr_per_day) { refused('ping: daily count', ip); return say(429, { error: 'the daily number of echoes for this address is used up' }); }
  if (!a.pingS.ok() || !a.pingM.ok()) { refused('ping: rate', ip); return say(429, { error: 'too many echoes' }); }                      // a refused destination below counts too: no free log lines
  if (!destAllowed(dst)) { refused('ping: destination', ip); log('stream', { from: ctx.short, to: dst, proto: 'icmp', end: 'refused' }); return say(403, { error: 'destination refused' }); }
  if (pingsRunning >= cfg.ping.concurrent_total || !pingGlobal.ok()) { refused('ping: relay busy', ip); return say(429, { error: 'the relay is busy' }); }
  a.pings++; pingsRunning++; stats.pings++; stats.pings_total++; ctx.touch(); const t0 = Date.now();
  let r; try { r = await pingOnce(dst, size); } finally { pingsRunning--; stats.pings--; }
  if (r.ok) stats.pings_answered++;
  count(ctx, (size + 28) * (r.ok ? 2 : 1), 'up');                             // charged to the visitor's daily amount like any other traffic
  log('stream', { from: ctx.short, to: dst, proto: 'icmp', up: size + 28, down: r.ok ? size + 28 : 0, ms: Date.now() - t0, ...(r.ok ? { rtt: r.ms, ttl: r.ttl } : { end: r.why }) });
  say(200, r);
}

// ---------- HTTP front ----------
function clientIp(req) {
  let ip = normIp(req.socket.remoteAddress || '');
  if (cfg.trust_proxy_from.map(normIp).includes(ip)) { const x = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean).pop(); if (x && net.isIP(x)) ip = normIp(x); }
  return ip;
}
const originOk = req => cfg.allowed_origins.includes(req.headers.origin || '');
const killed = () => { try { return fs.existsSync(cfg.kill_switch_file); } catch (e) { return false; } };
const conns = new Set();

wisp.options.allow_private_ips = false; wisp.options.allow_loopback_ips = false; wisp.options.allow_direct_ip = true;
wisp.options.port_whitelist = [...cfg.ports_allowed, 53]; wisp.options.stream_limit_total = L.streams_per_conn; wisp.options.stream_limit_per_host = L.streams_per_host;
wisp.options.allow_udp_streams = true; wisp.options.allow_tcp_streams = true; wisp.options.dns_result_order = 'ipv4first'; wisp.options.parse_real_ip = false;
wisp.options.wisp_motd = 'NitroOS browser demo relay: web ports only, limited speed and volume.';
if (cfg.allow_cidrs_for_testing.length) { wisp.options.allow_private_ips = true; console.error('WARNING: allow_cidrs_for_testing is set: THIS IS A TEST CONFIGURATION, not for a public host'); }
wispLog.set_level(wispLog.ERROR);                    // the library's own log names full destinations per connection id; ours replaces it

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x'), ip = clientIp(req);
  if (url.pathname === cfg.path + 'token' && req.method === 'GET') {
    if (!originOk(req)) { refused('token: origin', ip); res.writeHead(403); return res.end('forbidden\n'); }
    const h = { 'Access-Control-Allow-Origin': req.headers.origin, 'Vary': 'Origin', 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
    if (killed()) { res.writeHead(503, h); return res.end('{"error":"the relay is switched off"}'); }
    if (!addrState(addrKey(ip)).tokens.ok()) { refused('token: rate', ip); res.writeHead(429, h); return res.end('{"error":"too many requests"}'); }
    res.writeHead(200, h); return res.end(JSON.stringify({ token: mint(addrKey(ip)), bits: cfg.token.pow_bits, max_age_s: cfg.token.max_age_s }));
  }
  if (url.pathname === cfg.path + 'ping' && req.method === 'GET' && cfg.ping.enabled) {
    if (!originOk(req)) { refused('ping: origin', ip); res.writeHead(403); return res.end('forbidden\n'); }
    return void handlePing(req, res, url, ip).catch(e => { log('error', { msg: 'ping: ' + String(e && e.message || e).slice(0, 200) }); try { res.writeHead(500); res.end(); } catch (e2) {} });
  }
  if (url.pathname === '/healthz') { res.writeHead(killed() ? 503 : 200, { 'Content-Type': 'text/plain' }); return res.end(killed() ? 'stopped\n' : 'ok\n'); }
  res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('NitroOS browser demo relay ' + VERSION + '. Nothing to see here.\n');
});
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://x'), ip = clientIp(req), key = addrKey(ip);
  const deny = (code, why) => { refused(why, ip); socket.end('HTTP/1.1 ' + code + ' Refused\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n' + why + '\n'); };
  if (url.pathname !== cfg.path) return deny(404, 'path');
  if (killed()) return deny(503, 'the relay is switched off');
  if (!originOk(req)) return deny(403, 'origin');
  const a = addrState(key);
  if (!a.newConns.ok()) return deny(429, 'connection rate');
  const bad = tokenOk(url.searchParams.get('t'), url.searchParams.get('n'), key); if (bad) return deny(403, bad);
  if (a.conns >= L.conns_per_addr) return deny(429, 'connections per address');
  if (conns.size >= L.conns_total) return deny(503, 'the relay is full');
  if (a.bytes > L.bytes_per_day_per_addr || stats.bytes_day > L.bytes_per_day_total) return deny(429, 'daily amount used up');
  const ctx = { key, short: shortAddr(ip), streams: 0, live: new Set(), t0: Date.now(), last: Date.now(), ended: false, newStreams: new Window(L.streams_new_per_conn_per_min),
    down: new Bucket(L.down_bytes_per_s_per_conn, Math.max(262144, L.down_bytes_per_s_per_conn / 2)), up: new Bucket(L.up_bytes_per_s_per_conn, 262144),
    touch() { this.last = Date.now(); },
    end(why) { if (this.ended) return; this.ended = true; this.why = why; for (const s of this.live) s.close(); try { socket.destroy(); } catch (e) {} } };
  a.conns++; conns.add(ctx); stats.conns = conns.size; stats.conns_total++;
  log('conn', { from: ctx.short, open: conns.size });
  socket.on('close', () => { if (!conns.delete(ctx)) return; ctx.ended = true; for (const s of ctx.live) s.close(); a.conns--; stats.conns = conns.size; log('conn-end', { from: ctx.short, ms: Date.now() - ctx.t0, ...(ctx.why ? { end: ctx.why } : {}) }); });
  req.url = '/';                                     // wisp-js: a path ending in "/" is Wisp; anything else would be its one-socket "wsproxy" mode, which is never offered here
  wisp.routeRequest(req, socket, head, sockets(ctx));
});
setInterval(() => {
  const now = Date.now(), stop = killed();
  for (const c of conns) {
    if (stop) c.end('kill switch');
    else if (now - c.t0 > L.conn_max_age_s * 1000) c.end('maximum age');
    else if (!c.streams && now - c.last > L.conn_idle_s * 1000) c.end('idle');
  }
}, 5000).unref();
process.on('SIGUSR1', () => log('stats', stats));
setInterval(() => log('stats', stats), 3600000).unref();
process.on('uncaughtException', e => { log('error', { msg: String(e && e.stack || e).slice(0, 600) }); });
process.on('unhandledRejection', e => { log('error', { msg: String(e && e.stack || e).slice(0, 600) }); });
server.listen(cfg.listen_port, cfg.listen_host, () => log('start', { version: VERSION, listen: cfg.listen_host + ':' + cfg.listen_port, path: cfg.path, origins: cfg.allowed_origins, ports: cfg.ports_allowed, dns: cfg.dns_resolvers, pow_bits: cfg.token.pow_bits, ping: cfg.ping.enabled, kill_switch: cfg.kill_switch_file }));
