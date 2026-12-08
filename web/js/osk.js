// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// On-screen keyboard. Keys are buttons that never take the focus (pointerdown is cancelled), so a phone's own keyboard does not pop up.
// Modifier keys: tap = latched for the next key, double tap = locked until tapped again.
(function () {
  const N = (window.Nitro = window.Nitro || {});
  const L = [
    [["Esc", "Escape"], ["F1"], ["F2"], ["F3"], ["F4"], ["F5"], ["F6"], ["F7"], ["F8"], ["F9"], ["F10"], ["F11"], ["F12"], ["Del", "Delete"]],
    [["`", "Backquote"], ..."1234567890".split("").map(c => [c, "Digit" + c]), ["-", "Minus"], ["=", "Equal"], ["\u232b", "Backspace", "wide"]],
    [["Tab", "Tab", "wide"], ..."qwertyuiop".split("").map(c => [c, "Key" + c.toUpperCase()]), ["[", "BracketLeft"], ["]", "BracketRight"], ["\\", "Backslash"]],
    [["Caps", "CapsLock", "wide"], ..."asdfghjkl".split("").map(c => [c, "Key" + c.toUpperCase()]), [";", "Semicolon"], ["'", "Quote"], ["Enter", "Enter", "wide"]],
    [["Shift", "ShiftLeft", "wide", "mod"], ..."zxcvbnm".split("").map(c => [c, "Key" + c.toUpperCase()]), [",", "Comma"], [".", "Period"], ["/", "Slash"], ["\u2191", "ArrowUp"], ["Shift", "ShiftRight", "mod"]],
    [["Ctrl", "ControlLeft", "wide", "mod"], ["Win", "MetaLeft", "mod"], ["Alt", "AltLeft", "mod"], ["Space", "Space", "xwide"], ["Alt", "AltRight", "mod"], ["Ctrl", "ControlRight", "mod"], ["\u2190", "ArrowLeft"], ["\u2193", "ArrowDown"], ["\u2192", "ArrowRight"]],
    [["Home"], ["End"], ["PgUp", "PageUp"], ["PgDn", "PageDown"], ["Ins", "Insert"], ["Menu", "ContextMenu"], ["PrtSc", "PrintScreen"]],
  ];
  N.osk = function (root, sendKey) {
    root.innerHTML = "";
    const mods = {};          // code -> {state:0|1|2, btn}
    const releaseLatched = () => { for (const c in mods) if (mods[c].state === 1) { sendKey(c, false); mods[c].state = 0; paint(mods[c]); } };
    const paint = m => { m.btn.classList.toggle("latched", m.state === 1); m.btn.classList.toggle("locked", m.state === 2); m.btn.setAttribute("aria-pressed", m.state ? "true" : "false"); };
    const head = document.createElement("div"); head.className = "osk-row osk-head";
    const mkb = (t, id, f) => { const b = document.createElement("button"); b.type = "button"; b.textContent = t; b.id = id; b.addEventListener("click", f); head.appendChild(b); return b; };
    mkb("F-keys and navigation", "osk-more", () => { root.classList.toggle("more"); root.querySelector("#osk-more").setAttribute("aria-pressed", root.classList.contains("more") ? "true" : "false"); }).setAttribute("aria-pressed", "false");
    mkb("Move keyboard up/down", "osk-pos", () => root.classList.toggle("top"));
    root.appendChild(head);
    let ri = 0;
    for (const row of L) {
      const d = document.createElement("div"); d.className = "osk-row" + (ri === 0 || ri === L.length - 1 ? " osk-extra" : ""); ri++;
      for (const [label, code0, cls, kind] of row) {
        const code = code0 || label;
        const b = document.createElement("button"); b.type = "button"; b.textContent = label; b.setAttribute("data-code", code); b.setAttribute("aria-label", ({ArrowUp:"Up",ArrowDown:"Down",ArrowLeft:"Left",ArrowRight:"Right",Backspace:"Backspace"})[code] || label);
        if (cls && cls !== "mod") b.className = cls;
        if (cls === "mod" || kind === "mod") {
          const m = (mods[code] = { state: 0, btn: b, last: 0 });
          b.setAttribute("aria-pressed", "false");
          b.addEventListener("pointerdown", e => e.preventDefault());
          b.addEventListener("click", () => {
            const now = Date.now();
            if (m.state === 0) { m.state = 1; sendKey(code, true); if (now - m.last < 450) m.state = 2; }
            else if (m.state === 1 && now - m.last < 450) m.state = 2;
            else { m.state = 0; sendKey(code, false); }
            m.last = now; paint(m);
          });
        } else {
          let held = null;
          b.addEventListener("pointerdown", e => { e.preventDefault(); sendKey(code, true); held = true; try { b.setPointerCapture(e.pointerId); } catch (x) {} });
          const up = () => { if (!held) return; held = null; sendKey(code, false); releaseLatched(); };
          b.addEventListener("pointerup", up); b.addEventListener("pointercancel", up);
          b.addEventListener("keydown", e => { if ((e.key === "Enter" || e.key === " ") && !e.repeat) { e.preventDefault(); sendKey(code, true); } });   // keyboard users can operate it too
          b.addEventListener("keyup", e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); sendKey(code, false); releaseLatched(); } });
        }
        d.appendChild(b);
      }
      root.appendChild(d);
    }
    return { releaseAll() { for (const c in mods) if (mods[c].state) { sendKey(c, false); mods[c].state = 0; paint(mods[c]); } } };
  };
})();
