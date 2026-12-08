#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# mkpieces.py IMAGE.raw OUTDIR [PIECE=262144]
# Cuts a raw disk image into gzip pieces <i>.bin.gz (every piece is written, all-zero pieces too: about 300 bytes each) for the page's disk
# service, and writes the index the page reads, OUTDIR/pieces-v3.json:
#   size, piece, count, zero_pieces, gz_bytes, raw_sha256 (of the whole image, padded to whole pieces), sizes (bytes of each piece file),
#   zero (indices of all-zero pieces: the page never downloads them), piece_sha256 (first 12 hex digits of the sha256 of each piece FILE,
#   null for an all-zero piece; the page checks every downloaded piece against it).
# It also writes OUTDIR/hot.json = [] (the list of piece indices the page should fetch first; record one by tracing a start, or leave it empty).
import gzip, hashlib, json, os, sys

img, out = sys.argv[1], sys.argv[2]
P = int(sys.argv[3]) if len(sys.argv) > 3 else 262144
os.makedirs(out, exist_ok=True)
h = hashlib.sha256(); n = 0; total = 0; sizes = []; zero = []; psha = []
with open(img, 'rb') as f:
    while True:
        b = f.read(P)
        if not b:
            break
        if len(b) < P:
            b += bytes(P - len(b))
        h.update(b)
        z = gzip.compress(b, 6, mtime=0)
        if not any(b):
            zero.append(n); psha.append(None)
        else:
            psha.append(hashlib.sha256(z).hexdigest()[:12])
        with open(os.path.join(out, '%d.bin.gz' % n), 'wb') as o:
            o.write(z)
        total += len(z); sizes.append(len(z)); n += 1
idx = dict(size=os.path.getsize(img), piece=P, count=n, zero_pieces=len(zero), gz_bytes=total, raw_sha256=h.hexdigest(),
           sizes=sizes, zero=zero, piece_sha256=psha)
with open(os.path.join(out, 'pieces-v3.json'), 'w') as o:
    json.dump(idx, o)
with open(os.path.join(out, 'hot.json'), 'w') as o:
    o.write('[]')
print(n, 'pieces', len(zero), 'zero', total, 'gz bytes')
