#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# assemble.py: put the page, the network stack, the emulator build, a saved state and a disk into one directory (OUT) that any static
# web server can serve (see docs/run-locally.md).
#
#   assemble.py --engine BUILD_DIR --state STATE_PACK --pack-json PACK.json --pieces PIECES_DIR --out OUT
#               [--ca CA.json] [--relay wss://relay.example.org/wisp/] [--config web/config/site.example.json]
#
#   --engine     the OUTDIR of emulator/build-wasm.sh run for both variants (tail/, notail/, firmware/)
#   --state      the container written by emulator/tools/bxpack.py
#   --pack-json  what bxpack.py printed (saved as a file)
#   --pieces     the directory written by emulator/tools/mkpieces.py
#   --ca         the JSON written by tools/make-demo-ca.sh (without it the page cannot answer https for the guest)
#   --relay      URL of a relay (relay/); without it the page uses its own browser as the only route
# It fills the sizes, checksums and the saved-state manifest that the page's adapter checks before it starts the machine.
import argparse, gzip, hashlib, json, os, shutil, subprocess, sys

ap = argparse.ArgumentParser()
ap.add_argument('--engine', required=True); ap.add_argument('--state', required=True); ap.add_argument('--pack-json', required=True)
ap.add_argument('--pieces', required=True); ap.add_argument('--out', required=True)
ap.add_argument('--ca'); ap.add_argument('--relay'); ap.add_argument('--config')
A = ap.parse_args()
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
def sha(p):
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        for b in iter(lambda: f.read(1 << 22), b''): h.update(b)
    return h.hexdigest()
def die(m): print('STOP:', m); sys.exit(1)
if os.path.exists(A.out): die(A.out + ' exists')
cfg_path = A.config or os.path.join(ROOT, 'web', 'config', 'site.example.json')
cfg = json.load(open(cfg_path)); E = cfg['emulator']

out = os.path.abspath(A.out)
for d in ('js', 'css', 'emu', 'state', 'disk', 'config', 'data', 'legal'): os.makedirs(os.path.join(out, d))
# page and network stack
for f in ('index.html', 'legal.html', 'coi-sw.js'): shutil.copy(os.path.join(ROOT, 'web', f), out)
shutil.copy(os.path.join(ROOT, 'web', 'css', 'page.css'), os.path.join(out, 'css'))
for f in os.listdir(os.path.join(ROOT, 'web', 'js')): shutil.copy(os.path.join(ROOT, 'web', 'js', f), os.path.join(out, 'js'))
for f in ('nitronet64.js', 'nitrotls.js'): shutil.copy(os.path.join(ROOT, 'net', f), os.path.join(out, 'js'))
shutil.copy(os.path.join(ROOT, 'web', 'emu', 'bochs-worker.js'), os.path.join(out, 'emu'))
shutil.copy(os.path.join(ROOT, 'web', 'data', 'licences.example.json'), os.path.join(out, 'data', 'licences.json'))
for f in os.listdir(os.path.join(ROOT, 'LICENSES', 'third-party')): shutil.copy(os.path.join(ROOT, 'LICENSES', 'third-party', f), os.path.join(out, 'legal'))
shutil.copy(os.path.join(ROOT, 'LICENSE'), os.path.join(out, 'legal', 'LICENSE.txt'))
shutil.copy(os.path.join(ROOT, 'LICENSES', 'LGPL-2.1-or-later.txt'), os.path.join(out, 'legal', 'bochs-COPYING.txt'))

# emulator
tail, notail, fw = (os.path.join(A.engine, d) for d in ('tail', 'notail', 'firmware'))
if sha(os.path.join(tail, 'bochs.js')) != sha(os.path.join(notail, 'bochs.js')):
    die('bochs.js of the two variants differs; the page loads one loader for both')
shutil.copy(os.path.join(tail, 'bochs.js'), os.path.join(out, 'emu', 'bochs.js'))
for name, d in (('bochs.wasm.gz', tail), ('bochs-nt.wasm.gz', notail)):
    with open(os.path.join(d, 'bochs.wasm'), 'rb') as f, open(os.path.join(out, 'emu', name), 'wb') as o:
        o.write(gzip.compress(f.read(), 9, mtime=0))
for f in ('BIOS-bochs-latest', 'VGABIOS-lgpl-latest.bin'): shutil.copy(os.path.join(fw, f), os.path.join(out, 'emu', f))

# saved state: zstd, as the adapter's fzstd decoder reads it
pack = json.load(open(A.pack_json))
if os.path.getsize(A.state) != pack['raw_bytes'] or sha(A.state) != pack['raw_sha256']: die('--state does not match --pack-json')
subprocess.check_call(['zstd', '-q', '-19', '--long=26', '-o', os.path.join(out, 'state', 'vm.state.zst'), A.state])

# disk
shutil.copytree(A.pieces, os.path.join(out, 'disk'), dirs_exist_ok=True)
pv3 = json.load(open(os.path.join(out, 'disk', 'pieces-v3.json')))

# config
sizes = {}
for f in E['files']:
    p = os.path.join(out, f['url'])
    f['bytes'] = os.path.getsize(p)
    if f['role'] == 'state': f['raw_bytes'] = pack['raw_bytes']; f['raw_sha256'] = pack['raw_sha256']
E['start_bytes'] = sum(f['bytes'] for f in E['files'] if f.get('tail_call') is not False)
cfg['landing']['download_mb'] = round(E['start_bytes'] / 1e6)
if A.ca:
    ca = json.load(open(A.ca)); E['network']['tls'].update(cert=ca['cert'], key=ca['key'], sha1=ca['sha1'])
else:
    E['network'].pop('tls', None)
if A.relay: E['network']['relay']['url'] = A.relay
else: E['network'].pop('relay', None)
json.dump(cfg, open(os.path.join(out, 'config', 'site.json'), 'w'), indent=1)
manifest = {
    'image_sha256': pv3['raw_sha256'], 'image_bytes': pv3['size'],
    'emulator_wasm_sha256': sha(os.path.join(tail, 'bochs.wasm')), 'emulator_wasm_sha256_also': [sha(os.path.join(notail, 'bochs.wasm'))],
    'emulator_js_sha256': sha(os.path.join(tail, 'bochs.js')),
    'args_template': E['args_template'], 'machine_config_sha256': pack['config_sha256'],
    'vm_state_raw_bytes': pack['raw_bytes'], 'vm_state_raw_sha256': pack['raw_sha256'],
    'vm_state_zst_sha256': sha(os.path.join(out, 'state', 'vm.state.zst')), 'vm_state_zst_bytes': os.path.getsize(os.path.join(out, 'state', 'vm.state.zst')),
    'com1': pack.get('com1')}
json.dump(manifest, open(os.path.join(out, 'state', 'manifest.json'), 'w'), indent=1)
print('assembled', out, '; start download', E['start_bytes'], 'bytes')
