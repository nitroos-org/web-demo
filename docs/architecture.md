<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> -->
# Architecture

## Pieces

* **Emulator** (`emulator/`): Bochs 3.1 compiled to WebAssembly with Emscripten, plus our patches. It runs in a dedicated Web Worker
  (`web/emu/bochs-worker.js`) whose WebAssembly memory is a `SharedArrayBuffer`, so the page and the worker can see the same memory. The
  machine is a PC with an i440FX chipset, one x86-64 CPU (a model with AVX), 512 MB of RAM, an IDE disk, a VGA card with VBE, a USB
  (UHCI) tablet, a PS/2 keyboard and mouse, and an e1000 network card. The display is Bochs' `nogui` display, patched so that it keeps
  a 32-bit frame buffer in shared memory.
* **Adapter** (`web/js/adapter-bochs.js`): the page-side object that starts the worker, shows the frame buffer on a canvas, turns input
  into ring entries, serves disk pieces to the worker, and checks that the saved state, emulator build and disk belong together.
* **Page** (`web/`): landing view, start/progress cards, toolbar (full screen, Ctrl+Alt+Del and other keys the browser would keep,
  on-screen keyboard, pause, restart), touch input, optional session storage, the network panel, error cards.
* **In-page network stack** (`net/nitronet64.js`) and **in-page TLS** (`net/nitrotls.js`).
* **Relay** (`relay/`): an optional server that carries the guest's TCP connections to the internet.
* **Saved state**: the demo does not boot the guest in the browser. A native build of the same emulator boots the disk once and saves
  the machine (RAM, devices, disk write log); the page restores it, so the desktop appears after a download and a restore instead of
  a boot of several minutes.
* **Disk**: the disk image is cut into 256 KiB pieces, each gzip-compressed (`emulator/tools/mkpieces.py`). The worker reads the disk
  synchronously (a disk read in Bochs is synchronous), so on a miss it blocks while the page fetches the piece; zero pieces are never
  downloaded. The page also prefetches the pieces in the background.

## How a packet gets from the guest to the internet

1. The guest's network driver sends an Ethernet frame to the emulated **e1000**.
2. Bochs' `nitro` network back end (`emulator/patches/0010`) appends the frame to a **transmit ring** in the WebAssembly memory
   (length-prefixed frames, free-running head and tail counters) and wakes the page with a message from the worker. Frames for the
   guest travel the other way through a **receive ring**, polled by the emulator every millisecond of guest time.
3. The page (`attachQemu` in `net/nitronet64.js`; the name is historical, the ring layout is the same for the Bochs build) drains the ring and hands each frame to
   **`NitroNet.Stack`**. The stack is the guest's whole network, in JavaScript: it answers ARP, gives out a DHCP lease (the guest is
   `192.168.86.100`, the gateway `192.168.86.1`), answers DNS, answers ping to the gateway, and implements TCP as an endpoint
   (sequence numbers, retransmission, congestion window, selective acknowledgements). Other UDP is dropped.
4. What happens to a guest TCP connection depends on the **route**:

   **Relay route** (used whenever the relay answers). The stack opens one WebSocket to the relay and speaks the
   [Wisp](https://github.com/MercuryWorkshop/wisp-protocol) protocol over it: every guest TCP connection becomes a Wisp stream and the
   guest's DNS questions become UDP streams to a resolver (configured in `emulator.network.relay.dns`). The bytes go through as they
   are, so the guest's own TLS runs end to end with the real server; the relay sees host, port and byte counts, never the content of
   https. Before opening the WebSocket the page fetches a short-lived token from the relay (`GET /wisp/token`) and solves a small
   proof of work. The relay (`relay/nitro-relay.mjs`) checks the origin, the token, the destination (public addresses only, checked
   after name resolution), the port (80, 443, 8080, 8443), and the speed and volume limits, then opens the real connection.
   See `relay/README.md` for the full list.

   The page opens no connection until the guest sends something the relay would carry, and it does not reconnect by itself when the
   relay closes an idle connection (the relay does so after 5 minutes without traffic): the next DNS question or SYN of the guest
   wakes it (the first packet is dropped and the guest repeats it within seconds). After a failure the page waits 30 s, doubling up to
   10 min, and dials again only if the guest asked for the network meanwhile. When the relay refuses the tab (too many connections
   from one address, daily amount used up) or is switched off, the network line of the page says so in a sentence and the page route
   keeps web pages working; a refusal also counts the other tabs of the same browser (through a BroadcastChannel) to name the likely cause.

   **Page route** (used without a relay, or while the relay is down or switched off). Only what a web page can do:
   * guest TCP to port 80 or 8080: the stack ends the connection, parses the guest's HTTP request and performs it with `fetch()` in
     the browser (upgraded to https when `emulator.network.upgrade` is set), then streams the answer back to the guest as an HTTP
     response; the browser's own cross-origin rules apply, so many sites cannot be reached this way;
   * guest TCP to port 443: the guest's TLS is **answered inside the page** by `net/nitrotls.js` (TLS 1.2, ECDHE-RSA, AES-128-GCM,
     SHA-256, P-256), the HTTP request inside is read and performed with `fetch()` as above;
   * every other TCP port is refused with a reset; private, loopback and link-local destinations are never fetched.
   DNS on this route goes to a DNS-over-HTTPS service (`emulator.network.doh_url`) or is answered locally with an address from
   `198.18.0.0/15`.
5. The relay opens the real TCP connection from its own address and copies bytes in both directions.

## Keys and certificates used by the page

The page needs **one** certificate authority key, and it is public on purpose.

* To answer the guest's https on the page route, `net/nitrotls.js` must present a certificate for the host name the guest asked for,
  signed by an authority the guest trusts. So the page signs those certificates itself (WebCrypto, RSA-2048 with SHA-256) with the
  private key of a **demo-only certificate authority**, which is given to the page in the site configuration
  (`emulator.network.tls.cert` and `.key`, base64 DER and PKCS#8). Anybody who can load the page can read that key; this is not a
  secret and cannot be one.
* Its only protection is that nobody trusts it: the certificate is imported only into the demo guest's own disk (see
  `emulator/tools/netov.py`); no system image, installer or trust store contains it. Never add it anywhere else.
* The hop this protects never leaves the visitor's browser tab. The hop that crosses the internet is the browser's own verified https.
* **This repository contains no such key or certificate.** `tools/make-demo-ca.sh` makes a fresh authority (valid for a year); its
  output goes into the site configuration through `tools/assemble.py --ca`. Make a new one per deployment.
* Besides this, the page holds a per-page-view leaf RSA key and an ECDH key (generated in the browser, non-extractable, discarded with
  the tab). The relay needs no key in the repository; the TLS front of the relay (Caddy) gets its own certificate by ACME.
* No other key, token or password is used by the page. The relay token is a short-lived random value issued by the relay.

## Why the pieces look the way they do

* A web page cannot open TCP or UDP sockets, hence the stack in JavaScript and the Wisp relay.
* Bochs is an interpreter, small and with a clean device model, which made a WebAssembly build with a saved-state start practical.
  The patches add what a browser needs (shared-memory frame buffer and input ring, a sliced main loop so that the worker's event loop gets turns,
  tail calls between chained instruction handlers, a real-time guest clock, the `nitro` network back end, restore without touching zero RAM) and
  fix small things found on the way (USB toggles in the saved state, serial FIFO, keyboard flow control). Each patch has its reason in its commit message.
