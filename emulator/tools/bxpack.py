#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# bxpack.py STATE_DIR OUT [--com1 null|keep] : the Bochs saved state (a page-ready directory, cmd/s02-state.sh output) as ONE container
# for the site (the site then ships it zstd-compressed as state/vm.state.zst; web/emu/bochs-worker.js unpacks it):
#   "NBXSTAT1", u32 LE length of a JSON index, the index { "files": [{ "name", "size", "ext": [[fileOffset, length, dataOffset], ...] }] },
#   then the data. Files of 4 MiB and more are stored as their non-zero 4 KiB runs only (guest RAM is 512 MB, mostly zero).
# --com1 null: the machine's COM1 goes nowhere in the site (the demo machine has no serial line either); keep = as in the state (tests).
# Prints the raw size and sha256 (the values the site config states for the adapter's check).
import hashlib, json, os, re, struct, sys
src, out = sys.argv[1], sys.argv[2]
com1 = sys.argv[sys.argv.index('--com1') + 1] if '--com1' in sys.argv else 'keep'
PAGE, BIG = 4096, 4 << 20
names = sorted(n for n in os.listdir(src) if n != 'list.txt')
idx, chunks, pos, csha = [], [], 0, None
for n in names:
    b = open(os.path.join(src, n), 'rb').read()
    if n == 'config' and com1 == 'null':
        b, k = re.subn(rb'(?m)^com1: .*$', b'com1: enabled=true, mode=null', b)
        assert k == 1, 'config: no com1 line'
    if n == 'config': csha = hashlib.sha256(b).hexdigest()
    ext = []
    if len(b) < BIG:
        if b: ext.append([0, len(b), pos]); chunks.append(b); pos += len(b)
    else:
        mv = memoryview(b + b'\0' * (-len(b) % PAGE)); m = len(mv) // PAGE; ZERO = bytes(PAGE)
        nz = [mv[k * PAGE:(k + 1) * PAGE] != ZERO for k in range(m)]; i = 0
        while i < m:
            if not nz[i]: i += 1; continue
            j = i
            while j < m and nz[j]: j += 1
            o, e = i * PAGE, min(j * PAGE, len(b))
            ext.append([o, e - o, pos]); chunks.append(b[o:e]); pos += e - o; i = j
    idx.append({'name': n, 'size': len(b), 'ext': ext})
js = json.dumps({'files': idx}, separators=(',', ':')).encode()
h = hashlib.sha256()
with open(out, 'wb') as f:
    for part in [b'NBXSTAT1', struct.pack('<I', len(js)), js] + chunks:
        f.write(part); h.update(part)
raw = 12 + len(js) + pos
assert os.path.getsize(out) == raw
dense = sum(x['size'] for x in idx)
print(json.dumps({'raw_bytes': raw, 'raw_sha256': h.hexdigest(), 'files': len(idx), 'state_bytes': dense, 'stored_bytes': pos, 'com1': com1, 'config_sha256': csha}))
