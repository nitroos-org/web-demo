<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> -->
# What is not included, and why

* **The disk image and the saved machine state.** They are the operating system and the programs on it (NitroOS and the third-party
  programs it carries, each under its own licence); they are very large, and a saved state is a memory image of one particular
  machine. Bring your own image: [run-locally.md](run-locally.md) shows how to turn it into a state and into pieces.
* **The Bochs source.** Only our patches are here (`emulator/patches`), against the upstream release `REL_3_1_FINAL`
  (<https://github.com/bochs-emu/Bochs>, commit `30cfd566ecc8deb33e56e801e32b444a7041b6d2`). The build script fetches it.
* **The BIOS and VGA BIOS binaries.** They are built files of the Bochs project and are taken unchanged from its release source
  (`bochs/bios/BIOS-bochs-latest` and `bochs/bios/VGABIOS-lgpl/VGABIOS-lgpl-latest.bin`) by `emulator/build-wasm.sh`.
* **Built emulator files** (`bochs.js`, `bochs.wasm`): build them ([build.md](build.md)); they contain Emscripten's runtime, musl and zlib,
  whose licences are listed in [THIRD-PARTY.md](../THIRD-PARTY.md).
* **Any certificate authority key or certificate.** The page uses a demo-only authority whose private key has to be readable by the
  page (see [architecture.md](architecture.md)); this repository holds none, and `tools/make-demo-ca.sh` makes a fresh one.
* **Tokens, passwords, host names or addresses of any deployment.** Examples use `relay.example.org`, and `demo.nitroos.org` /
  `relay.nitroos.org` as the names of the public demo.
* **Third-party programs offered inside the demo** (and their installers, icons, screenshots or lists). The pictures of the demo desktop that
  are included (`web/img/`, `docs/pictures/`) were taken or cropped so that no such offer is shown. The 7-Zip file manager shortcut that
  ships in the image is visible on two of them.
* **The tooling that assembled the live site**, which depends on the demo image and its hosting, and measurement and test harnesses.
* **The system image's own build** (that is the NitroOS source tree, <https://github.com/nitroos-org/reactos>). The live demo's image
  is an amd64 install of a build of that tree configured with `-DNITRO_VERSION=2026.12-2-preview`, which sets the version label on the desktop.
  This is a build option, not a source change.
* **Server configuration of any real deployment** beyond the examples in `relay/` (a unit file, a Caddyfile, an nftables sketch, a journald setting).
