<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> -->
# emulator

Our changes to [Bochs](https://bochs.sourceforge.io) 3.1 for running a 64-bit PC in WebAssembly in a browser worker, as a patch series
against the upstream release (tag `REL_3_1_FINAL`, commit `30cfd566ecc8deb33e56e801e32b444a7041b6d2`,
<https://github.com/bochs-emu/Bochs>). This directory does not contain Bochs itself.

**Licence of the patches: LGPL-2.1-or-later**, the licence of Bochs (text in `../LICENSES/LGPL-2.1-or-later.txt`). The scripts and helper tools
in this directory are ours (see `../LICENSE`). Apply the series with `git am` (the scripts do this).

| patch | what |
|---|---|
| 0001 | `nogui` display keeps a 32-bit frame buffer readable outside the emulator (shared memory in wasm, a mapped file natively) and queues input events |
| 0002 | real tail calls between chained instruction handlers on wasm (`musttail`); bounded trace linking without them |
| 0003 | on wasm, leave `cpu_loop` every 4096 traces so the JavaScript engine can optimise it |
| 0004 | optional 4x trace cache and per-trace counters (measurement only) |
| 0005 | native command to save the machine state (used to make the saved state) |
| 0006 | save and restore the USB endpoint data toggles |
| 0007 | skip the read-only disk mtime check of a restored redolog in the wasm build |
| 0008 | sliced wasm main loop (about 8 ms slices) and a first trace-JIT slice (not built in: `NITRO_JIT` is not defined by the build script) |
| 0009 | real-time guest clock on hosts of any speed (`NITRO_CLOCK`) |
| 0010 | the `nitro` network back end: frames through two rings in the wasm memory |
| 0011 | page integration: pause/resume, wheel events, `nitro_gunzip()` for gzip disk pieces |
| 0012 | restore large blobs (guest RAM) without backing zero blocks |
| 0013 | serial: a cleared transmit FIFO empties the holding register |
| 0014 | keyboard flow control and guest-paced keys for queued page input |
| 0015 | write a whole linear frame buffer access at once |
| 0016 | apply the configured screen refresh rate again after a restore |
| 0017 | refresh the screen soon after a pointer event from the page |
| 0018 | direct CPU access to the linear frame buffer (VBE); the changed tiles come from comparing the screen with a shadow copy |
| 0019 | compare the frame buffer with its shadow copy 8 bytes at a time and copy only the parts that changed |
| 0020 | 32-bit VBE screen update: write only the pixels that changed, and post no new frame when no pixel changed |
| 0021 | the screen update and the page take turns on the shared frame (two header words), so the page never copies a half-written update |
| 0022 | nogui reports its frame buffer size (1280x1024, 32 bpp) as the display limit, so the guest offers the larger modes (a new saved state is needed) |

Files:

* `patches/` the series.
* `build-wasm.sh`, `build-native.sh` build it ([../docs/build.md](../docs/build.md)).
* `tools/`: `bochsrc.tmpl` (the machine), `drv.py` (drives the native build and saves the state), `prep-state.sh` and `bxpack.py` (page-ready
  state and its container), `mkpieces.py` (disk pieces and their index), `mkredolog.py` and `netov.py` (disk edits as a redolog), `netsock.mjs`
  (answers the guest's network while the state is made). See [../docs/run-locally.md](../docs/run-locally.md).
