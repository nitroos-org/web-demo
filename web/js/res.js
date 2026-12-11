// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// res.js: screen size choice (Options on the first screen). The saved PC state is 1024x768 and stays so: nobody who does not choose a size downloads or waits for anything more.
// A chosen size is set once the desktop shows, through the PC's own Display Properties (Win+R, desk.cpl, Settings, the screen-area slider, Apply, Keep), driven with keys and one
// click, while an overlay holds the visitor's input. The sizes are the config's "resolutions" list (data: the slider notch of each mode in the driver's list, counted from the
// smallest); only sizes that ran end to end are in it. The guest's driver offers 640x480 ... 1280x1024 from emulator patch 0022 on (the engine reports
// the page frame buffer size as its display limit; the saved state must be booted on that engine).
(function () {
  const N = (window.Nitro = window.Nitro || {});
  const $ = id => document.getElementById(id), sleep = ms => new Promise(r => setTimeout(r, ms));
  const KEY = "nitro.res";
  let cfgR = null, choice = null, busy = false;
  const label = r => r.w + " x " + r.h;
  const idOf = r => r.w + "x" + r.h;
  function ensureOverlay() {
    let o = $("resbusy"); if (o) return o;
    o = document.createElement("div"); o.id = "resbusy"; o.hidden = true; o.setAttribute("role", "status");
    o.innerHTML = '<p><strong id="resbusy-t">Setting the screen size...</strong><br><span id="resbusy-s">The PC changes its own display setting: its Display window opens and closes by itself. About half a minute.</span></p>';
    const st = $("stage"); if (st) st.appendChild(o); return o;
  }
  function setChoice(id, quiet) {
    if (!cfgR) return; const r = cfgR.list.find(x => idOf(x) === id) || cfgR.list.find(x => x.def); choice = r;
    try { localStorage.setItem(KEY, idOf(r)); } catch (e) {}
    for (const b of document.querySelectorAll("#adv-res button")) b.setAttribute("aria-checked", b.dataset.res === idOf(r) ? "true" : "false");
  }
  // a picture signature of the whole screen (fixed small size, so a size change is a change too)
  function mkSig() {
    const small = document.createElement("canvas"); small.width = 128; small.height = 96; const g = small.getContext("2d", { willReadFrequently: true });
    return () => { const cv = document.querySelector("#screen canvas"); if (!cv) return 0; g.drawImage(cv, 0, 0, cv.width, cv.height, 0, 0, 128, 96);
      const d = g.getImageData(0, 0, 128, 96).data; let a = 2166136261; for (let i = 0; i < d.length; i += 4) { a ^= d[i] | (d[i + 1] << 8) | (d[i + 2] << 16); a = Math.imul(a, 16777619) >>> 0; } return a; };
  }
  async function apply() {
    const A = N.adapterInstance; if (busy || !cfgR || !choice || !A) return;
    const want = choice, def = cfgR.list.find(x => x.def) || cfgR.list[0];
    const cur = () => A.screenSize || { w: def.w, h: def.h };
    if (cur().w === want.w && cur().h === want.h) return;
    busy = true; const ov = ensureOverlay(); ov.hidden = false; $("resbusy-t").textContent = "Setting the screen to " + label(want) + "...";
    if (N.inputBlock) N.inputBlock(true);
    const sig = mkSig(); const t0 = performance.now(); let sizeEv = null;
    const onSize = s => { sizeEv = s; }; A.on("screen-size", onSize);
    const settle = async (changeMs, quietMs, b0) => {      // wait for a change from the picture b0 taken BEFORE the keys (at most changeMs), then for quietMs without change
      let base = b0 === undefined ? sig() : b0, last = base, lastAt = performance.now(), changed = false; const t = performance.now();
      while (performance.now() - t < changeMs + 20000) {
        await sleep(100); const s = sig(), now = performance.now();
        if (s !== last) { last = s; lastAt = now; changed = true; }
        if (!changed && now - t > changeMs) return false;
        if (changed && now - lastAt >= quietMs) return true;
      }
      return changed;
    };
    const chord = async keys => { for (const k of keys) { A.sendKey(k, true); await sleep(60); } for (const k of keys.slice().reverse()) { A.sendKey(k, false); await sleep(60); } };
    const type = async s => { await A.sendText(s); };
    const click = async (x, y) => { A.mouseMove(x, y); await sleep(150); A.mouseButton(0, true); await sleep(80); A.mouseButton(0, false); await sleep(200); };
    let ok = false, why = "", tries = 0;
    const attempt = async () => {
      sizeEv = null;
      let b0 = sig();
      await chord(["MetaLeft", "KeyR"]);                         if (!await settle(30000, 2000, b0)) throw new Error("the Run box did not open");
      b0 = sig(); await type("desk.cpl"); await chord(["Enter"]); if (!await settle(60000, 3000, b0)) throw new Error("Display did not open");
      b0 = sig(); for (let i = 0; i < 3; i++) { await chord(["ControlLeft", "Tab"]); await sleep(600); }
      if (!await settle(20000, 2500, b0)) throw new Error("the Settings page did not open");
      await click(153, 308);                                     // the slider's thumb: gives it the keyboard focus
      await chord(["Home"]); for (let i = 0; i < want.notch; i++) { await sleep(200); await chord(["ArrowRight"]); }
      await sleep(800);
      await chord(["AltLeft", "KeyA"]);                          // Apply: the picture changes size, then the PC asks to keep it (reverts by itself after 10 s)
      const tA = performance.now(); while (!(sizeEv && sizeEv.w === want.w && sizeEv.h === want.h) && performance.now() - tA < 30000) await sleep(100);
      if (!(sizeEv && sizeEv.w === want.w && sizeEv.h === want.h)) throw new Error("the PC did not take " + label(want));
      await settle(5000, 1500);
      await chord(["AltLeft", "KeyY"]); await settle(5000, 1500);   // Keep
      await chord(["Escape"]); await settle(5000, 1500);            // close Display (the setting stays)
      if (cur().w !== want.w || cur().h !== want.h) throw new Error("the size went back");
    };
    // a slow or busy computer can let a step get ahead of the PC: then the dialog is closed and the whole sequence is run again (twice at most); nothing is changed until Apply
    while (!ok && tries < 3) {
      tries++;
      try { await attempt(); ok = true; } catch (e) { why = (e && e.message) || String(e); for (let i = 0; i < 3; i++) { await chord(["Escape"]); await sleep(400); } await settle(3000, 1500); if (cur().w === want.w && cur().h === want.h) { ok = true; why = ""; } }
    }
    if (!ok) { for (let i = 0; i < 3; i++) { await chord(["Escape"]); await sleep(300); } }   // leave no dialog behind; an unconfirmed size returns by itself
    A.off && A.off("screen-size", onSize);
    N.resLast = { want: idOf(want), ok, why, tries, ms: Math.round(performance.now() - t0), size: cur() };
    ov.hidden = true; if (N.inputBlock) N.inputBlock(false); busy = false;
    const st = $("status"); if (st) st.textContent = ok ? "Screen set to " + label(want) + "." : "The screen size could not be set. The PC keeps its size.";
  }
  function build() {
    const c = N.app && N.app.cfg && N.app.cfg.resolutions; const box = $("adv-res");
    if (!c || !c.list || c.list.length < 2 || !box) { const w = $("adv-res-wrap"); if (w) w.hidden = true; return; }
    cfgR = c; let saved = null; try { saved = localStorage.getItem(KEY); } catch (e) {}
    box.textContent = ""; box.style.gridTemplateColumns = "repeat(" + c.list.length + ", 1fr)";
    for (const r of c.list) { const b = document.createElement("button"); b.type = "button"; b.setAttribute("role", "radio"); b.dataset.res = idOf(r); b.textContent = label(r) + (r.def ? " (default)" : ""); b.onclick = () => setChoice(idOf(r)); box.appendChild(b); }
    setChoice(saved); const w = $("adv-res-wrap"); if (w) w.hidden = false;
    N.res = { apply, get: () => choice && idOf(choice), set: setChoice };
  }
  const iv = setInterval(() => { if (N.app && N.app.cfg) { clearInterval(iv); build(); } }, 50);
})();
