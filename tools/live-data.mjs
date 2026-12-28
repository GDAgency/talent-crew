// Looks after a live database during an update. Ships inside the app's image.
//
//   node tools/live-data.mjs rehearse <backup folder>          starts this version on a copy of the backup and checks nothing is lost
//   node tools/live-data.mjs compare <backup folder> <data>    checks that everything in the backup is still in the live data
//   node tools/live-data.mjs demo <data>                       lists what tools/seed-*.mjs put in; changes nothing
//   node tools/live-data.mjs demo <data> --remove              removes it, after a backup of its own
//
// Invented records are recognised by their id, which always starts with "demo-". One that something
// real points to (a real job that books an invented model, a login linked to one) is kept and listed.
// Run "rehearse" without a network: the copy holds real addresses and must never send an email.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const [, , what, dir, second] = process.argv;
const REMOVE = process.argv.includes("--remove");
const stop = (text) => { console.error("STOP: " + text); process.exit(1); };
const euro = (n) => n.toLocaleString("it-IT", { style: "currency", currency: "EUR", useGrouping: "always" });
const file = (d) => path.join(d, "ledger.db");
const has = (db, table) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
const records = (db) => db.prepare("SELECT c, id, data, updated_at, rev, deleted FROM records").all();
const temp = [];
process.on("exit", () => { for (const d of temp) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }); });

// A private copy of a database that nobody is writing to, so the original is never opened.
function copyOf(d) {
  if (!fs.existsSync(file(d))) stop(`no ledger.db in ${d}`);
  const to = fs.mkdtempSync(path.join(os.tmpdir(), "live-data-"));
  temp.push(to);
  for (const f of ["ledger.db", "ledger.db-wal", "mail.key"]) if (fs.existsSync(path.join(d, f))) fs.copyFileSync(path.join(d, f), path.join(to, f));
  return to;
}

function summary(db) {
  const live = records(db).filter((r) => !r.deleted).map((r) => ({ c: r.c, ...JSON.parse(r.data) }));
  const of = (c) => live.filter((r) => r.c === c), sum = (c) => euro(of(c).reduce((t, r) => t + (Number(r.amount) || 0), 0));
  return `${db.prepare("SELECT count(*) AS n FROM users").get().n} logins, ${of("people").length} people, ${of("jobs").length} jobs, ${of("shifts").length} hours entries, ` +
    `${of("payments").length} payments (${sum("payments")}), ${of("receipts").length} receipts (${sum("receipts")}), ${of("clients").length} customers' billing data`;
}

// Everything in `before` must be in `after`. A record may differ only if someone changed it later.
function lost(before, after) {
  const out = [], start = before.prepare("SELECT value FROM counters WHERE name = 'rev'").get().value;
  const now = new Map(records(after).map((r) => [r.c + "/" + r.id, r]));
  for (const r of records(before)) {
    const n = now.get(r.c + "/" + r.id);
    if (!n) out.push(`${r.c}/${r.id} is missing`);
    else if (n.data !== r.data && !(n.rev > start)) out.push(`${r.c}/${r.id} is different`);
  }
  for (const [table, key] of [["users", "id"], ["audit", "id"]]) {
    const rows = new Map(after.prepare(`SELECT * FROM ${table}`).all().map((r) => [r[key], r]));
    for (const r of before.prepare(`SELECT * FROM ${table}`).all()) {
      const n = rows.get(r[key]);
      if (!n) out.push(`${table} ${r[key]} is missing`);
      else for (const k of Object.keys(r)) if (n[k] !== r[k]) out.push(`${table} ${r[key]}: ${k} is different`);
    }
  }
  if (has(before, "kv")) for (const { k } of before.prepare("SELECT k FROM kv").all()) if (!after.prepare("SELECT 1 FROM kv WHERE k = ?").get(k)) out.push(`setting ${k} is missing`);
  if (after.prepare("PRAGMA integrity_check").get().integrity_check !== "ok") out.push("the database is damaged");
  return out;
}
function report(before, after) {
  const bad = lost(before, after), all = bad.length ? "" : summary(after);
  before.close(); after.close();
  if (bad.length) stop(`${bad.length} things don't match:\n  ${bad.slice(0, 20).join("\n  ")}`);
  console.log("Nothing lost: " + all);
}

async function rehearse() {
  const d = copyOf(dir), port = 20000 + Math.floor(Math.random() * 20000);
  const app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server/server.js"], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, DATA_DIR: d, PORT: String(port), HOST: "127.0.0.1" } });
  let said = "", gone = false;
  app.stderr.on("data", (x) => (said += x));
  const end = new Promise((r) => app.on("exit", () => { gone = true; r(); }));
  let ok = false;
  for (let i = 0; i < 80 && !ok && !gone; i++) {
    ok = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.ok, () => false);
    if (!ok) await new Promise((r) => setTimeout(r, 250));
  }
  app.kill(); await end;
  if (!ok) stop("the new version doesn't start on this data.\n" + said.slice(-1500));
  report(new DatabaseSync(file(copyOf(dir))), new DatabaseSync(file(d)));
}

const compare = () => report(new DatabaseSync(file(copyOf(dir))), new DatabaseSync(file(second), { readOnly: true }));

// ---------- Invented data ----------
const KIND = { people: "people", jobs: "jobs", places: "saved places", shifts: "hours entries", receipts: "receipts", payments: "payments", requests: "requests", clients: "customers" };
const isDemo = (id) => id.startsWith("demo-");
const nameOf = (r) => r.data.name || [r.data.client, r.data.title].filter(Boolean).join(" · ") || r.data.description || r.data.job || [r.data.date, r.data.amount && euro(Number(r.data.amount))].filter(Boolean).join(" · ") || r.id;

