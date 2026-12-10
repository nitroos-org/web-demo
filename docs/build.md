<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> -->
# How to build

Nothing here needs more than a Linux machine, git, Python 3, Node.js 20 or newer, and (for the emulator) Emscripten.

## The emulator for WebAssembly

Toolchain: Emscripten **4.0.23**, installed with emsdk (the emsdk commit the patches were built and tested with is
`6f5f24bb9f054458008a460357f4c012f5808513`):

```
git clone https://github.com/emscripten-core/emsdk.git emsdk
git -C emsdk checkout 6f5f24bb9f054458008a460357f4c012f5808513
(cd emsdk && ./emsdk install 4.0.23 && ./emsdk activate 4.0.23)
```

Build both variants (this clones Bochs from GitHub into `OUT/bochs-src`, checks that the tag `REL_3_1_FINAL` is commit
`30cfd566ecc8deb33e56e801e32b444a7041b6d2`, applies `emulator/patches/*.patch` with `git am` into a work tree, configures and builds):

```
export EMSDK_ENV=$PWD/emsdk/emsdk_env.sh
emulator/build-wasm.sh OUT tail      # with WebAssembly tail calls
emulator/build-wasm.sh OUT notail    # without, for browsers that lack them
```

Result: `OUT/tail/{bochs.js,bochs.wasm}`, `OUT/notail/{bochs.js,bochs.wasm}`, and the firmware (`OUT/firmware/`, taken unchanged from the Bochs
release source). `bochs.js` (the Emscripten loader) is the same file for both variants; the page loads one loader and picks the
`.wasm` by feature detection. Environment: `JOBS` (default 8), `HEAPMB` (initial heap, default 640), `BOCHS_GIT` (an existing
clone with the tag, to avoid a download).

Not reproducible byte for byte: the optimiser output differs in a few hundred bytes from run to run, so a rebuild gives the same
program but a different `bochs.wasm` hash. `bochs.js` was identical in every build we compared. The saved-state manifest
(`tools/assemble.py` writes it) records the hashes of the builds it was assembled with.

### What was checked when this repository was prepared

On Debian/Ubuntu with emsdk as above, the 21 patches apply cleanly to a fresh checkout of `REL_3_1_FINAL`, both variants build without
errors (about a minute each with 8 jobs), `bochs.js` has sha256 `78e976178b1942e4325d3f4a9581694edc8f558f93c86784f2184387d30ac69e`, and
`bochs.wasm` is about 2.0 MB (about 0.6 MB gzipped).

## The native twin (to save a machine state)

```
emulator/build-native.sh OUT-NATIVE
```

builds the same source as a Linux program (`OUT-NATIVE/bochs`). Needs a C++ toolchain and make; no X11 libraries are used. It is used
by [run-locally.md](run-locally.md) to boot a disk and save its state, which the WebAssembly build then restores.

## The relay

No build step. `relay/nitro-relay.mjs` runs on Node.js 20 or newer with the vendored libraries in `relay/vendor/`
(see `relay/README.md` for deployment).

## The guest clock helper

```
x86_64-w64-mingw32-gcc -O2 -mwindows -s -Wl,--no-insert-timestamp -o clockhelper.exe guest/clockhelper.c -ladvapi32
```

## Tests that need no emulator

```
tools/make-demo-ca.sh /tmp/ca.json
node net/test-tls.mjs /tmp/ca.json                  # the in-page TLS server against Node's TLS client
node --check <each .js and .mjs file>               # syntax
node relay/nitro-relay.mjs your-config.json &       # a relay on 127.0.0.1
node relay/test-relay.mjs http://127.0.0.1:6001/wisp/ https://demo.nitroos.org   # needs public internet for its last two checks
```
