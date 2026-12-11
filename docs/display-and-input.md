<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> -->
# Display and input paths

Both paths go through memory that the page and the emulator's worker share (the worker's WebAssembly memory is a
`SharedArrayBuffer`, which is why the page must be cross-origin isolated: `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp`; `web/coi.js` and `web/coi-sw.js` add them with a service worker on hosts that cannot send headers).

## Display

1. Bochs runs with `display_library: nogui`. Patch `0001` makes that display keep a **32-bit frame buffer** in the emulator's own
   memory, with a small header in front of it. The header (eight little-endian 32-bit words) is: magic, width, height, pitch, a
   **frame counter**, text-mode flag, bits per pixel, offset of the pixels; then two 64-bit values (instructions executed, emulated
   ticks) that the page uses as a liveness signal.
2. Whenever the emulated VGA changes the picture, the display code copies the changed tiles into the buffer and increments the
   counter. The VGA card runs at a configured refresh rate (`vga: update_freq`, 60 Hz in the demo; patch `0016` applies it again after
   a state restore, because the saved state otherwise pinned the old rate).
3. The adapter's `frame()` runs on every `requestAnimationFrame`. If the counter changed it converts the pixels (BGRX to RGBA) and
   draws them on a `<canvas>` with `putImageData`. If the width or height changed it resizes the canvas and tells the page
   (`screen-size`).
4. Five patches reduce the work and the delay: `0015` makes a whole linear-frame-buffer access (VBE) one write instead of one write per
   byte, `0017` asks for one extra screen refresh 4 ms of emulated time after a pointer event from the page (at most every 8 ms),
   so that the pointer does not wait for the refresh timer, `0018` lets the emulated CPU read and write the linear frame buffer
   of a VBE mode directly (no VGA memory handler per access). At each screen refresh the VGA card finds the changed tiles by comparing
   the visible screen with a shadow copy, and the TLB is flushed when the frame buffer moves or the direct access is switched on or off.
   `0019` makes that compare 8 bytes at a time (the C library's `memcmp` compares byte by byte in WebAssembly) and copies only the
   parts that changed. `0020` handles the common 32-bit case: it copies whole pixels into the shared buffer, writes only those that
   differ, and raises the counter only if a pixel changed. So a refresh that redraws a tile with the same pixels posts no new frame.
   `0021` stops the page from copying a frame while an update is being written into it (such a copy held part of the update: a
   torn picture, followed by a frame with no change). Header words 12 and 13 (the pixels now start at offset 56) are a turn flag
   for each side: the adapter sets word 12 while it copies the frame, the screen update sets word 13 while it writes. Each side sets
   its own word and then reads the other's, with sequentially consistent atomics. The page waits at most 2 ms for an update to
   finish, else it tries again at the next animation frame; an update that gives way is retried 1 emulated ms later. The adapter
   uses the words only if the pixel offset says the engine has them, so an older engine works as before.
5. Pause stops the animation loop and the emulator's slice loop (patch `0011`: `Module.nitroPaused`; the paused time is not guest time).
6. Screen size. The frame buffer of patch `0001` takes up to 1280x1024. Patch `0022` reports that size (32 bits per pixel) as the
   display limit, so the guest's Bochs display driver lists 640x480 up to 1280x1024 (the base class reported 1024x768). The
   guest reads the limit when its driver starts, so the saved state must be made by a native build with this patch. The page
   still restores the 1024x768 state; a visitor who picks another size on the first screen (Options, `web/js/res.js`, from the
   config's `resolutions` list) gets it after the desktop shows: the page drives the guest's own Display Properties with keys and
   one click while an overlay holds the visitor's input, and checks the new size on the canvas.

## Input

1. The page turns DOM events into **ring entries**: four 32-bit integers `[type, a, b, c]` in a 256-entry ring in the emulator's memory
   (head and tail counters in the first two words). Type 1 = key (`a` = Bochs key code, `b` = 1 down / 0 up), type 2 = absolute pointer
   (`a`, `b` = x, y in guest pixels; `c` = button bits), type 4 = wheel (`a` = +1 or -1 per notch).
2. Keys: the adapter's `KEY` table maps `KeyboardEvent.code` to Bochs key names; the worker looks the numeric codes up through the
   emulator export `nitro_bxkey`. (`web/js/keys.js` holds the character table for "Send text".) The keys the browser would keep for itself (Ctrl+Alt+Del, Windows key, Esc, Alt+Tab, Alt+F4) are sent
   from the toolbar's Keys menu. `Ctrl+Alt+Shift+Q` gives the keyboard back to the page. "Send text" types ASCII into the guest.
3. The pointer is an **absolute** pointing device (a USB tablet, `usb_uhci: port1=tablet`), so the page does not need pointer lock:
   it sends guest-pixel positions. Pointer moves that wait in the page's queue and have the same buttons are merged; nothing is dropped
   (a lost make or break code would be a stuck or missing key).
4. The emulator empties the ring only as fast as the guest reads its keyboard. Patch `0014` adds the flow control: a key event waits until the
   guest has read every scan code of the previous one and has been idle since, or runs at IRQL 0 (at most 30 ms of emulated time),
   so the emulated keyboard controller's one-byte buffer does not overflow. The page queues events that do not fit and drains them
   in order.
5. Touch (`web/js/touch.js`): tap = click, press and hold = right click, two fingers = scroll. `web/js/osk.js` is an on-screen keyboard.

## Clock

A restored machine shows the time its state was saved. The page cannot reach the guest through a network or serial line at that
moment, so `web/js/clock.js` passes the time through the one channel every NT-like guest has: the **position of the mouse pointer**.
A small program inside the guest (`guest/clockhelper.c`) reads the pointer position, decodes a frame of cells and sets the system
clock (the protocol is described in both files). Patch `0009` gives the emulator a real-time guest clock, so guest timers follow the host clock whatever the host speed.
