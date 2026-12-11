// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Page controller. Talks to the emulator only through the adapter object (see docs/display-input.md).
(function () {
  const N = (window.Nitro = window.Nitro || {});
  const $ = id => document.getElementById(id);
  const show = (id, on) => { $(id).hidden = !on; };
  const mb = b => (b / 1e6).toFixed(1);
  const utc = d => new Date(d).toISOString().replace("T", " ").slice(0, 19) + " UTC";
  let cfg, A, kept = false, hiddenPaused = false, userPaused = false, running = false, locked = false, actual = false, pseudoFs = false;
  // Screen scale: "1:1" (default: one PC pixel = one CSS pixel, smaller only when the window is too small), "fit" (as large as the window allows), "2x" (twice, if it fits, else as large as fits).
  // Chosen on the first screen (Advanced) or in the control strip; remembered in this browser (localStorage "nitro.scale").
  const SCALES = ["1:1", "fit", "2x"], SCALE_LABEL = { "1:1": "1:1", fit: "Fit to window", "2x": "2x" };
  let scaleMode = (() => { try { const v = localStorage.getItem("nitro.scale"); return SCALES.indexOf(v) >= 0 ? v : "1:1"; } catch (e) { return "1:1"; } })();
  const pressed = new Set();
  let wheelAcc = 0, blocked = false, warmTimer = 0, lastPtrAt = 0, lastGuest = [900, 520];
  const BLOCKABLE = ["btn-cad", "btn-keys", "btn-osk", "btn-ime", "btn-capture", "btn-clip-in"];

  // ---------- messages ----------
  // plain sentences come from js/texts.js (Nitro.T); the raw technical message goes behind the "Details" toggle
  const detailsFor = (id, raw) => { const d = $(id + "-details"); if (!d) return; d.hidden = !raw; d.open = false; $(id + "-detail").textContent = raw ? String(raw) : ""; };
  let failN = 0; const CORRUPT = /compile|magic word|webassembly|incorrect (header|data)|invalid (stored|block|distance|code|literal)|data check|unexpected end|z_data|decompress|checksum|sha-?256|hash|length/i;
  function problem(title, text, retry, details, reason) {
    show("loading", false); show("intro", false);
    title = String(title || "").trim() || "Something went wrong"; text = String(text || "").trim() || "Something went wrong while starting the PC. Press Try again; if it keeps happening, reload the page or try another browser."; if (!details) details = "No further message was given.";   // never an empty card
    $("pr-title").textContent = title; const [plain, det] = String(text).split("\nDetails: "); $("pr-text").textContent = plain; if (det) { const d = document.createElement("details"), sm = document.createElement("summary"); sm.textContent = "Details"; d.append(sm, document.createTextNode(det)); $("pr-text").appendChild(d); } detailsFor("pr", details);
    // Try again: a second failure in a row, or a message that points at damaged files, first deletes the files this page saved (they may be cut short or damaged and would fail the same way again) and reloads; otherwise the start is simply repeated
    $("pr-retry").hidden = !retry; $("pr-retry").onclick = async () => { failN++; if (retry && (failN >= 2 || (!reason && CORRUPT.test(String(details || ""))))) { try { for (const k of await caches.keys()) if (/^nitro-/.test(k)) await caches.delete(k); } catch (e) {} return location.reload(); } show("problem", false); retry(); };
    show("problem", true); $("pr-title").setAttribute("tabindex", "-1"); $("pr-title").focus();
  }
  const status = t => { $("status").textContent = t || ""; };

  // ---------- capability check (before any download) ----------
  // the WebAssembly features the emulator build uses: exception handling, threads (atomics), bulk memory; one tiny module each
  const wasmFeatures = () => { try { const v = b => WebAssembly.validate(new Uint8Array(b)); return v([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,10,8,1,6,0,6,64,25,11,11]) && v([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,5,4,1,3,1,1,10,11,1,9,0,65,0,254,16,2,0,26,11]) && v([0,97,115,109,1,0,0,0,1,4,1,96,0,0,3,2,1,0,5,3,1,0,1,10,14,1,12,0,65,0,65,0,65,0,252,10,0,0,11]); } catch (e) { return false; } };
  function checkSupport(a) {
    if (typeof WebAssembly !== "object") return N.T.nosupport.wasm.concat("WebAssembly is not available (typeof WebAssembly = " + typeof WebAssembly + ").");
    if (!wasmFeatures()) return N.T.nosupport.features.concat("WebAssembly exception handling, threads (atomics) or bulk memory is not supported by this browser.");
    if (a.needs.memory64 && !(function () { try { return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 1])); } catch (e) { return false; } })()) return N.T.nosupport.memory64.concat("64-bit WebAssembly memory (memory64) is not supported by this browser.");
    if (a.needs.sharedArrayBuffer && !window.crossOriginIsolated) { const w = N.coi && N.coi.why; const I = N.T.nosupport.isolated, pick = w === "insecure" ? I.insecure : w === "no-sw" || /register-failed/.test(w || "") ? I.nosw : w === "still-not-isolated" || w === "controlled-but-not-isolated" ? I.still : I.headers; return pick.concat("Cross-origin isolation is required for SharedArrayBuffer (reason: " + (w || "no isolation headers") + ")."); }
    if (a.needs.sharedMemory && !(function () { try { return new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer instanceof SharedArrayBuffer; } catch (e) { return false; } })()) return N.T.nosupport.features.concat("Shared WebAssembly memory (threads) is not available in this browser.");
    try { const pages = Math.ceil(a.needs.memoryMB * 16); new WebAssembly.Memory({ initial: pages, maximum: pages }); }
    catch (e) { const m = N.T.nosupport.memory; return [m[0], N.T.fill(m[1], { gb: Math.round(a.needs.memoryMB / 100) / 10 }), "new WebAssembly.Memory of " + a.needs.memoryMB + " MB failed: " + ((e && e.message) || e)]; }
    return null;
  }

  // ---------- start flow ----------
  let t0 = 0, tick = null, stage = "";
  function setStage(s, info) {
    stage = s;
    document.querySelectorAll("#stages li").forEach(li => {
      const order = ["download", "restore", "frame"], i = order.indexOf(li.dataset.stage), j = order.indexOf(s);
      li.className = i < j ? "done" : i === j ? "active" : ""; if (i === j) li.setAttribute("aria-current", "step"); else li.removeAttribute("aria-current");
      if (i === j) li.querySelector(".stage-info").textContent = info || "";
    });
  }
  function onProgress(p) {
    if (p.stage !== stage) setStage(p.stage, "");
    const bar = $("bar");
    if (p.stage === "download") {
      const pct = p.overallTotal ? Math.min(100, 100 * p.overallLoaded / p.overallTotal) : 0;
      bar.max = 100; bar.value = pct;
      const t = mb(p.overallLoaded) + " of " + (p.overallTotal ? mb(p.overallTotal) : "?") + " MB";
      $("load-text").textContent = "Downloading " + (p.label || "") + ": " + t;
      document.querySelector('#stages li[data-stage="download"] .stage-info').textContent = t;
    } else {
      bar.removeAttribute("value");                    // indeterminate
      $("load-text").textContent = p.label || "";
      document.querySelector('#stages li[data-stage="' + p.stage + '"] .stage-info').textContent = p.label ? "(" + p.label + ")" : "";
    }
  }
  // ---------- warm-up: a restored system needs a few seconds before it takes input; input is blocked until it has shown that it reacts ----------
  function setBlocked(on) {
    blocked = on; show("warmup", on); for (const id of BLOCKABLE) $(id).disabled = on; $("screen").setAttribute("aria-busy", on ? "true" : "false");
    if (on) releaseAllKeys();
  }
  async function warmup() {
    const w = cfg.emulator.page_warmup || (cfg.emulator.warmup && typeof cfg.emulator.warmup === "object" ? cfg.emulator.warmup : null); if (!w) return;
    const cv = document.querySelector("#screen canvas"); if (!cv) return;
    setBlocked(true); const t0 = performance.now(); N.warm = { t0, readyMs: null, probes: 0 };
    const upd = () => { const s = Math.round((performance.now() - t0) / 1000); $("warm-time").textContent = N.fmtDur(s); $("warm-more").hidden = s < 15; };
    clearInterval(warmTimer); warmTimer = setInterval(upd, 500); upd();
    // Probe = what a visitor would do first: click the Start button and see whether the menu opens (config warmup.probe {x,y,region:[x,y,w,h]}); then close it again.
    // A pointer move alone is not enough: the pointer is drawn by the kernel long before the desktop reacts to clicks (measured: pointer drawn 0.4 s after the picture, first click taken 6 s later).
    const pr = w.probe || { x: 30, y: 754, region: [0, 420, 420, 320] }, [rx, ry, rw, rh] = pr.region;
    const small = document.createElement("canvas"); small.width = Math.ceil(rw / 4); small.height = Math.ceil(rh / 4); const sg = small.getContext("2d", { willReadFrequently: true });
    const sig = () => { sg.drawImage(cv, rx, ry, rw, rh, 0, 0, small.width, small.height); const d = sg.getImageData(0, 0, small.width, small.height).data; let a = 2166136261; for (let i = 0; i < d.length; i += 4) { a ^= d[i] | (d[i + 1] << 8) | (d[i + 2] << 16); a = Math.imul(a, 16777619) >>> 0; } return a; };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const maxMs = (w.max_s || 60) * 1000; let ok = false, lastClick = -1e9;
    const base = sig(); let synth = 0;           // synth = probe click sequences started and not yet finished (move done, click up pending)
    // Adaptive probing: the first click at once when the picture appears (a saved state that was warmed up takes it within 0.3 s), then one per 0.25 s for 3 s, one per 1 s up to 10 s, one per 2.5 s up to 30 s, then one per 12 s
    // (clicks pile up in a cold guest and toggle the menu in a burst when it wakes: the spacing keeps the pile small). The menu region is compared every 50 ms.
    const gapFor = el => el < 10000 ? 2500 : el < 30000 ? 5000 : 12000;   /* integration: at most ONE probe click outstanding (piled-up probe clicks filled the tablet queue: lost visitor clicks, a Start menu opening by itself after the overlay) */
    while (performance.now() - t0 < maxMs) {
      const now = performance.now();
      if (now - lastClick >= gapFor(now - t0)) { A.mouseMove(pr.x, pr.y); synth++; setTimeout(() => { A.mouseButton(0, true); setTimeout(() => { A.mouseButton(0, false); synth--; }, 40); }, 80); lastClick = now; N.warm.probes++; }   // pointer first, the click 200 ms later (the first input after a restore should be a pointer event)
      await sleep(50);
      if (sig() !== base) { ok = true; N.warm.acceptedMs = Math.round(performance.now() - t0); break; }       // the menu opened: the desktop takes input
    }
    // The overlay ends only when the probe's own Start menu is verifiably closed and nothing synthetic is pending: after the overlay the page sends NOTHING to the guest that the visitor did not do.
    // (An Escape sent after the overlay had gone closed the menu a visitor had just opened: seen on the live site.) Steps, all under the overlay: wait until the probe's own click events have been
    // delivered; send Escape and wait for the menu region to return to its picture from before the probe; if it does not, Escape again, then a click on empty desktop; the region must stay closed for 400 ms
    // (probe clicks that piled up in a cold guest can reopen the menu). Config page_warmup.close = "none" keeps the menu open (nothing is sent), `close_max_s` bounds the time (default 6 s).
    N.warm.closeMs = 0;
    if (ok && pr.close !== "none") {
      const tc = performance.now(), limit = (w.close_max_s || 6) * 1000, still = ms => new Promise(r => setTimeout(r, ms));
      while (synth > 0 && performance.now() - tc < 1000) await still(20);
      // Probe clicks that piled up in a cold guest keep toggling the menu for a while after the first one was seen, so nothing is sent until the menu region has been unchanged for 500 ms;
      // then, if it is open, ONE close action (a click on empty desktop; Escape on the retry) and the same quiet wait before anything else. Done = closed and unchanged for 500 ms.
      let closed = false, tries = 0;
      const quiet = async ms => { let last = sig(), since = performance.now(); while (performance.now() - tc < limit) { await still(40); const v = sig(); if (v !== last) { last = v; since = performance.now(); } else if (performance.now() - since >= ms) return last; } return null; };
      while (!closed && performance.now() - tc < limit) {
        const v = await quiet(700); if (v === null) break;
        if (v === base) { closed = true; break; }
        tries++; const how = (pr.close === "escape" ? ["escape", "click"] : ["click", "escape"])[(tries - 1) % 2];
        if (how === "escape") { A.sendKey("Escape", true); A.sendKey("Escape", false); } else { A.mouseMove(pr.close_x || 600, pr.close_y || 300); await still(150); A.mouseButton(0, true); await still(70); A.mouseButton(0, false); }   // a click on empty desktop closes the menu like the visitor's own would
      }
      N.warm.closed = closed; N.warm.closeTries = tries; N.warm.closeMs = Math.round(performance.now() - tc);
    }
    clearInterval(warmTimer); N.warm.readyMs = Math.round(performance.now() - t0); N.warm.ok = ok;
    // The guest clock frame (about 3 s) comes after the menu is closed, once, under the overlay and before input is released: a calm guest decodes it more reliably than one still busy with the probe clicks.
    // There is no later re-sync; one that is ever wanted must queue the visitor's input, never drop it.
    { const ts = performance.now(); while (synth > 0 && performance.now() - ts < 1000) await new Promise(r => setTimeout(r, 20)); }      // the probe's own click events first (a click is sent 80 ms after its pointer move)
    const pc = cfg.emulator.page_clock; N.warm.clockMs = 0;
    if (ok && pc) {
      const tk = performance.now(); $("warm-time").textContent = "setting the clock"; await sendClock(pc); N.warm.clockMs = Math.round(performance.now() - tk);
      // The image's clock helper reads the pointer without sleeping for 5 s after it sees marker A, which makes the guest sluggish; double-clicks sent right after the frame were lost in 2 of 16 runs.
      // So the overlay stays until that is over (config page_clock.settle_ms, default 1800 ms after the frame).
      const st = pc.settle_ms !== undefined ? pc.settle_ms : 1800; if (st > 0) await new Promise(r => setTimeout(r, st)); N.warm.settleMs = st;
    }
    if (A.waitQuiet) { const tq = performance.now(); try { N.warm.quiet = await A.waitQuiet(); } catch (e) { N.warm.quiet = { ok: false, why: String(e) }; } N.warm.quietMs = Math.round(performance.now() - tq); }   /* integration: overlay until the emulator stopped compiling (patch 0106) */
    N.warm.overlayMs = Math.round(performance.now() - t0); N.warm.endedAt = performance.now();
    setBlocked(false); status(ok ? N.T.status.ready : N.T.status.slowWarm);
  }
  // ---------- guest clock resync (see js/clock.js and guest/clockhelper.c) ----------
  async function sendClock(pc) { try { N.clockSent = await N.clock.send(A, new Date(), { dwell_ms: pc.dwell_ms, restoreTo: lastGuest, local: pc.local !== false, offset_min: pc.offset_min }); N.clockSentAt = Date.now(); } catch (e) { console.warn("clock", e); } }
  async function begin(opt) {
    opt = opt || {};
    show("intro", false); N.landing.hide(); show("problem", false); show("app", false); show("loading", true);
    $("bar").value = 0; $("slow-line").hidden = true; t0 = Date.now(); setStage("download", "");
    clearInterval(tick); tick = setInterval(() => { const s = Math.round((Date.now() - t0) / 1000); $("elapsed").textContent = N.fmtDur(s); $("slow-line").hidden = !(s > 25 && stage !== "download"); }, 500);
    let state = null;
    try {
      const tA = performance.now(); N.lastStart = {};
      if (kept && opt.useSaved !== false && A.caps.saveState) { let inf = await N.persist.info(); if (inf && inf.tag !== imageTag()) { await N.persist.clear(); inf = null; status(N.T.status.oldSession); } if (inf) { state = await N.persist.load(); N.lastStart.loadMs = Math.round(performance.now() - tA); } }
      const tB = performance.now(); await A.start({ state }); N.lastStart.startMs = Math.round(performance.now() - tB); N.lastStart.resumed = !!state;
    } catch (e) {
      clearInterval(tick);
      const code = e && e.code;
      const P = N.T.problem, raw = (e && e.message) || String(e);
      const why = e && e.reason;                    // adapter of candidate 52: network | checksum | length | decode | config | checksum-unavailable (it has already dropped the bad stored copy)
      if (code === "download" && why && why !== "network") { const k = why === "checksum" ? P.checksum : why === "length" ? P.length : why === "decode" ? P.decode : P.unchecked; return problem(k.title, k.text, () => begin(opt), raw, why); }
      if (/HTTP [45]\d\d/.test(raw)) return problem(P.server.title, P.server.text, () => begin(opt), raw);
      if (code === "download" || /failed to fetch|networkerror|load failed|network error/i.test(raw)) return problem(P.download.title, P.download.text, () => begin(opt), raw);
      if (code === "oom") return problem(P.oom.title, N.T.fill(P.oom.text, { gb: Math.round((A.needs.memoryMB || 2200) / 100) / 10 }), () => location.reload(), raw);
      return problem(P.emulator.title, P.emulator.text, () => begin(opt), raw);
    }
    clearInterval(tick);
    show("loading", false); show("app", true); document.body.classList.add("app-on");
    running = true; fit(); $("screen").focus();
    N.afterReady = warmup(); N.afterReady.then(() => { if (N.res) N.res.apply(); });   // a chosen screen size is set after the warm-up (js/res.js)
    status(state ? "Resumed your saved session." : "Started from the initial state.");
    refreshSessionUi();
  }

  // ---------- screen size and fit ----------
  function guestSize() { return (A && A.screenSize) || (cfg && cfg.emulator.screen) || { w: 1024, h: 768 }; }
  // the factor for a window area aw x ah: never above what fits; "1:1" and "2x" use whole factors whenever one fits (full screen: the largest whole factor, 2x capped at 2 outside full screen)
  function scaleFor(aw, ah, g, mode, full) {
    const f = Math.min(aw / g.w, ah / g.h);
    if (mode === "fit") return f;
    if (mode === "2x") return f >= 2 ? (full ? Math.floor(f) : 2) : f;
    return f >= 1 ? (full ? Math.floor(f) : 1) : f;
  }
  function fit() {
    const wrap = $("stagewrap"), st = $("stage"), g = guestSize();
    const aw = wrap.clientWidth, ah = wrap.clientHeight, full = !!document.fullscreenElement || pseudoFs;
    const s = scaleFor(aw, ah, g, scaleMode, full), w = Math.max(40, Math.floor(g.w * s + 1e-6)), h = Math.max(30, Math.floor(g.h * s + 1e-6));
    st.style.width = w + "px"; st.style.height = h + "px";
    wrap.classList.toggle("actual", actual);
    st.dataset.scale = scaleMode; st.dataset.factor = (w / g.w).toFixed(3);
  }
  function setScale(m, quiet) {
    if (SCALES.indexOf(m) < 0) return; scaleMode = m; try { localStorage.setItem("nitro.scale", m); } catch (e) {}
    for (const b of document.querySelectorAll("#adv-scale button")) b.setAttribute("aria-checked", b.dataset.scale === m ? "true" : "false");
    const sb = $("btn-scale"); if (sb) sb.textContent = "Scale: " + SCALE_LABEL[m];
    if (running) { fit(); if (!quiet) { const g = guestSize(), f = $("stage").clientWidth / g.w; status(m === "fit" ? "Fit to the window." : m === "2x" && f < 2 ? "2x does not fit this window: the screen is as large as it fits." : m === "1:1" && f < 1 ? "1:1 does not fit this window: the screen is made smaller to fit." : "Scale " + SCALE_LABEL[m] + "."); } }
  }
  N.scale = { get: () => scaleMode, set: setScale, factor: () => $("stage").clientWidth / guestSize().w,
    size: (aw, ah) => { const g = guestSize(), s = scaleFor(aw, ah, g, scaleMode, false); return [Math.max(40, Math.floor(g.w * s + 1e-6)), Math.max(30, Math.floor(g.h * s + 1e-6))]; } };   // the size the screen will have in an area aw x ah (used by the start transition)
  function toGuest(cx, cy) {
    const r = $("screen").getBoundingClientRect(), g = guestSize();
    return [(cx - r.left) * g.w / r.width, (cy - r.top) * g.h / r.height];
  }

  // ---------- keyboard ----------
  function sendKey(code, down) { if (!running || blocked) return; if (code === "NumLock" && down) numToggle(); if (down) pressed.add(code); else pressed.delete(code); A.sendKey(code, down); }
  N.inputBlock = on => { blocked = on; if (on) releaseAllKeys(); };   // js/res.js holds the visitor's input while the PC changes its screen size
  function releaseAllKeys() { for (const c of Array.from(pressed)) sendKey(c, false); if (N.oskCtl) N.oskCtl.releaseAll(); }
  // Alt+numpad entry: the characters of the Windows ANSI code page (cp1252) that the US keyboard lacks (a-umlaut, sharp s, e-acute, s-caron, euro ...) are typed as Alt+0ddd on the numpad.
  // It needs NumLock on in the guest; the page keeps a model of the guest's NumLock (config emulator.guest_numlock, default off: the image boots with it off), turns it on for the
  // sequence and back off afterwards, and follows the visitor's own NumLock presses. Characters without a cp1252 code (c-caron, e-caron, r-caron ...) are refused as before.
  const CP1252_HI = { "\u20ac": 128, "\u201a": 130, "\u0192": 131, "\u201e": 132, "\u2026": 133, "\u2020": 134, "\u2021": 135, "\u02c6": 136, "\u2030": 137, "\u0160": 138, "\u2039": 139, "\u0152": 140, "\u017d": 142,
    "\u2018": 145, "\u2019": 146, "\u201c": 147, "\u201d": 148, "\u2022": 149, "\u2013": 150, "\u2014": 151, "\u02dc": 152, "\u2122": 153, "\u0161": 154, "\u203a": 155, "\u0153": 156, "\u017e": 158, "\u0178": 159 };
  N.altCode = ch => { const c = ch.codePointAt(0); const b = c >= 0xa1 && c <= 0xff && c !== 0xad ? c : CP1252_HI[ch] !== undefined ? CP1252_HI[ch] : -1; return b < 0 ? null : ("000" + b).slice(-3).replace(/^/, "0"); };
  let guestNumLock = null;
  const numInit = () => { if (guestNumLock === null) guestNumLock = !!(cfg && cfg.emulator && cfg.emulator.guest_numlock); };
  function numToggle() { numInit(); guestNumLock = !guestNumLock; }
  function typeAlt(digits, shiftHeld) {
    numInit(); const toggled = !guestNumLock, tap = c => { A.sendKey(c, true); A.sendKey(c, false); };
    if (shiftHeld) { A.sendKey("ShiftLeft", false); A.sendKey("ShiftRight", false); }
    if (toggled) tap("NumLock");
    A.sendKey("AltLeft", true); for (const d of digits) tap("Numpad" + d); A.sendKey("AltLeft", false);
    if (toggled) tap("NumLock");
    if (shiftHeld) A.sendKey("ShiftLeft", true);
  }
  // Keyboard layouts. The emulated PC has a US keyboard layout. A key press is mapped BY CHARACTER where the browser gives one printable character (e.key), by POSITION (e.code) otherwise
  // (Enter, arrows, F-keys, Tab, Esc, Backspace, the keypad ...): a German or Czech visitor who presses the key labelled "z" (physical Y) gets a "z" and Ctrl+Z is Ctrl+Z.
  // The US scancode and Shift state that produce that character are sent; the visitor's physical Shift is taken out for a character that needs none ("/" is Shift+7 on a German keyboard).
  // AltGr is not forwarded (its characters arrive as characters). Characters the US layout does not have (a, o, u, c, e, ...) cannot be typed: the page says so.
  const keyMap = {}; let shownNoChar = false;
  function mapEvent(e) {
    if (e.key === "AltGraph" || e.key === "Dead" || e.key === "Unidentified" || e.key === "Process") return { skip: true };
    if (!e.key || e.key.length !== 1 || e.code.indexOf("Numpad") === 0) return null;              // by position
    const m = N.keys.chars[e.key]; if (!m && !e.ctrlKey && !e.metaKey) { const ac = N.altCode(e.key); if (ac) return { alt: ac }; }
    if (!m || e.key === "\n" || e.key === "\t") return m ? null : { none: true };
    return { code: m[0], shift: m[1] };
  }
  function wireKeyboard() {
    const s = $("screen");
    s.addEventListener("keydown", e => {
      if (e.ctrlKey && e.altKey && e.shiftKey && e.code === "KeyQ") { e.preventDefault(); releaseAllKeys(); $("btn-full").focus(); status(N.T.status.kbdBack); return; }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v" || e.shiftKey && e.code === "Insert") return;      // let the browser fire its paste event: the text is typed into the guest (see below)
      const mk = mapEvent(e);
      if (mk && mk.skip) { e.preventDefault(); keyMap[e.code] = { none: true }; return; }
      if (mk && mk.alt) { e.preventDefault(); e.stopPropagation(); keyMap[e.code] = { none: true }; if (!e.repeat && running && !blocked) typeAlt(mk.alt, e.shiftKey); return; }
      if (mk && mk.none) { e.preventDefault(); keyMap[e.code] = { none: true }; if (!shownNoChar) { shownNoChar = true; status(N.T.status.noChar); setTimeout(() => { shownNoChar = false; }, 4000); } return; }
      if (!mk) { if (!N.keys.isKnown(e.code)) return; e.preventDefault(); e.stopPropagation(); keyMap[e.code] = { code: e.code }; sendKey(e.code, true); return; }
      e.preventDefault(); e.stopPropagation();
      const prev = keyMap[e.code]; if (prev && prev.none) delete keyMap[e.code]; else if (prev && prev.code === mk.code) { sendKey(mk.code, true); return; }       // auto-repeat
      const rec = { code: mk.code, shiftOn: false, shiftOff: false };
      if (mk.shift && !e.shiftKey) { sendKey("ShiftLeft", true); rec.shiftOn = true; }
      if (!mk.shift && e.shiftKey) { sendKey("ShiftLeft", false); sendKey("ShiftRight", false); rec.shiftOff = true; }
      keyMap[e.code] = rec; sendKey(mk.code, true);
    });
    s.addEventListener("keyup", e => {
      const rec = keyMap[e.code]; if (e.key === "AltGraph") { e.preventDefault(); return; }
      if (!rec) { if (!N.keys.isKnown(e.code)) return; e.preventDefault(); e.stopPropagation(); sendKey(e.code, false); return; }
      e.preventDefault(); e.stopPropagation(); delete keyMap[e.code]; if (rec.none) return;      // a refused key (no such character on the US keyboard, dead key): nothing was sent down, so nothing goes up
      sendKey(rec.code, false);
      if (rec.shiftOn) sendKey("ShiftLeft", false); if (rec.shiftOff && e.shiftKey) sendKey("ShiftLeft", true);
    });
    // paste: type the text through the key queue (about 10 characters per second reach the guest); Escape stops it
    window.addEventListener("paste", async e => {
      if (document.activeElement !== s || !running || blocked) return; e.preventDefault();
      const text = (e.clipboardData && e.clipboardData.getData("text")) || ""; if (!text) return; N.typeText(text.replace(/\r\n?/g, "\n"));
    });
    s.addEventListener("blur", releaseAllKeys);
    window.addEventListener("blur", releaseAllKeys);
    s.addEventListener("focus", () => { $("focus-hint").textContent = "The keyboard now goes to the emulated PC. Press Ctrl+Alt+Shift+Q to get it back for the page."; });
    s.addEventListener("blur", () => { $("focus-hint").textContent = "Click the screen to type into it. To get the keyboard back for the page press Ctrl+Alt+Shift+Q."; });
  }
  let typing = null;
  N.typeText = async function (text) {                                  // used by paste and the "Send text" dialog; 55 ms per character keeps below what the guest takes in
    if (typing) { typing.stop = true; } const job = typing = { stop: false }; const n = [...text].length; let i = 0, skipped = 0;
    const onKey = e => { if (e.key === "Escape") job.stop = true; }; window.addEventListener("keydown", onKey, true);
    for (const ch of text) {
      if (job.stop || !running) break; const m = N.keys.chars[ch]; if (!m) { const ac = N.altCode(ch); if (ac) { typeAlt(ac, false); i++; await new Promise(r => setTimeout(r, 250)); } else skipped++; continue; }
      if (m[1]) A.sendKey("ShiftLeft", true); A.sendKey(m[0], true); A.sendKey(m[0], false); if (m[1]) A.sendKey("ShiftLeft", false);
      i++; if (n > 40 && i % 20 === 0) status(N.T.fill(N.T.status.typing, { i, n })); await new Promise(r => setTimeout(r, 55));
    }
    window.removeEventListener("keydown", onKey, true); if (typing === job) typing = null; status(job.stop ? N.T.status.typingStopped : N.T.fill(N.T.status.typed, { i }) + (skipped ? " " + N.T.fill(N.T.status.skipped, { n: skipped }) : ""));
  };
  async function combo(codes, holdMs) {
    for (const c of codes) sendKey(c, true);
    await new Promise(r => setTimeout(r, holdMs || 60));
    for (const c of codes.slice().reverse()) sendKey(c, false);
  }
  const KEYS = [
    ["Ctrl+Alt+Del", ["ControlLeft", "AltLeft", "Delete"]], ["Windows key", ["MetaLeft"]], ["Esc", ["Escape"]], ["Alt+Tab", ["AltLeft", "Tab"], 350], ["Alt+F4", ["AltLeft", "F4"]],
    ["Win+R", ["MetaLeft", "KeyR"]], ["Win+E", ["MetaLeft", "KeyE"]], ["Ctrl+Esc", ["ControlLeft", "Escape"]], ["Ctrl+Shift+Esc", ["ControlLeft", "ShiftLeft", "Escape"]],
    ["Print Screen", ["PrintScreen"]], ["F5", ["F5"]], ["F11", ["F11"]], ["F12", ["F12"]],
    ["Ctrl+W", ["ControlLeft", "KeyW"]], ["Ctrl+T", ["ControlLeft", "KeyT"]], ["Ctrl+N", ["ControlLeft", "KeyN"]], ["Ctrl+Tab", ["ControlLeft", "Tab"]], ["Alt+Left", ["AltLeft", "ArrowLeft"]],
  ];
  function buildKeysMenu() {
    const m = $("keys-menu");
    for (const [label, codes, hold] of KEYS) {
      const li = document.createElement("li"); li.setAttribute("role", "none");
      const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.setAttribute("role", "menuitem"); b.dataset.keys = codes.join("+");
      b.addEventListener("click", async () => { await combo(codes, hold); status(N.T.fill(N.T.status.sent, { label })); });
      li.appendChild(b); m.appendChild(li);
    }
    m.addEventListener("keydown", e => { if (e.key === "Escape") { toggleKeys(false); $("btn-keys").focus(); } });
  }
  function toggleKeys(on) { $("keys-menu").hidden = !on; $("btn-keys").setAttribute("aria-expanded", on ? "true" : "false"); if (on) $("keys-menu").querySelector("button").focus(); }

  // ---------- mouse (pointer events: mouse here, touch/pen in touch.js) ----------
  function wireMouse() {
    const s = $("screen");
    s.addEventListener("pointermove", e => {
      if (e.pointerType !== "mouse" || !running || blocked) return;
      if (locked) { const g = guestSize(), r = s.getBoundingClientRect(); A.mouseMoveRel(e.movementX * g.w / r.width, e.movementY * g.h / r.height); return; }
      const [x, y] = toGuest(e.clientX, e.clientY); lastPtrAt = performance.now(); lastGuest = [x, y]; A.mouseMove(x, y);
    });
    s.addEventListener("pointerdown", e => {
      if (e.pointerType !== "mouse") return; s.focus(); e.preventDefault(); if (blocked) return;
      try { s.setPointerCapture(e.pointerId); } catch (x) {}
      if (!locked) { const [x, y] = toGuest(e.clientX, e.clientY); lastPtrAt = performance.now(); lastGuest = [x, y]; A.mouseMove(x, y); }
      A.mouseButton(e.button === 2 ? 2 : e.button === 1 ? 1 : 0, true);
    });
    s.addEventListener("pointerup", e => { if (e.pointerType !== "mouse" || blocked) return; A.mouseButton(e.button === 2 ? 2 : e.button === 1 ? 1 : 0, false); });
    s.addEventListener("contextmenu", e => e.preventDefault());
    s.addEventListener("wheel", e => { e.preventDefault(); if (blocked) return; const lines = e.deltaMode === 0 ? e.deltaY / 100 : e.deltaY; if (lines) A.mouseWheel(lines > 0 ? Math.max(1, Math.round(lines)) : Math.min(-1, Math.round(lines))); }, { passive: false });
    document.addEventListener("pointerlockchange", () => {
      locked = document.pointerLockElement === s; $("btn-capture").setAttribute("aria-pressed", locked ? "true" : "false");
      $("btn-capture").textContent = locked ? "Release mouse" : "Capture mouse"; s.classList.toggle("captured", locked);
      status(locked ? "Mouse captured. Press Esc to release it." : "Mouse released.");
    });
    N.touch(s, {
      focus: () => s.focus(),
      moveTo: (cx, cy) => { if (blocked) return; const [x, y] = toGuest(cx, cy); lastPtrAt = performance.now(); lastGuest = [x, y]; A.mouseMove(x, y); },
      button: (b, d) => { if (!blocked) A.mouseButton(b, d); },
      pan: (dx, dy) => {
        if (blocked) return;
        if (actual) { const w = $("stagewrap"); w.scrollLeft -= dx; w.scrollTop -= dy; return; }
        wheelAcc += dy; while (Math.abs(wheelAcc) >= 28) { A.mouseWheel(wheelAcc > 0 ? -1 : 1); wheelAcc -= Math.sign(wheelAcc) * 28; }
      },
      rightClick: (cx, cy) => {
        if (blocked) return;
        const [x, y] = toGuest(cx, cy); A.mouseMove(x, y); A.mouseButton(2, true); A.mouseButton(2, false);
        const ring = $("rclick-ring"), r = $("stage").getBoundingClientRect(); ring.style.left = (cx - r.left) + "px"; ring.style.top = (cy - r.top) + "px"; ring.hidden = false; setTimeout(() => { ring.hidden = true; }, 350);
        if (navigator.vibrate) try { navigator.vibrate(25); } catch (e) {}
      },
    });
  }
  async function toggleCapture() {
    if (locked) { document.exitPointerLock(); return; }
    try { await $("screen").requestPointerLock(); } catch (e) { status(N.T.status.noLock); }
  }

  // ---------- fullscreen ----------
  async function goFull() {
    const w = $("stagewrap");
    if (document.fullscreenElement || pseudoFs) { await leaveFull(); return; }
    if (w.requestFullscreen) {
      try { await w.requestFullscreen({ navigationUI: "hide" }); if (navigator.keyboard && navigator.keyboard.lock) { try { await navigator.keyboard.lock(); } catch (e) {} } $("screen").focus(); return; } catch (e) { /* fall through */ }
    }
    pseudoFs = true; document.body.classList.add("pseudo-fs"); show("btn-fs-exit", true); setTimeout(fit, 50); $("screen").focus();
  }
  async function leaveFull() {
    if (document.fullscreenElement) { try { await document.exitFullscreen(); } catch (e) {} }
    if (pseudoFs) { pseudoFs = false; document.body.classList.remove("pseudo-fs"); show("btn-fs-exit", false); setTimeout(fit, 50); }
    if (navigator.keyboard && navigator.keyboard.unlock) try { navigator.keyboard.unlock(); } catch (e) {}
  }
  document.addEventListener("fullscreenchange", () => {
    const on = !!document.fullscreenElement; show("btn-fs-exit", on); $("btn-full").textContent = on ? "Leave full screen" : "Full screen";
    if (!on && navigator.keyboard && navigator.keyboard.unlock) try { navigator.keyboard.unlock(); } catch (e) {}
    setTimeout(fit, 50);
  });

  // ---------- pause when the tab is hidden ----------
  function applyPause() {
    const want = hiddenPaused || userPaused;
    if (want && $("paused").hidden && running) { A.pause(); $("paused-text").textContent = hiddenPaused ? "Paused while this tab is in the background." : "Paused."; show("paused", true); }
    if (!want && !$("paused").hidden) { show("paused", false); A.resume(); }
    $("btn-pause").setAttribute("aria-pressed", userPaused ? "true" : "false"); $("btn-pause").textContent = userPaused ? "Continue" : "Pause";
  }
  document.addEventListener("visibilitychange", () => { if (!running) return; hiddenPaused = document.hidden; N.lastVisibility = { hidden: document.hidden, t: performance.now() }; applyPause(); });

  // ---------- clipboard, screenshot, sound ----------
  function wireDialogs() {
    $("btn-clip-in").onclick = () => { $("dlg-in").showModal(); $("in-text").focus(); };
    $("dlg-in").addEventListener("close", async () => {
      if ($("dlg-in").returnValue === "send" && $("in-text").value) {
        const t = $("in-text").value; $("screen").focus(); status(N.T.fill(N.T.status.typingAll, { n: t.length }));
        if (blocked) { status(N.T.status.waking); return; }
        if (A.caps.clipboardIn) await A.setClipboardText(t); else await N.typeText(t);
        status(N.T.status.textSent);
      }
    });
    $("btn-clip-out").onclick = async () => {
      const note = $("out-note"), ta = $("out-text"); ta.value = N.lastGuestClipboard || "";
      if (A.caps.clipboardOut) { try { const t = await A.getClipboardText(); if (t != null) ta.value = t; note.textContent = "Text the system currently has on its clipboard."; } catch (e) { note.textContent = "Could not read it: " + e.message; } }
      else note.textContent = "Not available in this build: reading the system's clipboard needs a small helper program running inside NitroOS that passes it to this page, and this demo image does not contain one. You can still use Send text to get text in, and Screenshot for pictures.";
      $("dlg-out").showModal();
    };
    $("out-copy").onclick = async () => { try { await navigator.clipboard.writeText($("out-text").value); status(N.T.status.copied); } catch (e) { $("out-text").select(); status(N.T.status.copyYourself); } };
    $("btn-shot").onclick = async () => {
      try { const b = await A.screenshot(); const u = URL.createObjectURL(b), a = document.createElement("a"); a.href = u; a.download = "nitroos-" + new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z.png"; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 5000); status(N.T.status.shot); }
      catch (e) { status(N.T.status.shotFail); console.warn("screenshot", e); }
    };
    $("btn-sound").onclick = () => { const on = $("btn-sound").getAttribute("aria-pressed") !== "true"; $("btn-sound").setAttribute("aria-pressed", on ? "true" : "false"); A.setSound(on); };
  }

  // ---------- on-screen keyboard and phone keyboard ----------
  function wireKeyboardUi() {
    N.oskCtl = N.osk($("osk"), (c, d) => { sendKey(c, d); });
    $("osk").addEventListener("mousedown", e => e.preventDefault());
    $("btn-osk").onclick = () => { const on = $("osk").hidden; show("osk", on); $("btn-osk").setAttribute("aria-pressed", on ? "true" : "false"); setTimeout(fit, 30); if (running) $("screen").focus(); };
    const ime = $("ime"), SENT = "​";
    const reset = () => { ime.value = SENT; try { ime.setSelectionRange(1, 1); } catch (e) {} };
    $("btn-ime").onclick = () => { reset(); ime.focus(); status(N.T.status.ime); };
    ime.addEventListener("beforeinput", e => {
      if (!running) return;
      if (e.inputType === "deleteContentBackward") { e.preventDefault(); sendKey("Backspace", true); sendKey("Backspace", false); }
      else if (e.inputType === "insertLineBreak" || e.inputType === "insertParagraph") { e.preventDefault(); sendKey("Enter", true); sendKey("Enter", false); }
      else if (e.inputType === "insertText" || e.inputType === "insertCompositionText" || e.inputType === "insertFromPaste") { e.preventDefault(); if (e.data) A.sendText(e.data); }
    });
    ime.addEventListener("input", () => { const v = ime.value.replace(/​/g, ""); if (v) A.sendText(v); reset(); });
    ime.addEventListener("keydown", e => {
      if (!N.keys.isKnown(e.code) || !running) return;
      const nonPrintable = e.key.length > 1 || e.ctrlKey || e.altKey || e.metaKey;
      if (nonPrintable && e.key !== "Backspace" && e.key !== "Enter") { e.preventDefault(); sendKey(e.code, true); }
    });
    ime.addEventListener("keyup", e => { if (pressed.has(e.code)) { e.preventDefault(); sendKey(e.code, false); } });
  }

  // ---------- session persistence ----------
  async function refreshSessionUi() {
    const inf = N.persist.available() ? await N.persist.info() : null;
    $("saved-line").hidden = !inf; if (inf) $("saved-info").textContent = mb(inf.bytes) + " MB, " + utc(inf.time);
    $("sess-info").textContent = (kept ? "Keeping your session is ON. " : "Keeping your session is OFF (the default: it makes starting slower). ") +
      (inf ? "Saved: " + mb(inf.bytes) + " MB (" + mb(inf.rawBytes) + " MB uncompressed) at " + utc(inf.time) + "." : "Nothing saved.") + " Limit " + (cfg.persist && cfg.persist.max_mb || 300) + " MB, on this device only.";
  }
  // a saved session only fits the exact image it came from: tag = the emulator files and their sizes
  const imageTag = () => (cfg.emulator.image_id || "") + "|" + (cfg.emulator.files || []).map(f => f.url + ":" + (f.bytes || 0)).join(",");
  let saving = false;
  async function saveSession(why) {
    if (!kept || saving || !running || !A.caps.saveState) return;
    saving = true; status(N.T.status.saving);
    try {
      const ab = await A.saveState(); const r = await N.persist.save(ab, (cfg.persist && cfg.persist.max_mb) || 300, imageTag());
      status(r.ok ? "Session saved (" + mb(r.bytes) + " MB, " + N.fmtDur(r.ms / 1000) + ")." : r.why); N.lastSave = r;
    } catch (e) { status(N.T.status.saveFail); console.warn("save", e); }
    saving = false; refreshSessionUi();
  }
  async function clearSaved() { await N.persist.clear(); status(N.T.status.deleted); refreshSessionUi(); }
  let resetArm = 0;
  async function doReset() {
    const now = Date.now();
    if (now - resetArm > 5000) { resetArm = now; $("btn-reset").textContent = "Press again"; setTimeout(() => { $("btn-reset").textContent = "Restart"; }, 5000); return; }
    resetArm = 0; $("btn-reset").textContent = "Restart";
    await clearSaved();
    if (A.caps.resetNeedsReload) { sessionStorage.setItem("nitro.autostart", "1"); location.reload(); return; }   // an emulator that cannot be torn down in-page (QEMU-wasm threads): a fresh page load is the clean initial state
    running = false; releaseAllKeys(); A.stop();
    document.body.classList.remove("app-on"); show("app", false);
    await begin({ useSaved: false });
  }

  // ---------- phone: "open this on a computer" instead of a failed start ----------
  // A phone cannot give a tab the 2 GB the emulator needs (the memory check below passes on many Android phones because the memory is only reserved, then the system kills the tab).
  // So on a phone-like device (userAgentData.mobile, an Android/iPhone user agent, or a small touch-only screen) the start screen is replaced by this panel with screenshots, a "send this link"
  // button and a small "try anyway" link. Tablets and anything that does not look like a phone get the normal start screen. `?phone=0` or the "try anyway" link keeps the normal screen.
  N.isPhone = () => {
    try {
      if (navigator.userAgentData && navigator.userAgentData.mobile === true) return true;
      if (/Android[^;]*;[^)]*\bMobile\b|iPhone|iPod|Windows Phone/i.test(navigator.userAgent)) return true;
      return matchMedia("(pointer: coarse)").matches && !matchMedia("(any-pointer: fine)").matches && Math.min(screen.width, screen.height) < 600;
    } catch (e) { return false; }
  };
  const phoneOverride = () => /[?&]phone=0\b/.test(location.search) || sessionStorage.getItem("nitro.phone.try") === "1";
  function showPhone() {
    const mbs = cfg.landing && cfg.landing.download_mb; if (mbs) { $("phone-size").textContent = $("phone-size2").textContent = "about " + mbs + " MB"; }      // optional config landing.download_mb (start files + the whole disk); otherwise "a few hundred MB"
    for (const id of ["landing", "try", "nosupport"]) { const e = $(id); if (e) e.hidden = true; }
    show("phone", true);
    const url = location.href.split("#")[0].replace(/[?&]phone=0\b/, "");
    if (navigator.share) { $("phone-share").hidden = false; $("phone-share").onclick = () => navigator.share({ title: document.title, url }).catch(() => {}); }
    $("phone-copy").onclick = async () => { try { await navigator.clipboard.writeText(url); status(N.T.status.linkCopied); } catch (e) { status(N.T.status.linkCopyFail); } };
    return new Promise(res => { $("phone-try").onclick = ev => { ev.preventDefault(); sessionStorage.setItem("nitro.phone.try", "1"); show("phone", false); for (const id of ["landing", "try"]) { const e = $(id); if (e) e.hidden = false; } res(); }; });
  }

  // ---------- main ----------
  async function main() {
    const cfgUrl = "config/site.json";
    try { cfg = await (await fetch(cfgUrl, { cache: "no-cache" })).json(); }
    catch (e) { return problem(N.T.problem.config.title, N.T.problem.config.text, null, cfgUrl + " could not be loaded: " + ((e && e.message) || e)); }
    document.title = cfg.title || document.title; N.landing.fill(cfg);
    if (cfg.emulator && cfg.emulator.guest_mb) for (const e of document.querySelectorAll(".perf-mem")) e.textContent = String(cfg.emulator.guest_mb);   // the speed line names the memory of the PC from the config, not a fixed number
    if (cfg.downloads_url) { $("dl-link").href = cfg.downloads_url; show("dl-line", true); }
    try { await new Promise((ok, bad) => { const sc = document.createElement("script"); sc.src = "js/adapter-" + String(cfg.emulator.adapter).replace(/[^a-z0-9_-]/gi, "") + ".js"; sc.onload = ok; sc.onerror = () => bad(new Error("missing")); document.head.appendChild(sc); }); } catch (e) { return problem(N.T.problem.adapter.title, N.T.problem.adapter.text, null, "js/adapter-" + cfg.emulator.adapter + ".js is missing from the site."); }
    const mk = N.adapters && N.adapters[cfg.emulator.adapter];
    if (!mk) return problem(N.T.problem.adapter.title, N.T.problem.adapter.text, null, "Adapter '" + cfg.emulator.adapter + "' is not loaded.");
    A = N.adapterInstance = null;
    if (N.isPhone() && !phoneOverride()) await showPhone();      // before the adapter exists: nothing is downloaded for a phone that does not try
    cfg.emulator.container = $("screen");
    A = mk(cfg.emulator); N.adapterInstance = A; N.app = { cfg };
    if (!$("need-size").dataset.nitro) if (!$("need-size").dataset.nitro) $("need-size").textContent = "about " + Math.round((cfg.emulator.start_bytes || 30e6) / 1e6) + " MB";
    if (A.needs.sharedArrayBuffer && !window.crossOriginIsolated) { status(N.T.status.preparing); await N.coi.ensure(); }   // service worker + one reload when the host sends no isolation headers
    const bad = checkSupport(A);
    if (bad) { $("ns-title").textContent = bad[0]; $("ns-text").textContent = bad[1]; detailsFor("ns", bad[2]); show("nosupport", true); show("intro", false); return; }
    A.on("progress", onProgress);
    A.on("screen-size", fit);
    A.on("clipboard", e => { N.lastGuestClipboard = e.text; status(N.T.status.clip); });
    A.on("error", e => { status((e.message || "The emulator reported an error.") + (e.retryable ? " The system may stall; if it does, check your connection and reload." : "")); });
    A.on("shutdown", () => { status(N.T.status.shutdown); document.body.classList.add("pc-off"); });   // pc-off: no PC pointer to see any more, so the browser's pointer shows again over the screen
    // capability dependent controls
    if (!A.caps.sound) { $("btn-sound").disabled = true; $("btn-sound").title = "This build has no sound device"; }
    if (!A.caps.saveState || !N.persist.available()) { $("keep-wrap").hidden = true; $("btn-session").hidden = true; }
    if (!document.documentElement.requestFullscreen) $("full-wrap").hidden = true;
    if (!A.caps.screenshot) $("btn-shot").disabled = true;
    if (!A.caps.pause) $("btn-pause").disabled = true;
    $("keep-max").textContent = (cfg.persist && cfg.persist.max_mb) || 300;
    kept = N.persist.available() && localStorage.getItem("nitro.keep") === "1"; $("keep").checked = kept;
    $("keep").onchange = () => { kept = $("keep").checked; localStorage.setItem("nitro.keep", kept ? "1" : "0"); refreshSessionUi(); };
    $("btn-del-saved").onclick = clearSaved;
    refreshSessionUi();
    buildKeysMenu(); wireKeyboard(); wireMouse(); wireDialogs(); wireKeyboardUi();
    $("btn-start").onclick = () => { if ($("full-start") && $("full-start").checked && document.documentElement.requestFullscreen) { try { document.documentElement.requestFullscreen({ navigationUI: "hide" }).catch(() => {}); } catch (e) {} } begin({}); }; $("btn-start").disabled = false;   // enabled only now: a click before this point would have done nothing
    $("pr-reload").onclick = () => location.reload();
    $("btn-full").onclick = goFull; $("btn-fs-exit").onclick = leaveFull;
    $("btn-cad").onclick = () => combo(["ControlLeft", "AltLeft", "Delete"]);
    $("btn-keys").onclick = () => toggleKeys($("keys-menu").hidden);
    $("btn-capture").onclick = toggleCapture;
    $("btn-scale").onclick = () => setScale(SCALES[(SCALES.indexOf(scaleMode) + 1) % SCALES.length]);
    for (const b of document.querySelectorAll("#adv-scale button")) b.onclick = () => setScale(b.dataset.scale);
    setScale(scaleMode, true);
    $("btn-pause").onclick = () => { userPaused = !userPaused; applyPause(); };
    $("btn-resume").onclick = () => { userPaused = false; hiddenPaused = document.hidden; applyPause(); };
    $("btn-session").onclick = () => { refreshSessionUi(); $("dlg-session").showModal(); };
    $("sess-save").onclick = () => saveSession("manual"); $("sess-del").onclick = clearSaved;
    $("btn-reset").onclick = doReset;
    new ResizeObserver(fit).observe($("stagewrap")); window.addEventListener("resize", fit); window.addEventListener("orientationchange", () => setTimeout(fit, 100));
    const every = ((cfg.persist && cfg.persist.autosave_s) || 300) * 1000;
    setInterval(() => { if (!document.hidden && !userPaused) saveSession("auto"); }, every);
    document.addEventListener("visibilitychange", () => { if (document.hidden) saveSession("hidden"); });
    if (sessionStorage.getItem("nitro.autostart") === "1") { sessionStorage.removeItem("nitro.autostart"); begin({ useSaved: false }); }
    else if (new URLSearchParams(location.search).get("autostart") === "1") begin({});
  }
  main();
})();
