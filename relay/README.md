<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com> -->
# nitro-relay: the network relay of the NitroOS browser demo

A web page cannot open TCP or UDP sockets. With this relay the PC inside the browser demo gets real ones: the page opens ONE WebSocket
to the relay and carries the guest's TCP connections (and its DNS questions) over it with the Wisp protocol; the relay opens the real
connections. The guest's own TLS runs end to end through it (the relay sees host, port and byte counts, never the content of https).
**Traffic leaves from the relay's address, so this is an open proxy that attackers will look for.** Everything below is about keeping it
useful for one page only and cheap to abuse-proof.

Files: `nitro-relay.mjs` (the policy server, MIT), `vendor/wisp-js` (the Wisp protocol library, LGPL-3.0-or-later,
unmodified, pinned; see `vendor/SOURCES.txt`), `vendor/node_modules` (`ws`, `ipaddr.js`, MIT, pinned), `config.example.json`,
`nitro-relay.service`, `Caddyfile.example`, `nftables-sketch.nft`, `journald-nitro-relay.conf`, `test-relay.mjs`. This is relay version 1.2.
No build step: it is plain JavaScript for Node.js 20 or newer (Debian 13: `nodejs` 20.19).

## What it enforces (defaults in `config.example.json`)

| rule | default | where |
|---|---|---|
| who may connect | `Origin: https://demo.nitroos.org` only; a token from `GET /wisp/token` (bound to the caller's address, 120 s, single use) plus a small proof of work (12 bits) | `allowed_origins`, `token` |
| connections | 2 per address (IPv6: per /64), 12 new per address per minute, 200 in total | `limits.conns_*` |
| destinations | public unicast addresses only: no private, loopback, link-local (cloud metadata 169.254.169.254), CGNAT, multicast, reserved, documentation, 6to4/Teredo/NAT64 ranges, IPv4 and IPv6, and never this host's own addresses; checked AFTER name resolution, and the connection goes to exactly the checked address | built in + `extra_blocked_cidrs` |
| TCP ports | allow-list 80, 443, 8080, 8443; everything else refused (so: no mail 25/465/587/110/143/993/995, no ssh 22, no telnet 23, no databases, no IRC, no peer-to-peer ports) | `ports_allowed` |
| UDP | only DNS (port 53) to the listed resolvers; nothing else | `dns_resolvers` |
| speed | 1 MB/s down and 0.25 MB/s up per connection, 25 MB/s down in total | `limits.*_bytes_per_s_*` |
| volume | 2 GB per address per day, 150 GB per day in total (then refused until 00:00 UTC) | `limits.bytes_per_day_*` |
| streams | 48 per connection, 16 per destination host, 600 new per minute per connection | `limits.streams_*` |
| time | connect timeout 10 s, stream idle 120 s, connection idle 300 s, connection age 2 h | `limits.*_s` |
| ping | off by default (`ping.enabled`). When on: `GET <path>ping?a=<IPv4>&s=<bytes>` sends ONE ICMP echo to a numeric public IPv4 address, only for a visitor who has a relay connection open; 2 a second, 60 a minute and 3000 a day per address, 20 a second and 16 at once in total; needs `iputils-ping`, a `ping_group_range` that includes the relay user's group, and the nftables rule that is commented in `nftables-sketch.nft` | `ping.*` |
| kill switch | while `/etc/nitro-relay/STOP` exists: no tokens, no new connections, open ones closed within 5 s, `/healthz` says 503 | `kill_switch_file` |
| log | one JSON line per finished stream / connection / refusal burst: time, source shortened to /24 (IPv4) or /48 (IPv6), destination host:port, bytes up/down, duration. No payload, no URL, no full address | `log_addr` |

Why an allow-list of ports and not a block-list: the demo needs the web (Features downloads, a browser). Every other port is where
relay abuse lives (spam, ssh/telnet/RDP password guessing, database scans, botnet control). SSH from the demo would be a nice
show-piece, but an open ssh relay gets the server's address onto block-lists within days; visitors who want ssh from the demo
should use a route that leaves from their own address. **BitTorrent:** a port rule cannot see a tracker on port 80/443, but with
only web ports and no UDP the peers themselves (random high ports, UDP trackers, DHT) are unreachable, so the relay is useless for
it. What remains possible is ordinary web traffic to any public site on the allowed ports, at 1 MB/s and 2 GB per address per day.

## What does NOT stop an attacker, said plainly

* `Origin` is sent by browsers and can be forged by any other program. It only stops OTHER WEB PAGES from using the relay in their
  visitors' browsers.
* The token and the proof of work do not authenticate anybody: whoever can read the page's JavaScript can do the same steps. Their
  value: stock Wisp clients and the proxy sites that hunt for open Wisp servers do not work against this relay without writing a
  client for it, and every connection needs a fresh round trip from the same address.
* What actually bounds abuse is per address and global: 2 connections, 1 MB/s, 2 GB/day per address, 150 GB/day in total, web ports
  only. An attacker with many addresses (a botnet) can still spend the global budget; then visitors get "the relay's daily amount is
  used up" and the page falls back to its no-relay route. That is the designed failure: the demo degrades, nothing else is reachable.
* Abuse reports will arrive for what visitors do on ports 80/443 (scraping, form spam, login attempts against web sites). Keep the 14
  days of logs to answer them: a line gives time, the /24 of the source, and the destination.

## Deploy (Debian 13, a small dedicated VPS; run as root)

1. DNS: point a host name (below `relay.example.org`) at the server (A, and AAAA if it has IPv6).
2. Packages and user:
   ```
   apt-get update && apt-get install -y nodejs caddy nftables
   useradd --system --home /opt/nitro-relay --shell /usr/sbin/nologin nitro-relay
   ```
3. Files (from this directory):
   ```
   mkdir -p /opt/nitro-relay /etc/nitro-relay
   cp -r nitro-relay.mjs test-relay.mjs vendor /opt/nitro-relay/
   cp config.example.json /etc/nitro-relay/config.json        # edit: allowed_origins if the page lives elsewhere
   chown -R root:root /opt/nitro-relay /etc/nitro-relay && chmod -R a+rX /opt/nitro-relay /etc/nitro-relay
   cp nitro-relay.service /etc/systemd/system/
   mkdir -p /etc/systemd/journald.conf.d && cp journald-nitro-relay.conf /etc/systemd/journald.conf.d/nitro-relay.conf
   systemctl restart systemd-journald && systemctl daemon-reload && systemctl enable --now nitro-relay
   journalctl -u nitro-relay -n 3 --no-pager        # expect one "start" line
   ```
4. TLS front: `cp Caddyfile.example /etc/caddy/Caddyfile`, replace `relay.example.org`, `systemctl restart caddy`. Caddy gets the
   certificate by ACME and renews it. (Caddy runs as its own unprivileged user `caddy`; the relay listens on 127.0.0.1:6001 only.)
5. Firewall: edit `nftables-sketch.nft` (the ssh source address; the system resolver line), `nft -c -f nftables-sketch.nft`, then
   install it as `/etc/nftables.conf` and `systemctl enable --now nftables`. It also limits what the relay USER may send (web ports and
   DNS to public addresses only), as a second lock behind the relay's own rules.
6. Test from the server itself (it talks to the public name, so it tests Caddy too):
   ```
   cd /opt/nitro-relay && node test-relay.mjs https://relay.example.org/wisp/ https://demo.nitroos.org
   ```
   Every line must say PASS (it checks the refusals listed above and one allowed request to example.com).
7. Page: in the demo's `config/site.json`, `emulator.network.relay` = `{ "url": "wss://relay.example.org/wisp/", "dns": "1.1.1.1" }`.
   Without that key the page never contacts a relay. With it, the relay is the default route; the page (net/nitronet64.js) then replaces the notice before Start and the line below the screen with the relay's truth by itself (the
   connections leave from the relay's address; what the relay sees and keeps), and offers "my own browser" as the other route.
   If the retention or the log form here is changed (`journald-nitro-relay.conf`, `log_addr`), change the sentence in
   net/nitronet64.js too: it says "a shortened form of your address for 14 days".

**Update:** copy `nitro-relay.mjs test-relay.mjs vendor` over
`/opt/nitro-relay/`, `systemctl restart nitro-relay`, run step 6. Open connections drop; a page connects again when the PC inside next sends something (it holds no idle connection, and after a failure it waits 30 s, doubling to 10 min). A config change
needs the same restart.
**Switch off at once:** `touch /etc/nitro-relay/STOP` (remove the file to switch on again), or `systemctl stop nitro-relay`.
**Watch:** `journalctl -u nitro-relay -f`; `systemctl kill -s USR1 nitro-relay` writes a `stats` line (connections, streams, bytes,
refusals); one is written every hour as well.

## The licences

`nitro-relay.mjs` (MIT, see `../LICENSE`) imports wisp-js as a library and does not change it. wisp-js is LGPL-3.0-or-later: its source (the tag's `src/`) and
licence text are in `vendor/wisp-js`; whoever runs the relay may replace that directory with another version. Nothing here is AGPL
(the other Wisp servers looked at, wisp-server-python and wisp-server-node, are AGPL-3.0; epoxy-server is not used either).

## Logs and retention

The lines go to the journal; `journald-nitro-relay.conf` keeps the journal for 14 days. A line looks like
`{"t":"2026-12-06T10:41:44.621Z","ev":"stream","from":"203.0.113.0/24","to":"example.com:80","proto":"tcp","up":37,"down":892,"ms":11}`.
The destination is the host name when the page connected by name, else the address. `"log_addr": "hash"` writes a keyed hash instead
of the /24 (the key changes at every restart, so lines cannot be tied to an address afterwards); `"none"` writes no source at all.
State in the privacy note of the page what is kept: time, shortened address, destination host and port, byte counts, for 14 days.
