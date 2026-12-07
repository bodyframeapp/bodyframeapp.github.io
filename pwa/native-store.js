/*
 * native-store.js
 * Replaces the claude.ai artifact runtime (window.claude.use) with on-device storage,
 * so index.html runs unchanged as a standalone / Capacitor Android app.
 *
 *   use("db")        -> IndexedDB documents: collection(name).onSnapshot / doc(id).set / doc(id).delete
 *   use("assets")    -> photo blobs in IndexedDB: upload(blob) -> {id}, delete(id)
 *   use("downloads") -> save({filename, data}): Android share sheet via Capacitor, or a browser download
 *
 * window.__blobUrl(assetId) returns an object URL for a stored photo (used by photoUrl in index.html).
 */
(() => {
  const DB_NAME = "bodylog", DB_VER = 1;
  const urls = new Map();          // asset id -> object URL
  const listeners = new Map();     // collection -> Set<{cb, err}>
  let dbp = null;

  const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  const txDone = t => new Promise((res, rej) => { t.oncomplete = () => res(); t.onerror = t.onabort = () => rej(t.error || new Error("tx failed")); });

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB_NAME, DB_VER);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains("docs")) d.createObjectStore("docs", { keyPath: "key" }).createIndex("col", "col");
        if (!d.objectStoreNames.contains("assets")) d.createObjectStore("assets");
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }).then(async d => {
      // preload photo URLs so photoUrl() can stay synchronous
      const t = d.transaction("assets", "readonly"), s = t.objectStore("assets");
      const keys = await req(s.getAllKeys()), vals = await req(s.getAll());
      keys.forEach((k, i) => urls.set(String(k), URL.createObjectURL(vals[i])));
      try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); } catch {}
      return d;
    });
    return dbp;
  }

  const clone = v => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const fail = (code, e) => Object.assign(new Error(code + (e && e.message ? ": " + e.message : "")), { code });
  const wrapErr = e => (e && e.name === "QuotaExceededError" ? fail("quota_exceeded", e) : e);

  async function readCol(col) {
    const d = await open();
    const rows = await req(d.transaction("docs", "readonly").objectStore("docs").index("col").getAll(col));
    return { metadata: { fromCache: false }, docs: rows.map(r => ({ id: r.id, data: () => clone(r.data) })) };
  }
  async function emit(col) {
    const set = listeners.get(col); if (!set || !set.size) return;
    try { const snap = await readCol(col); set.forEach(l => { try { l.cb(snap); } catch (e) { console.error(e); } }); }
    catch (e) { set.forEach(l => l.err && l.err(e)); }
  }
  async function write(col, id, data) {
    const d = await open(), t = d.transaction("docs", "readwrite"), s = t.objectStore("docs");
    const key = col + "/" + id;
    if (data === null) s.delete(key); else s.put({ key, col, id: String(id), data: clone(data) });
    try { await txDone(t); } catch (e) { throw wrapErr(e); }
    emit(col);
  }

  const dbApi = {
    collection(col) {
      return {
        onSnapshot(cb, err) {
          if (!listeners.has(col)) listeners.set(col, new Set());
          const l = { cb, err }; listeners.get(col).add(l);
          readCol(col).then(cb, e => err && err(e));
          return () => listeners.get(col).delete(l);
        },
        doc(id) {
          return {
            set: data => write(col, id, data),
            delete: () => write(col, id, null),
            async get() { const d = await open(); const r = await req(d.transaction("docs", "readonly").objectStore("docs").get(col + "/" + id)); return { id, exists: !!r, data: () => (r ? clone(r.data) : undefined) }; },
          };
        },
      };
    },
  };

  const rid = () => "a" + Array.from(crypto.getRandomValues(new Uint8Array(12)), b => (b % 36).toString(36)).join("");
  const assetsApi = {
    async upload(blob, opts) {
      const type = (opts && opts.type) || blob.type || "image/jpeg";
      if (!/^image\/(jpeg|png|webp)$/.test(type)) throw fail("unsupported_type");
      const b = blob.type === type ? blob : new Blob([blob], { type });
      const d = await open(), id = rid(), t = d.transaction("assets", "readwrite");
      t.objectStore("assets").put(b, id);
      try { await txDone(t); } catch (e) { throw e && e.name === "QuotaExceededError" ? fail("quota_or_state", e) : e; }
      urls.set(id, URL.createObjectURL(b));
      return { id, url: urls.get(id) };
    },
    async delete(id) {
      const d = await open(), t = d.transaction("assets", "readwrite");
      t.objectStore("assets").delete(id);
      await txDone(t);
      const u = urls.get(id); if (u) URL.revokeObjectURL(u); urls.delete(id);
    },
  };

  const cap = () => (window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform() ? window.Capacitor.Plugins : null);
  const downloadsApi = {
    async save({ filename, data }) {
      const P = cap();
      if (P && P.Filesystem && P.Share) {
        const { uri } = await P.Filesystem.writeFile({ path: filename, data: String(data), directory: "CACHE", encoding: "utf8" });
        try { await P.Share.share({ title: filename, files: [uri], dialogTitle: "Save or send " + filename }); }
        catch (e) { if (/cancel/i.test(String(e && e.message))) throw fail("declined"); throw e; }
        return;
      }
      const type = /\.csv$/i.test(filename) ? "text/csv" : "application/json";
      // iPhone home-screen web app (pwa/): <a download> is unreliable there, the share sheet has "Save to Files"
      const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
      if (ios && navigator.canShare) {
        const file = new File([data], filename, { type });
        if (navigator.canShare({ files: [file] })) {
          try { await navigator.share({ files: [file], title: filename }); return; }
          catch (e) { if (e && e.name === "AbortError") throw fail("declined"); }
        }
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([data], { type })); a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    },
  };

  /* Health Connect (HealthPlugin.kt): read-only sync. index.html shows "Connected apps" only when this returns
     a plugin, so the artifact and the browser test page keep it hidden. */
  window.__health = () => {
    const C = window.Capacitor;
    return C && C.isNativePlatform && C.isNativePlatform() && C.isPluginAvailable && C.isPluginAvailable("Health") ? C.Plugins.Health : null;
  };

  /* Profile → "Share Bodyframe": the Android share sheet (Capacitor Share). Returns false off-device so index.html
     falls back to navigator.share or a copy dialog. Cancelling the sheet counts as handled. */
  window.__shareText = async ({ title, text, url }) => {
    const P = cap();
    if (!P || !P.Share) return false;
    try { await P.Share.share({ title, text, url, dialogTitle: "Share " + title }); } catch (e) {}
    return true;
  };

  /* Bodyframe Pro (BillingPlugin.kt, Google Play Billing). index.html treats "no __billing plugin" as the artifact
     (everything Pro), so this returns null off-device. */
  let billingApi = null;
  window.__billing = () => {
    const C = window.Capacitor;
    if (!(C && C.isNativePlatform && C.isNativePlatform() && C.isPluginAvailable && C.isPluginAvailable("Billing"))) return null;
    if (billingApi) return billingApi;
    const B = C.Plugins.Billing;
    const err = e => { throw Object.assign(new Error(e && e.message || "billing"), { code: e && e.code }); };
    billingApi = {
      state: () => B.state().catch(err),
      restore: () => B.restore().catch(err),
      products: () => B.products().then(r => (r && r.list) || [], err),
      buy: id => B.buy({ id }).catch(err),
      manage: () => B.manage(),
      onChange: fn => { B.addListener("change", fn); },
    };
    return billingApi;
  };

  window.__blobUrl = id => urls.get(id) || "data:,";
  window.claude = {
    async use(name) {
      if (name === "db") { await open(); return dbApi; }
      if (name === "assets") { await open(); return assetsApi; }
      if (name === "downloads") return downloadsApi;
      throw fail("capability_disabled");
    },
  };
})();
