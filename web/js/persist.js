// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Tomas Srnka <tomas.srnka@gmail.com>
// "Keep my session": one saved state in this browser's IndexedDB, size-bounded, always visibly deletable.
(function () {
  const N = (window.Nitro = window.Nitro || {});
  const DB = "nitro-demo-session", ST = "state", KEY = "session";
  const open = () => new Promise((ok, bad) => {
    if (!window.indexedDB) return bad(new Error("no IndexedDB"));
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(ST);
    r.onsuccess = () => ok(r.result); r.onerror = () => bad(r.error);
  });
  const tx = async (mode, fn) => { const db = await open(); return new Promise((ok, bad) => { const t = db.transaction(ST, mode); const rq = fn(t.objectStore(ST)); t.oncomplete = () => { db.close(); ok(rq && rq.result); }; t.onerror = t.onabort = () => { db.close(); bad(t.error); }; }); };
  async function toBlob(ab) {
    if (window.CompressionStream) { return await new Response(new Blob([ab]).stream().pipeThrough(new CompressionStream("gzip"))).blob(); }
    return new Blob([ab]);
  }
  async function fromBlob(rec) {
    if (rec.gz) return await new Response(rec.blob.stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    return await rec.blob.arrayBuffer();
  }
  N.persist = {
    available: () => !!window.indexedDB,
    async info() { try { const r = await tx("readonly", s => s.get(KEY)); return r ? { bytes: r.blob.size, rawBytes: r.raw, time: r.time, tag: r.tag } : null; } catch (e) { return null; } },
    async quota() { try { const e = await navigator.storage.estimate(); return { usage: e.usage, quota: e.quota }; } catch (e) { return null; } },
    // returns {ok, bytes, ms} or {ok:false, why}
    async save(ab, maxMB, tag) {
      const t0 = performance.now();
      const blob = await toBlob(ab);
      if (blob.size > maxMB * 1048576) return { ok: false, why: "The session is " + Math.round(blob.size / 1048576) + " MB, more than the " + maxMB + " MB limit; not saved." };
      const q = await N.persist.quota();
      if (q && q.quota - q.usage < blob.size * 1.2) return { ok: false, why: "Not enough free browser storage for the session (" + Math.round(blob.size / 1048576) + " MB needed)." };
      try { await tx("readwrite", s => s.put({ blob, gz: !!window.CompressionStream, raw: ab.byteLength, time: Date.now(), tag: tag || "" }, KEY)); }
      catch (e) { return { ok: false, why: "The browser refused to store the session: " + (e && e.message || e) }; }
      return { ok: true, bytes: blob.size, rawBytes: ab.byteLength, ms: Math.round(performance.now() - t0) };
    },
    async load() { const r = await tx("readonly", s => s.get(KEY)); return r ? await fromBlob(r) : null; },
    async clear() { try { await tx("readwrite", s => s.delete(KEY)); } catch (e) {} },
  };
})();
