#!/bin/bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
# make-demo-ca.sh OUT.json
# Creates a NEW demo-only certificate authority for the page's in-page TLS (net/nitrotls.js) and writes the three values the page's
# configuration needs (emulator.network.tls) as JSON: { "cert": base64 DER certificate, "key": base64 PKCS#8 private key, "sha1": thumbprint }.
#
# READ THIS: the page signs a certificate for every https host name the guest asks for, so the page has to hold this authority's private
# key, and anybody who can load the page can read it. The key is therefore PUBLIC by design. Its only protection is that nobody trusts it:
# import the certificate (emulator/tools/netov.py does it) ONLY into the disk image of the demo guest, never into a real system,
# a browser or any shared trust store. Make a fresh one per deployment; do not reuse one that was ever published.
set -euo pipefail
OUT=${1:?usage: make-demo-ca.sh OUT.json}
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 365 -keyout "$T/ca.key" -out "$T/ca.pem" \
  -subj "/O=NitroOS browser demo/CN=NitroOS browser demo ONLY - public key - never trust" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" -addext "keyUsage=critical,keyCertSign" 2> /dev/null
openssl x509 -in "$T/ca.pem" -outform der -out "$T/ca.der"
openssl pkcs8 -topk8 -nocrypt -in "$T/ca.key" -outform der -out "$T/ca.key.der"
SHA1=$(openssl x509 -in "$T/ca.pem" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g')
umask 077
printf '{"cert":"%s","key":"%s","sha1":"%s"}\n' "$(base64 -w0 "$T/ca.der")" "$(base64 -w0 "$T/ca.key.der")" "$SHA1" > "$OUT"
echo "wrote $OUT (thumbprint $SHA1); the key in it is meant to be public, see the comments in this script"
