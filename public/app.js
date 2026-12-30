/* Talent & Crew — offline-first client.
   Every change is written to this device first (IndexedDB) and queued in an outbox.
   When the device is online the outbox is sent to /api/sync and newer records come back.
   Receipt photos are kept on the device and uploaded once their receipt has synced. */
(() => {
  "use strict";

  // Where this copy of the app is served: "/" for the public site, "/admin/" for the office.
  // Every server address below is relative to it.
  const ROOT = new URL(".", document.currentScript.src).pathname;
  let webNow = 0; // requests and applications from the website nobody has looked at yet
  const at = (p) => ROOT + String(p).replace(/^\//, "");

  // ---------- Small helpers ----------
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pad = (n) => String(n).padStart(2, "0");
  const isoDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const isoMonth = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const locale = "it-IT";
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join(""));
  const byName = (a, b) => (a.name || "").localeCompare(b.name || "", locale);

  const ICON = {
    pin: `<svg viewBox="0 0 24 24"><path d="M12 21s-6.5-5.8-6.5-11A6.5 6.5 0 0 1 18.5 10c0 5.2-6.5 11-6.5 11z"/><circle cx="12" cy="10" r="2.3"/></svg>`,
    clock: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>`,
    cam: `<svg viewBox="0 0 24 24"><path d="M4 8h3l1.6-2.5h6.8L17 8h3v11H4z"/><circle cx="12" cy="13.2" r="3.6"/></svg>`,
    card: `<svg viewBox="0 0 24 24"><rect x="3" y="6" width="18" height="12.5" rx="2"/><path d="M3 10h18M7 15h3"/></svg>`,
    doc: `<svg viewBox="0 0 24 24"><path d="M7 3.5h7l4 4v13H7z"/><path d="M14 3.5v4h4"/></svg>`,
    receipt: `<svg viewBox="0 0 24 24"><path d="M6 3.5h12v17l-2-1.4-2 1.4-2-1.4-2 1.4-2-1.4-2 1.4z"/><path d="M9 8.5h6M9 12h6M9 15.5h3.5"/></svg>`,
    plus: `<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>`,
    person: `<svg viewBox="0 0 24 24"><circle cx="12" cy="8" r="3.5"/><path d="M5 20c.7-3.6 3.4-5.6 7-5.6s6.3 2 7 5.6"/></svg>`,
  };

  // ---------- Local database (IndexedDB) ----------
  const idb = (() => {
    let opening;
    const open = () => opening ||= new Promise((res, rej) => {
      const r = indexedDB.open(ROOT === "/" ? "talent-crew" : "talent-crew" + ROOT.replace(/\/$/, ""), 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore("records", { keyPath: "key" });
        d.createObjectStore("outbox", { keyPath: "seq", autoIncrement: true });
        d.createObjectStore("photos", { keyPath: "id" });
        d.createObjectStore("meta", { keyPath: "k" });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    const req = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    const store = async (name, mode = "readonly") => (await open()).transaction(name, mode).objectStore(name);
    return {
      get: async (s, k) => req((await store(s)).get(k)),
      all: async (s) => req((await store(s)).getAll()),
      count: async (s) => req((await store(s)).count()),
      put: async (s, v) => req((await store(s, "readwrite")).put(v)),
      del: async (s, k) => req((await store(s, "readwrite")).delete(k)),
      // Several writes across stores in one transaction: all land or none do.
      batch: async (ops) => {
        const d = await open();
        const names = [...new Set(ops.map((o) => o.s))];
        if (!names.length) return;
        return new Promise((res, rej) => {
          const t = d.transaction(names, "readwrite");
          for (const o of ops) { const st = t.objectStore(o.s); o.del ? st.delete(o.key) : st.put(o.val); }
          t.oncomplete = () => res(); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
        });
      },
      wipe: async () => {
        const d = await open();
        return new Promise((res, rej) => {
          const t = d.transaction(["records", "outbox", "photos", "meta"], "readwrite");
          for (const n of ["records", "outbox", "photos", "meta"]) t.objectStore(n).clear();
          t.oncomplete = () => res(); t.onerror = () => rej(t.error);
        });
      },
    };
  })();
  const meta = { get: async (k) => (await idb.get("meta", k))?.v, set: (k, v) => idb.put("meta", { k, v }) };

  // ---------- State ----------
  const COLLS = ["people", "shifts", "payments", "receipts", "jobs", "places", "requests", "clients"];
  const state = { people: [], shifts: [], payments: [], receipts: [], jobs: [], places: [], requests: [], clients: [], settings: { currency: "EUR" } };
  const ui = { tab: "team", role: "all", q: "", hPerson: "", hMonth: isoMonth(), rStatus: "pending", rPerson: "", pPerson: "", rCat: "", qSel: new Set(), actPerson: "", actUser: "" };
  let me = null;
  let pendingKeys = new Set();        // records with changes not yet on the server
  let localPhotos = new Map();        // receipt id -> { url, uploaded }
  let sync = { busy: false, online: navigator.onLine, last: 0, error: null, authLost: false };
  const isAdmin = () => me?.role === "admin";
  const mine = (r) => isAdmin() || r.by === me?.id;

  // ---------- Me, approvals, categories ----------
  // The person on the board this login belongs to (an admin links it in Settings).
  const myPerson = () => (me?.personId ? state.people.find((p) => p.id === me.personId) || null : null);
  const staffMe = () => !isAdmin() && !!myPerson();
  // Staff see money (rates, hours, receipts, payments) only for themselves; the server sends nothing else.
  // Payment details (IBAN and the like): the office and the person themselves.
  const PAY_COORDS = ["payHolder", "iban", "payOther"];
  const ibanFmt = (s) => (s || "").replace(/\s+/g, "").toUpperCase().replace(/(.{4})(?=.)/g, "$1 ");
  function ibanOk(s) {
    const v = s.replace(/\s+/g, "").toUpperCase();
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(v)) return false;
    let m = 0;
    for (const ch of (v.slice(4) + v.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55))) m = (m * 10 + Number(ch)) % 97;
    return m === 1;
  }
  const hasCoords = (p) => !!p && PAY_COORDS.some((k) => (p[k] || "").trim());
  const coordsHtml = (p) => hasCoords(p) ? [p.payHolder ? `Intestato a <b>${esc(p.payHolder)}</b>` : "", p.iban ? `<span class="mono">${esc(ibanFmt(p.iban))}</span>` : "", p.payOther ? `<span class="pre">${esc(p.payOther)}</span>` : ""].filter(Boolean).join("<br>") : `<span class="muted">Non indicate</span>`;
  const canEditCoords = (pid) => isAdmin() || (!!me?.personId && pid === me.personId);
  const coordsBtn = (p, label) => canEditCoords(p.id) ? `<button class="btn quiet sm" type="button" data-act="coords" data-id="${p.id}">${label || (hasCoords(p) ? "Modifica" : "Aggiungi")}</button>` : "";
  // What the office wrote about how a job is paid (someone else is paid, the client pays directly…).
  const payNoteHtml = (j) => (isAdmin() && (j.payNote || "").trim() ? `<span class="jnote paynote"><b>Pagamenti:</b> ${esc(j.payNote.trim())}</span>` : "");
  const seesPay = (personId) => isAdmin() || (!!me?.personId && personId === me.personId);
  // Hours logged by staff wait for an admin; entries from before approvals existed count as approved.
  const approvalOf = (s) => s.approval || "approved";
  const counts = (s) => approvalOf(s) === "approved";
  const SHIFT_META = new Set(["id", "by", "createdAt", "updatedAt", "deleted", "approval", "approvalNote", "approvedBy", "approvedAt"]);
  function stable(v) {
    if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
    if (v && typeof v === "object") return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
    return JSON.stringify(v ?? null);
  }
  const shiftContent = (s) => stable(Object.fromEntries(Object.entries(s || {}).filter(([k]) => !SHIFT_META.has(k))));
  // Mirrors the server, so the right state shows while offline. The server has the final say.
  function withApproval(data) {
    const prev = data.id ? state.shifts.find((s) => s.id === data.id) : null;
    if (isAdmin()) return prev || data.approval ? data : { ...data, approval: "approved", approvedBy: me.id, approvedAt: Date.now() };
    if (!prev || shiftContent(prev) !== shiftContent(data)) return { ...data, approval: "pending", approvalNote: "", approvedBy: null, approvedAt: null };
    return { ...data, approval: prev.approval || "approved", approvalNote: prev.approvalNote || "", approvedBy: prev.approvedBy ?? null, approvedAt: prev.approvedAt ?? null };
  }
  const approvalPill = (s) => approvalOf(s) === "pending" ? `<span class="pill wait">In attesa di approvazione</span>`
    : approvalOf(s) === "rejected" ? `<span class="pill over">Rifiutato</span>` : "";
  const pendingShifts = () => state.shifts.filter((s) => approvalOf(s) === "pending" && state.people.some((p) => p.id === s.personId))
    .sort((a, b) => (a.date || "").localeCompare(b.date || "") || (a.createdAt || 0) - (b.createdAt || 0));
  const CATS = [["travel", "Viaggi"], ["meals", "Pasti"], ["wardrobe", "Guardaroba"], ["hair", "Trucco e parrucco"], ["equipment", "Attrezzatura"], ["other", "Altro"]];
  const catOf = (r) => (CATS.some(([k]) => k === r.category) ? r.category : "other");
  const catLabel = (k) => CATS.find(([c]) => c === k)?.[1] || "Altro";
  // Payment methods are stored as their original English option text; show them in Italian.
  const METHODS = [["Bank transfer", "Bonifico"], ["Cash", "Contanti"], ["Card", "Carta"], ["Other", "Altro"]];
  const methodLabel = (m) => METHODS.find(([k]) => k === m)?.[1] || m || "";
  const accountName = (id) => accounts?.find((a) => a.id === id)?.name || "";

  // The types the screens rely on. The server refuses anything else; this keeps an odd record that was
  // already saved from blanking the app, so it can still be seen, fixed or deleted. Mirrors validFields() on the server.
  const DAY_FIELDS = new Set(["date", "endDate", "reimbursedAt", "clientPaidAt", "archivedAt"]);
  const TEXT_FIELDS = new Set(["name", "role", "speciality", "phone", "location", "payType", ...PAY_COORDS, "personId", "jobId", "requestId", "userId",
    "job", "start", "end", "approval", "approvalNote", "method", "note", "category", "description", "status", "photoType",
    "client", "title", "call", "wrap", "notes", "payNote", "billing", "invoiceStatus", "clientPayMethod", "clientPayNote", "clientPays",
    "clientName", "contact", "reply", "company", "vat", "cf", "address", "zip", "city", "province", "country", "sdi", "pec", "email",
    "agencyName", "agencyAddress", "appServer"]);
  const isDayText = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
  function tidy(d) {
    for (const [k, v] of Object.entries(d)) {
      if (v === null || v === undefined || v === "") continue;
      if (DAY_FIELDS.has(k)) { if (!isDayText(v)) d[k] = ""; }
      else if (TEXT_FIELDS.has(k)) { if (typeof v !== "string") d[k] = typeof v === "object" ? "" : String(v); }
      else if (k === "currency") { if (!/^[A-Z]{3}$/.test(v)) d[k] = "EUR"; }
      else if (k === "people" || k === "receiptIds") d[k] = Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
      else if (k === "modelPay" || k === "crewPaid" || k === "crewInvoice") {
        d[k] = typeof v !== "object" || Array.isArray(v) ? {} : k === "modelPay" ? v : Object.fromEntries(Object.entries(v).filter(([, x]) => isDayText(x)));
      }
    }
    return d;
  }

  async function loadState() {
    const rows = await idb.all("records");
    for (const c of COLLS) state[c] = [];
    state.settings = { currency: "EUR" };
    for (const r of rows) {
      tidy(r.data);
      if (r.c === "settings") { if (r.id === "main" && !r.data.deleted) state.settings = { currency: "EUR", ...r.data }; continue; }
      if (state[r.c] && !r.data.deleted) state[r.c].push(r.data);
    }
    pendingKeys = new Set((await idb.all("outbox")).map((o) => o.c + "/" + o.id));
    const photos = await idb.all("photos");
    const keep = new Map();
    for (const p of photos) keep.set(p.id, { url: localPhotos.get(p.id)?.url || URL.createObjectURL(p.blob), uploaded: p.uploaded });
    for (const [id, v] of localPhotos) if (!keep.has(id)) URL.revokeObjectURL(v.url);
    localPhotos = keep;
  }

  // Save a record on this device, queue it for the server, redraw.
  async function save(c, data) {
    if (c === "shifts" && !data.deleted) data = withApproval(data);
    const now = Date.now();
    const rec = { ...data, id: data.id || uid(), updatedAt: now };
    if (!rec.createdAt) rec.createdAt = now;
    if (!rec.by) rec.by = me.id;
    await idb.batch([
      { s: "records", val: { key: c + "/" + rec.id, c, id: rec.id, data: rec } },
      { s: "outbox", val: { c, id: rec.id, data: rec } },
    ]);
    await loadState();
    render();
    kickSync();
    return rec;
  }
  const remove = (c, rec) => save(c, { ...rec, deleted: true });
  // Several records in one go (bulk approvals): one write, one redraw.
  async function saveMany(c, list) {
    const now = Date.now(), ops = [];
    for (let data of list) {
      if (c === "shifts" && !data.deleted) data = withApproval(data);
      const rec = { ...data, id: data.id || uid(), updatedAt: now, createdAt: data.createdAt || now, by: data.by || me.id };
      ops.push({ s: "records", val: { key: c + "/" + rec.id, c, id: rec.id, data: rec } }, { s: "outbox", val: { c, id: rec.id, data: rec } });
    }
    await idb.batch(ops);
    await loadState(); render(); kickSync();
  }

  // ---------- Server ----------
  async function api(path, { method = "POST", body, blob } = {}) {
    const headers = { "x-tc": "1" };
    if (blob) headers["content-type"] = blob.type;
    else if (body !== undefined) headers["content-type"] = "application/json";
    const r = await fetch(at(path), { method, headers, credentials: "same-origin", body: blob || (body !== undefined ? JSON.stringify(body) : undefined) });
    let j = null;
    try { j = await r.json(); } catch { /* empty */ }
    if (!r.ok) throw Object.assign(new Error(j?.error || "Richiesta non riuscita"), { status: r.status, msg: j?.error });
    return j;
  }

  let syncTimer = null;
  function kickSync(delay = 400) { clearTimeout(syncTimer); syncTimer = setTimeout(runSync, delay); }

  let syncAgain = false;
  async function runSync() {
    if (!me || sync.authLost || usesPortal(me)) return;
    if (sync.busy) { syncAgain = true; return; }
    sync.busy = true; syncAgain = false; paintSync();
    try {
      let loops = 0;
      do {
        syncAgain = false;
        const outbox = await idb.all("outbox");
        const sent = outbox.slice(0, 300);
        const since = (await meta.get("rev")) || 0;
        const res = await api("/api/sync", { body: { since, changes: sent.map((o) => ({ c: o.c, id: o.id, data: o.data })) } });
        sync.online = true;
        const sentSeqs = new Set(sent.map((o) => o.seq));
        const after = await idb.all("outbox");
        const stillLocal = new Set(after.filter((o) => !sentSeqs.has(o.seq)).map((o) => o.c + "/" + o.id));
        const ops = sent.map((o) => ({ s: "outbox", del: true, key: o.seq }));
        for (const r of [...res.records, ...res.fixes]) {
          const key = r.c + "/" + r.id;
          if (stillLocal.has(key)) continue; // a newer local edit is waiting; it wins
          if (r.data === null) ops.push({ s: "records", del: true, key });
          else ops.push({ s: "records", val: { key, c: r.c, id: r.id, data: r.data } });
        }
        ops.push({ s: "meta", val: { k: "rev", v: res.rev } });
        await idb.batch(ops);
        if (res.me && me && res.me.id === me.id && stable(res.me) !== stable(me)) {
          // Linked to a different person: what this login may see changed, so fetch everything again.
          if (res.me.personId !== me.personId && res.me.role !== "admin") { await meta.set("rev", 0); syncAgain = true; }
          me = res.me; await meta.set("me", me); paintMe();
        }
        heardPortfolio(res);
        webNow = Number(res.web) || 0;
        if (res.denied) toast(res.denied === 1 ? "Una modifica non è consentita al tuo account ed è stata annullata." : `${res.denied} modifiche non sono consentite al tuo account e sono state annullate.`);
        if (res.more || after.length > sent.length) syncAgain = true;
        await loadState();
        render();
      } while (syncAgain && ++loops < 20);
      await uploadPhotos();
      sync.last = Date.now(); sync.error = null;
      await meta.set("lastSync", sync.last);
    } catch (e) {
      if (e.status === 401) { sync.authLost = true; }
      else if (e.status) { sync.error = e.msg || "Il server ha rifiutato la sincronizzazione."; }
      else { sync.online = false; }
    } finally {
      sync.busy = false; paintSync(); render();
    }
  }

  async function uploadPhotos() {
    const photos = await idb.all("photos");
    const waiting = new Set((await idb.all("outbox")).filter((o) => o.c === "receipts").map((o) => o.id));
    for (const p of photos) {
      if (p.uploaded) {
        // Keep a month of photos on the device for offline viewing, then let the server hold them.
        if (Date.now() - (p.savedAt || 0) > 30 * 864e5) await idb.del("photos", p.id);
        continue;
      }
      if (waiting.has(p.id)) continue;
      const rec = state.receipts.find((r) => r.id === p.id);
      if (!rec) { await idb.del("photos", p.id); continue; }
      try {
        await api("/api/photos/" + encodeURIComponent(p.id), { method: "PUT", blob: p.blob });
        await idb.put("photos", { ...p, uploaded: true });
      } catch (e) {
        if (e.status === 404 || e.status === 403 || e.status === 415 || e.status === 413) {
          await idb.put("photos", { ...p, uploaded: true, failed: e.msg || "rejected" });
          toast(`Impossibile salvare la foto di una ricevuta: ${e.msg || "rifiutata dal server"}`);
        } else throw e;
      }
    }
    // Pull the server's photo flags back down.
    const res = await api("/api/sync", { body: { since: (await meta.get("rev")) || 0, changes: [] } });
    if (res.records.length) {
      await idb.batch([...res.records.map((r) => ({ s: "records", val: { key: r.c + "/" + r.id, c: r.c, id: r.id, data: r.data } })), { s: "meta", val: { k: "rev", v: res.rev } }]);
    }
    await loadState();
  }

  // ---------- Formatting ----------
  let moneyFmt = null, moneyCur = null;
  function money(n) {
    const cur = state.settings.currency || "EUR";
    if (!moneyFmt || moneyCur !== cur) { moneyFmt = new Intl.NumberFormat(locale, { style: "currency", currency: cur }); moneyCur = cur; }
    return moneyFmt.format(round2(n));
  }
  const hrs = (n) => (Math.round((Number(n) || 0) * 100) / 100).toLocaleString(locale, { maximumFractionDigits: 2 }) + " h";
  const fmtDate = (s) => { if (!s || typeof s !== "string") return ""; const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString(locale, { day: "numeric", month: "short", year: "numeric" }); };
  const fmtShort = (s) => { if (!s || typeof s !== "string") return ""; const [y, m, d] = s.split("-").map(Number); return new Date(y, m - 1, d).toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" }); };
  function ago(ms) {
    if (!ms) return "";
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 60) return "adesso";
    if (s < 3600) return Math.floor(s / 60) + " min fa";
    if (s < 86400) return Math.floor(s / 3600) + " h fa";
    const d = Math.floor(s / 86400);
    if (d < 7) return d === 1 ? "ieri" : d + " giorni fa";
    return new Date(ms).toLocaleDateString(locale, { day: "numeric", month: "short" });
  }
  const personName = (id) => state.people.find((p) => p.id === id)?.name || "Persona rimossa";
  const roleLabel = (r) => (r === "technician" ? "Tecnico" : "Modello/a");
  const unsyncedTag = (c, id) => (pendingKeys.has(c + "/" + id) ? `<span class="unsynced">Su questo dispositivo</span>` : "");

  function toast(msg) {
    const t = $("#toast"); t.textContent = msg; t.hidden = false;
    clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 3200);
  }
  const showErr = (el, msg) => { el.textContent = msg || ""; el.hidden = !msg; };

  // ---------- Money ----------
  function balances() {
    const map = new Map();
    for (const p of state.people) map.set(p.id, { earned: 0, paid: 0, rec: 0, recN: 0, hMonth: 0, hAll: 0, hPend: 0, nPend: 0 });
    const m = isoMonth();
    for (const s of state.shifts) {
      const b = map.get(s.personId); if (!b) continue;
      if (!counts(s)) { if (approvalOf(s) === "pending") { b.hPend += Number(s.hours) || 0; b.nPend++; } continue; }
      const h = Number(s.hours) || 0;
      b.earned += shiftPay(s).amount; b.hAll += h;
      if ((s.date || "").startsWith(m)) b.hMonth += h;
    }
    for (const f of earnedFees()) { const b = map.get(f.pid); if (b) b.earned += f.amount; }
    for (const p of allPayments()) { const b = map.get(p.personId); if (b) b.paid += Number(p.amount) || 0; }
    for (const r of state.receipts) { const b = map.get(r.personId); if (b && r.status !== "reimbursed") { b.rec += Number(r.amount) || 0; b.recN++; } }
    for (const b of map.values()) { b.wageDue = round2(b.earned - b.paid); b.owed = round2(b.wageDue + b.rec); }
    return map;
  }
  const statusPill = (b) => b.owed > 0.004 ? `<span class="pill owed">Da pagare</span>` : b.owed < -0.004 ? `<span class="pill over">Pagato in eccesso</span>` : `<span class="pill paid">In regola</span>`;

  // ---------- Pay rules ----------
  // Terms are set per person by an admin and copied onto every shift when it's logged
  // (like the old `rate` snapshot), so changing someone's rate never rewrites history.
  // Missing fields mean hourly with no overtime: old shifts still pay hours × rate.
  const posNum = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  function payTerms(x) {
    x = x || {};
    const day = x.payType === "day";
    return {
      payType: day ? "day" : "hourly", rate: Number(x.rate) || 0,
      dayRate: day ? posNum(x.dayRate) : 0, halfDayRate: day ? posNum(x.halfDayRate) : 0, halfDayUnder: day ? posNum(x.halfDayUnder) : 0,
      otAfter: posNum(x.otAfter), otMult: posNum(x.otMult) || 1,
    };
  }
  // Pure: hours + terms -> pay. Overtime hours (past otAfter in one shift) are paid at rate × otMult,
  // on top of the day rate for day-rate people. A half-day rate applies to shifts under halfDayUnder hours.
  function payCalc(hours, t) {
    const h = Number(hours) || 0;
    if (t.payType === "job") return { amount: 0, regularHours: h, overtimeHours: 0, basis: "job" };
    const ot = t.otAfter > 0 && h > t.otAfter ? h - t.otAfter : 0;
    const reg = h - ot, otPay = ot * t.rate * t.otMult;
    if (t.payType === "day") {
      const half = t.halfDayRate > 0 && t.halfDayUnder > 0 && h < t.halfDayUnder;
      return { amount: (half ? t.halfDayRate : t.dayRate) + otPay, regularHours: reg, overtimeHours: ot, basis: half ? "half-day" : "day" };
    }
    return { amount: reg * t.rate + otPay, regularHours: reg, overtimeHours: ot, basis: "hourly" };
  }
  // Models are paid per job: the fee agreed for each booked model is on the job (modelPay), not on
  // the person. It is earned when the job ends and covers every hour they log on that job.
  // Technicians are paid by the terms above, and so are hours models logged before job fees existed.
  const JOB_TERMS = { ...payTerms(), payType: "job" };
  const isModel = (p) => !!p && p.role !== "technician";
  const personTerms = (p) => (isModel(p) ? JOB_TERMS : payTerms(p));
  // A booked person's fee for a job, or null when none has been entered.
  function jobFee(j, pid) {
    const v = j?.modelPay?.[pid];
    return v == null || v === "" || !(j.people || []).includes(pid) ? null : Number(v) || 0;
  }
  // "I modelli li paga: il cliente" on the job: the fee goes from the customer straight to the model,
  // so it's neither something the agency owes nor one of its costs.
  const paidByClient = (j, pid) => j?.clientPays === "models" && (j.people || []).includes(pid) && isModel(state.people.find((p) => p.id === pid));
  // Fees the agency owes so far (job over, or on its last day), dated on the job's last day.
  function earnedFees(pid) {
    const out = [], today = isoDay();
    for (const j of state.jobs) {
      const date = jobEnd(j);
      if (!j.modelPay || !date || date > today) continue;
      for (const id of pid ? [pid] : crewOf(j)) { const amount = paidByClient(j, id) ? 0 : jobFee(j, id); if (amount) out.push({ j, pid: id, date, amount }); }
    }
    return out;
  }
  // "Già pagato" on a job: paid some other way, with no payment recorded on the job. What those ticks stand
  // for, written as payments. They're worked out here and never stored, so the balance, statements and totals
  // always agree with the job, and unticking takes them away. A recorded payment that isn't tied to a job (or
  // that was more than its job) may be the one the office had in mind: it's used up first, so nothing counts twice.
  function markedPaid(only) {
    const ticks = new Map(); // person -> [{ j, date }]
    for (const j of state.jobs) for (const [pid, date] of Object.entries(j.crewPaid || {})) {
      if (!date || (only && pid !== only)) continue;
      if (!ticks.has(pid)) ticks.set(pid, []);
      ticks.get(pid).push({ j, date });
    }
    if (!ticks.size) return [];
    const jobs = new Map(state.jobs.map((j) => [j.id, j])), earned = new Map(), paid = new Map(), free = new Map(), today = isoDay(), out = [];
    const add = (m, k, v) => m.set(k, (m.get(k) || 0) + v);
    for (const s of state.shifts) {
      if (!ticks.has(s.personId) || !counts(s)) continue;
      const v = shiftPay(s).amount;
      if (jobs.has(s.jobId)) add(earned, s.personId + " " + s.jobId, v); else add(free, s.personId, -v); // hours on no job are paid by the untied payments
    }
    for (const f of earnedFees(only)) if (ticks.has(f.pid)) add(earned, f.pid + " " + f.j.id, f.amount);
    for (const p of state.payments) {
      if (!ticks.has(p.personId)) continue;
      const v = Number(p.amount) || 0;
      if (jobs.has(p.jobId)) add(paid, p.personId + " " + p.jobId, v); else add(free, p.personId, v);
    }
    for (const [k, v] of paid) {
      const [pid, jid] = k.split(" "), over = v - (earned.get(k) || 0);
      if (over > 0 && jobEnd(jobs.get(jid)) <= today) add(free, pid, over); // before its end it's an advance on that job
    }
    for (const [pid, list] of ticks) {
      let left = Math.max(0, free.get(pid) || 0);
      for (const { j, date } of list.sort((a, b) => a.date.localeCompare(b.date))) {
        const k = pid + " " + j.id, gap = (earned.get(k) || 0) - (paid.get(k) || 0);
        if (gap < 0.005) continue;
        const used = Math.min(left, gap), amount = round2(gap - used);
        left -= used;
        if (amount > 0) out.push({ id: "", marked: true, personId: pid, jobId: j.id, date, amount, method: "Già pagato", note: jobLabel(j) });
      }
    }
    return out;
  }
  // Everything paid, to one person or to all: the recorded payments and the ones ticked on a job.
  const allPayments = (pid) => [...state.payments.filter((p) => !pid || p.personId === pid), ...markedPaid(pid)];
  // The terms a shift is paid under: its own snapshot (the server stops staff choosing them),
  // unless a job fee covers it or it's a model's shift with no rate of its own.
  function shiftTerms(s) {
    const j = s.jobId && state.jobs.find((x) => x.id === s.jobId);
    if (j && (jobFee(j, s.personId) !== null || paidByClient(j, s.personId))) return JOB_TERMS;
    const t = payTerms(s);
    return !t.rate && !t.dayRate && isModel(state.people.find((p) => p.id === s.personId)) ? JOB_TERMS : t;
  }
  // The one place a shift's earnings come from: { amount, regularHours, overtimeHours, basis }.
  const shiftPay = (s) => payCalc(s.hours, shiftTerms(s));
  // Which shifts count towards pay (hook for an approval filter).
  const countsForPay = (s) => counts(s); // only approved hours are paid
  const fmtMult = (m) => (Math.round(m * 100) / 100).toLocaleString(locale) + "×";
  function termsText(t) {
    if (t.payType === "job") return "Compenso per lavoro";
    const parts = t.payType === "day"
      ? [`${money(t.dayRate)} al giorno`, ...(t.halfDayRate && t.halfDayUnder ? [`${money(t.halfDayRate)} mezza giornata sotto le ${hrs(t.halfDayUnder)}`] : [])]
      : [`${money(t.rate)} / h`];
    if (t.otAfter) parts.push(`straordinario oltre ${hrs(t.otAfter)} a ${fmtMult(t.otMult)}${t.payType === "day" ? ` di ${money(t.rate)} / h` : ""}`);
    return parts.join(" · ");
  }
  // "8 h × €25.00 + 2 h straordinario × €25.00 × 1.5 = €275.00", "Day rate €400.00", …
  function payExplain(hours, t, total = true) {
    if (t.payType === "job") return "Pagato con il compenso del lavoro";
    const p = payCalc(hours, t);
    const ot = p.overtimeHours ? ` + ${hrs(p.overtimeHours)} straordinario × ${money(t.rate)} × ${(Math.round(t.otMult * 100) / 100).toLocaleString(locale)}` : "";
    if (t.payType === "day") {
      const base = p.basis === "half-day" ? `Mezza giornata (sotto le ${hrs(t.halfDayUnder)}) ${money(t.halfDayRate)}` : `Tariffa giornaliera ${money(t.dayRate)}`;
      return base + ot + (ot && total ? ` = ${money(p.amount)}` : "");
    }
    return `${hrs(p.regularHours)} × ${money(t.rate)}${ot}${total ? ` = ${money(p.amount)}` : ""}`;
  }
  const otSub = (s) => { const o = shiftPay(s).overtimeHours; return o ? `<span class="sub">${hrs(o)} straordinario</span>` : ""; };
  const rateCell = (t) => (t.payType === "job" ? `<span class="muted">a lavoro</span>` : t.payType === "day" ? `${money(t.dayRate)}<span class="sub">al giorno</span>` : money(t.rate));

  // ---------- Rendering ----------
  function render() {
    if (!me) return;
    if (location.hash === "#portfolio" && ui.tab !== "portfolio" && hasPortfolio()) return route(); // opened from a link before the first sync
    if (!location.hash.slice(1) && ((ui.tab === "team" && staffMe()) || (ui.tab !== "calendar" && isAdmin()))) return route(); // the first sync just linked this login
    const bal = balances();
    const recOpen = state.receipts.filter((r) => r.status !== "reimbursed" && bal.has(r.personId));
    const navReq = $("#nav-req"), nReq = isAdmin() ? openRequests().length : 0; navReq.textContent = nReq; navReq.hidden = !nReq;
    const navRec = $("#nav-rec"); navRec.textContent = recOpen.length; navRec.hidden = !recOpen.length;
    const waiting = isAdmin() ? pendingShifts().length : 0;
    const navHrs = $("#nav-hrs"); navHrs.textContent = waiting; navHrs.hidden = !waiting; navHrs.title = `${waiting} in attesa di approvazione`;
    const toCheck = isAdmin() ? Number(pfNow) || 0 : 0;
    const navPf = $("#nav-pf"); navPf.textContent = toCheck; navPf.hidden = !toCheck; navPf.title = `${toCheck} portfolio da controllare`;
    for (const b of $$(".web-link .count")) { b.textContent = webNow; b.hidden = !webNow; b.title = `${webNow} novità dal sito`; }
    $$(".admin").forEach((el) => (el.hidden = !isAdmin()));
    $$(".staff-only").forEach((el) => (el.hidden = isAdmin()));
    paintNav();
    fillFilters();
    if (ui.tab === "team") renderTeam(bal, recOpen);
    if (ui.tab === "me") renderMe(bal);
    if (ui.tab === "hours") { renderQueue(); renderHours(); }
    if (ui.tab === "receipts") renderReceipts();
    if (ui.tab === "payments") renderPayments();
    if (ui.tab === "jobs") renderLavori();
    if (ui.tab === "agency") renderAgency(bal);
    if (ui.tab === "settings") renderSettings();
    renderJobsHook(); // jobs view + open job sheet
    if ($("#d-detail").open && detailId) renderDetail(detailId);
    if ($("#d-statement").open) renderStatement();
    paintSync();
  }

  function empty(title, text, act, label) {
    return `<div class="empty"><h3>${esc(title)}</h3><p>${esc(text)}</p>${act ? `<button class="btn primary" type="button" data-act="${act}">${esc(label)}</button>` : ""}</div>`;
  }

  function renderTeam(bal, recOpen) {
    let owed = 0, earnedMonth = 0, hMonth = 0, onJob = 0;
    const m = isoMonth();
    for (const b of bal.values()) { if (b.owed > 0) owed += b.owed; hMonth += b.hMonth; }
    for (const s of state.shifts) if ((s.date || "").startsWith(m) && bal.has(s.personId) && counts(s)) earnedMonth += shiftPay(s).amount;
    for (const f of earnedFees()) if (f.date.startsWith(m)) earnedMonth += f.amount;
    const today = isoDay();
    for (const p of state.people) if (p.location && p.locationAt && isoDay(new Date(p.locationAt)) === today) onJob++;
    const owedPeople = [...bal.values()].filter((b) => b.owed > 0.004).length;
    const recSum = recOpen.reduce((a, r) => a + (Number(r.amount) || 0), 0);
    $("#summary").hidden = !isAdmin();
    $("#summary").innerHTML = !isAdmin() ? "" : `
      <div><span class="eyebrow">Da pagare alla squadra</span><span class="big ${owed > 0.004 ? "" : "zero"}">${money(owed)}</span><span class="note">${owedPeople ? (owedPeople === 1 ? "1 persona attende il pagamento" : `${owedPeople} persone attendono il pagamento`) : "Tutti in regola"}</span></div>
      <div><span class="eyebrow">Ore</span><span class="mid">${hrs(hMonth)}</span><span class="note">${money(earnedMonth)} a ${new Date().toLocaleDateString(locale, { month: "long" })}</span></div>
      <div><span class="eyebrow">Ricevute</span><span class="mid">${money(recSum)}</span><span class="note">${recOpen.length} da rimborsare</span></div>
      <div><span class="eyebrow">Posizione segnalata</span><span class="mid">${onJob}<span class="muted">/${state.people.length}</span></span><span class="note">oggi${bookedTodayNote()}</span></div>`;
    const waiting = isAdmin() ? pendingShifts() : [];
    $("#queue-strip").innerHTML = waiting.length ? `<a class="queue-strip" href="#hours">${ICON.clock}<span><b>${waiting.length === 1 ? "1 voce in attesa" : `${waiting.length} voci in attesa`} di approvazione</b> · <span class="mono">${hrs(waiting.reduce((a, s) => a + (Number(s.hours) || 0), 0))}</span> registrate dai collaboratori</span><span class="go">Controlla</span></a>` : "";
    const toCheck = isAdmin() ? Number(pfNow) || 0 : 0;
    if (toCheck) $("#queue-strip").innerHTML += `<a class="queue-strip" href="#portfolio">${ICON.cam}<span><b>${toCheck} portfolio</b> da controllare prima che ${toCheck === 1 ? "vada" : "vadano"} sul sito</span><span class="go">Controlla</span></a>`;

    const el = $("#board");
    if (!state.people.length) {
      el.innerHTML = isAdmin()
        ? empty("Ancora nessuno nella squadra", "Aggiungi i modelli e i tecnici (i tecnici con la loro tariffa; il compenso dei modelli si indica su ogni lavoro). Poi la squadra potrà registrare le ore, segnalare la propria posizione e fotografare le ricevute.", "add-person", "Aggiungi la prima persona")
        : empty("Ancora nessuno nella squadra", "Un amministratore deve aggiungere la squadra prima che si possano registrare ore e ricevute.");
      return;
    }
    const q = ui.q.trim().toLowerCase();
    let list = state.people.slice().sort(byName);
    if (ui.role === "model" || ui.role === "technician") list = list.filter((p) => (p.role || "model") === ui.role);
    if (ui.role === "owed") list = list.filter((p) => (bal.get(p.id)?.owed || 0) > 0.004);
    if (q) list = list.filter((p) => [p.name, p.location, p.speciality].some((v) => (v || "").toLowerCase().includes(q)));
    if (!list.length) { el.innerHTML = empty("Nessun risultato", "Prova un altro filtro o un'altra ricerca."); return; }
    el.innerHTML = `<div class="board">${list.map((p) => {
      const b = bal.get(p.id);
      const live = p.location && p.locationAt && Date.now() - p.locationAt < 12 * 3600e3;
      return `<article class="comp">
        <div class="comp-top">
          <div class="comp-id">
            <div>
              <button class="comp-name" type="button" data-act="detail" data-id="${p.id}">${esc(p.name)}</button>
              <div class="comp-role"><span class="tag ${p.role === "technician" ? "technician" : "model"}">${roleLabel(p.role)}</span>${p.speciality ? `<span>${esc(p.speciality)}</span>` : ""}${unsyncedTag("people", p.id)}</div>
            </div>
            ${seesPay(p.id) ? statusPill(b) : ""}
          </div>
          <div class="where ${live ? "live" : ""}">${ICON.pin}
            <div class="txt">${p.location ? `<div class="loc">${esc(p.location)}</div><div class="ago">Aggiornata ${ago(p.locationAt)}</div>` : `<div class="loc unknown">Posizione sconosciuta</div>`}</div>
            <button class="btn quiet sm" type="button" data-act="loc" data-id="${p.id}">Aggiorna</button>
          </div>
          ${bookingLine(p.id)}
        </div>
        ${seesPay(p.id) ? `<div class="figs">
          <div><span class="k">Questo mese</span><span class="v ${b.hMonth ? "" : "zero"}">${hrs(b.hMonth)}</span>${b.hPend ? `<span class="pend">+${hrs(b.hPend)} in attesa</span>` : ""}</div>
          <div><span class="k">Ricevute</span><span class="v ${b.rec ? "" : "zero"}">${money(b.rec)}</span></div>
          <div><span class="k">Da pagare</span><span class="v ${b.owed > 0.004 ? "owed" : "zero"}">${money(b.owed)}</span></div>
        </div>` : ""}
        <div class="comp-acts">
          <button class="btn sm" type="button" data-act="add-shift" data-id="${p.id}">${ICON.clock}Ore</button>
          <button class="btn sm" type="button" data-act="add-receipt" data-id="${p.id}">${ICON.cam}Ricevuta</button>
          ${isAdmin() ? `<button class="btn sm" type="button" data-act="add-payment" data-id="${p.id}" ${b.owed > 0.004 ? "" : "disabled"}>${ICON.card}Paga</button>
          <button class="btn quiet sm end" type="button" data-act="edit-person" data-id="${p.id}">Modifica</button>` : ""}
        </div>
      </article>`;
    }).join("")}</div>`;
  }

  function fillFilters() {
    const people = state.people.slice().sort(byName);
    const opts = `<option value="">Tutti</option>` + people.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join("");
    for (const [sel, key] of [["#h-person", "hPerson"], ["#r-person", "rPerson"], ["#p-person", "pPerson"]]) {
      const el = $(sel);
      if (el.dataset.sig !== opts) { el.innerHTML = opts; el.dataset.sig = opts; }
      if (ui[key] && !people.some((p) => p.id === ui[key])) ui[key] = "";
      el.value = ui[key];
    }
    fillMonths($("#h-month"), ui.hMonth, true);
    const cat = $("#r-cat");
    if (!cat.options.length) cat.innerHTML = `<option value="">Tutte le categorie</option>` + CATS.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("");
    cat.value = ui.rCat;
  }

  // Month choice in Italian whatever the browser's language: from the earliest record to three months ahead.
  function fillMonths(el, value, withAll) {
    const dates = [...state.shifts, ...state.receipts, ...state.payments, ...state.jobs].map((x) => (x.date || "").slice(0, 7)).filter((m) => /^\d{4}-\d{2}$/.test(m));
    const now = new Date(), last = isoMonth(new Date(now.getFullYear(), now.getMonth() + 3, 1));
    let first = [isoMonth(new Date(now.getFullYear(), now.getMonth() - 12, 1)), value || last, ...dates].sort()[0];
    const opts = [];
    for (let [y, m] = first.split("-").map(Number); ; m++) { if (m > 12) { m = 1; y++; } const k = `${y}-${pad(m)}`; if (k > last && k > (value || "")) break; opts.push(k); if (opts.length > 240) break; }
    const label = (k) => { const t = new Date(k + "-01T12:00").toLocaleDateString(locale, { month: "long", year: "numeric" }); return t[0].toUpperCase() + t.slice(1); };
    const html = (withAll ? `<option value="">Tutti i mesi</option>` : "") + opts.reverse().map((k) => `<option value="${k}">${label(k)}</option>`).join("");
    if (el.dataset.sig !== html) { el.innerHTML = html; el.dataset.sig = html; }
    el.value = value || "";
  }

  const shiftsShown = () => state.shifts
    .filter((s) => (!ui.hPerson || s.personId === ui.hPerson) && (!ui.hMonth || (s.date || "").startsWith(ui.hMonth)))
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.createdAt || 0) - (a.createdAt || 0));

  function renderHours() {
    const el = $("#hours");
    const rows = shiftsShown();
    if (!rows.length) {
      el.innerHTML = state.people.length
        ? empty(ui.hMonth ? "Nessuna ora registrata questo mese" : "Ancora nessuna ora registrata", "Registra convocazione e fine, o solo le ore. Funziona anche senza campo e si sincronizza quando torni online.", "add-shift", "Registra ore")
        : empty("Prima aggiungi le persone", isAdmin() ? "Le ore si registrano a nome di qualcuno della squadra." : "Prima un amministratore deve aggiungere la squadra.", isAdmin() ? "add-person" : null, "Aggiungi persona");
      return;
    }
    let th = 0, tv = 0, hWait = 0;
    for (const s of rows) { if (!counts(s)) { if (approvalOf(s) === "pending") hWait += Number(s.hours) || 0; continue; } th += Number(s.hours) || 0; tv += shiftPay(s).amount; }
    const period = ui.hMonth ? new Date(ui.hMonth + "-01T12:00").toLocaleDateString(locale, { month: "long", year: "numeric" }) : "sempre";
    el.innerHTML = `<div class="tablebox hours-table"><table>
      <thead><tr><th>Data</th><th>Persona</th><th>Lavoro · posizione</th><th class="n">Convocazione–fine</th><th class="n">Ore</th><th class="n">Tariffa</th><th class="n">Guadagnato</th><th></th></tr></thead>
      <tbody>${rows.map((s) => `<tr>
        <td>${fmtShort(s.date)}${unsyncedTag("shifts", s.id) ? `<span class="sub">${unsyncedTag("shifts", s.id)}</span>` : ""}${approvalPill(s) ? `<span class="sub">${approvalPill(s)}</span>` : ""}${approvalOf(s) === "rejected" && s.approvalNote ? `<span class="sub">“${esc(s.approvalNote)}”</span>` : ""}</td>
        <td class="who">${esc(personName(s.personId))}</td>
        <td>${esc(s.job || "—")}${s.location ? `<span class="sub">${esc(s.location)}</span>` : ""}</td>
        <td class="n">${s.start && s.end ? `${esc(s.start)}–${esc(s.end)}` : `<span class="muted">—</span>`}</td>
        <td class="n">${hrs(s.hours)}${otSub(s)}</td>
        <td class="n">${rateCell(shiftTerms(s))}</td>
        <td class="n">${money(shiftPay(s).amount)}</td>
        <td class="n">${mine(s) ? `<button class="btn quiet sm" type="button" data-act="edit-shift" data-id="${s.id}">Modifica</button>` : ""}</td>
      </tr>`).join("")}</tbody>
      <tfoot><tr><td colspan="4">${rows.length === 1 ? "1 voce" : `${rows.length} voci`} · ${esc(period)}${hWait ? ` · <span class="muted">+ ${hrs(hWait)} in attesa di approvazione</span>` : ""}</td><td class="n">${hrs(th)}</td><td></td><td class="n">${money(tv)}</td><td></td></tr></tfoot>
    </table></div>
    <div class="list">${rows.map((s) => `<button class="list-row" type="button" ${mine(s) ? `data-act="edit-shift" data-id="${s.id}"` : ""}>
        <span class="a">${esc(personName(s.personId))}</span><span class="b">${hrs(s.hours)}</span>
        <span class="c">${fmtShort(s.date)}${s.job ? " · " + esc(s.job) : ""}${s.location ? " · " + esc(s.location) : ""} ${unsyncedTag("shifts", s.id)}${approvalPill(s) ? ` ${approvalPill(s)}` : ""}</span><span class="d">${money(shiftPay(s).amount)}</span>
      </button>`).join("")}
      <div class="list-foot"><span>${hrs(th)}${hWait ? `<small>+ ${hrs(hWait)} in attesa</small>` : ""}</span><span>${money(tv)}</span></div>
    </div>`;
  }

  const receiptsShown = () => state.receipts
    .filter((r) => (ui.rStatus === "all" || (ui.rStatus === "reimbursed" ? r.status === "reimbursed" : r.status !== "reimbursed")) && (!ui.rPerson || r.personId === ui.rPerson) && (!ui.rCat || catOf(r) === ui.rCat))
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.createdAt || 0) - (a.createdAt || 0));

  function photoSrc(r) {
    const local = localPhotos.get(r.id);
    if (local) return local.url;
    if (r.photoUploaded) return at("/api/photos/" + encodeURIComponent(r.id));
    return null;
  }
  function shot(r) {
    const local = localPhotos.get(r.id);
    const waiting = local && !local.uploaded ? `<span class="pill wait flag">Foto non ancora caricata</span>` : "";
    if (!r.hasPhoto) return `<span class="ph">${ICON.receipt}Nessuna foto</span>`;
    if (r.photoType === "application/pdf") return `<span class="ph">${ICON.doc}Ricevuta PDF</span>${waiting}`;
    const src = photoSrc(r);
    if (!src) return `<span class="ph">${ICON.cam}Foto su un altro telefono, non ancora caricata</span>`;
    return `<img src="${esc(src)}" alt="Ricevuta: ${esc(r.description || "foto")}" loading="lazy">${waiting}`;
  }

  function renderReceipts() {
    const el = $("#receipts");
    const rows = receiptsShown();
    if (!rows.length) {
      el.innerHTML = ui.rStatus === "pending"
        ? empty("Niente da rimborsare", "Quando qualcuno paga un taxi, un pasto o del materiale per un lavoro, fotografa qui la ricevuta. Viene aggiunta a quanto gli è dovuto.", state.people.length ? "add-receipt" : null, "Fotografa una ricevuta")
        : empty("Nessuna ricevuta qui", "Le ricevute compaiono qui una volta aggiunte.");
      return;
    }
    const total = rows.reduce((a, r) => a + (Number(r.amount) || 0), 0);
    const byCat = new Map();
    for (const r of rows) byCat.set(catOf(r), (byCat.get(catOf(r)) || 0) + (Number(r.amount) || 0));
    el.innerHTML = `<p class="totals-line">${rows.length} ${rows.length === 1 ? "ricevuta" : "ricevute"} · <span class="mono">${money(total)}</span></p>
      ${byCat.size > 1 || ui.rCat ? `<div class="cat-totals" aria-label="Totali per categoria">${CATS.filter(([k]) => byCat.has(k)).map(([k, l]) => `<span class="cat-total"><span class="cat c-${k}">${esc(l)}</span><span class="mono">${money(byCat.get(k))}</span></span>`).join("")}</div>` : ""}
      <div class="rgrid">${rows.map((r) => `<article class="receipt">
        <button class="shot" type="button" data-act="view-receipt" data-id="${r.id}" aria-label="Apri ricevuta">${shot(r)}</button>
        <div class="meta">
          <div class="amt"><b>${money(r.amount)}</b>${r.status === "reimbursed" ? `<span class="pill paid">Rimborsato</span>` : `<span class="pill owed">Da rimborsare</span>`}</div>
          <div class="what">${esc(r.description || "Nessuna descrizione")}</div>
          <div class="cat-line"><span class="cat c-${catOf(r)}">${esc(catLabel(catOf(r)))}</span></div>
          <div class="by">${[esc(personName(r.personId)), fmtShort(r.date)].filter(Boolean).join(" · ")} ${unsyncedTag("receipts", r.id)}</div>
        </div>
      </article>`).join("")}</div>`;
  }

  // Who still has to be paid, job by job: ready (the customer paid us and their fattura is in),
  // waiting for their fattura, or waiting for the customer.
  function toPayHtml() {
    if (!isAdmin()) return "";
    const all = [];
    for (const j of state.jobs) {
      if (j.archived) continue;
      const st = settle(j);
      for (const c of st.crew) if (!c.done && !c.idle && (!ui.pPerson || c.pid === ui.pPerson)) all.push({ j, c, clientPaid: st.clientPaid });
    }
    if (!all.length) return "";
    all.sort((a, b) => byStart(a.j, b.j) || personName(a.c.pid).localeCompare(personName(b.c.pid)));
    const sum = (xs) => money(round2(xs.reduce((t, x) => t + x.c.due, 0)));
    const row = (x) => `<li><span class="sp-who"><b>${esc(personName(x.c.pid))}</b><span>${fmtShort(x.j.date)} · ${esc(jobLabel(x.j))}</span></span>${fatBtn(x.j, x.c)}
      <span class="sp-state"><span class="pill ${x.clientPaid && x.c.fattura ? "owed" : "wait"}">${money(x.c.due)}</span></span>
      <span class="sp-acts">${feeBtn(x.j, x.c.pid)}<button class="btn sm ${x.clientPaid && x.c.fattura ? "primary" : ""}" type="button" data-act="job-pay" data-id="${x.j.id}" data-person="${x.c.pid}">${ICON.card}Paga</button></span></li>`;
    const group = (xs, title, sub, open = true) => !xs.length ? "" : `<details class="topay-g" ${open ? "open" : ""}><summary><b>${title}</b><span>${xs.length} · ${sum(xs)}</span><em>${sub}</em></summary><ul class="settle-people">${xs.map(row).join("")}</ul></details>`;
    const ready = all.filter((x) => x.clientPaid && x.c.fattura), noFat = all.filter((x) => x.clientPaid && !x.c.fattura), waiting = all.filter((x) => !x.clientPaid);
    return `<section class="topay">
      <div class="topay-h"><h2>Da pagare</h2><p>Chi va pagato per ogni lavoro non ancora archiviato.</p></div>
      ${group(ready, "Pronti da pagare", "Il cliente ci ha pagato e la fattura è arrivata.")}
      ${group(noFat, "Manca la fattura", "Il cliente ci ha pagato: aspettiamo la loro fattura.")}
      ${group(waiting, "In attesa del cliente", "Il cliente non ci ha ancora pagato.", !ready.length && !noFat.length)}
    </section>`;
  }

  function renderPayments() {
    const el = $("#payments");
    const rows = allPayments(ui.pPerson)
      .sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.createdAt || 0) - (a.createdAt || 0));
    const toPay = toPayHtml();
    if (!rows.length) {
      el.innerHTML = toPay + empty("Nessun pagamento registrato", "Registra ogni pagamento quando parte, così in Persone si vede chi è stato pagato e cosa resta da pagare.", isAdmin() && state.people.length ? "add-payment" : null, "Registra un pagamento");
      return;
    }
    let total = 0;
    const jobOf = (p) => (p.jobId && state.jobs.find((j) => j.id === p.jobId)) || null;
    // One ticked on a job is undone there.
    const undoBtn = (p) => (!isAdmin() ? "" : p.marked ? `<button class="btn quiet sm" type="button" data-act="job-open" data-id="${p.jobId}">Apri il lavoro</button>` : `<button class="btn quiet sm danger" type="button" data-act="del-payment" data-id="${p.id}">Elimina</button>`);
    const cards = rows.map((p) => {
      const rec = Number(p.receiptsAmount) || 0, t = (Number(p.amount) || 0) + rec, j = jobOf(p);
      const what = [methodLabel(p.method), p.note || (j ? jobLabel(j) : "")].filter(Boolean).map(esc).join(" · ");
      return `<div class="list-row">
        <span class="a">${esc(personName(p.personId))}</span><span class="b">${money(t)}</span>
        <span class="c">${fmtShort(p.date)} · ${what}${rec ? ` · di cui ricevute ${money(rec)}` : ""}${unsyncedTag("payments", p.id) ? ` ${unsyncedTag("payments", p.id)}` : ""}</span>
        <span class="d">${undoBtn(p)}</span>
      </div>`;
    }).join("");
    el.innerHTML = `${toPay}${toPay ? `<h2 class="paid-h">Pagamenti fatti</h2>` : ""}<div class="list">${cards}<div class="list-total"><span>${rows.length} ${rows.length === 1 ? "pagamento" : "pagamenti"}</span><b>${money(rows.reduce((a, p) => a + (Number(p.amount) || 0) + (Number(p.receiptsAmount) || 0), 0))}</b></div></div><div class="tablebox hours-table"><table>
      <thead><tr><th>Data</th><th>Pagato a</th><th>Metodo · nota</th><th class="n">Compensi</th><th class="n">Ricevute</th><th class="n">Totale</th><th></th></tr></thead>
      <tbody>${rows.map((p) => {
        const rec = Number(p.receiptsAmount) || 0, t = (Number(p.amount) || 0) + rec; total += t;
        const n = p.receiptIds?.length || 0;
        return `<tr>
          <td>${fmtShort(p.date)}${unsyncedTag("payments", p.id) ? `<span class="sub">${unsyncedTag("payments", p.id)}</span>` : ""}</td>
          <td class="who">${esc(personName(p.personId))}</td>
          <td>${esc(methodLabel(p.method))}${p.note ? `<span class="sub">${esc(p.note)}</span>` : ""}${p.jobId && state.jobs.some((j) => j.id === p.jobId) && jobLabel(state.jobs.find((j) => j.id === p.jobId)) !== p.note ? `<span class="sub">Per: ${esc(jobLabel(state.jobs.find((j) => j.id === p.jobId)))}</span>` : ""}</td>
          <td class="n">${money(p.amount)}</td>
          <td class="n">${rec ? `${money(rec)}<span class="sub">${n} ${n === 1 ? "ricevuta" : "ricevute"}</span>` : `<span class="muted">—</span>`}</td>
          <td class="n">${money(t)}</td>
          <td class="n">${undoBtn(p)}</td>
        </tr>`;
      }).join("")}</tbody>
      <tfoot><tr><td colspan="5">${rows.length} ${rows.length === 1 ? "pagamento" : "pagamenti"}</td><td class="n">${money(total)}</td><td></td></tr></tfoot>
    </table></div>`;
  }

  // ---------- Settings ----------
  let accounts = null, accountsErr = null;
  async function loadAccounts() {
    if (!isAdmin()) return;
    try { accounts = (await api("/api/users", { method: "GET" })).users; accountsErr = null; }
    catch (e) { accountsErr = e.status ? e.msg : "Connettiti a internet per gestire gli accessi."; }
    render();
  }
  // These panels are redrawn when their data arrives, but never over something typed and not saved yet.
  const keepTyping = (el) => el.addEventListener("input", () => { el.dataset.typed = "1"; });
  const canRedraw = (el) => !el.dataset.typed && !el.querySelector("input:focus, select:focus, textarea:focus");
  // The account all emails leave from. The password goes to the server and never comes back.
  let mailState = null, mailErr = "";
  const mailEl = document.createElement("section");
  mailEl.className = "panel wide"; mailEl.id = "mail-panel"; keepTyping(mailEl);
  const MAIL_HOSTS = [["Gmail o Google Workspace", "smtp.gmail.com", 465, "tls"], ["Microsoft 365", "smtp.office365.com", 587, "starttls"], ["Aruba", "smtps.aruba.it", 465, "tls"]];
  const NO_MAIL = `<p class="ag-miss">Manca l'account di posta da cui inviare: impostalo in «Account di posta», qui sopra. Intanto puoi già preparare il resto.</p>`;
  function paintMail() {
    delete mailEl.dataset.typed;
    const s = mailState;
    if (!s) { mailEl.innerHTML = `<h2>Account di posta</h2><p class="muted">${mailErr ? esc(mailErr) : "Caricamento…"}</p>`; return; }
    const known = MAIL_HOSTS.findIndex(([, h]) => h === s.host);
    mailEl.innerHTML = `<h2>Account di posta</h2>
      <p>Da qui partono tutte le email di Lumia: il promemoria all'ufficio, quelli ai clienti e le richieste di fattura.</p>
      ${s.lostPass ? `<p class="ag-miss">La password salvata non si legge più: scrivila di nuovo.</p>` : s.source === "app" ? `<p class="hint">Attivo: le email partono da ${esc(s.addr)}.</p>` : s.source === "server" ? `<p class="hint">In uso l'account impostato sul server (${esc(s.addr)}). Se ne salvi uno qui, si usa quello.</p>` : `<p class="ag-miss">Nessun account impostato: per ora Lumia non può inviare email.</p>`}
      <div class="grid2">
        <div class="field"><label for="mail-svc">Servizio</label><select id="mail-svc">${MAIL_HOSTS.map(([l], i) => `<option value="${i}" ${i === known ? "selected" : ""}>${l}</option>`).join("")}<option value="" ${known < 0 ? "selected" : ""}>Altro</option></select></div>
        <div class="field"><label for="mail-host">Server di posta (SMTP)</label><input id="mail-host" class="mono" maxlength="253" inputmode="url" autocapitalize="none" spellcheck="false" autocomplete="off" placeholder="smtp.esempio.it" value="${esc(s.host)}"></div>
        <div class="field"><label for="mail-sec">Connessione</label><select id="mail-sec"><option value="tls" ${s.security === "tls" ? "selected" : ""}>TLS / SSL (di solito porta 465)</option><option value="starttls" ${s.security === "starttls" ? "selected" : ""}>STARTTLS (di solito porta 587)</option></select></div>
        <div class="field"><label for="mail-port">Porta</label><input id="mail-port" class="mono" maxlength="5" inputmode="numeric" autocomplete="off" value="${esc(s.port)}"></div>
        <div class="field"><label for="mail-user">Nome utente</label><input id="mail-user" maxlength="200" autocapitalize="none" spellcheck="false" autocomplete="off" placeholder="di solito l'indirizzo email" value="${esc(s.user)}"></div>
        <div class="field"><label for="mail-pass">Password</label><input id="mail-pass" type="password" maxlength="300" autocomplete="new-password" placeholder="${s.source === "app" && s.hasPass && !s.lostPass ? "Già salvata" : ""}">${s.source === "app" && s.hasPass && !s.lostPass ? `<span class="hint">Lascia vuoto per non cambiarla.</span>` : ""}</div>
      </div>
      <p class="hint" id="mail-tip" ${known === 0 ? "" : "hidden"}>Con Gmail serve una «password per le app», da creare nell'account Google (con la verifica in due passaggi attiva): quella normale viene rifiutata.</p>
      <div class="grid2">
        <div class="field"><label for="mail-name">Nome del mittente</label><input id="mail-name" maxlength="80" autocomplete="off" placeholder="${esc(state.settings.agencyName || "Lumia")}" value="${esc(s.name)}"></div>
        <div class="field"><label for="mail-addr">Indirizzo del mittente</label><input id="mail-addr" maxlength="120" inputmode="email" autocapitalize="none" spellcheck="false" autocomplete="off" placeholder="ufficio@esempio.it" value="${esc(s.addr)}"></div>
        <div class="field"><label for="mail-reply">Le risposte arrivano a</label><input id="mail-reply" maxlength="120" inputmode="email" autocapitalize="none" spellcheck="false" autocomplete="off" placeholder="lo stesso indirizzo" value="${esc(s.replyTo)}"></div>
        <div class="field"><label for="mail-to">Manda la prova a</label><input id="mail-to" maxlength="120" inputmode="email" autocapitalize="none" spellcheck="false" autocomplete="off" value="${esc(remState?.to?.[0] || s.addr)}"></div>
      </div>
      <div class="err" id="mail-err" hidden></div>
      <div class="sheet-foot">${s.source === "app" ? `<button class="btn danger left" type="button" id="mail-remove">${s.server ? "Torna all'account del server" : "Rimuovi account"}</button>` : ""}<button class="btn" type="button" id="mail-test" ${s.ready ? "" : "disabled"}>Invia una prova</button><button class="btn primary" type="button" id="mail-save">Salva</button></div>`;
  }
  async function loadMail() {
    if (!isAdmin()) return;
    try { mailState = await api("/api/mail", { method: "GET" }); mailErr = ""; }
    catch (e) { mailErr = e.status ? e.msg : "Connettiti a internet per vedere l'account di posta."; }
    if (canRedraw(mailEl)) paintMail();
  }
  mailEl.addEventListener("change", (e) => {
    if (e.target.id === "mail-svc" && e.target.value !== "") { const [, h, p, sec] = MAIL_HOSTS[e.target.value]; $("#mail-host").value = h; $("#mail-port").value = p; $("#mail-sec").value = sec; }
    if (e.target.id === "mail-sec" && ["465", "587"].includes($("#mail-port").value.trim())) $("#mail-port").value = e.target.value === "tls" ? 465 : 587;
    if (e.target.id === "mail-svc" || e.target.id === "mail-host") {
      const i = MAIL_HOSTS.findIndex(([, h]) => h === $("#mail-host").value.trim().toLowerCase());
      $("#mail-svc").value = i < 0 ? "" : String(i); $("#mail-tip").hidden = i !== 0;
    }
    if (e.target.id === "mail-user" && !$("#mail-addr").value.trim() && EMAIL_OK(e.target.value.trim())) $("#mail-addr").value = e.target.value.trim();
  });
  const mailChanged = () => { loadReminders(); loadPayReminders(); loadBilling(); }; // they say which address they send from
  mailEl.addEventListener("click", async (e) => {
    const b = e.target.closest("button"); if (!b || b.disabled) return;
    const err = $("#mail-err"); showErr(err, "");
    if (b.id === "mail-save") {
      b.disabled = true;
      try {
        mailState = await api("/api/mail", { body: { host: $("#mail-host").value.trim(), port: Number($("#mail-port").value), security: $("#mail-sec").value, user: $("#mail-user").value.trim(), pass: $("#mail-pass").value, name: $("#mail-name").value.trim(), addr: $("#mail-addr").value.trim(), replyTo: $("#mail-reply").value.trim() } });
        paintMail(); mailChanged(); toast("Account salvato: ora invia una prova");
      } catch (x) { showErr(err, x.msg || "Connettiti a internet per salvare."); b.disabled = false; }
    }
    if (b.id === "mail-test") {
      b.disabled = true; b.textContent = "Invio…";
      try { const r = await api("/api/mail/test", { body: { to: $("#mail-to").value.trim() } }); toast(`Email di prova inviata a ${r.to}`); }
      catch (x) { showErr(err, x.msg || "Connettiti a internet per inviare la prova."); }
      finally { b.disabled = false; b.textContent = "Invia una prova"; }
    }
    if (b.id === "mail-remove") armed(b, "Conferma", async () => {
      try { mailState = await api("/api/mail/remove", { body: {} }); paintMail(); mailChanged(); toast(mailState.server ? "In uso l'account del server" : "Account rimosso"); }
      catch (x) { showErr(err, x.msg || "Connettiti a internet per rimuoverlo."); }
    });
  });
  // Subject and message of an email, with the words in braces the server fills in.
  const textFields = (id, s, subjectHint, messageHint) => `
        <div class="field"><label for="${id}-subject">Oggetto</label><input id="${id}-subject" maxlength="150" autocomplete="off" placeholder="${esc(subjectHint)}" value="${esc(s.subject || "")}"></div>
        <div class="field"><label for="${id}-message">Messaggio</label><textarea id="${id}-message" rows="4" maxlength="3000" placeholder="${esc(messageHint)}">${esc(s.message || "")}</textarea><span class="hint">Vuoto: quello standard. Puoi usare ${(s.vars || []).map((v) => `<code>{${esc(v)}}</code>`).join(" ")}: Lumia li sostituisce in ogni email.</span></div>`;

  // Weekly email to the office: who paid and who didn't (sent by the server).
  let remState = null, remErr = "";
  const remEl = document.createElement("section");
  remEl.className = "panel wide"; remEl.id = "rem-panel"; keepTyping(remEl);
  const WEEKDAYS = ["Lunedì", "Martedì", "Mercoledì", "Giovedì", "Venerdì", "Sabato", "Domenica"];
  function paintRem() {
    delete remEl.dataset.typed;
    const s = remState;
    if (!s) { remEl.innerHTML = `<h2>Promemoria settimanale via email</h2><p class="muted">${remErr ? esc(remErr) : "Caricamento…"}</p>`; return; }
    const last = !s.last ? "Non ancora inviato." : s.last.ok ? `Ultimo invio: ${fmtDate(s.last.day)}.` : `L'invio del ${fmtDate(s.last.day)} non è riuscito: ${esc(s.last.error || "errore sconosciuto")}`;
    remEl.innerHTML = `<h2>Promemoria settimanale via email</h2>
      <p>Una volta a settimana il server manda un riepilogo di chi ha pagato e chi no: i clienti con lavori conclusi ancora da incassare, i lavori senza importo e i pagamenti segnati negli ultimi 7 giorni.</p>
      ${s.mail ? `<p class="hint">Inviato da ${esc(s.from)}.</p>` : NO_MAIL}
      <label class="check"><input type="checkbox" id="rem-on" ${s.on ? "checked" : ""}><span>Invia il promemoria ogni settimana</span></label>
      <div class="field"><label for="rem-to">A questi indirizzi</label><input id="rem-to" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="ufficio@esempio.it, mario@esempio.it" value="${esc((s.to || []).join(", "))}"><span class="hint">Separati da una virgola, fino a 10.</span></div>
      <div class="grid2">
        <div class="field"><label for="rem-day">Giorno</label><select id="rem-day">${WEEKDAYS.map((d, i) => `<option value="${i + 1}" ${s.day === i + 1 ? "selected" : ""}>${d}</option>`).join("")}</select></div>
        <div class="field"><label for="rem-hour">Ora</label><select id="rem-hour">${Array.from({ length: 24 }, (_, h) => `<option value="${h}" ${s.hour === h ? "selected" : ""}>${pad(h)}:00</option>`).join("")}</select></div>
      </div>
      <details class="more" ${s.subject || s.message ? "open" : ""}><summary>Oggetto e messaggio</summary>
        ${textFields("rem", s, "Lumia · {totale} da incassare da {clienti}", "Es.: Ricordatevi di segnare chi ha già pagato.")}
      </details>
      <p class="hint" id="rem-last">${last}</p>
      <div class="err" id="rem-err" hidden></div>
      <div class="sheet-foot"><button class="btn" type="button" id="rem-test" ${s.mail && s.to?.length ? "" : "disabled"}>Invia una prova adesso</button><button class="btn primary" type="button" id="rem-save">Salva</button></div>`;
  }
  async function loadReminders() {
    if (!isAdmin()) return;
    try { remState = await api("/api/reminders", { method: "GET" }); remErr = ""; }
    catch (e) { remErr = e.status ? e.msg : "Connettiti a internet per vedere il promemoria via email."; }
    if (canRedraw(remEl)) paintRem();
  }
  remEl.addEventListener("click", async (e) => {
    const b = e.target.closest("button"); if (!b || b.disabled) return;
    const err = $("#rem-err"); showErr(err, "");
    if (b.id === "rem-save") {
      const to = $("#rem-to").value.split(/[\s,;]+/).filter(Boolean), bad = to.find((x) => !/^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[A-Za-z]{2,}$/.test(x));
      if (bad) { $("#rem-to").focus(); return showErr(err, `Questo indirizzo email non sembra valido: ${bad}`); }
      if ($("#rem-on").checked && !to.length) { $("#rem-to").focus(); return showErr(err, "Inserisci almeno un indirizzo email."); }
      b.disabled = true;
      try {
        remState = await api("/api/reminders", { body: { on: $("#rem-on").checked, to, day: Number($("#rem-day").value), hour: Number($("#rem-hour").value), subject: $("#rem-subject").value.trim(), message: $("#rem-message").value.trim() } });
        paintRem(); loadPayReminders(); toast(remState.on ? `Promemoria attivo: ogni ${WEEKDAYS[remState.day - 1].toLowerCase()} alle ${pad(remState.hour)}:00` : "Promemoria spento");
      } catch (x) { showErr(err, x.msg || "Connettiti a internet per salvare."); b.disabled = false; }
    }
    if (b.id === "rem-test") {
      b.disabled = true; b.textContent = "Invio…";
      try { await api("/api/reminders/test"); toast(`Email di prova inviata a ${remState.to.join(", ")}`); }
      catch (x) { showErr(err, x.msg || "Connettiti a internet per inviare la prova."); }
      finally { b.disabled = false; b.textContent = "Invia una prova adesso"; }
    }
  });

  // Automatic payment reminders to customers (sent by the server, off until turned on here).
  let prmState = null, prmErr = "";
  const prmEl = document.createElement("section");
  prmEl.className = "panel wide"; prmEl.id = "prm-panel"; keepTyping(prmEl);
  function paintPrm() {
    delete prmEl.dataset.typed;
    const s = prmState, title = "<h2>Promemoria di pagamento ai clienti</h2>";
    if (!s) { prmEl.innerHTML = `${title}<p class="muted">${prmErr ? esc(prmErr) : "Caricamento…"}</p>`; return; }
    const opt = (v, cur, l) => `<option value="${v}" ${v === cur ? "selected" : ""}>${l}</option>`, will = s.plan.filter((c) => c.send), wont = s.plan.filter((c) => !c.send);
    const list = (xs, sub) => `<ul class="prm-list">${xs.map((c) => `<li><span><b>${esc(c.client)}</b><small>${esc(sub(c))}</small></span><span class="mono">${esc(c.total)}</span></li>`).join("")}</ul>`;
    prmEl.innerHTML = `${title}
      <p>Nel giorno scelto Lumia scrive a ogni cliente che ha ancora qualcosa da pagare: una sola email con tutti i suoi lavori, gli importi e come pagare. Quando segni «Ha pagato», quel lavoro non viene più ricordato.</p>
      ${s.mail ? `<p class="hint">Inviati da ${esc(s.from)}.</p>` : NO_MAIL}
      <label class="check"><input type="checkbox" id="prm-on" ${s.on ? "checked" : ""}><span>Invia i promemoria ai clienti in automatico</span></label>
      <div class="grid3">
        <div class="field"><label for="prm-day">Giorno</label><select id="prm-day">${WEEKDAYS.map((d, i) => opt(i + 1, s.day, d)).join("")}</select></div>
        <div class="field"><label for="prm-hour">Ora</label><select id="prm-hour">${Array.from({ length: 24 }, (_, h) => opt(h, s.hour, `${pad(h)}:00`)).join("")}</select></div>
        <div class="field"><label for="prm-every">Ogni</label><select id="prm-every">${[1, 2, 3, 4].map((n) => opt(n, s.every, n === 1 ? "settimana" : `${n} settimane`)).join("")}</select></div>
      </div>
      <p class="hint">Meglio un giorno dopo il promemoria all'ufficio: così avete il tempo di segnare chi ha già pagato.</p>
      <div class="grid2">
        <div class="field"><label for="prm-after">Giorni dalla fine del lavoro</label><input id="prm-after" class="mono" inputmode="numeric" maxlength="3" autocomplete="off" value="${esc(s.after)}"><span class="hint">Prima di allora il lavoro non viene ricordato.</span></div>
        <div class="field"><label for="prm-max">Al massimo</label><select id="prm-max">${[...new Set([1, 2, 3, 4, 6, 8, 12, ...(s.max ? [s.max] : [])])].sort((a, b) => a - b).map((n) => opt(n, s.max, n === 1 ? "1 promemoria" : `${n} promemoria`)).join("")}${opt(0, s.max, "Finché non paga")}</select><span class="hint">Per gli stessi lavori.</span></div>
      </div>
      <label class="check"><input type="checkbox" id="prm-invoiced" ${s.invoiced ? "checked" : ""}><span>Solo lavori segnati «Fatturato»</span></label>
      ${textFields("prm", s, s.defaults.subject, s.defaults.message)}
      <div class="prm-next"><h3>${s.on ? "Prossimo invio" : "Se fosse attivo"}: ${esc(fmtShort(s.next))} alle ${pad(s.hour)}:00</h3>
        ${will.length ? list(will, (c) => `${c.n} ${c.n === 1 ? "lavoro" : "lavori"} · ${c.to.join(", ")}`) : `<p class="hint">Nessun cliente da avvisare.</p>`}
        ${wont.length ? `<h4 class="eyebrow">Non lo ricevono</h4>${list(wont, (c) => c.why)}` : ""}
        ${s.notInvoiced ? `<p class="hint">${s.notInvoiced === 1 ? "1 lavoro concluso e non pagato non è ancora segnato «Fatturato»: resta fuori." : `${s.notInvoiced} lavori conclusi e non pagati non sono ancora segnati «Fatturato»: restano fuori.`}</p>` : ""}</div>
      ${s.log.length ? `<details class="more"><summary>Ultimi invii</summary><ul class="prm-list">${s.log.map((x) => `<li><span><b>${esc(x.client)}</b><small>${fmtShort(x.day)} · ${esc((x.to || []).join(", "))}${x.error ? ` · ${esc(x.error)}` : ""}</small></span><span class="pill ${x.ok ? "paid" : "over"}">${x.ok ? "Inviata" : "Non inviata"}</span></li>`).join("")}</ul></details>` : ""}
      <div class="err" id="prm-err" hidden></div>
      <p class="hint">${s.testTo.length ? `La prova arriva a ${esc(s.testTo.join(", "))}, mai ai clienti.` : ""}</p>
      <div class="sheet-foot"><button class="btn" type="button" id="prm-preview">Anteprima</button><button class="btn" type="button" id="prm-test" ${s.mail && s.testTo.length ? "" : "disabled"}>Invia una prova all'ufficio</button><button class="btn primary" type="button" id="prm-save">Salva</button></div>`;
  }
  async function loadPayReminders() {
    if (!isAdmin()) return;
    try { prmState = await api("/api/payment-reminders", { method: "GET" }); prmErr = ""; }
    catch (e) { prmErr = e.status ? e.msg : "Connettiti a internet per vedere i promemoria ai clienti."; }
    if (canRedraw(prmEl)) paintPrm();
  }
  prmEl.addEventListener("click", async (e) => {
    const b = e.target.closest("button"); if (!b || b.disabled) return;
    const err = $("#prm-err"), texts = { subject: $("#prm-subject").value.trim(), message: $("#prm-message").value.trim() }; showErr(err, "");
    if (b.id === "prm-preview") {
      const r = await mailPreview("/api/payment-reminders/preview", texts, $("#pp-prev"), err); // in its own dialog: a frame in this page would reload at every redraw
      if (r) { $("#pp-subject").textContent = r.subject; openSheet("#d-prmprev"); }
    }
    if (b.id === "prm-test") {
      b.disabled = true; b.textContent = "Invio…";
      try { const r = await api("/api/payment-reminders/test", { body: texts }); toast(`Prova inviata a ${r.to.join(", ")}`); }
      catch (x) { showErr(err, x.msg || "Connettiti a internet per inviare la prova."); }
      finally { b.disabled = false; b.textContent = "Invia una prova all'ufficio"; }
    }
    if (b.id === "prm-save") {
      const after = $("#prm-after").value.trim();
      if (!/^\d{1,3}$/.test(after) || Number(after) > 365) { $("#prm-after").focus(); return showErr(err, "Scrivi dopo quanti giorni, da 0 a 365."); }
      b.disabled = true;
      try {
        prmState = await api("/api/payment-reminders", { body: { on: $("#prm-on").checked, day: Number($("#prm-day").value), hour: Number($("#prm-hour").value), every: Number($("#prm-every").value), after: Number(after), max: Number($("#prm-max").value), invoiced: $("#prm-invoiced").checked, ...texts } });
        paintPrm(); toast(prmState.on ? `Promemoria ai clienti attivi: il prossimo invio è ${fmtShort(prmState.next)}` : "Promemoria ai clienti spenti");
      } catch (x) { showErr(err, x.msg || "Connettiti a internet per salvare."); b.disabled = false; }
    }
  });

  // ---------- Customers: billing data, invoices via the accountant, payment summaries ----------
  const normName = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const clientRec = (name) => state.clients.find((c) => normName(c.name) === normName(name)) || null;
  const EMAIL_OK = (x) => /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[A-Za-z]{2,}$/.test(x);
  const splitMails = (v) => String(v || "").split(/[\s,;]+/).filter(Boolean);
  const clientMissing = (c) => [!(c?.company || "").trim() && "ragione sociale", !(c?.vat || c?.cf || "").trim() && "partita IVA o codice fiscale", !(c?.address || "").trim() && "indirizzo", !(c?.sdi || c?.pec || "").trim() && "codice SDI o PEC"].filter(Boolean);
  // Settings: who issues the invoices, and where customers pay the agency (kept on the server, used by its emails).
  let billState = null, billErr = "";
  const billEl = document.createElement("section");
  billEl.className = "panel wide"; billEl.id = "bill-panel"; keepTyping(billEl);
  function paintBill() {
    delete billEl.dataset.typed;
    const s = billState;
    if (!s) { billEl.innerHTML = `<h2>Fatture e pagamenti dei clienti</h2><p class="muted">${billErr ? esc(billErr) : "Caricamento…"}</p>`; return; }
    billEl.innerHTML = `<h2>Fatture e pagamenti dei clienti</h2>
      <p>Da Agenzia, su ogni cliente: <b>Chiedi fattura</b> manda all'amministrazione i dati del cliente e i lavori da fatturare; <b>Email al cliente</b> gli manda cosa deve pagare, a chi, e i pagamenti già ricevuti.</p>
      ${s.mail ? `<p class="hint">Le email partono da ${esc(s.from)}.</p>` : NO_MAIL}
      <div class="field"><label for="bill-to">Email dell'amministrazione (chi fa le fatture)</label><input id="bill-to" inputmode="email" autocapitalize="none" spellcheck="false" placeholder="amministrazione@esempio.it" value="${esc((s.to || []).join(", "))}"><span class="hint">Separati da una virgola, fino a 5.</span></div>
      <fieldset class="terms"><legend>Dove i clienti pagano l'agenzia</legend>
        <div class="grid2">
          <div class="field"><label for="bill-holder">Intestatario</label><input id="bill-holder" maxlength="120" autocomplete="off" value="${esc(s.holder || "")}"></div>
          <div class="field"><label for="bill-iban">IBAN</label><input id="bill-iban" class="mono" maxlength="42" autocapitalize="characters" spellcheck="false" autocomplete="off" value="${esc(ibanFmt(s.iban || ""))}"></div>
        </div>
        <div class="field"><label for="bill-other">Altre istruzioni</label><textarea id="bill-other" rows="2" maxlength="500" placeholder="Es.: indicare nella causale il numero di fattura">${esc(s.other || "")}</textarea></div>
      </fieldset>
      <div class="err" id="bill-err" hidden></div>
      <div class="sheet-foot"><button class="btn primary" type="button" id="bill-save">Salva</button></div>`;
  }
  async function loadBilling() {
    if (!isAdmin()) return billState;
    try { billState = await api("/api/billing", { method: "GET" }); billErr = ""; }
    catch (e) { billErr = e.status ? e.msg : "Connettiti a internet per vedere queste impostazioni."; }
    if (canRedraw(billEl)) paintBill();
    return billState;
  }
  billEl.addEventListener("click", async (e) => {
    const b = e.target.closest("#bill-save"); if (!b || b.disabled) return;
    const err = $("#bill-err"); showErr(err, "");
    const to = splitMails($("#bill-to").value), bad = to.find((x) => !EMAIL_OK(x)), iban = $("#bill-iban").value.replace(/\s+/g, "").toUpperCase();
    if (bad) { $("#bill-to").focus(); return showErr(err, `Questo indirizzo email non sembra valido: ${bad}`); }
    if (to.length > 5) { $("#bill-to").focus(); return showErr(err, "Al massimo 5 indirizzi."); }
    if (iban && !ibanOk(iban)) { $("#bill-iban").focus(); return showErr(err, "Questo IBAN non sembra corretto: controlla lettere e cifre."); }
    b.disabled = true;
    try {
      billState = await api("/api/billing", { body: { to, holder: $("#bill-holder").value.trim(), iban, other: $("#bill-other").value.trim() } });
      paintBill(); toast("Impostazioni salvate");
    } catch (x) { showErr(err, x.msg || "Connettiti a internet per salvare."); b.disabled = false; }
  });

  // A customer's billing data (what the accountant needs for the invoice) and where to email them.
  let clEditing = "";
  const CL_FIELDS = ["company", "vat", "cf", "address", "zip", "city", "province", "country", "sdi", "pec", "email", "contact", "notes"];
  function openClientInfo(name) {
    if (!isAdmin() || !String(name || "").trim()) return;
    clEditing = String(name).trim();
    const c = clientRec(clEditing) || {};
    $("#cl-name").textContent = clEditing;
    for (const k of CL_FIELDS) $("#cl-" + k).value = c[k] || (k === "country" ? "Italia" : k === "company" ? clEditing : "");
    $("#cl-noremind").checked = !!c.noReminders;
    showErr($("#cl-err"), "");
    openSheet("#d-client"); $("#cl-company").focus();
  }
  $("#d-client form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#cl-err"), v = Object.fromEntries(CL_FIELDS.map((k) => [k, $("#cl-" + k).value.trim()]));
    v.vat = v.vat.replace(/\s+/g, "").toUpperCase(); v.cf = v.cf.replace(/\s+/g, "").toUpperCase(); v.sdi = v.sdi.replace(/\s+/g, "").toUpperCase(); v.province = v.province.toUpperCase();
    const mails = splitMails(v.email), bad = [...mails, ...(v.pec ? [v.pec] : [])].find((x) => !EMAIL_OK(x));
    if (bad) return showErr(err, `Questo indirizzo email non sembra valido: ${bad}`);
    if (mails.length > 5) return showErr(err, "Al massimo 5 indirizzi email.");
    v.email = mails.join(", ");
    if (/^\d+$/.test(v.vat.replace(/^IT/, "")) && v.vat.replace(/^IT/, "").length !== 11) { $("#cl-vat").focus(); return showErr(err, "La partita IVA italiana ha 11 cifre."); }
    if (v.cf && !/^([A-Z0-9]{16}|\d{11})$/.test(v.cf)) { $("#cl-cf").focus(); return showErr(err, "Il codice fiscale ha 16 caratteri (11 cifre per le aziende)."); }
    if (v.sdi && !/^[A-Z0-9]{6,7}$/.test(v.sdi)) { $("#cl-sdi").focus(); return showErr(err, "Il codice destinatario SDI ha 7 caratteri (6 per la pubblica amministrazione)."); }
    attempt(e.currentTarget, err, async () => {
      const prev = clientRec(clEditing);
      await save("clients", { ...(prev || {}), ...v, noReminders: $("#cl-noremind").checked, name: prev?.name || clEditing });
      $("#d-client").close(); toast("Dati del cliente salvati");
      if ($("#d-invoice").open) paintInvoice();
      if ($("#d-cmail").open) { if (!$("#cm-to").value.trim()) $("#cm-to").value = v.email; paintCmail(); }
    });
  });

  // Preview of an email the server would send, in a sandboxed frame.
  async function mailPreview(path, body, frame, err) {
    showErr(err, "");
    try {
      const r = await api(path, { body: { ...body, preview: true } });
      frame.hidden = false; frame.src = at(r.url);
      return r;
    } catch (x) { showErr(err, x.msg || "Connettiti a internet per vedere l'anteprima."); return null; }
  }

  // To the accountant: this customer's data and the jobs to invoice.
  let ivClient = "";
  const clientJobsOf = (name) => state.jobs.filter((j) => normName(j.client) === normName(name));
  async function openInvoice(name) {
    if (!isAdmin()) return;
    ivClient = String(name || "").trim();
    const list = clientJobsOf(ivClient).filter((j) => invOf(j) !== "paid" && !j.archived && !noAmount(j)).sort((a, b) => byStart(a, b));
    $("#iv-who").textContent = ivClient;
    $("#iv-jobs").innerHTML = list.length ? list.map((j) => `<label class="kp-job"><input type="checkbox" value="${j.id}" ${jobDone(j) && invOf(j) === "not invoiced" ? "checked" : ""}><span class="nm">${esc(j.title || jobName(j))}<span class="sub">${jobRange(j)}${jobDone(j) ? "" : " · non concluso"} · ${invOf(j) === "invoiced" ? "già fatturato" : "non fatturato"}${j.invoiceAskedAt ? ` · chiesta il ${fmtShort(isoDay(new Date(j.invoiceAskedAt)))}` : ""}</span></span><span class="mono">${money(jobMoney(j).billed)}</span></label>`).join("")
      : `<p class="muted">Nessun lavoro da fatturare: servono lavori non pagati con l'importo del cliente.</p>`;
    $("#iv-note").value = ""; $("#iv-mark").checked = true; $("#iv-prev").hidden = true; $("#iv-prev").removeAttribute("src");
    showErr($("#iv-err"), "");
    paintInvoice();
    openSheet("#d-invoice");
    await loadBilling(); paintInvoice();
  }
  const ivPicked = () => $$("#iv-jobs input:checked").map((i) => i.value);
  function paintInvoice() {
    const c = clientRec(ivClient), miss = clientMissing(c), sel = ivPicked().map((id) => state.jobs.find((j) => j.id === id)).filter(Boolean);
    $("#iv-data").innerHTML = `<div class="cl-sum"><div>${c ? `<b>${esc(c.company || ivClient)}</b>${[c.vat && "P.IVA " + c.vat, c.cf && c.cf !== c.vat && "C.F. " + c.cf].filter(Boolean).map((x) => `<span>${esc(x)}</span>`).join("")}${[c.address, [c.zip, c.city, c.province && `(${c.province})`].filter(Boolean).join(" ")].filter(Boolean).map((x) => `<span>${esc(x)}</span>`).join("")}${c.sdi || c.pec ? `<span>${esc([c.sdi && "SDI " + c.sdi, c.pec && "PEC " + c.pec].filter(Boolean).join(" · "))}</span>` : ""}` : `<span class="muted">Nessun dato di fatturazione per questo cliente.</span>`}</div>
      <button class="btn sm" type="button" data-act="client-info" data-client="${esc(ivClient)}">${c ? "Modifica dati" : "Inserisci dati"}</button></div>
      ${miss.length ? `<p class="ag-miss">Mancano: ${esc(miss.join(", "))}. Puoi inviare lo stesso, ma l'amministrazione dovrà chiederli.</p>` : ""}`;
    $("#iv-total").textContent = sel.length ? `${sel.length} ${sel.length === 1 ? "lavoro" : "lavori"} · totale ${money(sel.reduce((t, j) => t + jobMoney(j).billed, 0))}` : "Nessun lavoro scelto";
    const s = billState;
    $("#iv-to").innerHTML = !s ? "" : s.to?.length ? `Va a: <b>${esc(s.to.join(", "))}</b>` : `<span class="neg">Manca l'email dell'amministrazione: inseriscila in Impostazioni → Fatture e pagamenti dei clienti.</span>`;
    $("#iv-send").disabled = !sel.length;
  }
  $("#iv-jobs").addEventListener("change", paintInvoice);
  $("#iv-preview").addEventListener("click", () => { if (ivPicked().length) mailPreview("/api/billing/invoice", { client: ivClient, jobs: ivPicked(), note: $("#iv-note").value.trim() }, $("#iv-prev"), $("#iv-err")); else showErr($("#iv-err"), "Scegli almeno un lavoro."); });
  $("#d-invoice form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#iv-err"), ids = ivPicked();
    if (!ids.length) return showErr(err, "Scegli almeno un lavoro da fatturare.");
    if (pendingKeys.size) { kickSync(); return showErr(err, "Ci sono modifiche non ancora sincronizzate: aspetta un momento e riprova."); }
    attempt(e.currentTarget, err, async () => {
      const r = await api("/api/billing/invoice", { body: { client: ivClient, jobs: ids, note: $("#iv-note").value.trim() } });
      const sentAt = Date.now(), mark = $("#iv-mark").checked;
      await saveMany("jobs", ids.map((id) => state.jobs.find((j) => j.id === id)).filter(Boolean).map((j) => ({ ...j, invoiceAskedAt: sentAt, ...(mark && invOf(j) === "not invoiced" ? { invoiceStatus: "invoiced" } : {}) })));
      $("#d-invoice").close(); toast(`Richiesta di fattura inviata a ${r.to.join(", ")}`);
    });
  });

  // To the customer: what is still to pay (and to whom) and what they already paid.
  let cmClient = "";
  const owesSomething = (j) => !noAmount(j) || (j.clientPays === "models" && crewOf(j).some((id) => isModel(state.people.find((p) => p.id === id))));
  async function openCmail(name) {
    if (!isAdmin()) return;
    cmClient = String(name || "").trim();
    const jobs = clientJobsOf(cmClient), c = clientRec(cmClient), since = isoDay(new Date(Date.now() - 90 * 864e5));
    const owe = jobs.filter((j) => invOf(j) !== "paid" && !j.archived && jobDone(j) && owesSomething(j)).sort((a, b) => byStart(a, b));
    const paid = jobs.filter((j) => invOf(j) === "paid").sort((a, b) => (b.clientPaidAt || "").localeCompare(a.clientPaidAt || ""));
    $("#cm-who").textContent = cmClient;
    $("#cm-to").value = c?.email || "";
    $("#cm-msg").value = "";
    const row = (j, on, sub) => `<label class="kp-job"><input type="checkbox" value="${j.id}" ${on ? "checked" : ""}><span class="nm">${esc(j.title || jobName(j))}<span class="sub">${sub}</span></span><span class="mono">${noAmount(j) ? "" : money(jobMoney(j).billed)}</span></label>`;
    $("#cm-owe").innerHTML = owe.length ? owe.map((j) => row(j, true, `${jobRange(j)}${j.clientPays === "models" ? " · paga direttamente i modelli" : ""}`)).join("") : `<p class="muted">Niente da pagare.</p>`;
    $("#cm-paid").innerHTML = paid.length ? paid.map((j) => row(j, (j.clientPaidAt || "") >= since, `${jobRange(j)} · pagato ${j.clientPaidAt ? "il " + fmtShort(j.clientPaidAt) : ""}${j.clientPayMethod ? " · " + esc(methodLabel(j.clientPayMethod).toLowerCase()) : ""}`)).join("") : `<p class="muted">Nessun pagamento ricevuto.</p>`;
    $("#cm-prev").hidden = true; $("#cm-prev").removeAttribute("src");
    showErr($("#cm-err"), "");
    paintCmail();
    openSheet("#d-cmail");
    await loadBilling(); paintCmail();
  }
  const cmPicked = (sel) => $$(sel + " input:checked").map((i) => i.value);
  function paintCmail() {
    const owe = cmPicked("#cm-owe").map((id) => state.jobs.find((j) => j.id === id)).filter(Boolean), warn = [];
    const s = billState, toAgency = owe.some((j) => !noAmount(j));
    if (s && toAgency && !(s.iban || s.other)) warn.push("mancano le coordinate di pagamento dell'agenzia: inseriscile in Impostazioni → Fatture e pagamenti dei clienti");
    for (const j of owe.filter((x) => x.clientPays === "models")) for (const pid of crewOf(j)) {
      const p = state.people.find((x) => x.id === pid); if (!isModel(p)) continue;
      if (jobFee(j, pid) === null) warn.push(`manca il compenso di ${p.name} per ${j.title || jobName(j)}`);
      if (!((p.iban || "").trim() || (p.payOther || "").trim())) warn.push(`mancano le coordinate di pagamento di ${p.name}`);
    }
    $("#cm-warn").innerHTML = warn.length ? `<p class="ag-miss">${esc([...new Set(warn)].join("; "))}.</p>` : "";
    $("#cm-send").disabled = !(owe.length || cmPicked("#cm-paid").length);
  }
  $("#cm-owe").addEventListener("change", paintCmail); $("#cm-paid").addEventListener("change", paintCmail);
  const cmBody = () => ({ client: cmClient, to: splitMails($("#cm-to").value), owe: cmPicked("#cm-owe"), paid: cmPicked("#cm-paid"), message: $("#cm-msg").value.trim() });
  $("#cm-preview").addEventListener("click", () => { const b = cmBody(); if (b.owe.length || b.paid.length) mailPreview("/api/billing/customer", b, $("#cm-prev"), $("#cm-err")); else showErr($("#cm-err"), "Scegli almeno un lavoro."); });
  $("#d-cmail form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#cm-err"), b = cmBody(), bad = b.to.find((x) => !EMAIL_OK(x));
    if (!b.to.length) { $("#cm-to").focus(); return showErr(err, "Inserisci l'email del cliente."); }
    if (bad) { $("#cm-to").focus(); return showErr(err, `Questo indirizzo email non sembra valido: ${bad}`); }
    if (b.to.length > 5) { $("#cm-to").focus(); return showErr(err, "Al massimo 5 indirizzi."); }
    if (!b.owe.length && !b.paid.length) return showErr(err, "Scegli almeno un lavoro.");
    if (pendingKeys.size) { kickSync(); return showErr(err, "Ci sono modifiche non ancora sincronizzate: aspetta un momento e riprova."); }
    attempt(e.currentTarget, err, async () => {
      const r = await api("/api/billing/customer", { body: b });
      const c = clientRec(cmClient);
      if (!c?.email) await save("clients", { ...(c || { name: cmClient, company: cmClient, country: "Italia" }), email: b.to.join(", ") });
      $("#d-cmail").close(); toast(`Email inviata a ${r.to.join(", ")}`);
    });
  });

  // The client paid us: for one job, or several at once (one bank transfer for all).
  let kpJobs = [];
  function openClientPaid(ids) {
    const list = ids.map((id) => state.jobs.find((j) => j.id === id)).filter((j) => j && !j.archived);
    if (!list.length || !isAdmin()) return;
    kpJobs = list.map((j) => j.id);
    const names = [...new Set(list.map((j) => (j.client || "").trim()).filter(Boolean))];
    $("#kp-who").textContent = names.join(", ") || "Cliente";
    $("#kp-jobs").innerHTML = list.map((j) => `<label class="kp-job"><input type="checkbox" value="${j.id}" checked ${list.length === 1 ? "hidden" : ""}><span class="nm">${esc(j.title || jobName(j))}<span class="sub">${jobRange(j)} · ${invOf(j) === "invoiced" ? "fatturato" : "non fatturato"}</span></span><span class="mono">${noAmount(j) ? "importo da inserire" : money(jobMoney(j).billed)}</span></label>`).join("");
    $("#kp-date").value = isoDay(); $("#kp-method").value = "Bank transfer"; $("#kp-note").value = "";
    showErr($("#kp-err"), ""); kpTotal();
    openSheet("#d-kpaid");
  }
  const kpPicked = () => $$("#kp-jobs input:checked").map((i) => state.jobs.find((j) => j.id === i.value)).filter(Boolean);
  function kpTotal() {
    const sel = kpPicked(), tot = sel.reduce((t, j) => t + jobMoney(j).billed, 0);
    $("#kp-total").textContent = sel.length > 1 ? `${sel.length} lavori · totale ${money(tot)}` : sel.length ? `Importo ${money(tot)}` : "Nessun lavoro scelto";
  }
  $("#kp-jobs").addEventListener("change", kpTotal);
  $("#d-kpaid form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#kp-err"), sel = kpPicked(), date = $("#kp-date").value;
    if (!sel.length) return showErr(err, "Scegli almeno un lavoro.");
    if (!date) return showErr(err, "Scegli la data del pagamento.");
    if (date > isoDay()) return showErr(err, "La data del pagamento è nel futuro.");
    attempt(e.currentTarget, err, async () => {
      const how = { invoiceStatus: "paid", clientPaidAt: date, clientPayMethod: $("#kp-method").value, clientPayNote: $("#kp-note").value.trim() };
      await saveMany("jobs", sel.map((j) => ({ ...j, ...how })));
      $("#d-kpaid").close();
      toast(sel.length === 1 ? "Pagamento del cliente segnato" : `${sel.length} lavori segnati come pagati`);
    });
  });

  let installEvt = null;
  // Opened inside the Android or iPhone app (they add this to the browser's user agent).
  const inLumiaApp = /LumiaApp/.test(navigator.userAgent);
  const defaultAppServer = () => { const c = (siteInfo?.clientUrl) || location.origin; return c; };
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = () => matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

  async function renderSettings() {
    const ob = await idb.count("outbox");
    const ph = (await idb.all("photos")).filter((p) => !p.uploaded).length;
    const el = $("#settings");
    const installPanel = standalone() ? `<p>Installata su questo dispositivo. Si apre a schermo intero e funziona anche senza campo.</p>`
      : installEvt ? `<p>Installala su questo dispositivo per aprirla come un'app e usarla anche senza campo.</p><div><button class="btn primary" type="button" id="install-btn">Installa app</button></div>`
      : isIOS ? `<p>Su iPhone o iPad: in Safari tocca <b>Condividi</b>, poi <b>Aggiungi alla schermata Home</b>. Si aprirà come un'app e funzionerà anche senza campo.</p>`
      : `<p>In Chrome o Edge usa l'icona di installazione nella barra degli indirizzi, oppure dal menu <b>Installa app</b> / <b>Aggiungi a schermata Home</b>. Su iPhone usa <b>Condividi → Aggiungi alla schermata Home</b> in Safari.</p>`;
    const ag = document.activeElement?.id === "agency" ? document.activeElement : null;
    const remFocus = [mailEl, remEl, prmEl, billEl].some((x) => x.contains(document.activeElement)) ? document.activeElement : null;
    const agencyDraft = ag ? [ag.value, ag.selectionStart ?? ag.value.length] : null; // keep typing across a background redraw
    el.innerHTML = `
      <section class="panel">
        <h2>Il tuo account</h2>
        <dl class="kv"><dt>Nome</dt><dd>${esc(me.name)}</dd><dt>Nome utente</dt><dd class="mono">${esc(me.username)}</dd><dt>Accesso</dt><dd>${isAdmin() ? "Amministratore" : "Collaboratore"}</dd>
          <dt>In squadra come</dt><dd>${myPerson() ? `${esc(myPerson().name)} · <a href="#me">La mia pagina</a>` : `<span class="muted">Non collegato${isAdmin() ? " · collegalo in Accessi della squadra" : " · chiedi a un amministratore di collegare il tuo accesso"}</span>`}</dd></dl>
        <div class="sheet-foot"><button class="btn" type="button" data-act="password">Cambia password</button><button class="btn danger" type="button" id="logout-btn">Esci</button></div>
      </section>
      <section class="panel">
        <h2>Questo dispositivo</h2>
        <dl class="kv">
          <dt>Connessione</dt><dd>${sync.online ? "Online" : "Offline"}</dd>
          <dt>Da inviare</dt><dd>${ob ? `${ob} ${ob === 1 ? "modifica" : "modifiche"}` : "Niente"}${ph ? ` · ${ph} foto` : ""}</dd>
          <dt>Ultima sincronizzazione</dt><dd>${sync.last ? ago(sync.last) : "Non ancora"}</dd>
        </dl>
        <div><button class="btn" type="button" data-act="sync-now">Sincronizza ora</button></div>
      </section>
      <section class="panel"><h2>Usala come app</h2>${installPanel}${inLumiaApp ? `<div><a class="btn" href="${location.protocol === "https:" && /android/i.test(navigator.userAgent) ? "https://localhost/?cambia=1" : "capacitor://localhost/?cambia=1"}">Cambia server</a></div>` : ""}</section>
      ${isAdmin() ? `<section class="panel">
        <h2>App per telefono</h2>
        <p>Le app Android e iPhone chiedono a questo server dove andare ogni volta che si aprono. Se spostate Lumia su un altro server, scrivete qui il nuovo indirizzo <b>prima</b> di spegnere questo: alla prossima apertura le app passano da sole al nuovo.</p>
        <div class="field"><label for="app-server">Indirizzo del server</label><input id="app-server" maxlength="200" inputmode="url" autocapitalize="none" spellcheck="false" placeholder="${esc(defaultAppServer())}" value="${esc(state.settings.appServer || "")}"><span class="hint">Il sito pubblico (squadra e clienti), con https. Vuoto: questo stesso server, ${esc(defaultAppServer())}.</span></div>
        <div class="err" id="app-server-err" hidden></div>
        <p><a href="https://github.com/GDAgency/talent-crew/releases" target="_blank" rel="noopener">Scarica le app</a></p>
      </section>` : ""}
      ${isAdmin() ? `<section class="panel">
        <h2>Valuta</h2>
        <div class="field"><label for="currency">Importi mostrati in</label>
          <select id="currency">${[["EUR", "Euro (€)"], ["GBP", "Sterlina (£)"], ["USD", "Dollaro USA ($)"], ["CHF", "Franco svizzero (CHF)"]].map(([v, l]) => `<option value="${v}" ${state.settings.currency === v ? "selected" : ""}>${l}</option>`).join("")}</select></div>
      </section>
      <section class="panel">
        <h2>Estratti conto</h2>
        <div class="field"><label for="agency">Nome dell'agenzia</label><input id="agency" maxlength="80" autocomplete="organization" placeholder="Lumia" value="${esc(state.settings.agencyName || "")}"><span class="hint">Stampato in cima a ogni estratto conto.</span></div>
        <div class="field"><label for="agency-addr">Indirizzo dell'agenzia</label><input id="agency-addr" maxlength="160" autocomplete="street-address" placeholder="${esc(AGENCY_ADDRESS)}" value="${esc(agencyAddress())}"><span class="hint">Sotto il nome, negli estratti conto.</span></div>
      </section>
      <section class="panel wide">
        <div class="view-head"><div><h2>Accessi della squadra</h2><p>I collaboratori possono registrare ore, aggiungere ricevute e segnalare la posizione. Gli amministratori gestiscono anche persone, tariffe e pagamenti.</p></div>
          <div class="view-actions"><button class="btn primary" type="button" data-act="add-account">Aggiungi accesso</button></div></div>
        <div id="acct-list">${accountsErr ? `<p class="err">${esc(accountsErr)}</p>` : !accounts ? `<p class="muted">Caricamento…</p>` : accounts.map((a) => `<div class="acct">
          <div><div class="nm">${esc(a.name)} ${a.disabled ? `<span class="pill over">Disattivato</span>` : ""}${a.pending && !a.disabled ? ` <span class="pill owed">Nuova iscrizione</span>` : ""}${a.role === "client" && !a.clientName && !a.disabled ? ` <span class="pill owed">Cliente da confermare</span>` : ""}</div><div class="un">${esc(a.username)} · ${a.role === "admin" ? "Amministratore" : a.role === "client" ? `Cliente${a.company ? " · " + esc(a.company) : ""}` : `Collaboratore${a.pending ? ` · ${roleLabel(a.wants)}` : ""}`}${a.phone ? " · " + esc(a.phone) : ""}</div></div>
          <div class="ctl">
            ${a.role === "client" ? `<label class="link-sel"><span>Cliente</span><input class="client-link" data-client="${a.id}" list="jf-clients" value="${esc(a.clientName || "")}" placeholder="${esc(a.company || "Nome cliente")}" aria-label="Cliente di ${esc(a.name)}"></label>
            ${!a.clientName && a.company ? `<button class="btn sm primary" type="button" data-act="confirm-client" data-id="${a.id}">Conferma ${esc(a.company)}</button>` : ""}
            <button class="btn sm" type="button" data-act="reset-pw" data-id="${a.id}">Reimposta password</button>
            <button class="btn sm ${a.disabled ? "" : "danger"}" type="button" data-act="toggle-disabled" data-id="${a.id}">${a.disabled ? "Riattiva" : "Disattiva"}</button>` : a.pending ? `<button class="btn sm primary" type="button" data-act="approve-signup" data-id="${a.id}">Approva e aggiungi alla squadra</button>
            <button class="btn sm ${a.disabled ? "" : "danger"}" type="button" data-act="toggle-disabled" data-id="${a.id}">${a.disabled ? "Riattiva" : "Rifiuta"}</button>` : `<label class="link-sel"><span>È</span><select data-link="${a.id}" aria-label="Persona della squadra per ${esc(a.name)}"><option value="">Non in squadra</option>${state.people.slice().sort(byName).map((p) => `<option value="${p.id}" ${a.personId === p.id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
            <button class="btn sm" type="button" data-act="reset-pw" data-id="${a.id}">Reimposta password</button>
            ${a.id === me.id ? "" : `<button class="btn sm" type="button" data-act="toggle-role" data-id="${a.id}">${a.role === "admin" ? "Rendi collaboratore" : "Rendi amministratore"}</button>
            <button class="btn sm ${a.disabled ? "" : "danger"}" type="button" data-act="toggle-disabled" data-id="${a.id}">${a.disabled ? "Riattiva" : "Disattiva"}</button>`}`}
          </div></div>`).join("")}</div>
      </section>
      <div id="mail-slot"></div>
      <div id="rem-slot"></div>
      <div id="prm-slot"></div>
      <div id="bill-slot"></div>
      ${placesPanel()}
      <section class="panel wide" id="activity">${activityShell()}</section>` : ""}`;
    if ($("#mail-slot")) { $("#mail-slot").replaceWith(mailEl); if (!mailEl.firstChild) paintMail(); }
    if ($("#prm-slot")) { $("#prm-slot").replaceWith(prmEl); if (!prmEl.firstChild) paintPrm(); }
    if ($("#rem-slot")) { $("#rem-slot").replaceWith(remEl); if (!remEl.firstChild) paintRem(); }
    if ($("#bill-slot")) { $("#bill-slot").replaceWith(billEl); if (!billEl.firstChild) paintBill(); }
    remFocus?.focus();
    $("#install-btn")?.addEventListener("click", async () => { installEvt.prompt(); await installEvt.userChoice.catch(() => {}); installEvt = null; renderSettings(); });
    $("#currency")?.addEventListener("change", (e) => save("settings", { ...state.settings, id: "main", currency: e.target.value }).then(() => toast("Valuta salvata")));
    if (agencyDraft && $("#agency")) { const a = $("#agency"); a.value = agencyDraft[0]; a.focus(); a.setSelectionRange(agencyDraft[1], agencyDraft[1]); }
    $("#agency-addr")?.addEventListener("change", (e) => save("settings", { ...state.settings, id: "main", agencyAddress: e.target.value.trim().slice(0, 160) }).then(() => toast("Indirizzo dell'agenzia salvato")));
    $("#app-server")?.addEventListener("change", (e) => {
      const err = $("#app-server-err"), raw = e.target.value.trim();
      let v = "";
      if (raw) {
        try {
          const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : "https://" + raw);
          if (u.protocol !== "https:") return showErr(err, "Le app funzionano solo con indirizzi https (serve un certificato, anche per un indirizzo IP).");
          v = u.origin;
        } catch { return showErr(err, "Non è un indirizzo valido. Esempio: app.agenzia.it"); }
      }
      showErr(err, "");
      e.target.value = v;
      save("settings", { ...state.settings, id: "main", appServer: v }).then(() => toast(v ? `Le app useranno ${v}` : "Le app useranno questo server"));
    });
    $("#agency")?.addEventListener("change", (e) => save("settings", { ...state.settings, id: "main", agencyName: e.target.value.trim().slice(0, 80) }).then(() => toast("Nome dell'agenzia salvato")));
    $("#logout-btn").addEventListener("click", (e) => logout(e.currentTarget, ob + ph));
    if (isAdmin()) { bindSettingsExtras(); paintActivity(); }
  }

  // ---------- Person detail ----------
  let detailId = null;
  function renderDetail(id) {
    const p = state.people.find((x) => x.id === id);
    if (!p) { $("#d-detail").close(); return; }
    const b = balances().get(id);
    $("#dt-title").textContent = p.name;
    const sortD = (a, c) => (c.date || "").localeCompare(a.date || "");
    const shifts = state.shifts.filter((s) => s.personId === id).sort(sortD);
    const pays = allPayments(id).sort(sortD);
    const recs = state.receipts.filter((s) => s.personId === id).sort(sortD);
    if (!seesPay(id)) {
      $("#dt-body").innerHTML = `
      <dl class="kv">
        <dt>Ruolo</dt><dd>${roleLabel(p.role)}${p.speciality ? " · " + esc(p.speciality) : ""}</dd>
        <dt>Posizione</dt><dd>${p.location ? `${esc(p.location)} <span class="muted">· ${ago(p.locationAt)}</span>` : `<span class="muted">Sconosciuta</span>`}</dd>
        ${p.phone ? `<dt>Telefono</dt><dd class="mono">${esc(p.phone)}</dd>` : ""}
      </dl>
      <p class="muted">Ore, compensi e pagamenti dei colleghi sono visibili solo all'ufficio.</p>`;
      return;
    }
    const fees = state.jobs.map((j) => ({ j, amount: jobFee(j, id) })).filter((f) => f.amount !== null).sort((a, c) => byStart(c.j, a.j));
    $("#dt-body").innerHTML = `
      <dl class="kv">
        <dt>Ruolo</dt><dd>${roleLabel(p.role)}${p.speciality ? " · " + esc(p.speciality) : ""}</dd>
        <dt>Paga</dt><dd class="mono">${esc(termsText(personTerms(p)))}</dd>
        <dt>Pagare a</dt><dd class="paycoords">${coordsHtml(p)}${canEditCoords(id) ? `<br>${coordsBtn(p)}` : ""}</dd>
        <dt>Posizione</dt><dd>${p.location ? `${esc(p.location)} <span class="muted">· ${ago(p.locationAt)}</span>` : `<span class="muted">Sconosciuta</span>`}</dd>
        ${p.phone ? `<dt>Telefono</dt><dd class="mono">${esc(p.phone)}</dd>` : ""}
      </dl>
      <div class="detail-figs">
        <div><span class="eyebrow">Guadagnato</span><span class="v">${money(b.earned)}</span></div>
        <div><span class="eyebrow">Compensi pagati</span><span class="v">${money(b.paid)}</span></div>
        <div><span class="eyebrow">Ricevute da rimborsare</span><span class="v">${money(b.rec)}</span></div>
        <div><span class="eyebrow">Da pagare ora</span><span class="v ${b.owed > 0.004 ? "owed" : "paid"}">${money(b.owed)}</span></div>
      </div>
      <div class="sheet-foot">
        <button class="btn sm" type="button" data-act="add-shift" data-id="${id}">${ICON.clock}Registra ore</button>
        <button class="btn sm" type="button" data-act="add-receipt" data-id="${id}">${ICON.cam}Aggiungi ricevuta</button>
        <button class="btn sm" type="button" data-act="statement" data-id="${id}">${ICON.doc}Estratto conto</button>
        ${isAdmin() ? `<button class="btn sm" type="button" data-act="pa-open" data-id="${id}">${ICON.person}Contratto e dati</button>` : ""}
        ${isAdmin() ? `<button class="btn sm primary" type="button" data-act="add-payment" data-id="${id}" ${b.owed > 0.004 ? "" : "disabled"}>${ICON.card}Registra pagamento</button>` : ""}
      </div>
      ${fees.length ? `<h4 class="eyebrow">Compensi per lavoro</h4>
      <div class="tablebox"><table><thead><tr><th>Data</th><th>Lavoro</th><th class="n">Compenso</th></tr></thead><tbody>
        ${fees.map((f) => `<tr><td>${jobRange(f.j)}</td><td><button class="btn quiet sm" type="button" data-act="job-open" data-id="${f.j.id}">${esc(jobLabel(f.j))}</button>${paidByClient(f.j, id) ? `<span class="sub">lo paga il cliente</span>` : jobEnd(f.j) > isoDay() ? `<span class="sub">dovuto a fine lavoro</span>` : ""}</td><td class="n">${money(f.amount)}${feeBtn(f.j, id, "Modifica")}</td></tr>`).join("")}
      </tbody></table></div>` : ""}
      <h4 class="eyebrow">Ore · ${hrs(b.hAll)} in totale${b.hPend ? ` · + ${hrs(b.hPend)} in attesa di approvazione` : ""}</h4>
      ${shifts.length ? `<div class="tablebox"><table><thead><tr><th>Data</th><th>Lavoro · posizione</th><th class="n">Ore</th><th class="n">Guadagnato</th></tr></thead><tbody>
        ${shifts.slice(0, 60).map((s) => `<tr><td>${fmtShort(s.date)}${approvalPill(s) ? `<span class="sub">${approvalPill(s)}</span>` : ""}</td><td>${esc(s.job || "—")}${s.location ? `<span class="sub">${esc(s.location)}</span>` : ""}</td><td class="n">${hrs(s.hours)}${otSub(s)}</td><td class="n">${money(shiftPay(s).amount)}</td></tr>`).join("")}
      </tbody></table></div>` : `<p class="muted">Nessuna ora registrata.</p>`}
      <h4 class="eyebrow">Ricevute</h4>
      ${recs.length ? `<div class="tablebox"><table><thead><tr><th>Data</th><th>Per</th><th class="n">Importo</th><th>Stato</th></tr></thead><tbody>
        ${recs.map((r) => `<tr><td>${fmtShort(r.date)}</td><td><button class="btn quiet sm" type="button" data-act="view-receipt" data-id="${r.id}">${esc(r.description || "Ricevuta")}</button></td><td class="n">${money(r.amount)}</td><td>${r.status === "reimbursed" ? `<span class="pill paid">Rimborsato</span>` : `<span class="pill owed">Da rimborsare</span>`}</td></tr>`).join("")}
      </tbody></table></div>` : `<p class="muted">Nessuna ricevuta.</p>`}
      <h4 class="eyebrow">Pagamenti</h4>
      ${pays.length ? `<div class="tablebox"><table><thead><tr><th>Data</th><th>Metodo</th><th class="n">Compensi</th><th class="n">Ricevute</th></tr></thead><tbody>
        ${pays.map((x) => `<tr><td>${fmtShort(x.date)}</td><td>${esc(methodLabel(x.method))}${x.note ? `<span class="sub">${esc(x.note)}</span>` : ""}</td><td class="n">${money(x.amount)}</td><td class="n">${x.receiptsAmount ? money(x.receiptsAmount) : "—"}</td></tr>`).join("")}
      </tbody></table></div>` : `<p class="muted">Ancora nessun pagamento.</p>`}`;
  }

  // ---------- Sync indicator ----------
  async function paintSync() {
    const el = $("#sync"), txt = $("#sync-txt"), banner = $("#banner");
    if (!el || !me) return;
    const n = pendingKeys.size + [...localPhotos.values()].filter((p) => !p.uploaded).length;
    let st = "ok", label = sync.last ? `Sincronizzato ${ago(sync.last)}` : "Aggiornato";
    if (sync.busy) { st = "syncing"; label = "Sincronizzazione…"; }
    else if (sync.authLost) { st = "error"; label = "Accedi per sincronizzare"; }
    else if (!sync.online) { st = "offline"; label = n ? `Offline · ${n} ${n === 1 ? "salvata" : "salvate"} qui` : "Offline"; }
    else if (sync.error) { st = "error"; label = "Problema di sincronizzazione"; }
    else if (n) { st = "syncing"; label = `${n} da inviare`; }
    el.dataset.state = st; txt.textContent = label;
    el.title = sync.error || (st === "offline" ? "Nessuna connessione. Tutto ciò che aggiungi resta su questo dispositivo e viene inviato quando torni online." : "Sincronizza ora");

    const bt = $("#banner-btn");
    if (sync.authLost) {
      banner.hidden = false; banner.className = "banner risk";
      $("#banner-txt").textContent = n ? (n === 1 ? "Il tuo accesso è scaduto. Accedi di nuovo per inviare la modifica salvata su questo dispositivo." : `Il tuo accesso è scaduto. Accedi di nuovo per inviare le ${n} modifiche salvate su questo dispositivo.`) : "Il tuo accesso è scaduto. Accedi di nuovo per vedere gli ultimi aggiornamenti.";
      bt.hidden = false; bt.textContent = "Accedi"; bt.onclick = () => showAuth("login", true);
    } else if (!sync.online && n) {
      banner.hidden = false; banner.className = "banner";
      $("#banner-txt").textContent = (n === 1 ? "Sei offline. 1 modifica è salvata su questo dispositivo e verrà inviata quando torni online." : `Sei offline. ${n} modifiche sono salvate su questo dispositivo e verranno inviate quando torni online.`);
      bt.hidden = true;
    } else banner.hidden = true;
  }

  // ---------- Sheets ----------
  function openSheet(id) { const d = $(id); if (!d.open) d.showModal(); return d; }
  document.addEventListener("click", (e) => {
    const c = e.target.closest("[data-close]"); if (c) c.closest("dialog").close();
  });
  // Tap outside a sheet closes it.
  $$("dialog").forEach((d) => d.addEventListener("click", (e) => { if (e.target === d) d.close(); }));

  function personOptions(sel, selected) {
    sel.innerHTML = state.people.slice().sort(byName).map((p) => `<option value="${p.id}">${esc(p.name)} · ${roleLabel(p.role)}</option>`).join("");
    if (selected && state.people.some((p) => p.id === selected)) sel.value = selected;
  }
  function needPeople() {
    if (state.people.length) return false;
    if (isAdmin()) { toast("Prima aggiungi una persona"); openPerson(); } else toast("Prima un amministratore deve aggiungere la squadra.");
    return true;
  }
  async function attempt(form, errEl, fn) {
    const btn = form.querySelector('[type="submit"]');
    btn.disabled = true; showErr(errEl, "");
    try { await fn(); }
    catch (e) { console.error(e); showErr(errEl, e.msg || "Impossibile salvare su questo dispositivo. Libera un po' di spazio e riprova."); }
    finally { btn.disabled = false; }
  }
  // Destructive buttons ask twice instead of using a popup.
  function armed(btn, label, fn) {
    if (btn.classList.contains("armed")) { clearTimeout(btn.t); btn.classList.remove("armed"); btn.textContent = btn.dataset.label; fn(); return; }
    btn.dataset.label = btn.textContent; btn.textContent = label; btn.classList.add("armed");
    btn.t = setTimeout(() => { btn.classList.remove("armed"); btn.textContent = btn.dataset.label; }, 4000);
  }
  function disarm(btn, text) { clearTimeout(btn.t); btn.classList.remove("armed"); btn.textContent = text; }

  // Quick-add
  function openQuick() {
    const opts = [
      ["add-shift", ICON.clock, "Registra ore", "Convocazione, fine e lavoro"],
      ["add-receipt", ICON.cam, "Ricevuta", "Fotografa una spesa"],
      ["loc", ICON.pin, "Posizione", "Aggiorna una posizione"],
    ];
    if (isAdmin()) opts.push(["add-payment", ICON.card, "Pagamento", "Registra un pagamento"]);
    else opts.push(["goto-hours", ICON.clock, "Le mie ore", "Vedi cosa è registrato"]);
    const self = staffMe() ? myPerson().id : "";
    $("#quick").innerHTML = opts.map(([a, i, t, s]) => `<button type="button" data-act="${a}"${self && ["add-shift", "add-receipt", "loc"].includes(a) ? ` data-id="${self}"` : ""}>${i}<div><b>${t}</b><span>${s}</span></div></button>`).join("");
    openSheet("#d-quick");
  }

  // Person pay terms (admin form). Returns the terms, or an error message.
  function personFormTerms() {
    const v = (id) => $(id).value.trim(), n = (id) => parseFloat($(id).value);
    const day = $("#pf-paytype").value === "day";
    const rate = day && v("#pf-rate") === "" ? 0 : n("#pf-rate");
    const otAfter = v("#pf-otafter") === "" ? 0 : n("#pf-otafter");
    const otMult = v("#pf-otmult") === "" ? 1.5 : n("#pf-otmult");
    if (!(rate >= 0)) return day ? "La tariffa oraria non può essere negativa." : "Inserisci una tariffa oraria. Usa 0 per i ruoli non retribuiti.";
    if (!(otAfter >= 0 && otAfter < 24)) return "Lo straordinario parte dopo un numero di ore tra 0 e 24. Lascia vuoto per nessuno straordinario.";
    if (otAfter && !(otMult >= 1 && otMult <= 5)) return "Lo straordinario paga tra 1× e 5× la tariffa oraria.";
    const t = { payType: day ? "day" : "hourly", rate: round2(rate), dayRate: 0, halfDayRate: 0, halfDayUnder: 0, otAfter: round2(otAfter), otMult: otMult >= 1 && otMult <= 5 ? round2(otMult) : 1.5 };
    if (!day) return t;
    const dr = n("#pf-dayrate"), hr = v("#pf-halfrate") === "" ? 0 : n("#pf-halfrate"), hu = v("#pf-halfunder") === "" ? 0 : n("#pf-halfunder");
    if (!(dr > 0)) return "Inserisci la tariffa giornaliera.";
    if (hr || hu) {
      if (!(hr > 0)) return "Inserisci la tariffa di mezza giornata, oppure cancella le ore sotto cui si applica.";
      if (!(hu > 0 && hu <= 24)) return "Inserisci quante ore valgono come mezza giornata.";
    }
    if (otAfter && !(rate > 0)) return "Inserisci la tariffa oraria con cui si paga lo straordinario.";
    return { ...t, dayRate: round2(dr), halfDayRate: round2(hr), halfDayUnder: round2(hu) };
  }
  function fillPersonTerms(p) {
    const t = payTerms(p);
    $("#pf-paytype").value = t.payType;
    $("#pf-dayrate").value = t.dayRate || "";
    $("#pf-halfrate").value = t.halfDayRate || ""; $("#pf-halfunder").value = t.halfDayUnder || "";
    $("#pf-otafter").value = t.otAfter || ""; $("#pf-otmult").value = p.otMult ? t.otMult : 1.5;
    $("#pf-more").open = !!(t.otAfter || t.halfDayRate);
    personTermsUI();
  }
  function personTermsUI() {
    const day = $("#pf-paytype").value === "day", model = $("#pf-role").value === "model";
    $("#pf-terms-wrap").hidden = $("#pf-paytype-wrap").hidden = model; // a model's pay is set on each job
    $("#pf-jobpay").hidden = !model;
    $("#pf-day-wrap").hidden = $("#pf-half-wrap").hidden = !day;
    $('label[for="pf-rate"]').textContent = day ? "Tariffa oraria per lo straordinario" : "Tariffa oraria";
    $("#pf-rate").placeholder = day ? "Solo per lo straordinario" : "";
    const t = model ? "" : personFormTerms();
    $("#pf-terms").textContent = typeof t === "string" ? "" : `Paga ${termsText(t)}. Ogni turno mantiene le condizioni con cui è stato registrato.`;
  }
  $("#d-person form").addEventListener("input", personTermsUI);
  $("#pf-paytype").addEventListener("change", personTermsUI);
  $("#pf-role").addEventListener("change", personTermsUI);

  // Person
  let editingPerson = null;
  function openPerson(id) {
    if (!isAdmin()) return;
    editingPerson = id || null;
    const p = state.people.find((x) => x.id === id) || {};
    $("#pf-title").textContent = id ? `Modifica ${p.name}` : "Aggiungi persona";
    $("#pf-name").value = p.name || ""; $("#pf-role").value = p.role || "model"; $("#pf-rate").value = p.rate ?? "";
    fillPersonTerms(p);
    $("#pf-spec").value = p.speciality || ""; $("#pf-loc").value = p.location || ""; $("#pf-phone").value = p.phone || "";
    $("#pf-holder").value = p.payHolder || ""; $("#pf-iban").value = ibanFmt(p.iban); $("#pf-other").value = p.payOther || "";
    $("#pf-del").hidden = !id; disarm($("#pf-del"), "Elimina");
    showErr($("#pf-err"), "");
    openSheet("#d-person"); $("#pf-name").focus();
  }
  $("#d-person form").addEventListener("submit", (e) => {
    e.preventDefault();
    const form = e.currentTarget, err = $("#pf-err");
    const name = $("#pf-name").value.trim();
    if (!name) return showErr(err, "Inserisci il nome.");
    const prevP = state.people.find((x) => x.id === editingPerson);
    const terms = $("#pf-role").value === "model" ? (prevP ? {} : payTerms()) : personFormTerms();
    if (typeof terms === "string") return showErr(err, terms);
    const iban = $("#pf-iban").value.replace(/\s+/g, "").toUpperCase();
    if (iban && !ibanOk(iban)) { $("#pf-iban").focus(); return showErr(err, "Questo IBAN non è valido: controlla lettere e cifre. Se non è un IBAN, scrivilo in «Altro»."); }
    attempt(form, err, async () => {
      const prev = prevP;
      const location = $("#pf-loc").value.trim();
      const data = { ...(prev || {}), name, role: $("#pf-role").value, ...terms, speciality: $("#pf-spec").value.trim(), phone: $("#pf-phone").value.trim(), location,
        payHolder: $("#pf-holder").value.trim(), iban, payOther: $("#pf-other").value.trim() };
      if (!prev || (prev.location || "") !== location) data.locationAt = Date.now();
      await save("people", data);
      $("#d-person").close(); toast(prev ? "Salvato" : `${name} aggiunto/a alla squadra`);
    });
  });
  $("#pf-del").addEventListener("click", (e) => {
    const btn = e.currentTarget, id = editingPerson;
    const related = ["shifts", "payments", "receipts"].flatMap((c) => state[c].filter((r) => r.personId === id).map((r) => [c, r]));
    armed(btn, related.length ? `Eliminare con ${related.length === 1 ? "1 voce" : `${related.length} voci`}?` : "Tocca di nuovo per eliminare", async () => {
      for (const [c, r] of related) await remove(c, r);
      await remove("people", state.people.find((p) => p.id === id));
      $("#d-person").close(); toast("Eliminato");
    });
  });

  // Payment details
  let coordsFor = null;
  function openCoords(pid) {
    const p = state.people.find((x) => x.id === pid);
    if (!p || !canEditCoords(pid)) return;
    coordsFor = pid;
    $("#co-who").textContent = p.name;
    $("#co-holder").value = p.payHolder || ""; $("#co-iban").value = ibanFmt(p.iban); $("#co-other").value = p.payOther || "";
    showErr($("#co-err"), "");
    openSheet("#d-coords"); $("#co-holder").focus();
  }
  $("#d-coords form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#co-err"), p = state.people.find((x) => x.id === coordsFor);
    if (!p) return $("#d-coords").close();
    const iban = $("#co-iban").value.replace(/\s+/g, "").toUpperCase();
    if (iban && !ibanOk(iban)) return showErr(err, "Questo IBAN non è valido: controlla lettere e cifre. Se non è un IBAN, scrivilo in «Altro».");
    attempt(e.currentTarget, err, async () => {
      await save("people", { ...p, payHolder: $("#co-holder").value.trim(), iban, payOther: $("#co-other").value.trim() });
      $("#d-coords").close();
      if ($("#d-pay").open) paintPayCoords();
      toast("Coordinate di pagamento salvate");
    });
  });

  // Location check-in
  let locId = null;
  function openLoc(id) {
    if (needPeople()) return;
    locId = id || null;
    $("#lf-person-wrap").hidden = !!id;
    personOptions($("#lf-person"), id || state.people[0]?.id);
    const fill = () => { const p = state.people.find((x) => x.id === (locId || $("#lf-person").value)); $("#lf-who").textContent = p ? p.name.split(" ")[0] : "?"; $("#lf-loc").value = p?.location || ""; };
    $("#lf-person").onchange = fill; fill();
    paintPlaces();
    showErr($("#lf-err"), "");
    openSheet("#d-loc"); $("#lf-loc").focus(); $("#lf-loc").select();
  }
  $("#d-loc form").addEventListener("submit", (e) => {
    e.preventDefault();
    const id = locId || $("#lf-person").value;
    attempt(e.currentTarget, $("#lf-err"), async () => {
      const p = state.people.find((x) => x.id === id);
      await save("people", { ...p, location: $("#lf-loc").value.trim(), locationAt: Date.now() });
      $("#d-loc").close(); toast(`Posizione di ${p.name.split(" ")[0]} aggiornata`);
    });
  });

  // Hours
  let editingShift = null;
  function calcHours() {
    const a = $("#sf-start").value, b = $("#sf-end").value;
    if (a && b) {
      const [ah, am] = a.split(":").map(Number), [bh, bm] = b.split(":").map(Number);
      let mins = bh * 60 + bm - (ah * 60 + am); if (mins <= 0) mins += 1440; // wrap after midnight
      $("#sf-hours").value = Math.round(mins / 15) / 4;
    }
    shiftCalc();
  }
  // The pay terms this shift is logged under. The rate box edits the main rate of those terms
  // (hourly rate, or day rate); overtime and half-day rules come with the person.
  let sfTerms = payTerms();
  function setShiftTerms(t) {
    sfTerms = t;
    $('label[for="sf-rate"]').textContent = t.payType === "day" ? "Tariffa giornaliera" : "Tariffa oraria";
    $("#sf-rate").value = t.payType === "day" ? t.dayRate : t.rate;
    const byJob = !t.rate && !t.dayRate && isModel(state.people.find((x) => x.id === $("#sf-person").value));
    $("#sf-rate").closest(".field").hidden = byJob; // models are paid the fee on the job
  }
  // Terms a new shift starts from: none for a model.
  const newShiftTerms = (p) => (isModel(p) ? payTerms() : payTerms(p));
  function shiftFormTerms() {
    const r = round2(parseFloat($("#sf-rate").value) || 0);
    return sfTerms.payType === "day" ? { ...sfTerms, dayRate: r } : { ...sfTerms, rate: r };
  }
  function shiftCalc() {
    const h = parseFloat($("#sf-hours").value) || 0, r = parseFloat($("#sf-rate").value) || 0;
    const el = $("#sf-calc"); el.hidden = !(h && r);
    el.textContent = payExplain(h, shiftFormTerms());
  }
  function openShift(personId, shiftId) {
    if (needPeople()) return;
    editingShift = shiftId || null;
    const s = state.shifts.find((x) => x.id === shiftId) || {};
    personOptions($("#sf-person"), s.personId || personId || ui.hPerson || state.people.slice().sort(byName)[0]?.id);
    const p = state.people.find((x) => x.id === $("#sf-person").value);
    $("#sf-title").textContent = shiftId ? "Modifica ore" : "Registra ore";
    $("#sf-date").value = s.date || isoDay();
    $("#sf-start").value = s.start || ""; $("#sf-end").value = s.end || "";
    $("#sf-hours").value = s.hours ?? "";
    setShiftTerms(shiftId ? payTerms(s) : newShiftTerms(p));
    $("#sf-rate").readOnly = !isAdmin() && !!p; // staff use the agreed rate
    $("#sf-job").value = s.job || "";
    $("#sf-loc").value = shiftId ? s.location || "" : p?.location || "";
    $("#sf-del").hidden = !shiftId; disarm($("#sf-del"), "Elimina");
    showErr($("#sf-err"), ""); shiftCalc();
    jobFillShift(s, shiftId); // booking select; pre-fills when logging from a job
    openSheet("#d-shift");
  }
  $("#sf-person").addEventListener("change", () => {
    const p = state.people.find((x) => x.id === $("#sf-person").value);
    if (editingShift) { // moved to someone else: their terms, as the server does for staff
      const s = state.shifts.find((x) => x.id === editingShift);
      if (p && s) setShiftTerms(p.id === s.personId ? payTerms(s) : newShiftTerms(p));
      return shiftCalc();
    }
    if (p) { setShiftTerms(newShiftTerms(p)); $("#sf-loc").value = p.location || ""; }
    shiftCalc();
  });
  $("#sf-start").addEventListener("change", calcHours);
  $("#sf-end").addEventListener("change", calcHours);
  $("#sf-hours").addEventListener("input", shiftCalc);
  $("#sf-rate").addEventListener("input", shiftCalc);
  $("#d-shift form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#sf-err");
    const hours = parseFloat($("#sf-hours").value), rate = parseFloat($("#sf-rate").value), date = $("#sf-date").value;
    if (!date) return showErr(err, "Scegli la data del lavoro.");
    if (!(hours > 0) || hours > 24) return showErr(err, "Inserisci tra 0,25 e 24 ore, oppure compila convocazione e fine.");
    if (!(rate >= 0)) return showErr(err, sfTerms.payType === "day" ? "Inserisci la tariffa giornaliera." : "Inserisci la tariffa oraria.");
    attempt(e.currentTarget, err, async () => {
      const prev = state.shifts.find((x) => x.id === editingShift);
      const personId = $("#sf-person").value, location = $("#sf-loc").value.trim();
      await save("shifts", { ...(prev || {}), personId, date, hours: round2(hours), ...shiftFormTerms(), start: $("#sf-start").value, end: $("#sf-end").value, job: $("#sf-job").value.trim(), location, jobId: $("#sf-jobid").value || "" });
      const p = state.people.find((x) => x.id === personId);
      if (!prev && date === isoDay() && location && p && (p.location || "") !== location) await save("people", { ...p, location, locationAt: Date.now() });
      $("#d-shift").close();
      toast(prev ? "Ore aggiornate" : `${hrs(hours)} registrate per ${personName(personId)}${sync.online ? "" : " · salvate su questo dispositivo"}`);
    });
  });
  $("#sf-del").addEventListener("click", (e) => {
    const btn = e.currentTarget;
    armed(btn, "Tocca di nuovo per eliminare", async () => {
      await remove("shifts", state.shifts.find((s) => s.id === editingShift));
      $("#d-shift").close(); toast("Voce eliminata");
    });
  });

  // Receipts
  let picked = null, pickedUrl = null;
  function setPicked(blob, name) {
    picked = blob;
    if (pickedUrl) URL.revokeObjectURL(pickedUrl); pickedUrl = null;
    const pv = $("#rf-preview");
    if (!blob) { pv.hidden = true; pv.innerHTML = ""; $("#rf-capture").hidden = false; return; }
    $("#rf-capture").hidden = true; pv.hidden = false;
    if (blob.type.startsWith("image/")) { pickedUrl = URL.createObjectURL(blob); pv.innerHTML = `<img alt="Anteprima ricevuta" src="${pickedUrl}">`; }
    else pv.innerHTML = `<div class="pdf">${esc(name || "PDF")}</div>`;
    pv.insertAdjacentHTML("beforeend", `<button class="btn sm" type="button" id="rf-retake">Rifai</button>`);
    $("#rf-retake").onclick = () => setPicked(null);
  }
  function openReceipt(personId) {
    if (needPeople()) return;
    personOptions($("#rf-person"), personId || ui.rPerson || state.people.slice().sort(byName)[0]?.id);
    setPicked(null);
    $("#rf-amount").value = ""; $("#rf-date").value = isoDay(); $("#rf-desc").value = "";
    const rc = $("#rf-cat");
    if (!rc.options.length) rc.innerHTML = CATS.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join("");
    rc.value = ui.lastCat || "travel";
    showErr($("#rf-err"), "");
    jobFillReceipt($("#rf-person").value); // optional job link
    openSheet("#d-receipt");
  }
  // Resize phone photos to a sharp 2000px JPEG: readable, a fraction of the size.
  async function shrink(file) {
    if (!file.type.startsWith("image/") || file.type === "image/gif" || file.type === "image/svg+xml") return file;
    try {
      const bmp = await createImageBitmap(file);
      const s = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
      if (s === 1 && file.size < 1.2e6 && /^image\/(jpeg|png|webp)$/.test(file.type)) return file;
      const c = document.createElement("canvas");
      c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
      return (await new Promise((r) => c.toBlob(r, "image/jpeg", 0.84))) || file;
    } catch { return file; }
  }
  async function onFile(input) {
    const f = input.files?.[0]; input.value = "";
    if (!f) return;
    if (!/^image\//.test(f.type) && f.type !== "application/pdf") return showErr($("#rf-err"), "Usa una foto o un PDF.");
    showErr($("#rf-err"), "");
    const blob = await shrink(f);
    if (blob.size > 15 * 1024 * 1024) return showErr($("#rf-err"), "Il file supera i 15 MB. Rifai la foto o scegli un file più piccolo.");
    if (!["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(blob.type)) return showErr($("#rf-err"), "Questo formato di foto non è leggibile qui. Prova a rifarla o salvala come JPEG.");
    setPicked(blob, f.name);
  }
  $("#rf-cam").addEventListener("click", () => $("#rf-cam-in").click());
  $("#rf-pick").addEventListener("click", () => $("#rf-file-in").click());
  $("#rf-cam-in").addEventListener("change", (e) => onFile(e.target));
  $("#rf-file-in").addEventListener("change", (e) => onFile(e.target));
  $("#d-receipt form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#rf-err");
    const amount = parseFloat($("#rf-amount").value), date = $("#rf-date").value;
    if (!(amount > 0)) return showErr(err, "Inserisci l'importo della ricevuta.");
    if (!date) return showErr(err, "Scegli la data della ricevuta.");
    attempt(e.currentTarget, err, async () => {
      const id = uid();
      if (picked) await idb.put("photos", { id, blob: picked, type: picked.type, uploaded: false, savedAt: Date.now() });
      ui.lastCat = $("#rf-cat").value;
      await save("receipts", { id, category: $("#rf-cat").value, personId: $("#rf-person").value, amount: round2(amount), date, description: $("#rf-desc").value.trim(), jobId: $("#rf-job").value || "", status: "pending", hasPhoto: !!picked, photoType: picked?.type || null, photoUploaded: false });
      $("#d-receipt").close(); setPicked(null);
      toast(`Ricevuta da ${money(amount)} salvata${sync.online ? "" : " su questo dispositivo"}`);
    });
  });

  function openView(id) {
    const r = state.receipts.find((x) => x.id === id); if (!r) return;
    $("#vw-title").textContent = `${money(r.amount)} · ${personName(r.personId)}`;
    const src = r.hasPhoto ? photoSrc(r) : null;
    const media = !r.hasPhoto ? `<div class="empty"><p>A questa ricevuta non è allegata nessuna foto.</p></div>`
      : !src ? `<div class="empty"><p>La foto è ancora sul telefono che l'ha scattata. Comparirà quando quel telefono tornerà online.</p></div>`
      : r.photoType === "application/pdf" ? `<div class="empty"><p>Questa ricevuta è un PDF.</p><a class="btn" href="${esc(src)}" target="_blank" rel="noopener">Apri PDF</a></div>`
      : `<a href="${esc(src)}" target="_blank" rel="noopener"><img src="${esc(src)}" alt="Foto della ricevuta"></a>`;
    const canChange = isAdmin() || (r.by === me.id && r.status !== "reimbursed");
    $("#vw-body").innerHTML = `${media}
      <dl class="kv">
        <dt>Per</dt><dd>${esc(r.description || "—")}</dd>
        <dt>Pagato da</dt><dd>${esc(personName(r.personId))}</dd>
        <dt>Categoria</dt><dd><span class="cat c-${catOf(r)}">${esc(catLabel(catOf(r)))}</span></dd>
        <dt>Data</dt><dd>${fmtDate(r.date)}</dd>
        ${receiptJobRow(r)}
        <dt>Stato</dt><dd>${r.status === "reimbursed" ? `<span class="pill paid">Rimborsato${r.reimbursedAt ? " · " + fmtDate(r.reimbursedAt) : ""}</span>` : `<span class="pill owed">Da rimborsare</span>`}</dd>
      </dl>
      <div class="err" id="vw-err" hidden></div>
      ${canChange ? `<div class="sheet-foot">
        <button class="btn danger left" type="button" id="vw-del">Elimina</button>
        ${isAdmin() ? (r.status === "reimbursed" ? `<button class="btn" type="button" id="vw-undo">Segna come non rimborsato</button>` : `<button class="btn primary" type="button" id="vw-done">Segna come rimborsato</button>`) : ""}
      </div>` : ""}`;
    $("#vw-done")?.addEventListener("click", async () => { await save("receipts", { ...r, status: "reimbursed", reimbursedAt: isoDay() }); $("#d-view").close(); toast("Segnato come rimborsato"); });
    $("#vw-undo")?.addEventListener("click", async () => { await save("receipts", { ...r, status: "pending", reimbursedAt: null }); $("#d-view").close(); toast("Di nuovo tra le ricevute da rimborsare"); });
    $("#vw-del")?.addEventListener("click", (e) => armed(e.currentTarget, "Tocca di nuovo per eliminare", async () => {
      await idb.del("photos", r.id).catch(() => {});
      await remove("receipts", r); $("#d-view").close(); toast("Ricevuta eliminata");
    }));
    openSheet("#d-view");
  }

  // Payments
  function payInfo() {
    const pid = $("#yf-person").value, b = balances().get(pid); if (!b) return;
    const open = state.receipts.filter((r) => r.personId === pid && r.status !== "reimbursed");
    $("#yf-bal").textContent = `Compensi dovuti ${money(Math.max(0, b.wageDue))}${b.rec ? ` · ricevute ${money(b.rec)}` : ""} · da pagare ${money(b.owed)}`;
    $("#yf-amount").value = Math.max(0, b.wageDue).toFixed(2);
    $("#yf-rec-wrap").hidden = !open.length;
    paintPayCoords();
    $("#yf-rec-lbl").textContent = (open.length === 1 ? `Rimborsa anche 1 ricevuta (${money(b.rec)}) con questo pagamento` : `Rimborsa anche ${open.length} ricevute (${money(b.rec)}) con questo pagamento`);
  }
  function paintPayCoords() {
    const p = state.people.find((x) => x.id === $("#yf-person").value); if (!p) return;
    $("#yf-coords").innerHTML = hasCoords(p) ? `<span class="eyebrow">Pagare a</span>${coordsHtml(p)} ${coordsBtn(p)}` : `<span class="muted">Coordinate di pagamento non indicate.</span> ${coordsBtn(p)}`;
  }
  let payJob = "";
  function payJobs() {
    const pid = $("#yf-person").value, sel = $("#yf-job");
    const jobs = state.jobs.filter((j) => !j.archived && ((j.people || []).includes(pid) || state.shifts.some((x) => x.jobId === j.id && x.personId === pid))).sort((a, b) => byStart(b, a));
    sel.innerHTML = `<option value="">Nessun lavoro in particolare</option>` + jobs.map((j) => { const c = crewPay(j).find((x) => x.pid === pid); return `<option value="${j.id}">${esc(jobLabel(j))} · ${fmtShort(j.date)}${c && c.done ? " · già pagato" : c && c.due ? ` · da pagare ${money(c.due)}` : ""}</option>`; }).join("");
    sel.value = jobs.some((j) => j.id === payJob) ? payJob : "";
    $("#yf-job-wrap").hidden = !jobs.length;
    payForJob();
  }
  function payForJob() {
    const j = state.jobs.find((x) => x.id === $("#yf-job").value), pid = $("#yf-person").value;
    const jn = $("#yf-jobnote"), pn = (j?.payNote || "").trim();
    jn.hidden = !pn; jn.innerHTML = pn ? `<b>Note sui pagamenti del lavoro:</b> ${esc(pn)}` : "";
    if (!j) return payInfo();
    const c = crewPay(j).find((x) => x.pid === pid);
    // Never suggest more than the person is still owed overall: a payment not tied to a job may have covered it.
    const left = Math.max(0, balances().get(pid)?.wageDue || 0);
    $("#yf-amount").value = (!c ? 0 : c.later ? c.due : Math.min(c.due, left)).toFixed(2);
    if (!$("#yf-note").value.trim() || $("#yf-note").dataset.auto === "1") { $("#yf-note").value = jobLabel(j); $("#yf-note").dataset.auto = "1"; }
  }
  $("#yf-job").addEventListener("change", () => { payJob = $("#yf-job").value; if (!payJob && $("#yf-note").dataset.auto === "1") $("#yf-note").value = ""; payForJob(); });
  $("#yf-note").addEventListener("input", () => { $("#yf-note").dataset.auto = ""; });
  function openPay(personId, jobId) {
    if (!isAdmin() || needPeople()) return;
    payJob = jobId || "";
    const bal = balances();
    personOptions($("#yf-person"), personId || ui.pPerson || state.people.slice().sort(byName).find((p) => (bal.get(p.id)?.owed || 0) > 0.004)?.id || state.people[0]?.id);
    $("#yf-date").value = isoDay(); $("#yf-note").value = ""; $("#yf-rec").checked = true;
    $("#yf-note").dataset.auto = "";
    showErr($("#yf-err"), ""); payInfo(); payJobs();
    openSheet("#d-pay");
  }
  $("#yf-person").addEventListener("change", () => { payInfo(); payJobs(); });
  $("#d-pay form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#yf-err");
    const pid = $("#yf-person").value, amount = parseFloat($("#yf-amount").value) || 0, date = $("#yf-date").value;
    const recs = $("#yf-rec-wrap").hidden || !$("#yf-rec").checked ? [] : state.receipts.filter((r) => r.personId === pid && r.status !== "reimbursed");
    const recAmt = round2(recs.reduce((a, r) => a + (Number(r.amount) || 0), 0));
    if (!date) return showErr(err, "Scegli la data del pagamento.");
    if (amount < 0) return showErr(err, "L'importo non può essere negativo.");
    if (amount === 0 && !recs.length) return showErr(err, "Inserisci i compensi pagati, oppure spunta la casella delle ricevute.");
    attempt(e.currentTarget, err, async () => {
      await save("payments", { personId: pid, date, amount: round2(amount), method: $("#yf-method").value, note: $("#yf-note").value.trim(), receiptIds: recs.map((r) => r.id), receiptsAmount: recAmt, jobId: $("#yf-job").value || "" });
      for (const r of recs) await save("receipts", { ...r, status: "reimbursed", reimbursedAt: date });
      $("#d-pay").close(); toast(`Registrati ${money(amount + recAmt)} a ${personName(pid)}`);
    });
  });

  // Accounts
  let acctMode = null;
  function openAccount(mode, id) {
    acctMode = { mode, id };
    const a = accounts?.find((x) => x.id === id);
    const reset = mode === "reset";
    $("#af-title").textContent = reset ? `Nuova password per ${a?.name}` : "Aggiungi accesso";
    $("#af-name-wrap").hidden = $("#af-user-wrap").hidden = $("#af-role-wrap").hidden = reset;
    $("#af-pass-lbl").textContent = reset ? "Nuova password" : "Password";
    $("#af-btn").textContent = reset ? "Imposta password" : "Crea accesso";
    $("#af-name").value = ""; $("#af-user").value = ""; $("#af-role").value = "staff"; $("#af-company").value = ""; $("#af-company-wrap").hidden = true;
    $("#af-pass").value = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => "abcdefghjkmnpqrstuvwxyz23456789"[b % 31]).join("") + "-" + [...crypto.getRandomValues(new Uint8Array(4))].map((b) => "23456789"[b % 8]).join("");
    showErr($("#af-err"), "");
    openSheet("#d-account");
  }
  $("#af-role").addEventListener("change", () => { $("#af-company-wrap").hidden = $("#af-role").value !== "client" || acctMode?.mode === "reset"; });
  $("#d-account form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#af-err");
    attempt(e.currentTarget, err, async () => {
      if (acctMode.mode === "reset") await api("/api/users/" + acctMode.id, { body: { password: $("#af-pass").value } });
      else await api("/api/users", { body: { name: $("#af-name").value.trim(), username: $("#af-user").value.trim(), role: $("#af-role").value, company: $("#af-company").value.trim(), password: $("#af-pass").value } });
      $("#d-account").close(); toast(acctMode.mode === "reset" ? "Password cambiata" : "Accesso creato");
      loadAccounts();
    }).catch(() => {});
  });
  $("#d-password form").addEventListener("submit", (e) => {
    e.preventDefault();
    attempt(e.currentTarget, $("#cp-err"), async () => {
      await api("/api/password", { body: { current: $("#cp-cur").value, password: $("#cp-new").value } });
      $("#d-password").close(); toast("Password cambiata");
    });
  });

  // ---------- Statements ----------
  // A statement is a running account for one person over a period:
  // opening balance + work + receipts added − wages paid − receipts paid back = closing balance.
  // Over all time it equals the board's "owed" figure (earned − wages + receipts not yet reimbursed).
  const agencyName = () => String(state.settings.agencyName || "").trim() || "Lumia";
  const AGENCY_ADDRESS = "Piazza Duomo 20, Milano";
  const agencyAddress = () => (state.settings.agencyAddress ?? AGENCY_ADDRESS).trim();
  const byDateAsc = (a, b) => (a.date || "").localeCompare(b.date || "") || (a.createdAt || 0) - (b.createdAt || 0);
  function statementData(pid, from, to) {
    const inP = (d) => d >= from && d <= to, before = (d) => d < from;
    const person = state.people.find((p) => p.id === pid) || { name: personName(pid) };
    const shifts = state.shifts.filter((s) => s.personId === pid && countsForPay(s));
    const recs = state.receipts.filter((r) => r.personId === pid);
    const pays = allPayments(pid);
    const paidBackOn = (r) => r.reimbursedAt || r.date || "";
    const back = recs.filter((r) => r.status === "reimbursed");
    let opening = 0;
    for (const s of shifts) if (before(s.date || "")) opening += shiftPay(s).amount;
    const fees = earnedFees(pid);
    for (const f of fees) if (before(f.date)) opening += f.amount;
    for (const r of recs) if (before(r.date || "")) opening += Number(r.amount) || 0;
    for (const p of pays) if (before(p.date || "")) opening -= Number(p.amount) || 0;
    for (const r of back) if (before(paidBackOn(r))) opening -= Number(r.amount) || 0;
    // Hours, plus the fee for each job that ended in the period.
    const work = [
      ...shifts.filter((s) => inP(s.date || "")).map((s) => ({ s, pay: shiftPay(s), basis: payExplain(s.hours, shiftTerms(s), false) })),
      ...fees.filter((f) => inP(f.date)).map((f) => ({ s: { date: f.date, job: jobLabel(f.j), location: f.j.location || "", hours: 0, createdAt: Infinity }, fee: true, pay: { amount: f.amount, regularHours: 0, overtimeHours: 0, basis: "job" }, basis: "Compenso del lavoro" })),
    ].sort((a, b) => byDateAsc(a.s, b.s) || 0);
    const added = recs.filter((r) => inP(r.date || "")).sort(byDateAsc);
    const out = pays.filter((p) => inP(p.date || "")).sort(byDateAsc).map((p) => ({ date: p.date, p, wages: Number(p.amount) || 0, recs: [] }));
    for (const r of back) {
      if (!inP(paidBackOn(r))) continue;
      const row = out.find((x) => (x.p?.receiptIds || []).includes(r.id));
      if (row) row.recs.push(r); else out.push({ date: paidBackOn(r), r, wages: 0, recs: [r] });
    }
    out.sort(byDateAsc);
    for (const o of out) o.back = o.recs.reduce((a, r) => a + (Number(r.amount) || 0), 0);
    const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);
    const t = {
      hours: sum(work, (w) => Number(w.s.hours) || 0), reg: sum(work, (w) => w.pay.regularHours), ot: sum(work, (w) => w.pay.overtimeHours),
      earned: sum(work, (w) => w.pay.amount), recAdded: sum(added, (r) => Number(r.amount) || 0), wages: sum(out, (o) => o.wages), back: sum(out, (o) => o.back),
    };
    const closing = opening + t.earned + t.recAdded - t.wages - t.back;
    return { pid, person, from, to, opening, closing, work, added, out, t };
  }
  const lastDay = (m) => { const [y, mo] = m.split("-").map(Number); return `${m}-${pad(new Date(y, mo, 0).getDate())}`; };
  const monthName = (m) => new Date(m + "-01T12:00").toLocaleDateString(locale, { month: "long", year: "numeric" });
  const stUI = { mode: "month", month: isoMonth(), from: "", to: "" };
  function stPeriod() {
    if (stUI.mode === "month") { const m = stUI.month || isoMonth(); return { from: m + "-01", to: lastDay(m), key: m, label: monthName(m) }; }
    let from = stUI.from || isoMonth() + "-01", to = stUI.to || isoDay();
    if (from > to) [from, to] = [to, from];
    return { from, to, key: `${from}_${to}`, label: `${fmtDate(from)} – ${fmtDate(to)}` };
  }
  const sign = (n, s) => `<span class="stmt-sign">${s}</span>${money(n)}`;
  function stmtDoc(st, label) {
    const p = st.person, c = round2(st.closing), ag = esc(agencyName());
    const due = c > 0.004 ? ["owed", `Da pagare a ${esc((p.name || "").split(" ")[0] || "te")}`] : c < -0.004 ? ["over", "Pagato in eccesso"] : ["paid", "Saldato"];
    const n = st.work.length;
    const workRows = st.work.map((w) => `<tr><td>${fmtShort(w.s.date)}</td><td>${esc(w.s.job || "—")}${w.s.location ? `<span class="sub">${esc(w.s.location)}</span>` : ""}</td><td class="n">${w.fee ? "—" : hrs(w.s.hours)}${w.pay.overtimeHours ? `<span class="sub">${hrs(w.pay.overtimeHours)} straord.</span>` : ""}</td><td class="basis">${esc(w.basis)}</td><td class="n">${money(w.pay.amount)}</td></tr>`).join("");
    const recRows = st.added.map((r) => `<tr><td>${fmtShort(r.date)}</td><td>${esc(r.description || "Ricevuta")}</td><td>${r.status === "reimbursed" ? `Rimborsato${r.reimbursedAt ? " " + fmtShort(r.reimbursedAt) : ""}` : "Da rimborsare"}</td><td class="n">${money(r.amount)}</td></tr>`).join("");
    const outRows = st.out.map((o) => `<tr><td>${fmtShort(o.date)}</td><td>${o.p ? `${esc(methodLabel(o.p.method) || "Pagamento")}${o.p.note ? `<span class="sub">${esc(o.p.note)}</span>` : ""}` : `Ricevuta rimborsata<span class="sub">${esc(o.r.description || "Ricevuta")}</span>`}</td><td class="n">${o.wages ? money(o.wages) : "—"}</td><td class="n">${o.back ? money(o.back) : "—"}</td><td class="n">${money(o.wages + o.back)}</td></tr>`).join("");
    const none = (t) => `<p class="stmt-none">${t}</p>`;
    return `<article class="stmt">
      <header class="stmt-top">
        <div class="stmt-from"><b class="stmt-agency">${ag}</b>${agencyAddress() ? `<span class="stmt-addr">${esc(agencyAddress())}</span>` : ""}<span class="stmt-kind">Estratto conto</span></div>
        <dl class="stmt-meta"><div><dt>Periodo</dt><dd>${esc(label)}</dd></div><div><dt>Emesso il</dt><dd>${fmtDate(isoDay())}</dd></div></dl>
      </header>
      <div class="stmt-band">
        <div class="stmt-payee">
          <span class="stmt-k">Intestato a</span>
          <h2 class="stmt-name">${esc(p.name || "")}</h2>
          <p>${p.role ? roleLabel(p.role) : ""}${p.speciality ? " · " + esc(p.speciality) : ""}</p>
          ${p.id ? `<p class="stmt-terms">${esc(termsText(personTerms(p)))}</p>` : ""}
        </div>
        <div class="stmt-due ${due[0]}"><span class="stmt-k">${due[1]}</span><b>${money(c)}</b><span>Saldo al ${fmtDate(st.to)}</span></div>
      </div>
      <div class="stmt-recon">
        <div><span>Saldo iniziale<em>al ${fmtDate(st.from)}</em></span><b>${money(st.opening)}</b></div>
        <div><span>Lavoro<em>${n} ${n === 1 ? "voce" : "voci"} · ${hrs(st.t.hours)}${st.t.ot ? ` di cui ${hrs(st.t.ot)} di straordinario` : ""}</em></span><b>${sign(st.t.earned, "+")}</b></div>
        <div><span>Ricevute aggiunte<em>${st.added.length} ${st.added.length === 1 ? "ricevuta" : "ricevute"}</em></span><b>${sign(st.t.recAdded, "+")}</b></div>
        <div><span>Compensi pagati</span><b>${sign(st.t.wages, "−")}</b></div>
        <div><span>Ricevute rimborsate</span><b>${sign(st.t.back, "−")}</b></div>
        <div class="total"><span>Saldo finale<em>al ${fmtDate(st.to)}</em></span><b>${money(c)}</b></div>
      </div>
      <section class="stmt-sec"><h3>Lavoro</h3>${n ? `<div class="stmt-scroll"><table>
        <thead><tr><th>Data</th><th>Lavoro · posizione</th><th class="n">Ore</th><th>Base di calcolo</th><th class="n">Importo</th></tr></thead>
        <tbody>${workRows}</tbody>
        <tfoot><tr><td colspan="2">${n} ${n === 1 ? "voce" : "voci"}</td><td class="n">${hrs(st.t.hours)}</td><td></td><td class="n">${money(st.t.earned)}</td></tr></tfoot>
      </table></div>` : none("Nessun lavoro in questo periodo.")}</section>
      <section class="stmt-sec"><h3>Ricevute aggiunte</h3>${st.added.length ? `<div class="stmt-scroll"><table>
        <thead><tr><th>Data</th><th>Per</th><th>Stato</th><th class="n">Importo</th></tr></thead>
        <tbody>${recRows}</tbody>
        <tfoot><tr><td colspan="3">${st.added.length} ${st.added.length === 1 ? "ricevuta" : "ricevute"}</td><td class="n">${money(st.t.recAdded)}</td></tr></tfoot>
      </table></div>` : none("Nessuna ricevuta in questo periodo.")}</section>
      <section class="stmt-sec"><h3>Pagamenti</h3>${st.out.length ? `<div class="stmt-scroll"><table>
        <thead><tr><th>Data</th><th>Metodo · nota</th><th class="n">Compensi</th><th class="n">Ricevute</th><th class="n">Totale</th></tr></thead>
        <tbody>${outRows}</tbody>
        <tfoot><tr><td colspan="2">${st.out.length} ${st.out.length === 1 ? "pagamento" : "pagamenti"}</td><td class="n">${money(st.t.wages)}</td><td class="n">${money(st.t.back)}</td><td class="n">${money(st.t.wages + st.t.back)}</td></tr></tfoot>
      </table></div>` : none("Nessun pagamento in questo periodo.")}</section>
      <footer class="stmt-foot"><span>Importi in ${esc(state.settings.currency || "EUR")}. Un saldo positivo è dovuto da ${ag} a ${esc(p.name || "il beneficiario")}; un saldo negativo indica un pagamento in eccesso.</span></footer>
    </article>`;
  }
  // The statement's own CSS rules, lifted from this page's stylesheet, so the downloaded file looks the same.
  function docCss() {
    const out = [];
    for (const sh of document.styleSheets) {
      let rules; try { rules = sh.cssRules; } catch { continue; }
      for (const r of rules) {
        if (r.selectorText === ":root" || (r.selectorText && r.selectorText.includes(".stmt"))) out.push(r.cssText);
        else if (r.conditionText !== undefined && r.cssText.includes(".stmt") && !/prefers-color-scheme/.test(r.conditionText)) out.push(r.cssText);
      }
    }
    return out.join("\n");
  }
  function statementFile(st, label) {
    const title = `${agencyName()} · Estratto conto · ${st.person.name || ""} · ${label}`;
    return `<!doctype html>
<html lang="it"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>
*,*::before,*::after{box-sizing:border-box}
body{margin:0;background:#E8E8E4;color:#121316;font-family:"Instrument Sans",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;font-size:14px;line-height:1.5;-webkit-print-color-adjust:exact;print-color-adjust:exact}
main{padding:32px 16px}
${docCss()}
:root{color-scheme:light}
.stmt{max-width:820px;margin:0 auto}
@media print{body{background:#fff}main{padding:0}}
</style></head>
<body><main>${stmtDoc(st, label)}</main></body></html>`;
  }
  function statementCsv(st, label) {
    const name = st.person.name || "";
    const rows = [["Estratto conto", agencyName(), agencyAddress()], ["Intestato a", name], ["Periodo", label, st.from, st.to], ["Condizioni di pagamento", st.person.id ? termsText(personTerms(st.person)) : ""], ["Emesso il", isoDay()], [],
      ["Data", "Voce", "Dettagli", "Ore", "Ore ordinarie", "Ore di straordinario", "Base di calcolo", "Entrate", "Uscite", "Saldo"]];
    let bal = st.opening;
    rows.push([st.from, "Saldo iniziale", "", "", "", "", "", "", "", round2(bal)]);
    const lines = [
      ...st.work.map((w) => ({ date: w.s.date, o: 0, row: ["Lavoro", [w.s.job, w.s.location].filter(Boolean).join(" · "), w.s.hours, round2(w.pay.regularHours), round2(w.pay.overtimeHours), w.basis], inn: w.pay.amount, out: 0 })),
      ...st.added.map((r) => ({ date: r.date, o: 1, row: ["Ricevuta", r.description || "", "", "", "", ""], inn: Number(r.amount) || 0, out: 0 })),
      ...st.out.map((x) => ({ date: x.date, o: 2, row: [x.p ? "Pagamento" : "Ricevuta rimborsata", x.p ? [methodLabel(x.p.method), x.p.note, x.back ? `incl. ${x.recs.length} ${x.recs.length === 1 ? "ricevuta" : "ricevute"}` : ""].filter(Boolean).join(" · ") : x.r.description || "", "", "", "", ""], inn: 0, out: x.wages + x.back })),
    ].sort((a, b) => (a.date || "").localeCompare(b.date || "") || a.o - b.o);
    for (const l of lines) { bal += l.inn - l.out; rows.push([l.date, ...l.row, l.inn ? round2(l.inn) : "", l.out ? round2(l.out) : "", round2(bal)]); }
    rows.push([st.to, "Saldo finale", "", round2(st.t.hours), round2(st.t.reg), round2(st.t.ot), "", round2(st.t.earned + st.t.recAdded), round2(st.t.wages + st.t.back), round2(st.closing)]);
    rows.push([], ["Guadagnato", round2(st.t.earned)], ["Ricevute aggiunte", round2(st.t.recAdded)], ["Compensi pagati", round2(st.t.wages)], ["Ricevute rimborsate", round2(st.t.back)]);
    return rows;
  }
  // One row per person for a period: what an accountant needs for the month.
  function periodSummaryCsv(per) {
    const rows = [["Persona", "Ruolo", "Condizioni di pagamento", "Voci", "Ore", "Ore ordinarie", "Ore di straordinario", "Guadagnato", "Ricevute aggiunte", "Compensi pagati", "Ricevute rimborsate", "Totale pagato", "Saldo iniziale", "Saldo finale"]];
    const tot = Array(10).fill(0);
    for (const p of state.people.slice().sort(byName)) {
      const st = statementData(p.id, per.from, per.to);
      const nums = [st.work.length, st.t.hours, st.t.reg, st.t.ot, st.t.earned, st.t.recAdded, st.t.wages, st.t.back, st.t.wages + st.t.back, st.closing];
      nums.forEach((v, i) => (tot[i] += v));
      rows.push([p.name, roleLabel(p.role), termsText(personTerms(p)), ...nums.slice(0, 4).map(round2), ...nums.slice(4, 9).map(round2), round2(st.opening), round2(st.closing)]);
    }
    rows.push(["Totale", "", "", ...tot.slice(0, 4).map(round2), ...tot.slice(4, 9).map(round2), "", round2(tot[9])]);
    return rows;
  }
  const slug = (s) => String(s || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "persona";
  function saveFile(name, text, type) {
    const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }

  let stCur = null;
  function renderStatement() {
    const sel = $("#st-person");
    if (!state.people.some((p) => p.id === sel.value)) { personOptions(sel, sel.value); if (!sel.value) { $("#d-statement").close(); return; } }
    const per = stPeriod();
    $$("#st-mode button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === stUI.mode)));
    $("#st-month").hidden = stUI.mode !== "month";
    $("#st-range").hidden = stUI.mode === "month";
    const st = statementData(sel.value, per.from, per.to);
    stCur = { st, per };
    $("#st-doc").innerHTML = stmtDoc(st, per.label);
    $("#print-root").innerHTML = $("#st-doc").innerHTML;
  }
  function openStatement(pid) {
    if (needPeople()) return;
    personOptions($("#st-person"), pid || $("#st-person").value || ui.pPerson || state.people.slice().sort(byName)[0]?.id);
    fillMonths($("#st-month"), stUI.month);
    if (!stUI.from) { stUI.from = isoMonth() + "-01"; stUI.to = isoDay(); }
    $("#st-from").value = stUI.from; $("#st-to").value = stUI.to;
    renderStatement();
    openSheet("#d-statement");
    $("#d-statement .sheet-body").scrollTop = 0;
  }
  $("#st-person").addEventListener("change", renderStatement);
  $("#st-mode").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; stUI.mode = b.dataset.mode; renderStatement(); });
  $("#st-month").addEventListener("change", (e) => { if (e.target.value) { stUI.month = e.target.value; renderStatement(); } });
  $("#st-from").addEventListener("change", (e) => { stUI.from = e.target.value; renderStatement(); });
  $("#st-to").addEventListener("change", (e) => { stUI.to = e.target.value; renderStatement(); });
  $("#st-print").addEventListener("click", () => { renderStatement(); window.print(); });
  $("#st-html").addEventListener("click", () => {
    const { st, per } = stCur;
    saveFile(`estratto-conto-${slug(st.person.name)}-${per.key}.html`, statementFile(st, per.label), "text/html");
  });
  $("#st-csv").addEventListener("click", () => {
    const { st, per } = stCur;
    download(`estratto-conto-${slug(st.person.name)}-${per.key}.csv`, statementCsv(st, per.label));
  });
  $("#st-all").addEventListener("click", () => { const per = stPeriod(); download(`riepilogo-${per.key}.csv`, periodSummaryCsv(per)); });

  // ---------- Global clicks ----------
  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-act]"); if (!t || t.disabled) return;
    const id = t.dataset.id, act = t.dataset.act;
    if (t.closest("#d-quick")) $("#d-quick").close();
    switch (act) {
      case "add-person": return openPerson();
      case "edit-person": return openPerson(id);
      case "loc": return openLoc(id);
      case "coords": return openCoords(id);
      case "add-shift": return openShift(id || (staffMe() ? myPerson().id : undefined));
      case "edit-shift": return openShift(null, id);
      case "add-receipt": return openReceipt(id || (staffMe() ? myPerson().id : undefined));
      case "q-approve": return approve([id]);
      case "q-approve-sel": return approve([...ui.qSel]);
      case "q-reject": return openReject([id]);
      case "q-reject-sel": return openReject([...ui.qSel]);
      case "place-del": return armed(t, "Rimuovere?", () => { const pl = state.places.find((x) => x.id === id); if (pl) remove("places", pl).then(() => toast("Luogo rimosso")); });
      case "act-more": return loadActivity(true);
      case "my-hours": ui.hPerson = id; ui.hMonth = ""; location.hash = "hours"; return;
      case "my-receipts": ui.rPerson = id; ui.rStatus = "all"; $$("#rec-seg button").forEach((x) => x.setAttribute("aria-pressed", String(x.dataset.rs === "all"))); location.hash = "receipts"; return;
      case "view-receipt": return openView(id);
      case "add-payment": return openPay(id);
      case "goto-hours": location.hash = "hours"; return;
      case "detail": detailId = id; renderDetail(id); return openSheet("#d-detail");
      case "statement": return openStatement(id);
      case "password": $("#cp-cur").value = ""; $("#cp-new").value = ""; showErr($("#cp-err"), ""); return openSheet("#d-password");
      case "sync-now": sync.error = null; sync.online = true; return runSync().then(() => renderSettings());
      case "add-account": return openAccount("create");
      case "reset-pw": return openAccount("reset", id);
      case "confirm-client": { const a = accounts.find((x) => x.id === id); return api("/api/users/" + id, { body: { clientName: a.company } }).then(() => { toast(`${a.name} vede i lavori di ${a.company}`); return loadAccounts(); }).catch((err) => toast(err.msg || "Connettiti a internet per modificare gli accessi.")); }
      case "approve-signup": {
        const a = accounts.find((x) => x.id === id); if (!a) return;
        t.disabled = true;
        return (async () => {
          const same = state.people.find((p) => p.name.trim().toLowerCase() === a.name.trim().toLowerCase() && !accounts.some((x) => x.personId === p.id));
          const person = same || await save("people", { name: a.name, role: a.wants === "technician" ? "technician" : "model", phone: a.phone || "", payType: "hourly", rate: 0 });
          // The person has to reach the server before the login can be linked to them.
          for (let i = 0; ; i++) {
            await runSync();
            try { await api("/api/users/" + id, { body: { pending: false, personId: person.id } }); break; }
            catch (err) { if (i >= 6 || err.status !== 400) throw err; await new Promise((r) => setTimeout(r, 700)); }
          }
          toast(`${a.name} approvato/a${same || isModel(person) ? "" : ": imposta la tariffa in Persone"}`);
          loadAccounts();
        })().catch((err) => { toast(err.msg || "Connettiti a internet per approvare."); loadAccounts(); });
      }
      case "toggle-role": case "toggle-disabled": {
        const a = accounts.find((x) => x.id === id);
        const body = act === "toggle-role" ? { role: a.role === "admin" ? "staff" : "admin" } : { disabled: !a.disabled };
        return api("/api/users/" + id, { body }).then(loadAccounts).catch((err) => toast(err.msg || "Connettiti a internet per modificare gli accessi."));
      }
      case "del-payment": return armed(t, "Conferma", async () => {
        const p = state.payments.find((x) => x.id === id);
        for (const rid of p?.receiptIds || []) { const r = state.receipts.find((x) => x.id === rid); if (r) await save("receipts", { ...r, status: "pending", reimbursedAt: null }); }
        await remove("payments", p); toast("Pagamento eliminato. Le sue ricevute sono di nuovo da rimborsare.");
      });
    }
  });
  $("#fab").addEventListener("click", openQuick);
  $("#sync").addEventListener("click", () => { if (sync.authLost) return showAuth("login", true); sync.error = null; sync.online = true; runSync(); });
  $("#d-detail").addEventListener("close", () => (detailId = null));
  for (const d of ["#d-shift", "#d-receipt", "#d-pay", "#d-view", "#d-loc"]) $(d).addEventListener("close", () => detailId && renderDetail(detailId));

  $("#role-seg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    ui.role = b.dataset.role; $$("#role-seg button").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); render();
  });
  $("#rec-seg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    ui.rStatus = b.dataset.rs; $$("#rec-seg button").forEach((x) => x.setAttribute("aria-pressed", String(x === b))); render();
  });
  $("#q").addEventListener("input", (e) => { ui.q = e.target.value; render(); });
  $("#h-person").addEventListener("change", (e) => { ui.hPerson = e.target.value; render(); });
  $("#h-month").addEventListener("change", (e) => { ui.hMonth = e.target.value; render(); });

  $("#r-person").addEventListener("change", (e) => { ui.rPerson = e.target.value; render(); });
  $("#p-person").addEventListener("change", (e) => { ui.pPerson = e.target.value; render(); });

  // Broken image (photo not cached offline yet) -> calm placeholder.
  document.addEventListener("error", (e) => {
    const img = e.target;
    if (img.tagName !== "IMG" || img.dataset.failed) return;
    img.dataset.failed = "1";
    const ph = document.createElement("span"); ph.className = "ph"; ph.innerHTML = ICON.cam + "<span>La foto compare quando sei online</span>";
    img.replaceWith(ph);
  }, true);

  // ---------- My page ----------
  // Linked staff see "My page" in place of the Team tab; the board stays one tap away.
  const NAV_SVG = { team: $("#nav-team svg").innerHTML, me: `<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.7-3.6 3.4-5.6 7-5.6s6.3 2 7 5.6"/>` };
  function paintNav() {
    const a = $("#nav-team"), on = staffMe();
    if (a.dataset.me === String(on)) return;
    a.dataset.me = String(on);
    a.setAttribute("href", on ? "#me" : "#team");
    const lbl = a.querySelector("span"); lbl.textContent = on ? "La mia pagina" : "Persone"; if (on) lbl.dataset.short = "Profilo"; else delete lbl.dataset.short;
    a.style.order = on ? "-1" : ""; // staff: their own page comes first
    a.querySelector("svg").innerHTML = on ? NAV_SVG.me : NAV_SVG.team;
  }
  function paintMe() {
    $("#me-chip").innerHTML = `<div><b>${esc(me.name)}</b>${isAdmin() ? "Amministratore" : "Collaboratore"}</div>`;
    render();
  }

  function renderMe(bal) {
    const el = $("#mypage"), p = myPerson();
    if (!p) {
      el.innerHTML = `<div class="view-head"><div><h1>La mia pagina</h1><p>Le tue ore, le ricevute e quanto ti è dovuto, in un unico posto.</p></div></div>` +
        empty("Il tuo accesso non è ancora collegato alla squadra", isAdmin() ? "Collega il tuo accesso al tuo nome in Impostazioni → Accessi della squadra." : "Chiedi a un amministratore di collegare il tuo accesso al tuo nome nella squadra. Poi qui vedrai le tue ore e il tuo saldo.");
      return;
    }
    const b = bal.get(p.id), m = isoMonth();
    const desc = (a, c) => (c.date || "").localeCompare(a.date || "") || (c.createdAt || 0) - (a.createdAt || 0);
    const shifts = state.shifts.filter((s) => s.personId === p.id).sort(desc);
    const recs = state.receipts.filter((r) => r.personId === p.id).sort(desc);
    const pays = allPayments(p.id).sort(desc);
    const waitMonth = shifts.filter((s) => approvalOf(s) === "pending" && (s.date || "").startsWith(m)).reduce((a, s) => a + (Number(s.hours) || 0), 0);
    const rejected = shifts.filter((s) => approvalOf(s) === "rejected");
    const live = p.location && p.locationAt && Date.now() - p.locationAt < 12 * 3600e3;
    const shiftRow = (s) => {
      const inner = `<span class="r-main"><span class="r-title">${fmtShort(s.date)}${s.start && s.end ? ` <span class="muted mono">${esc(s.start)}–${esc(s.end)}</span>` : ""}</span>
        <span class="r-sub">${[esc(s.job || ""), esc(s.location || "")].filter(Boolean).join(" · ") || "Nessun lavoro indicato"}</span></span>
        <span class="r-end"><span class="mono">${hrs(s.hours)}</span>${approvalPill(s) || unsyncedTag("shifts", s.id)}</span>`;
      return mine(s) ? `<li><button class="r" type="button" data-act="edit-shift" data-id="${s.id}">${inner}</button></li>` : `<li><div class="r">${inner}</div></li>`;
    };
    const recRow = (r) => `<li><button class="r" type="button" data-act="view-receipt" data-id="${r.id}">
        <span class="r-main"><span class="r-title">${esc(r.description || "Ricevuta")}</span>
        <span class="r-sub"><span class="cat c-${catOf(r)}">${esc(catLabel(catOf(r)))}</span> ${fmtShort(r.date)} ${unsyncedTag("receipts", r.id)}</span></span>
        <span class="r-end"><span class="mono">${money(r.amount)}</span>${r.status === "reimbursed" ? `<span class="pill paid">Rimborsato</span>` : `<span class="pill owed">Da rimborsare</span>`}</span></button></li>`;
    el.innerHTML = `
      <div class="me-head">
        <div class="me-id">
          <span class="eyebrow">La mia pagina</span>
          <h1 class="me-name">${esc(p.name)}</h1>
          <div class="comp-role"><span class="tag ${p.role === "technician" ? "technician" : "model"}">${roleLabel(p.role)}</span>${p.speciality ? `<span>${esc(p.speciality)}</span>` : ""}<span class="mono">${esc(termsText(personTerms(p)))}</span></div>
        </div>
        <div class="view-actions"><a class="btn" href="#calendar">${CAL}Calendario</a><a class="btn" href="#team">${ICON.pin}Persone</a></div>
      </div>
      <div class="summary me-sum">
        <div><span class="eyebrow">Ti è dovuto</span><span class="big ${b.owed > 0.004 ? "" : "zero"}">${money(b.owed)}</span>
          <span class="note">${b.owed > 0.004 ? `Compensi ${money(Math.max(0, b.wageDue))} · ricevute ${money(b.rec)}` : b.owed < -0.004 ? "Pagato in anticipo sul lavoro svolto" : "Sei in regola"}</span></div>
        <div><span class="eyebrow">Pagato a te</span><span class="mid">${money(b.paid)}</span><span class="note">compensi finora</span></div>
        <div><span class="eyebrow">Ricevute</span><span class="mid">${money(b.rec)}</span><span class="note">${b.recN} da rimborsare</span></div>
        <div><span class="eyebrow">Questo mese</span><span class="mid">${hrs(b.hMonth)}</span><span class="note">${waitMonth ? `+ ${hrs(waitMonth)} in attesa di approvazione` : "approvate"}</span></div>
      </div>
      ${rejected.length ? `<div class="me-alert">${rejected.map((s) => `<div><span><b>${hrs(s.hours)} del ${fmtShort(s.date)}: rifiutate.</b>${s.approvalNote ? ` “${esc(s.approvalNote)}”` : ""} Correggi e salva per inviarle di nuovo.</span>${mine(s) ? `<button class="btn sm" type="button" data-act="edit-shift" data-id="${s.id}">Correggi</button>` : ""}</div>`).join("")}</div>` : ""}
      <div class="me-quick">
        <button type="button" data-act="add-shift" data-id="${p.id}">${ICON.clock}<span><b>Registra le mie ore</b><small>Convocazione, fine e lavoro</small></span></button>
        <button type="button" data-act="add-receipt" data-id="${p.id}">${ICON.cam}<span><b>Aggiungi ricevuta</b><small>Fotografa una spesa</small></span></button>
        <button type="button" data-act="loc" data-id="${p.id}" class="${live ? "live" : ""}">${ICON.pin}<span><b>Posizione</b><small>${p.location ? `${esc(p.location)} · ${ago(p.locationAt)}` : "Di' dove sei"}</small></span></button>
      </div>
      <section class="panel me-coords">
        <div class="me-list-head"><h2>Coordinate di pagamento</h2>${coordsBtn(p, hasCoords(p) ? "Aggiorna" : "Aggiungi")}</div>
        <p class="paycoords">${hasCoords(p) ? coordsHtml(p) : `<span class="muted">Indica dove ricevere i pagamenti: IBAN, PayPal, oppure a chi pagare al posto tuo.</span>`}</p>
      </section>
      ${portfolioPanel()}
      <section class="panel me-coords">
        <div class="me-list-head"><h2>Contratto e dati personali</h2><button class="btn sm" type="button" data-act="pa-open" data-id="${p.id}">Apri</button></div>
        <p>Il contratto firmato, il documento d'identità e i dati che servono all'ufficio. Li vedete solo tu e l'ufficio.</p>
      </section>
      <div class="me-cols">
        <section class="panel me-list">
          <div class="me-list-head"><h2>Ore recenti</h2><button class="btn quiet sm" type="button" data-act="my-hours" data-id="${p.id}">Tutte le mie ore</button></div>
          ${shifts.length ? `<ul class="rows">${shifts.slice(0, 8).map(shiftRow).join("")}</ul>` : `<p>Ancora nessuna ora. Registra convocazione e fine, o solo le ore.</p>`}
          ${b.nPend ? `<p class="me-foot"><span class="pill wait">${b.nPend} in attesa</span> Le ore contano in quanto ti è dovuto una volta approvate da un amministratore.</p>` : ""}
        </section>
        <section class="panel me-list">
          <div class="me-list-head"><h2>Ricevute recenti</h2><button class="btn quiet sm" type="button" data-act="my-receipts" data-id="${p.id}">Tutte le mie ricevute</button></div>
          ${recs.length ? `<ul class="rows">${recs.slice(0, 6).map(recRow).join("")}</ul>` : `<p>Nessuna ricevuta. Fotografane una quando paghi qualcosa per un lavoro.</p>`}
        </section>
        <section class="panel me-list">
          <div class="me-list-head"><h2>Pagamenti ricevuti</h2><button class="btn quiet sm" type="button" data-act="statement" data-id="${p.id}">Estratto conto</button></div>
          ${pays.length ? `<ul class="rows">${pays.slice(0, 6).map((x) => `<li><div class="r"><span class="r-main"><span class="r-title">${fmtShort(x.date)}</span><span class="r-sub">${esc(methodLabel(x.method))}${x.note ? ` · ${esc(x.note)}` : ""}</span></span><span class="r-end"><span class="mono">${money((Number(x.amount) || 0) + (Number(x.receiptsAmount) || 0))}</span></span></div></li>`).join("")}</ul>` : `<p>Ancora nessun pagamento.</p>`}
        </section>
      </div>`;
  }

  // ---------- Approval queue (admins) ----------
  function renderQueue() {
    const el = $("#queue");
    if (!isAdmin()) { el.innerHTML = ""; return; }
    const list = pendingShifts();
    for (const id of [...ui.qSel]) if (!list.some((s) => s.id === id)) ui.qSel.delete(id);
    if (!list.length) { el.innerHTML = ""; return; }
    const n = ui.qSel.size, total = list.reduce((a, s) => a + (Number(s.hours) || 0), 0);
    el.innerHTML = `<section class="queue" aria-label="In attesa di approvazione">
      <div class="queue-head">
        <div><h2>In attesa di approvazione</h2><p>${list.length === 1 ? "1 voce" : `${list.length} voci`} · <span class="mono">${hrs(total)}</span>. Le ore contano nel dovuto una volta approvate.</p></div>
        <div class="queue-acts">
          <label class="pick-all"><input type="checkbox" id="q-all" ${n === list.length ? "checked" : ""}>Seleziona tutto</label>
          <button class="btn sm danger" type="button" data-act="q-reject-sel" ${n ? "" : "disabled"}>Rifiuta${n ? ` ${n}` : ""}</button>
          <button class="btn sm primary" type="button" data-act="q-approve-sel" ${n ? "" : "disabled"}>Approva${n ? ` ${n}` : ""}</button>
        </div>
      </div>
      <ul class="q-list">${list.map((s) => {
        const by = accountName(s.by);
        return `<li class="q-row${ui.qSel.has(s.id) ? " sel" : ""}">
          <input type="checkbox" class="q-pick" data-id="${s.id}" aria-label="Seleziona ${esc(personName(s.personId))}, ${esc(fmtShort(s.date))}" ${ui.qSel.has(s.id) ? "checked" : ""}>
          <div class="q-main">
            <div class="q-top"><b>${esc(personName(s.personId))}</b><span class="mono">${hrs(s.hours)}</span></div>
            <div class="q-sub">${[fmtShort(s.date), s.start && s.end ? `${esc(s.start)}–${esc(s.end)}` : "", esc(s.job || ""), esc(s.location || "")].filter(Boolean).join(" · ")}</div>
            <div class="q-by">${by ? `Registrate da ${esc(by)}` : "Registrate dai collaboratori"} · ${ago(s.updatedAt || s.createdAt)} ${unsyncedTag("shifts", s.id)}</div>
          </div>
          <div class="q-acts">
            <button class="btn sm quiet" type="button" data-act="edit-shift" data-id="${s.id}">Modifica</button>
            <button class="btn sm danger" type="button" data-act="q-reject" data-id="${s.id}">Rifiuta</button>
            <button class="btn sm ok" type="button" data-act="q-approve" data-id="${s.id}">Approva</button>
          </div>
        </li>`;
      }).join("")}</ul>
    </section>`;
  }
  $("#queue").addEventListener("change", (e) => {
    const t = e.target;
    if (t.id === "q-all") { ui.qSel = new Set(t.checked ? pendingShifts().map((s) => s.id) : []); }
    else if (t.classList.contains("q-pick")) { t.checked ? ui.qSel.add(t.dataset.id) : ui.qSel.delete(t.dataset.id); }
    else return;
    renderQueue();
  });
  async function approve(ids) {
    const list = ids.map((id) => state.shifts.find((s) => s.id === id)).filter(Boolean);
    if (!list.length) return;
    await saveMany("shifts", list.map((s) => ({ ...s, approval: "approved", approvalNote: "", approvedBy: me.id, approvedAt: Date.now() })));
    ids.forEach((id) => ui.qSel.delete(id)); renderQueue();
    toast(list.length === 1 ? `${hrs(list[0].hours)} approvate per ${personName(list[0].personId)}` : `${list.length} voci approvate`);
  }
  let rejectIds = [];
  function openReject(ids) {
    rejectIds = ids.filter((id) => state.shifts.some((s) => s.id === id));
    if (!rejectIds.length) return;
    const one = rejectIds.length === 1 ? state.shifts.find((s) => s.id === rejectIds[0]) : null;
    $("#rj-title").textContent = one ? `Rifiuta ${hrs(one.hours)} per ${personName(one.personId)}` : `Rifiuta ${rejectIds.length} voci`;
    $("#rj-what").textContent = one ? [fmtDate(one.date), one.job, one.location].filter(Boolean).join(" · ") : "Restano nell'elenco delle ore, segnate come rifiutate, e non contano nel dovuto.";
    $("#rj-btn").textContent = one ? "Rifiuta" : `Rifiuta ${rejectIds.length}`;
    $("#rj-note").value = ""; showErr($("#rj-err"), "");
    openSheet("#d-reject"); $("#rj-note").focus();
  }
  $("#d-reject form").addEventListener("submit", (e) => {
    e.preventDefault();
    attempt(e.currentTarget, $("#rj-err"), async () => {
      const note = $("#rj-note").value.trim().slice(0, 300);
      const list = rejectIds.map((id) => state.shifts.find((s) => s.id === id)).filter(Boolean);
      await saveMany("shifts", list.map((s) => ({ ...s, approval: "rejected", approvalNote: note, approvedBy: me.id, approvedAt: Date.now() })));
      rejectIds.forEach((id) => ui.qSel.delete(id));
      $("#d-reject").close(); renderQueue();
      toast(list.length === 1 ? "Rifiutato. Vedrà la tua nota." : `${list.length} voci rifiutate`);
    });
  });

  // ---------- Saved places ----------
  function placeChip(name, current) {
    return `<button type="button" class="chip" data-place="${esc(name)}" aria-pressed="${current ? "true" : "false"}">${ICON.pin}<span>${esc(name)}</span></button>`;
  }
  // Saved places first, then up to five other places used recently (check-ins and logged hours).
  function paintPlaces() {
    const cur = ($("#lf-loc").value || "").trim().toLowerCase();
    const saved = state.places.slice().sort(byName).map((p) => p.name).filter(Boolean);
    const seen = new Set(saved.map((x) => x.trim().toLowerCase()));
    const used = [...state.people.filter((p) => p.location).map((p) => [p.locationAt || 0, p.location]),
      ...state.shifts.filter((s) => s.location).map((s) => [s.updatedAt || s.createdAt || 0, s.location])].sort((a, b) => b[0] - a[0]);
    const recent = [];
    for (const [, loc] of used) { const k = loc.trim().toLowerCase(); if (!k || seen.has(k)) continue; seen.add(k); recent.push(loc.trim()); if (recent.length >= 5) break; }
    const box = $("#lf-places");
    box.hidden = !saved.length && !recent.length;
    box.innerHTML = (saved.length ? `<div class="places-group"><span class="eyebrow">Luoghi salvati</span><div class="chips">${saved.map((n) => placeChip(n, n.trim().toLowerCase() === cur)).join("")}</div></div>` : "")
      + (recent.length ? `<div class="places-group"><span class="eyebrow">Usati di recente</span><div class="chips">${recent.map((n) => placeChip(n, n.toLowerCase() === cur)).join("")}</div></div>` : "");
  }
  // One tap checks in.
  $("#lf-places").addEventListener("click", (e) => {
    const c = e.target.closest("[data-place]"); if (!c) return;
    $("#lf-loc").value = c.dataset.place;
    $("#d-loc form").requestSubmit();
  });
  function placesPanel() {
    const list = state.places.slice().sort(byName);
    return `<section class="panel">
      <h2>Luoghi salvati</h2>
      <p>Studi e luoghi dove la squadra va spesso. Compaiono come pulsanti rapidi quando qualcuno segnala la propria posizione.</p>
      ${list.length ? `<div class="chips">${list.map((pl) => `<span class="chip static">${ICON.pin}<span>${esc(pl.name)}</span><button type="button" class="chip-x" data-act="place-del" data-id="${pl.id}" aria-label="Rimuovi ${esc(pl.name)}">Rimuovi</button></span>`).join("")}</div>` : ""}
      <form class="inline-add" id="place-form" novalidate>
        <input class="input" id="place-name" maxlength="120" autocomplete="off" placeholder="Piazza Duomo 20, Milano" aria-label="Nuovo luogo" value="${esc(ui.placeDraft || "")}">
        <button class="btn" type="submit">Aggiungi luogo</button>
      </form>
    </section>`;
  }

  // ---------- Activity (admins; the server keeps it, nobody can edit it) ----------
  const act = { entries: [], next: null, loading: false, err: null, loaded: false };
  function activityShell() {
    const people = state.people.slice().sort(byName);
    return `<div class="view-head"><div><h2>Attività</h2><p>Chi ha fatto cosa, dalle più recenti. Il server registra ogni modifica; nessuno può modificare questo elenco.</p></div>
      <div class="view-actions act-filters">
        <select id="act-person" aria-label="Riguardo a">${`<option value="">Riguardo a chiunque</option>` + people.map((p) => `<option value="${p.id}" ${ui.actPerson === p.id ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select>
        <select id="act-user" aria-label="Fatto da">${`<option value="">Fatto da chiunque</option>` + (accounts || []).map((a) => `<option value="${a.id}" ${ui.actUser === a.id ? "selected" : ""}>${esc(a.name)}</option>`).join("")}</select>
      </div></div>
      <div id="act-list"></div>`;
  }
  async function loadActivity(more) {
    if (act.loading) return;
    act.loading = true; paintActivity();
    try {
      const qs = new URLSearchParams({ limit: "40" });
      if (ui.actPerson) qs.set("person", ui.actPerson);
      if (ui.actUser) qs.set("user", ui.actUser);
      if (more && act.next) qs.set("before", act.next);
      const r = await api("/api/audit?" + qs, { method: "GET" });
      act.entries = more ? [...act.entries, ...r.entries] : r.entries; act.next = r.next; act.err = null;
    } catch (e) { act.err = e.status ? e.msg : "Connettiti a internet per vedere l'attività."; }
    act.loading = false; act.loaded = true; paintActivity();
  }
  function actPerson(e) {
    const name = state.people.find((p) => p.id === e.personId)?.name || e.personName;
    return name ? `<b>${esc(name)}</b>` : "qualcuno";
  }
  function actText(e) {
    // "Sara ha registrato 8,5 h per sé" rather than repeating her name.
    const own = /^(shift|receipt|portfolio|paper)\.|^person\.checkin$/.test(e.verb);
    const self = own && !!e.personId && accounts?.find((a) => a.id === e.userId)?.personId === e.personId;
    const i = e.info || {}, X = actPerson(e), P = self ? "sé" : X, Di = self ? "" : ` di ${X}`, T = `<b>${esc(i.target || "qualcuno")}</b>`;
    const H = `<span class="mono">${hrs(i.hours)}</span>`, M = `<span class="mono">${money(i.amount)}</span>`;
    const on = i.date ? ` · ${fmtShort(i.date)}` : "";
    const t = {
      "shift.add": `ha registrato ${H} per ${P}${on}${i.pending ? ` <span class="pill wait">In attesa</span>` : ""}`,
      "shift.edit": `ha modificato ${self ? "le proprie ore" : `le ore di ${X}`} in ${H}${on}${i.reopened ? ` <span class="pill wait">Di nuovo in attesa</span>` : ""}`,
      "shift.delete": `ha eliminato ${H} per ${P}${on}`,
      "shift.approve": `ha approvato ${H} per ${P}${on}`,
      "shift.reject": `ha rifiutato ${H} per ${P}${on}${i.note ? ` <span class="muted">“${esc(i.note)}”</span>` : ""}`,
      "receipt.add": `ha aggiunto una ricevuta da ${M}${i.category ? ` (${esc(catLabel(i.category).toLowerCase())})` : ""} per ${P}`,
      "receipt.edit": `ha modificato una ricevuta da ${M} per ${P}`,
      "receipt.delete": `ha eliminato una ricevuta da ${M} per ${P}`,
      "receipt.reimburse": `ha segnato come rimborsata ${self ? "la propria ricevuta" : "la ricevuta"} da ${M}${Di}`,
      "receipt.unreimburse": `ha rimesso da rimborsare ${self ? "la propria ricevuta" : "la ricevuta"} da ${M}${Di}`,
      "payment.add": `ha registrato un pagamento di ${M} a ${P}`,
      "payment.edit": `ha modificato un pagamento di ${M} a ${P}`,
      "payment.delete": `ha eliminato un pagamento di ${M} a ${P}`,
      "person.add": `ha aggiunto ${P} alla squadra`,
      "person.edit": `ha aggiornato i dati di ${P}`,
      "person.paycoords": self ? "ha aggiornato le proprie coordinate di pagamento" : `ha aggiornato le coordinate di pagamento di ${P}`,
      "person.rate": `ha impostato la tariffa di ${P} a <span class="mono">${money(i.rate)}</span> / h`,
      "person.checkin": i.location ? (self ? `ha segnalato la propria posizione: ${esc(i.location)}` : `ha segnalato ${X} a ${esc(i.location)}`) : `ha cancellato ${self ? "la propria posizione" : `la posizione di ${X}`}`,
      "person.delete": `ha rimosso ${P} dalla squadra`,
      "portfolio.send": self ? "ha inviato il proprio portfolio all'ufficio" : `ha inviato il portfolio di ${X}`,
      "portfolio.approve": `ha approvato il portfolio di ${X} per il sito (${i.photos} foto)`,
      "portfolio.reject": `ha rimandato il portfolio di ${X}${i.note ? ` <span class="muted">“${esc(i.note)}”</span>` : ""}`,
      "paper.add": `ha caricato ${i.what === "id" ? "un documento d'identità" : "il contratto"} di ${i.target ? T : X}`,
      "paper.delete": `ha eliminato ${i.what === "id" ? "un documento d'identità" : "il contratto"} di ${i.target ? T : X}`,
      "paper.info": self ? "ha aggiornato i propri dati personali" : `ha aggiornato i dati personali di ${X}`,
      "portfolio.offline": self ? "ha tolto il proprio portfolio dal sito" : `ha tolto dal sito il portfolio di ${X}`,
      "settings.edit": `ha impostato la valuta su ${esc(i.currency || "")}`,
      "job.clientpaid": `ha segnato che il cliente ha pagato ${esc(i.title || "un lavoro")}`,
      "job.crewpaid": `ha segnato ${P} come pagato/a per ${esc(i.title || "un lavoro")}`,
      "job.fee": `ha impostato il compenso di ${P} per ${esc(i.title || "un lavoro")}${i.amount == null ? " come da decidere" : ` a <span class="mono">${money(i.amount)}</span>`}`,
      "job.fattura": `ha ricevuto la fattura di ${P} per ${esc(i.title || "un lavoro")}`,
      "job.archive": `ha archiviato ${esc(i.title || "un lavoro")}: cliente e squadra pagati`,
      "job.unarchive": `ha ripristinato ${esc(i.title || "un lavoro")} dall'archivio`,
      "place.add": `ha salvato il luogo ${esc(i.name || "")}`,
      "place.edit": `ha rinominato un luogo salvato in ${esc(i.name || "")}`,
      "place.delete": `ha rimosso il luogo salvato ${esc(i.name || "")}`,
      "account.signup": `si è registrato/a come ${i.role === "client" ? `cliente${i.company ? " (" + esc(i.company) + ")" : ""}` : "collaboratore"}`,
      "account.approve": `ha approvato l'iscrizione di ${T}`,
      "account.client": i.client ? `ha collegato ${T} al cliente ${esc(i.client)}` : `ha scollegato ${T} dal cliente`,
      "request.add": `ha chiesto persone per ${esc(i.title || "")}${i.client ? " (" + esc(i.client) + ")" : ""}`,
      "request.cancel": `ha annullato la richiesta ${esc(i.title || "")}`,
      "request.accept": `ha accettato la richiesta ${esc(i.title || "")}${i.client ? " di " + esc(i.client) : ""}`,
      "request.decline": `ha rifiutato la richiesta ${esc(i.title || "")}${i.client ? " di " + esc(i.client) : ""}`,
      "client.add": `ha inserito i dati di fatturazione di ${esc(i.name || "un cliente")}`,
      "client.edit": `ha aggiornato i dati di fatturazione di ${esc(i.name || "un cliente")}`,
      "client.delete": `ha eliminato i dati di fatturazione di ${esc(i.name || "un cliente")}`,
      "billing.edit": "ha aggiornato le impostazioni di fatture e pagamenti dei clienti",
      "mail.invoice": `ha chiesto all'amministrazione la fattura per ${esc(i.client || "un cliente")} (${i.n} ${i.n === 1 ? "lavoro" : "lavori"}, <span class="mono">${money(i.total)}</span>)`,
      "mail.customer": `ha inviato a ${esc(i.client || "un cliente")} il riepilogo dei pagamenti${i.n ? ` (da pagare <span class="mono">${money(i.total)}</span>)` : ""}`,
      "reminders.edit": i.on ? `ha impostato il promemoria settimanale via email (${i.n} ${i.n === 1 ? "indirizzo" : "indirizzi"})` : "ha spento il promemoria settimanale via email",
      "mail.payreminder": `ha inviato a ${esc(i.client || "un cliente")} il promemoria automatico di pagamento (${i.n} ${i.n === 1 ? "lavoro" : "lavori"}, <span class="mono">${money(i.total)}</span>)`,
      "payreminders.edit": i.on ? `ha attivato i promemoria di pagamento ai clienti (${(WEEKDAYS[i.day - 1] || "").toLowerCase()} alle ${pad(i.hour || 0)}:00)` : "ha spento i promemoria di pagamento ai clienti",
      "mail.account": `ha impostato l'account di posta ${esc(i.addr || "")} (${esc(i.host || "")})`,
      "mail.accountremove": i.server ? "ha rimesso l'account di posta del server" : "ha rimosso l'account di posta",
      "account.add": `ha creato un accesso ${i.role === "admin" ? "amministratore" : "collaboratore"} per ${T}`,
      "account.link": `ha collegato l'accesso di ${T} a ${P}`,
      "account.unlink": `ha scollegato l'accesso di ${T} da ${P}`,
      "account.role": `ha reso ${T} ${i.role === "admin" ? "amministratore" : "collaboratore"}`,
      "account.disable": `ha disattivato l'accesso di ${T}`,
      "account.enable": `ha riattivato l'accesso di ${T}`,
      "account.password": `ha reimpostato la password di ${T}`,
      "demo.remove": `ha rimosso i dati di prova (${i.n} voci)`,
    }[e.verb] || esc(e.verb);
    return `<b>${esc(e.actor || "Qualcuno")}</b> ${t}`;
  }
  const actTone = (v) => v === "shift.approve" || v === "receipt.reimburse" || v === "portfolio.approve" ? "ok" : v === "shift.reject" || v === "portfolio.reject" || v.endsWith(".delete") ? "risk" : v.startsWith("payment") ? "money" : v === "shift.add" || v === "receipt.add" ? "new" : "";
  function dayLabel(ms) {
    const d = isoDay(new Date(ms)), today = isoDay(), y = isoDay(new Date(Date.now() - 864e5));
    return d === today ? "Oggi" : d === y ? "Ieri" : fmtShort(d);
  }
  function paintActivity() {
    const el = $("#act-list"); if (!el) return;
    if (!act.loaded && !act.loading) { loadActivity(false); return; }
    if (act.err && !act.entries.length) { el.innerHTML = `<p class="err">${esc(act.err)}</p>`; return; }
    if (!act.entries.length) { el.innerHTML = act.loading ? `<p class="muted">Caricamento…</p>` : `<p class="muted">Ancora niente. Le modifiche compaiono qui man mano che si registrano ore, ricevute e pagamenti.</p>`; return; }
    let day = "", html = "";
    for (const e of act.entries) {
      const dl = dayLabel(e.at);
      if (dl !== day) { if (day) html += `</ol>`; html += `<h3 class="act-day eyebrow">${esc(dl)}</h3><ol class="act-list">`; day = dl; }
      html += `<li class="act-row"><span class="act-dot ${actTone(e.verb)}" aria-hidden="true"></span><span class="act-txt">${actText(e)}</span><time datetime="${new Date(e.at).toISOString()}" title="${esc(new Date(e.at).toLocaleString(locale))}">${Date.now() - e.at < 864e5 ? ago(e.at) : new Date(e.at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })}</time></li>`;
    }
    html += `</ol>`;
    if (act.next) html += `<div class="act-more"><button class="btn" type="button" data-act="act-more" ${act.loading ? "disabled" : ""}>${act.loading ? "Caricamento…" : "Mostra precedenti"}</button></div>`;
    if (act.err) html += `<p class="err">${esc(act.err)}</p>`;
    el.innerHTML = html;
  }
  function bindSettingsExtras() {
    $$("[data-client]").forEach((inp) => inp.addEventListener("change", async () => {
      try { await api("/api/users/" + inp.dataset.client, { body: { clientName: inp.value.trim() } }); toast(inp.value.trim() ? `Vede i lavori di ${inp.value.trim()}` : "Cliente scollegato"); loadAccounts(); }
      catch (err) { toast(err.msg || "Connettiti a internet per modificare gli accessi."); }
    }));
    $$("[data-link]").forEach((sel) => sel.addEventListener("change", async () => {
      const id = sel.dataset.link, personId = sel.value || null;
      try {
        await api("/api/users/" + id, { body: { personId } });
        if (id === me.id) { me = { ...me, personId }; await meta.set("me", me); }
        const a = accounts.find((x) => x.id === id);
        toast(personId ? `${a?.name || "Accesso"} collegato a ${personName(personId)}` : `${a?.name || "Accesso"} scollegato`);
        act.loaded = false;
      } catch (err) { toast(err.msg || "Connettiti a internet per modificare i collegamenti."); }
      loadAccounts();
    }));
    $("#place-name").addEventListener("input", (e) => (ui.placeDraft = e.target.value));
    $("#place-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = $("#place-name").value.trim().replace(/\s+/g, " ").slice(0, 120);
      if (!name) return $("#place-name").focus();
      if (state.places.some((p) => (p.name || "").toLowerCase() === name.toLowerCase())) return toast("Questo luogo è già salvato");
      ui.placeDraft = "";
      await save("places", { name });
      toast(`${name} salvato`);
      $("#place-name")?.focus();
    });
    $("#act-person").addEventListener("change", (e) => { ui.actPerson = e.target.value; act.loaded = false; act.entries = []; paintActivity(); });
    $("#act-user").addEventListener("change", (e) => { ui.actUser = e.target.value; act.loaded = false; act.entries = []; paintActivity(); });
  }
  $("#r-cat").addEventListener("change", (e) => { ui.rCat = e.target.value; render(); });

  // ---------- CSV export ----------
  const cell = (v) => { const s = String(v ?? ""); return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  function download(name, rows) {
    const blob = new Blob(["﻿" + rows.map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  }
  $$("[data-export]").forEach((btn) => btn.addEventListener("click", () => {
    const kind = btn.dataset.export;
    if (kind === "hours") download(`ore-${ui.hMonth || "tutte"}.csv`, [["Data", "Persona", "Ruolo", "Lavoro", "Posizione", "Convocazione", "Fine", "Ore", "Tariffa", "Guadagnato", "Tipo di paga", "Tariffa giornaliera", "Ore ordinarie", "Ore di straordinario", "Straordinario ×", "Base di calcolo", "Approvazione"],
      ...shiftsShown().map((s) => { const p = state.people.find((x) => x.id === s.personId), t = shiftTerms(s), pay = shiftPay(s); return [s.date, p?.name, roleLabel(p?.role), s.job, s.location, s.start, s.end, s.hours, t.rate, round2(pay.amount), t.payType === "job" ? "A lavoro" : t.payType === "day" ? "Giornaliera" : "Oraria", t.dayRate || "", round2(pay.regularHours), round2(pay.overtimeHours), t.otAfter ? t.otMult : "", payExplain(s.hours, t, false), { approved: "Approvato", pending: "In attesa di approvazione", rejected: "Rifiutato" }[approvalOf(s)]]; })]);
    else if (kind === "receipts") download(`ricevute-${isoDay()}.csv`, [["Data", "Persona", "Categoria", "Descrizione", "Importo", "Stato", "Rimborsato il"],
      ...receiptsShown().map((r) => [r.date, personName(r.personId), catLabel(catOf(r)), r.description, r.amount, r.status === "reimbursed" ? "Rimborsato" : "Da rimborsare", r.reimbursedAt || ""])]);
    else download(`pagamenti-${isoDay()}.csv`, [["Data", "Persona", "Metodo", "Nota", "Compensi", "Ricevute", "Totale"],
      ...allPayments(ui.pPerson).sort((a, b) => (b.date || "").localeCompare(a.date || "")).map((p) => [p.date, personName(p.personId), methodLabel(p.method), p.note, p.amount, p.receiptsAmount || 0, round2((p.amount || 0) + (p.receiptsAmount || 0))])]);
  }));

  // ---------- Jobs (bookings) & client billing ----------
  // jobs/{id}: client, title, date, endDate (optional, multi-day), call, location, notes,
  //   people[] (booked person ids), billing ("flat" | "hourly"), fee, clientRate,
  //   invoiceStatus ("not invoiced" | "invoiced" | "paid"),
  //   modelPay { personId: fee } what each booked model is paid for the job (staff get only their own).
  // Shifts and receipts carry an optional jobId. Only admins write jobs; staff see them
  // without the billing fields (the server strips those for staff).
  const jui = { view: "list", q: "", pastOpen: false };
  let jobOpenId = null, editingJob = null, shiftFromJob = null;
  const CAL = `<svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="15" rx="2"/><path d="M3.5 9.5h17M8 3v4M16 3v4"/></svg>`;
  const INV = { "not invoiced": "Non fatturato", invoiced: "Fatturato", paid: "Pagato" };
  const jobEnd = (j) => (j.endDate && j.endDate > j.date ? j.endDate : j.date || "");
  const jobOn = (j, day) => !!j.date && j.date <= day && day <= jobEnd(j);
  const addDays = (iso, n) => { const [y, m, d] = iso.split("-").map(Number); return isoDay(new Date(y, m - 1, d + n)); };
  const jobName = (j) => j.title || j.client || "Lavoro senza titolo";
  const jobLabel = (j) => [j.title, j.client].filter(Boolean).join(" · ") || "Lavoro senza titolo";
  const jobRange = (j) => (jobEnd(j) > j.date ? `${fmtShort(j.date)} – ${fmtShort(jobEnd(j))}` : fmtShort(j.date));
  const invOf = (j) => (INV[j.invoiceStatus] ? j.invoiceStatus : "not invoiced");
  const crewOf = (j) => (j.people || []).filter((id) => state.people.some((p) => p.id === id));
  // Marked "Modella assente" in the job form: the job is there with no model booked (yet).
  const modelAbsent = (j) => !!j.noModel && !crewOf(j).some((id) => isModel(state.people.find((p) => p.id === id)));
  const absentPill = (j) => modelAbsent(j) ? `<span class="pill absent">Modella assente</span>` : "";
  const shiftCost = (s) => shiftPay(s).amount; // what the person earns for this shift (rate type, overtime)
  const byStart = (a, b) => (a.date || "").localeCompare(b.date || "") || (a.call || "").localeCompare(b.call || "");

  // Billed to the client, what the job cost (wages + linked receipts), and the margin.
  function jobMoney(j) {
    const shifts = state.shifts.filter((s) => s.jobId === j.id);
    const recs = state.receipts.filter((r) => r.jobId === j.id);
    const paid = shifts.filter(counts); // hours waiting for approval aren't billed or costed yet
    const hours = paid.reduce((a, s) => a + (Number(s.hours) || 0), 0);
    const wages = paid.reduce((a, s) => a + shiftCost(s), 0) + crewOf(j).reduce((a, pid) => a + (paidByClient(j, pid) ? 0 : jobFee(j, pid) || 0), 0);
    const exp = recs.reduce((a, r) => a + (Number(r.amount) || 0), 0);
    const billed = j.billing === "hourly" ? hours * (Number(j.clientRate) || 0) : Number(j.fee) || 0;
    return { shifts, recs, hours, wages: round2(wages), exp: round2(exp), billed: round2(billed), cost: round2(wages + exp), margin: round2(billed - wages - exp) };
  }
  // Settling a job has two sides: the client pays the agency, the agency pays each person
  // for their hours on it, or the fee agreed for the job (models). A person counts as paid for a job when payments linked to it
  // cover what they earned there, or when the office ticks them off by hand (paid some other way).
  function crewPay(j) {
    const ids = [...new Set([...crewOf(j), ...state.shifts.filter((s) => s.jobId === j.id && state.people.some((p) => p.id === s.personId)).map((s) => s.personId)])];
    return ids.map((pid) => {
      const fee = jobFee(j, pid), direct = paidByClient(j, pid); // direct: the customer pays them, not us
      const earned = round2(direct ? 0 : fee !== null ? fee : state.shifts.filter((s) => s.jobId === j.id && s.personId === pid && counts(s)).reduce((a, s) => a + shiftCost(s), 0));
      const pays = state.payments.filter((x) => x.jobId === j.id && x.personId === pid);
      const paid = round2(pays.reduce((a, x) => a + (Number(x.amount) || 0), 0));
      const manual = j.crewPaid?.[pid] || "";
      const done = !!manual || (earned > 0.004 && paid >= earned - 0.004);
      const at = manual || pays.map((x) => x.date || "").sort().pop() || "";
      // The person's fattura to the agency for this job (date it arrived), ticked by the office.
      const fattura = j.crewInvoice?.[pid] || "";
      // A fee isn't due until the job ends (later); a booked model with no fee entered is flagged (noFee).
      const later = !done && !direct && fee > 0.004 && jobEnd(j) > isoDay();
      const noFee = !done && fee === null && earned < 0.005 && isModel(state.people.find((p) => p.id === pid));
      return { pid, earned, fee, direct, paid, manual, done, at, fattura, later, noFee, due: done ? 0 : round2(Math.max(0, earned - paid)), idle: !done && (later || earned < 0.005) };
    });
  }
  function settle(j) {
    const crew = crewPay(j), owed = crew.filter((c) => !c.idle || c.later);
    const clientPaid = invOf(j) === "paid", crewDone = owed.every((c) => c.done);
    return { crew, clientPaid, crewDone, nPaid: owed.filter((c) => c.done).length, nOwed: owed.length, nFat: owed.filter((c) => c.fattura).length, done: clientPaid && crewDone };
  }
  function crewPill(j, st = settle(j)) {
    if (!st.nOwed) return "";
    return st.crewDone ? `<span class="pill paid">Squadra pagata</span>` : `<span class="pill owed">Squadra ${st.nPaid}/${st.nOwed}</span>`;
  }
  const clientPill = (j) => (invOf(j) === "paid" ? `<span class="pill paid">Cliente ha pagato</span>` : invPill(j));

  // Billed amount; an hourly job with nothing logged yet shows its rate instead of 0.
  const billedLabel = (j, mm) => (j.billing === "hourly" && !mm.hours ? `${money(j.clientRate)} / h` : money(mm.billed));
  function invPill(j) {
    const st = invOf(j);
    if (st === "paid") return `<span class="pill paid">Pagato</span>`;
    if (st === "invoiced") return `<span class="pill inv">Fatturato</span>`;
    return jobEnd(j) < isoDay() ? `<span class="pill owed">Da fatturare</span>` : `<span class="pill wait">Non fatturato</span>`;
  }

  // The board: a person's booking today, or their next one.
  function nextBooking(pid) {
    const today = isoDay();
    return state.jobs.filter((j) => (j.people || []).includes(pid) && jobEnd(j) >= today).sort((a, b) => (jobOn(b, today) - jobOn(a, today)) || byStart(a, b))[0] || null;
  }
  function bookingLine(pid) {
    const j = nextBooking(pid); if (!j) return "";
    const today = isoDay(), on = jobOn(j, today);
    const when = (on ? "Prenotato oggi" : j.date === addDays(today, 1) ? "Prenotato domani" : `Prossimo lavoro · ${fmtShort(j.date)}`) + (j.call ? ` · convocazione ${esc(j.call)}` : "");
    const what = [jobName(j), j.location].filter(Boolean).map(esc).join(", ");
    return `<button class="booked ${on ? "on" : ""}" type="button" data-act="job-open" data-id="${j.id}">${CAL}<span class="txt"><span class="bk-when">${when}</span><span class="bk-what">${what}</span></span></button>`;
  }
  function bookedTodayNote() {
    const today = isoDay(), ids = new Set();
    for (const j of state.jobs) if (jobOn(j, today)) for (const id of crewOf(j)) ids.add(id);
    return ids.size ? ` · ${ids.size} ${ids.size === 1 ? "prenotato" : "prenotati"}` : "";
  }

  function renderJobsHook() {
    if (ui.tab === "calendar") renderCalendar();
    if ($("#d-job").open && jobOpenId) renderJob(jobOpenId);
  }

  const jobsMatching = () => {
    const q = jui.q.trim().toLowerCase();
    return q ? state.jobs.filter((j) => [j.client, j.title, j.location, ...crewOf(j).map(personName)].some((v) => (v || "").toLowerCase().includes(q))) : state.jobs.slice();
  };

  function renderJobs() {
    const el = $("#jobs");
    if (!isAdmin()) jui.view = "list";
    $$("#job-seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.jv === jui.view)));
    const nReq = openRequests().length; $('#job-seg [data-jv="requests"]').textContent = nReq ? `Richieste · ${nReq}` : "Richieste";
    if (jui.view === "requests") return renderRequests(el);
    if (!state.jobs.length) {
      el.innerHTML = isAdmin()
        ? empty("Ancora nessun lavoro prenotato", "Aggiungi un lavoro con cliente, data, orario di convocazione e posizione, poi prenota le persone. Compare sulla loro scheda in Persone e nel calendario e le ore si possono registrare direttamente da lì.", "job-add", "Prenota il primo lavoro")
        : empty("Ancora nessun lavoro prenotato", "I lavori compaiono qui quando un amministratore li prenota.");
      return;
    }
    const nArch = state.jobs.filter((j) => j.archived).length, ab = $('#job-seg [data-jv="archive"]');
    ab.textContent = nArch ? `Archivio · ${nArch}` : "Archivio";
    if (jui.view === "clients") return renderClients(el);
    if (jui.view === "archive") {
      const arch = jobsMatching().filter((j) => j.archived).sort((a, b) => (b.archivedAt || "").localeCompare(a.archivedAt || "") || byStart(b, a));
      el.innerHTML = arch.length ? `<p class="totals-line">Lavori chiusi: il cliente ha pagato e la squadra è stata pagata. Restano qui per consultazione.</p><div class="jlist">${arch.map(jobCard).join("")}</div>`
        : empty(nArch ? "Nessun lavoro corrisponde" : "Archivio vuoto", nArch ? "Prova un'altra ricerca." : "Quando il cliente ha pagato e tutta la squadra è stata pagata per un lavoro, puoi archiviarlo: lo trovi qui.");
      return;
    }
    const list = jobsMatching().filter((j) => !j.archived);
    if (!list.length) { el.innerHTML = empty("Nessun lavoro corrisponde", "Prova un'altra ricerca."); return; }
    const today = isoDay(), tmw = addDays(today, 1), week = addDays(today, 7);
    const groups = [["Oggi", []], ["Domani", []], ["Questa settimana", []], ["Più avanti", []]], past = [];
    for (const j of list.sort(byStart)) {
      if (jobEnd(j) < today) past.push(j);
      else if (jobOn(j, today)) groups[0][1].push(j);
      else if (j.date === tmw) groups[1][1].push(j);
      else if (j.date <= week) groups[2][1].push(j);
      else groups[3][1].push(j);
    }
    past.reverse();
    const up = groups.filter((g) => g[1].length);
    el.innerHTML = (up.length ? up.map(([t, js]) => `<section class="jgroup"><h2 class="jgroup-h">${t}<b>${js.length}</b></h2><div class="jlist">${js.map(jobCard).join("")}</div></section>`).join("")
      : `<p class="totals-line">Nessun lavoro prenotato da oggi in poi.</p>`)
      + (past.length ? `<details class="jpast" ${jui.pastOpen || (jui.q && !up.length) ? "open" : ""}><summary class="jgroup-h">Lavori passati<b>${past.length}</b></summary><div class="jlist">${past.map(jobCard).join("")}</div></details>` : "");
  }

  function jobCard(j) {
    const today = isoDay(), on = jobOn(j, today), [y, m, d] = (j.date || "").split("-").map(Number);
    const dt = new Date(y, (m || 1) - 1, d || 1), crew = crewOf(j);
    const meta = [jobEnd(j) > j.date ? `Fino a ${fmtShort(jobEnd(j))}` : "", j.call ? `Convocazione ${esc(j.call)}` : "", esc(j.location || "")].filter(Boolean).join(" · ");
    const bill = isAdmin() ? `<span class="jmoney"><b>${billedLabel(j, jobMoney(j))}</b>${clientPill(j)}${crewPill(j)}</span>` : "";
    return `<button class="jcard ${on ? "on" : ""} ${jobEnd(j) < today ? "past" : ""}" type="button" data-act="job-open" data-id="${j.id}">
      <span class="jdate"><span>${dt.toLocaleDateString(locale, { weekday: "short" })}</span><b>${d || "?"}</b><span>${dt.toLocaleDateString(locale, { month: "short" })}</span></span>
      <span class="jbody">
        ${j.client && j.title ? `<span class="jclient">${esc(j.client)}</span>` : ""}
        <span class="jtitle">${esc(jobName(j))}</span>
        ${meta ? `<span class="jmeta">${meta}</span>` : ""}
        ${jobNotes(j) ? `<span class="jnote">${esc(jobNotes(j))}</span>` : ""}${payNoteHtml(j)}
        <span class="jcrew">${absentPill(j)}${crew.length ? crew.map((id) => `<span class="crew-chip">${esc(personName(id))}</span>`).join("") : modelAbsent(j) ? "" : `<span class="muted">Ancora nessuno prenotato</span>`}${unsyncedTag("jobs", j.id)}</span>
      </span>${bill}
    </button>`;
  }

  function renderClients(el) {
    const by = new Map();
    let billed = 0, cost = 0, awaiting = 0, toInv = 0;
    const today = isoDay();
    for (const j of jobsMatching()) {
      const k = (j.client || "").trim() || "Nessun cliente", mm = jobMoney(j);
      if (!by.has(k)) by.set(k, { name: k, jobs: [], billed: 0, cost: 0 });
      const c = by.get(k); c.jobs.push([j, mm]); c.billed += mm.billed; c.cost += mm.cost;
      billed += mm.billed; cost += mm.cost;
      if (invOf(j) === "invoiced") awaiting += mm.billed;
      if (invOf(j) === "not invoiced" && jobEnd(j) < today) toInv++;
    }
    if (!by.size) { el.innerHTML = empty("Nessun cliente corrisponde", "Prova un'altra ricerca."); return; }
    const margin = round2(billed - cost), n = [...by.values()].reduce((a, c) => a + c.jobs.length, 0);
    const pct = (mg, b) => (b > 0.004 ? `${Math.round((mg / b) * 100)}% del fatturato` : "");
    el.innerHTML = `<div class="summary">
        <div><span class="eyebrow">Margine</span><span class="big ${margin < -0.004 ? "neg" : "ink"}">${money(margin)}</span><span class="note">${pct(margin, billed) || "Ancora niente fatturato"}</span></div>
        <div><span class="eyebrow">Fatturato</span><span class="mid">${money(billed)}</span><span class="note">${n} ${n === 1 ? "lavoro" : "lavori"}</span></div>
        <div><span class="eyebrow">Costo</span><span class="mid">${money(cost)}</span><span class="note">Compensi e ricevute</span></div>
        <div><span class="eyebrow">In attesa di incasso</span><span class="mid">${money(awaiting)}</span><span class="note">${toInv ? (toInv === 1 ? "1 lavoro passato da fatturare" : `${toInv} lavori passati da fatturare`) : "Niente da fatturare"}</span></div>
      </div>
      <div class="clients">${[...by.values()].sort((a, b) => b.billed - a.billed || a.name.localeCompare(b.name, locale)).map((c) => {
        const mg = round2(c.billed - c.cost);
        return `<article class="client">
          <div class="client-head"><h3>${esc(c.name)}</h3><span>${c.jobs.length} ${c.jobs.length === 1 ? "lavoro" : "lavori"}</span></div>
          <div class="figs">
            <div><span class="k">Fatturato</span><span class="v">${money(c.billed)}</span></div>
            <div><span class="k">Costo</span><span class="v">${money(c.cost)}</span></div>
            <div><span class="k">Margine</span><span class="v ${mg < -0.004 ? "neg" : ""}">${money(mg)}</span></div>
          </div>
          <div class="cjobs">${c.jobs.sort((a, b) => byStart(b[0], a[0])).map(([j, mm]) => `<button class="cj" type="button" data-act="job-open" data-id="${j.id}">
            <span class="cj-t"><span class="cj-d">${fmtShort(j.date)}</span>${esc(j.title || "Lavoro senza titolo")}</span>
            <span class="cj-r"><span class="cj-m">${billedLabel(j, mm)}</span>${invPill(j)}</span>
          </button>`).join("")}</div>
        </article>`;
      }).join("")}</div>`;
  }

  // ---------- Agency (admins): what clients owe us, what we paid out, profit ----------
  const agUI = { preset: "12m", from: "", to: "", unit: "month", show: "due" };
  const noAmount = (j) => !(Number(j.billing === "hourly" ? j.clientRate : j.fee) > 0);
  const jobDone = (j) => !!j.date && jobEnd(j) <= isoDay();
  // The three lines of the graph (field, name, short name at the end of the line).
  const AG = [["cli", "Dovuto dai clienti", "Clienti"], ["out", "Pagato alla squadra", "Pagato"], ["profit", "Profitto", "Profitto"]];
  const AG_COLS = [["cli", "Dovuto dai clienti"], ["got", "di cui incassato"], ["due", "di cui da incassare"], ["out", "Pagato alla squadra"], ["profit", "Profitto"]];
  const AG_UNITS = [["day", "Giorno"], ["week", "Settimana"], ["month", "Mese"], ["quarter", "Trimestre"], ["year", "Anno"]];
  // Ready-made ranges: [name, first day, interval that suits it].
  const AG_PRESETS = {
    "30d": ["Ultimi 30 giorni", () => addDays(isoDay(), -29), "day"],
    "3m": ["Ultimi 3 mesi", () => monthsBack(2), "week"],
    "6m": ["Ultimi 6 mesi", () => monthsBack(5), "month"],
    "12m": ["Ultimi 12 mesi", () => monthsBack(11), "month"],
    year: ["Quest'anno", () => isoDay().slice(0, 4) + "-01-01", "month"],
    all: ["Tutto", () => agFirst(), "month"],
  };
  const monthsBack = (n) => { const d = new Date(); return isoDay(new Date(d.getFullYear(), d.getMonth() - n, 1)); };
  const agFirst = () => [...state.jobs.map(jobEnd), ...["shifts", "payments", "receipts"].flatMap((c) => state[c].map((x) => x.date || ""))].filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && d <= isoDay()).sort()[0] || isoDay().slice(0, 4) + "-01-01";
  const isDay = (d) => /^[12]\d{3}-\d{2}-\d{2}$/.test(d);
  function agRange() {
    if (AG_PRESETS[agUI.preset]) { agUI.from = AG_PRESETS[agUI.preset][1](); agUI.to = isoDay(); }
    return [agUI.from, agUI.to];
  }
  // First day of the interval a date falls in, and of the one after it.
  function agKey(d, u) {
    if (u === "day") return d;
    if (u === "week") return mondayOf(d);
    if (u === "year") return d.slice(0, 4) + "-01-01";
    const m = Number(d.slice(5, 7)) - 1;
    return `${d.slice(0, 4)}-${pad((u === "quarter" ? m - (m % 3) : m) + 1)}-01`;
  }
  function agNext(k, u) {
    if (u === "day" || u === "week") return addDays(k, u === "day" ? 1 : 7);
    const [y, m] = k.split("-").map(Number);
    return isoDay(new Date(y, m - 1 + { month: 1, quarter: 3, year: 12 }[u], 1));
  }
  const dm = (d, o) => parseDay(d).toLocaleDateString(locale, o);
  function agName(k, u, long) {
    if (u === "year") return k.slice(0, 4);
    if (u === "quarter") return `T${Math.floor((Number(k.slice(5, 7)) - 1) / 3) + 1} ${k.slice(0, 4)}`;
    if (u === "month") return long ? monthName(k.slice(0, 7)) : dm(k, { month: "short" }) + (agUI.from.slice(0, 4) !== agUI.to.slice(0, 4) ? " " + k.slice(2, 4) : "");
    if (!long) return dm(k, { day: "numeric", month: "short" });
    return u === "day" ? fmtDate(k) : `${dm(k, { day: "numeric", month: "short" })} – ${fmtDate(addDays(k, 6))}`;
  }
  // One point per interval. Jobs count when they end (so their costs and the models' fees are in);
  // hours and receipts on no job are costs on their own day; money out is by the day it left.
  // Only days inside from–to count, so the first and last interval may be partial.
  function agPoints(from, to, u) {
    const rows = new Map();
    for (let k = agKey(from, u); k <= to; k = agNext(k, u)) rows.set(k, { k, cli: 0, got: 0, due: 0, out: 0, profit: 0 });
    const at = (d) => (d && d >= from && d <= to ? rows.get(agKey(d, u)) : null);
    const known = new Set(state.jobs.map((j) => j.id));
    for (const j of state.jobs) {
      const r = jobDone(j) && at(jobEnd(j)); if (!r) continue;
      const mm = jobMoney(j);
      r.cli += mm.billed; r[invOf(j) === "paid" ? "got" : "due"] += mm.billed; r.profit += mm.margin;
    }
    for (const s of state.shifts) if (counts(s) && !known.has(s.jobId)) { const r = at(s.date); if (r) r.profit -= shiftCost(s); }
    for (const x of state.receipts) if (!known.has(x.jobId)) { const r = at(x.date); if (r) r.profit -= Number(x.amount) || 0; }
    const inPayment = new Set(state.payments.flatMap((p) => p.receiptIds || []));
    for (const p of allPayments()) { const r = at(p.date); if (r) r.out += (Number(p.amount) || 0) + (Number(p.receiptsAmount) || 0); }
    for (const x of state.receipts) if (x.status === "reimbursed" && !inPayment.has(x.id)) { const r = at(x.reimbursedAt || x.date); if (r) r.out += Number(x.amount) || 0; }
    for (const r of rows.values()) for (const [f] of AG_COLS) r[f] = round2(r[f]);
    return [...rows.values()];
  }
  // Billing data, invoice request and email for one customer of the Agenzia list.
  function clientActs(c) {
    if (!(c.jobs.some((x) => (x.j.client || "").trim()))) return "";
    const name = esc(c.jobs.find((x) => (x.j.client || "").trim()).j.client.trim()), rec = clientRec(c.name), miss = clientMissing(rec);
    const toInv = c.jobs.filter((x) => !x.paid && x.done && !x.j.archived && !noAmount(x.j) && invOf(x.j) === "not invoiced").length;
    return `<div class="client-acts">
      <button class="btn quiet sm ${rec && !miss.length ? "" : "warn"}" type="button" data-act="client-info" data-client="${name}">${rec ? (miss.length ? "Dati di fatturazione incompleti" : "Dati di fatturazione") : "Aggiungi dati di fatturazione"}</button>
      <button class="btn sm" type="button" data-act="client-invoice" data-client="${name}">Chiedi fattura${toInv ? ` (${toInv})` : ""}</button>
      <button class="btn sm" type="button" data-act="client-mail" data-client="${name}">Email al cliente</button></div>`;
  }
  function renderAgency(bal) {
    if (!isAdmin()) return;
    let due = 0, toInv = 0, nToInv = 0, ahead = 0, nAhead = 0, noAmt = 0, crew = 0, nCrew = 0;
    const by = new Map();
    for (const j of state.jobs) {
      const name = (j.client || "").trim() || "Nessun cliente", k = name.toLowerCase().replace(/\s+/g, " "), mm = jobMoney(j), paid = invOf(j) === "paid", done = jobDone(j);
      if (!by.has(k)) by.set(k, { name, jobs: [], due: 0, got: 0, ahead: 0, crew: 0, miss: 0, open: 0 });
      const c = by.get(k);
      c.jobs.push({ j, mm, paid, done });
      if (paid) c.got += mm.billed; else if (done) { if (mm.billed > 0.004) c.open++; c.due += mm.billed; due += mm.billed; } else { c.ahead += mm.billed; ahead += mm.billed; nAhead++; }
      if (!paid && done && mm.billed > 0.004 && invOf(j) === "not invoiced") { toInv += mm.billed; nToInv++; }
      if (!paid && noAmount(j)) { c.miss++; noAmt++; }
      c.crew += crewPay(j).reduce((t, x) => t + (x.idle ? 0 : x.due), 0);
    }
    for (const b of bal.values()) if (b.owed > 0.004) { crew += b.owed; nCrew++; }
    $("#ag-now").innerHTML = `<div class="summary">
      <div><span class="eyebrow">I clienti ci devono</span><span class="big ${due > 0.004 ? "" : "zero"}">${money(due)}</span><span class="note">lavori conclusi e non ancora pagati</span></div>
      <div><span class="eyebrow">Di cui da fatturare</span><span class="mid">${money(toInv)}</span><span class="note">${nToInv} ${nToInv === 1 ? "lavoro" : "lavori"}</span></div>
      <div><span class="eyebrow">In arrivo</span><span class="mid">${money(ahead)}</span><span class="note">${nAhead} ${nAhead === 1 ? "lavoro non concluso" : "lavori non conclusi"}</span></div>
      <div><span class="eyebrow">Dobbiamo alla squadra</span><span class="mid">${money(crew)}</span><span class="note">${nCrew} ${nCrew === 1 ? "persona" : "persone"}, ricevute comprese</span></div>
    </div>${noAmt ? `<p class="ag-miss">${noAmt === 1 ? "1 lavoro non ha ancora l'importo del cliente" : `${noAmt} lavori non hanno ancora l'importo del cliente`}: finché manca, il totale è più basso del reale.</p>` : ""}`;
    renderTrend();
    $$("#ag-seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.ag === agUI.show)));
    const list = [...by.values()].filter((c) => agUI.show === "all" || c.due > 0.004 || c.miss).sort((a, b) => b.due - a.due || a.name.localeCompare(b.name, locale));
    const row = ({ j, mm, paid, done }) => `<div class="ag-job"><button class="cj" type="button" data-act="job-open" data-id="${j.id}">
        <span class="cj-t"><span class="cj-d">${jobRange(j)}${done ? "" : " · non concluso"}</span>${esc(j.title || "Lavoro senza titolo")}${payNoteHtml(j)}</span>
        <span class="cj-r">${noAmount(j) ? "" : `<span class="cj-m">${billedLabel(j, mm)}</span>`}${clientPill(j)}</span></button>
      ${paid || j.archived ? "" : `<span class="ag-acts">${noAmount(j) ? `<button class="btn sm" type="button" data-act="job-edit" data-id="${j.id}">Inserisci importo</button>` : `${invOf(j) === "not invoiced" ? `<button class="btn quiet sm" type="button" data-act="job-inv" data-v="invoiced" data-id="${j.id}">Fatturato</button>` : ""}<button class="btn sm" type="button" data-act="job-inv" data-v="paid" data-id="${j.id}">Ha pagato</button>`}</span>`}</div>`;
    $("#ag-clients").innerHTML = list.length ? `<div class="clients">${list.map((c) => {
      const jobs = c.jobs.filter((x) => agUI.show === "all" || (!x.paid && (x.done || noAmount(x.j)))).sort((a, b) => byStart(b.j, a.j));
      const owing = c.jobs.filter((x) => !x.paid && x.done && !x.j.archived && !noAmount(x.j)).map((x) => x.j.id);
      return `<article class="client"><div class="client-head"><h3>${esc(c.name)}</h3><span>${[c.open ? `${c.open} ${c.open === 1 ? "pagamento in sospeso" : "pagamenti in sospeso"}` : "", c.ahead > 0.004 ? `+ ${money(c.ahead)} in arrivo` : ""].filter(Boolean).join(" · ")}</span>${owing.length > 1 ? `<button class="btn sm" type="button" data-act="client-paid-all" data-ids="${owing.join(",")}">Ha pagato tutto (${owing.length})</button>` : ""}</div>
        <div class="figs">
          <div><span class="k">Ci deve</span><span class="v ${c.due > 0.004 ? "owed" : "zero"}">${money(c.due)}</span></div>
          <div><span class="k">Ci ha pagato</span><span class="v">${money(c.got)}</span></div>
          <div><span class="k">Noi alla squadra</span><span class="v">${money(c.crew)}</span></div>
        </div>${clientActs(c)}<div class="cjobs">${jobs.map(row).join("")}</div></article>`;
    }).join("")}</div>` : state.jobs.length ? empty("Niente da incassare", "Tutti i lavori conclusi sono stati pagati dai clienti.") : empty("Ancora nessun lavoro", "Aggiungi un lavoro e indica quanto paga il cliente: qui vedrai quanto ti deve.", "job-add", "Nuovo lavoro");
  }
  let agRows = [], agHit = null;
  function renderTrend() {
    const [from, to] = agRange(), sel = $("#ag-period"), un = $("#ag-unit");
    if (!sel.options.length) {
      sel.innerHTML = Object.entries(AG_PRESETS).map(([k, [l]]) => `<option value="${k}">${l}</option>`).join("") + `<option value="custom">Date a scelta</option>`;
      un.innerHTML = AG_UNITS.map(([k, l]) => `<option value="${k}">${l}</option>`).join("");
    }
    sel.value = agUI.preset; un.value = agUI.unit;
    for (const [id, v] of [["#ag-from", from], ["#ag-to", to]]) if (document.activeElement !== $(id)) $(id).value = v;
    agTip(-1);
    const bad = !isDay(from) || !isDay(to) ? "Scegli entrambe le date." : from > to ? "La data di inizio viene dopo quella di fine." : "";
    // Too many points to read: take the next longer interval and say so.
    let u = agUI.unit;
    if (!bad) { const days = (parseDay(to) - parseDay(from)) / 864e5, len = { day: 1, week: 7, month: 30, quarter: 91, year: 365 }; while (u !== "year" && days / len[u] > 400) u = AG_UNITS[AG_UNITS.findIndex(([k]) => k === u) + 1][0]; }
    const note = $("#ag-note"); note.hidden = !bad && u === agUI.unit;
    note.textContent = bad || `Periodo troppo lungo per questo intervallo: mostrato per ${AG_UNITS.find(([k]) => k === u)[1].toLowerCase()}.`;
    agRows = bad ? [] : agPoints(from, to, u);
    agRows.unit = u;
    const tot = (f) => round2(agRows.reduce((a, r) => a + r[f], 0));
    $("#ag-legend").innerHTML = `<ul class="ag-legend">${AG.map(([f, l]) => `<li><i class="k-${f}"></i><span>${l}</span><b>${money(tot(f))}</b>${f === "cli" ? `<small>di cui da incassare ${money(tot("due"))}</small>` : ""}</li>`).join("")}</ul>`;
    $("#ag-table-in").innerHTML = `<div class="tablebox"><table><thead><tr><th>Periodo</th>${AG_COLS.map(([, l]) => `<th class="n">${l}</th>`).join("")}</tr></thead><tbody>${agRows.map((r) => `<tr><td>${agName(r.k, u, true)}</td>${AG_COLS.map(([f]) => `<td class="n">${money(r[f])}</td>`).join("")}</tr>`).join("")}</tbody><tfoot><tr><td>Totale</td>${AG_COLS.map(([f]) => `<td class="n">${money(tot(f))}</td>`).join("")}</tr></tfoot></table></div>`;
    drawTrend();
  }
  // Line graph: time along the bottom, money up the side, one scale for all three lines.
  function drawTrend() {
    const el = $("#ag-plot"), rows = agRows, u = rows.unit, W = el.clientWidth;
    agHit = null;
    if (!W) return;
    if (!rows.some((r) => AG.some(([f]) => Math.abs(r[f]) > 0.004))) { el.innerHTML = `<p class="muted ag-none">Nessun importo in questo periodo. Il grafico si riempie con i lavori conclusi e i pagamenti.</p>`; return; }
    const wide = W > 560, H = wide ? 300 : 250, L = 54, R = wide ? 66 : 14, T = 12, B = 28;
    const vals = rows.flatMap((r) => AG.map(([f]) => r[f])), max = Math.max(0, ...vals), min = Math.min(0, ...vals);
    const raw = (max - min) / 4, p10 = 10 ** Math.floor(Math.log10(raw)), step = [1, 2, 2.5, 5, 10].map((x) => x * p10).find((x) => x >= raw);
    const hi = Math.ceil(max / step - 1e-9) * step, lo = Math.floor(min / step + 1e-9) * step, n = rows.length;
    const y = (v) => T + ((hi - v) / (hi - lo)) * (H - T - B), x = (i) => (n === 1 ? (L + W - R) / 2 : L + 8 + (i * (W - L - R - 16)) / (n - 1));
    const short = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
    const ticks = []; for (let i = 0; lo + i * step <= hi + step / 1e6; i++) ticks.push(lo + i * step);
    const every = Math.max(1, Math.ceil(((u === "day" || u === "week" ? 52 : 46) * n) / (W - L - R)));
    // Names at the line ends, pushed apart when they would overlap.
    const ends = AG.map(([f, , l]) => ({ l, y: y(rows[n - 1][f]) })).sort((a, b) => a.y - b.y);
    for (let i = 1; i < ends.length; i++) ends[i].y = Math.max(ends[i].y, ends[i - 1].y + 14);
    const over = ends[ends.length - 1].y - (H - B); if (over > 0) for (const e of ends) e.y -= over;
    el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" tabindex="0" role="img" aria-label="Grafico a linee, ${agName(rows[0].k, u, true)} – ${agName(rows[n - 1].k, u, true)}. Usa le frecce per leggere i valori.">
      ${ticks.map((v) => `<line class="${Math.abs(v) < step / 1e6 ? "ax" : "gr"}" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${short.format(v)}</text>`).join("")}
      ${rows.map((r, i) => ((n - 1 - i) % every ? "" : `<text x="${x(i)}" y="${H - 8}" text-anchor="middle">${agName(r.k, u)}</text>`)).join("")}
      <line class="cross" id="ag-cross" y1="${T}" y2="${H - B}" hidden/>
      ${AG.map(([f]) => `<polyline class="ln k-${f}" points="${rows.map((r, i) => `${x(i).toFixed(1)},${y(r[f]).toFixed(1)}`).join(" ")}"/>${n <= 31 ? rows.map((r, i) => `<circle class="pt k-${f}" cx="${x(i).toFixed(1)}" cy="${y(r[f]).toFixed(1)}" r="4"/>`).join("") : ""}`).join("")}
      ${wide ? ends.map((e) => `<text x="${W - R + 2}" y="${e.y + 4}">${e.l}</text>`).join("") : ""}
      <g id="ag-dots"></g></svg>`;
    agHit = { x, y, n, cur: -1 };
  }
  function agTip(i) {
    const tip = $("#ag-tip"), r = agHit && agRows[i], cross = $("#ag-cross"), dots = $("#ag-dots");
    if (agHit) agHit.cur = r ? i : -1;
    if (!r || !cross) { tip.hidden = true; if (cross) { cross.setAttribute("hidden", ""); dots.innerHTML = ""; } return; }
    const px = agHit.x(i);
    cross.removeAttribute("hidden"); cross.setAttribute("x1", px); cross.setAttribute("x2", px);
    dots.innerHTML = AG.map(([f]) => `<circle class="pt k-${f}" cx="${px}" cy="${agHit.y(r[f])}" r="5"/>`).join("");
    tip.innerHTML = `<b>${agName(r.k, agRows.unit, true)}</b>${AG.map(([f, l]) => `<div><i class="k-${f}"></i><strong>${money(r[f])}</strong><span>${l}</span></div>${f === "cli" && r.due > 0.004 ? `<div class="in"><strong>${money(r.due)}</strong><span>da incassare</span></div>` : ""}`).join("")}`;
    tip.hidden = false;
    const box = tip.parentElement.getBoundingClientRect(), m = $("#ag-plot").getBoundingClientRect(), w = tip.offsetWidth, cx = m.left - box.left + px;
    const left = cx + w + 20 > box.width ? cx - w - 12 : cx + 12;
    tip.style.left = `${Math.max(8, Math.min(left, box.width - w - 8))}px`; tip.style.top = `${m.top - box.top + 8}px`;
  }
  const agNear = (e) => {
    if (!agHit) return -1;
    const px = e.clientX - $("#ag-plot").getBoundingClientRect().left, span = agHit.x(agHit.n - 1) - agHit.x(0);
    return agHit.n === 1 ? 0 : Math.max(0, Math.min(agHit.n - 1, Math.round(((px - agHit.x(0)) / span) * (agHit.n - 1))));
  };
  for (const ev of ["pointermove", "pointerdown"]) $("#ag-plot").addEventListener(ev, (e) => agTip(agNear(e)));
  $("#ag-plot").addEventListener("pointerleave", () => agTip(-1));
  $("#ag-plot").addEventListener("focusin", (e) => { if (agHit && agHit.cur < 0 && e.target.matches(":focus-visible")) agTip(agHit.n - 1); });
  $("#ag-plot").addEventListener("focusout", () => agTip(-1));
  $("#ag-plot").addEventListener("keydown", (e) => {
    if (!agHit) return;
    if (e.key === "Escape") return agTip(-1);
    const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (d) { e.preventDefault(); agTip(agHit.cur < 0 ? agHit.n - 1 : Math.max(0, Math.min(agHit.n - 1, agHit.cur + d))); }
  });
  $("#ag-period").addEventListener("change", (e) => {
    agUI.preset = e.target.value;
    if (AG_PRESETS[agUI.preset]) agUI.unit = AG_PRESETS[agUI.preset][2]; else $("#ag-from").focus();
    renderTrend();
  });
  $("#ag-unit").addEventListener("change", (e) => { agUI.unit = e.target.value; renderTrend(); });
  for (const [id, k] of [["#ag-from", "from"], ["#ag-to", "to"]]) $(id).addEventListener("change", (e) => { agUI.preset = "custom"; agUI[k] = e.target.value; renderTrend(); });
  $("#ag-seg").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) { agUI.show = b.dataset.ag; render(); } });
  window.addEventListener("resize", () => { if (me && ui.tab === "agency" && isAdmin()) { agTip(-1); drawTrend(); } });

  // Job sheet
  function renderJob(id) {
    const j = state.jobs.find((x) => x.id === id);
    if (!j) { $("#d-job").close(); return; }
    const mm = jobMoney(j), crew = crewOf(j), a = isAdmin();
    const hoursBy = new Map();
    for (const s of mm.shifts) hoursBy.set(s.personId, (hoursBy.get(s.personId) || 0) + (Number(s.hours) || 0));
    $("#jd-title").textContent = jobName(j);
    const st = invOf(j);
    $("#jd-body").innerHTML = `
      <dl class="kv">
        <dt>Cliente</dt><dd>${esc(j.client || "—")}${a && (j.client || "").trim() ? ` · <button class="linkish" type="button" data-act="client-info" data-client="${esc(j.client.trim())}">${clientRec(j.client) ? "dati di fatturazione" : "aggiungi dati di fatturazione"}</button>` : ""}</dd>
        ${a && j.clientPays === "models" ? `<dt>Modelli</dt><dd>Il cliente li paga direttamente</dd>` : ""}
        <dt>Quando</dt><dd>${jobRange(j)}${jobOn(j, isoDay()) ? ` <span class="pill inv">Oggi</span>` : ""}</dd>
        <dt>Orario</dt><dd class="mono">${j.call ? esc(j.call) + (j.wrap ? "–" + esc(j.wrap) : "") : "—"}</dd>
        <dt>Posizione</dt><dd>${esc(j.location || "—")}</dd>
        ${j.notes ? `<dt>Note</dt><dd class="pre">${esc(j.notes)}</dd>` : ""}
        ${a && (j.payNote || "").trim() ? `<dt>Pagamenti</dt><dd class="pre">${esc(j.payNote.trim())}</dd>` : ""}
      </dl>
      ${a ? `<div class="detail-figs jfigs">
        <div><span class="eyebrow">Fatturato al cliente</span><span class="v">${money(mm.billed)}</span><span class="sub">${j.billing === "hourly" ? `${hrs(mm.hours)} × ${money(j.clientRate)}` : "Compenso fisso"}</span></div>
        <div><span class="eyebrow">Costo</span><span class="v">${money(mm.cost)}</span><span class="sub">Compensi ${money(mm.wages)} · ricevute ${money(mm.exp)}</span></div>
        <div><span class="eyebrow">Margine</span><span class="v ${mm.margin < -0.004 ? "neg" : "pos"}">${money(mm.margin)}</span><span class="sub">${mm.billed > 0.004 ? `${Math.round((mm.margin / mm.billed) * 100)}% del fatturato` : "Ancora niente fatturato"}</span></div>
      </div>
      ${settleBox(j)}` : ""}
      <h4 class="eyebrow">Prenotati · ${crew.length}</h4>${modelAbsent(j) ? `<p>${absentPill(j)}</p>` : ""}
      ${crew.length ? `<div class="crew">${crew.map((pid) => {
        const p = state.people.find((x) => x.id === pid), h = hoursBy.get(pid) || 0;
        return `<div class="crew-row"><div class="who"><button class="comp-name" type="button" data-act="detail" data-id="${pid}">${esc(p.name)}</button><span>${roleLabel(p.role)}${seesPay(pid) ? ` · ${h ? hrs(h) + " registrate" : "nessuna ora registrata"}${jobFee(j, pid) !== null ? ` · compenso ${money(jobFee(j, pid))}${paidByClient(j, pid) ? " dal cliente" : ""}` : ""}` : ""}</span></div>
          <button class="btn sm" type="button" data-act="job-log" data-id="${j.id}" data-person="${pid}">${ICON.clock}Registra ore</button></div>`;
      }).join("")}</div>` : modelAbsent(j) ? "" : `<p class="muted">Ancora nessuno prenotato.${a ? " Modifica il lavoro per prenotare le persone." : ""}</p>`}
      <h4 class="eyebrow">Ore su questo lavoro · ${hrs(mm.hours)}</h4>
      ${mm.shifts.length ? `<div class="tablebox"><table><thead><tr><th>Data</th><th>Persona</th><th class="n">Convocazione–fine</th><th class="n">Ore</th><th class="n">Guadagnato</th></tr></thead><tbody>
        ${mm.shifts.sort((x, y) => (y.date || "").localeCompare(x.date || "")).map((s) => `<tr><td>${fmtShort(s.date)}${unsyncedTag("shifts", s.id) ? `<span class="sub">${unsyncedTag("shifts", s.id)}</span>` : ""}</td><td class="who">${esc(personName(s.personId))}</td><td class="n">${s.start && s.end ? `${esc(s.start)}–${esc(s.end)}` : `<span class="muted">—</span>`}</td><td class="n">${hrs(s.hours)}</td><td class="n">${money(shiftCost(s))}</td></tr>`).join("")}
      </tbody></table></div>` : `<p class="muted">Ancora nessuna ora registrata su questo lavoro.</p>`}
      ${mm.recs.length ? `<h4 class="eyebrow">Ricevute su questo lavoro · ${money(mm.exp)}</h4>
      <div class="tablebox"><table><thead><tr><th>Data</th><th>Per</th><th>Pagato da</th><th class="n">Importo</th></tr></thead><tbody>
        ${mm.recs.map((r) => `<tr><td>${fmtShort(r.date)}</td><td><button class="btn quiet sm" type="button" data-act="view-receipt" data-id="${r.id}">${esc(r.description || "Ricevuta")}</button></td><td>${esc(personName(r.personId))}</td><td class="n">${money(r.amount)}</td></tr>`).join("")}
      </tbody></table></div>` : ""}
      ${a ? `<div class="sheet-foot"><button class="btn" type="button" data-act="job-edit" data-id="${j.id}">Modifica lavoro</button></div>` : ""}`;
  }

  // Has the client paid us, have we paid the people: the two sides of a job, and its archive.
  // Has this person sent us their fattura for the job? A toggle for the office.
  const feeBtn = (j, pid, label = "Modifica compenso") => (!isAdmin() || j.archived || !feePeople(j).includes(pid) ? "" : `<button class="btn quiet sm" type="button" data-act="job-fees" data-id="${j.id}" data-person="${pid}">${label}</button>`);
  const fatBtn = (j, c) => `<button class="fat" type="button" data-act="job-fattura" data-id="${j.id}" data-person="${c.pid}" aria-pressed="${!!c.fattura}" ${j.archived || !isAdmin() ? "disabled" : ""}
    title="${c.fattura ? "Tocca per togliere il segno" : "Segna che la fattura è arrivata"}"><svg viewBox="0 0 24 24">${c.fattura ? '<path d="M5 12.5l4.5 4.5L19 7.5"/>' : '<rect x="5" y="5" width="14" height="14" rx="3"/>'}</svg>${c.fattura ? `Fattura ricevuta · ${fmtShort(c.fattura)}` : "Fattura non ricevuta"}</button>`;
  function settleBox(j) {
    const st = settle(j), inv = invOf(j);
    const rows = st.crew.map((c) => {
      const state_ = c.done ? `<span class="pill paid">Pagato${c.at ? ` · ${fmtShort(c.at)}` : ""}</span>` : c.later ? `<span class="pill wait">Dovuto a fine lavoro</span>`
        : c.noFee ? `<span class="pill owed">Compenso da inserire</span>` : c.direct ? `<span class="pill inv">Lo paga il cliente</span>` : c.idle ? `<span class="pill wait">${c.fee !== null ? "Nessun compenso" : "Nessuna ora approvata"}</span>`
        : `<span class="pill owed">Da pagare ${money(c.due)}</span>${!st.clientPaid ? `<span class="sp-note">il cliente non ha ancora pagato</span>` : !c.fattura ? `<span class="sp-note">manca la fattura</span>` : `<span class="sp-note ok">pronto da pagare</span>`}`;
      const acts = j.archived ? "" : c.manual ? `<button class="btn quiet sm" type="button" data-act="job-unmark" data-id="${j.id}" data-person="${c.pid}">Annulla</button>`
        : c.done || c.idle ? "" : `<button class="btn sm primary" type="button" data-act="job-pay" data-id="${j.id}" data-person="${c.pid}">${ICON.card}Paga</button><button class="btn quiet sm" type="button" data-act="job-mark" data-id="${j.id}" data-person="${c.pid}" title="Già pagato in altro modo">Già pagato</button>`;
      return `<li><span class="sp-who"><b>${esc(personName(c.pid))}</b><span class="mono">${money(c.direct ? c.fee : c.earned)}${c.paid && !c.done ? ` · pagati ${money(c.paid)}` : ""}</span></span>${c.idle && !c.fattura ? "" : fatBtn(j, c)}<span class="sp-state">${state_}</span><span class="sp-acts">${feeBtn(j, c.pid, c.noFee ? "Inserisci compenso" : undefined)}${acts}</span></li>`;
    }).join("");
    const foot = j.archived
      ? `<div class="settle-foot done"><span><b>Archiviato${j.archivedAt ? ` il ${fmtDate(j.archivedAt)}` : ""}.</b> Cliente e squadra pagati.</span><button class="btn sm" type="button" data-act="job-unarchive" data-id="${j.id}">Ripristina</button></div>`
      : st.done ? `<div class="settle-foot done"><span><b>Tutto saldato.</b> Il cliente ha pagato e la squadra è stata pagata.</span><button class="btn sm ink" type="button" data-act="job-archive" data-id="${j.id}">Archivia</button></div>`
      : `<div class="settle-foot"><span>Per archiviare manca: ${[st.clientPaid ? "" : "il pagamento del cliente", st.crewDone ? "" : (st.nOwed - st.nPaid === 1 ? "1 persona da pagare" : `${st.nOwed - st.nPaid} persone da pagare`)].filter(Boolean).join(" e ")}.</span></div>`;
    return `<section class="settle">
      <div class="settle-side">
        <div class="settle-h"><span class="step ${st.clientPaid ? "ok" : ""}">1</span><div><h4>Il cliente ci ha pagato?</h4><p>${st.clientPaid ? `Sì${j.clientPaidAt ? `, il ${fmtDate(j.clientPaidAt)}` : ""}${j.clientPayMethod ? ` · ${esc(methodLabel(j.clientPayMethod).toLowerCase())}` : ""}${j.clientPayNote ? ` · ${esc(j.clientPayNote)}` : ""}.` : inv === "invoiced" ? "Fattura inviata, in attesa del pagamento." : "Non ancora fatturato."}</p></div></div>
        <div class="seg" role="group" aria-label="Pagamento del cliente">${Object.entries(INV).map(([v, l]) => `<button type="button" data-act="job-inv" data-id="${j.id}" data-v="${v}" aria-pressed="${inv === v}" ${j.archived ? "disabled" : ""}>${v === "paid" ? "Ha pagato" : l}</button>`).join("")}</div>
      </div>
      <div class="settle-side">
        <div class="settle-h"><span class="step ${st.crewDone && st.nOwed ? "ok" : ""}">2</span><div><h4>Fatture e pagamenti della squadra</h4><p>${!st.nOwed ? (st.crew.some((c) => c.direct) ? "I modelli li paga il cliente: noi non dobbiamo niente." : "Ancora niente da pagare su questo lavoro.") : `${st.crewDone ? "Tutti pagati" : `${st.nPaid} su ${st.nOwed} pagati`} · ${st.nFat === st.nOwed ? "tutte le fatture ricevute" : `${st.nFat} su ${st.nOwed} fatture ricevute`}.`}</p></div></div>
        ${rows ? `<ul class="settle-people">${rows}</ul>` : ""}
      </div>
      ${foot}
    </section>`;
  }

  // Requests from customers (office side): turn one into a job, or decline it.
  const openRequests = () => (state.requests || []).filter((r) => r.status === "new");
  let jobFromRequest = null;
  function renderRequests(el) {
    const all = (state.requests || []).slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const card = (r) => {
      const [label, cls] = REQ_STATUS[r.status] || REQ_STATUS.new, j = r.jobId && state.jobs.find((x) => x.id === r.jobId);
      return `<article class="pt-card">
        <div class="pt-card-h"><div><span class="eyebrow">${esc(r.clientName || "Cliente")}</span><h3>${esc(r.title)}</h3><p>${whenText(r)}${r.location ? ` · ${esc(r.location)}` : ""}</p></div><span class="pill ${cls}">${r.status === "new" ? "Da gestire" : label}</span></div>
        <p class="pt-need">${needText(r)}${r.notes ? ` · ${esc(r.notes)}` : ""}</p>
        <p class="muted">Da ${esc(r.contact || "")}${r.phone ? ` · ${esc(r.phone)}` : ""} · ${ago(r.createdAt)}</p>
        <div class="pt-acts">${r.status === "new" ? `<button class="btn sm primary" type="button" data-act="req-accept" data-id="${r.id}">${ICON.plus || ""}Crea lavoro</button><button class="btn sm danger" type="button" data-act="req-decline" data-id="${r.id}">Non disponibile</button>`
          : j ? `<button class="btn sm" type="button" data-act="job-open" data-id="${j.id}">Apri il lavoro</button>` : r.status === "declined" ? `<button class="btn quiet sm" type="button" data-act="req-reopen" data-id="${r.id}">Riapri</button>` : ""}</div>
      </article>`;
    };
    const open = all.filter((r) => r.status === "new"), rest = all.filter((r) => r.status !== "new");
    el.innerHTML = all.length ? `${open.length ? open.map(card).join("") : `<p class="totals-line">Nessuna richiesta da gestire.</p>`}${rest.length ? `<h4 class="eyebrow pt-h">Già gestite · ${rest.length}</h4>${rest.map(card).join("")}` : ""}`
      : empty("Nessuna richiesta", "Quando un cliente registrato chiede delle persone, la richiesta arriva qui: con un tocco diventa un lavoro.");
  }

  // Job form (admins)
  function openJob(id, day, call, pid) {
    if (!isAdmin()) return;
    editingJob = id || null;
    if (!(day && typeof day === "object")) jobFromRequest = null;
    const j = state.jobs.find((x) => x.id === id) || (day && typeof day === "object" ? day : day ? { date: day, call: call || "", wrap: call ? fmtMin(Math.min(1439, toMin(call) + 480)) : "", people: pid ? [pid] : [] } : {});
    $("#jf-title").textContent = id ? "Modifica lavoro" : "Nuovo lavoro";
    $("#jf-client").value = j.client || ""; $("#jf-name").value = j.title || "";
    $("#jf-date").value = j.date || isoDay(); $("#jf-end").value = j.endDate || ""; $("#jf-call").value = j.call || ""; $("#jf-wrap").value = j.wrap || "";
    $("#jf-loc").value = j.location || ""; $("#jf-notes").value = j.notes || ""; $("#jf-paynote").value = j.payNote || "";
    $("#jf-billing").value = j.billing === "hourly" ? "hourly" : "flat";
    const amt = j.billing === "hourly" ? j.clientRate : j.fee;
    $("#jf-amount").value = amt ? amt : "";
    $("#jf-inv").value = invOf(j);
    $("#jf-cpays").value = j.clientPays === "models" ? "models" : "agency";
    $("#jf-clients").innerHTML = [...new Set(state.jobs.map((x) => (x.client || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, locale)).map((c) => `<option value="${esc(c)}"></option>`).join("");
    jfPay = new Map(Object.entries(j.modelPay || {}).map(([k, v]) => [k, v == null ? "" : String(v)]));
    $("#jf-new").value = "";
    $("#jf-nomodel").checked = !!j.noModel;
    pickPeople(new Set(j.people || []));
    billingLabel();
    $("#jf-del").hidden = !id; disarm($("#jf-del"), "Elimina");
    showErr($("#jf-err"), "");
    openSheet("#d-jobform"); $("#jf-client").focus();
  }
  // What each booked model is paid for this job, as typed (kept while people are ticked and unticked).
  let jfPay = new Map();
  const pickedModels = () => { const sel = pickedPeople(); return state.people.filter((p) => sel.has(p.id) && isModel(p)).sort(byName); };
  function paintModelPay() {
    const list = pickedModels();
    $("#jf-pay-hint").textContent = list.length ? "Totale per tutto il lavoro, qualunque siano le ore. Vuoto: da decidere."
      : $("#jf-nomodel").checked ? "Modella assente: nessun compenso da indicare."
      : "Seleziona un modello tra i prenotati qui sopra per indicare quanto viene pagato per questo lavoro.";
    $("#jf-pay").innerHTML = list.map((p) => `<div class="payrow"><label for="jf-pay-${esc(p.id)}">${esc(p.name)}</label><input id="jf-pay-${esc(p.id)}" data-pay="${esc(p.id)}" class="money-in" type="number" min="0" step="0.01" inputmode="decimal" placeholder="Importo" value="${esc(jfPay.get(p.id) ?? "")}"></div>`).join("");
  }
  $("#jf-people").addEventListener("change", paintModelPay);
  $("#jf-pay").addEventListener("input", (e) => { if (e.target.dataset.pay) jfPay.set(e.target.dataset.pay, e.target.value.trim()); });
  const pickedPeople = () => new Set($$("#jf-people input:checked").map((i) => i.value));
  function pickPeople(sel) {
    const date = $("#jf-date").value, end = $("#jf-end").value > date ? $("#jf-end").value : date;
    const people = state.people.slice().sort(byName);
    $("#jf-people").innerHTML = people.length ? people.map((p) => {
      const clash = date && state.jobs.find((o) => o.id !== editingJob && (o.people || []).includes(p.id) && o.date <= end && date <= jobEnd(o));
      const off = $("#jf-nomodel").checked && isModel(p);
      return `<label class="pickp ${off ? "off" : ""}"><input type="checkbox" value="${p.id}" ${sel.has(p.id) && !off ? "checked" : ""} ${off ? "disabled" : ""}><span class="nm">${esc(p.name)}</span><span class="rl ${clash ? "clash" : ""}">${clash ? `Già su ${esc(jobName(clash))}` : roleLabel(p.role)}</span></label>`;
    }).join("") : `<p class="hint">Ancora nessuno in squadra. Scrivi qui sotto il nome del primo modello.</p>`;
    $("#jf-new-row").hidden = $("#jf-nomodel").checked;
    paintModelPay();
  }
  $("#jf-nomodel").addEventListener("change", () => { $("#jf-new").value = ""; pickPeople(pickedPeople()); });
  // A model who isn't in the team yet: added to the team and booked here, then straight to the fee.
  async function addModelHere() {
    const inp = $("#jf-new"), btn = $("#jf-new-add"), err = $("#jf-err");
    const clean = (s) => (s || "").trim().replace(/\s+/g, " "), name = clean(inp.value);
    if (btn.disabled) return;
    if (!name) { inp.focus(); return; }
    btn.disabled = true; showErr(err, "");
    try {
      // Same name already in the team: book that person instead of making a double.
      const key = name.toLocaleLowerCase(locale), had = state.people.find((p) => clean(p.name).toLocaleLowerCase(locale) === key);
      const p = had || await save("people", { name, role: "model", ...payTerms(), speciality: "", phone: "", location: "", locationAt: Date.now() });
      inp.value = "";
      pickPeople(pickedPeople().add(p.id));
      const fee = $$("#jf-pay input").find((i) => i.dataset.pay === p.id);
      (fee || inp).focus();
      toast(had ? `${p.name} è già in squadra: prenotato/a` : `${p.name} aggiunto/a alla squadra`);
    } catch (e) {
      console.error(e); showErr(err, e.msg || "Impossibile salvare su questo dispositivo. Libera un po' di spazio e riprova.");
    } finally { btn.disabled = false; }
  }
  $("#jf-new-add").addEventListener("click", addModelHere);
  $("#jf-new").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); addModelHere(); } });
  function billingLabel() { $("#jf-amount-lbl").textContent = $("#jf-billing").value === "hourly" ? "Tariffa oraria al cliente" : "Compenso dal cliente"; }
  $("#jf-billing").addEventListener("change", billingLabel);
  $("#jf-date").addEventListener("change", () => pickPeople(pickedPeople()));
  $("#jf-end").addEventListener("change", () => pickPeople(pickedPeople()));
  $("#d-jobform form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#jf-err");
    const client = $("#jf-client").value.trim(), title = $("#jf-name").value.trim(), date = $("#jf-date").value, end = $("#jf-end").value;
    const raw = $("#jf-amount").value.trim(), amt = raw === "" ? 0 : parseFloat(raw);
    if (!client && !title) return showErr(err, "Inserisci il cliente o il nome del lavoro.");
    if (!date) return showErr(err, "Scegli la data del lavoro.");
    if (end && end < date) return showErr(err, "La data di fine è precedente alla data di inizio.");
    if (!(amt >= 0)) return showErr(err, "Inserisci quanto paga il cliente, oppure lascia vuoto.");
    const typedName = $("#jf-new").value.trim();
    if (typedName) { $("#jf-new").focus(); return showErr(err, `Premi "Aggiungi modello" per prenotare ${typedName}, oppure cancella il nome.`); }
    const modelPay = {};
    for (const p of pickedModels()) {
      const typed = jfPay.get(p.id) ?? "", fee = parseFloat(typed), el = $$("#jf-pay input").find((i) => i.dataset.pay === p.id);
      if (el?.validity.badInput || (typed !== "" && !(fee >= 0))) return showErr(err, `Inserisci il compenso di ${p.name} per questo lavoro, oppure lascia vuoto.`);
      if (typed !== "") modelPay[p.id] = round2(fee);
    }
    attempt(e.currentTarget, err, async () => {
      const prev = state.jobs.find((x) => x.id === editingJob);
      const billing = $("#jf-billing").value === "hourly" ? "hourly" : "flat";
      const rec = await save("jobs", {
        ...(prev || {}), client, title, date, endDate: end > date ? end : "", call: $("#jf-call").value, wrap: $("#jf-wrap").value, location: $("#jf-loc").value.trim(),
        notes: $("#jf-notes").value.trim(), payNote: $("#jf-paynote").value.trim(), people: [...pickedPeople()], modelPay, billing, noModel: $("#jf-nomodel").checked, clientPays: $("#jf-cpays").value === "models" ? "models" : "agency",
        fee: billing === "flat" ? round2(amt) : Number(prev?.fee) || 0, clientRate: billing === "hourly" ? round2(amt) : Number(prev?.clientRate) || 0,
        invoiceStatus: $("#jf-inv").value, clientPaidAt: $("#jf-inv").value === "paid" ? prev?.clientPaidAt || isoDay() : "",
        clientPayMethod: $("#jf-inv").value === "paid" ? prev?.clientPayMethod || "" : "", clientPayNote: $("#jf-inv").value === "paid" ? prev?.clientPayNote || "" : "",
        ...(!prev && jobFromRequest ? { requestId: jobFromRequest } : {}),
      });
      const rq = !prev && jobFromRequest && state.requests.find((x) => x.id === jobFromRequest);
      if (rq) await save("requests", { ...rq, status: "accepted", jobId: rec.id });
      jobFromRequest = null;
      $("#d-jobform").close();
      toast(prev ? "Lavoro salvato" : `${jobName(rec)} prenotato${sync.online ? "" : " · salvato su questo dispositivo"}`);
    });
  });
  $("#jf-del").addEventListener("click", (e) => {
    const j = state.jobs.find((x) => x.id === editingJob); if (!j) return;
    armed(e.currentTarget, "Tocca di nuovo per eliminare", async () => {
      await remove("jobs", j);
      $("#d-jobform").close(); if ($("#d-job").open) $("#d-job").close();
      toast("Lavoro eliminato con i suoi compensi. Ore e ricevute registrate su di esso restano.");
    });
  });

  // Quick edit of what the models are paid for a job, from wherever the amount is shown.
  let feesJob = null;
  const feePeople = (j) => crewOf(j).filter((pid) => isModel(state.people.find((p) => p.id === pid)) || jobFee(j, pid) !== null);
  function openFees(id, pid) {
    const j = state.jobs.find((x) => x.id === id);
    if (!j || !isAdmin() || j.archived) return;
    feesJob = id;
    const pay = crewPay(j);
    $("#fe-job").textContent = `${jobLabel(j)} · ${jobRange(j)}`;
    $("#fe-paynote").value = j.payNote || "";
    $("#fe-rows").innerHTML = feePeople(j).map((p) => {
      const c = pay.find((x) => x.pid === p), fee = jobFee(j, p);
      const note = c.direct ? "lo paga il cliente direttamente" : c.manual ? `segnato come già pagato il ${fmtShort(c.manual)}` : c.paid ? `già pagati ${money(c.paid)}` : fee === null && c.earned ? `dalle ore: ${money(c.earned)}` : "";
      return `<div class="payrow"><label for="fe-${esc(p)}">${esc(personName(p))}${note ? `<small>${note}</small>` : ""}</label><input id="fe-${esc(p)}" data-pay="${esc(p)}" class="money-in" type="number" min="0" step="0.01" inputmode="decimal" placeholder="Importo" value="${fee ?? ""}"></div>`;
    }).join("");
    showErr($("#fe-err"), "");
    openSheet("#d-fees");
    const el = $$("#fe-rows input").find((i) => i.dataset.pay === pid) || $("#fe-rows input"); el?.focus(); el?.select();
  }
  $("#d-fees form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = $("#fe-err"), j = state.jobs.find((x) => x.id === feesJob);
    if (!j) return $("#d-fees").close();
    const modelPay = { ...(j.modelPay || {}) };
    for (const i of $$("#fe-rows input")) {
      const v = i.value.trim(), n = parseFloat(v);
      if (i.validity.badInput || (v !== "" && !(n >= 0))) return showErr(err, `Inserisci un importo valido per ${personName(i.dataset.pay)}, oppure lascia vuoto.`);
      if (v === "") delete modelPay[i.dataset.pay]; else modelPay[i.dataset.pay] = round2(n);
    }
    attempt(e.currentTarget, err, async () => { await save("jobs", { ...j, modelPay, payNote: $("#fe-paynote").value.trim() }); $("#d-fees").close(); toast("Compensi aggiornati"); });
  });

  // ---------- Lavori (admins): one row per job and where its money is ----------
  const lvUI = { status: "", q: "" };
  const LV = { pending: ["In attesa del cliente", "wait"], received: ["Ricevuto dal cliente", "inv"], topay: ["Da pagare ai modelli", "owed"], paid: ["Modelli pagati", "paid"] };
  // Worked out from the payments, so it can't disagree with them. The client side comes first: until
  // they pay it's pending. Then someone is due (topay), everyone has been paid (paid), or nothing is
  // due yet: job still on, pay not entered or nobody booked (received).
  function jobStatus(j, bal) {
    const st = settle(j), roleOk = (c) => isModel(state.people.find((p) => p.id === c.pid));
    const owed = st.crew.filter((c) => !c.done && !c.idle), noFee = st.crew.filter((c) => c.noFee).length;
    const key = !st.clientPaid ? "pending" : owed.length ? "topay" : st.nOwed && st.crewDone && !noFee ? "paid" : "received";
    let [label, cls] = LV[key];
    if (key === "topay" && !owed.some(roleOk)) label = "Da pagare ai tecnici";
    if (key === "paid" && !st.crew.some((c) => c.done && roleOk(c))) label = "Tecnici pagati";
    const notes = [];
    if (noFee) notes.push(noFee === 1 ? "1 compenso da inserire" : `${noFee} compensi da inserire`);
    if (key !== "paid" && st.nPaid) notes.push(`${st.nPaid} su ${st.nOwed} già pagati`);
    if (st.crew.some((c) => c.direct)) notes.push("i modelli li paga il cliente");
    if (key === "received" && st.crew.some((c) => c.later)) notes.push("compensi dovuti a fine lavoro");
    // Paid with a payment not tied to this job: say so, or they'd be paid twice.
    const covered = key === "topay" ? owed.filter((c) => (bal.get(c.pid)?.wageDue || 0) < c.due - 0.004) : [];
    if (covered.length) notes.push(`dal saldo risulta già pagato, anche in parte: ${covered.map((c) => esc(personName(c.pid))).join(", ")}`);
    return { key, label, cls, notes, st, owed };
  }
  function renderLavori() {
    if (!isAdmin()) return;
    const el = $("#lv");
    if (!state.jobs.length) { $("#lv-status").innerHTML = `<option value="">Tutti gli stati</option>`; el.innerHTML = empty("Ancora nessun lavoro", "Aggiungi un lavoro con cliente, persone e importi: qui vedi a che punto è.", "job-add", "Nuovo lavoro"); return; }
    const q = lvUI.q.trim().toLowerCase(), bal = balances();
    const all = state.jobs.filter((j) => !q || [j.client, j.title, j.location, ...crewOf(j).map(personName)].some((v) => (v || "").toLowerCase().includes(q)))
      .map((j) => ({ j, s: jobStatus(j, bal) })).sort((a, b) => byStart(b.j, a.j));
    const nAbsent = all.filter((x) => modelAbsent(x.j)).length;
    const opts = `<option value="">Tutti gli stati · ${all.length}</option>` + Object.entries(LV).map(([k, [l]]) => `<option value="${k}">${l} · ${all.filter((x) => x.s.key === k).length}</option>`).join("")
      + (nAbsent || lvUI.status === "absent" ? `<option value="absent">Modella assente · ${nAbsent}</option>` : "");
    const sel = $("#lv-status"); if (sel.dataset.sig !== opts) { sel.innerHTML = opts; sel.dataset.sig = opts; } sel.value = lvUI.status;
    const rows = all.filter((x) => !lvUI.status || (lvUI.status === "absent" ? modelAbsent(x.j) : x.s.key === lvUI.status));
    if (!rows.length) { el.innerHTML = empty("Nessun lavoro corrisponde", "Prova un altro stato o un'altra ricerca."); return; }
    el.innerHTML = `<div class="tablebox lv"><table><thead><tr><th>Lavoro</th><th>Cliente</th><th>Persone</th><th class="n">Cliente → noi</th><th class="n">Noi → squadra</th><th>Stato</th><th></th></tr></thead><tbody>${rows.map(({ j, s }) => {
      const mm = jobMoney(j), crew = s.st.crew, team = round2(crew.reduce((t, c) => t + c.earned, 0)), fp = feePeople(j);
      const act = j.archived ? "" : s.key === "pending" ? (noAmount(j) ? `<button class="btn sm" type="button" data-act="job-edit" data-id="${j.id}">Inserisci importo</button>` : `<button class="btn sm" type="button" data-act="job-inv" data-v="paid" data-id="${j.id}">Ha pagato</button>`)
        : s.key === "topay" ? `<button class="btn sm primary" type="button" ${s.owed.length === 1 ? `data-act="job-pay" data-person="${s.owed[0].pid}"` : `data-act="job-open"`} data-id="${j.id}">Paga${s.owed.length > 1 ? ` (${s.owed.length})` : ""}</button>` : "";
      return `<tr>
        <td class="lv-job"><button class="comp-name" type="button" data-act="job-open" data-id="${j.id}">${esc(j.title || jobName(j))}</button><span class="sub">${jobRange(j)}${j.archived ? " · archiviato" : ""} ${unsyncedTag("jobs", j.id)}</span>${jobNotes(j) ? `<span class="jnote">${esc(jobNotes(j))}</span>` : ""}${payNoteHtml(j)}</td>
        <td data-l="Cliente">${esc(j.client || "—")}</td>
        <td data-l="Persone">${absentPill(j)}${crew.length ? `${modelAbsent(j) ? " " : ""}${crew.map((c) => esc(personName(c.pid))).join(", ")}` : modelAbsent(j) ? "" : `<span class="muted">Nessuno</span>`}</td>
        <td class="n" data-l="Cliente → noi">${noAmount(j) ? `<span class="muted">—</span>` : billedLabel(j, mm)}</td>
        <td class="n" data-l="Noi → squadra">${money(team)}</td>
        <td class="lv-st"><span class="pill ${s.cls}">${s.label}</span>${s.notes.map((n) => `<span class="sub">${n}</span>`).join("")}</td>
        <td class="lv-act"><span>${fp.length && !j.archived ? `<button class="btn quiet sm" type="button" data-act="job-fees" data-id="${j.id}">Compensi</button>` : ""}${act}</span></td>
      </tr>`;
    }).join("")}</tbody></table></div>`;
  }
  $("#lv-status").addEventListener("change", (e) => { lvUI.status = e.target.value; renderLavori(); });
  $("#lv-q").addEventListener("input", (e) => { lvUI.q = e.target.value; renderLavori(); });

  // Booking select in the hours and receipt forms
  function jobOptions(sel, selected) {
    const today = isoDay(), from = addDays(today, -60), to = addDays(today, 30);
    const rank = (j) => (jobOn(j, today) ? 0 : j.date > today ? 1 : 2);
    const list = state.jobs.filter((j) => j.id === selected || (jobEnd(j) >= from && j.date <= to))
      .sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? byStart(b, a) : byStart(a, b)));
    sel.innerHTML = `<option value="">Nessun lavoro</option>` + list.map((j) => `<option value="${j.id}">${esc(`${fmtShort(j.date)} · ${jobLabel(j)}`)}</option>`).join("");
    sel.value = list.some((j) => j.id === selected) ? selected : "";
    sel.closest(".field").hidden = !state.jobs.length;
  }
  const bookedOn = (pid, day) => state.jobs.filter((j) => jobOn(j, day) && (j.people || []).includes(pid)).sort(byStart)[0] || null;
  function applyJobToShift(jid, fresh) {
    const j = state.jobs.find((x) => x.id === jid); if (!j) return;
    if (fresh) { const today = isoDay(); $("#sf-date").value = jobOn(j, today) ? today : j.date; }
    if (j.call && (fresh || !$("#sf-start").value)) $("#sf-start").value = j.call;
    $("#sf-job").value = jobLabel(j);
    if (j.location && (fresh || !$("#sf-loc").value.trim())) $("#sf-loc").value = j.location;
    calcHours();
  }
  function jobFillShift(s, shiftId) {
    const from = shiftFromJob; shiftFromJob = null;
    let jid = s.jobId || "";
    if (!shiftId) jid = from?.jobId || bookedOn($("#sf-person").value, isoDay())?.id || "";
    jobOptions($("#sf-jobid"), jid);
    if (!shiftId && jid) applyJobToShift(jid, true);
  }
  $("#sf-jobid").addEventListener("change", (e) => { if (e.target.value) applyJobToShift(e.target.value, !editingShift); });
  function jobFillReceipt(pid) { jobOptions($("#rf-job"), bookedOn(pid, isoDay())?.id || ""); }
  $("#rf-person").addEventListener("change", (e) => { if (!$("#rf-job").value) jobOptions($("#rf-job"), bookedOn(e.target.value, $("#rf-date").value || isoDay())?.id || ""); });
  function receiptJobRow(r) {
    const j = r.jobId && state.jobs.find((x) => x.id === r.jobId);
    return j ? `<dt>Lavoro</dt><dd><button class="btn quiet sm" type="button" data-act="job-open" data-id="${j.id}">${esc(jobLabel(j))}</button></dd>` : "";
  }

  // CSV: what's on the Jobs view (search applied). Billing columns for admins only.
  function exportJobs() {
    const a = isAdmin();
    const head = ["Data", "Fino a", "Cliente", "Lavoro", "Posizione", "Convocazione", "Prenotati", "Ore registrate"];
    if (a) head.push("Il cliente paga", "Compenso", "Tariffa cliente", "Fatturato", "Compensi", "Ricevute", "Costo", "Margine", "Fattura", "Cliente ha pagato il", "Squadra pagata", "Archiviato il");
    const rows = jobsMatching().sort((x, y) => byStart(y, x)).map((j) => {
      const mm = jobMoney(j);
      const r = [j.date, jobEnd(j) > j.date ? jobEnd(j) : "", j.client, j.title, j.location, j.call, crewOf(j).map(personName).join("; "), round2(mm.hours)];
      if (a) r.push(j.billing === "hourly" ? "A ore" : "Compenso fisso", j.billing === "hourly" ? "" : round2(j.fee), j.billing === "hourly" ? round2(j.clientRate) : "", mm.billed, mm.wages, mm.exp, mm.cost, mm.margin, INV[invOf(j)], invOf(j) === "paid" ? j.clientPaidAt || "sì" : "", (() => { const st = settle(j); return st.nOwed ? `${st.nPaid}/${st.nOwed}` : ""; })(), j.archived ? j.archivedAt || "sì" : "");
      return r;
    });
    download(`lavori-${isoDay()}.csv`, [head, ...rows]);
  }

  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-act]"); if (!t || t.disabled) return;
    const id = t.dataset.id;
    switch (t.dataset.act) {
      case "job-open": jobOpenId = id; renderJob(id); return openSheet("#d-job");
      case "job-add": return openJob();
      case "cal-day": cui.sel = t.dataset.day; renderCalendar(); return;
      case "cal-goto": cui.view = "day"; cui.anchor = cui.sel = t.dataset.day; renderCalendar(); window.scrollTo(0, 0); return;
      case "cal-book": return openJob(null, t.dataset.day);
      case "job-edit": return openJob(id);
      case "job-log": shiftFromJob = { jobId: id }; openShift(t.dataset.person); shiftFromJob = null; return;
      case "job-export": return exportJobs();
      case "job-inv": {
        const j = state.jobs.find((x) => x.id === id);
        if (!j || !isAdmin() || j.archived || invOf(j) === t.dataset.v) return;
        if (t.dataset.v === "paid") return openClientPaid([id]);
        return save("jobs", { ...j, invoiceStatus: t.dataset.v, clientPaidAt: "", clientPayMethod: "", clientPayNote: "" }).then(() => toast(`Segnato come ${INV[t.dataset.v].toLowerCase()}`));
      }
      case "client-paid-all": return openClientPaid((t.dataset.ids || "").split(",").filter(Boolean));
      case "client-info": return openClientInfo(t.dataset.client);
      case "client-invoice": return openInvoice(t.dataset.client);
      case "client-mail": return openCmail(t.dataset.client);
      case "job-pay": return openPay(t.dataset.person, id);
      case "req-accept": {
        const r = state.requests.find((x) => x.id === id); if (!r || !isAdmin()) return;
        jobFromRequest = r.id;
        return openJob(null, { client: r.clientName || "", title: r.title, date: r.date, endDate: r.endDate, call: r.call, wrap: r.wrap, location: r.location,
          notes: [`Richiesta: ${needText(r)}`, r.notes, r.contact ? `Contatto: ${r.contact}${r.phone ? " " + r.phone : ""}` : ""].filter(Boolean).join("\n"), people: [] });
      }
      case "req-decline": return armed(t, "Conferma", async () => { const r = state.requests.find((x) => x.id === id); if (r) { await save("requests", { ...r, status: "declined" }); toast("Richiesta rifiutata: il cliente lo vede"); } });
      case "req-reopen": { const r = state.requests.find((x) => x.id === id); return r && save("requests", { ...r, status: "new" }); }
      case "job-mark": case "job-unmark": {
        const j = state.jobs.find((x) => x.id === id), pid = t.dataset.person;
        if (!j || !isAdmin() || j.archived) return;
        const crewPaid = { ...(j.crewPaid || {}) };
        if (t.dataset.act === "job-mark") crewPaid[pid] = isoDay(); else delete crewPaid[pid];
        return save("jobs", { ...j, crewPaid }).then(() => toast(t.dataset.act === "job-mark" ? `${personName(pid)}: segnato come pagato per questo lavoro` : "Segno rimosso"));
      }
      case "job-fees": return openFees(id, t.dataset.person);
      case "job-fattura": {
        const j = state.jobs.find((x) => x.id === id), pid = t.dataset.person;
        if (!j || !isAdmin() || j.archived) return;
        const crewInvoice = { ...(j.crewInvoice || {}) }, had = !!crewInvoice[pid];
        if (had) delete crewInvoice[pid]; else crewInvoice[pid] = isoDay();
        return save("jobs", { ...j, crewInvoice }).then(() => toast(had ? "Segno della fattura tolto" : `Fattura di ${personName(pid)} ricevuta`));
      }
      case "job-archive": {
        const j = state.jobs.find((x) => x.id === id);
        if (!j || !isAdmin() || !settle(j).done) return;
        return save("jobs", { ...j, archived: true, archivedAt: isoDay() }).then(() => { $("#d-job").close(); toast(`${jobName(j)} archiviato`); });
      }
      case "job-unarchive": {
        const j = state.jobs.find((x) => x.id === id);
        if (!j || !isAdmin()) return;
        return save("jobs", { ...j, archived: false, archivedAt: "" }).then(() => toast("Lavoro ripristinato"));
      }
    }
  });
  $("#d-job").addEventListener("close", () => (jobOpenId = null));
  $("#job-seg").addEventListener("click", (e) => { const b = e.target.closest("button"); if (!b) return; jui.view = b.dataset.jv; render(); });
  $("#job-q").addEventListener("input", (e) => { jui.q = e.target.value; render(); });
  document.addEventListener("toggle", (e) => { if (e.target.classList?.contains("jpast")) jui.pastOpen = e.target.open; }, true);

  // ---------- Calendar ----------
  // Where everyone is, day by day, from three sources: jobs they're booked on (planned),
  // hours they logged (worked) and locations they reported (check-ins, fetched from the
  // server's history; the latest one is also on the person). Staff see only themselves.
  // "Mostra note": job notes on the calendar and in Lavori. Remembered on this device.
  let showNotes = true;
  try { showNotes = localStorage.getItem("tc-show-notes") !== "0"; } catch { /* private mode */ }
  const jobNotes = (j) => (showNotes && j && (j.notes || "").trim()) || "";
  function syncNotesToggles() { for (const c of $$(".notes-on")) c.checked = showNotes; }
  for (const c of $$(".notes-on")) c.addEventListener("change", (e) => {
    showNotes = e.target.checked; syncNotesToggles();
    try { localStorage.setItem("tc-show-notes", showNotes ? "1" : "0"); } catch { /* private mode */ }
    render();
  });
  syncNotesToggles();
  const cui = { view: matchMedia("(max-width: 820px)").matches ? "day" : "week", anchor: isoDay(), sel: isoDay(), role: "" };
  const checkins = { key: "", list: [], at: 0, busy: false };
  const parseDay = (iso) => { const [y, m, d] = iso.split("-").map(Number); return new Date(y, m - 1, d); };
  const mondayOf = (iso) => { const d = parseDay(iso); return addDays(iso, -((d.getDay() + 6) % 7)); };
  function calRange() {
    if (cui.view === "month") {
      const first = cui.anchor.slice(0, 7) + "-01", start = mondayOf(first);
      const d = parseDay(first), last = isoDay(new Date(d.getFullYear(), d.getMonth() + 1, 0));
      const end = addDays(mondayOf(last), 6);
      return { start, end, first, last };
    }
    if (cui.view === "day") return { start: cui.anchor, end: cui.anchor };
    const start = mondayOf(cui.anchor);
    return { start, end: addDays(start, 6) };
  }
  const daysOf = (start, end) => { const out = []; for (let d = start; d <= end; d = addDays(d, 1)) out.push(d); return out; };
  const calPeople = () => state.people
    .filter((p) => (isAdmin() ? !cui.role || (p.role || "model") === cui.role : p.id === me?.personId))
    .sort(byName);

  async function loadCheckins(force) {
    const { start, end } = calRange(), key = start + "_" + end;
    if (checkins.busy || (!force && checkins.key === key && Date.now() - checkins.at < 60e3)) return;
    if (!isAdmin() && !me?.personId) return;
    checkins.busy = true;
    try {
      const from = parseDay(start).getTime(), to = parseDay(addDays(end, 1)).getTime();
      const r = await api(`/api/checkins?from=${from}&to=${to}`, { method: "GET" });
      Object.assign(checkins, { key, list: r.checkins || [], at: Date.now() });
      if (ui.tab === "calendar") renderCalendar();
    } catch { /* offline: the calendar shows bookings, hours and latest positions */ }
    finally { checkins.busy = false; }
  }

  // day -> personId -> entries, each { kind: "job" | "shift" | "here", loc, … }
  function calEntries(start, end, people) {
    const ids = new Set(people.map((p) => p.id)), out = new Map();
    const add = (day, pid, e) => {
      if (day < start || day > end || !ids.has(pid)) return;
      if (!out.has(day)) out.set(day, new Map());
      const m = out.get(day); if (!m.has(pid)) m.set(pid, []);
      m.get(pid).push(e);
    };
    for (const j of state.jobs) {
      if (!j.date || jobEnd(j) < start || j.date > end) continue;
      for (const d of daysOf(j.date < start ? start : j.date, jobEnd(j) > end ? end : jobEnd(j)))
        for (const pid of crewOf(j)) add(d, pid, { kind: "job", loc: j.location || "", title: jobName(j), call: j.call || "", jobId: j.id, notes: jobNotes(j) });
    }
    for (const s of state.shifts) {
      if (!s.date) continue;
      const j = s.jobId && state.jobs.find((x) => x.id === s.jobId);
      add(s.date, s.personId, { kind: "shift", loc: s.location || j?.location || "", title: s.job || (j ? jobName(j) : ""), hours: s.hours, start: s.start, end: s.end, pending: approvalOf(s) === "pending" });
    }
    const seen = new Set();
    for (const c of checkins.list) {
      const k = c.personId + "@" + c.at; seen.add(k);
      add(isoDay(new Date(c.at)), c.personId, { kind: "here", loc: c.location, at: c.at });
    }
    for (const p of people) if (p.location && p.locationAt && !seen.has(p.id + "@" + p.locationAt) && !checkins.list.some((c) => c.personId === p.id && Math.abs(c.at - p.locationAt) < 5e3))
      add(isoDay(new Date(p.locationAt)), p.id, { kind: "here", loc: p.location, at: p.locationAt });
    // Within a day: bookings first, then hours, then check-ins by time.
    const rank = { job: 0, shift: 1, here: 2 };
    for (const m of out.values()) for (const list of m.values()) list.sort((a, b) => rank[a.kind] - rank[b.kind] || (a.at || 0) - (b.at || 0));
    return out;
  }
  // The one place to show for a person on a day: the last reported position, else where they logged hours, else the booking.
  const mainPlace = (list) => [...list].reverse().find((e) => e.kind === "here" && e.loc)?.loc || list.find((e) => e.kind === "shift" && e.loc)?.loc || list.find((e) => e.loc)?.loc || list[0]?.title || "";
  const KIND = { job: "Prenotato", shift: "Ore registrate", here: "Posizione segnalata" };
  const kindIcon = (k) => (k === "job" ? CAL : k === "shift" ? ICON.clock : ICON.pin);
  const kindDots = (list) => [...new Set(list.map((e) => e.kind))].map((k) => `<i class="kd k-${k}" title="${KIND[k]}"></i>`).join("");
  const dayLong = (iso) => parseDay(iso).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long" });
  const hm = (ms) => new Date(ms).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });

  function calTitle() {
    const { start, end } = calRange();
    if (matchMedia("(max-width: 820px)").matches) {
      if (cui.view === "month") return parseDay(cui.anchor).toLocaleDateString(locale, { month: "long", year: "numeric" });
      if (cui.view === "day") return (start === isoDay() ? "Oggi · " : "") + parseDay(start).toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short" });
      const x = parseDay(start), y = parseDay(end), same = x.getMonth() === y.getMonth();
      return `${x.toLocaleDateString(locale, same ? { day: "numeric" } : { day: "numeric", month: "short" })} – ${y.toLocaleDateString(locale, { day: "numeric", month: "short" })}`;
    }
    if (cui.view === "month") return parseDay(cui.anchor).toLocaleDateString(locale, { month: "long", year: "numeric" });
    if (cui.view === "day") return (start === isoDay() ? "Oggi · " : "") + parseDay(start).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const a = parseDay(start), b = parseDay(end);
    const sameMonth = a.getMonth() === b.getMonth();
    return `${a.toLocaleDateString(locale, sameMonth ? { day: "numeric" } : { day: "numeric", month: "short" })} – ${b.toLocaleDateString(locale, { day: "numeric", month: sameMonth ? "long" : "short", year: "numeric" })}`;
  }

  function renderCalendar() {
    const sec = $('[data-view="calendar"]');
    sec.dataset.cv = cui.view;
    $$("#cal-seg button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.cv === cui.view)));
    $("#cal-role").value = cui.role;
    if (cui.view === "list") return renderJobs();
    $("#cal-title").textContent = calTitle();
    const el = $("#cal"), people = calPeople();
    if (!state.people.length) {
      el.innerHTML = isAdmin() ? empty("Ancora nessuno in squadra", "Aggiungi modelli e tecnici in Persone. Poi qui vedi dove sono, giorno per giorno.", "add-person", "Aggiungi persona")
        : empty("Calendario vuoto", "Un amministratore deve prima aggiungere le persone.");
      return;
    }
    if (!people.length) {
      el.innerHTML = isAdmin() ? empty("Nessuno con questo filtro", "Scegli «Tutti» per vedere tutta la squadra.")
        : empty("Il tuo accesso non è ancora collegato", "Chiedi a un amministratore di collegare il tuo accesso al tuo nome. Poi qui vedrai i tuoi lavori e dove sei stato.");
      return;
    }
    const { start, end } = calRange(), today = isoDay();
    const legend = `<div class="cal-legend" aria-hidden="true"><span><i class="kd k-job"></i>Prenotato</span><span><i class="kd k-shift"></i>Ore registrate</span><span><i class="kd k-here"></i>Posizione segnalata</span>${isAdmin() && cui.view !== "month" ? `<span class="hint-add">Tocca un'ora libera per prenotare un lavoro</span>` : ""}</div>`;
    if (cui.view === "month") {
      const ent = calEntries(start, end, people);
      if (cui.sel < start || cui.sel > end) cui.sel = today >= start && today <= end ? today : calRange().first;
      el.innerHTML = monthGrid(start, end, ent, today) + legend + dayAgenda(cui.sel, ent.get(cui.sel) || new Map(), people);
    } else {
      cui.sel = cui.view === "day" ? start : cui.sel;
      el.innerHTML = (cui.view === "day" ? dayGrid(start, people) : weekGrid(start, end, people)) + legend;
      // Positions go on through the DOM: the page's security policy forbids style attributes in markup.
      for (const n of el.querySelectorAll("[data-st]")) n.style.cssText = n.dataset.st;
    }
    loadCheckins();
  }

  // ---------- Time grid (day and week views) ----------
  // A real calendar: hours down the side, one column per person (day view) or per day
  // (week view), and a block for every job and every stretch of logged hours.
  const HOUR_PX = 48;
  const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})$/.exec(t || ""); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
  const fmtMin = (n) => `${pad(Math.floor(n / 60) % 24)}:${pad(n % 60)}`;
  const span = (s, e) => { if (e == null || e <= s) e = e != null && e < s ? 1440 : s + 60; return [s, Math.min(e, 1440)]; };
  const jobSpan = (j, day) => {
    const s = toMin(j.call); if (s == null) return null;
    let e = toMin(j.wrap);
    if (e == null) { // no end set: the latest logged end on that day, else a standard 8 hours
      const ends = state.shifts.filter((x) => x.jobId === j.id && x.date === day).map((x) => toMin(x.end)).filter((v) => v != null && v > s);
      e = ends.length ? Math.max(...ends) : s + 480;
    }
    return span(s, e);
  };
  const pinsOf = (day, ids) => {
    const out = [], seen = new Set();
    const add = (pid, at, loc) => { if (!ids.has(pid) || !loc || isoDay(new Date(at)) !== day) return; const k = pid + "@" + Math.round(at / 5e3); if (seen.has(k)) return; seen.add(k); const d = new Date(at); out.push({ pid, at, min: d.getHours() * 60 + d.getMinutes(), loc }); };
    for (const c of checkins.list) add(c.personId, c.at, c.location);
    for (const p of state.people) if (p.location && p.locationAt) add(p.id, p.locationAt, p.location);
    return out.sort((a, b) => a.at - b.at);
  };
  // What one person does on one day. Hours they logged on a job replace the planned block.
  function personDay(pid, day) {
    const timed = [], allday = [], used = new Set();
    for (const j of state.jobs) {
      if (!jobOn(j, day) || !(j.people || []).includes(pid)) continue;
      const mine = state.shifts.filter((s) => s.jobId === j.id && s.personId === pid && s.date === day);
      mine.forEach((s) => used.add(s.id));
      const clocked = mine.filter((s) => toMin(s.start) != null && toMin(s.end) != null);
      const logged = mine.reduce((a, s) => a + (Number(s.hours) || 0), 0);
      if (clocked.length) for (const s of clocked) { const [a, b] = span(toMin(s.start), toMin(s.end)); timed.push({ kind: "shift", s: a, e: b, title: jobName(j), sub: s.location || j.location || "", jnotes: jobNotes(j), shiftId: s.id, jobId: j.id, pending: approvalOf(s) === "pending", note: hrs(s.hours) }); }
      else { const sp = jobSpan(j, day), ev = { kind: "job", title: jobName(j), sub: j.location || "", jnotes: jobNotes(j), jobId: j.id, note: logged ? `${hrs(logged)} registrate` : "" }; if (sp) timed.push({ ...ev, s: sp[0], e: sp[1] }); else allday.push(ev); }
    }
    for (const s of state.shifts) {
      if (s.personId !== pid || s.date !== day || used.has(s.id)) continue;
      const ev = { kind: "shift", title: s.job || "Ore registrate", sub: s.location || "", shiftId: s.id, pending: approvalOf(s) === "pending", note: hrs(s.hours) };
      if (toMin(s.start) != null && toMin(s.end) != null) { const [a, b] = span(toMin(s.start), toMin(s.end)); timed.push({ ...ev, s: a, e: b }); } else allday.push(ev);
    }
    return { timed, allday };
  }
  // The whole agency on one day: one block per job (with who is on it), plus hours logged outside jobs.
  function agencyDay(day, people) {
    const ids = new Set(people.map((p) => p.id)), timed = [], allday = [];
    const first = (id) => personName(id).split(" ")[0];
    for (const j of state.jobs) {
      if (!jobOn(j, day)) continue;
      const crew = crewOf(j).filter((id) => ids.has(id));
      if (!crew.length && (cui.role || crewOf(j).length)) continue;
      const done = new Set(state.shifts.filter((s) => s.jobId === j.id && s.date === day).map((s) => s.personId)).size;
      const ev = { kind: "job", title: jobName(j), sub: j.location || "", jnotes: jobNotes(j), jobId: j.id, who: [modelAbsent(j) ? "Modella assente" : "", crew.map(first).join(", ")].filter(Boolean).join(" · ") || "Nessuno prenotato", note: done ? `ore registrate ${done}/${crew.length}` : "" };
      const sp = jobSpan(j, day); if (sp) timed.push({ ...ev, s: sp[0], e: sp[1] }); else allday.push(ev);
    }
    for (const s of state.shifts) {
      if (s.date !== day || !ids.has(s.personId)) continue;
      const j = s.jobId && state.jobs.find((x) => x.id === s.jobId);
      if (j && jobOn(j, day) && (j.people || []).includes(s.personId)) continue; // already inside the job block
      const ev = { kind: "shift", title: first(s.personId), sub: [s.job, s.location].filter(Boolean).join(" · "), shiftId: s.id, pending: approvalOf(s) === "pending", note: hrs(s.hours) };
      if (toMin(s.start) != null && toMin(s.end) != null) { const [a, b] = span(toMin(s.start), toMin(s.end)); timed.push({ ...ev, s: a, e: b }); } else allday.push(ev);
    }
    return { timed, allday };
  }
  // Side-by-side lanes for blocks that overlap.
  function lanes(list) {
    list.sort((a, b) => a.s - b.s || b.e - a.e);
    let cluster = [], ends = [], maxEnd = -1;
    const close = () => { for (const ev of cluster) ev.lanes = ends.length; cluster = []; ends = []; };
    for (const ev of list) {
      if (ev.s >= maxEnd) close();
      let i = ends.findIndex((t) => t <= ev.s); if (i < 0) i = ends.length;
      ends[i] = ev.e; ev.lane = i; cluster.push(ev); maxEnd = Math.max(maxEnd, ev.e);
    }
    close();
    return list;
  }
  const evAct = (ev) => (ev.shiftId && (isAdmin() || state.shifts.find((s) => s.id === ev.shiftId)?.by === me.id) ? `data-act="edit-shift" data-id="${ev.shiftId}"` : ev.jobId ? `data-act="job-open" data-id="${ev.jobId}"` : "disabled");
  const evBody = (ev, time) => `${time ? `<span class="ev-t">${time}</span>` : ""}<b>${esc(ev.title)}</b>${ev.who ? `<span class="ev-who">${esc(ev.who)}</span>` : ""}${ev.sub ? `<span class="ev-sub">${esc(ev.sub)}</span>` : ""}${ev.note ? `<span class="ev-note">${esc(ev.note)}</span>` : ""}${ev.jnotes ? `<span class="ev-notes">${esc(ev.jnotes)}</span>` : ""}${ev.pending ? `<span class="ev-note">in attesa di approvazione</span>` : ""}`;
  const evTitle = (ev, time) => esc([time, ev.title, ev.who, ev.sub, ev.note, ev.jnotes, ev.pending ? "In attesa di approvazione" : ""].filter(Boolean).join("\n"));

  // cols: [{ day, pid, head, cls, timed, allday, pins }]
  function timeGrid(cols, colMin) {
    const all = cols.flatMap((c) => c.timed), pins = cols.flatMap((c) => c.pins || []);
    const lo = Math.min(7 * 60, ...all.map((e) => e.s), ...pins.map((p) => p.min)), hi = Math.max(20 * 60, ...all.map((e) => e.e), ...pins.map((p) => p.min + 30));
    const from = Math.floor(lo / 60) * 60, to = Math.min(1440, Math.ceil(hi / 60) * 60), H = ((to - from) / 60) * HOUR_PX;
    const y = (m) => ((m - from) / 60) * HOUR_PX;
    const now = new Date(), nowMin = now.getHours() * 60 + now.getMinutes(), today = isoDay();
    const hasAllday = cols.some((c) => c.allday.length);
    const axis = []; for (let m = from; m < to; m += 60) axis.push(`<span data-st="top:${y(m)}px">${fmtMin(m)}</span>`);
    const col = (c) => {
      const blocks = lanes(c.timed).map((ev) => {
        const time = `${fmtMin(ev.s)}–${fmtMin(ev.e)}`, h = Math.max(22, y(ev.e) - y(ev.s) - 2), w = 100 / ev.lanes;
        return `<button type="button" class="ev k-${ev.kind} ${ev.pending ? "pending" : ""} ${h < 44 ? "short" : ""}" data-st="top:${y(ev.s) + 1}px;height:${h}px;left:calc(${ev.lane * w}% + 2px);width:calc(${w}% - 4px)" ${evAct(ev)} title="${evTitle(ev, time)}">${evBody(ev, time)}</button>`;
      }).join("");
      const marks = (c.pins || []).map((p) => `<span class="tg-pin" data-st="top:${y(p.min)}px" title="${esc(`${fmtMin(p.min)} · ${p.loc}`)}">${ICON.pin}</span>`).join("");
      const line = c.day === today && nowMin >= from && nowMin <= to ? `<i class="tg-now" data-st="top:${y(nowMin)}px"></i>` : "";
      return `<div class="tg-col ${c.cls || ""}" data-day="${c.day}" ${c.pid ? `data-pid="${c.pid}"` : ""} data-st="height:${H}px">${blocks}${marks}${line}</div>`;
    };
    return `<div class="tg" data-st="--cols:${cols.length};--colmin:${colMin}px;--hour:${HOUR_PX}px">
      <div class="tg-in">
        <div class="tg-corner"></div>${cols.map((c) => `<div class="tg-head ${c.cls || ""}">${c.head}</div>`).join("")}
        ${hasAllday ? `<div class="tg-corner tg-adl">Senza orario</div>${cols.map((c) => `<div class="tg-all ${c.cls || ""}">${c.allday.map((ev) => `<button type="button" class="ev flat k-${ev.kind} ${ev.pending ? "pending" : ""}" ${ev.act || evAct(ev)} title="${evTitle(ev)}">${evBody(ev)}</button>`).join("")}</div>`).join("")}` : ""}
        <div class="tg-axis" data-st="height:${H}px">${axis.join("")}</div>${cols.map(col).join("")}
      </div>
    </div>`;
  }

  function dayGrid(day, people) {
    const ids = new Set(people.map((p) => p.id)), pins = pinsOf(day, ids), today = isoDay();
    const cols = people.map((p) => {
      const { timed, allday } = personDay(p.id, day), mine = pins.filter((x) => x.pid === p.id), last = mine[mine.length - 1];
      const where = last ? `<span class="tg-where">${ICON.pin}<span>${esc(last.loc)} · ${fmtMin(last.min)}</span></span>` : `<span class="tg-where none">Nessuna posizione</span>`;
      return { day, pid: p.id, cls: day === today ? "today" : "", timed, allday, pins: mine,
        head: `<button type="button" class="tg-person" data-act="detail" data-id="${p.id}"><b>${esc(p.name)}</b><span>${roleLabel(p.role)}</span></button>${where}` };
    });
    return timeGrid(cols, 150);
  }

  function weekGrid(start, end, people) {
    const ids = new Set(people.map((p) => p.id)), today = isoDay(), solo = !isAdmin();
    const cols = daysOf(start, end).map((d) => {
      const dt = parseDay(d), pins = pinsOf(d, ids);
      const { timed, allday } = solo ? personDay(me.personId, d) : agencyDay(d, people);
      // Reported positions: for the office, one chip per place with how many people; for staff, their own.
      const places = new Map(); for (const p of pins) places.set(p.loc, (places.get(p.loc) || new Set()).add(p.pid));
      const whoAll = new Set(pins.map((x) => x.pid));
      const chips = solo || !places.size ? [] : [{ kind: "here", act: `data-act="cal-goto" data-day="${d}"`,
        title: places.size === 1 ? [...places.keys()][0] : `Posizioni: ${places.size} luoghi`,
        note: whoAll.size === 1 ? personName([...whoAll][0]).split(" ")[0] : `${whoAll.size} persone` }];
      return { day: d, cls: d === today ? "today" : "", timed, allday: [...allday, ...chips], pins: solo ? pins : [],
        head: `<button type="button" class="tg-day" data-act="cal-goto" data-day="${d}" title="Apri il giorno"><span>${dt.toLocaleDateString(locale, { weekday: "short" })}</span><b>${dt.getDate()}</b></button>` };
    });
    return timeGrid(cols, 118);
  }

  function monthGrid(start, end, ent, today) {
    const { first, last } = calRange();
    const wd = daysOf(start, addDays(start, 6)).map((d) => `<div class="cal-wd">${parseDay(d).toLocaleDateString(locale, { weekday: "short" })}</div>`).join("");
    const cells = daysOf(start, end).map((d) => {
      const m = ent.get(d) || new Map(), n = m.size, out = d < first || d > last;
      const lines = [...m.entries()].sort((a, b) => personName(a[0]).localeCompare(personName(b[0]), locale)).slice(0, 3)
        .map(([pid, list]) => `<span class="ml"><i class="kd k-${list[list.length - 1].kind}"></i><b>${esc(isAdmin() ? personName(pid).split(" ")[0] : mainPlace(list))}</b>${isAdmin() ? ` ${esc(mainPlace(list))}` : ""}</span>`).join("");
      return `<button type="button" class="cal-mday ${out ? "out" : ""} ${d === today ? "today" : ""} ${d === cui.sel ? "sel" : ""}" data-act="cal-day" data-day="${d}" aria-label="${esc(dayLong(d))}${n ? `, ${n} ${n === 1 ? "persona" : "persone"}` : ""}">
        <span class="dn">${parseDay(d).getDate()}</span>${lines}${n > 3 ? `<span class="more">+${n - 3}</span>` : ""}${n ? `<span class="cnt">${n}</span>` : ""}</button>`;
    }).join("");
    return `<div class="cal-month"><div class="cal-mhead">${wd}</div><div class="cal-mgrid">${cells}</div></div>`;
  }

  function dayAgenda(day, m, people) {
    const withInfo = people.filter((p) => m.has(p.id)), without = people.filter((p) => !m.has(p.id));
    const line = (e) => {
      let txt;
      if (e.kind === "job") txt = `<b>${esc(e.title)}</b>${e.loc ? ` · ${esc(e.loc)}` : ""}${e.call ? ` · convocazione ${esc(e.call)}` : ""}${e.notes ? `<span class="jnote">${esc(e.notes)}</span>` : ""}`;
      else if (e.kind === "shift") txt = `<b>${hrs(e.hours)}</b>${e.start && e.end ? ` ${esc(e.start)}–${esc(e.end)}` : ""}${e.title ? ` · ${esc(e.title)}` : ""}${e.loc ? ` · ${esc(e.loc)}` : ""}${e.pending ? ` <span class="pill wait">In attesa</span>` : ""}`;
      else txt = `<b>${esc(e.loc)}</b> · alle ${hm(e.at)}`;
      const tag = e.kind === "job" ? `button type="button" data-act="job-open" data-id="${e.jobId}"` : "div";
      return `<li class="k-${e.kind}"><${tag} class="ag-line">${kindIcon(e.kind)}<span><span class="ag-k">${KIND[e.kind]}</span>${txt}</span></${tag.split(" ")[0]}></li>`;
    };
    return `<section class="panel cal-agenda" aria-label="${esc(dayLong(day))}">
      <div class="ag-head"><h2>${day === isoDay() ? "Oggi · " : ""}${esc(dayLong(day))}</h2><button class="btn sm" type="button" data-act="cal-goto" data-day="${day}">${CAL}Apri il giorno</button>${isAdmin() ? `<button class="btn sm" type="button" data-act="cal-book" data-day="${day}">${ICON.plus || "+"} Prenota un lavoro</button>` : ""}</div>
      ${withInfo.length ? `<ul class="ag-people">${withInfo.map((p) => `<li><div class="ag-who"><button class="comp-name" type="button" data-act="detail" data-id="${p.id}">${esc(p.name)}</button><span class="tag ${p.role === "technician" ? "technician" : "model"}">${roleLabel(p.role)}</span></div><ul class="ag-lines">${m.get(p.id).map(line).join("")}</ul></li>`).join("")}</ul>`
        : `<p class="muted">${isAdmin() ? "Nessuno è prenotato o ha segnalato una posizione in questo giorno." : "Niente in questo giorno."}</p>`}
      ${isAdmin() && withInfo.length && without.length ? `<p class="ag-none"><span class="eyebrow">Senza informazioni</span> ${without.map((p) => esc(p.name)).join(", ")}</p>` : ""}
    </section>`;
  }

  $("#cal-seg").addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    cui.view = b.dataset.cv;
    if (cui.sel) cui.anchor = cui.sel;
    if (location.hash !== "#calendar") history.replaceState(null, "", "#calendar");
    renderCalendar();
  });
  $('[data-view="calendar"] .cal-nav').addEventListener("click", (e) => {
    const b = e.target.closest("[data-cal]"); if (!b) return;
    if (b.dataset.cal === "today") { cui.anchor = cui.sel = isoDay(); }
    else {
      const dir = b.dataset.cal === "next" ? 1 : -1;
      if (cui.view === "month") { const d = parseDay(cui.anchor); cui.anchor = isoDay(new Date(d.getFullYear(), d.getMonth() + dir, 1)); }
      else cui.anchor = addDays(cui.anchor, (cui.view === "day" ? 1 : 7) * dir);
      cui.sel = "";
    }
    renderCalendar();
  });
  $("#cal").addEventListener("click", (e) => {
    const col = e.target.closest(".tg-col");
    if (!col || e.target.closest(".ev, .tg-pin") || !isAdmin()) return;
    const from = toMin($(".tg-axis span", col.parentNode)?.textContent) ?? 420;
    const min = Math.min(1410, from + Math.floor(((e.clientY - col.getBoundingClientRect().top) / HOUR_PX) * 2) * 30);
    openJob(null, col.dataset.day, fmtMin(min), col.dataset.pid);
  });
  $("#cal-role").addEventListener("change", (e) => { cui.role = e.target.value; renderCalendar(); });

  // ---------- Portfolio ----------
  // A model prepares photos and details here, the office checks them, and only then does the agency's
  // website show them. Online only: none of it is kept on the device.
  let pf = null;          // the model's own portfolio, as the server holds it
  let pfDirty = false;    // details typed and not saved yet
  let pfBusy = "";        // what is being sent right now
  let pfList = null;      // the office's list
  let pfOpen = null;      // the one the office is looking at
  let pfError = "";
  let pfNow = null;       // how things stand, from the last sync: { state, online, note } or a number to check
  const hasPortfolio = () => staffMe() && myPerson().role !== "technician";
  const pfPhoto = (id) => at("/api/portfolio/photos/" + id);
  const pfClip = (id, label) => `<video src="${at("/api/portfolio/videos/" + id)}#t=0.1" controls playsinline preload="metadata" aria-label="${label}"></video>`;
  const PF_FIELDS = [["name", "Nome sul sito"], ["role", "Categoria"], ["city", "Città"], ["height", "Altezza", "cm"], ["bust", "Petto", "cm"], ["waist", "Vita", "cm"], ["hips", "Fianchi", "cm"], ["size", "Taglia"], ["shoes", "Scarpe"], ["hair", "Capelli"], ["eyes", "Occhi"], ["languages", "Lingue"], ["skills", "Cosa sa fare"], ["instagram", "Instagram"], ["bio", "Presentazione"]];
  const pfValue = (v, unit) => (v === undefined || v === "" ? "" : esc(typeof v === "number" ? v.toLocaleString(locale) : v) + (unit ? ` ${unit}` : ""));
  const pfOnline = (e) => (e.status ? e.msg : "Serve internet per il portfolio. Riprova quando sei online.");

  function resetPortfolio() { pf = pfList = pfOpen = pfNow = null; pfDirty = false; pfBusy = pfError = ""; $("#portfolio").innerHTML = ""; }
  // The sync says when the other side has done something: refresh what's open.
  function heardPortfolio(res) {
    const next = res.portfolios ?? res.portfolio ?? null, changed = stable(next) !== stable(pfNow);
    pfNow = next;
    if (changed && ui.tab === "portfolio" && !pfBusy && !$("#d-portfolio").open) loadPortfolio();
  }
  async function loadPortfolio() {
    try {
      pfError = "";
      if (isAdmin()) pfList = (await api("/api/portfolios", { method: "GET" })).portfolios;
      else if (hasPortfolio()) pf = await api("/api/portfolio", { method: "GET" });
    } catch (e) { pfError = pfOnline(e); }
    if (ui.tab === "portfolio") paintPortfolio();
  }
  function pfPill(state, online) {
    const [label, cls] = state === "pending" ? ["In attesa dell'ufficio", "wait"] : state === "rejected" ? ["Da correggere", "over"] : state === "approved" ? ["Sul sito", "paid"] : online ? ["Modifiche da inviare", "owed"] : ["Da completare", "wait"];
    return `<span class="pill ${cls}">${label}</span>`;
  }
  function pfText(state, online, note) {
    const stays = online ? " Intanto sul sito resta la versione approvata." : "";
    if (state === "pending") return (online ? "L'ufficio sta controllando le modifiche." : "L'ufficio sta controllando il tuo portfolio. Appena lo approva compare sul sito.") + stays;
    if (state === "approved") return "Il tuo portfolio è sul sito dell'agenzia.";
    if (state === "rejected") return (note ? "L'ufficio chiede una correzione. Sistema il portfolio e invialo di nuovo." : "L'ufficio ha tolto il portfolio dal sito.") + stays;
    return online ? "Hai fatto delle modifiche: inviale all'ufficio per aggiornare il sito." + stays : "Aggiungi le foto e i tuoi dati, poi invia tutto all'ufficio. Finché non lo approva, sul sito non compare niente.";
  }
  // On the model's own page.
  function portfolioPanel() {
    if (!hasPortfolio()) return "";
    const n = pfNow;
    return `<section class="panel me-coords">
        <div class="me-list-head"><h2>Portfolio</h2><a class="btn sm" href="#portfolio">${n ? "Apri" : "Crea il portfolio"}</a></div>
        <p>${n ? `${pfPill(n.state, n.online)} ${pfText(n.state, n.online, n.note)}` : "Le tue foto e i tuoi dati per il sito dell'agenzia. Compaiono solo dopo l'approvazione dell'ufficio."}</p>
        ${n?.note && n.state !== "pending" ? `<blockquote class="pf-note">${esc(n.note)}</blockquote>` : ""}
      </section>`;
  }

  function paintPortfolio() { if (isAdmin()) paintPfOffice(); else paintPfMine(); }
  function pfWaitingFor(title, text) {
    return `<div class="view-head"><div><h1>${title}</h1><p>${text}</p></div></div>` + (pfError
      ? `<section class="panel"><p>${esc(pfError)}</p><div><button class="btn" type="button" data-act="pf-retry">Riprova</button></div></section>` : `<p class="muted">Caricamento…</p>`);
  }

  // ----- the model -----
  function paintPfMine() {
    const el = $("#portfolio"), head = ["Il mio portfolio", "Le tue foto e i tuoi dati per il sito dell'agenzia. Compaiono solo dopo l'approvazione dell'ufficio."];
    if (!pf) { el.innerHTML = pfWaitingFor(...head); return; }
    if (!$("#pf-form")) {
      const num = (k, label, unit, ph) => `<div class="field"><label for="pf-i-${k}">${label}</label><span class="${unit ? "unit" : ""}"><input id="pf-i-${k}" data-k="${k}" type="number" step="0.5" inputmode="decimal" placeholder="${ph}">${unit ? `<span>${unit}</span>` : ""}</span></div>`;
      const text = (k, label, max, ph, more = "") => `<div class="field"><label for="pf-i-${k}">${label}</label><input id="pf-i-${k}" data-k="${k}" maxlength="${max}" placeholder="${ph}" ${more}></div>`;
      const pick = (k, label, list) => `<div class="field"><label for="pf-i-${k}">${label}</label><select id="pf-i-${k}" data-k="${k}"><option value="">Non indicato</option>${list.map((v) => `<option>${esc(v)}</option>`).join("")}</select></div>`;
      el.innerHTML = `
        <div class="view-head"><div><h1>${head[0]}</h1><p>${head[1]}</p></div><div class="view-actions"><a class="btn" href="#me">${ICON.person}La mia pagina</a></div></div>
        <section class="panel pf-box" id="pf-status" aria-live="polite"></section>
        <section class="panel pf-box">
          <div class="me-list-head"><h2>Foto <span class="muted mono" id="pf-n"></span></h2><button class="btn primary" type="button" id="pf-add">${ICON.plus}Aggiungi foto</button></div>
          <p>La prima è la copertina. Luogo e dati del telefono vengono tolti dalle foto prima di salvarle.</p>
          <input type="file" id="pf-file" accept="image/*" multiple hidden>
          <div class="err" id="pf-photo-err" role="alert" hidden></div>
          <ul class="pf-grid" id="pf-photos"></ul>
        </section>
        <section class="panel pf-box">
          <div class="me-list-head"><h2>Video <span class="muted mono" id="pf-vn"></span></h2><button class="btn" type="button" id="pf-vadd">${ICON.plus}Aggiungi video</button></div>
          <p>MP4 o MOV fino a 200 MB, per esempio una sfilata o una breve presentazione. Il luogo della ripresa viene tolto.</p>
          <input type="file" id="pf-vfile" accept="video/mp4,video/quicktime,.mp4,.mov" hidden>
          <div class="err" id="pf-video-err" role="alert" hidden></div>
          <ul class="pf-grid wide" id="pf-videos"></ul>
        </section>
        <form class="panel pf-box" id="pf-form" novalidate>
          <h2>I tuoi dati</h2>
          <p>Tutto quello che scrivi qui è pubblico una volta approvato. Lascia vuoto ciò che non vuoi mostrare. Telefono e coordinate di pagamento non vengono mai pubblicati.</p>
          <div class="pf-fields">
            ${text("name", "Nome sul sito", 60, "Anna Rossi", "required")}${pick("role", "Categoria", pf.roles)}${text("city", "Città", 60, "Milano")}
            ${num("height", "Altezza", "cm", "176")}${num("bust", "Petto", "cm", "84")}${num("waist", "Vita", "cm", "61")}${num("hips", "Fianchi", "cm", "89")}
            ${text("size", "Taglia", 12, "38")}${num("shoes", "Scarpe", "", "39")}
            ${pick("hair", "Capelli", pf.hair)}${pick("eyes", "Occhi", pf.eyes)}
            ${text("languages", "Lingue", 120, "Italiano, inglese")}${text("instagram", "Instagram", 80, "anna.rossi", 'autocapitalize="none" spellcheck="false"')}
          </div>
          ${text("skills", "Cosa sai fare", 300, "Danza classica, canto, inglese da presentatrice")}
          <div class="field"><label for="pf-i-bio">Presentazione</label><textarea id="pf-i-bio" data-k="bio" rows="4" maxlength="600" placeholder="Esperienze, sfilate, campagne…"></textarea></div>
          <div class="err" id="pf-err" role="alert" hidden></div>
          <div class="sheet-foot"><button class="btn primary" type="submit">Salva i dati</button></div>
        </form>`;
      pfDirty = false;
      $("#pf-form").addEventListener("input", () => (pfDirty = true));
      $("#pf-form").addEventListener("submit", (e) => { e.preventDefault(); attempt(e.currentTarget, $("#pf-err"), async () => { await savePfInfo(); toast("Dati salvati"); }); });
      $("#pf-add").addEventListener("click", () => $("#pf-file").click());
      $("#pf-file").addEventListener("change", (e) => { const files = [...e.target.files]; e.target.value = ""; addPfPhotos(files); });
      $("#pf-vadd").addEventListener("click", () => $("#pf-vfile").click());
      $("#pf-vfile").addEventListener("change", (e) => { const [file] = e.target.files; e.target.value = ""; if (file) addPfVideo(file); });
    }
    if (!pfDirty) for (const inp of $$("[data-k]", el)) inp.value = pf.info[inp.dataset.k] ?? "";
    paintPfStatus(); paintPfPhotos();
  }
  function paintPfStatus() {
    const agreed = $("#pf-ok")?.checked, waiting = pf.state === "pending", can = !waiting && pf.state !== "approved";
    $("#pf-status").innerHTML = `
      <div class="pf-line">${pfPill(pf.state, !!pf.live)}${pf.live && pf.url ? `<a href="${esc(pf.url)}" target="_blank" rel="noopener">Vedi sul sito</a>` : ""}</div>
      <p>${pfText(pf.state, !!pf.live, pf.note)}</p>
      ${pf.note && !waiting ? `<blockquote class="pf-note">${esc(pf.note)}</blockquote>` : ""}
      ${can && !pf.consent ? `<label class="check"><input type="checkbox" id="pf-ok" ${agreed ? "checked" : ""}><span>Ho almeno 18 anni e accetto che le foto, i video e i dati che carico qui siano pubblicati sul sito dell'agenzia dopo l'approvazione dell'ufficio. Posso toglierli quando voglio.${pf.privacy ? ` <a href="${esc(pf.privacy)}" target="_blank" rel="noopener">Leggi l'informativa privacy</a>` : ""}</span></label>` : ""}
      <div class="err" id="pf-send-err" role="alert" hidden></div>
      ${can || pf.live || waiting ? `<div class="sheet-foot">
        ${pf.live || waiting ? `<button class="btn danger left" type="button" data-act="pf-offline">${pf.live ? "Togli dal sito" : "Annulla l'invio"}</button>` : ""}
        ${can ? `<button class="btn primary" type="button" data-act="pf-send" ${pfBusy ? "disabled" : ""}>Invia all'ufficio</button>` : ""}</div>` : ""}`;
  }
  function paintPfPhotos() {
    const live = new Set(pf.live?.photos.map((p) => p.id)), cover = pf.photos.find((p) => p.status !== "no")?.id;
    const tag = (p) => p.status === "no" ? `<span class="pill over">Esclusa dall'ufficio</span>` : live.has(p.id) ? `<span class="pill paid">Sul sito</span>` : `<span class="pill wait">${pf.state === "pending" ? "In attesa" : "Da inviare"}</span>`;
    $("#pf-n").textContent = pf.photos.length ? `${pf.photos.length}/${pf.max}` : "";
    const add = $("#pf-add"); add.disabled = !!pfBusy || pf.photos.length >= pf.max; add.lastChild.textContent = pfBusy || "Aggiungi foto";
    $("#pf-photos").innerHTML = pf.photos.map((p, i) => `<li>
        <a href="${pfPhoto(p.id)}" target="_blank" rel="noopener"><img src="${pfPhoto(p.id)}" width="${p.w}" height="${p.h}" alt="Foto ${i + 1}"></a>
        <div class="pf-line">${p.id === cover ? `<span class="pill inv">Copertina</span>` : ""}${tag(p)}</div>
        <div class="pf-line">${p.id !== cover && p.status !== "no" ? `<button class="btn sm" type="button" data-act="pf-cover" data-id="${p.id}" aria-label="Usa la foto ${i + 1} come copertina">Copertina</button>` : ""}<button class="btn sm danger" type="button" data-act="pf-del" data-id="${p.id}" aria-label="Elimina la foto ${i + 1}">Elimina</button></div>
      </li>`).join("") || `<li class="pf-none">Ancora nessuna foto.</li>`;
    paintPfVideos();
  }
  let pfFilm = ""; // how much of a video has gone
  function paintPfVideos() {
    const live = new Set(pf.live?.videos?.map((v) => v.id)), add = $("#pf-vadd"), list = $("#pf-videos"), shown = $$("[data-act=pf-vdel]", list).map((b) => b.dataset.id).join();
    $("#pf-vn").textContent = pf.videos.length ? `${pf.videos.length}/${pf.maxVideos}` : "";
    add.disabled = !!pfBusy || pf.videos.length >= pf.maxVideos; add.lastChild.textContent = pfFilm || "Aggiungi video";
    const tag = (v) => v.status === "no" ? `<span class="pill over">Escluso dall'ufficio</span>` : live.has(v.id) ? `<span class="pill paid">Sul sito</span>` : `<span class="pill wait">${pf.state === "pending" ? "In attesa" : "Da inviare"}</span>`;
    if (shown && shown === pf.videos.map((v) => v.id).join()) return pf.videos.forEach((v, i) => ($$(".pill", list)[i].outerHTML = tag(v))); // the same ones: whatever is playing goes on
    list.innerHTML = pf.videos.map((v, i) => `<li>${pfClip(v.id, `Video ${i + 1}`)}<div class="pf-line">${tag(v)}<button class="btn sm danger" type="button" data-act="pf-vdel" data-id="${v.id}" aria-label="Elimina il video ${i + 1}">Elimina</button></div></li>`).join("");
  }
  // In pieces of 16 MB: Cloudflare refuses requests over 100, and a lost connection only costs the last one.
  async function addPfVideo(file) {
    if (pfBusy) return;
    const err = $("#pf-video-err"), size = 16 * 1024 * 1024, up = uid();
    showErr(err, file.size > 200 * 1024 * 1024 ? "Il video supera i 200 MB. Accorcialo e riprova." : "");
    if (file.size > 200 * 1024 * 1024) return;
    pfBusy = "Carico…";
    try {
      for (let from = 0, tries = 0; from < file.size;) {
        pfFilm = `Carico… ${Math.round((from / file.size) * 100)}%`; paintPfPhotos(); paintPfStatus();
        try {
          const r = await api(`/api/portfolio/videos?up=${up}&from=${from}&total=${file.size}`, { blob: file.slice(from, from + size, "video/mp4") });
          from += size; tries = 0;
          if (!r.more) { pf = r; tellPf(); }
        } catch (e) { if (e.status || ++tries > 3) throw e; await new Promise((ok) => setTimeout(ok, 1500 * tries)); }
        if (!me || !pf || !$("#pf-form")) { pfBusy = pfFilm = ""; return; }
      }
      toast("Video aggiunto");
    } catch (e) { showErr(err, pfOnline(e)); }
    pfBusy = pfFilm = ""; paintPfPhotos(); paintPfStatus();
  }
  async function savePfInfo() {
    const info = {};
    for (const inp of $$("[data-k]", $("#pf-form"))) {
      if (inp.validity.badInput) throw Object.assign(new Error("number"), { msg: `${inp.labels[0].textContent}: scrivi un numero.` });
      if (inp.value.trim()) info[inp.dataset.k] = inp.value;
    }
    try { pf = await api("/api/portfolio", { body: { info } }); } catch (e) { throw Object.assign(e, { msg: pfOnline(e) }); }
    pfDirty = false; tellPf(); paintPfMine();
  }
  const tellPf = () => { pfNow = { state: pf.state, online: !!pf.live, note: pf.note }; };
  // Every photo is redrawn as a JPEG of at most 1800 px: quick to load on the site, and without the phone's data.
  async function pfJpeg(file) {
    let bmp;
    try { bmp = await createImageBitmap(file); } catch { throw Object.assign(new Error("unreadable"), { status: 415, msg: "questo formato non si legge qui. Salvala come JPEG e riprova." }); }
    const s = Math.min(1, 1800 / Math.max(bmp.width, bmp.height)), c = document.createElement("canvas"), g = c.getContext("2d");
    c.width = Math.max(1, Math.round(bmp.width * s)); c.height = Math.max(1, Math.round(bmp.height * s));
    g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height); bmp.close();
    return new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error("canvas"))), "image/jpeg", 0.86));
  }
  async function addPfPhotos(files) {
    if (!files.length || pfBusy) return;
    const wrong = [];
    showErr($("#pf-photo-err"), "");
    for (const [i, f] of files.entries()) {
      pfBusy = files.length > 1 ? `Carico ${i + 1} di ${files.length}…` : "Carico…"; paintPfPhotos(); paintPfStatus();
      try { pf = await api("/api/portfolio/photos", { blob: await pfJpeg(f) }); tellPf(); }
      catch (e) {
        wrong.push(`${f.name}: ${e.msg || (e.status ? "non caricata." : "nessuna connessione.")}`);
        if (!e.status || e.status === 409) break; // offline, or no room left: the others would fail too
      }
      if (!me || !pf || !$("#pf-form")) { pfBusy = ""; return; } // signed out meanwhile
    }
    pfBusy = ""; paintPfPhotos(); paintPfStatus();
    showErr($("#pf-photo-err"), wrong.join(" "));
    const done = files.length - wrong.length;
    if (done > 0 && !wrong.length) toast(done === 1 ? "Foto aggiunta" : `${done} foto aggiunte`);
  }
  async function pfDo(path, body, said) {
    try { pf = await api("/api/portfolio" + path, { body: body || {} }); tellPf(); paintPfMine(); if (said) toast(said); return true; }
    catch (e) { toast(pfOnline(e)); return false; }
  }
  async function sendPf(btn) {
    const err = $("#pf-send-err");
    showErr(err, "");
    if (!pf.consent && !$("#pf-ok").checked) return showErr(err, "Per inviare il portfolio conferma la casella qui sopra.");
    btn.disabled = true;
    try {
      const consent = pf.consent || $("#pf-ok").checked;
      if (pfDirty) await savePfInfo(); // what's typed goes too
      pf = await api("/api/portfolio/send", { body: { consent } });
      tellPf(); paintPfMine(); toast("Inviato all'ufficio");
    } catch (e) { btn.disabled = false; showErr($("#pf-send-err"), pfOnline(e)); }
  }

  // ----- the office -----
  function paintPfOffice() {
    const el = $("#portfolio"), head = ["Portfolio", "Le foto e i dati che modelli e modelle vogliono mostrare sul sito. Compare solo quello che approvi qui."];
    if (!pfList) { el.innerHTML = pfWaitingFor(...head); return; }
    const n = pfList.filter((p) => p.state === "pending").length;
    el.innerHTML = `<div class="view-head"><div><h1>${head[0]}</h1><p>${head[1]}</p></div><div class="view-actions"><a class="btn" href="#team">${ICON.person}Persone</a></div></div>
      ${pfError ? `<p class="err">${esc(pfError)}</p>` : ""}
      ${pfList.length ? `<section class="queue"><div class="queue-head"><div><h2>${n ? (n === 1 ? "1 da controllare" : `${n} da controllare`) : "Niente da controllare"}</h2><p>${pfList.filter((p) => p.online).length} sul sito</p></div></div>
        <ul class="q-list">${pfList.map((p) => `<li class="q-row pf-row">
          ${p.cover ? `<img src="${pfPhoto(p.cover)}" alt="" loading="lazy">` : `<span class="pf-blank"></span>`}
          <div class="q-main"><div class="q-top"><b>${esc(p.name)}</b>${p.state === "pending" ? `<span class="pill owed">Da controllare</span>` : p.state === "rejected" ? `<span class="pill wait">In correzione</span>` : ""}${p.online ? `<span class="pill paid">Sul sito</span>` : ""}</div>
            <div class="q-sub">${p.photos} foto${p.videos ? ` · ${p.videos} video` : ""}${p.sentAt ? ` · ${p.state === "pending" ? "inviato" : "ultimo invio"} ${ago(p.sentAt)}` : ""}${p.online && p.url ? ` · <a href="${esc(p.url)}" target="_blank" rel="noopener">Vedi sul sito</a>` : ""}</div></div>
          <div class="q-acts"><button class="btn sm ${p.state === "pending" ? "primary" : ""}" type="button" data-act="pf-open" data-id="${esc(p.personId)}">${p.state === "pending" ? "Controlla" : "Apri"}</button></div>
        </li>`).join("")}</ul></section>` : empty("Ancora nessun portfolio", "Ogni modello o modella lo prepara da La mia pagina → Portfolio, con il proprio accesso. Quando lo invia, lo trovi qui.")}`;
  }
  async function openPf(id) {
    try { pfOpen = await api("/api/portfolios/" + encodeURIComponent(id), { method: "GET" }); } catch (e) { toast(pfOnline(e)); return loadPortfolio(); }
    paintPfReview(); openSheet("#d-portfolio").scrollTop = 0;
  }
  function paintPfReview() {
    const v = pfOpen, was = v.live, live = new Set(was?.photos.map((p) => p.id)), liveClips = new Set(was?.videos?.map((p) => p.id)), decide = v.state !== "draft";
    const changed = (k) => was && (was.info[k] ?? "") !== (v.info[k] ?? "");
    const what = { pending: was ? "Ha inviato delle modifiche. Sul sito c'è ancora la versione approvata prima." : "Non è ancora sul sito.", approved: "È sul sito. Puoi cambiare le foto scelte.", rejected: was ? "Rimandato per correzioni. Sul sito c'è ancora la versione approvata prima." : "Rimandato per correzioni. Non è sul sito.", draft: "È sul sito. Sta preparando delle modifiche, che vedrai quando le invia." }[v.state];
    $("#pr-title").textContent = v.name;
    $("#pr-body").innerHTML = `
      <p class="hint">${what}</p>
      <ul class="pf-grid">${v.photos.map((p, i) => `<li>
        <a href="${pfPhoto(p.id)}" target="_blank" rel="noopener"><img src="${pfPhoto(p.id)}" width="${p.w}" height="${p.h}" alt="Foto ${i + 1} di ${esc(v.name)}"></a>
        <div class="pf-line">${decide ? `<label class="pick-all"><input type="checkbox" data-pf="${p.id}" ${p.status === "no" ? "" : "checked"}>Pubblica</label>` : ""}<span class="pill inv" data-cover hidden>Copertina</span>${was && !live.has(p.id) && p.status !== "no" ? `<span class="pill owed">Nuova</span>` : ""}</div></li>`).join("")}</ul>
      ${v.videos.length ? `<ul class="pf-grid wide">${v.videos.map((p, i) => `<li>${pfClip(p.id, `Video ${i + 1} di ${esc(v.name)}`)}<div class="pf-line">${decide ? `<label class="pick-all"><input type="checkbox" data-pv="${p.id}" ${p.status === "no" ? "" : "checked"}>Pubblica</label>` : ""}${was && !liveClips.has(p.id) && p.status !== "no" ? `<span class="pill owed">Nuovo</span>` : ""}</div></li>`).join("")}</ul>` : ""}
      <dl class="kv pf-facts">${PF_FIELDS.filter(([k]) => v.info[k] !== undefined || changed(k)).map(([k, label, unit]) => `<dt>${label}</dt><dd class="${changed(k) ? "pf-new" : ""}">${pfValue(v.info[k], unit) || "<em>tolto</em>"}${changed(k) ? `<span class="sub">prima: ${pfValue(was.info[k], unit) || "vuoto"}</span>` : ""}</dd>`).join("")}</dl>
      ${decide ? `<div class="field"><label for="pr-note">Nota per ${esc(v.name)}</label><textarea id="pr-note" rows="2" maxlength="500" placeholder="La terza foto è sfocata: puoi cambiarla?">${v.state === "approved" ? "" : esc(v.note)}</textarea><span class="hint">Compare nella sua pagina. Serve per rimandare il portfolio.</span></div>` : ""}
      <div class="err" id="pr-err" role="alert" hidden></div>
      <div class="sheet-foot">
        ${was ? `<button class="btn danger left" type="button" data-act="pf-takeoff">Togli dal sito</button>` : ""}
        ${decide && v.state !== "approved" ? `<button class="btn" type="button" data-act="pf-reject">Rimanda per correzioni</button>` : ""}
        ${decide ? `<button class="btn primary" type="button" data-act="pf-approve">${v.state === "approved" ? "Aggiorna il sito" : "Approva e pubblica"}</button>` : ""}
      </div>`;
    markPfCover();
  }
  // The cover is the first photo that gets published.
  function markPfCover() {
    let found = false;
    for (const li of $$("#pr-body .pf-grid:not(.wide) li")) { const on = !found && ($("[data-pf]", li)?.checked ?? true); $("[data-cover]", li).hidden = !on; found ||= on; }
  }
  $("#pr-body").addEventListener("change", markPfCover);
  async function decidePf(what, btn) {
    const v = pfOpen, note = $("#pr-note")?.value.trim() || "";
    const body = { version: v.version, note, photos: $$("[data-pf]:checked").map((x) => x.dataset.pf), videos: $$("[data-pv]:checked").map((x) => x.dataset.pv) };
    showErr($("#pr-err"), ""); btn.disabled = true;
    try {
      await api(`/api/portfolios/${encodeURIComponent(v.personId)}/${what}`, { body });
      $("#d-portfolio").close(); act.loaded = false;
      toast({ approve: `${v.name}: approvato e pubblicato`, reject: `${v.name}: rimandato per correzioni`, offline: `${v.name}: tolto dal sito` }[what]);
      kickSync(0); await loadPortfolio();
    } catch (e) { btn.disabled = false; showErr($("#pr-err"), pfOnline(e)); }
  }

  document.addEventListener("click", (e) => {
    const t = e.target.closest('[data-act^="pf-"]'); if (!t || t.disabled) return;
    const id = t.dataset.id;
    switch (t.dataset.act) {
      case "pf-retry": return loadPortfolio();
      case "pf-send": return sendPf(t);
      case "pf-cover": return pfDo(`/photos/${id}/cover`, null, "Copertina cambiata");
      case "pf-del": return armed(t, "Conferma", () => pfDo(`/photos/${id}/delete`, null, "Foto eliminata"));
      case "pf-vdel": return armed(t, "Conferma", () => pfDo(`/videos/${id}/delete`, null, "Video eliminato"));
      case "pf-offline": return armed(t, "Tocca di nuovo per confermare", () => pfDo("/offline", null, pf.live ? "Tolto dal sito" : "Invio annullato"));
      case "pf-open": return openPf(id);
      case "pf-approve": return decidePf("approve", t);
      case "pf-reject": return decidePf("reject", t);
      case "pf-takeoff": return armed(t, "Tocca di nuovo per confermare", () => decidePf("offline", t));
    }
  });

  // ---------- Routing ----------
  const TABS = ["calendar", "jobs", "team", "hours", "receipts", "payments", "agency", "settings", "me", "portfolio"];
  function route() {
    let h = location.hash.slice(1);
    if (h === "jobs" && !isAdmin()) { cui.view = "list"; h = "calendar"; history.replaceState(null, "", "#calendar"); }
    if ((h === "payments" || h === "agency") && !isAdmin()) h = ""; // staff see their payments on their own page
    if (h === "portfolio" && !isAdmin() && !hasPortfolio()) h = "";
    // Office lands on the calendar, linked staff on their own page.
    ui.tab = TABS.includes(h) ? h : isAdmin() ? "calendar" : staffMe() ? "me" : "team";
    $$(".nav a, .gear").forEach((a) => (a.dataset.tab === ui.tab || (a.dataset.tab === "team" && (ui.tab === "me" || ui.tab === "portfolio")) ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current")));
    $$("[data-view]").forEach((v) => (v.hidden = v.dataset.view !== ui.tab));
    if (ui.tab === "settings") { act.loaded = false; loadAccounts(); loadReminders().then(loadMail); loadPayReminders(); loadBilling(); }
    if (ui.tab === "portfolio") { paintPortfolio(); loadPortfolio(); }
    render();
    window.scrollTo(0, 0);
  }
  window.addEventListener("hashchange", route);

  // ---------- Sign in ----------
  let reauth = false;
  function showAuth(mode, isReauth = false) {
    reauth = isReauth;
    $("#app").hidden = true; $("#portal").hidden = true; $("#auth").hidden = false;
    $("#login-form").hidden = mode !== "login"; $("#setup-form").hidden = mode !== "setup"; $("#signup-form").hidden = mode !== "signup";
    (mode === "login" ? $("#li-user") : mode === "signup" ? $("#sg-name") : $("#su-name")).focus();
  }
  async function enter(user) {
    const prev = await meta.get("me");
    if (prev && prev.id !== user.id) { await idb.wipe(); await loadState(); } // a different person on this device
    // Role or linked person changed: what this login may see is different, so fetch everything again (staff copies carry no billing).
    else if (prev && (prev.role !== user.role || (prev.personId || null) !== (user.personId || null))) await meta.set("rev", 0);
    if (me?.id !== user.id) resetPortfolio();
    me = user; await meta.set("me", user);
    sync.authLost = false;
    if (usesPortal(user)) return showPortal(user);
    $("#auth").hidden = true; $("#portal").hidden = true; $("#app").hidden = false;
    $("#me-chip").innerHTML = `<div><b>${esc(user.name)}</b>${user.role === "admin" ? "Amministratore" : "Collaboratore"}</div>`;
    navigator.storage?.persist?.().catch(() => {});
    loadAccounts();
    route();
    runSync();
  }
  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#li-err"), btn = $("#li-btn");
    showErr(err, ""); btn.disabled = true;
    try {
      const r = await api("/api/login", { body: { username: $("#li-user").value.trim(), password: $("#li-pass").value } });
      $("#li-pass").value = "";
      await enter(r.user);
    } catch (x) {
      showErr(err, x.status ? x.msg : "Nessuna connessione. Devi essere online per accedere.");
    } finally { btn.disabled = false; }
  });
  $("#setup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#su-err"), btn = $("#su-btn");
    showErr(err, ""); btn.disabled = true;
    try {
      const r = await api("/api/setup", { body: { code: $("#su-code").value.trim(), name: $("#su-name").value.trim(), username: $("#su-user").value.trim(), password: $("#su-pass").value } });
      await enter(r.user);
    } catch (x) { showErr(err, x.status ? x.msg : "Nessuna connessione. Devi essere online per la configurazione."); }
    finally { btn.disabled = false; }
  });
  async function logout(btn, unsent) {
    const go = async () => {
      try { await api("/api/logout", {}); } catch { /* offline: still clear the device */ }
      await idb.wipe(); await loadState(); me = null;
      showAuth("login");
    };
    if (unsent) armed(btn, (unsent === 1 ? "Uscire e perdere 1 modifica non inviata?" : `Uscire e perdere ${unsent} modifiche non inviate?`), go);
    else go();
  }

  // ---------- Customers (and people waiting for approval) ----------
  // Customers never get the ledger: this screen talks to its own small API, online only.
  const usesPortal = (u) => !!u && (u.role === "client" || (u.role === "staff" && u.pending));
  const REQ_STATUS = { new: ["Inviata", "wait"], accepted: ["Accettata", "paid"], declined: ["Non disponibile", "over"], cancelled: ["Annullata", "wait"] };
  // ---------- Contract, documents and personal details ----------
  // Only the office and the person see these. Online only, like the portfolio.
  const PAPER = { contract: "Contratto firmato", id: "Documento d'identità" };
  const PA_FIELDS = [["phone", "Telefono", "tel", 40], ["email", "Email", "email", 120], ["birth", "Data di nascita", "date"], ["birthPlace", "Luogo di nascita", "text", 80], ["taxCode", "Codice fiscale", "text", 24], ["nationality", "Nazionalità", "text", 60], ["address", "Indirizzo", "text", 160], ["city", "Città", "text", 60]];
  let pa = null; // what is open: { who, box, info, files }
  const paErr = (e) => (e.status ? e.msg : "Serve internet per i documenti. Riprova quando sei online.");
  async function openPapers(who, box) {
    pa = { who, box }; box.innerHTML = `<p class="muted">Caricamento…</p>`;
    try { const r = await api(`/api/papers/${who}`, { method: "GET" }); if (pa?.box === box) { Object.assign(pa, r); paintPapers(); } }
    catch (e) { if (pa?.box === box) box.innerHTML = `<p>${esc(paErr(e))}</p><div><button class="btn" type="button" data-act="pa-again">Riprova</button></div>`; }
  }
  const paFile = (f) => `<li><a href="${at("/api/papers/file/" + f.id)}" target="_blank" rel="noopener">${esc(f.name)}</a><span class="muted">${new Date(f.at).toLocaleDateString(locale)}, ${esc(f.by)}</span>${isAdmin() ? `<button class="btn sm danger" type="button" data-act="pa-del" data-id="${f.id}">Elimina</button>` : ""}</li>`;
  function paintPapers() {
    pa.box.innerHTML = `
      ${Object.entries(PAPER).map(([kind, label]) => { const list = pa.files.filter((f) => f.kind === kind); return `<div class="pa-kind">
        <div class="me-list-head"><h4>${label}</h4><label class="btn sm pa-up">${list.length ? "Aggiungi un altro" : "Carica"}<input type="file" accept="application/pdf,image/*" data-paper="${kind}"></label></div>
        ${list.length ? `<ul>${list.map(paFile).join("")}</ul>` : `<p class="muted">${kind === "contract" && !isAdmin() ? "Quando l'ufficio ti manda il contratto, firmalo e caricalo qui." : "Ancora nessun file."}</p>`}</div>`; }).join("")}
      <form id="pa-form" novalidate>
        <div class="pf-fields">${PA_FIELDS.map(([k, label, type, max]) => `<div class="field"><label for="pa-${k}">${label}</label><input id="pa-${k}" name="${k}" type="${type}" value="${esc(pa.info[k] ?? "")}" ${max ? `maxlength="${max}"` : ""}></div>`).join("")}</div>
        <div class="err" id="pa-err" role="alert" hidden></div>
        <div class="sheet-foot"><button class="btn primary" type="submit">Salva i dati</button></div>
      </form>`;
  }
  document.addEventListener("submit", (e) => {
    if (e.target.id !== "pa-form") return;
    e.preventDefault();
    attempt(e.target, $("#pa-err"), async () => {
      try { Object.assign(pa, await api(`/api/papers/${pa.who}`, { body: { info: Object.fromEntries(new FormData(e.target)) } })); } catch (x) { throw Object.assign(x, { msg: paErr(x) }); }
      paintPapers(); toast("Dati salvati");
    });
  });
  document.addEventListener("change", async (e) => {
    const kind = e.target.dataset?.paper, file = kind && e.target.files[0]; if (!file) return;
    const label = e.target.closest("label"), typed = new FormData($("#pa-form")); label.classList.add("busy"); label.firstChild.textContent = "Carico…";
    try {
      const body = file.type === "application/pdf" ? file : file.type.startsWith("image/") ? await pfJpeg(file) : null;
      if (!body) throw { status: 415, msg: "Usa un PDF o una foto." };
      if (body.size > 10 * 1024 * 1024) throw { status: 413, msg: "Il file supera i 10 MB." };
      const r = await api(`/api/papers/${pa.who}/files?kind=${kind}&name=${encodeURIComponent(file.name)}`, { blob: body });
      pa.files = r.files; pa.info = { ...r.info, ...Object.fromEntries(typed) }; // what is typed and not saved stays
      toast("File caricato");
    } catch (x) { toast(paErr(x)); }
    if (pa?.files) paintPapers();
  });
  document.addEventListener("click", (e) => {
    const t = e.target.closest('[data-act^="pa-"]'); if (!t || t.disabled) return;
    if (t.dataset.act === "pa-open") { const p = state.people.find((x) => x.id === t.dataset.id); $("#pa-title").textContent = isAdmin() ? p?.name || "Scheda" : "La mia scheda"; openSheet("#d-papers"); return openPapers(isAdmin() ? "p/" + t.dataset.id : "mine", $("#pa-body")); }
    if (t.dataset.act === "pa-again") return openPapers(pa.who, pa.box);
    if (t.dataset.act === "pa-del") return armed(t, "Conferma", async () => {
      try { await api("/api/papers/file/" + t.dataset.id, { method: "DELETE" }); pa.files = pa.files.filter((f) => f.id !== t.dataset.id); paintPapers(); toast("File eliminato"); } catch (x) { toast(paErr(x)); }
    });
    if (t.dataset.act === "pa-leave") return armed(t, "Cancella tutto?", async () => {
      try { await api("/api/withdraw"); location.reload(); } catch (x) { toast(paErr(x)); }
    });
  });

  const needText = (r) => [r.models ? `${r.models} ${r.models === 1 ? "modello/a" : "modelli/e"}` : "", r.technicians ? `${r.technicians} ${r.technicians === 1 ? "tecnico" : "tecnici"}` : ""].filter(Boolean).join(" · ");
  const whenText = (x) => `${fmtShort(x.date)}${x.endDate && x.endDate > x.date ? ` – ${fmtShort(x.endDate)}` : ""}${x.call ? ` · ${esc(x.call)}${x.wrap ? "–" + esc(x.wrap) : ""}` : ""}`;
  let portalData = null;
  function showPortal(user) {
    me = user;
    $("#auth").hidden = true; $("#app").hidden = true; $("#portal").hidden = false;
    $("#pt-name").textContent = user.name;
    $("#pt-kind").textContent = user.role === "client" ? "Clienti" : "Squadra";
    if (user.role === "client") loadPortal(); else paintWaiting();
  }
  function paintWaiting() {
    $("#pt-main").innerHTML = `<section class="panel pt-wait"><h1>Iscrizione ricevuta</h1>
      <p>Grazie, ${esc(me.name.split(" ")[0])}. L'ufficio deve approvare la tua iscrizione: appena lo fa, qui trovi il tuo calendario, le tue ore e le tue ricevute.</p>
      <div class="pt-acts"><button class="btn primary" type="button" id="pt-check">Controlla di nuovo</button><button class="btn danger" type="button" data-act="pa-leave">Ritira l'iscrizione</button></div></section>
      <section class="panel pa-panel"><h2>Contratto e documenti</h2><p>Li vedete solo tu e l'ufficio.</p><div id="pt-papers"></div></section>`;
    openPapers("mine", $("#pt-papers"));
    $("#pt-check").addEventListener("click", async (e) => {
      e.currentTarget.disabled = true;
      try { const r = await api("/api/me", { method: "GET" }); if (!usesPortal(r.user)) return enter(r.user); toast("Non ancora approvata. Riprova più tardi."); }
      catch (x) { toast(x.status ? x.msg : "Nessuna connessione."); }
      paintWaiting();
    });
  }
  async function loadPortal() {
    const el = $("#pt-main");
    if (!portalData) el.innerHTML = `<p class="muted">Caricamento…</p>`;
    try { portalData = await api("/api/client/overview", { method: "GET" }); }
    catch (x) {
      if (x.status === 401) return showAuth("login");
      if (!portalData) { el.innerHTML = `<section class="panel"><p>${esc(x.status ? x.msg : "Nessuna connessione. Riprova quando sei online.")}</p><div><button class="btn" type="button" id="pt-retry">Riprova</button></div></section>`; $("#pt-retry").addEventListener("click", loadPortal); return; }
    }
    paintPortal();
  }
  function paintPortal() {
    const d = portalData, today = isoDay();
    if (d.currency) state.settings = { ...state.settings, currency: d.currency };
    const jobEndOf = (j) => (j.endDate && j.endDate > j.date ? j.endDate : j.date);
    const job = (j) => {
      const pay = j.payment === "paid" ? `<span class="pill paid">Pagato${j.paidAt ? ` · ${fmtShort(j.paidAt)}` : ""}</span>` : j.payment === "invoiced" ? `<span class="pill owed">Fattura da pagare</span>` : `<span class="pill wait">Non ancora fatturato</span>`;
      return `<article class="pt-card">
        <div class="pt-card-h"><div><h3>${esc(j.title || j.client || "Lavoro")}</h3><p>${whenText(j)}${j.location ? ` · ${esc(j.location)}` : ""}</p></div><div class="pt-pay">${j.fee ? `<b class="mono">${money(j.fee)}</b>` : ""}${pay}</div></div>
        ${j.people.length ? `<ul class="pt-people">${j.people.map((p) => `<li><b>${esc(p.name)}</b><span>${roleLabel(p.role)}${p.speciality ? " · " + esc(p.speciality) : ""}</span></li>`).join("")}</ul>` : `<p class="muted">L'ufficio sta ancora scegliendo le persone.</p>`}
      </article>`;
    };
    const req = (r) => {
      const [label, cls] = REQ_STATUS[r.status] || REQ_STATUS.new;
      return `<article class="pt-card">
        <div class="pt-card-h"><div><h3>${esc(r.title)}</h3><p>${whenText(r)}${r.location ? ` · ${esc(r.location)}` : ""}</p></div><span class="pill ${cls}">${label}</span></div>
        <p class="pt-need">${needText(r)}${r.notes ? ` · ${esc(r.notes)}` : ""}</p>
        ${r.status === "declined" && r.reply ? `<p class="muted">Risposta dell'ufficio: ${esc(r.reply)}</p>` : ""}
        ${r.status === "new" ? `<div><button class="btn sm" type="button" data-cancel="${r.id}">Annulla richiesta</button></div>` : ""}
      </article>`;
    };
    const coming = d.jobs.filter((j) => jobEndOf(j) >= today).reverse(), past = d.jobs.filter((j) => jobEndOf(j) < today);
    const open = d.requests.filter((r) => r.status === "new"), answered = d.requests.filter((r) => r.status !== "new" && !(r.status === "accepted" && d.jobs.some((j) => j.requestId === r.id)));
    $("#pt-main").innerHTML = `
      <div class="view-head"><div><h1>Ciao, ${esc(me.name.split(" ")[0])}</h1><p>${esc(me.clientName || me.company || "")}</p></div>
        <div class="view-actions"><button class="btn primary" type="button" id="pt-new">${ICON.plus || ""}Richiedi persone</button></div></div>
      <h2 class="pt-h">Persone inviate${coming.length ? ` · ${coming.length}` : ""}</h2>
      ${coming.length ? coming.map(job).join("") : `<p class="muted pt-empty">Nessun lavoro in programma. Quando l'ufficio accetta una richiesta, qui vedi chi viene, quando e dove.</p>`}
      <h2 class="pt-h">Richieste in attesa${open.length ? ` · ${open.length}` : ""}</h2>
      ${open.length ? open.map(req).join("") : `<p class="muted pt-empty">Nessuna richiesta in attesa.</p>`}
      ${answered.length ? `<h2 class="pt-h">Altre richieste</h2>${answered.map(req).join("")}` : ""}
      ${past.length ? `<h2 class="pt-h">Lavori passati · ${past.length}</h2>${past.map(job).join("")}` : ""}`;
    $("#pt-new").addEventListener("click", () => {
      for (const id of ["rq-title", "rq-end", "rq-call", "rq-wrap", "rq-loc", "rq-notes"]) $("#" + id).value = "";
      $("#rq-date").value = addDays(today, 7); $("#rq-date").min = today; $("#rq-models").value = 1; $("#rq-techs").value = 0;
      showErr($("#rq-err"), ""); openSheet("#d-request");
    });
    $$("#pt-main [data-cancel]").forEach((b) => b.addEventListener("click", () => armed(b, "Tocca di nuovo per annullare", async () => {
      try { await api(`/api/client/requests/${b.dataset.cancel}/cancel`, {}); toast("Richiesta annullata"); } catch (x) { toast(x.status ? x.msg : "Nessuna connessione."); }
      loadPortal();
    })));
  }
  $("#d-request form").addEventListener("submit", (e) => {
    e.preventDefault();
    attempt(e.currentTarget, $("#rq-err"), async () => {
      await api("/api/client/requests", { body: { title: $("#rq-title").value.trim(), date: $("#rq-date").value, endDate: $("#rq-end").value, call: $("#rq-call").value, wrap: $("#rq-wrap").value,
        location: $("#rq-loc").value.trim(), models: $("#rq-models").value, technicians: $("#rq-techs").value, notes: $("#rq-notes").value.trim() } });
      $("#d-request").close(); toast("Richiesta inviata all'ufficio");
      loadPortal();
    }).catch(() => {});
  });
  $("#pt-out").addEventListener("click", () => logout());
  $("#pt-pass").addEventListener("click", () => { $("#cp-cur").value = ""; $("#cp-new").value = ""; showErr($("#cp-err"), ""); openSheet("#d-password"); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && me?.role === "client" && !$("#portal").hidden && !$$("dialog[open]").length) loadPortal(); });

  // ---------- Sign up ----------
  // Only the team signs up; customer accounts are made by the office.
  $("#go-signup").addEventListener("click", (e) => { e.preventDefault(); showErr($("#sg-err"), ""); showAuth("signup"); });
  $("#go-login").addEventListener("click", (e) => { e.preventDefault(); showAuth("login"); });
  $("#signup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const err = $("#sg-err"), btn = $("#sg-btn");
    showErr(err, ""); btn.disabled = true;
    try {
      const r = await api("/api/signup", { body: { kind: "staff", name: $("#sg-name").value.trim(), wants: $("#sg-wants").value, phone: $("#sg-phone").value.trim(), username: $("#sg-user").value.trim(), password: $("#sg-pass").value } });
      $("#sg-pass").value = "";
      await enter(r.user);
    } catch (x) { showErr(err, x.status ? x.msg : "Nessuna connessione. Devi essere online per registrarti."); }
    finally { btn.disabled = false; }
  });

  // ---------- Boot ----------
  window.addEventListener("online", () => { sync.online = true; kickSync(0); });
  window.addEventListener("offline", () => { sync.online = false; paintSync(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") kickSync(0); });
  setInterval(() => { if (navigator.onLine && document.visibilityState === "visible") runSync(); }, 45000);
  setInterval(() => { if (!$$("dialog[open]").length && ui.tab === "team") render(); else paintSync(); }, 60000);
  window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; if (ui.tab === "settings") renderSettings(); });

  $("#today").textContent = new Date().toLocaleDateString(locale, { weekday: "short", day: "numeric", month: "short", year: "numeric" });

  // Office site (admins) or team site (staff): adjust the sign-in screen to match.
  let siteInfo = null;
  async function loadSite() {
    let site = await meta.get("site").catch(() => null);
    try { const r = await fetch(at("/api/site"), { credentials: "same-origin" }); if (r.ok) { site = await r.json(); await meta.set("site", site); } } catch { /* offline: use the saved copy */ }
    if (!site) return;
    siteInfo = site;
    const host = (u) => (u ? new URL(u, location.href).href.replace(/^https?:\/\//, "").replace(/\/$/, "") : "");
    const other = $("#li-other");
    if (site.site === "admin") {
      $("#auth-site").textContent = "Ufficio";
      $("#li-title").textContent = "Accesso ufficio";
      $("#li-sub").textContent = "Per gli amministratori dell'agenzia: persone, tariffe, lavori e pagamenti.";
      if (site.clientUrl) { other.hidden = false; other.innerHTML = `Modello/a o tecnico? Accedi su <a href="${esc(site.clientUrl)}">${esc(host(site.clientUrl))}</a>`; }
    } else if (site.site === "client") {
      $("#auth-site").textContent = "Squadra e clienti";
      $("#li-sub").textContent = "Per modelli/e e tecnici che lavorano con l'agenzia.";
      if (site.adminUrl) { other.hidden = false; other.innerHTML = `Amministratore dell'agenzia? Usa <a href="${esc(site.adminUrl)}">${esc(host(site.adminUrl))}</a>`; }
    }
    $("#su-code-wrap").hidden = !site.setupCode;
    $("#li-signup").hidden = !site.signups;
  }

  const DATA_V = 2; // raise it when staff start to receive something new, or to repair copies on devices
  async function boot() {
    if ("serviceWorker" in navigator) navigator.serviceWorker.register(at("/sw.js?v=17"), { scope: ROOT }).catch(() => {});
    await loadSite();
    // Fetch everything once more when this version needs data that older copies on the device don't have.
    if ((await meta.get("dataV")) !== DATA_V) { await meta.set("rev", 0); await meta.set("dataV", DATA_V); }
    await loadState();
    sync.last = (await meta.get("lastSync")) || 0;
    const cached = await meta.get("me");
    try {
      const r = await fetch(at("/api/me"), { credentials: "same-origin" });
      if (r.ok) {
        const j = await r.json();
        if (j.needsSetup) return showAuth("setup");
        return enter(j.user);
      }
      if (r.status === 401) {
        if (cached && pendingKeys.size) { me = cached; sync.authLost = true; return enter(cached).then(() => { sync.authLost = true; paintSync(); }); }
        return showAuth("login");
      }
      throw new Error("server " + r.status);
    } catch {
      // Offline (or server unreachable): open with what's on this device.
      if (cached && usesPortal(cached)) return showPortal(cached);
      if (cached) { sync.online = false; me = cached; $("#auth").hidden = true; $("#app").hidden = false;
        $("#me-chip").innerHTML = `<div><b>${esc(cached.name)}</b>${cached.role === "admin" ? "Amministratore" : "Collaboratore"}</div>`;
        route(); return; }
      showAuth("login");
      showErr($("#li-err"), "Nessuna connessione. Accedi una volta mentre sei online, poi l'app funziona anche offline.");
    }
  }
  boot();
})();
