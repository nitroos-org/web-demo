<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> -->
# NitroOS browser demo: engine

This is the engine behind the NitroOS browser demo (for example at `demo.nitroos.org`): an x86-64 PC emulated in WebAssembly, so that an
operating system image can run inside a browser tab, with a TCP/IP and TLS path from the guest to the internet through a small relay,
and the web page around it.

NitroOS is an open-source, Windows-compatible operating system built on [ReactOS](https://reactos.org). The demo exists to let people try
it without installing anything. The system image itself is not part of this repository (see [docs/not-included.md](docs/not-included.md)).

## What is in here

| directory | what | licence |
|---|---|---|
| `emulator/` | our changes to [Bochs](https://bochs.sourceforge.io) 3.1 as a series of 17 patches against the upstream release `REL_3_1_FINAL`, scripts that build it for WebAssembly (and natively, to save a machine state), and helpers for the saved state and the disk | patches: LGPL-2.1-or-later (the licence of Bochs); scripts: see below |
| `web/` | the page: HTML, CSS, JavaScript (page controller, adapter around the emulator worker, keyboard, touch, on-screen keyboard, clock, session storage) | see below |
| `net/` | the in-page network stack (`nitronet64.js`: Ethernet, ARP, DHCP, DNS, TCP, a Wisp client) and the in-page TLS 1.2 server (`nitrotls.js`) | see below |
| `relay/` | the relay server (`nitro-relay.mjs`, Node.js), with deployment examples (systemd unit, Caddy, nftables) and a self-test | see below |
| `guest/` | a tiny helper program for inside the guest that sets its clock from the page | see below |
| `tools/` | assembles a site directory; makes a demo-only certificate authority; switches the licence of our own files | see below |
| `docs/` | architecture (how a packet gets from the guest to the internet, display and input paths), how to build, how to run it locally, what is not included | |

Licences: the patches to Bochs are LGPL-2.1-or-later, as Bochs is. Everything else that is ours (page, network stack, relay, scripts,
documentation) is under the MIT licence: every file carries an `SPDX-License-Identifier` line and the text is in `LICENSE`.
Third-party code that is included or that ends up in the built files, with its origin, version and licence, is listed in
[NOTICE](NOTICE) and [THIRD-PARTY.md](THIRD-PARTY.md); the licence texts are in `LICENSES/`.

## How it fits together

```
 browser tab
 +-------------------------------------------------------------------------------------------+
 | page (web/)  <--- frames (shared memory) ---  worker: Bochs as WebAssembly (emulator/)     |
 |   canvas, keyboard, pointer  --- input ring --->                                          |
 |                                                                                           |
 | net/nitronet64.js  <--- Ethernet frames (two rings) ---> emulated e1000 network card      |
 |   ARP, DHCP, DNS, TCP                                                                     |
 +---------|-------------------------------------------------------------|-------------------+
           | "relay" route: guest TCP carried over one WebSocket (Wisp)  | "page" route: the browser's own fetch()
           v                                                             v
     relay/ (Node.js, public addresses and web ports only)         http(s) sites the browser can reach
           |
           v
        internet
```

The details are in [docs/architecture.md](docs/architecture.md).

## Known limits

* **Speed.** The guest is emulated instruction by instruction in a browser tab. Expect roughly the speed of a PC from the late 1990s;
  starting a program takes seconds, some take a minute or more. A real installation of the system is many times faster.
* **Browsers.** A desktop Chrome, Edge (133 or newer) or Firefox (134 or newer) and about 2 GB of free memory for the tab. Safari and the
  browsers on iPhone and iPad cannot run it. Phones and tablets usually do not have enough memory.
* **Download.** The saved machine state, the emulator and the part of the disk needed to start are a few tens of megabytes; the rest of
  the disk is fetched while it is used.
* **Relay.** The relay is an open proxy for one web page and is deliberately narrow: it allows only TCP to ports 80, 443, 8080 and
  8443 on public addresses, UDP only for DNS to listed resolvers, and has per-address and global speed and volume limits. It cannot
  authenticate anybody (anyone who can read the page's JavaScript can behave like the page): what bounds abuse is the limits. It
  keeps short log lines (time, shortened source address, destination and byte counts). Read [relay/README.md](relay/README.md) before running one.
* **The "page" route** (no relay) can only do what a web page may do: HTTP and HTTPS requests that the browser's cross-origin rules
  allow. The guest's HTTPS is answered inside the page with a certificate from a demo-only authority (see [docs/architecture.md](docs/architecture.md)).
* **IPv4 only**, one emulated CPU, 512 MB of guest memory in the demo configuration.
* The in-page TLS server is for this one purpose (TLS 1.2, one cipher suite, no client certificates). It is not a general TLS library.

## Quick start

See [docs/run-locally.md](docs/run-locally.md). In short: build the emulator ([docs/build.md](docs/build.md)), boot your own disk image once in
the native build to save a machine state, cut the disk into pieces, run `tools/assemble.py`, and serve the resulting directory with any
static web server that sends the cross-origin-isolation headers (`tools/serve.mjs` does). Parts of this chain are only tested in
pieces; [docs/run-locally.md](docs/run-locally.md) says which.

## Credits

* [Bochs](https://bochs.sourceforge.io) (the Bochs project and its contributors) is the emulator; this repository contains only our
  patches to it. The Bochs BIOS and VGA BIOS are used unchanged.
* [ReactOS](https://reactos.org) is the foundation of NitroOS. Thank you to the ReactOS developers.
* [Emscripten](https://emscripten.org), [zlib](https://zlib.net), [fzstd](https://github.com/101arrowz/fzstd),
  [wisp-js](https://github.com/MercuryWorkshop/wisp-js) and the Wisp protocol by MercuryWorkshop, [ws](https://github.com/websockets/ws) and
  [ipaddr.js](https://github.com/whitequark/ipaddr.js): see [THIRD-PARTY.md](THIRD-PARTY.md).
