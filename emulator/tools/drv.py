#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# drv.py: native driver: starts the native twin of the emulator (emulator/build-native.sh) and drives it through its screen and command channel.
#
# Starts one engine (Bochs with the nitrofb nogui display, or a native QEMU), samples its screen, and measures
#   - time from power-on (or restore) to the desktop (20x20-cell grid within DESK_CELLS of a reference desktop grid),
#   - program starts: select the desktop icon with one click, press Enter, time until >300 of the 20x20 cells changed
#     (the detector of the browser benchmark), then until the screen was quiet for 3 s; Alt+F4 between programs.
# Usage: drv.py ENGINE OUTDIR [--desk ref.json] [--progs notepad,explorer,...] [--icons icons.json] [--boot-limit S]
#        ENGINE = bochs:<bochsrc> | qemu:<argsfile>
import json, mmap, os, socket, struct, subprocess, sys, time, zlib, argparse
import numpy as np

ap = argparse.ArgumentParser()
ap.add_argument('engine'); ap.add_argument('out')
ap.add_argument('--desk'); ap.add_argument('--desk-cells', type=int, default=40)
ap.add_argument('--progs', default=''); ap.add_argument('--icons')
ap.add_argument('--boot-limit', type=float, default=900); ap.add_argument('--settle', type=float, default=20)
ap.add_argument('--bochs', default='bochs'); ap.add_argument('--qemu', default='qemu-system-x86_64')
ap.add_argument('--shot-every', type=float, default=10); ap.add_argument('--hold', type=float, default=0)
ap.add_argument('--save-desk'); ap.add_argument('--taskset'); ap.add_argument('--poll', type=float, default=0.1); ap.add_argument('--stats', action='store_true'); ap.add_argument('--save-state'); ap.add_argument('--restore')
ap.add_argument('--steps'); ap.add_argument('--post-idle', type=float, default=20)
A = ap.parse_args()
os.makedirs(A.out, exist_ok=True)
LOG = open(os.path.join(A.out, 'events.jsonl'), 'a')
T0 = None
def ev(kind, **kw):
    kw.update(kind=kind, t=round(time.time() - T0, 3) if T0 else 0, utc=time.strftime('%H:%M:%S', time.gmtime()))
    LOG.write(json.dumps(kw) + '\n'); LOG.flush(); print(json.dumps(kw), flush=True)

def png(path, rgb):
    h, w, _ = rgb.shape
    raw = b''.join(b'\x00' + rgb[y].tobytes() for y in range(h))
    def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    open(path, 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 3)) + chunk(b'IEND', b''))

