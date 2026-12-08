#!/bin/bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# build-wasm.sh OUTDIR [tail|notail]
#
# Builds Bochs 3.1 (tag REL_3_1_FINAL) plus the patch series in emulator/patches for WebAssembly with Emscripten.
#   tail    uses wasm tail calls (what current Chrome, Edge and Firefox run best)
#   notail  the same source and options without tail calls (for browsers that lack them; patch 0002 then bounds the trace-link depth)
# Result: OUTDIR/<variant>/{bochs.js,bochs.wasm} and, once, OUTDIR/firmware/{BIOS-bochs-latest,VGABIOS-lgpl-latest.bin}
# (the firmware is taken unchanged from the Bochs release source; it is not part of this repository).
#
# Environment:
#   EMSDK_ENV   path of emsdk_env.sh of an activated emsdk 4.0.23 (the version these patches were built and tested with)
#   BOCHS_GIT   a git checkout of https://github.com/bochs-emu/Bochs.git that has the tag REL_3_1_FINAL
#               (default: OUTDIR/bochs-src is cloned from GitHub; the checkout is never modified, a work tree is used)
#   JOBS        parallel make jobs (default 8)
#   HEAPMB      initial wasm heap in MB (default 640: a 512 MB guest plus 128 MB; it grows if needed)
# The build is not byte-for-byte reproducible: the optimiser output differs in a few hundred bytes between runs.
set -euo pipefail
OUT=$(realpath -m "${1:?usage: build-wasm.sh OUTDIR [tail|notail]}"); V=${2:-tail}
HERE=$(cd "$(dirname "$0")" && pwd)
: "${EMSDK_ENV:?set EMSDK_ENV to the emsdk_env.sh of an activated emsdk 4.0.23}"
TAG=REL_3_1_FINAL; TAGCOMMIT=30cfd566ecc8deb33e56e801e32b444a7041b6d2

mkdir -p "$OUT"
BOCHS_GIT=${BOCHS_GIT:-$OUT/bochs-src}
if [ ! -d "$BOCHS_GIT/.git" ]; then git clone -q --branch $TAG https://github.com/bochs-emu/Bochs.git "$BOCHS_GIT"; fi
[ "$(git -C "$BOCHS_GIT" rev-parse "$TAG^{commit}")" = "$TAGCOMMIT" ] || { echo "tag $TAG is not commit $TAGCOMMIT in $BOCHS_GIT" >&2; exit 1; }

# shellcheck disable=SC1090
source "$EMSDK_ENV" > /dev/null 2>&1
export SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH:-0}     # main.cc prints __DATE__/__TIME__: a fixed date

W=$OUT/$V
rm -rf "$W"; mkdir -p "$W"
git -C "$BOCHS_GIT" worktree prune
git -C "$BOCHS_GIT" worktree add -q --detach "$W/tree" $TAG
cd "$W/tree"
for p in "$HERE"/patches/*.patch; do
  git -c user.name=build -c user.email=build@localhost -c commit.gpgsign=false am -q "$p"
done
cd bochs

OPT="-O3"
CHAIN="--enable-handlers-chaining --enable-trace-linking"
# -DNITRO_YIELD   sliced main loop (the worker's event loop gets turns)      -DNITRO_CLOCK  real-time guest clock
# -DNITRO_ZLIB    nitro_gunzip() for the page's gzip disk pieces (zlib port)
COMMON="-fwasm-exceptions -sSUPPORT_LONGJMP=wasm -DNITRO_YIELD -DNITRO_CLOCK -DNITRO_ZLIB -sUSE_ZLIB=1"
case $V in
  tail)   XCF="-mtail-call $COMMON" ;;
  notail) XCF="$COMMON" ;;
  *) echo "variant must be tail or notail" >&2; exit 1 ;;
esac
XCONF="--enable-avx --enable-e1000"
HEAPMB=${HEAPMB:-640}
CF="$OPT -pthread -msimd128 $XCF -D__GNU__"
LD="$OPT -pthread $XCF -sENVIRONMENT=worker -sINITIAL_MEMORY=${HEAPMB}MB -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB -sSTACK_SIZE=8MB \
 -sINVOKE_RUN=0 -sEXIT_RUNTIME=0 -sFORCE_FILESYSTEM=1 -sPTHREAD_POOL_SIZE=0 \
 -sEXPORTED_FUNCTIONS=_main,_nitro_fb_header,_nitro_input_queue,_nitro_bxkey,_malloc,_free \
 -sEXPORTED_RUNTIME_METHODS=FS,callMain,ccall,HEAPU8,wasmMemory -sASSERTIONS=0"
# a browser has none of the host packet back ends (raw sockets, bpf, tap/vde, slirp): leave them out; the "nitro" back end of patch 0010 is used
export ac_cv_header_netpacket_packet_h=no ac_cv_header_net_bpf_h=no ac_cv_header_net_if_h=no ac_cv_header_linux_netlink_h=no ac_cv_header_netinet_in_h=no

# shellcheck disable=SC2086
CFLAGS="$CF" CXXFLAGS="$CF" LDFLAGS="-pthread" nice -n 19 emconfigure ./configure -q --host=wasm32-unknown-emscripten \
  --enable-x86-64 --enable-cpu-level=6 --enable-pci --enable-usb --enable-all-optimizations --enable-repeat-speedups \
  --enable-fast-function-calls --with-nogui --disable-debugger --disable-show-ips --disable-stats --disable-large-ramfile \
  $CHAIN $XCONF > "$W/configure.log" 2>&1
nice -n 19 emmake make -j"${JOBS:-8}" bochs LDFLAGS="$LD" > "$W/make.log" 2>&1
cp bochs "$W/bochs.js"; cp bochs.wasm "$W/bochs.wasm"

mkdir -p "$OUT/firmware"
cp bios/BIOS-bochs-latest "$OUT/firmware/BIOS-bochs-latest"
cp bios/VGABIOS-lgpl/VGABIOS-lgpl-latest.bin "$OUT/firmware/VGABIOS-lgpl-latest.bin"
ls -la "$W/bochs.js" "$W/bochs.wasm"; sha256sum "$W/bochs.js" "$W/bochs.wasm"
