// Brings the content of the first test website (gd.sqlite and its media folder) into Lumia's
// website section: price list, gallery photos, press releases, videos, programmes, equipment.
// Accounts, applications and messages are left behind. Runs once: it stops if there is content already.
//   node tools/import-site.mjs <folder with gd.sqlite and media/> <Lumia's data folder>
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { cleanJpeg } from "../server/portfolio.js";

const [from, to] = process.argv.slice(2);
if (!from || !to) { console.error("Usage: node tools/import-site.mjs <folder with gd.sqlite> <data folder>"); process.exit(1); }
if (!fs.existsSync(path.join(to, "site.db"))) { console.error("STOP: start Lumia once on this data folder first. Nothing changed."); process.exit(1); }
const old = new DatabaseSync(path.join(from, "gd.sqlite"), { readOnly: true }), db = new DatabaseSync(path.join(to, "site.db"));
db.exec("PRAGMA busy_timeout = 15000");
const rows = (t, order = "rowid") => old.prepare(`SELECT * FROM ${t} ORDER BY ${order}`).all();
if (["prices", "gallery", "press", "videos", "schedule"].some((t) => db.prepare(`SELECT 1 FROM ${t}`).get())) { console.error("STOP: the website section already has content. Nothing changed."); process.exit(1); }

const UNIT = { forfait: "flat", persona: "person", persona_giorno: "person_day", giorno: "day", ora: "hour" };
const written = [], skipped = [];
function media(id) { // copies one file under a new name
  if (!id) return null;
  const name = crypto.randomUUID(), data = fs.readFileSync(path.join(from, "media", id)), pic = cleanJpeg(data);
  if (!pic && data.toString("latin1", 4, 8) !== "ftyp") { skipped.push(id); return null; }
  fs.writeFileSync(path.join(to, "site", name), pic ? pic.data : data, { flag: "wx" });
  written.push(name);
  db.prepare("INSERT INTO media VALUES (?, ?, ?, ?)").run(name, pic ? "image/jpeg" : "video/mp4", pic?.w ?? null, pic?.h ?? null);
  return name;
}
const video = (url) => (url.startsWith("media/") ? "media/" + media(url.slice(6)) : url);
const setKv = (k, v) => db.prepare("INSERT INTO kv VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, JSON.stringify(v));

const count = {};
db.exec("BEGIN IMMEDIATE");
try {
  const list = old.prepare("SELECT iva, nota FROM listino").get();
  if (list) { setKv("vat", list.iva); setKv("note", list.nota); }
  count.prices = rows("voci", "id").map((v, i) => db.prepare("INSERT INTO prices (grp, name, unit, price, pos) VALUES (?, ?, ?, ?, ?)").run(v.gruppo, v.nome, UNIT[v.unita], v.prezzo, i)).length;
  // "home" repeated photos of the other sections.
  count.photos = rows("gallerie").filter((g) => g.sezione !== "home").map((g, i) => { const m = media(g.media); if (m) db.prepare("INSERT INTO gallery VALUES (?, ?, ?, ?)").run(m, g.sezione, g.didascalia, i + 1); return m; }).filter(Boolean).length;
  count.press = rows("comunicati").map((c) => db.prepare("INSERT INTO press (title, day, text, media, published) VALUES (?, ?, ?, ?, ?)").run(c.titolo, c.data, c.testo, media(c.media), c.pubblicato)).length;
  count.videos = rows("video").map((v) => db.prepare("INSERT INTO videos (title, category, about, url, media) VALUES (?, ?, ?, ?, ?)").run(v.titolo, v.categoria, v.descrizione, video(v.url), media(v.media))).length;
  count.programmes = rows("palinsesto").map((s) => db.prepare("INSERT INTO schedule (place, title, url, days, start, stop, since, until) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run({ content: "tv", entrambi: "both" }[s.dove] || s.dove, s.titolo, video(s.url), s.giorni, s.dalle, s.alle, s.dal, s.al)).length;
  const gear = old.prepare("SELECT dati FROM materiale").get();
  if (gear) { const d = JSON.parse(gear.dati), of = (k) => (d[k] || []).map((x) => ({ name: x.nome, qty: x.quantita, note: x.nota || "" })); setKv("gear", { audio: of("audio"), video: of("video"), lights: of("luci"), structures: of("strutture"), effects: of("effetti") }); }
  db.exec("COMMIT");
} catch (e) {
  db.exec("ROLLBACK");
  for (const f of written) fs.rmSync(path.join(to, "site", f), { force: true });
  throw e;
}
console.log("Imported: " + Object.entries(count).map(([k, n]) => `${n} ${k}`).join(", ") + (skipped.length ? `. Not JPEG, left out: ${skipped.join(", ")}` : ""));
