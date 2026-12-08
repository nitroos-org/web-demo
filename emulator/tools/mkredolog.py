# mkredolog.py BASE.raw MODIFIED.raw OUT [SUBTYPE] : write the 512-byte sectors in which MODIFIED differs from BASE as a Bochs redolog
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# (iodev/hdimage: "Bochs Virtual HD Image"/"Redolog", header v2, catalog + per-extent bitmap and data), subtype Undoable (default)
# or Volatile, timestamp 0 (no coherency check against the base file's time). Bochs then runs BASE with these changes on top, so a
# saved state carries them in its disk redolog while the page keeps the unchanged disk pieces.
import os, struct, sys
base, mod, out = sys.argv[1:4]; sub = (sys.argv[4] if len(sys.argv) > 4 else 'Undoable').encode()
size = os.path.getsize(base); assert os.path.getsize(mod) == size
# geometry exactly as redolog_t::make_header (values set, then one of them doubled, until maxsize >= size)
entries, bitmap = 512, 1; flip = 0
while True:
    extent = 8 * bitmap * 512; cat_n, bm_n, ext_n = entries, bitmap, extent
    maxsize = entries * extent; flip += 1
    if flip & 1: bitmap *= 2
    else: entries *= 2
    if maxsize >= size: break
bitmap_blocks = 1 + (bm_n - 1) // 512; extent_blocks = 1 + (ext_n - 1) // 512
catalog = [0xffffffff] * cat_n; nxt = 0; ext_bits = {}; ext_data = {}
CH = 1 << 20
with open(base, 'rb') as fb, open(mod, 'rb') as fm:
    off = 0
    while off < size:
        a = fb.read(CH); b = fm.read(CH)
        if a != b:
            for s in range(0, len(a), 512):
                if a[s:s + 512] != b[s:s + 512]:
                    pos = off + s; ei = pos // ext_n; eo = (pos % ext_n) // 512
                    if catalog[ei] == 0xffffffff: catalog[ei] = nxt; nxt += 1; ext_bits[ei] = bytearray(bm_n); ext_data[ei] = {}
                    ext_bits[ei][eo // 8] |= 1 << (eo % 8); ext_data[ei][eo] = b[s:s + 512]
        off += CH
hdr = bytearray(512)
hdr[0:32] = b'Bochs Virtual HD Image'.ljust(32, b'\0'); hdr[32:48] = b'Redolog'.ljust(16, b'\0'); hdr[48:64] = sub.ljust(16, b'\0')
struct.pack_into('<II', hdr, 64, 0x00020000, 512)
struct.pack_into('<IIIIQ', hdr, 72, cat_n, bm_n, ext_n, 0, size)
with open(out, 'wb') as f:
    f.write(hdr); f.write(struct.pack('<%dI' % cat_n, *catalog))
    start = 512 + cat_n * 4
    for ei, idx in enumerate(catalog):
        if idx == 0xffffffff: continue
        bo = start + 512 * idx * (extent_blocks + bitmap_blocks)
        f.seek(bo); f.write(bytes(ext_bits[ei]).ljust(512 * bitmap_blocks, b'\0'))
        for eo, d in ext_data[ei].items(): f.seek(bo + 512 * (bitmap_blocks + eo)); f.write(d)
    f.truncate(start + 512 * nxt * (extent_blocks + bitmap_blocks))   # every allocated extent full length, as Bochs allocates them
print('extents', nxt, 'sectors', sum(len(v) for v in ext_data.values()), 'catalog', cat_n, 'bitmap', bm_n, 'extent', ext_n, 'bytes', os.path.getsize(out))
