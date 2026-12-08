# netov.py ROOT CA_B64 : the demo's network overlay edits, applied to a mounted COPY of the guest disk (ROOT = its NTFS root; needs the
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# Python module hivex): DHCP client + DNS client services automatic (both control sets), and the demo certificate authority (site.json
# emulator.network.tls.cert, DER base64) imported by the guest's own reg.exe at the next logon through a RunOnce value. The disk image
# and its pieces stay unchanged: the difference between the edited copy and the original goes into a Bochs redolog (mkredolog.py).
import base64, hashlib, os, struct, sys
import hivex
root, ca = sys.argv[1], base64.b64decode(sys.argv[2])
cfg = os.path.join(root, 'Windows', 'system32', 'config')
def node(h, path):
    n = h.root()
    for p in path.split('\\'):
        n = h.node_get_child(n, p)
        if n is None: return None
    return n
h = hivex.Hivex(os.path.join(cfg, 'SYSTEM'), write=True)
for cs in ('ControlSet001', 'ControlSet002'):
    for svc in ('DHCP', 'Dnscache'):
        n = node(h, cs + '\\Services\\' + svc)
        if n is None: continue
        h.node_set_value(n, {'key': 'Start', 't': 4, 'value': (2).to_bytes(4, 'little')}); print('set', cs, svc, 'Start=2')
h.commit(None)
thumb = hashlib.sha1(ca).hexdigest().upper()
blob = struct.pack('<III', 32, 1, len(ca)) + ca
open(os.path.join(root, 'Windows', 'Temp', 'democa.reg'), 'w', newline='\r\n').write(
    'REGEDIT4\n\n[HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\SystemCertificates\\ROOT\\Certificates\\%s]\n"Blob"=hex:%s\n\n' % (thumb, ','.join('%02x' % b for b in blob)))
h = hivex.Hivex(os.path.join(cfg, 'SOFTWARE'), write=True)
n = node(h, 'Microsoft\\Windows\\CurrentVersion\\RunOnce')
cmd = 'cmd /c reg import C:\\Windows\\Temp\\democa.reg & del C:\\Windows\\Temp\\democa.reg'
h.node_set_value(n, {'key': 'democa', 't': 1, 'value': cmd.encode('utf-16le') + b'\0\0'}); h.commit(None); print('demo CA', thumb)
for hv in ('SYSTEM', 'SOFTWARE'):
    for ext in ('.LOG', '.LOG1', '.LOG2'):
        p = os.path.join(cfg, hv + ext)
        if os.path.exists(p): os.unlink(p)