function sort(db) {
  const live = records(db).filter((r) => !r.deleted).map((r) => ({ ...r, data: JSON.parse(r.data) }));
  const demo = new Map(live.filter((r) => isDemo(r.id)).map((r) => [r.id, r]));
  // Every invented record that a value or a key inside `v` names.
  const names = (v, out = []) => {
    if (typeof v === "string") { if (demo.has(v)) out.push(v); }
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { if (demo.has(k)) out.push(k); names(x, out); }
    return out;
  };
  const kept = new Map(), queue = [];
  const keep = (id, why) => { if (demo.has(id) && !kept.has(id)) { kept.set(id, why); queue.push(id); } };
  for (const r of live) if (!isDemo(r.id)) for (const id of names(r.data)) keep(id, `${KIND[r.c] || r.c}: ${nameOf(r)}`);
  for (const u of db.prepare("SELECT username, person_id FROM users WHERE person_id IS NOT NULL").all()) keep(u.person_id, `login: ${u.username}`);
  if (has(db, "portfolios")) for (const p of db.prepare("SELECT person_id FROM portfolios").all()) keep(p.person_id, "has a portfolio");
  while (queue.length) { const r = demo.get(queue.shift()); for (const id of names(r.data)) if (id !== r.id) keep(id, `${KIND[r.c] || r.c}: ${nameOf(r)}`); }
  return { live, demo, kept, gone: [...demo.values()].filter((r) => !kept.has(r.id)) };
}

function demo() {
  const db = new DatabaseSync(file(dir), { readOnly: !REMOVE });
  db.exec("PRAGMA busy_timeout = 15000");
  const { live, demo, kept, gone } = sort(db);
  const count = (list) => Object.entries(KIND).map(([c, n]) => [list.filter((r) => r.c === c).length, n]).filter(([n]) => n).map(([n, t]) => `${n} ${t}`).join(", ") || "nothing";
  const list = (title, rows) => { if (rows.length) console.log(`${title}\n  ${rows.slice(0, 60).join("\n  ")}${rows.length > 60 ? `\n  … and ${rows.length - 60} more` : ""}`); };
  console.log("Real:     " + count(live.filter((r) => !isDemo(r.id))));
  if (!demo.size) { console.log("Invented: nothing. There is no seeded data here."); return db.close(); }
  console.log("Invented: " + count([...demo.values()]));
  list("Kept, because something real uses it:", [...kept].map(([id, why]) => `${nameOf(demo.get(id))}  <- ${why}`));
  // The seeding tools write a record once or twice within seconds. Later changes were made by a person.
  list("Invented, but changed by hand later. Check that none of these is real:", gone.filter((r) => ["people", "jobs", "payments"].includes(r.c) && r.updated_at - (Number(r.data.createdAt) || 0) > 10 * 60e3).map((r) => `${nameOf(r)}  (${KIND[r.c]})`));
  if (!REMOVE) { console.log(`Would be removed: ${count(gone)}. Nothing has been changed.`); return db.close(); }
  if (!gone.length) { console.log("Nothing to remove."); return db.close(); }

  const backups = path.join(dir, "backups"), copy = path.join(backups, `before-demo-removal-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
  fs.mkdirSync(backups, { recursive: true });
  db.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
  const ids = new Set(gone.map((r) => r.c + "/" + r.id));
  const rest = () => JSON.stringify([records(db).filter((r) => !ids.has(r.c + "/" + r.id)), db.prepare("SELECT * FROM users ORDER BY id").all()]);
  const bump = db.prepare("UPDATE counters SET value = value + 1 WHERE name = 'rev' RETURNING value");
  const wipe = db.prepare("UPDATE records SET data = ?, updated_at = ?, rev = ?, deleted = 1 WHERE c = ? AND id = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    // Someone may have used the app since the list was made.
    const again = sort(db);
    if (again.gone.length !== gone.length || again.gone.some((r) => !ids.has(r.c + "/" + r.id))) throw new Error("the data changed in the meantime. Run it again.");
    const before = rest();
    // The empty shell stays, marked as deleted: that is how phones learn to drop their own copy.
    for (const r of gone) {
      const at = Math.max(Date.now(), r.updated_at + 1);
      wipe.run(JSON.stringify({ id: r.id, by: r.data.by ?? null, createdAt: r.data.createdAt ?? at, updatedAt: at, deleted: true }), at, bump.get().value, r.c, r.id);
    }
    db.prepare("INSERT INTO audit (at, user_id, actor, verb, info) VALUES (?, NULL, 'Server', 'demo.remove', ?)").run(Date.now(), JSON.stringify({ n: gone.length }));
    if (rest() !== before) throw new Error("a real record would have changed.");
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); db.close(); stop(`${e.message} Nothing has been changed.`); }
  for (const r of gone) if (r.c === "receipts") fs.rmSync(path.join(dir, "photos", r.id), { force: true });
  console.log(`Removed: ${count(gone)}.\nLeft: ${summary(db)}\nCopy from before: ${copy}`);
  db.close();
}

if (!dir) stop("say what to do: rehearse, compare or demo, then the folder. See the top of this file.");
if (what === "rehearse") await rehearse();
else if (what === "compare" && second) compare();
else if (what === "demo") demo();
else stop("unknown request: " + what);
