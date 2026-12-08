// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Landing page helpers: duration format shared by the whole page, the "what you can try" list, the poster fallback.
(function () {
  const N = (window.Nitro = window.Nitro || {});
  // Durations are shown in whole seconds below 60 s ("45 s") and in whole minutes from 60 s on ("3 min"); never "187 s" and never decimals.
  N.fmtDur = function (sec) {
    sec = Math.max(0, Number(sec) || 0);
    if (sec < 59.5) return Math.round(sec) + " s";
    return Math.max(1, Math.round(sec / 60)) + " min";
  };
  // Config: emulator-independent page config key `landing.try` = [{"name","note"}]; the defaults list only what was measured on NitroOS from a saved state.
  const DEFAULT_TRY = [
    { name: "The Start menu", note: "opens in under a second" },
    { name: "Notepad", note: "type into it; about 7 s the first time, 4 s after that" },
    { name: "My Computer (the file explorer)", note: "about 5 s" },
    { name: "Everything else on the desktop", note: "opens too; some programs take much longer: this PC is imitated, not real" },
  ];
  N.landing = {
    fill(cfg) {
      const list = document.getElementById("try-list"); if (!list) return;
      const items = (cfg.landing && cfg.landing.try) || DEFAULT_TRY; list.textContent = "";
      for (const it of items) { const li = document.createElement("li"), b = document.createElement("strong"); b.textContent = it.name; li.appendChild(b); if (it.note) { const n = document.createElement("span"); n.textContent = it.note; li.appendChild(n); } list.appendChild(li); }
      const sz = (cfg.emulator && cfg.emulator.start_bytes) || 0; if (sz) { const e = document.getElementById("need-size"); if (e && !e.dataset.nitro) e.textContent = "about " + Math.round(sz / 1e6) + " MB"; }
      const img = document.getElementById("poster"); if (img) img.addEventListener("error", () => { const f = img.closest("figure"); if (f) f.hidden = true; });
    },
    hide() { for (const id of ["landing", "try"]) { const e = document.getElementById(id); if (e) e.hidden = true; } },
  };
})();
