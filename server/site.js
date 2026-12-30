// The agency's website: quotes, applications, messages, press, web TV, photo galleries, equipment.
//
// The pages live elsewhere and only talk to /api/public/... ; the office manages everything from
// site.html through /api/web/... . All of it is kept in its own database (site.db) and folder
// (site/), so nothing that arrives from the internet is ever written next to the accounts.
// Prices are whole cents, VAT excluded.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dropUnfinished, sendPart, takeVideo } from "./media.js";

export const UNITS = { // what a price is counted by
  flat: {}, person: { qty: true }, person_day: { qty: true, days: true }, day: { days: true }, hour: { qty: true },
};
export function estimate(items, chosen, vat) {
  const lines = [];
  for (const c of chosen) {
    const it = items.find((x) => x.id === c.id);
    if (!it) continue;
    const u = UNITS[it.unit], qty = u.qty ? c.qty : 1, days = u.days ? c.days : 1;
    lines.push({ name: it.name, group: it.group, unit: it.unit, price: it.price, qty, days, amount: it.price === null ? null : it.price * qty * days });
  }
  const net = lines.reduce((t, l) => t + (l.amount || 0), 0), tax = Math.round((net * vat) / 100);
  return { lines, net, vat, tax, total: net + tax, open: lines.filter((l) => l.amount === null).length };
}

// The video addresses that can be shown: an uploaded file, YouTube, Vimeo, Twitch, or a direct link.
export function videoSource(v) {
  const t = String(v || "").trim();
  if (/^media\/[a-f0-9-]{36}$/.test(t)) return { kind: "file", src: t };
  let u, id;
  try { u = new URL(t); } catch { return null; }
  if (u.protocol !== "https:") return null;
  const host = u.hostname.replace(/^(www|m)\./, "");
  if (host === "youtu.be") id = u.pathname.slice(1);
  if (host === "youtube.com") id = u.searchParams.get("v") || /^\/(?:live|embed|shorts)\/([\w-]+)/.exec(u.pathname)?.[1];
  if (/^[\w-]{11}$/.test(id || "")) return { kind: "embed", by: "YouTube", src: `https://www.youtube-nocookie.com/embed/${id}?autoplay=1` };
  if (host === "vimeo.com" && (id = /^\/(\d+)/.exec(u.pathname)?.[1])) return { kind: "embed", by: "Vimeo", src: `https://player.vimeo.com/video/${id}?autoplay=1` };
  if (host === "twitch.tv" && (id = /^\/(\w+)\/?$/.exec(u.pathname)?.[1])) return { kind: "embed", by: "Twitch", src: `https://player.twitch.tv/?channel=${id}&autoplay=true` };
  return /\.(mp4|m3u8)$/i.test(u.pathname) ? { kind: "file", src: u.href } : null;
}

// Is a programme on now, by the clock in Italy? A programme can run past midnight.
const clock = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function moment(at) {
  const p = Object.fromEntries(clock.formatToParts(at).map((x) => [x.type, x.value])), day = `${p.year}-${p.month}-${p.day}`;
  return { day, week: String(new Date(day + "T12:00:00Z").getUTCDay() || 7), time: `${p.hour}:${p.minute}` };
}
export function onAir(s, at = new Date()) {
  const today = moment(at), yesterday = moment(new Date(at - 864e5));
  const runs = (d) => s.days.includes(d.week) && (!s.since || d.day >= s.since) && (!s.until || d.day <= s.until);
  if (s.start === s.stop) return runs(today);
  if (s.start < s.stop) return runs(today) && today.time >= s.start && today.time < s.stop;
  return (runs(today) && today.time >= s.start) || (runs(yesterday) && today.time < s.stop);
}

