// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Key tables: DOM KeyboardEvent.code -> PC scancode set 1, and US-layout characters -> (code, shift).
(function () {
  const N = (window.Nitro = window.Nitro || {});
  const sc = {};
  const plain = "Escape:01 Digit1:02 Digit2:03 Digit3:04 Digit4:05 Digit5:06 Digit6:07 Digit7:08 Digit8:09 Digit9:0A Digit0:0B Minus:0C Equal:0D Backspace:0E Tab:0F " +
    "KeyQ:10 KeyW:11 KeyE:12 KeyR:13 KeyT:14 KeyY:15 KeyU:16 KeyI:17 KeyO:18 KeyP:19 BracketLeft:1A BracketRight:1B Enter:1C ControlLeft:1D " +
    "KeyA:1E KeyS:1F KeyD:20 KeyF:21 KeyG:22 KeyH:23 KeyJ:24 KeyK:25 KeyL:26 Semicolon:27 Quote:28 Backquote:29 ShiftLeft:2A Backslash:2B " +
    "KeyZ:2C KeyX:2D KeyC:2E KeyV:2F KeyB:30 KeyN:31 KeyM:32 Comma:33 Period:34 Slash:35 ShiftRight:36 NumpadMultiply:37 AltLeft:38 Space:39 CapsLock:3A " +
    "F1:3B F2:3C F3:3D F4:3E F5:3F F6:40 F7:41 F8:42 F9:43 F10:44 NumLock:45 ScrollLock:46 Numpad7:47 Numpad8:48 Numpad9:49 NumpadSubtract:4A " +
    "Numpad4:4B Numpad5:4C Numpad6:4D NumpadAdd:4E Numpad1:4F Numpad2:50 Numpad3:51 Numpad0:52 NumpadDecimal:53 IntlBackslash:56 F11:57 F12:58";
  const ext = "NumpadEnter:1C ControlRight:1D NumpadDivide:35 PrintScreen:37 AltRight:38 Home:47 ArrowUp:48 PageUp:49 ArrowLeft:4B ArrowRight:4D End:4F ArrowDown:50 PageDown:51 Insert:52 Delete:53 MetaLeft:5B MetaRight:5C ContextMenu:5D";
  for (const t of plain.split(" ")) { const [k, v] = t.split(":"); sc[k] = [parseInt(v, 16)]; }
  for (const t of ext.split(" ")) { const [k, v] = t.split(":"); sc[k] = [0xe0, parseInt(v, 16)]; }
  // bytes for a key press (down=true) or release
  function scancodes(code, down) {
    const m = sc[code]; if (!m) return null;
    const out = m.slice(); out[out.length - 1] |= down ? 0 : 0x80; return out;
  }
  // US layout characters
  const chars = {};
  const lower = "abcdefghijklmnopqrstuvwxyz";
  for (const c of lower) { chars[c] = ["Key" + c.toUpperCase(), false]; chars[c.toUpperCase()] = ["Key" + c.toUpperCase(), true]; }
  "1234567890".split("").forEach(c => { chars[c] = ["Digit" + c, false]; });
  "!@#$%^&*()".split("").forEach((c, i) => { chars[c] = ["Digit" + "1234567890"[i], true]; });
  const sym = [["-", "_", "Minus"], ["=", "+", "Equal"], ["[", "{", "BracketLeft"], ["]", "}", "BracketRight"], ["\\", "|", "Backslash"], [";", ":", "Semicolon"],
    ["'", "\"", "Quote"], ["`", "~", "Backquote"], [",", "<", "Comma"], [".", ">", "Period"], ["/", "?", "Slash"]];
  for (const [a, b, c] of sym) { chars[a] = [c, false]; chars[b] = [c, true]; }
  chars[" "] = ["Space", false]; chars["\n"] = ["Enter", false]; chars["\t"] = ["Tab", false];
  N.keys = { sc, scancodes, chars, isKnown: c => !!sc[c] };
})();
