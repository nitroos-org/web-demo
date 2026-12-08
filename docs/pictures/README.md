<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> -->
# Pictures

`font/`: the guest's text before and after grey font smoothing was turned on in the demo image (demo site candidate 64 -> 65). Each picture
is a Chromium screenshot of the page, cropped to the left part of the PC's screen, in device pixels and not resampled.

| file | what |
|---|---|
| 1-notepad-1280x720-chromium-64.png | 1280x720 window: the page scales the 1024x768 screen to 0.833 (bilinear). Font smoothing off, old Notepad face. |
| 2-notepad-1280x720-chromium-65.png | same size and scale, grey font smoothing, Cascadia Mono in Notepad |
| 3-notepad-1920x1080-chromium-64.png | 1920x1080 window: 1:1, pixelated (the page shows the PC's frame exactly) |
| 4-notepad-1920x1080-chromium-65.png | same, grey font smoothing |
| 5-startmenu-1280x720-chromium-64.png | Start menu, 0.833 |
| 6-startmenu-1280x720-chromium-65.png | Start menu, 0.833, grey font smoothing |

At 1:1, and at 2 device pixels per PC pixel, the page is pixel-exact, so what you see is what the guest draws. Below 1:1 the page keeps
bilinear scaling. Pixelated scaling at 0.833 drops parts of strokes, so it looks worse.