export const AREAS = ["service", "talent", "content", "location", "catering"];
const GEAR = ["audio", "video", "lights", "structures", "effects"];
const ROLES = ["Modella", "Modello", "Hostess", "Steward", "Artista"];
const SHOTS = { face: true, half: true, full: true, swim: false }; // photo wanted → required
const HAIR = ["Biondi", "Castani", "Neri", "Rossi", "Grigi", "Rasati", "Altro colore"];
const EYES = ["Azzurri", "Verdi", "Nocciola", "Marroni", "Neri", "Grigi"];
const APPLY = [ // name, label, { need, max, from-to, of }
  ["first", "Nome", { need: 1, max: 40 }], ["last", "Cognome", { need: 1, max: 40 }], ["role", "Mi candido come", { need: 1, of: ROLES }],
  ["birth", "Data di nascita", { need: 1, max: 10 }], ["city", "Città", { need: 1, max: 60 }], ["nationality", "Nazionalità", { max: 60 }],
  ["phone", "Telefono", { need: 1, max: 40 }], ["height", "Altezza", { need: 1, from: 120, to: 220 }], ["bust", "Petto", { from: 50, to: 160 }],
  ["waist", "Vita", { from: 40, to: 160 }], ["hips", "Fianchi", { from: 50, to: 170 }], ["shoes", "Scarpe", { need: 1, from: 30, to: 52 }],
  ["size", "Taglia", { max: 12 }], ["trousers", "Taglia pantaloni", { max: 12 }], ["hair", "Capelli", { of: HAIR }], ["eyes", "Occhi", { of: EYES }],
  ["instagram", "Instagram", { max: 80 }], ["car", "Automunita/o", { of: ["Sì", "No"] }], ["travel", "Disponibile a trasferte", { of: ["Sì", "No"] }],
  ["languages", "Lingue", { need: 1, max: 120 }], ["experience", "Esperienze", { max: 2000 }], ["skills", "Capacità e talenti", { max: 1000 }],
];
const MAX_IMAGE = 6 * 1024 * 1024;
const MAX_VIDEO = 500 * 1024 * 1024;
// The pictures built into the site that the office can swap for its own. "hero-heat" is the same photo in
// the colours of the big letters; the office page makes it.
const SPOTS = ["hero", "hero-heat", "about1", "about2", "about3", "about4", "about5", "shop", "talent", "video", "team", "blob1", "blob2", "blob3", "tv"];
const KEEP_DAYS = 730, KEEP_APPLICANT_DAYS = 365; // also written in the website's privacy policy
const EMAIL = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[A-Za-z]{2,}$/;
const refuse = (code, say) => { throw Object.assign(new Error(say), { say, code }); };

