// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Guest clock resync, page side. A restored guest shows the time the state was saved. There is no clean channel from the page into the guest (no network, serial port or
// shared folder in the pinned build), so the page can pass the time to a small helper program inside the guest ("clock helper", guest/clockhelper.c)
// through the one channel every NT-like system has: the POSITION OF THE MOUSE POINTER, which the helper reads with GetCursorPos.
// Protocol "cursor code v1" (the helper side is guest/clockhelper.c):
//   * the page moves the absolute pointer through cell centres: cell (v, w) = pointer position (16 v + 8, 16 w + 8), v in 0..63, w in 0..31 (11 bits: symbol = v * 32 + w);
//   * a frame is: A=(24,24), B=(1000,488), then d0, d1, d2, each symbol followed by the spacer cell (520, 264); every cell is held `dwell` ms (default 140);
//   * (v2) an optional fourth symbol d3 = 1024 | (idx << 3) | (idx mod 7), idx = UTC offset in minutes / 15 + 48: the helper sets the guest's time zone to that fixed offset;
//   * payload = 33 bits = (T << 6) | (T mod 61) with T = seconds since 2026-01-01T00:00:00Z (27 bits, valid until 2030); d0 = top 11 bits, d1 = middle, d2 = low 11 bits;
//   * after the frame the pointer returns to where the visitor had it.
(function () {
  const N = (window.Nitro = window.Nitro || {});
  const EPOCH = Date.UTC(2026, 0, 1) / 1000, SPACER = [520, 264], A_ = [24, 24], B_ = [1000, 488];
  const cell = s => [16 * (s >> 5) + 8, 16 * (s & 31) + 8];
  // v2: an optional fourth data symbol carries the visitor's UTC offset in 15-minute steps: idx = offset/15 + 48 (0..108, i.e. -12 h .. +15 h); symbol = 1024 | idx << 3 | (idx mod 7).
  const tzSymbol = function (offsetMin) { const idx = Math.max(0, Math.min(108, Math.round(offsetMin / 15) + 48)); return 1024 | (idx << 3) | (idx % 7); };
  const encode = function (date, offsetMin) {
    const T = Math.floor(date.getTime() / 1000) - EPOCH; if (T < 0 || T >= 1 << 27) throw new Error("time out of range");
    const word = BigInt(T) * 64n + BigInt(T % 61); const d = [Number((word >> 22n) & 2047n), Number((word >> 11n) & 2047n), Number(word & 2047n)];
    if (typeof offsetMin === "number") d.push(tzSymbol(offsetMin));
    const pts = [A_, SPACER, B_, SPACER]; for (const s of d) { pts.push(cell(s), SPACER); } return { T, symbols: d, points: pts, offsetMin: typeof offsetMin === "number" ? Math.round(offsetMin / 15) * 15 : null };
  };
  const decode = function (symbols) {  // symbols[3] (optional) = zone symbol
    const word = (BigInt(symbols[0]) << 22n) | (BigInt(symbols[1]) << 11n) | BigInt(symbols[2]); const T = Number(word >> 6n), chk = Number(word & 63n); const z = symbols[3]; let offsetMin = null; if (z !== undefined) { const idx = (z >> 3) & 127; if ((z & 1024) && idx <= 108 && (z & 7) === idx % 7) offsetMin = (idx - 48) * 15; }
    return { T, ok: T % 61 === chk, epochSeconds: T + EPOCH, offsetMin }; };
  N.clock = {
    encode, decode, EPOCH,
    // adapter A must have mouseMove(x, y) (absolute); restoreTo = guest position to return to
    async send(A, date, opts) {
      opts = opts || {}; const dwell = opts.dwell_ms || 140;
      // visitor's wall-clock time: opts.local === false sends UTC only (v1 frame); otherwise the browser's current UTC offset (opts.offset_min overrides, for tests)
      const local = opts.local !== false, off = local ? (typeof opts.offset_min === "number" ? opts.offset_min : -date.getTimezoneOffset()) : undefined;
      /* the helper decodes the last symbol about (symbols * 2) dwells after the start: send that moment's time (rounded) */
      const lastIdx = local ? 10 : 8, e = encode(new Date(date.getTime() + lastIdx * dwell + 100 + 500), off), sleep = ms => new Promise(r => setTimeout(r, ms));
      for (const [x, y] of e.points) { A.mouseMove(x, y); if (opts.onMove) opts.onMove(x, y); await sleep(dwell); }
      const r = opts.restoreTo || [900, 520]; A.mouseMove(r[0], r[1]); await sleep(dwell); return e;
    },
  };
})();