def grid(rgb):
    h, w, _ = rgb.shape; G = 20
    s = rgb[0:h:2, 0:w:2].astype(np.float32)
    gh, gw = (h + G - 1) // G, (w + G - 1) // G
    ph, pw = gh * G // 2, gw * G // 2
    pad = np.zeros((ph, pw, 3), np.float32); cnt = np.zeros((ph, pw, 1), np.float32)
    pad[:s.shape[0], :s.shape[1]] = s; cnt[:s.shape[0], :s.shape[1]] = 1
    S = pad.reshape(gh, G // 2, gw, G // 2, 3).sum(axis=(1, 3)); N = cnt.reshape(gh, G // 2, gw, G // 2, 1).sum(axis=(1, 3))
    return S / np.maximum(N, 1)
def nd(a, b):
    if a is None or b is None or a.shape != b.shape: return 10 ** 6
    return int((np.abs(a - b) > 24).any(axis=2).sum())

class Bochs:
    def __init__(self, rc):
        self.shm = os.path.join(A.out, 'fb.shm'); self.cmd = os.path.join(A.out, 'cmd.fifo')
        if os.path.exists(self.cmd): os.unlink(self.cmd)
        os.mkfifo(self.cmd)
        env = dict(os.environ, NITROFB_SHM=self.shm, NITROFB_CMD=self.cmd)
        argv = [A.bochs, '-q', '-f', rc] + (['-r', A.restore] if A.restore else [])
        if A.taskset: argv = ['taskset', '-c', A.taskset] + argv
        self.p = subprocess.Popen(argv, env=env, stdin=subprocess.DEVNULL, stdout=open(os.path.join(A.out, 'bochs.out'), 'w'), stderr=subprocess.STDOUT)
        for _ in range(100):
            if os.path.exists(self.shm) and os.path.getsize(self.shm) > 64: break
            time.sleep(0.05)
        f = open(self.shm, 'r+b'); self.m = mmap.mmap(f.fileno(), 0)
        self.w = os.open(self.cmd, os.O_WRONLY)
    def hdr(self):
        magic, w, h, pitch, counter, textmode, bpp, off = struct.unpack_from('<8I', self.m, 0)
        icount, ticks = struct.unpack_from('<2Q', self.m, 32)
        return dict(w=w, h=h, pitch=pitch, counter=counter, textmode=textmode, off=off, icount=icount, ticks=ticks)
    def screen(self):
        d = self.hdr()
        if d['w'] < 8 or d['h'] < 8: return None, d
        a = np.frombuffer(self.m, np.uint8, d['w'] * d['h'] * 4, d['off']).reshape(d['h'], d['w'], 4)
        return a[:, :, 2::-1].copy(), d     # BGRX -> RGB
    def send(self, line): os.write(self.w, (line + '\n').encode())
    def key(self, name, down): self.send('k %s %d' % ({'ret': 'BX_KEY_ENTER', 'alt': 'BX_KEY_ALT_L', 'f4': 'BX_KEY_F4', 'esc': 'BX_KEY_ESC'}[name], 1 if down else 0))
    def mouse(self, x, y, b): self.send('a %d %d %d' % (x, y, b))
    def alive(self): return self.p.poll() is None
    def stop(self):
        if self.alive(): self.p.terminate()
        try: self.p.wait(10)
        except Exception: self.p.kill()

class Qemu:
    def __init__(self, argsfile):
        args = [l.strip() for l in open(argsfile) if l.strip()]
        self.qs = os.path.join(A.out, 'qmp.sock'); self.ppm = '/dev/shm/drv-%d.ppm' % os.getpid()
        argv = [A.qemu] + args + ['-display', 'none', '-qmp', 'unix:%s,server,nowait' % self.qs]
        if A.taskset: argv = ['taskset', '-c', A.taskset] + argv
        self.p = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=open(os.path.join(A.out, 'qemu.out'), 'w'), stderr=subprocess.STDOUT)
        for _ in range(100):
            if os.path.exists(self.qs): break
            time.sleep(0.05)
        self.s = socket.socket(socket.AF_UNIX); self.s.connect(self.qs); self.f = self.s.makefile('rw')
        self.f.readline(); self.q({'execute': 'qmp_capabilities'})
        self.w = self.h = 0
    def q(self, o):
        self.f.write(json.dumps(o) + '\n'); self.f.flush()
        while True:
            r = json.loads(self.f.readline())
            if 'return' in r or 'error' in r: return r
    def screen(self):
        self.q({'execute': 'screendump', 'arguments': {'filename': self.ppm}})
        d = open(self.ppm, 'rb').read()
        parts = d.split(b'\n', 3); w, h = map(int, parts[1].split()); self.w, self.h = w, h
        return np.frombuffer(parts[3], np.uint8, w * h * 3).reshape(h, w, 3).copy(), dict(w=w, h=h, icount=0, ticks=0, counter=0)
    def key(self, name, down):
        self.q({'execute': 'input-send-event', 'arguments': {'events': [{'type': 'key', 'data': {'down': down, 'key': {'type': 'qcode', 'data': name}}}]}})
    def mouse(self, x, y, b):
        ev_ = [{'type': 'abs', 'data': {'axis': 'x', 'value': int(x * 32767 / max(1, self.w - 1))}}, {'type': 'abs', 'data': {'axis': 'y', 'value': int(y * 32767 / max(1, self.h - 1))}},
               {'type': 'btn', 'data': {'down': bool(b & 1), 'button': 'left'}}]
        self.q({'execute': 'input-send-event', 'arguments': {'events': ev_}})
    def alive(self): return self.p.poll() is None
    def stop(self):
        try: self.q({'execute': 'quit'})
        except Exception: pass
        try: self.p.wait(10)
        except Exception: self.p.kill()

kind, path = A.engine.split(':', 1)
T0 = time.time()
E = Bochs(path) if kind == 'bochs' else Qemu(path)
ev('start', engine=A.engine, pid=E.p.pid)
desk = np.array(json.load(open(A.desk))) if A.desk else None
last_shot = -1e9; last_mode = None; tdesk = None; prev = None; t_last_change = time.time(); n = 0
while time.time() - T0 < A.boot_limit and E.alive():
    rgb, d = E.screen(); now = time.time()
    if rgb is None: time.sleep(0.2); continue
    mode = (d['w'], d['h'], d.get('textmode'))
    if mode != last_mode: ev('mode', w=d['w'], h=d['h'], textmode=d.get('textmode'), icount=d['icount']); last_mode = mode
    g = grid(rgb)
    if prev is None or nd(g, prev) > 0: t_last_change = now
    prev = g
    if now - last_shot >= A.shot_every:
        png(os.path.join(A.out, 'boot-%04d.png' % int(now - T0)), rgb); last_shot = now
        ev('sample', icount=d['icount'], ticks=d['ticks'])
    if desk is not None and tdesk is None and g.shape == desk.shape and nd(g, desk) <= A.desk_cells:
        tdesk = now - T0; ev('desktop', s=round(tdesk, 2), icount=d['icount'], ticks=d['ticks']); png(os.path.join(A.out, 'desktop.png'), rgb)
    if tdesk is not None and now - T0 - tdesk >= A.settle and now - t_last_change > 3: break
    if desk is None and A.save_desk and d['w'] >= 640 and now - t_last_change > A.settle:
        json.dump(g.tolist(), open(A.save_desk, 'w')); png(os.path.join(A.out, 'desk-ref.png'), rgb); ev('saved-desk', icount=d['icount']); break
    time.sleep(A.poll)
