<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> -->
# Third-party software

Everything in this repository is either ours (see `LICENSE`, the SPDX line of each file and `REUSE.toml`) or listed here.
Licence texts are in `LICENSES/third-party/` (and `LICENSES/LGPL-2.1-or-later.txt` for Bochs).

## In this repository

| component | version | licence | origin | where it is |
|---|---|---|---|---|
| fzstd (zstd decoder in JavaScript) | 0.1.1 | MIT, Copyright (c) 2020 Arjun Barrett | <https://github.com/101arrowz/fzstd> (npm package `fzstd`, file `umd/index.js`) | `web/js/adapter-bochs.js`, the block between the `FZSTD-BEGIN` and `FZSTD-END` markers, byte for byte unchanged (compared with the npm package) |
| wisp-js | 0.5.4 | LGPL-3.0-or-later | <https://github.com/MercuryWorkshop/wisp-js>, tag `v0.5.4`, commit `7986bf037584675a5f0151aa627b4d2d5390c8f7` | `relay/vendor/wisp-js/` (`src/`, `LICENSE`, `README.md`, `package.json`, `package-lock.json`, `CHANGELOG.md`), unmodified, used as a library by `relay/nitro-relay.mjs` |
| ws (WebSocket library) | 8.23.1 | MIT | npm, integrity `sha512-1rzWDSN0NOi3tpwgHsQExjWRoKUGtjCkJ2gZRaaRtzhYLboMytOI9pj9PU7yCgY37auqdd4OyLofZDbkeuZmPA==` (as pinned by wisp-js's `package-lock.json`) | `relay/vendor/node_modules/ws/`, unmodified (without the optional native add-on `bufferutil`) |
| ipaddr.js | 2.5.0 | MIT | npm, integrity `sha512-aq+t5NAc+cS6rZQQVWC2x98CPqGtKKTMDd4Gaodv0wShnItdKg/51djkGJ1hqH+Oy0ivDftCbSLCQob8zso01w==` (as pinned by wisp-js's `package-lock.json`) | `relay/vendor/node_modules/ipaddr.js/`, unmodified |
| Inter Display SemiBold (glyph outlines only, no font file) | not recorded | SIL OFL 1.1 | <https://github.com/rsms/inter> | `web/img/nitroos-wordmark.svg`: the letters of the wordmark are outlines of this face. The art is ours (`REUSE.toml`) |

Details of the vendored relay libraries: `relay/vendor/SOURCES.txt`. wisp-js is LGPL: whoever runs the relay may replace `relay/vendor/wisp-js`
with another version. The relay's own code does not change it.

## Not in this repository but needed or produced by the build

| component | version | licence | origin |
|---|---|---|---|
| Bochs (the emulator that the patches apply to) | 3.1, tag `REL_3_1_FINAL`, commit `30cfd566ecc8deb33e56e801e32b444a7041b6d2` | LGPL-2.1-or-later | <https://github.com/bochs-emu/Bochs> (cloned by the build scripts) |
| Bochs BIOS and LGPL VGA BIOS (`BIOS-bochs-latest`, `VGABIOS-lgpl-latest.bin`) | as in the Bochs 3.1 release | LGPL-2.1-or-later | the Bochs release source (`bochs/bios/`); copied unchanged by the build script |
| Emscripten runtime (inside the built `bochs.js` and `.wasm`) | 4.0.23 | MIT or University of Illinois/NCSA | <https://github.com/emscripten-core/emscripten> via emsdk <https://github.com/emscripten-core/emsdk> (commit `6f5f24bb9f054458008a460357f4c012f5808513`) |
| musl libc (inside the built wasm) | as in emsdk 4.0.23 | MIT | <https://musl.libc.org> |
| zlib (linked into the built wasm; inflates the disk pieces) | 1.3.1 (Emscripten port) | Zlib | <https://github.com/madler/zlib>, tag `v1.3.1` |
| Node.js, Caddy, nftables, iputils-ping | distribution packages | their own | needed to run the relay as described in `relay/README.md` |

## Ideas and protocols

* The Wisp protocol (<https://github.com/MercuryWorkshop/wisp-protocol>) is spoken by `net/nitronet64.js` (a client written for this page
  from the protocol, according to its own header) and by wisp-js on the relay. No code from the Wisp client libraries is part of the page.
