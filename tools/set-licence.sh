#!/bin/bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# set-licence.sh SPDX-ID
# The licence of OUR OWN code (page, network stack, relay, scripts, documentation) is declared in exactly two places that move together:
#   1. the line "SPDX-License-Identifier: <id>" in each of our files (and in REUSE.toml for files that cannot carry a comment), and
#   2. the file LICENSE.
# This script switches both to SPDX-ID (default today: MIT). LICENSES/<SPDX-ID>.txt must exist (put the licence text there first).
# It does NOT touch: emulator/patches (LGPL-2.1-or-later, the licence of Bochs), relay/vendor and LICENSES/ (third-party), and it does
# not rewrite prose: afterwards grep for the old name in README.md and NOTICE and fix the words.
# The copyright line ("Copyright (c) 2026 Tomas Srnka <...>") is not changed; edit it by hand if the licence needs another form of it.
set -euo pipefail
ID=${1:?usage: set-licence.sh SPDX-ID}
cd "$(dirname "$0")/.."
[ -f "LICENSES/$ID.txt" ] || { echo "LICENSES/$ID.txt does not exist" >&2; exit 1; }
OLD=$(sed -n 's/^SPDX-License-Identifier = "\(.*\)"$/\1/p' REUSE.toml | head -1)   # the first annotation is ours
[ -n "$OLD" ] || { echo "cannot read the current identifier from REUSE.toml" >&2; exit 1; }
N=0
while IFS= read -r -d '' f; do
  case "$f" in ./emulator/patches/*|./relay/vendor/*|./LICENSES/*|./.git/*) continue ;; esac
  if grep -q "SPDX-License-Identifier: $OLD\b" "$f" 2> /dev/null; then
    sed -i "s/SPDX-License-Identifier: $OLD\b/SPDX-License-Identifier: $ID/" "$f"; N=$((N + 1))
  fi
done < <(find . -type f -print0)
sed -i "0,/^SPDX-License-Identifier = \"$OLD\"$/s//SPDX-License-Identifier = \"$ID\"/" REUSE.toml   # only the first annotation (ours)
cp "LICENSES/$ID.txt" LICENSE
echo "switched $N files and REUSE.toml from $OLD to $ID; LICENSE replaced. Now fix the prose in README.md and NOTICE."
