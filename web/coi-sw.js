// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// Cross-origin-isolation service worker (written for this page). A plain static host cannot send
// Cross-Origin-Opener-Policy / Cross-Origin-Embedder-Policy; this worker adds them to every response of this origin,
// which makes the page cross-origin isolated (SharedArrayBuffer, threads) after one reload on the first visit.
// It forwards requests unchanged (same method, headers, range if the page sends one) and only rewrites the response headers.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.cache === "only-if-cached" && r.mode !== "same-origin") return;     // such a request cannot be re-issued
  e.respondWith(fetch(r).then(res => {
    if (res.status === 0 || res.type === "opaque" || res.type === "opaqueredirect") return res;   // nothing to rewrite
    const h = new Headers(res.headers);
    h.set("Cross-Origin-Opener-Policy", "same-origin");
    h.set("Cross-Origin-Embedder-Policy", "require-corp");
    h.set("Cross-Origin-Resource-Policy", "same-origin");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }).catch(err => new Response("Network error: " + err, { status: 503 })));
});