export function createSite({ dataDir, cleanJpeg, send, fail, readBody, readJson, accounts, notify }) {
  const DIR = path.join(dataDir, "site");
  fs.mkdirSync(DIR, { recursive: true });
  const fileOf = (id) => path.join(DIR, id);
  const db = new DatabaseSync(path.join(dataDir, "site.db"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS prices (id INTEGER PRIMARY KEY AUTOINCREMENT, grp TEXT NOT NULL, name TEXT NOT NULL, unit TEXT NOT NULL, price INTEGER, pos INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL CHECK (kind IN ('quote','message')), at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS applications (id TEXT PRIMARY KEY, user_id TEXT UNIQUE NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL, ticket TEXT, ticket_until INTEGER);
    CREATE TABLE IF NOT EXISTS application_photos (id TEXT PRIMARY KEY, application TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE, shot TEXT NOT NULL, UNIQUE (application, shot));
    CREATE TABLE IF NOT EXISTS media (id TEXT PRIMARY KEY, type TEXT NOT NULL, w INTEGER, h INTEGER);
    CREATE TABLE IF NOT EXISTS gallery (media TEXT PRIMARY KEY, area TEXT NOT NULL, caption TEXT NOT NULL DEFAULT '', pos INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS press (id INTEGER PRIMARY KEY, title TEXT NOT NULL, day TEXT NOT NULL, text TEXT NOT NULL, media TEXT, published INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS videos (id INTEGER PRIMARY KEY, title TEXT NOT NULL, category TEXT NOT NULL, about TEXT NOT NULL, url TEXT NOT NULL, media TEXT);
    CREATE TABLE IF NOT EXISTS schedule (id INTEGER PRIMARY KEY, place TEXT NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, days TEXT NOT NULL, start TEXT NOT NULL, stop TEXT NOT NULL, since TEXT NOT NULL, until TEXT NOT NULL);
  `);
  const all = (sql, ...a) => db.prepare(sql).all(...a), one = (sql, ...a) => db.prepare(sql).get(...a), run = (sql, ...a) => db.prepare(sql).run(...a);
  const together = (fn) => { db.exec("BEGIN IMMEDIATE"); try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; } };
  const kv = (k, d) => { const r = one("SELECT v FROM kv WHERE k = ?", k); return r ? JSON.parse(r.v) : d; };
  const keep = (k, v) => run("INSERT INTO kv VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, JSON.stringify(v));

  // ---------- Reading what was typed ----------
  const text = (v, label, max, need = true) => {
    const t = String(v ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim();
    if (need && !t) refuse(400, `Manca: ${label}.`);
    if (t.length > max) refuse(400, `${label}: al massimo ${max} caratteri.`);
    return t;
  };
  const email = (v) => { const t = String(v ?? "").trim().toLowerCase(); if (t.length > 120 || !EMAIL.test(t)) refuse(400, "Controlla l'indirizzo email."); return t; };
  const isDay = (t) => /^\d{4}-\d{2}-\d{2}$/.test(t) && !Number.isNaN(Date.parse(t)) && new Date(t).toISOString().slice(0, 10) === t;
  const day = (v, need) => { const t = String(v ?? ""); if (!t && !need) return ""; return isDay(t) ? t : refuse(400, "Data non valida."); };
  const videoUrl = (v) => { const t = text(v, "Indirizzo del video", 500); return videoSource(t) ? t : refuse(400, "Usa un link di YouTube, Vimeo o Twitch, oppure un link https che finisce in .mp4 o .m3u8."); };
  const lang = (v) => (["it", "en", "fr", "de"].includes(v) ? v : "it");

  // ---------- Pictures and videos ----------
  async function savePicture(req) {
    const pic = cleanJpeg(await readBody(req, MAX_IMAGE));
    if (!pic) refuse(415, "Usa una foto JPEG.");
    const id = crypto.randomUUID();
    await fs.promises.writeFile(fileOf(id), pic.data, { flag: "wx" });
    return { id, w: pic.w, h: pic.h };
  }
  async function newPicture(req) { const p = await savePicture(req); run("INSERT INTO media VALUES (?, 'image/jpeg', ?, ?)", p.id, p.w, p.h); return p; }
  async function newVideo(req, url) { // null while pieces are still to come
    const file = await takeVideo(req, url, DIR, MAX_VIDEO);
    if (!file) return null;
    const id = crypto.randomUUID();
    fs.renameSync(file, fileOf(id));
    run("INSERT INTO media VALUES (?, 'video/mp4', NULL, NULL)", id);
    return "media/" + id;
  }
  const dropFile = (id) => fs.rm(fileOf(id), { force: true }, () => {});
  const dropMedia = (id) => { if (id) { run("DELETE FROM media WHERE id = ?", id); dropFile(id); } };
  const dropVideo = (url) => { if (String(url).startsWith("media/")) dropMedia(url.slice(6)); };
  const sendFile = (req, res, id, type, cache) => sendPart(req, res, fileOf(id), { "Content-Type": type, "Cache-Control": cache }, () => fail(res, 404, "Non trovato."));

  // ---------- What is kept ----------
  const priceList = () => ({ vat: kv("vat", 22), note: kv("note", ""), items: all("SELECT id, grp AS 'group', name, unit, price FROM prices ORDER BY pos, id") });
  const gallery = () => { const out = {}; for (const g of all("SELECT g.area, g.caption, m.id, m.w, m.h FROM gallery g JOIN media m ON m.id = g.media ORDER BY g.pos")) (out[g.area] ||= []).push({ id: g.id, w: g.w, h: g.h, caption: g.caption }); return out; };
  const press = (every) => all(`SELECT p.id, p.title, p.day, p.text, p.published, p.media, m.w, m.h FROM press p LEFT JOIN media m ON m.id = p.media ${every ? "" : "WHERE p.published = 1"} ORDER BY p.day DESC, p.id DESC`)
    .map(({ media, w, h, published, ...p }) => ({ ...p, published: !!published, image: media ? { id: media, w, h } : null }));
  const images = () => Object.fromEntries(Object.entries(kv("images", {})).map(([k, id]) => [k, one("SELECT id, w, h FROM media WHERE id = ?", id)]).filter(([, m]) => m));
  const live = () => kv("live", { on: false, title: "", url: "" });
  const programmes = () => all("SELECT * FROM schedule ORDER BY start, id");
  const nowOn = (place) => programmes().filter((s) => s.url && (s.place === place || s.place === "both") && onAir(s)).map(({ title, url }) => ({ title, ...videoSource(url) }));
  const videos = () => all("SELECT id, title, category, about, url, media AS poster FROM videos ORDER BY category, id DESC");
  const quoteNo = (r) => `${new Date(r.at).getFullYear()}/${String(r.id).padStart(3, "0")}`;
  const isPending = (a) => !!accounts.get(a.user_id)?.pending;

  // ---------- The website ----------
  const tries = new Map();
  function slow(ip, what, max = 10) {
    const k = `${what} ${ip}`, now = Date.now(), list = (tries.get(k) || []).filter((t) => now - t < 9e5);
    if (list.length >= max) refuse(429, "Troppi invii da questa connessione. Riprova tra qualche minuto.");
    if (tries.size > 5000) tries.clear();
    tries.set(k, [...list, now]);
  }
  const tell = (subject, lines) => Promise.resolve().then(() => notify(subject, lines)).catch((e) => console.error("Website email:", e.message)); // never holds up the visitor

  function takeQuote(b) {
    const who = { name: text(b.name, "Nome", 120), email: email(b.email), phone: text(b.phone, "Telefono", 40, false), day: day(b.day), place: text(b.place, "Luogo", 120, false), notes: text(b.notes, "Note", 1000, false), lang: lang(b.lang) };
    const list = priceList(), whole = (n, max) => Number.isInteger(n) && n >= 1 && n <= max;
    const chosen = Array.isArray(b.chosen) ? b.chosen.slice(0, 100) : [];
    if (!chosen.length || !chosen.every((c) => c && list.items.some((i) => i.id === c.id) && whole(c.qty, 10000) && whole(c.days, 365))) refuse(400, "Scegli almeno un servizio e controlla le quantità.");
    const sum = estimate(list.items, [...new Map(chosen.map((c) => [c.id, c])).values()], list.vat), at = Date.now();
    const id = Number(run("INSERT INTO inbox (kind, at, data) VALUES ('quote', ?, ?)", at, JSON.stringify({ ...who, sum })).lastInsertRowid);
    const number = quoteNo({ id, at });
    tell(`Preventivo ${number}: ${who.name}`, [`${who.name} ha chiesto un preventivo dal sito.`, ...sum.lines.map((l) => `- ${l.name}`), `Email: ${who.email}`, who.phone && `Telefono: ${who.phone}`]);
    return { number, at, ...who, ...sum, note: list.note };
  }
  function takeMessage(b) {
    const d = { name: text(b.name, "Nome", 120), email: email(b.email), text: text(b.text, "Messaggio", 3000), services: (Array.isArray(b.services) ? b.services : []).slice(0, 12).map((s) => text(s, "Servizi", 40)), when: text(b.when, "Quando", 120, false), where: text(b.where, "Dove", 120, false), lang: lang(b.lang) };
    run("INSERT INTO inbox (kind, at, data) VALUES ('message', ?, ?)", Date.now(), JSON.stringify(d));
    tell(`Messaggio dal sito: ${d.name}`, [d.text, `Email: ${d.email}`]);
    return { ok: true };
  }
  function takeApplication(b) {
    const d = {};
    for (const [k, label, f] of APPLY) {
      const v = text(b[k], label, f.max || 60, !!f.need);
      if (!v) continue;
      if (f.of && !f.of.includes(v)) refuse(400, `${label}: scegli una voce dell'elenco.`);
      if (f.from && !(Number(v.replace(",", ".")) >= f.from && Number(v.replace(",", ".")) <= f.to)) refuse(400, `${label}: scrivi un numero tra ${f.from} e ${f.to}.`);
      d[k] = f.from ? Math.round(Number(v.replace(",", ".")) * 2) / 2 : v;
    }
    const grown = new Date(); grown.setFullYear(grown.getFullYear() - 18);
    if (!isDay(d.birth) || d.birth < "1920-01-01") refuse(400, "Controlla la data di nascita.");
    if (d.birth > grown.toISOString().slice(0, 10)) refuse(400, "Per candidarti devi avere almeno 18 anni.");
    if (b.agree !== true) refuse(400, "Conferma di avere almeno 18 anni e di aver letto come usiamo i tuoi dati.");
    d.email = email(b.email); d.lang = lang(b.lang);
    if (all("SELECT data, user_id FROM applications").some((a) => JSON.parse(a.data).email === d.email && accounts.get(a.user_id))) refuse(409, "Con questa email c'è già una candidatura. Entra dall'Area talent.");
    const user = accounts.open({ name: `${d.first} ${d.last}`, email: d.email, phone: d.phone, password: b.password });
    const id = crypto.randomUUID(), ticket = crypto.randomBytes(24).toString("hex");
    run("INSERT INTO applications VALUES (?, ?, ?, ?, ?, ?)", id, user.id, Date.now(), JSON.stringify(d), crypto.createHash("sha256").update(ticket).digest("hex"), Date.now() + 36e5);
    tell(`Nuova candidatura: ${d.first} ${d.last}`, [`${d.first} ${d.last} si è candidata/o dal sito come ${d.role}.`, "Trovi dati e foto in Lumia, nella sezione Sito."]);
    return { ticket, username: user.username };
  }
  async function applicantPhoto(req, ticket, shot) {
    const find = () => one("SELECT id FROM applications WHERE ticket = ? AND ticket_until > ?", crypto.createHash("sha256").update(ticket).digest("hex"), Date.now()) || refuse(404, "Il tempo per aggiungere foto è finito.");
    if (!Object.hasOwn(SHOTS, shot || "")) refuse(400, "Foto non prevista.");
    find();
    const pic = await savePicture(req);
    try {
      const was = together(() => {
        const a = find(), old = one("SELECT id FROM application_photos WHERE application = ? AND shot = ?", a.id, shot);
        if (old) run("DELETE FROM application_photos WHERE id = ?", old.id);
        run("INSERT INTO application_photos VALUES (?, ?, ?)", pic.id, a.id, shot);
        return old;
      });
      if (was) dropFile(was.id);
    } catch (e) { dropFile(pic.id); throw e; }
    return { ok: true };
  }

  // Returns true when the address was one of these.
  async function open(req, res, what, url, ip) {
    const m = req.method, get = m === "GET" || m === "HEAD", photo = what.match(/^apply\/([a-f0-9]{48})\/photo$/), media = what.match(/^media\/([a-f0-9-]{36})$/);
    if (!photo && !media && !["site", "quote", "message", "apply", "press", "tv"].includes(what)) return false;
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (m === "OPTIONS") {
      res.writeHead(204, { "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "content-type, x-tc", "Access-Control-Max-Age": "86400" });
      res.end();
      return true;
    }
    const fresh = { "Cache-Control": "public, max-age=30" };
    try {
      if (get && media) {
        const f = one("SELECT * FROM media WHERE id = ?", media[1]);
        // Only what the site shows: a release that isn't published keeps its picture to itself.
        if (!f || one("SELECT 1 FROM press WHERE media = ? AND published = 0", f.id)) refuse(404, "Non trovato.");
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        sendFile(req, res, f.id, f.type, "public, max-age=86400");
      } else if (get && what === "site") {
        const l = live(), vids = one("SELECT COUNT(*) AS n FROM videos WHERE url != ''").n;
        send(res, 200, { quote: !!one("SELECT 1 FROM prices"), apply: accounts.canJoin(), press: one("SELECT COUNT(*) AS n FROM press WHERE published = 1").n, tv: l.on || vids > 0 || nowOn("tv").length > 0, home: nowOn("home"), gallery: gallery(), images: images(), gear: kv("gear", null) }, fresh);
      } else if (get && what === "quote") send(res, 200, priceList(), fresh);
      else if (get && what === "press") send(res, 200, { press: press(false).map(({ published, ...p }) => p) }, fresh);
      else if (get && what === "tv") { const l = live(); send(res, 200, { live: l.on ? { title: l.title, ...videoSource(l.url) } : null, now: nowOn("tv"), videos: videos().filter((v) => v.url).map(({ url, ...v }) => ({ ...v, ...videoSource(url) })) }, fresh); }
      else if (m === "POST" && photo) send(res, 200, await applicantPhoto(req, photo[1], url.searchParams.get("shot")));
      else if (m === "POST" && ["quote", "message", "apply"].includes(what)) {
        slow(ip, what);
        const b = (await readJson(req, 30_000)) || {};
        // Visitors never see the "website" box, only programs that fill in everything do.
        if (b.website) send(res, 200, { ok: true });
        else send(res, 200, what === "quote" ? takeQuote(b) : what === "message" ? takeMessage(b) : takeApplication(b));
      } else fail(res, 405, "Metodo non consentito");
    } catch (e) {
      if (!e.say) throw e;
      fail(res, e.code, e.say);
    }
    return true;
  }

  // ---------- The office ----------
  const applications = () => all("SELECT * FROM applications ORDER BY at DESC").filter((a) => accounts.get(a.user_id)).map((a) => {
    const u = accounts.get(a.user_id);
    return { id: a.id, at: a.at, ...JSON.parse(a.data), username: u.username, pending: !!u.pending, papers: accounts.papers(a.user_id), photos: all("SELECT id, shot FROM application_photos WHERE application = ?", a.id) };
  });
  const everything = () => ({
    inbox: all("SELECT * FROM inbox ORDER BY id DESC").map((r) => ({ id: r.id, kind: r.kind, at: r.at, seen: !!r.seen, ...(r.kind === "quote" ? { number: quoteNo(r) } : {}), ...JSON.parse(r.data) })),
    applications: applications(), prices: priceList(), press: press(true), live: live(), videos: videos(),
    schedule: programmes().map((s) => ({ ...s, on: !!s.url && onAir(s) })), gallery: gallery(), images: images(), gear: kv("gear", null), units: Object.keys(UNITS), areas: AREAS, gearGroups: GEAR,
  });
  function dropApplication(id) {
    for (const p of all("SELECT id FROM application_photos WHERE application = ?", id)) dropFile(p.id);
    run("DELETE FROM applications WHERE id = ?", id);
  }

  function savePrices(b) {
    const vat = Number(b.vat);
    if (!(vat >= 0 && vat <= 100)) refuse(400, "IVA non valida.");
    if (!Array.isArray(b.items) || b.items.length > 100) refuse(400, "Listino non valido.");
    const note = text(b.note, "Nota", 500, false), used = new Set(all("SELECT id FROM prices").map((p) => p.id));
    const items = b.items.map((i, pos) => {
      if (!Object.hasOwn(UNITS, i?.unit)) refuse(400, "Unità non valida.");
      if (i.price !== null && !(Number.isInteger(i.price) && i.price >= 0 && i.price <= 1e8)) refuse(400, "Prezzo non valido.");
      return [used.delete(i.id) ? i.id : null, text(i.group, "Gruppo", 40), text(i.name, "Voce", 80), i.unit, i.price, pos];
    });
    together(() => {
      keep("vat", vat); keep("note", note); run("DELETE FROM prices");
      for (const it of items) run("INSERT INTO prices VALUES (?, ?, ?, ?, ?, ?)", ...it); // numbers are never used twice, so an open page can't order something else
    });
  }
  function saveGear(b) {
    const out = {};
    for (const g of GEAR) {
      const list = b?.gear?.[g] ?? [];
      if (!Array.isArray(list) || list.length > 200) refuse(400, "Elenco non valido.");
      out[g] = list.map((x) => { const qty = Number(x?.qty); if (!Number.isInteger(qty) || qty < 0 || qty > 1e5) refuse(400, "La quantità dev'essere un numero intero."); return { name: text(x.name, "Nome", 120), qty, note: text(x.note, "Nota", 200, false) }; });
    }
    keep("gear", GEAR.some((g) => out[g].length) ? out : null);
  }
  const videoFields = (b) => [text(b.title, "Titolo", 120), text(b.category, "Categoria", 60), text(b.about, "Descrizione", 600, false), b.url ? videoUrl(b.url) : ""];
  const pressFields = (b) => [text(b.title, "Titolo", 200), day(b.day, true), text(b.text, "Testo", 20000), b.published === true ? 1 : 0];
  const scheduleFields = (b) => {
    if (!["home", "tv", "both"].includes(b.place)) refuse(400, "Scegli dove trasmettere.");
    if (!/^[1-7]{1,7}$/.test(String(b.days || ""))) refuse(400, "Scegli almeno un giorno.");
    const time = (t) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(t || "") ? t : refuse(400, "Orario non valido."));
    return [b.place, text(b.title, "Titolo", 120), b.url ? videoUrl(b.url) : "", String(b.days), time(b.start), time(b.stop), day(b.since), day(b.until)];
  };

  async function office(req, res, user, what, url) {
    const m = req.method, body = () => readJson(req, 200_000), [kind, id, more] = what.split("/");
    const row = (table) => one(`SELECT * FROM ${table} WHERE id = ?`, id) || refuse(404, "Non trovato: forse è già stato tolto.");
    const ok = (extra) => send(res, 200, { ok: true, ...extra });
    if (what === "" && m === "GET") return send(res, 200, everything());

    if (kind === "inbox" && id) {
      const r = row("inbox");
      if (m === "DELETE") run("DELETE FROM inbox WHERE id = ?", r.id); else if (m === "POST") run("UPDATE inbox SET seen = 1 WHERE id = ?", r.id); else refuse(405, "Metodo non consentito");
      return ok();
    }
    if (kind === "applications" && id === "photo" && m === "GET") {
      if (!one("SELECT 1 FROM application_photos WHERE id = ?", more || "")) refuse(404, "Non trovato.");
      return sendFile(req, res, more, "image/jpeg", "private, no-store");
    }
    if (kind === "applications" && id) {
      const a = row("applications");
      if (!isPending(a)) refuse(409, "A questa candidatura è già stata data una risposta.");
      if (m === "POST" && more === "accept") { accounts.accept(user, a.user_id, JSON.parse(a.data).role); return ok(); }
      if (m === "DELETE") { accounts.refuse(user, a.user_id); dropApplication(a.id); return ok(); }
    }
    if (kind === "prices" && m === "PUT") { savePrices(await body()); return ok(); }
    if (kind === "gear" && m === "PUT") { saveGear(await body()); return ok(); }
    if (kind === "live" && m === "PUT") {
      const b = await body(), on = b.on === true;
      keep("live", { on, title: text(b.title, "Titolo", 120, on), url: on || b.url ? videoUrl(b.url) : "" });
      return ok();
    }
    if (kind === "images" && SPOTS.includes(id)) {
      const put = (more) => { const now = kv("images", {}), old = now[id]; if (more) now[id] = more; else delete now[id]; keep("images", now); dropMedia(old); };
      if (m === "POST") put((await newPicture(req)).id); else if (m === "DELETE") put(); else refuse(405, "Metodo non consentito");
      return ok();
    }
    if (kind === "gallery") {
      if (m === "POST" && !id) {
        const area = url.searchParams.get("area");
        if (!AREAS.includes(area)) refuse(400, "Sezione sconosciuta.");
        const caption = text(url.searchParams.get("caption"), "Descrizione", 200, false), p = await newPicture(req);
        run("INSERT INTO gallery VALUES (?, ?, ?, (SELECT COALESCE(MAX(pos), 0) + 1 FROM gallery))", p.id, area, caption);
        return ok();
      }
      const g = one("SELECT * FROM gallery WHERE media = ?", id || "") || refuse(404, "Foto non trovata.");
      if (m === "DELETE") { run("DELETE FROM gallery WHERE media = ?", g.media); dropMedia(g.media); return ok(); }
      if (m === "PUT") { run("UPDATE gallery SET caption = ? WHERE media = ?", text((await body()).caption, "Descrizione", 200, false), g.media); return ok(); }
      if (m === "POST" && more === "first") { run("UPDATE gallery SET pos = (SELECT MIN(pos) - 1 FROM gallery) WHERE media = ?", g.media); return ok(); }
    }
    if (kind === "press") {
      if (m === "POST" && !id) return ok({ id: Number(run("INSERT INTO press (title, day, text, published) VALUES (?, ?, ?, ?)", ...pressFields(await body())).lastInsertRowid) });
      const p = row("press");
      if (m === "PUT") { run("UPDATE press SET title = ?, day = ?, text = ?, published = ? WHERE id = ?", ...pressFields(await body()), p.id); return ok(); }
      if (m === "POST" && more === "image") { const n = await newPicture(req); run("UPDATE press SET media = ? WHERE id = ?", n.id, p.id); dropMedia(p.media); return ok(); }
      if (m === "DELETE") { run("DELETE FROM press WHERE id = ?", p.id); dropMedia(p.media); return ok(); }
    }
    if (kind === "videos" || kind === "schedule") {
      const tv = kind === "videos", fields = tv ? videoFields : scheduleFields, cols = tv ? ["title", "category", "about", "url"] : ["place", "title", "url", "days", "start", "stop", "since", "until"];
      if (m === "POST" && !id) return ok({ id: Number(run(`INSERT INTO ${kind} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...fields(await body())).lastInsertRowid) });
      const v = row(kind);
      if (m === "PUT") { const b = await body(), f = fields(b.keep === true ? { ...b, url: v.url } : b), next = f[cols.indexOf("url")]; run(`UPDATE ${kind} SET ${cols.map((c) => c + " = ?").join(", ")} WHERE id = ?`, ...f, v.id); if (next !== v.url) dropVideo(v.url); return ok(); }
      if (m === "POST" && more === "file") { const next = await newVideo(req, url); if (!next) return ok({ more: true }); run(`UPDATE ${kind} SET url = ? WHERE id = ?`, next, v.id); dropVideo(v.url); return ok(); }
      if (m === "POST" && more === "poster" && tv) { const n = await newPicture(req); run("UPDATE videos SET media = ? WHERE id = ?", n.id, v.id); dropMedia(v.media); return ok(); }
      if (m === "DELETE") { run(`DELETE FROM ${kind} WHERE id = ?`, v.id); dropVideo(v.url); dropMedia(v.media); return ok(); }
    }
    refuse(404, "Non trovato.");
  }

  // Old requests, and applications nobody answered, are deleted after the time the policy states.
  function tidy() {
    dropUnfinished(DIR);
    run("DELETE FROM inbox WHERE at < ?", Date.now() - KEEP_DAYS * 864e5);
    for (const a of all("SELECT * FROM applications")) {
      const u = accounts.get(a.user_id);
      if (!u) dropApplication(a.id);
      else if (u.pending && a.at < Date.now() - KEEP_APPLICANT_DAYS * 864e5) { accounts.refuse(null, a.user_id); dropApplication(a.id); }
    }
  }

  return {
    open, tidy,
    async handle(req, res, user, p, url) {
      const m = p.match(/^\/api\/web(?:\/(.*))?$/);
      if (!m) return false;
      if (user.role !== "admin") { fail(res, 403, "Solo gli amministratori gestiscono il sito."); return true; }
      try { await office(req, res, user, m[1] || "", url); } catch (e) { if (!e.say) throw e; fail(res, e.code, e.say); }
      return true;
    },
    waiting: () => one("SELECT COUNT(*) AS n FROM inbox WHERE seen = 0").n + all("SELECT user_id FROM applications").filter(isPending).length,
    // What someone wrote when applying, to start their portfolio with.
    starter(userId) {
      const a = one("SELECT data FROM applications WHERE user_id = ?", userId), d = a && JSON.parse(a.data);
      return d ? Object.fromEntries(["role", "city", "height", "bust", "waist", "hips", "size", "shoes", "hair", "eyes", "languages", "skills", "instagram"].filter((k) => d[k]).map((k) => [k, d[k]])) : {};
    },
    applicant: (userId) => { const a = one("SELECT data FROM applications WHERE user_id = ?", userId); return a ? JSON.parse(a.data) : null; },
    forget(userId) { const a = one("SELECT id FROM applications WHERE user_id = ?", userId); if (a) dropApplication(a.id); },
    backup: (file) => db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`),
  };
}
