// Portfolios: the photos and details a model prepares on their own page, and the copy the
// agency's website shows.
//
// Two copies are kept apart. The draft is what the model edits. `live` is a snapshot of what an
// administrator approved, and the only thing the public addresses (/api/public/...) ever read, so
// nothing reaches the website before approval and later edits wait without touching what's online.
// An uploaded photo gets a new id and its file never changes: what was approved is what is shown.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { dropUnfinished, sendPart, takeVideo } from "./media.js";

const MAX_PHOTOS = 30;
const MAX_BYTES = 6 * 1024 * 1024;
const MAX_VIDEOS = 6, MAX_VIDEO_BYTES = 200 * 1024 * 1024;
const ROLES = ["Modella", "Modello", "Hostess", "Steward", "Artista"];
const HAIR = ["Biondi", "Castani", "Neri", "Rossi", "Grigi", "Rasati", "Altro colore"];
const EYES = ["Azzurri", "Verdi", "Nocciola", "Marroni", "Neri", "Grigi"];
// Everything here is public once approved. Phone, email and notes are not in the list on purpose.
const FIELDS = {
  name: { label: "Nome", max: 60 }, role: { label: "Categoria", of: ROLES }, city: { label: "Città", max: 60 },
  height: { label: "Altezza", from: 120, to: 220 }, bust: { label: "Petto", from: 50, to: 160 },
  waist: { label: "Vita", from: 40, to: 160 }, hips: { label: "Fianchi", from: 50, to: 170 },
  size: { label: "Taglia", max: 12 }, shoes: { label: "Scarpe", from: 30, to: 52 },
  hair: { label: "Capelli", of: HAIR }, eyes: { label: "Occhi", of: EYES },
  languages: { label: "Lingue", max: 120 }, skills: { label: "Cosa sai fare", max: 300 }, bio: { label: "Presentazione", max: 600, lines: true },
  instagram: { label: "Instagram", max: 80 },
};
const refuse = (status, text) => { throw Object.assign(new Error(text), { say: text, code: status }); };

function readInfo(given) {
  const out = {};
  for (const [k, f] of Object.entries(FIELDS)) {
    let v = given?.[k];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string" && typeof v !== "number") refuse(400, `${f.label}: valore non valido.`);
    v = String(v).replace(/\r\n?/g, "\n").replace(f.lines ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, " ").trim();
    if (!v) continue;
    if (f.of && !f.of.includes(v)) refuse(400, `${f.label}: scegli una voce dell'elenco.`);
    if (f.max && v.length > f.max) refuse(400, `${f.label}: al massimo ${f.max} caratteri.`);
    if (f.from) {
      const n = Number(v.replace(",", "."));
      if (!(n >= f.from && n <= f.to) || n * 2 !== Math.round(n * 2)) refuse(400, `${f.label}: scrivi un numero tra ${f.from} e ${f.to}.`);
      v = n;
    }
    if (k === "instagram") {
      v = v.replace(/^(https?:\/\/)?(www\.)?instagram\.com\//i, "").replace(/^@/, "").replace(/[/?].*$/, "");
      if (!/^[A-Za-z0-9._]{1,30}$/.test(v)) refuse(400, "Instagram: scrivi solo il nome utente, per esempio anna.rossi");
    }
    out[k] = v;
  }
  return out;
}

// Reads a JPEG's size and leaves out what phones hide in it (where it was taken, the device, a
// thumbnail, a second picture after the end). Keeps the picture and its colour profile.
// null when it isn't a whole JPEG.
export function cleanJpeg(buf) {
  if (buf.length < 4 || buf.readUInt16BE(0) !== 0xffd8) return null;
  const keep = [buf.subarray(0, 2)];
  let i = 2, w = 0, h = 0, pixels = false;
  while (i + 2 <= buf.length) {
    if (buf[i] !== 0xff) return null;
    const mark = buf[i + 1];
    if (mark === 0xff) { i++; continue; }
    if (mark === 0xd9) {
      keep.push(buf.subarray(i, i + 2));
      return w && h && pixels ? { data: Buffer.concat(keep), w, h } : null;
    }
    if (i + 4 > buf.length) return null;
    const len = buf.readUInt16BE(i + 2);
    let end = i + 2 + len;
    if (len < 2 || end > buf.length) return null;
    if (mark >= 0xc0 && mark <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mark)) {
      if (len < 8) return null;
      h = buf.readUInt16BE(i + 5); w = buf.readUInt16BE(i + 7);
    }
    if (mark === 0xda) { // pixels follow, up to the next real marker (FF 00 and FF D0-D7 belong to them)
      pixels = true;
      for (;;) {
        end = buf.indexOf(0xff, end);
        if (end < 0 || end + 1 >= buf.length) return null;
        const next = buf[end + 1];
        if (next === 0 || (next >= 0xd0 && next <= 0xd7)) end += 2; else break;
      }
    }
    const profile = mark === 0xe2 && buf.toString("latin1", i + 4, i + 15) === "ICC_PROFILE";
    const hidden = mark === 0xfe || (mark >= 0xe1 && mark <= 0xef && mark !== 0xee && !profile);
    if (!hidden) keep.push(buf.subarray(i, end));
    i = end;
  }
  return null;
}

