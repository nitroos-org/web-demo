// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Touch (and pen) as mouse. One finger: tap = left click, long press = right click, move = drag with the left button held
// (press starts where the finger went down). Two fingers moving together call pan(dx, dy): mouse wheel in fit mode, scrolling the view in actual-size mode.
(function () {
  const N = (window.Nitro = window.Nitro || {});
  const LONG_MS = 550, SLOP = 8;
  N.touch = function (el, c) {
    const pts = new Map();
    let st = null, lastMid = null;
    function mid() { let x = 0, y = 0; pts.forEach(p => { x += p.x; y += p.y; }); return [x / pts.size, y / pts.size]; }
    el.addEventListener("pointerdown", e => {
      if (e.pointerType === "mouse") return;
      e.preventDefault(); c.focus();
      try { el.setPointerCapture(e.pointerId); } catch (x) {}
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 1) {
        st = { id: e.pointerId, x0: e.clientX, y0: e.clientY, down: false, long: false, t: 0 };
        st.t = setTimeout(() => { if (st && !st.down && !st.long && pts.size === 1) { st.long = true; c.rightClick(st.x0, st.y0); } }, LONG_MS);
      } else {                                   // second finger: cancel the single-finger gesture, start wheel mode
        if (st) { clearTimeout(st.t); if (st.down) c.button(0, false); st = null; }
        lastMid = mid();
      }
    });
    el.addEventListener("pointermove", e => {
      if (e.pointerType === "mouse" || !pts.has(e.pointerId)) return;
      e.preventDefault();
      pts.get(e.pointerId).x = e.clientX; pts.get(e.pointerId).y = e.clientY;
      if (pts.size >= 2) {
        const m = mid(); if (lastMid !== null) c.pan(m[0] - lastMid[0], m[1] - lastMid[1]); lastMid = m; return;
      }
      if (!st || e.pointerId !== st.id || st.long) return;
      if (!st.down && Math.hypot(e.clientX - st.x0, e.clientY - st.y0) > SLOP) {
        clearTimeout(st.t); st.down = true; c.moveTo(st.x0, st.y0); c.button(0, true);
      }
      if (st.down) c.moveTo(e.clientX, e.clientY);
    });
    function end(e) {
      if (e.pointerType === "mouse" || !pts.has(e.pointerId)) return;
      e.preventDefault(); pts.delete(e.pointerId);
      if (st && e.pointerId === st.id) {
        clearTimeout(st.t);
        if (st.down) { c.moveTo(e.clientX, e.clientY); c.button(0, false); }
        else if (!st.long && e.type === "pointerup") { c.moveTo(st.x0, st.y0); c.button(0, true); c.button(0, false); }
        st = null;
      }
      if (pts.size < 2) lastMid = null;
    }
    el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end);
  };
})();
