<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> -->
# Run everything locally with your own disk image

You need a disk image of an operating system that boots on an i440FX PC with an IDE disk, a VGA card (VBE), an e1000 network card and a USB
tablet (the demo uses NitroOS, 64-bit, 1024x768, NT-style kernel; the image is not part of this repository). The chain below was used to
make the live demo; **what was and was not exercised from a clean checkout of this repository is stated in each step.**

Overview: build the emulator -> boot the disk once in the native build and save the machine state -> make the state page-ready and pack
it -> cut the disk into pieces -> assemble a site directory -> serve it.

## 1. Build the emulator

See [build.md](build.md): `emulator/build-wasm.sh` (both variants) and `emulator/build-native.sh`.
*Checked: both wasm variants and the native build were built from this repository's patches and scripts. The native build was started
with a minimal configuration and runs the BIOS and the patched `nogui` display.*

## 2. Prepare the disk image and boot it once natively to save the state

The disk must be a **raw** image (convert with `qemu-img convert -O raw` if needed). Network: the demo guest uses DHCP and a DNS client
and trusts the demo certificate authority. For an NT-style guest, `emulator/tools/netov.py` does this on a mounted COPY of the disk
(DHCP and DNS client services set to automatic, and the authority's certificate imported at the next logon through a `RunOnce` entry; needs the Python module
`hivex` and the disk mounted, for example with `ntfs-3g` and a loop device). `emulator/tools/mkredolog.py` then writes the differences
between the edited copy and the original as a Bochs redolog, so that the unmodified disk image is what gets served and the edits ride in
the saved state:

```
tools/make-demo-ca.sh ca.json                              # a fresh demo-only authority; read the comments in the script
python3 -I emulator/tools/netov.py MOUNTED_COPY_ROOT "$(python3 -c 'import json;print(json.load(open("ca.json"))["cert"])')"
python3 -I emulator/tools/mkredolog.py disk.raw EDITED_COPY.raw edits.redolog Undoable
```

Then boot natively. `emulator/tools/bochsrc.tmpl` is the machine's configuration (placeholders `@MEGS@`, `@CPUS@`, `@IPS@`, `@MODEL@`,
`@DISK@`, `@DISKMODE@`, `@SYNC@`, `@VGAHZ@`, `@LOG@`, `@COM1@`, `@BXSHARE@`, `@PCIEXTRA@`, `@NETLINE@`; use `megs: 512`, one CPU, a CPU model with
AVX such as `ryzen`, `ips` 200000000, `sync=slowdown`, `VGAHZ` 60, the redolog as `journal` of an `undoable` disk, and the e1000 on Bochs' `socket` network
module). The guest needs a DHCP lease from the page's own network stack, which `emulator/tools/netsock.mjs` provides on a UDP socket
while the guest boots:

```
node emulator/tools/netsock.mjs 40021 net/nitronet64.js 900 &      # Bochs: ethmod=socket, ethdev=40021
python3 -I emulator/tools/drv.py bochs:./bochsrc OUT --bochs OUT-NATIVE/bochs --boot-limit 600 --save-state STATE_DIR
```

`drv.py` starts the native build, samples its screen, waits (here: until the boot limit), and then writes the state with the
emulator's command channel (`s <dir>`, patch `0005`). It needs Python 3 and numpy. Scripted desktop steps (clicks, drags) before the save are possible with `--steps`.
*Not exercised from this repository: booting a real disk image (no image is included). The tools are the ones the live demo's state was made with;
paths in them are parameters. `netov.py`, `mkredolog.py` and `netsock.mjs` are unchanged apart from comments; expect to adapt
`bochsrc.tmpl` to your image.*

## 3. Make the state page-ready and pack it

```
emulator/tools/prep-state.sh STATE_DIR STATE_PAGE            # paths -> /bx/..., nitro network module, volatile redolog
python3 -I emulator/tools/bxpack.py STATE_PAGE state.pack --com1 null > pack.json
```

