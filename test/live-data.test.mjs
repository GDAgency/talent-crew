// tools/live-data.mjs: invented data goes, everything real stays exactly as it was.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const TOOL = path.join(import.meta.dirname, "../tools/live-data.mjs");
const run = (...a) => { const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", TOOL, ...a], { encoding: "utf8" }); return { code: r.status, text: r.stdout + r.stderr }; };

function ledger(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const db = new DatabaseSync(path.join(dir, "ledger.db"));
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, person_id TEXT);
    CREATE TABLE records (c TEXT, id TEXT, data TEXT, updated_at INTEGER, rev INTEGER, deleted INTEGER, PRIMARY KEY (c, id));
    CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER);
    CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER, user_id TEXT, actor TEXT, verb TEXT, c TEXT, rec_id TEXT, person_id TEXT, person_name TEXT, info TEXT)`);
  const rows = [["people", "vera", { name: "Vera" }], ["people", "demo-p-1", { name: "Finta Uno" }], ["people", "demo-p-2", { name: "Finta Due" }], ["people", "demo-p-3", { name: "Finta Tre" }],
    ["jobs", "real", { client: "Vero", title: "Sfilata", people: ["vera", "demo-p-1"], modelPay: { vera: 100 } }], ["jobs", "demo-j-1", { client: "Finto", title: "Lookbook", people: ["demo-p-2"], modelPay: { "demo-p-2": 90 } }],
    ["payments", "pay", { personId: "vera", amount: 100 }], ["payments", "demo-y-1", { personId: "demo-p-2", amount: 90 }]];
  rows.forEach(([c, id, data], i) => db.prepare("INSERT INTO records VALUES (?, ?, ?, 1000, ?, 0)").run(c, id, JSON.stringify({ id, createdAt: 1000, updatedAt: 1000, ...data }), i + 1));
  db.prepare("INSERT INTO counters VALUES ('rev', ?)").run(rows.length);
  db.exec("INSERT INTO users VALUES ('u1', 'capo', NULL), ('u2', 'prova', 'demo-p-3')");
  db.close();
  return dir;
}
const read = (dir) => { const db = new DatabaseSync(path.join(dir, "ledger.db")); const r = db.prepare("SELECT * FROM records ORDER BY rev").all(); db.close(); return r; };

test("invented records go only when asked, and what real ones use is kept", (t) => {
  const dir = ledger(t), before = read(dir), look = run("demo", dir);
  assert.equal(look.code, 0, look.text);
  assert.match(look.text, /Would be removed: 1 people, 1 jobs, 1 payments\. Nothing has been changed/);
  assert.match(look.text, /Finta Uno {2}<- jobs: Vero · Sfilata[\s\S]*Finta Tre {2}<- login: prova/);
  assert.deepEqual(read(dir), before);

  const done = run("demo", dir, "--remove"), after = read(dir);
  assert.equal(done.code, 0, done.text);
  assert.deepEqual(after.filter((r) => r.deleted).map((r) => r.id).sort(), ["demo-j-1", "demo-p-2", "demo-y-1"]);
  assert.deepEqual(after.filter((r) => !r.deleted), before.filter((r) => after.some((a) => a.id === r.id && !a.deleted)));
  assert.ok(after.filter((r) => r.deleted).every((r) => r.rev > 8 && !r.data.includes("Fint")), "phones hear about it, and nothing invented is left in them");
  assert.equal(fs.readdirSync(path.join(dir, "backups")).length, 1);
});

test("a record that went missing in an update is noticed", (t) => {
  const dir = ledger(t), old = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-old-"));
  t.after(() => fs.rmSync(old, { recursive: true, force: true, maxRetries: 5 }));
  fs.copyFileSync(path.join(dir, "ledger.db"), path.join(old, "ledger.db"));
  const same = run("compare", old, dir);
  assert.equal(same.code, 0, same.text);
  const db = new DatabaseSync(path.join(dir, "ledger.db")); db.exec("DELETE FROM records WHERE id = 'pay'"); db.close();
  const bad = run("compare", old, dir);
  assert.equal(bad.code, 1);
  assert.match(bad.text, /payments\/pay is missing/);
});
