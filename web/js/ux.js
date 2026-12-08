// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Presentation layer of the demo page (own work). It changes how the page looks and is arranged and never touches the emulator, the keyboard or the pointer:
// it reads state that the page controller (app.js), the emulator adapter and the network module (nitronet64.js) already publish and draws it.
// Hooks it reads: NitroNet.notice(cfg), Nitro.net.status() and the window event "nitro-net" (see net/nitronet64.js), net-line-slot (where the script puts its line),
// the download box of the emulator adapter (#dl-info and its siblings) and the elements of the page controller by id.
(function () {
  "use strict";
  const N = (window.Nitro = window.Nitro || {});
  const $ = id => document.getElementById(id);
  const body = document.body;
  const ls = { get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} } };
  const timers = new Map();
  const later = (key, fn, ms) => { clearTimeout(timers.get(key)); timers.set(key, setTimeout(fn, ms)); };
  const watch = (el, fn, opt) => { if (!el) return; const mo = new MutationObserver(fn); mo.observe(el, opt || { childList: true, subtree: true, characterData: true, attributes: true }); return mo; };
  N.ux = { version: 1 };

  // ------------------------------------------------------------------ popovers (keys, more, network)
  const pops = { keys: ["btn-keys", "keys-menu"], more: ["btn-more", "more-menu"], net: ["btn-net", "net-pop"] };
  function place(pop, btn) {
    pop.style.visibility = "hidden"; pop.hidden = false;
    const r = btn.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight, vw = innerWidth, vh = innerHeight, below = r.top < vh / 2;
    let left = btn.closest(".g-side") ? r.right - w : r.left; left = Math.max(8, Math.min(left, vw - w - 8));
    pop.style.left = left + "px"; pop.style.right = "auto";
    if (below) { pop.style.top = Math.min(r.bottom + 8, vh - 60) + "px"; pop.style.bottom = "auto"; } else { pop.style.bottom = (vh - r.top + 8) + "px"; pop.style.top = "auto"; }
    pop.style.visibility = "";
  }
  function setPop(name, on, focusBack) {
    const [bid, pid] = pops[name], b = $(bid), p = $(pid); if (!b || !p) return;
    if (on) { for (const o in pops) if (o !== name) setPop(o, false); place(p, b); }
    p.hidden = !on; b.setAttribute("aria-expanded", on ? "true" : "false");
    if (!on && focusBack) b.focus();
  }
  const anyOpen = () => Object.keys(pops).find(n => { const p = $(pops[n][1]); return p && !p.hidden; });
  function wirePops() {
    $("btn-more").addEventListener("click", () => { const on = $("more-menu").hidden; setPop("more", on); if (on) { const f = $("more-menu").querySelector("button:not(:disabled)"); if (f) f.focus(); } });
    $("btn-net").addEventListener("click", () => { const on = $("net-pop").hidden; setPop("net", on); if (on) { refreshNet(); const f = $("net-pop").querySelector("select:not([hidden]), button"); if (f) f.focus(); } });
    $("more-menu").addEventListener("click", e => { if (e.target.closest("button")) setTimeout(() => setPop("more", false), 0); });
    $("keys-menu").addEventListener("click", e => { if (e.target.closest("button")) setTimeout(() => { setPop("keys", false); const s = $("screen"); if (s) s.focus(); }, 0); });
    // the keys menu is opened and closed by app.js (hidden attribute): follow it to place it and to close the others
    watch($("keys-menu"), () => { const p = $("keys-menu"); if (!p.hidden && !p.style.left) { setPop("keys", true); } if (p.hidden) p.style.left = ""; }, { attributes: true, attributeFilter: ["hidden"] });
    document.addEventListener("pointerdown", e => {
      const open = anyOpen(); if (!open) return;
      const [bid, pid] = pops[open]; if ($(pid).contains(e.target) || $(bid).contains(e.target)) return;
      if (open === "keys") { $("keys-menu").hidden = true; $("keys-menu").style.left = ""; $("btn-keys").setAttribute("aria-expanded", "false"); } else setPop(open, false);
    }, true);
    document.addEventListener("keydown", e => {
      if (e.key !== "Escape") return; const open = anyOpen(); if (!open) return;
      if (open === "keys") return;                                   // app.js handles Escape inside the keys menu
      e.preventDefault(); setPop(open, false, true);
    });
    addEventListener("resize", () => { const o = anyOpen(); if (o) { if (o === "keys") { $("keys-menu").hidden = true; $("keys-menu").style.left = ""; $("btn-keys").setAttribute("aria-expanded", "false"); } else setPop(o, false); } });
    // the toolbar behaves like one: arrow keys move between its buttons
    $("toolbar").addEventListener("keydown", e => {
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      const bs = [...$("toolbar").querySelectorAll("button:not(:disabled)")].filter(b => b.offsetParent !== null), i = bs.indexOf(document.activeElement); if (i < 0) return;
      e.preventDefault(); bs[(i + (e.key === "ArrowRight" ? 1 : bs.length - 1)) % bs.length].focus();
    });
  }

  // ------------------------------------------------------------------ the toast under the toolbar (the page controller writes its messages to #status)
  function wireToast() {
    const st = $("status");
    const off = () => { st.classList.remove("on"); body.classList.remove("toast-on"); };
    watch(st, () => { if (st.textContent) { st.classList.add("on"); body.classList.add("toast-on"); later("toast", off, 4000); } else off(); }, { childList: true, characterData: true, subtree: true });
  }

  // ------------------------------------------------------------------ hints on the screen (they never take a click: pointer-events none)
  const HINT = "Click the screen to type.";
  function showHint(id, ms) { const h = $(id); if (!h) return; if (id === "focus-hint") { const st = $("status"); st.textContent = HINT; return; } h.classList.add("show"); later(id, () => h.classList.remove("show"), ms); }
  function wireHints() {
    const s = $("screen"), seen = () => +(ls.get("nitro.ux.hint") || 0);
    let everFocused = false;
    const ready = () => {
      if (seen() < 3) { ls.set("nitro.ux.hint", String(seen() + 1)); later("hint0", () => showHint("focus-hint", 8000), 4700); }
      if (matchMedia("(orientation: portrait) and (max-width: 760px)").matches && matchMedia("(pointer: coarse)").matches) { $("rotate-hint").hidden = false; showHint("rotate-hint", 10000); $("focus-hint").classList.remove("show"); }
    };
    watch($("app"), () => { if (!$("app").hidden && !$("app").dataset.uxReady) { $("app").dataset.uxReady = "1"; ready(); } }, { attributes: true, attributeFilter: ["hidden"] });
    s.addEventListener("focus", () => { everFocused = true; { const st = $("status"); if (st.textContent === HINT) st.textContent = ""; $("kb-chip").hidden = false; } $("focus-hint").classList.remove("show"); clearTimeout(timers.get("focus-hint")); });
    s.addEventListener("pointerdown", () => { { const st = $("status"); if (st.textContent === HINT) st.textContent = ""; } $("focus-hint").classList.remove("show"); $("rotate-hint").classList.remove("show"); });
    s.addEventListener("blur", () => { $("kb-chip").hidden = true; if (everFocused && !document.hidden) showHint("focus-hint", 5000); });
    matchMedia("(orientation: landscape)").addEventListener("change", e => { if (e.matches) $("rotate-hint").classList.remove("show"); });
  }

  // ------------------------------------------------------------------ crisp scaling: whole-number zoom is drawn without smoothing, other sizes with the browser's high-quality filter
  function wireScale() {
    const st = $("stage"); if (!st || !window.ResizeObserver) return;
    // r = device pixels per PC pixel (1:1 on a 2x display is 2): a whole number is drawn without smoothing
    const upd = () => {
      const g = (N.adapterInstance && N.adapterInstance.screenSize) || (N.app && N.app.cfg && N.app.cfg.emulator.screen) || { w: 1024 }, r = st.clientWidth * (window.devicePixelRatio || 1) / g.w;
      st.classList.toggle("pixel", r >= 1 && Math.abs(r - Math.round(r)) < 0.01);
    };
    new ResizeObserver(upd).observe(st); window.addEventListener("resize", upd);
    watch($("screen"), () => $("stage").classList.toggle("captured-ring", $("screen").classList.contains("captured")), { attributes: true, attributeFilter: ["class"] });
  }

  // ------------------------------------------------------------------ full screen: the "leave" button fades out when the pointer is away from the top edge
  function wireFull() {
    const b = $("btn-fs-exit"), w = $("stagewrap");
    const wake = () => { b.classList.remove("idle"); later("fs", () => { if (!b.matches(":hover") && document.activeElement !== b) b.classList.add("idle"); }, 3000); };
    watch(b, () => { if (!b.hidden) wake(); }, { attributes: true, attributeFilter: ["hidden"] });
    // the button sits at the top edge in the middle and is invisible and inert while idle: a guest window's buttons are never covered; moving to the top edge brings it back
    w.addEventListener("pointermove", e => { if (b.hidden) return; const r = w.getBoundingClientRect(); if (e.clientY - r.top < 8 && Math.abs(e.clientX - (r.left + r.width / 2)) < 110) wake(); });
    b.addEventListener("focus", () => b.classList.remove("idle"));
  }

  // ------------------------------------------------------------------ the About panel
  let aboutOpener = null;
  function openAbout(target, from) {
    const d = $("dlg-about"); if (!d || d.open) return; aboutOpener = from || document.activeElement; d.showModal();
    const t = target && $(target); d.querySelector(".about-in").scrollTop = 0; if (t) setTimeout(() => t.scrollIntoView({ block: "start" }), 0);
    $("about-close").focus();
  }
  function wireAbout() {
    const d = $("dlg-about");
    $("btn-about").addEventListener("click", e => openAbout(null, e.currentTarget));
    for (const [id, tgt] of [["btn-about-land", null], ["net-more", "notice"]]) { const a = $(id); if (a) a.addEventListener("click", e => { e.preventDefault(); openAbout(tgt, e.currentTarget); }); }
    $("about-close").addEventListener("click", () => d.close());
    d.addEventListener("click", e => { if (e.target === d) d.close(); });
    d.addEventListener("close", () => { if (aboutOpener && aboutOpener.focus) try { aboutOpener.focus(); } catch (e) {} aboutOpener = null; });
  }

  // ------------------------------------------------------------------ landing: the lines near the Start button are drawn from the same facts as the full text in the About panel
  const dnsName = cfg => { try { const h = new URL((cfg.emulator.network && cfg.emulator.network.doh_url) || "").hostname; return /cloudflare/i.test(h) ? "Cloudflare's public DNS service" : /dns\.google/i.test(h) ? "Google's public DNS service" : "the public DNS service " + h; } catch (e) { return "a public DNS service"; } };
  function landingLines(cfg) {
    const line = $("net-oneline"), more = $("net-more"); if (!line) return;
    const nt = window.NitroNet && window.NitroNet.notice ? window.NitroNet.notice(cfg) : null;          // the one true sentence for the route, from the network script (never written here)
    if (!nt) { line.hidden = true; } else { line.textContent = nt.short + " "; line.appendChild(more); line.hidden = false; const ph = $("net-oneline-phone"); if (ph) ph.textContent = nt.short; }
    if (cfg.downloads_url) { const a = $("about-dl"); a.href = cfg.downloads_url; a.hidden = false; $("dl-link").href = cfg.downloads_url; } else { $("dl-line").hidden = true; }
  }
  function wireLanding() {
    if (N.landing && N.landing.fill && !N.landing.__ux) { N.landing.__ux = true; const f0 = N.landing.fill; N.landing.fill = function (cfg) { f0.apply(this, arguments); try { landingLines(cfg); } catch (e) { console.warn("ux", e); } }; }
    // the start sentence and the memory warning come from the emulator adapter; show them as they are
    // the adapter's sentence is shown whole in the About panel; next to Start a shorter line with the same numbers
    const shorten = t => { const m = /^Start downloads ([\d.]+) MB .*loads the rest \(([\d.]+) MB\) in the background\. All of it stays in this browser for the next visit\.$/.exec(t); return m ? m[1] + " MB to start, then " + m[2] + " MB more load in the background. All of it stays in this browser for the next visit." : t; };
    const info = () => { const i = $("dl-info"); if (i && i.textContent) { const t = i.textContent.trim(), s = shorten(t); const sl = $("start-line"); if (sl && sl.textContent !== s) sl.textContent = s; if ($("about-start").textContent !== t) $("about-start").textContent = t; } };
    const low = () => { const l = document.querySelector("#notice .lowmem"); const w = $("lowmem-warn"); if (l && w) { w.textContent = l.textContent; w.hidden = false; } };
    setInterval(info, 400); watch($("notice"), low, { childList: true, subtree: true });
    low();
  }

  // ------------------------------------------------------------------ launch card: ONE card from the click on Start to the desktop (download, restore, first picture)
  // Facts come from Nitro.prefetch.progress() / the event "nitro:progress" (candidate 50 on) and, when that is absent, from the text line of the adapter's own box
  // (download) and from the page controller's #bar, #stages and #load-text (restore and first picture). The card never shows a number that goes backwards.
  const L = { fail: false, sig: "", sigAt: 0, on: false, t0: 0, tick: 0, q: -1, maxPct: 0, off: 0, sawDl: false, hold: 0, sp: [] };
  const fmtDur = s => (N.fmtDur ? N.fmtDur(s) : Math.round(s) + " s");
  const fmtMB = b => (b / 1048576).toFixed(b < 10485760 ? 1 : 0);
  function pfProgress() { try { return N.prefetch && N.prefetch.progress ? N.prefetch.progress() : null; } catch (e) { return null; } }
  function say(t) { const e = $("launch-live"); if (e && e.textContent !== t) e.textContent = t; }
  // download facts of the first part: {pct, line, complete}
  function dlFacts() {
    const p = pfProgress();
    if (p && p.phase === "start" && p.total > 0) {
      const pct = p.complete ? 100 : Math.min(99, Math.floor(100 * p.have / p.total));
      let line = fmtMB(p.have) + " of " + fmtMB(p.total) + " MB (" + pct + " %)";
      if (!p.complete) line += p.paused ? ", paused" : p.bytesPerSec > 0 ? ", " + fmtMB(p.bytesPerSec) + " MB/s, about " + fmtDur(p.etaSec) + " left" : ", estimating the time";
      return { pct, line, complete: p.complete };
    }
    const dlInfo = $("dl-info"), w = dlInfo && dlInfo.nextElementSibling, t = w && w.lastElementChild, bar = w && w.firstElementChild && w.firstElementChild.firstElementChild;
    const txt = t ? t.textContent : "", m = /([\d.]+) of ([\d.]+) MB \((\d+) %\)/.exec(txt), sp = /([\d.]+) MB\/s - about (.+?) left/.exec(txt);
    let pct = m ? +m[3] : bar ? parseFloat(bar.style.width) || 0 : 0; const complete = /complete/.test(txt); if (complete) pct = 100;
    const line = m ? m[1] + " of " + m[2] + " MB (" + m[3] + " %)" + (sp ? ", " + sp[1] + " MB/s, about " + sp[2] + " left" : complete ? "" : ", estimating the time") : "Getting the page ready";
    return { pct, line, complete };
  }
  function setCard(o) {
    const ring = $("l-ring"), spin = o.pct == null;
    ring.classList.toggle("spin", spin); $("l-barwrap").classList.toggle("ind", spin);
    if (!spin) { $("ring-arc").style.setProperty("--p", o.pct); $("l-bar").style.width = o.pct + "%"; } else { $("l-bar").style.width = ""; }
    if ($("l-step").textContent !== o.step) $("l-step").textContent = o.step;
    if ($("l-head").textContent !== o.head) $("l-head").textContent = o.head;
    if ($("l-line").textContent !== o.line) $("l-line").textContent = o.line;
  }
  function launchTick() {
    if (L.fail) return;
    const loading = !$("loading").hidden, now = (performance.now() - L.t0) / 1000;
    $("l-elapsed").textContent = "Elapsed: " + fmtDur(now);
    const slot = $("l-slot"), dn = $("dl-now"); if (dn && !slot.contains(dn)) { slot.appendChild(dn); dn.style.cssText = ""; }
    if (!loading) {
      const f = dlFacts(); L.sawDl = true; if (f.pct > L.maxPct) L.maxPct = f.pct;
      { const pf = pfProgress(), sig = pf ? String(pf.have) : f.line.replace(/,.*$/, ""), t = performance.now(); if (sig !== L.sig || document.hidden || (pf && (pf.paused || pf.complete))) { L.sig = sig; L.sigAt = t; } else if (t - L.sigAt > 30000) { launchFail("The download is not moving", "No data has arrived for 30 seconds. Check your internet connection, then press Try again.", "stalled at " + f.line + " (no change for " + Math.round((t - L.sigAt) / 1000) + " s)"); return; } }
      setCard({ step: "Step 1 of 3", head: "Downloading NitroOS", line: f.line, pct: Math.max(f.pct, L.maxPct) });
      const q = Math.floor(L.maxPct / 25); if (q !== L.q) { L.q = q; say(q >= 4 ? "Download finished" : "Downloading NitroOS, " + Math.round(L.maxPct) + " percent"); }
      return;
    }
    const li = document.querySelector("#stages li.active"), stage = li ? li.dataset.stage : "download", slow = now > 25 && stage !== "download";
    if (stage === "download") {
      const bar = $("bar"), txt = $("load-text").textContent, m = /([\d.]+) of ([\d.]+) MB/.exec(txt), pf = pfProgress();
      const here = pf ? pf.complete : L.sawDl && L.maxPct >= 99;           // "Start now" before the end of the download must not say that everything is here
      if (here) { setCard({ step: "Step 1 of 3", head: "Downloading NitroOS", line: "All of it is here. Opening the files.", pct: 100 }); return; }
      if (pf && pf.phase === "start") { const f = dlFacts(); if (f.pct > L.maxPct) L.maxPct = f.pct; setCard({ step: "Step 1 of 3", head: "Downloading NitroOS", line: f.line, pct: Math.max(f.pct, L.maxPct) }); return; }
      const pct = bar.hasAttribute("value") ? Math.min(100, Math.floor(100 * bar.value / (bar.max || 100))) : 0; let line = "Getting the page ready";
      if (m) { const t = performance.now(); L.sp.push([t, +m[1]]); while (L.sp.length > 2 && t - L.sp[0][0] > 8000) L.sp.shift(); const a = L.sp[0], z = L.sp[L.sp.length - 1], dt = (z[0] - a[0]) / 1000;
        line = m[1] + " of " + m[2] + " MB (" + pct + " %)" + (dt > 2 && z[1] > a[1] ? ", " + ((z[1] - a[1]) / dt).toFixed(1) + " MB/s, about " + fmtDur((+m[2] - z[1]) / ((z[1] - a[1]) / dt)) + " left" : ", estimating the time"); }
      if (pct > L.maxPct) L.maxPct = pct; setCard({ step: "Step 1 of 3", head: "Downloading NitroOS", line, pct: Math.max(pct, L.maxPct) }); return;
    }
    if (stage === "restore") setCard({ step: "Step 2 of 3", head: "Starting the PC", line: slow ? "Still starting. On a slower computer this can take a minute or more." : "Restoring the saved PC. The time depends on your computer.", pct: null });
    else setCard({ step: "Step 3 of 3", head: "Showing the desktop", line: slow ? "Still starting. On a slower computer this can take a minute or more." : "Waiting for the first picture of the desktop.", pct: null });
  }
  const GEN = "Something went wrong while starting the PC. Press Try again; if it keeps happening, reload the page or try another browser.";
  function launchFail(head, line, raw) {
    if (L.fail) return; L.fail = true;
    $("launch").classList.add("failed"); $("l-ring").classList.remove("spin"); $("l-barwrap").classList.remove("ind");
    $("l-step").textContent = "Stopped"; $("l-head").textContent = head; $("l-line").textContent = line || GEN;
    $("l-retry").hidden = false; const raw2 = String(raw || "").trim() || "No further message was given."; $("l-raw").textContent = raw2; $("l-det").hidden = false;
    say(head + ". " + (line || GEN)); setTimeout(() => { try { $("l-retry").focus(); } catch (e) {} }, 50);
  }
  function launchSync() {
    const intro = $("intro"), btn = $("btn-start"), di = $("dl-info"), box = di && di.nextElementSibling;     // the adapter hides the sentence and shows its bar while it downloads (the button text is not reliable: the adapter resets it)
    const dl = !intro.hidden && btn.disabled && !!(di && di.hidden && box && !box.hidden), loading = !$("loading").hidden;
    const stop = !$("app").hidden || !$("problem").hidden || body.classList.contains("app-on"), want = (dl || loading) && !stop;
    const t = performance.now();
    if (want) L.off = 0;
    if (want && !L.on) { L.on = true; L.fail = false; L.sig = ""; L.sigAt = t; $("launch").classList.remove("failed"); $("l-retry").hidden = true; $("l-det").hidden = true; L.t0 = t; L.q = -1; L.maxPct = 0; L.sawDl = false; L.sp = []; $("launch").hidden = false; body.classList.add("s-launch"); launchTick(); L.tick = setInterval(launchTick, 250); }
    else if (!want && L.on) { if (!stop && !L.off) L.off = t; if (stop || t - L.off > 900) { L.on = false; L.off = 0; clearInterval(L.tick); $("launch").hidden = true; body.classList.remove("s-launch"); } }   // the hand-over between the two parts must not flicker: wait 0.9 s before taking the card down
  }
  function tagDlbar() { const pb = $("btn-prefetch-pause"); if (pb && pb.parentNode && !pb.parentNode.classList.contains("dlbar")) pb.parentNode.classList.add("dlbar"); }
  function wireLaunch() {
    watch($("app"), tagDlbar, { childList: true });
    watch($("btn-start"), launchSync, { childList: true, characterData: true, subtree: true, attributes: true });
    for (const id of ["intro", "loading", "problem", "app"]) watch($(id), launchSync, { attributes: true, attributeFilter: ["hidden"] });
    setInterval(launchSync, 300);                                   // the adapter's hide/show of its bar is a plain attribute change on elements that appear late: poll as well
    window.addEventListener("nitro:progress", () => { if (L.on) launchTick(); });
    $("l-cancel").addEventListener("click", () => location.reload());
    $("l-retry").addEventListener("click", () => location.reload());
    // a failure: the card is hidden by launchSync (problem is shown) and the focus goes to the message
  }

  // ------------------------------------------------------------------ the PC stopped: an uncaught emulator abort, an error the adapter reports, or no reaction at all
  // While the launch card is up a failure goes to the card (Try again); while the PC runs it goes to #crash over the dimmed screen (Restart). The raw message is behind Details.
  const C = { on: false };
  const CRASH_RE = /unaligned|Aborted\(|RuntimeError|unreachable|memory access out of bounds|null function|divide by zero|integer overflow|table index|emulator aborted|Assertion failed|abort\(/i;
  const CRASH_TXT = {
    hard: ["The PC stopped unexpectedly", "The emulated PC crashed or stopped answering, so what was open in it is lost. Press Restart to start it again. If it keeps happening, try another browser (Chrome, Edge or Firefox on a desktop computer)."],
    soft: ["The PC may have stopped", "An error was reported from inside the emulator. The PC may still be running, so you can keep going; if it has really stopped, press Restart (what was open in it is then lost)."],
    damaged: ["A part of the PC's disk arrived damaged", "A part of the PC's disk arrived damaged, and it was damaged again on a second download, so the PC cannot go on and what was open in it is lost. Press Restart to download it again and start the PC."]
  };
  // the page's own debug log (N.ux.log, also the console): the raw message with its stack, read by the Details line of the card
  function logCrash(raw, why, stack) {
    const t = new Date().toISOString(), line = t + " " + raw + (why ? " (" + why + ")" : "") + (stack ? "\n" + String(stack).split("\n").slice(0, 12).join("\n") : "");
    (N.ux.log = N.ux.log || []).push(line); if (N.ux.log.length > 50) N.ux.log.shift();
    try { console.error("[nitro] " + line); } catch (e) {}
    return line;
  }
  // soft = an uncaught error / rejection WITHOUT the adapter's own abort event: the PC may well be alive, so the session is NOT replaced (Keep going or Restart);
  // hard = the adapter says it is dead, or the freeze detector found nothing: Restart only.
  // kind "damaged" = the adapter says a disk piece the PC reads stayed damaged after a second download: a hard stop with its own true sentence (it also replaces
  // the text of a generic hard card that came first, because the emulator's own error can follow the adapter's event)
  function failure(raw, why, stack, soft, damaged) {
    raw = String(raw || "").trim() || "No further message was given.";
    const line = logCrash(raw, why, stack), kind = damaged ? "damaged" : soft ? "soft" : "hard";
    if (damaged && C.on && N.ux.crashKind !== "damaged" && !$("crash").hidden) {
      C.soft = false; N.ux.crashed = raw; N.ux.crashKind = kind; $("crash-h").textContent = CRASH_TXT[kind][0]; $("crash-t").textContent = CRASH_TXT[kind][1];
      $("crash-raw").textContent = (N.ux.log || [line]).join("\n\n"); $("crash-keep").hidden = true; $("crash-restart").classList.add("primary"); $("crash-keep").classList.remove("primary");
      $("crash-restart").focus(); try { N.adapterInstance && N.adapterInstance.stop && N.adapterInstance.stop(); } catch (e) {} return;
    }
    if (C.on && !(C.soft && !soft)) return;                           // a card is up (a hard one stays hard; a soft one only upgrades)
    if (C.kept && soft) return;                                       // the visitor chose Keep going: more soft errors are logged only
    if (!$("app").hidden) {
      C.on = true; C.soft = !!soft; N.ux.crashed = raw; N.ux.crashKind = kind;
      $("crash-h").textContent = CRASH_TXT[kind][0]; $("crash-t").textContent = CRASH_TXT[kind][1];
      $("crash-raw").textContent = (N.ux.log || [line]).join("\n\n"); $("crash-keep").hidden = !soft; $("crash-keep").classList.toggle("primary", !!soft); $("crash-restart").classList.toggle("primary", !soft); $("crash").hidden = false; body.classList.add("crashed");
      $(soft ? "crash-keep" : "crash-restart").focus();
      if (!soft) try { N.adapterInstance && N.adapterInstance.stop && N.adapterInstance.stop(); } catch (e) {}
    } else if (L.on && !$("problem").offsetWidth) { damaged ? launchFail("A downloaded file is damaged", "A part of the PC's disk arrived damaged, also on a second download, so nothing was started. Press Try again to download it once more.", raw + (why ? " (" + why + ")" : "")) : launchFail("The PC did not start", GEN, raw + (why ? " (" + why + ")" : "")); }
  }
  function wireCrash() {
    $("crash-restart").addEventListener("click", () => location.reload());
    $("crash-keep").addEventListener("click", () => {                 // session untouched: close the card; the freeze detector below decides whether it comes back (hard)
      C.on = false; C.soft = false; C.kept = true; $("crash").hidden = true; body.classList.remove("crashed"); HB.at = performance.now(); HB.probe = 0; HB.sig = "";
    });
    window.addEventListener("error", e => {
      const m = (e && (e.message || (e.error && e.error.message))) || "", f = (e && e.filename) || "";
      if (/\/(ux|app|landing|clock|keys|persist|osk|touch|texts)\.js/.test(f)) return;                  // the page's own scripts are not the emulator
      if (CRASH_RE.test(m)) failure(m + (f ? " [" + f.split("/").pop() + ":" + (e.lineno || 0) + "]" : ""), "uncaught error", e.error && e.error.stack, true);
    });
    window.addEventListener("unhandledrejection", e => { const r = e && e.reason, m = String((r && r.message) || r || ""); if ((typeof WebAssembly === "object" && r instanceof WebAssembly.RuntimeError) || CRASH_RE.test(m)) failure(m, "unhandled rejection", r && r.stack, true); });
    let hooked = null;
    setInterval(() => {
      const A = N.adapterInstance; if (A && A !== hooked && A.on) { hooked = A; A.on("error", ev => { if (ev && (ev.code === "emulator" || ev.retryable === false)) failure(ev.message || "The emulator reported an error.", "emulator error event", ev.stack || (ev.error && ev.error.stack), false, !!(ev.code === "download" && ev.reason === "checksum")); }); }
    }, 500);
    // no picture change and no reaction: after 20 s without any change one harmless Shift tap is sent; if the emulator does not take it in 8 s the PC is stuck
    const HB = { sig: "", at: performance.now(), probe: 0 };
    setInterval(() => {
      const A = N.adapterInstance, now = performance.now(); if ((C.on && !C.soft) || !A || !A.guestStats || $("app").hidden || document.hidden || !$("warmup").hidden) { HB.at = now; HB.probe = 0; return; }
      const s = A.guestStats(); if (s.state === 2) { HB.at = now; HB.probe = 0; return; }                 // 2 = paused; the page pauses the PC itself when the tab is hidden or the visitor pressed Pause
      const sig = [s.qemuFrames, s.seq, s.head].join(); N.ux.hb = { sig, ageMs: Math.round(now - HB.at), probes: N.ux.probes || 0 };
      if (sig !== HB.sig) { HB.sig = sig; HB.at = now; HB.probe = 0; return; }
      if (!HB.probe) { if (now - HB.at > 20000) { HB.probe = now; N.ux.probes = (N.ux.probes || 0) + 1; try { A.sendKey("ShiftLeft", true); A.sendKey("ShiftLeft", false); } catch (e) {} } return; }
      if (now - HB.probe > 8000) failure("No picture and no reaction for " + Math.round((now - HB.at) / 1000) + " s while the PC should be running.", "stalled", "", false);
    }, 1000);
  }

  // ------------------------------------------------------------------ network indicator and details
  const NETLABEL = { online: st => st.route === "relay" ? "Online: relay" : "Online: your browser", standby: () => "Online: relay (idle)", connecting: () => "Connecting...", fallback: () => "Your browser (fallback)", "relay-off": () => "Your browser (relay off)", "used-up": () => "Your browser (relay used up)", off: () => "Network off" };
  const NETLONG = { online: st => st.route === "relay" ? "Online through the NitroOS relay" : "Online through your browser", standby: () => "Online through the NitroOS relay (idle: it connects again when the PC inside sends something)", connecting: () => "Connecting to the relay", fallback: () => "The relay does not answer: using your browser", "relay-off": () => "The relay is switched off: using your browser", "used-up": () => "The relay's daily amount is used up: using your browser", off: () => "Network off (cable unplugged)" };
  // one or two plain sentences out of the network script's own full text (the rest stays behind the disclosure, unchanged)
  function gist(d, fallback) {
    const parts = (d || "").split(/(?<=[.!?])\s+(?=[A-Z])/).filter(Boolean); if (parts.length && /^Network:/.test(parts[0])) parts.shift();
    if (!parts.length) return fallback || ""; let t = parts[0]; if (t.length < 70 && parts[1]) t += " " + parts[1]; return t;
  }
  function refreshNet() {
    const st = N.net && N.net.status ? N.net.status() : null, b = $("btn-net"); if (!st) return;
    const dot = st.state === "relay-off" || st.state === "used-up" ? "fallback" : st.state === "standby" ? "online" : st.state, state = NETLABEL[st.state] ? st.state : "online";
    b.dataset.state = dot; const label = NETLABEL[state](st); $("net-label").textContent = label; b.title = "Network: " + label;
    b.setAttribute("aria-label", "Network: " + label + ". Open the details.");
    const row = document.querySelector(".np-status"); row.dataset.state = dot; $("np-state").textContent = NETLONG[state](st);
    $("net-sum").textContent = st.enabled === false ? "The PC inside is not connected to the internet. Turn the switch on to connect it." : gist(st.details, st.short);
    const sw = $("np-switch"); sw.setAttribute("aria-checked", st.enabled ? "true" : "false"); sw.setAttribute("aria-label", "Network " + (st.enabled ? "on" : "off"));
    const seg = $("np-route"), ch = st.choices || ["relay", "page"]; seg.classList.toggle("one", ch.length < 2);
    seg.querySelectorAll("button").forEach(x => { x.hidden = !ch.includes(x.dataset.route); x.setAttribute("aria-checked", st.choice === x.dataset.route ? "true" : "false"); });
    { const d = st.details || "", i = d.search(/\s(?=ping: |tracert does not work in the demo)/), ping = i >= 0 ? d.slice(i).trim() : "", rest = i >= 0 ? d.slice(0, i).trim() : d;   // the script's own words; the ping sentence is shown under the status, the rest behind the disclosure
      $("np-detail").textContent = rest; const pe = $("np-ping"); pe.hidden = !ping; pe.textContent = ping; }
    $("np-more-s").textContent = st.enabled === false ? "Details" : st.route === "relay" ? "What the relay can see" : "Where the traffic goes";
  }
  function wireNet() {
    window.addEventListener("nitro-net", refreshNet);
    $("np-switch").addEventListener("click", () => { const s = N.net && N.net.status && N.net.status(); if (s && N.net.setOn) { N.net.setOn(!s.enabled); refreshNet(); } });
    $("np-route").addEventListener("click", e => { const x = e.target.closest("button[data-route]"); if (x && N.net && N.net.choose) { N.net.choose(x.dataset.route); refreshNet(); } });
    const t0 = performance.now(); const chk = setInterval(() => { if (N.net && N.net.status) { clearInterval(chk); refreshNet(); } else if (!$("app").hidden && performance.now() - (N.ux.appAt || t0) > 4000) { $("btn-net").hidden = true; clearInterval(chk); } }, 500);
    watch($("app"), () => { if (!$("app").hidden && !N.ux.appAt) N.ux.appAt = performance.now(); }, { attributes: true, attributeFilter: ["hidden"] });
  }
  // the adapter's "loading the rest of the system" bar is out of sight; its progress is drawn in the control bar and its pause button is in More
  function wireMini() {
    const mini = $("dl-mini"), prog = $("tb-prog"), px = $("btn-dlpause");
    px.addEventListener("click", () => { const pb = $("btn-prefetch-pause"); if (pb) pb.click(); });
    setInterval(() => {
      const wu = $("warmup"); if (wu && !wu.hidden) { const t = (document.getElementById("warm-time") || {}).textContent || ""; mini.hidden = false; mini.textContent = "Starting NitroOS: the PC is waking up and ignores input for a moment" + (t ? " (" + t.trim() + ")" : ""); mini.title = wu.textContent.replace(/\s+/g, " ").trim(); }
      const pb = $("btn-prefetch-pause"), bar = pb && pb.parentNode; const live = !!(bar && bar.classList.contains("dlbar") && getComputedStyle(bar).visibility !== "hidden");
      if (!live) { if (!(wu && !wu.hidden)) mini.hidden = true; prog.classList.add("idle"); px.hidden = true; return; }
      if (wu && !wu.hidden) { prog.classList.remove("idle"); return; }
      const txt = (bar.children[1] || bar).textContent.replace(/\s+/g, " ").trim(), m = /(\d+) %/.exec(txt), e = /about (.+? left)/.exec(txt);
      mini.hidden = false; mini.textContent = m ? "Loading the rest of the system: " + m[1] + " %" + (e ? ", " + e[1] : "") : "Loading the rest of the system"; mini.title = txt;
      prog.classList.remove("idle"); prog.firstElementChild.style.width = (m ? +m[1] : 0) + "%";
      px.hidden = false; px.textContent = pb.textContent.trim() || "Pause download";
    }, 500);
  }

  // ------------------------------------------------------------------ the screenshot on the first screen is a second Start control; both ways start with a zoom from the picture to the place of the live screen
  // The start itself is the Start button's own click (same code path, same guards); the zoom is a picture (#zoomghost) that grows by transform only, ends exactly where the live screen will be
  // (computed from the layout of the running page: toolbar height, border of the stage area, the scale mode) and fades out when the live screen shows. It never delays the download.
  function wireStart() {
    const btn = $("btn-start"), go = $("poster-go"), img = $("poster"); if (!btn || !go || !img) return;
    const reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
    let ghost = null, ghostAt = 0, startedAt = 0;
    const busy = () => !!startedAt && $("app").hidden && (performance.now() - startedAt < 1500 || L.on);
    const sync = () => go.setAttribute("aria-disabled", btn.disabled || busy() ? "true" : "false");
    watch(btn, sync, { attributes: true, attributeFilter: ["disabled"] }); sync();
    function target() {
      // the layout of the running page is read with body.app-on set for the length of this function (same task: nothing is painted with it); the phone layout puts the title bar in the flow
      const cs = e => getComputedStyle(e), px = v => parseFloat(v) || 0, had = body.classList.contains("app-on"); if (!had) body.classList.add("app-on");
      try {
        const wc = cs($("stagewrap")), tc = cs($("toolbar")), hc = cs($("top")), tbH = px(tc.height), topH = hc.position === "fixed" ? 0 : px(hc.height);
        const aw = innerWidth - px(wc.borderLeftWidth) - px(wc.borderRightWidth), ah = innerHeight - topH - tbH - px(wc.borderTopWidth) - px(wc.borderBottomWidth), [w, h] = N.scale.size(aw, ah);
        return { w, h, x: px(wc.borderLeftWidth) + (aw - w) / 2, y: topH + (tc.order === "3" ? 0 : tbH) + px(wc.borderTopWidth) + (ah - h) / 2 };
      } finally { if (!had) body.classList.remove("app-on"); }
    }
    function play() {
      if (reduce() || ghost) return;
      const r = img.getBoundingClientRect(); if (r.width < 40 || r.bottom < 0 || r.top > innerHeight) return;
      let t; try { t = target(); } catch (e) { return; } if (!(t.w > 0 && t.h > 0)) return;
      ghost = document.createElement("img"); ghost.id = "zoomghost"; ghost.alt = ""; ghost.src = img.currentSrc || img.src; ghost.width = t.w; ghost.height = t.h; ghostAt = performance.now();
      ghost.style.cssText = "width:" + t.w + "px;height:" + t.h + "px;left:" + t.x + "px;top:" + t.y + "px;transform:translate(" + (r.left - t.x) + "px," + (r.top - t.y) + "px) scale(" + (r.width / t.w) + "," + (r.height / t.h) + ")";
      document.body.appendChild(ghost); body.classList.add("zoom-on"); void ghost.offsetWidth;
      requestAnimationFrame(() => { if (!ghost) return; ghost.classList.add("go"); ghost.style.transform = "none"; });
      setTimeout(() => body.classList.remove("zoom-on"), 440);
    }
    document.addEventListener("click", e => { if (!btn.contains(e.target) || btn.disabled || !$("app").hidden || busy()) return; startedAt = performance.now(); play(); sync(); }, true);
    const fire = () => { if (btn.disabled || !$("app").hidden || busy()) return; btn.click(); };
    go.addEventListener("click", fire);
    go.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fire(); } });
    setInterval(() => {
      sync(); if (!ghost) return; const age = performance.now() - ghostAt; if (age < 460) return;
      if (!$("app").hidden || (!L.on && age > 1800)) { const g = ghost; ghost = null; body.classList.remove("zoom-on"); g.classList.add("out"); setTimeout(() => g.remove(), 320); }
    }, 150);
  }
  function init() { wirePops(); wireToast(); wireHints(); wireScale(); wireStart(); wireFull(); wireAbout(); wireLanding(); wireLaunch(); wireCrash(); wireNet(); wireMini(); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