`bxpack.py` writes the container that `web/emu/bochs-worker.js` unpacks (a JSON index plus the non-zero 4 KiB runs of the big files;
guest RAM is mostly zero). `pack.json` carries its length and sha256, which the page checks.
*Checked: `bxpack.py` on a synthetic state directory (container read back and compared with the originals).*

The saved state belongs to **one emulator build family, one command line and one disk**: the page refuses to start when the manifest
that `assemble.py` writes does not match (it compares the `.wasm` hash, the argument list and the disk hash). The WebAssembly build must be built from
the same patches and options as the native twin (both scripts are written for that); rebuilding the wasm gives a new hash, and `assemble.py` records the one you built.

## 4. Cut the disk into pieces

```
python3 -I emulator/tools/mkpieces.py disk.raw PIECES        # PIECES/N.bin.gz, pieces-v3.json, hot.json (empty)
```

*Checked: output format compared with the pieces index of the live demo (key order, `piece_sha256` rule) and run on a synthetic image.*
`hot.json` (piece numbers to fetch first) is optional; record one from a traced start if you want the page's "start after the hot set" mode
(`emulator.start_after_hot`). With `emulator.start_after_hot_count` set to N (0 or absent = the whole list), the start waits only for
the first N pieces of the hot list, for example up to the point where the traced start has opened the Start menu; the rest of the hot
list still loads first, in the background. For the demo image this cut the download before the start from 32 MB to 22 MB.

## 5. Assemble

```
python3 -I tools/assemble.py --engine OUT --state state.pack --pack-json pack.json --pieces PIECES --ca ca.json \
        [--relay wss://relay.example.org/wisp/] --out SITE
```

This copies the page and the network stack, gzips the two `.wasm` files, compresses the state with zstd (needs the `zstd` program), copies the
firmware, writes `config/site.json` (from `web/config/site.example.json`, with sizes and checksums filled in and your authority inserted) and `state/manifest.json`.
Edit `web/config/site.example.json` first if your guest has another screen size or another desktop (see below), and `web/data/licences.example.json`
to describe what you really serve. The page shows `img/poster.jpg` (a picture of the NitroOS desktop, from `web/img/`); replace it with a picture of your own guest's desktop.
*Checked: with real wasm builds, a synthetic state and a synthetic disk; the state's zstd file decodes with the page's decoder (fzstd) to the original bytes.*

Settings in the config you may need to change: `emulator.screen` (guest resolution), `emulator.page_warmup.probe` (where the page clicks the Start
button to wake the guest; coordinates for a 1024x768 NT desktop with the Start button at the bottom left; remove the key to skip the warm-up),
`emulator.guest_mb`/`memory_mb`/`needs.memoryMB`, `emulator.network.*`, `landing.try` (the "what you can try" list).

## 6. Serve and open

```
node tools/serve.mjs SITE 8080            # http://127.0.0.1:8080/ (localhost counts as a secure context)
```

Use a desktop Chrome, Edge or Firefox. For anything but local tests, serve over https with a real web server that sends
`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (or rely on the service worker `coi-sw.js`, which adds them after one reload).
*Not exercised from this repository: opening the page in a browser with a real image (no image, no browser on the build machine). The pieces of
the chain that do not need an image were run as described above.*

## 7. The relay (optional)

Without a relay the page uses its "page" route only (see [architecture.md](architecture.md)). To run one locally:

```
cp relay/config.example.json my-relay.json     # change kill_switch_file to a path you can write; allowed_origins to your page's origin
node relay/nitro-relay.mjs my-relay.json &
node relay/test-relay.mjs http://127.0.0.1:6001/wisp/ http://127.0.0.1:8080
```

and put `--relay ws://127.0.0.1:6001/wisp/` into `assemble.py`. A relay on a public host needs a TLS front, a firewall and abuse handling:
read `relay/README.md`.
