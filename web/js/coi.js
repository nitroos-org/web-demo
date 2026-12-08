// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Cross-origin isolation without server headers: register coi-sw.js and reload ONCE on the first visit.
// N.coi.ensure() resolves when the page is isolated or when it is clear that it will not become so; it never resolves while a reload is under way.
(function () {
  const N = (window.Nitro = window.Nitro || {});
  const KEY = "nitro.coi.reload";
  const coi = (N.coi = { state: window.crossOriginIsolated ? "headers-or-worker" : "none", why: "" });
  coi.ensure = async function () {
    if (window.crossOriginIsolated) { coi.state = "isolated"; return coi; }
    if (!window.isSecureContext) { coi.state = "unavailable"; coi.why = "insecure"; return coi; }       // service workers need https (or localhost)
    if (!("serviceWorker" in navigator)) { coi.state = "unavailable"; coi.why = "no-sw"; return coi; }
    if (sessionStorage.getItem(KEY) === "1") { sessionStorage.removeItem(KEY); coi.state = "failed"; coi.why = "still-not-isolated"; return coi; }   // we already reloaded once
    try {
      const reg = await navigator.serviceWorker.register(new URL("coi-sw.js", document.baseURI).href);
      if (!navigator.serviceWorker.controller) {                       // first visit: wait until the worker controls the page, then reload once
        await new Promise(res => { const w = reg.installing || reg.waiting || reg.active; if (!w) return res(); if (w.state === "activated") return res(); w.addEventListener("statechange", () => { if (w.state === "activated") res(); }); setTimeout(res, 8000); });
        sessionStorage.setItem(KEY, "1"); coi.state = "reloading"; location.reload(); return new Promise(() => {});
      }
      coi.state = "failed"; coi.why = "controlled-but-not-isolated"; return coi;    // the worker is in charge and the page is still not isolated
    } catch (e) { coi.state = "unavailable"; coi.why = "register-failed: " + (e && e.message); return coi; }
  };
})();