export function createPortfolios({ db, dataDir, siteUrl, getPerson, starter = () => ({}), audit, send, fail, readBody, readJson }) {
  const DIR = path.join(dataDir, "portfolio");
  fs.mkdirSync(DIR, { recursive: true });
  dropUnfinished(DIR);
  const fileOf = (id) => path.join(DIR, `${id}.jpg`), videoOf = (id) => path.join(DIR, `${id}.mp4`);
  const site = siteUrl ? siteUrl.replace(/\/*$/, "/") : "";

  // state: draft (being prepared, or changed since it was reviewed) → pending → approved or rejected.
  // version goes up with every change, so an approval only counts for the version that was looked at.
  db.exec(`
    CREATE TABLE IF NOT EXISTS portfolios (
      person_id TEXT PRIMARY KEY,
      slug TEXT UNIQUE,
      info TEXT NOT NULL DEFAULT '{}',
      state TEXT NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','pending','approved','rejected')),
      note TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      live TEXT,
      live_at INTEGER,
      consent_at INTEGER,
      sent_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS portfolio_photos (
      id TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      pos INTEGER NOT NULL,
      w INTEGER NOT NULL,
      h INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','ok','no')),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS portfolio_photos_person ON portfolio_photos(person_id, pos);
    CREATE TABLE IF NOT EXISTS portfolio_videos (
      id TEXT PRIMARY KEY,
      person_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','ok','no')),
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS portfolio_videos_person ON portfolio_videos(person_id, created_at);
  `);
  const q = {
    get: db.prepare("SELECT * FROM portfolios WHERE person_id = ?"),
    bySlug: db.prepare("SELECT * FROM portfolios WHERE slug = ?"),
    make: db.prepare("INSERT OR IGNORE INTO portfolios (person_id, info) VALUES (?, ?)"),
    put: db.prepare("UPDATE portfolios SET slug = ?, info = ?, state = ?, note = ?, version = ?, live = ?, live_at = ?, consent_at = ?, sent_at = ? WHERE person_id = ?"),
    office: db.prepare("SELECT * FROM portfolios WHERE state != 'draft' OR live IS NOT NULL ORDER BY state = 'pending' DESC, sent_at DESC"),
    live: db.prepare("SELECT * FROM portfolios WHERE live IS NOT NULL ORDER BY live_at"),
    waiting: db.prepare("SELECT person_id FROM portfolios WHERE state = 'pending'"),
    drop: db.prepare("DELETE FROM portfolios WHERE person_id = ?"),
    photos: db.prepare("SELECT id, w, h, status FROM portfolio_photos WHERE person_id = ? ORDER BY pos, created_at"),
    photo: db.prepare("SELECT * FROM portfolio_photos WHERE id = ?"),
    ends: db.prepare("SELECT COUNT(*) AS n, MIN(pos) AS first, MAX(pos) AS last FROM portfolio_photos WHERE person_id = ?"),
    addPhoto: db.prepare("INSERT INTO portfolio_photos (id, person_id, pos, w, h, created_at) VALUES (?, ?, ?, ?, ?, ?)"),
    movePhoto: db.prepare("UPDATE portfolio_photos SET pos = ? WHERE id = ?"),
    markPhoto: db.prepare("UPDATE portfolio_photos SET status = ? WHERE id = ?"),
    dropPhoto: db.prepare("DELETE FROM portfolio_photos WHERE id = ?"),
    dropPhotos: db.prepare("DELETE FROM portfolio_photos WHERE person_id = ?"),
    videos: db.prepare("SELECT id, status FROM portfolio_videos WHERE person_id = ? ORDER BY created_at, id"),
    video: db.prepare("SELECT * FROM portfolio_videos WHERE id = ?"),
    addVideo: db.prepare("INSERT INTO portfolio_videos (id, person_id, created_at) VALUES (?, ?, ?)"),
    markVideo: db.prepare("UPDATE portfolio_videos SET status = ? WHERE id = ?"),
    dropVideo: db.prepare("DELETE FROM portfolio_videos WHERE id = ?"),
    dropVideos: db.prepare("DELETE FROM portfolio_videos WHERE person_id = ?"),
  };
  const all = (fn) => { // every step or none
    db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); db.exec("COMMIT"); return r; } catch (e) { db.exec("ROLLBACK"); throw e; }
  };

  // Portfolios are for models who are in the team now: removing the person takes theirs offline.
  const model = (id) => { const p = id ? getPerson(id) : null; return p && p.role !== "technician" ? p : null; };
  const read = (id) => { const r = q.get.get(id); return r && { ...r, info: JSON.parse(r.info), live: r.live ? JSON.parse(r.live) : null }; };
  const write = (r) => q.put.run(r.slug, JSON.stringify(r.info), r.state, r.note, r.version, r.live ? JSON.stringify(r.live) : null, r.live_at, r.consent_at, r.sent_at, r.person_id);
  const touch = (r) => { r.version++; if (r.state !== "pending") { r.state = "draft"; } write(r); };
  const pageOf = (r) => (site && r.live ? `${site}talent.html?m=${encodeURIComponent(r.slug)}` : "");
  const shape = (r, info, photos, videos) => ({ personId: r.person_id, state: r.state, note: r.note, version: r.version, info, photos, videos, live: r.live, url: pageOf(r), sentAt: r.sent_at, liveAt: r.live_at });

  const own = (r) => ({ ...shape(r, r.info, q.photos.all(r.person_id), q.videos.all(r.person_id)), consent: !!r.consent_at, privacy: site && site + "privacy.html", max: MAX_PHOTOS, maxVideos: MAX_VIDEOS, roles: ROLES, hair: HAIR, eyes: EYES });
  // The office sees what was sent. While a model is still preparing changes, it sees what is online.
  const forOffice = (r) => ({ name: model(r.person_id)?.name || "", ...(r.state === "draft" ? shape(r, r.live.info, r.live.photos.map((p) => ({ ...p, status: "ok" })), (r.live.videos || []).map((p) => ({ ...p, status: "ok" }))) : shape(r, r.info, q.photos.all(r.person_id), q.videos.all(r.person_id))) });

  function freeSlug(name) {
    const base = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "talent";
    for (let n = 1; ; n++) { const s = n === 1 ? base : `${base}-${n}`; if (!q.bySlug.get(s)) return s; }
  }
  function sendPhoto(res, id, cache) {
    fs.readFile(fileOf(id), (err, data) => {
      if (err) return fail(res, 404, "Non trovato.");
      send(res, 200, data, { "Content-Type": "image/jpeg", "Cache-Control": cache });
    });
  }

  const sendVideo = (req, res, id, cache) => sendPart(req, res, videoOf(id), { "Content-Type": "video/mp4", "Cache-Control": cache }, () => fail(res, 404, "Non trovato."));

  // ---------- The model's own portfolio ----------
  async function mine(req, res, user, what, url) {
    const id = user.person_id, person = model(id);
    if (!person) return fail(res, 409, "Il portfolio è per modelli e modelle collegati alla squadra. Chiedi all'ufficio di collegare il tuo accesso.");
    if (!q.get.get(id)) {
      const info = { name: String(person.name || "").slice(0, FIELDS.name.max) };
      // Someone who applied on the website finds what they wrote there; what doesn't fit is left out.
      for (const [k, v] of Object.entries(starter(user.id))) try { Object.assign(info, readInfo({ [k]: v })); } catch { /* left empty */ }
      q.make.run(id, JSON.stringify(info));
    }
    if (what === "" && req.method === "GET") return send(res, 200, own(read(id)));
    if (req.method !== "POST") return fail(res, 405, "Metodo non consentito");

    if (what === "") {
      const info = readInfo((await readJson(req, 20_000))?.info), r = read(id);
      if (JSON.stringify(info) !== JSON.stringify(readInfo(r.info))) { r.info = info; touch(r); }
      return send(res, 200, own(read(id)));
    }
    if (what === "photos") {
      const full = () => q.ends.get(id).n >= MAX_PHOTOS && refuse(409, `Puoi caricare al massimo ${MAX_PHOTOS} foto. Eliminane una per aggiungerne un'altra.`);
      full();
      const pic = cleanJpeg(await readBody(req, MAX_BYTES));
      if (!pic) refuse(415, "Usa una foto JPEG.");
      const photo = crypto.randomUUID();
      await fs.promises.writeFile(fileOf(photo), pic.data, { flag: "wx" });
      try {
        all(() => { full(); q.addPhoto.run(photo, id, (q.ends.get(id).last ?? 0) + 1, pic.w, pic.h, Date.now()); touch(read(id)); });
      } catch (e) { fs.rm(fileOf(photo), { force: true }, () => {}); throw e; }
      return send(res, 200, own(read(id)));
    }
    if (what === "videos") {
      const full = () => q.videos.all(id).length >= MAX_VIDEOS && refuse(409, `Puoi caricare al massimo ${MAX_VIDEOS} video. Eliminane uno per aggiungerne un altro.`);
      full();
      const file = await takeVideo(req, url, DIR, MAX_VIDEO_BYTES);
      if (!file) return send(res, 200, { more: true });
      const video = crypto.randomUUID();
      fs.renameSync(file, videoOf(video));
      try { all(() => { full(); q.addVideo.run(video, id, Date.now()); touch(read(id)); }); }
      catch (e) { fs.rm(videoOf(video), { force: true }, () => {}); throw e; }
      return send(res, 200, own(read(id)));
    }
    const v = what.match(/^videos\/([a-f0-9-]{36})\/delete$/);
    if (v) { // leaves the website at once too
      if (q.video.get(v[1])?.person_id !== id) return fail(res, 404, "Video non trovato.");
      all(() => {
        const r = read(id);
        q.dropVideo.run(v[1]); r.version++;
        if (r.live?.videos) r.live.videos = r.live.videos.filter((x) => x.id !== v[1]);
        write(r);
      });
      fs.rm(videoOf(v[1]), { force: true }, () => {});
      return send(res, 200, own(read(id)));
    }
    const m = what.match(/^photos\/([a-f0-9-]{36})\/(cover|delete)$/);
    if (m) {
      const photo = q.photo.get(m[1]);
      if (!photo || photo.person_id !== id) return fail(res, 404, "Foto non trovata.");
      if (m[2] === "cover") {
        if (q.photos.all(id)[0].id !== photo.id) all(() => { q.movePhoto.run(q.ends.get(id).first - 1, photo.id); touch(read(id)); });
        return send(res, 200, own(read(id)));
      }
      // A deleted photo leaves the website at once: nobody has to approve that.
      all(() => {
        const r = read(id);
        q.dropPhoto.run(photo.id);
        r.version++;
        if (r.live) {
          r.live.photos = r.live.photos.filter((x) => x.id !== photo.id);
          if (!r.live.photos.length) { r.live = null; if (r.state === "approved") r.state = "draft"; }
        }
        write(r);
      });
      fs.rm(fileOf(photo.id), { force: true }, () => {});
      return send(res, 200, own(read(id)));
    }
    if (what === "send") {
      const b = await readJson(req, 1000), r = read(id);
      if (r.state === "pending") return send(res, 200, own(r));
      if (!r.info.name) return fail(res, 400, "Scrivi il nome da mostrare sul sito.");
      if (!q.photos.all(id).some((x) => x.status !== "no")) return fail(res, 400, "Aggiungi almeno una foto.");
      if (!r.consent_at && b?.consent !== true) return fail(res, 400, "Per inviare il portfolio conferma di avere almeno 18 anni e di accettare la pubblicazione.");
      Object.assign(r, { state: "pending", note: "", sent_at: Date.now(), consent_at: r.consent_at || Date.now() });
      all(() => { write(r); audit(user, "portfolio.send", id); });
      return send(res, 200, own(read(id)));
    }
    if (what === "offline") { // also takes back the agreement to publish: sending again asks for it
      const r = read(id), was = !!r.live || r.state === "pending";
      Object.assign(r, { live: null, live_at: null, consent_at: null, state: "draft", note: "" });
      all(() => { write(r); if (was) audit(user, "portfolio.offline", id); });
      return send(res, 200, own(read(id)));
    }
    return fail(res, 404, "Non trovato.");
  }

  // ---------- The office ----------
  async function office(req, res, user, what) {
    if (user.role !== "admin") return fail(res, 403, "Solo gli amministratori controllano i portfolio.");
    const get = req.method === "GET";
    if (what === "" && get) {
      return send(res, 200, { portfolios: q.office.all().filter((r) => model(r.person_id)).map((r) => {
        const v = forOffice(read(r.person_id)), shown = v.photos.filter((p) => p.status !== "no");
        return { personId: v.personId, name: v.name, state: v.state, online: !!v.live, url: v.url, photos: shown.length, videos: v.videos.filter((p) => p.status !== "no").length, cover: shown[0]?.id || null, sentAt: v.sentAt };
      }) });
    }
    const m = what.match(/^\/([A-Za-z0-9_-]{1,64})(\/approve|\/reject|\/offline)?$/), id = m?.[1];
    const r = id && model(id) ? read(id) : null;
    if (!r || (r.state === "draft" && !r.live)) return fail(res, 404, "Nessun portfolio inviato da questa persona.");
    if (!m[2] && get) return send(res, 200, forOffice(r));
    if (!m[2] || req.method !== "POST") return fail(res, 405, "Metodo non consentito");
    const b = await readJson(req, 20_000), now = read(id); // read again: it may have changed while the request came in
    const note = String(b?.note ?? "").trim().slice(0, 500);

    if (m[2] === "/offline") {
      if (now.live) all(() => { write({ ...now, live: null, live_at: null, note: note || now.note, state: now.state === "approved" ? "rejected" : now.state }); audit(user, "portfolio.offline", id); });
      return send(res, 200, { ok: true });
    }
    if (now.state === "draft" || b?.version !== now.version) return fail(res, 409, "Il portfolio è cambiato mentre lo guardavi. Riaprilo e controlla la nuova versione.");
    if (m[2] === "/reject") {
      if (!note) return fail(res, 400, "Scrivi cosa va corretto.");
      all(() => { write({ ...now, state: "rejected", note }); audit(user, "portfolio.reject", id, { note: note.slice(0, 200) }); });
      return send(res, 200, { ok: true });
    }
    const photos = q.photos.all(id), videos = q.videos.all(id), chosen = new Set([b.photos, b.videos].flatMap((x) => (Array.isArray(x) ? x : [])));
    const shown = photos.filter((p) => chosen.has(p.id));
    if (!shown.length) return fail(res, 400, "Scegli almeno una foto da pubblicare.");
    all(() => {
      for (const p of photos) q.markPhoto.run(chosen.has(p.id) ? "ok" : "no", p.id);
      for (const v of videos) q.markVideo.run(chosen.has(v.id) ? "ok" : "no", v.id);
      write({ ...now, state: "approved", note: "", slug: now.slug || freeSlug(now.info.name), live: { info: now.info, photos: shown.map(({ id: pid, w, h }) => ({ id: pid, w, h })), videos: videos.filter((v) => chosen.has(v.id)).map((v) => ({ id: v.id })) }, live_at: now.live_at || Date.now() });
      audit(user, "portfolio.approve", id, { photos: shown.length });
    });
    return send(res, 200, { ok: true, url: pageOf(read(id)) });
  }

  // ---------- What anyone can read ----------
  // For the agency's website, which lives at another address. Approved snapshots only.
  function open(req, res, what) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405, "Metodo non consentito");
    const fresh = { "Cache-Control": "public, max-age=60" };
    if (what === "talent") {
      return send(res, 200, { talent: q.live.all().filter((r) => model(r.person_id)).map((r) => {
        const { info, photos } = JSON.parse(r.live);
        return { slug: r.slug, name: info.name, city: info.city || "", role: info.role || "", cover: photos[0] };
      }) }, fresh);
    }
    const one = what.match(/^talent\/([a-z0-9-]{1,80})$/), pic = what.match(/^photos\/([a-f0-9-]{36})$/), clip = what.match(/^videos\/([a-f0-9-]{36})$/);
    if (one) {
      const r = q.bySlug.get(one[1]);
      if (!r?.live || !model(r.person_id)) return fail(res, 404, "Non trovato.");
      return send(res, 200, { slug: r.slug, ...JSON.parse(r.live) }, fresh);
    }
    if (pic) {
      const r = read(q.photo.get(pic[1])?.person_id ?? "");
      if (!r?.live?.photos.some((p) => p.id === pic[1]) || !model(r.person_id)) return fail(res, 404, "Non trovato.");
      return sendPhoto(res, pic[1], "public, max-age=3600");
    }
    if (clip) {
      const r = read(q.video.get(clip[1])?.person_id ?? "");
      if (!r?.live?.videos?.some((v) => v.id === clip[1]) || !model(r.person_id)) return fail(res, 404, "Non trovato.");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      return sendVideo(req, res, clip[1], "public, max-age=3600");
    }
    return fail(res, 404, "Non trovato.");
  }

  return {
    // Returns true when the address was one of these.
    async handle(req, res, user, p, url) {
      const m = p.match(/^\/api\/(portfolio|portfolios)(\/.*)?$/);
      if (!m) return false;
      const rest = m[2] || "", file = rest.match(/^\/(photos|videos)\/([a-f0-9-]{36})$/);
      try {
        if (m[1] === "portfolios") await office(req, res, user, rest);
        else if (file && req.method === "GET") {
          const clip = file[1] === "videos", photo = (clip ? q.video : q.photo).get(file[2]);
          if (!photo || (user.role !== "admin" && photo.person_id !== user.person_id)) fail(res, 404, "Non trovato.");
          else if (clip) sendVideo(req, res, photo.id, "private, max-age=31536000, immutable");
          else sendPhoto(res, photo.id, "private, max-age=31536000, immutable");
        } else await mine(req, res, user, rest.slice(1), url);
      } catch (e) {
        if (!e.say) throw e;
        fail(res, e.code, e.say);
      }
      return true;
    },
    open,
    waiting: () => q.waiting.all().filter((r) => model(r.person_id)).length,
    brief: (id) => { const r = model(id) ? read(id) : null; return r ? { state: r.state, online: !!r.live, note: r.note } : null; },
    // The person was removed from the team: nothing of theirs is kept. Runs inside the caller's transaction.
    forget(id) {
      for (const p of q.photos.all(id)) fs.rm(fileOf(p.id), { force: true }, () => {});
      for (const v of q.videos.all(id)) fs.rm(videoOf(v.id), { force: true }, () => {});
      q.dropPhotos.run(id); q.dropVideos.run(id); q.drop.run(id);
    },
  };
}