ev('boot-end', desktop_s=None if tdesk is None else round(tdesk, 2), alive=E.alive())
# without --desk, a state-making boot (--save-state) counts the end of --boot-limit as 'on the desktop' (the caller sizes the limit)
GO = tdesk is not None or (desk is None and A.save_state is not None and E.alive())
# --steps FILE (Bochs only): input of the state-making boot after the settle and before the save, in guest pixels: move X Y | click X Y | rclick X Y | dclick X Y | drag X1 Y1 X2 Y2 | sleep S | dump NAME | done
if A.steps and GO and isinstance(E, Bochs):
    def mv(x, y, b=0): E.mouse(int(x), int(y), b); time.sleep(0.08)
    def clk(x, y, bit=1): mv(x, y); time.sleep(0.15); mv(x, y, bit); mv(x, y, 0)
    for line in open(A.steps):
        p = line.split()
        if not p or p[0].startswith('#'): continue
        c = p[0]; n = [float(v) for v in p[1:]] if c in ('move', 'click', 'rclick', 'dclick', 'drag', 'sleep') else None
        if c == 'move': mv(*n)
        elif c == 'click': clk(*n)
        elif c == 'rclick': clk(n[0], n[1], 2)
        elif c == 'dclick': clk(*n); time.sleep(0.12); clk(*n)
        elif c == 'drag':
            x1, y1, x2, y2 = n; mv(x1, y1); time.sleep(0.3); mv(x1, y1, 1); time.sleep(0.3)
            for i in range(1, 21): mv(x1 + (x2 - x1) * i / 20, y1 + (y2 - y1) * i / 20, 1); time.sleep(0.05)
            time.sleep(0.4); mv(x2, y2, 0)
        elif c == 'sleep': time.sleep(n[0])
        elif c == 'dump':
            rgb, _ = E.screen(); png(os.path.join(A.out, 'step-%s.png' % p[1]), rgb)
        elif c == 'done': break
        ev('step', line=line.strip())
    time.sleep(A.post_idle); ev('post-idle', s=A.post_idle)
if A.save_state and GO:
    E.send('s ' + A.save_state); ts = time.time()
    while time.time() - ts < 120 and 'NITRO-SAVE' not in open(os.path.join(A.out, 'bochs.out')).read(): time.sleep(0.2)
    ev('saved', s=round(time.time() - ts, 2), line=[l for l in open(os.path.join(A.out, 'bochs.out')) if 'NITRO-SAVE' in l][-1:])

ICONS = json.load(open(A.icons)) if A.icons else {}
def wait_quiet(limit=60, quiet=3):
    t = time.time(); pg = None; tl = time.time()
    while time.time() - t < limit:
        rgb, _ = E.screen(); g = grid(rgb)
        if pg is None or nd(g, pg) > 0: tl = time.time()
        pg = g
        if time.time() - tl > quiet: return
        time.sleep(0.1)
for name in [p for p in A.progs.split(',') if p] if tdesk is not None or desk is None else []:
    x, y = ICONS[name]
    E.mouse(x, y, 0); time.sleep(0.2); E.mouse(x, y, 1); time.sleep(0.07); E.mouse(x, y, 0); time.sleep(1.0)
    rgb, d0 = E.screen(); base = grid(rgb)
    if A.stats: E.send('z')
    tc = time.time(); E.key('ret', True); time.sleep(0.04); E.key('ret', False)
    win = None; tl = time.time(); pg = base
    while time.time() - tc < 180:
        rgb, d = E.screen(); g = grid(rgb)
        if nd(g, pg) > 0: tl = time.time()
        pg = g
        if win is None and nd(g, base) > 300:
            win = time.time() - tc; d_win = d
            if A.stats: E.send('d')
        if win is not None and time.time() - tl > 3: break
        time.sleep(max(0.04, A.poll / 2))
    png(os.path.join(A.out, 'prog-%s.png' % name), rgb)
    ev('prog', name=name, window_s=None if win is None else round(win, 3), settled_s=round(tl - tc, 3),
       icount_click=d0['icount'], icount_win=d_win['icount'] if win is not None else None)
    E.key('alt', True); time.sleep(0.04); E.key('f4', True); time.sleep(0.04); E.key('f4', False); time.sleep(0.04); E.key('alt', False)
    time.sleep(1); wait_quiet(30, 3)
if A.hold: time.sleep(A.hold)
rgb, d = E.screen(); png(os.path.join(A.out, 'end.png'), rgb); ev('end', icount=d['icount'], ticks=d['ticks'])
E.stop()
