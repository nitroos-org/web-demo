// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Visitor-facing texts of the page (errors, status line, progress), in one place. Plain sentences; the technical detail of an error goes to a "Details" toggle
// (Nitro.T.problem(code, vars) -> {title, text}; the raw message is passed separately and shown inside <details>).
// Durations are formatted by Nitro.fmtDur ("45 s", "3 min").
(function () {
  const N = (window.Nitro = window.Nitro || {});
  const fill = (s, v) => String(s).replace(/\{(\w+)\}/g, (m, k) => (v && v[k] !== undefined ? v[k] : m));
  N.T = {
    // error panel (#problem): title, text, plus the raw message in "Details"
    problem: {
      download: { title: "The download did not finish", text: "Your internet connection may have dropped. Nothing was started. Press Try again to continue." },
      checksum: { title: "A downloaded file is damaged", text: "A file arrived but did not match its checksum, so it was thrown away and nothing was started. Press Try again to download it once more." },
      length: { title: "A downloaded file is cut short", text: "A file arrived with the wrong size, so it was thrown away and nothing was started. Press Try again to download it once more." },
      decode: { title: "A downloaded file could not be unpacked", text: "It may have been damaged on the way, so nothing was started. Press Try again to download it once more." },
      unchecked: { title: "The downloaded files could not be checked", text: "This browser could not check the files, so the page did not start them. If the address begins with http:, open the https address of this page; otherwise try another browser (Chrome, Edge or Firefox on a desktop computer)." },
      server: { title: "The site did not hand over its files", text: "The server answered with an error (see Details). It may be updating: please try again in a few minutes." },
      oom: { title: "Your browser could not give the demo enough memory", text: "The demo needs about {gb} GB for this tab. Close other tabs and programs, then try again. On a phone or an older computer it may simply not run: please use a desktop computer." },
      emulator: { title: "The PC did not start", text: "Reloading the page usually helps. If it happens again, try another browser (Chrome, Edge or Firefox on a desktop computer)." },
      config: { title: "The page could not load its settings", text: "Reload the page. If it keeps happening, the site may be updating: try again in a few minutes." },
      adapter: { title: "The page could not load the emulator", text: "Reload the page. If it keeps happening, the site may be updating: try again in a few minutes." },
    },
    // "This browser cannot run the demo" box (#nosupport): [title, text]; the technical reason goes to Details
    nosupport: {
      wasm: ["This browser is too old to run the demo", "Please use a current desktop Chrome, Edge or Firefox."],
      features: ["This browser cannot run the demo", "The demo needs a current version of Chrome, Edge or Firefox on a desktop computer."],
      memory64: ["This browser is too old to run the demo", "The demo needs Chrome or Edge 133 or newer, or Firefox 134 or newer, on a desktop computer. Safari and the browsers on iPhone and iPad cannot run it yet."],
      isolated: {
        insecure: ["This page was opened the wrong way", "It was opened over plain http. Please open the https address of this page."],
        nosw: ["Your browser is blocking something the demo needs", "Private browsing, blocked site data or an old browser can cause this. Try a normal window of Chrome, Edge or Firefox."],
        still: ["The demo could not start in this browser", "Reload the page with Ctrl+Shift+R. If that does not help, the problem is on our side, not yours."],
        headers: ["The demo could not start here", "The web server is missing a setting the demo needs and the page could not work around it. The problem is on our side, not yours."],
      },
      memory: ["Your browser could not give the demo enough memory", "The demo needs about {gb} GB for this tab. Close other tabs and programs and reload the page. On a phone it will most likely not run: please use a desktop computer."],
    },
    status: {
      oldSession: "Your saved work came from an older version of NitroOS, so it was removed and the demo starts fresh.",
      kbdBack: "The keyboard is back with the page. Click the screen to type into the PC again.",
      noChar: "That character is not on the PC's US keyboard, so it cannot be typed here.",
      typing: "Typing {i} of {n} characters. Press Escape to stop.",
      linkCopied: "The link was copied. Paste it into a message or an email to yourself.",
      linkCopyFail: "The link could not be copied. Select the address in the address bar and copy it yourself.",
      typingStopped: "Typing stopped.",
      typed: "Typed {i} characters.",
      skipped: "{n} characters are not on the PC's keyboard and were skipped.",
      typingAll: "Typing {n} characters into the PC...",
      sent: "Sent {label}.",
      noLock: "Your browser did not let the screen lock the mouse. Click the screen and try again.",
      waking: "The PC is still starting. Try again in a moment.",
      textSent: "The text was typed into the PC.",
      copied: "Copied.",
      copyYourself: "Your browser would not copy it. Select the text and copy it yourself.",
      shot: "Screenshot saved.",
      shotFail: "The screenshot could not be taken. Try again.",
      ime: "Your device's keyboard is open. What you type goes to the PC.",
      saving: "Saving your work...",
      saveFail: "Your work could not be saved. The demo keeps running; try again later.",
      deleted: "Your saved work was deleted.",
      preparing: "Getting the page ready...",
      clip: "Text from the PC's clipboard arrived. Press Get clipboard to see it.",
      shutdown: "The PC was shut down. Press Clear state to start again.",
      ready: "The PC is ready.",
      slowWarm: "The PC is slow to respond. You can try anyway.",
    },
    // progress texts shown during the start
    progress: {
      slowLine: "Still starting. On a slower computer this can take a minute or more. The timer below shows that the page is alive.",
      downloadStopped: "The download stopped. Starting now with what is here; the rest loads when the PC needs it.",
      firstPicture: "Starting the PC: waiting for its first screen ({t})",
      booting: "Starting the PC ({t})",
      restoring: "Restoring the saved PC",
      starting: "Starting the emulator",
      diskLine: "Loading the rest of the system: {pct} % ({have} of {tot} MB)",
      diskLeft: ", about {t} left",
      diskPaused: ", paused",
      diskWait: "  -  waiting for the network...",
      lowmem: "This computer reports {gb} GB of memory. The demo needs about 2 to 2.5 GB for this tab: close other tabs and programs first, or the browser may stop the page.",
      warmup: "The desktop is already on the screen, but the PC is still waking up and ignores the keyboard and mouse for a moment.",
      warmSlow: "Still waking up: this device is slower than most.",
    },
    fill,
  };
})();
