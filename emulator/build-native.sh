#!/bin/bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# build-native.sh OUTDIR
#
# Builds the same Bochs source (REL_3_1_FINAL + emulator/patches) as a normal Linux program. This "native twin" is used to boot a
# disk image once and save the machine state (see ../docs/run-locally.md); the saved state is then restored by the WebAssembly build,
# so the CPU, device and clock options here must match build-wasm.sh (-DNITRO_CLOCK, AVX, e1000, handler chaining).
# Result: OUTDIR/bochs (the program) and OUTDIR/tree/bochs/bios (its firmware directory).
# Needs: git, a C++ compiler, make, and the Bochs build dependencies (no X11: the display is the patched "nogui").
# Environment: BOCHS_GIT (checkout with tag REL_3_1_FINAL, default OUTDIR/bochs-src cloned from GitHub), JOBS (default 8).
set -euo pipefail
OUT=$(realpath -m "${1:?usage: build-native.sh OUTDIR}")
HERE=$(cd "$(dirname "$0")" && pwd)
TAG=REL_3_1_FINAL; TAGCOMMIT=30cfd566ecc8deb33e56e801e32b444a7041b6d2
mkdir -p "$OUT"
BOCHS_GIT=${BOCHS_GIT:-$OUT/bochs-src}
if [ ! -d "$BOCHS_GIT/.git" ]; then git clone -q --branch $TAG https://github.com/bochs-emu/Bochs.git "$BOCHS_GIT"; fi
[ "$(git -C "$BOCHS_GIT" rev-parse "$TAG^{commit}")" = "$TAGCOMMIT" ] || { echo "tag $TAG is not commit $TAGCOMMIT in $BOCHS_GIT" >&2; exit 1; }
rm -rf "$OUT/tree"
git -C "$BOCHS_GIT" worktree prune
git -C "$BOCHS_GIT" worktree add -q --detach "$OUT/tree" $TAG
cd "$OUT/tree"
for p in "$HERE"/patches/*.patch; do
  git -c user.name=build -c user.email=build@localhost -c commit.gpgsign=false am -q "$p"
done
cd bochs
CF="-O3 -march=x86-64-v2 -pipe -DNITRO_CLOCK"
CFLAGS="$CF" CXXFLAGS="$CF" ./configure -q --enable-x86-64 --enable-cpu-level=6 --enable-pci --enable-usb --enable-e1000 \
  --enable-all-optimizations --enable-repeat-speedups --enable-fast-function-calls --with-nogui --disable-debugger \
  --enable-show-ips --disable-stats --disable-large-ramfile --enable-handlers-chaining --enable-trace-linking --enable-avx \
  > "$OUT/configure.log" 2>&1
make -j"${JOBS:-8}" bochs > "$OUT/make.log" 2>&1
cp bochs "$OUT/bochs"
ls -la "$OUT/bochs"; sha256sum "$OUT/bochs"
