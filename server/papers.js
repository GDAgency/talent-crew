// What the office keeps about a person who works with it: the signed contract, an identity document and
// personal details. Private: only the office and the person ever read them, they are never copied to
// other devices, and they go when the person is removed.
//
// The owner is "p:<person>", or "u:<account>" while an application is waiting for an answer.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sendPart } from "./media.js";

const KINDS = { contract: "il contratto", id: "un documento d'identità" };
const MAX_BYTES = 10 * 1024 * 1024, MAX_FILES = 30;
const FIELDS = {
  phone: { label: "Telefono", max: 40 }, email: { label: "Email", max: 120 }, birth: { label: "Data di nascita", max: 10 }, birthPlace: { label: "Luogo di nascita", max: 80 },
  taxCode: { label: "Codice fiscale", max: 16 }, nationality: { label: "Nazionalità", max: 60 }, address: { label: "Indirizzo", max: 160 }, city: { label: "Città", max: 60 },
};
const refuse = (code, say) => { throw Object.assign(new Error(say), { say, code }); };

export function createPapers({ db, dataDir, cleanJpeg, getPerson, getUser, starter, audit, send, fail, readBody, readJson }) {
  const DIR = path.join(dataDir, "papers");
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const fileOf = (id) => path.join(DIR, id);
  db.exec(`
    CREATE TABLE IF NOT EXISTS papers (id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, type TEXT NOT NULL, at INTEGER NOT NULL, by_name TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS papers_owner ON papers(owner);
    CREATE TABLE IF NOT EXISTS paper_info (owner TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);
  const q = {
    files: db.prepare("SELECT id, kind, name, type, at, by_name AS 'by' FROM papers WHERE owner = ? ORDER BY at DESC"),
    file: db.prepare("SELECT * FROM papers WHERE id = ?"),
    add: db.prepare("INSERT INTO papers VALUES (?, ?, ?, ?, ?, ?, ?)"),
    drop: db.prepare("DELETE FROM papers WHERE id = ?"),
    info: db.prepare("SELECT data FROM paper_info WHERE owner = ?"),
    keep: db.prepare("INSERT INTO paper_info VALUES (?, ?) ON CONFLICT(owner) DO UPDATE SET data = excluded.data"),
    has: db.prepare("SELECT 1 FROM papers WHERE owner = ? AND kind = ?"),
  };
  const ownerOf = (user) => (user.person_id ? "p:" + user.person_id : "u:" + user.id);
  const personIn = (owner) => (owner.startsWith("p:") ? owner.slice(2) : null);
  const rm = (id) => fs.rm(fileOf(id), { force: true }, () => {});

  // What was written when applying is already there the first time.
  const info = (owner) => { const r = q.info.get(owner); return r ? JSON.parse(r.data) : starter(owner); };
  const shape = (owner) => ({ info: info(owner), files: q.files.all(owner) });

  function readInfo(given, before, office) {
    const out = {};
    for (const [k, f] of Object.entries(FIELDS)) {
      let v = String(given?.[k] ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
      if (!v) { if (!office && before[k]) out[k] = before[k]; continue; } // only the office empties a detail
      if (k === "taxCode") { v = v.replace(/\s+/g, "").toUpperCase(); if (!/^[A-Z0-9]{16}$/.test(v)) refuse(400, "Il codice fiscale ha 16 caratteri."); }
      if (v.length > f.max) refuse(400, `${f.label}: al massimo ${f.max} caratteri.`);
      if (k === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) refuse(400, "Controlla l'indirizzo email.");
      if (k === "birth" && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v)) || v < "1920-01-01" || v > new Date().toISOString())) refuse(400, "Controlla la data di nascita.");
      out[k] = v;
    }
    return out;
  }
  function readFile(buf) { // told by what is inside, not by the name
    if (buf.toString("latin1", 0, 5) === "%PDF-") return { type: "application/pdf", data: buf };
    if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return { type: "image/png", data: buf };
    const jpeg = cleanJpeg(buf);
    return jpeg ? { type: "image/jpeg", data: jpeg.data } : refuse(415, "Usa un PDF o una foto.");
  }

  async function answer(req, res, user, rest, url) {
    const office = user.role === "admin", one = rest.match(/^file\/([a-f0-9-]{36})$/);
    if (one) {
      const f = q.file.get(one[1]);
      if (!f || (!office && f.owner !== ownerOf(user))) refuse(404, "File non trovato.");
      if (req.method === "GET") {
        return sendPart(req, res, fileOf(f.id), { "Content-Type": f.type, "Cache-Control": "private, no-store", "Content-Security-Policy": "sandbox", "Content-Disposition": `${f.type === "application/pdf" ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16))}` }, () => fail(res, 404, "File non trovato."));
      }
      if (req.method !== "DELETE") refuse(405, "Metodo non consentito");
      if (!office) refuse(403, "Per togliere un file scrivi all'ufficio.");
      q.drop.run(f.id); rm(f.id);
      audit(user, "paper.delete", personIn(f.owner), { what: f.kind });
      return send(res, 200, { ok: true });
    }
    const m = rest.match(/^(?:mine|([pu])\/([A-Za-z0-9_-]{1,64}))(\/files)?$/) || refuse(404, "Non trovato.");
    if (m[1] && !office) refuse(403, "Solo per l'ufficio.");
    if (!m[1] && office) refuse(400, "Apri la scheda da Persone.");
    if (m[1] && !(m[1] === "p" ? getPerson(m[2]) : getUser(m[2])?.role === "staff")) refuse(404, "Persona non trovata. Se l'hai appena aggiunta, aspetta la sincronizzazione.");
    const owner = !m[1] ? ownerOf(user) : m[1] === "u" ? ownerOf(getUser(m[2])) : "p:" + m[2]; // an account may have been linked meanwhile

    if (req.method === "GET" && !m[3]) return send(res, 200, shape(owner));
    if (req.method !== "POST") refuse(405, "Metodo non consentito");
    if (!m[3]) {
      const b = await readJson(req, 10_000);
      q.keep.run(owner, JSON.stringify(readInfo(b?.info, info(owner), office)));
      if (personIn(owner)) audit(user, "paper.info", personIn(owner), {});
      return send(res, 200, shape(owner));
    }
    const kind = url.searchParams.get("kind");
    if (!Object.hasOwn(KINDS, kind || "")) refuse(400, "Richiesta non valida.");
    if (q.files.all(owner).length >= MAX_FILES) refuse(409, `Ci sono già ${MAX_FILES} file. Togline uno per aggiungerne un altro.`);
    const f = readFile(await readBody(req, MAX_BYTES)), id = crypto.randomUUID();
    const name = String(url.searchParams.get("name") || "").replace(/[\u0000-\u001f\u007f/\\]/g, " ").trim().slice(0, 120) || "file";
    await fs.promises.writeFile(fileOf(id), f.data, { flag: "wx", mode: 0o600 });
    q.add.run(id, owner, kind, name, f.type, Date.now(), user.name);
    audit(user, "paper.add", personIn(owner), { what: kind });
    return send(res, 200, shape(owner));
  }

  return {
    // Returns true when the address was one of these.
    async handle(req, res, user, p, url) {
      if (!p.startsWith("/api/papers/")) return false;
      try { await answer(req, res, user, p.slice("/api/papers/".length), url); } catch (e) { if (!e.say) throw e; fail(res, e.code, e.say); }
      return true;
    },
    of: (user) => ({ who: user.person_id ? "p/" + user.person_id : "u/" + user.id, files: q.files.all(ownerOf(user)) }),
    signed: (user) => !!q.has.get(ownerOf(user), "contract"),
    // The account now belongs to a person: what was sent with the application follows. Runs inside the caller's transaction.
    adopt(userId, personId) {
      const from = "u:" + userId, to = "p:" + personId, mine = { ...starter(from), ...(q.info.get(from) ? JSON.parse(q.info.get(from).data) : {}) };
      const had = q.info.get(to) ? JSON.parse(q.info.get(to).data) : {};
      db.prepare("UPDATE papers SET owner = ? WHERE owner = ?").run(to, from);
      if (Object.keys(mine).length) q.keep.run(to, JSON.stringify({ ...mine, ...had }));
      db.prepare("DELETE FROM paper_info WHERE owner = ?").run(from);
    },
    forget(owner) {
      for (const f of q.files.all(owner)) { q.drop.run(f.id); rm(f.id); }
      db.prepare("DELETE FROM paper_info WHERE owner = ?").run(owner);
    },
  };
}
