/* clockhelper.c - NitroOS browser demo: guest side of the page's clock resync ("cursor code v1").
 *
 * A restored demo system shows the time its state was saved. The web page passes the time to this helper by moving the
 * (absolute, USB tablet) mouse pointer through a fixed sequence of screen cells; the helper reads GetCursorPos every 15 ms,
 * decodes the frame and sets the system clock. No window, no output.
 *
 * Protocol (page side: web/js/clock.js):
 *   cell (v, w) = pointer position (16 v + 8, 16 w + 8), v 0..63, w 0..31, symbol s = v * 32 + w (11 bits)
 *   spacer cell = (520, 264), marker A = (24, 24), marker B = (1000, 488)
 *   frame = A, spacer, B, spacer, d0, spacer, d1, spacer, d2, spacer; each position held 200 ms (page config page_clock.dwell_ms)
 *   word (33 bits) = (T << 6) | (T mod 61), T = seconds since 2026-01-01T00:00:00Z; d0 = word >> 22, d1 = (word >> 11) & 2047, d2 = word & 2047
 * A cell counts when it is read in 2 (idle) or 3 (after marker A) consecutive polls and differs from the last counted cell; spacers count
 * but carry no data. The page holds marker A for about 1 s before the frame (wake-up time of a sleeping guest in the browser emulator).
 * A frame is dropped when more than 1 s passes between counted cells, when a marker shows up inside it, or when the check bits fail.
 *
 * Build: x86_64-w64-mingw32-gcc -O2 -mwindows -s -Wl,--no-insert-timestamp -o clockhelper.exe clockhelper.c -ladvapi32
 */
/* SPDX-License-Identifier: MIT */
/* Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> */
#include <windows.h>
#include <stdio.h>
#ifdef CLKDBG
static void dbg(const char *f, long a, long b, long c, long d) { FILE *o = fopen("C:\\clk.txt", "a"); if (o) { fprintf(o, f, a, b, c, d); fclose(o); } }
#else
#define dbg(f, a, b, c, d) ((void)0)
#endif

#define CELL(x, y) ((((x) / 16) << 8) | ((y) / 16))
#define C_SPACER CELL(520, 264)
#define C_A CELL(24, 24)
#define C_B CELL(1000, 488)
#define UNIX_2026 1767225600ULL               /* 2026-01-01T00:00:00Z */
#define UNIX_TO_FT 11644473600ULL             /* 1601-01-01 -> 1970-01-01 in seconds */

static void set_clock(unsigned long long unix_s)
{
    HANDLE tok;
    if (OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &tok)) {
        TOKEN_PRIVILEGES tp;
        tp.PrivilegeCount = 1;
        tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
        if (LookupPrivilegeValueA(NULL, "SeSystemtimePrivilege", &tp.Privileges[0].Luid))
            AdjustTokenPrivileges(tok, FALSE, &tp, 0, NULL, NULL);
        CloseHandle(tok);
    }
    FILETIME now;
    GetSystemTimeAsFileTime(&now);
    unsigned long long cur = ((unsigned long long)now.dwHighDateTime << 32 | now.dwLowDateTime) / 10000000ULL - UNIX_TO_FT;
    long long diff = (long long)(unix_s - cur);
    if (diff >= -2 && diff <= 2)
        return;
    unsigned long long ft = (unix_s + UNIX_TO_FT) * 10000000ULL;
    FILETIME f;
    SYSTEMTIME st;
    f.dwLowDateTime = (DWORD)ft;
    f.dwHighDateTime = (DWORD)(ft >> 32);
    if (!FileTimeToSystemTime(&f, &st) || !SetSystemTime(&st))
        return;
    SendMessageTimeoutA(HWND_BROADCAST, WM_TIMECHANGE, 0, 0, SMTO_ABORTIFHUNG, 1000, NULL);
    /* The NitroOS taskbar clock (explorer trayclock.cpp) does not handle WM_TIMECHANGE (and a broadcast only reaches top-level windows):
     * it would show the old time until its next minute tick. WM_TIMER with its init timer id (1) makes it recalibrate and redraw now. */
    HWND w = FindWindowA("Shell_TrayWnd", NULL);
    if (w) w = FindWindowExA(w, NULL, "TrayNotifyWnd", NULL);
    if (w) w = FindWindowExA(w, NULL, "TrayClockWClass", NULL);
    if (w) PostMessageA(w, WM_TIMER, 1, 0);
}

int WINAPI WinMain(HINSTANCE hi, HINSTANCE hp, LPSTR cmd, int show)
{
    (void)hi; (void)hp; (void)cmd; (void)show;
    CreateMutexA(NULL, TRUE, "NitroDemoClockHelper");
    if (GetLastError() == ERROR_ALREADY_EXISTS)
        return 0;
    dbg("start t %ld\n", (long)GetTickCount(), 0, 0, 0);
    int cand = -1, cand_n = 0, last = -1, state = 0, nsym = 0;
    unsigned sym[3];
    DWORD last_t = 0, spin_until = 0;
    for (;;) {
        /* Idle: one read per 15 ms asked for; in the browser emulator a sleeping guest wakes only every 200-350 ms (measured with the
         * debug build), so the page holds marker A for about 1 s first. Once A is seen the helper reads without sleeping for 5 s
         * (one frame takes about 2 s), then goes back to sleeping. */
        if ((LONG)(GetTickCount() - spin_until) < 0) SwitchToThread(); else Sleep(15);
        int need = (LONG)(GetTickCount() - spin_until) < 0 ? 3 : 2;
        POINT p;
        if (!GetCursorPos(&p) || p.x < 0 || p.y < 0 || p.x >= 1024 || p.y >= 512 + 256)
            { cand = -1; cand_n = 0; continue; }
        int c = CELL(p.x, p.y);
        if (c == cand) cand_n++; else { cand = c; cand_n = 1; }
        if (cand_n != need || c == last)
            continue;
        /* a counted cell */
        DWORD t = GetTickCount();
        dbg("cell %ld,%ld state %ld t %ld\n", c >> 8, c & 0xff, state, (long)t);
        if (state && t - last_t > 1000)
            state = 0;
        last = c;
        last_t = t;
        if (c == C_SPACER)
            continue;
        if (c == C_A) { state = 1; spin_until = t + 5000; continue; }
        if (state == 1) {
            if (c == C_B) { state = 2; nsym = 0; } else state = 0;
            continue;
        }
        if (state != 2)
            continue;
        if (c == C_B) { state = 0; continue; }
        if ((c & 0xff) > 31 || (c >> 8) > 63) { state = 0; continue; }
        sym[nsym++] = (unsigned)((c >> 8) * 32 + (c & 0xff));
        if (nsym < 3)
            continue;
        state = 0;
        unsigned long long word = ((unsigned long long)sym[0] << 22) | ((unsigned long long)sym[1] << 11) | sym[2];
        unsigned long long T = word >> 6;
        dbg("frame %ld %ld %ld ok %ld\n", sym[0], sym[1], sym[2], (long)(T % 61 == (word & 63)));
        if (T % 61 != (word & 63))
            continue;
        set_clock(UNIX_2026 + T);
    }
}
