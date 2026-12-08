// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Renders data/licences.json (copied from data/licences.example.json by tools/assemble.py; edit it to describe what you serve).
(async () => {
  const el = (t, txt, a) => { const e = document.createElement(t); if (txt != null) e.textContent = txt; if (a) for (const k in a) e.setAttribute(k, a[k]); return e; };
  const root = document.getElementById("groups"); root.textContent = "";
  let d, cfg = {};
  try { d = await (await fetch("data/licences.json")).json(); cfg = await (await fetch("config/site.json")).json(); } catch (e) { root.textContent = "The licence list could not be loaded."; return; }
  document.getElementById("intro").textContent = d.intro || "";
  for (const g of d.groups) {
    root.appendChild(el("h2", g.title));
    const t = el("table", null, { class: "lic" }), h = el("tr");
    for (const c of ["Name", "Version", "Licence", "Used for", "Source", "Licence text"]) h.appendChild(el("th", c, { scope: "col" }));
    t.appendChild(h);
    for (const i of g.items) {
      const r = el("tr");
      r.appendChild(el("td", i.name)); r.appendChild(el("td", i.version || "")); r.appendChild(el("td", i.licence || ""));
      const u = el("td", (i.role || "") + (i.notes ? (i.role ? " - " : "") + i.notes : "")); r.appendChild(u);
      const s = el("td"); if (i.source && /^https?:\/\//.test(i.source)) s.appendChild(el("a", i.source, { href: i.source })); else s.textContent = i.source || ""; r.appendChild(s);
      const x = el("td"); if (i.text) x.appendChild(el("a", i.text.split("/").pop(), { href: i.text })); r.appendChild(x);
      t.appendChild(r);
    }
    root.appendChild(t);
  }
  document.getElementById("contact").innerHTML = 'The source code of the engine (emulator patches, build script, page, network stack and relay) is in the engine repository; the Bochs release source is at <a href="https://github.com/bochs-emu/Bochs">github.com/bochs-emu/Bochs</a>.';
})();
