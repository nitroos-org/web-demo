#!/bin/bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# prep-state.sh SRC_STATE OUT_DIR [SYNC] [IPS]
# Makes a Bochs saved state (the directory written by the native twin's save-state command) page-ready: paths in its configuration are
# rewritten to the ones the web worker mounts (/bx/...), the network module becomes "nitro", the log goes to stdout and an undoable
# disk redolog becomes a volatile one (the page's disk is read-only). Then pack OUT_DIR with bxpack.py.
# Optional SYNC (clock sync mode of the restored machine) and IPS (emulated instructions per second; with sync=slowdown the throttle cap).
set -euo pipefail
SRC=${1:?usage: prep-state.sh SRC_STATE OUT_DIR [SYNC] [IPS]}; D=${2:?}
rm -rf "$D"; mkdir -p "$D"
cp --sparse=always "$SRC"/* "$D"/
sed -i -e 's#, e1000=false##; s#file="[^"]*/BIOS-bochs-latest"#file="/bx/BIOS-bochs-latest"#; s#file="[^"]*/VGABIOS-lgpl-latest.bin"#file="/bx/VGABIOS-lgpl-latest.bin"#' \
  -e 's#path="[^"]*\.raw"#path="/bx/disk.raw"#; s#^log: .*#log: -#; s#dev="[^"]*com1.txt"#dev="/bx/com1.txt"#' \
  -e 's#ethmod=socket#ethmod=nitro#' "$D/config"
# a state made on an undoable disk restores in the page as volatile: same redolog layout, only the subtype differs; the timestamp is zeroed
if grep -q "mode=undoable" "$D/config"; then
  sed -i -e 's#mode=undoable#mode=volatile#; s#, journal="[^"]*"##; s#, journal=[^,]*##' "$D/config"
  printf 'Volatile\0\0\0\0\0\0\0\0' | dd of="$D/hard_drive.0.drive0.image" bs=1 seek=48 conv=notrunc status=none
  printf '\0\0\0\0' | dd of="$D/hard_drive.0.drive0.image" bs=1 seek=84 conv=notrunc status=none
fi
if [ -n "${3:-}" ]; then sed -i -e "s#sync=[a-z]*#sync=$3#" "$D/config"; fi
if [ -n "${4:-}" ]; then sed -i -e "s#ips=[0-9]*#ips=$4#" "$D/config"; fi
(cd "$D" && ls -1 | grep -v '^list.txt$' > list.txt)
grep -E "romimage|ata0-master|^log|com1|plugin_ctrl" "$D/config" || true
