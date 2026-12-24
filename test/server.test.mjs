// Server checks that need no browser and nothing installed: npm test
// Starts its own server on a free port with throwaway data, and a stand-in mail server.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server", "server.js");
const PW = "test-pass-1", mails = [];
const day = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
let dir, port, app, smtp, smtpPort, admin, mia;

const listen = (srv) => new Promise((res) => srv.listen(0, "127.0.0.1", () => res(srv.address().port)));
async function freePort() { const s = net.createServer(), p = await listen(s); await new Promise((r) => s.close(r)); return p; }

// Keeps every message. Signing in works with user "posta", password "giusta"; addresses at bounce.test are refused.
const SECRET = "giusta-Qx7";
const mailServer = () => net.createServer((c) => {
  let buf = "", data = null, to = [], auth = "";
  c.on("error", () => {});
  c.write("220 test\r\n");
  c.on("data", (d) => {
    buf += d;
    for (let i; (i = buf.indexOf("\r\n")) >= 0; ) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (data && line !== ".") { data.push(line); continue; }
      if (data) {
        const raw = data.join("\n"), b64 = (s) => Buffer.from(s.replace(/\n/g, ""), "base64").toString();
        const subject = /^Subject: (.*(?:\n .*)*)$/m.exec(raw)[1].split("\n ").map((x) => (x.startsWith("=?UTF-8?B?") ? b64(x.slice(10, -2)) : x)).join("");
        mails.push({ subject, to, auth, raw, text: b64(/text\/plain[\s\S]*?\n\n([\s\S]*?)\n--/.exec(raw)[1]) });
        data = null; to = []; c.write("250 ok\r\n"); continue;
      }
      const verb = line.slice(0, 4).toUpperCase();
      if (verb === "AUTH") { auth = Buffer.from(line.split(" ")[2] || "", "base64").toString(); c.write(auth === `\0posta\0${SECRET}` ? "235 ok\r\n" : "535 5.7.8 bad credentials\r\n"); continue; }
      if (verb === "RCPT") { const a = /<(.*)>/.exec(line)[1]; if (a.endsWith("@bounce.test")) { c.write("550 no such user\r\n"); continue; } to.push(a); }
      if (verb === "DATA") { data = []; c.write("354 go\r\n"); } else if (verb === "QUIT") c.end("221 bye\r\n"); else c.write("250 ok\r\n");
    }
  });
});

function call(p, { method = "POST", body = {}, cookie } = {}) {
  return new Promise((res, rej) => {
    const r = http.request({ host: "127.0.0.1", port, path: p, method, headers: { host: "localhost", "x-tc": "1", "content-type": "application/json", ...(cookie ? { cookie } : {}) } }, (m) => {
      let s = ""; m.on("data", (d) => (s += d));
      m.on("end", () => res({ status: m.statusCode, body: s ? JSON.parse(s) : null, cookie: m.headers["set-cookie"]?.[0].split(";")[0] }));
    });
    r.on("error", rej); r.end(method === "GET" ? undefined : JSON.stringify(body));
  });
}
const get = (p, cookie) => call(p, { method: "GET", cookie });
const login = async (base, username) => (await call(base + "/api/login", { body: { username, password: PW } })).cookie;
const push = async (base, cookie, ...changes) => (await call(base + "/api/sync", { cookie, body: { since: 0, changes: changes.map(([c, id, data]) => ({ c, id, data: { updatedAt: Date.now(), ...data } })) } })).body;
const office = (...changes) => push("/admin", admin, ...changes);
const staff = (...changes) => push("", mia, ...changes);
const find = (r, id) => r.records.find((x) => x.id === id)?.data;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// The day of the week in Rome (1 = Monday), as the server counts it, and one that isn't today.
const today = () => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Rome", weekday: "short" }).format(new Date())) + 1;
const notToday = () => ((today() + 2) % 7) + 1;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumia-test-"));
  smtp = mailServer();
  smtpPort = await listen(smtp);
  port = await freePort();
  app = spawn(process.execPath, [SERVER], { stdio: "ignore", env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dir, CLIENT_HOSTS: "localhost", ADMIN_HOSTS: "", ADMIN_PATH: "/admin", SETUP_CODE: "", COOKIE_SECURE: "", SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtpPort), SMTP_USER: "", SMTP_PASS: "", MAIL_FROM: "office@example.test", REMINDER_TZ: "Europe/Rome", REMINDER_TICK_MS: "150" } });
  for (let i = 0; ; i++) {
    try { if ((await get("/api/health")).status === 200) break; } catch (e) { if (i > 100) throw e; }
    await new Promise((r) => setTimeout(r, 100));
  }
  admin = (await call("/admin/api/setup", { body: { name: "Boss", username: "boss", password: PW } })).cookie;
  await office(["people", "mia", { name: "Mia", role: "model" }], ["people", "nia", { name: "Nia", role: "model" }]);
  const { body } = await call("/admin/api/users", { cookie: admin, body: { name: "Mia", username: "mia", password: PW, role: "staff" } });
  await call("/admin/api/users/" + body.id, { cookie: admin, body: { personId: "mia" } });
  mia = await login("", "mia");
});
after(async () => {
  const gone = new Promise((r) => app.once("exit", r));
  app.kill(); await gone; smtp.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("signing out of the office ends the office session and leaves the team site alone", async () => {
  const o = await login("/admin", "boss"), t = await login("", "mia");
  await call("/admin/api/logout", { cookie: `${t}; ${o}` }); // one browser signed in on both sites
  assert.equal((await get("/admin/api/me", o)).status, 401);
  assert.equal((await get("/api/me", t)).status, 200);
  await call("/api/logout", { cookie: t });
  assert.equal((await get("/api/me", t)).status, 401);
});

test("values of the wrong type are refused and nothing stored changes", async () => {
  const good = { personId: "mia", date: day(-1), hours: 4 };
  assert.equal((await staff(["shifts", "s1", good])).denied, 0);
  for (const bad of [{ date: 5 }, { date: "ieri" }, { date: ["2026-01-01"] }, { hours: "x" }, { hours: {} }, { job: { a: 1 } }, { personId: 7 }]) {
    const r = await staff(["shifts", "s1", { ...good, ...bad }]);
    assert.equal(r.denied, 1, JSON.stringify(bad));
    assert.equal(r.fixes[0].data.date, good.date, "the device gets the stored copy back");
  }
  assert.equal((await staff(["shifts", "s2", { ...good, date: 5 }])).fixes[0].data, null);
  assert.equal(find(await office(), "s2"), undefined);
  for (const bad of [{ people: "mia" }, { people: [1] }, { modelPay: [] }, { modelPay: { mia: "x" } }, { crewPaid: { mia: 5 } }, { endDate: 1 }]) {
    assert.equal((await office(["jobs", "bad", { title: "X", date: day(0), ...bad }])).denied, 1, JSON.stringify(bad));
  }
  assert.equal((await office(["settings", "main", { currency: "5" }])).denied, 1);
  assert.equal((await staff(["shifts", "s1", { ...good, date: 5, deleted: true }])).denied, 0, "deleting always works");
});

test("what the app itself writes is accepted", async () => {
  const r = await office(
    ["jobs", "full", { client: "ACME", title: "Shooting", date: day(-9), endDate: "", call: "09:00", wrap: "", people: ["mia", "nia"], modelPay: { mia: 150, nia: null }, billing: "flat", fee: 400, clientRate: 0, noModel: false, clientPays: "agency",
      invoiceStatus: "paid", clientPaidAt: day(-1), crewPaid: { mia: day(-1) }, crewInvoice: { mia: day(-2) }, archived: true, archivedAt: day(0), invoiceAskedAt: Date.now() }],
    ["receipts", "r1", { personId: "mia", amount: 12.5, date: day(-3), status: "pending", reimbursedAt: null, hasPhoto: false, photoType: null, jobId: "" }],
    ["payments", "p1", { personId: "mia", amount: 10, receiptsAmount: 0, receiptIds: [], date: day(-1), method: "Cash", note: "", jobId: "" }],
    ["people", "teo", { name: "Teo", role: "technician", payType: "day", rate: "20", dayRate: 160, otAfter: 8, otMult: 1.5, location: "", locationAt: Date.now() }],
    ["settings", "main", { currency: "CHF", agencyName: "Lumia" }]);
  assert.equal(r.denied, 0);
});

test("staff get how their own job is paid, and nobody else's", async () => {
  await office(
    ["jobs", "ticks", { title: "Ticks", date: day(-5), people: ["mia", "nia"], modelPay: { mia: 100, nia: 90 }, crewPaid: { mia: day(-1), nia: day(-1) }, invoiceStatus: "paid" }],
    ["jobs", "direct", { title: "Direct", date: day(-5), people: ["mia"], modelPay: { mia: 200 }, clientPays: "models", fee: 50 }],
    ["jobs", "other", { title: "Other", date: day(-5), people: ["nia"], modelPay: { nia: 200 }, clientPays: "models", crewPaid: { nia: day(-1) } }]);
  const r = await staff();
  assert.deepEqual(find(r, "ticks").crewPaid, { mia: day(-1) });
  assert.equal(find(r, "ticks").invoiceStatus, undefined);
  assert.equal(find(r, "direct").clientPays, "models");
  assert.equal(find(r, "direct").fee, undefined);
  for (const k of ["crewPaid", "clientPays", "modelPay"]) assert.equal(find(r, "other")[k], undefined, k);
});

test("the weekly email lists finished hourly jobs that have no approved hours", async () => {
  // No client owes a known amount here ("direct" is marked paid), so the subject must not say that everyone has paid.
  await office(["people", "teo", { name: "Teo", role: "technician", rate: 20 }],
    ["jobs", "hourly", { title: "Montaggio", client: "ACME", date: day(-5), people: ["teo"], billing: "hourly", clientRate: 80, invoiceStatus: "not invoiced" }],
    ["jobs", "empty", { title: "Senza importo", client: "ACME", date: day(-5), people: [], billing: "flat", fee: 0, invoiceStatus: "not invoiced" }],
    ["jobs", "worked", { title: "Con ore", client: "ACME", date: day(-5), people: ["teo"], billing: "hourly", clientRate: 50, invoiceStatus: "paid", clientPaidAt: day(-1) }],
    ["shifts", "w1", { personId: "teo", jobId: "worked", date: day(-5), hours: 2, rate: 20 }],
    ["jobs", "direct", { title: "Direct", date: day(-5), people: ["mia"], fee: 50, invoiceStatus: "paid", clientPaidAt: day(-1) }]);
  await call("/admin/api/reminders", { cookie: admin, body: { on: true, to: ["office@example.test"], day: notToday(), hour: 9 } });
  assert.equal((await call("/admin/api/reminders/test", { cookie: admin })).status, 200);
  const { subject, text } = mails.at(-1), part = text.slice(text.indexOf("A ORE, SENZA ORE APPROVATE"), text.indexOf("PAGATI NEGLI"));
  assert.match(part, /Montaggio · ACME/);
  assert.doesNotMatch(part, /Con ore|Senza importo/);
  assert.match(text, /SENZA IMPORTO DEL CLIENTE[\s\S]*Senza importo · ACME/);
  assert.doesNotMatch(subject, /tutti i clienti hanno pagato/);
  assert.match(subject, /da controllare/);
});

test("the mail account: only admins, the password never comes back, and it's encrypted on disk", async () => {
  const acc = { host: "127.0.0.1", port: smtpPort, security: "starttls", user: "posta", pass: SECRET, name: "Agenzia Così & Co.", addr: "posta@example.test", replyTo: "risposte@example.test" };
  const set = (b) => call("/admin/api/mail", { cookie: admin, body: b });
  assert.equal((await get("/api/mail", mia)).status, 403);
  assert.equal((await call("/api/mail", { cookie: mia, body: acc })).status, 403);
  assert.equal((await get("/admin/api/mail", admin)).body.source, "server");
  for (const bad of [{ host: "" }, { host: "a b" }, { host: "http://x" }, { port: 0 }, { port: "x" }, { addr: "nope" }, { addr: "a@b.it\r\nBcc: c@d.it" }, { replyTo: "nope" }, { pass: "" }]) {
    assert.equal((await set({ ...acc, ...bad })).status, 400, JSON.stringify(bad));
  }
  const r = await set(acc);
  assert.equal(r.status, 200);
  assert.equal(r.body.source, "app");
  assert.equal(r.body.hasPass, true);
  assert.ok(!JSON.stringify([r.body, (await get("/admin/api/mail", admin)).body, (await get("/admin/api/audit?limit=50", admin)).body]).includes(SECRET));
  for (const f of fs.readdirSync(dir).filter((x) => x.startsWith("ledger.db"))) assert.ok(!fs.readFileSync(path.join(dir, f)).includes(SECRET), f);

  assert.equal((await set({ ...acc, pass: "", name: "Lumia" })).status, 200, "the saved password stays when left empty");
  assert.equal((await set({ ...acc, pass: "", host: "mail.example.test" })).status, 400, "another server never gets the saved password");
  assert.equal((await set({ ...acc, pass: "", user: "altro" })).status, 400);
  await set(acc);
  assert.equal((await call("/admin/api/mail/test", { cookie: admin, body: { to: "io@example.test" } })).status, 200);
  const m = mails.at(-1);
  assert.deepEqual(m.to, ["io@example.test"]);
  assert.equal(m.auth, `\0posta\0${SECRET}`);
  assert.match(m.raw, /^From: =\?UTF-8\?B\?.* <posta@example\.test>$/m);
  assert.match(m.raw, /^Reply-To: risposte@example\.test$/m);
});

test("a wrong mail password is explained, and removing the account goes back to the server's", async () => {
  await call("/admin/api/mail", { cookie: admin, body: { host: "127.0.0.1", port: smtpPort, security: "starttls", user: "posta", pass: "sbagliata", addr: "posta@example.test" } });
  await call("/admin/api/reminders", { cookie: admin, body: { on: false, to: ["office@example.test"], day: notToday(), hour: 9 } });
  const r = await call("/admin/api/payment-reminders/test", { cookie: admin });
  assert.equal(r.status, 502);
  assert.match(r.body.error || r.body.msg || JSON.stringify(r.body), /nome utente o la password/);
  assert.equal((await call("/admin/api/mail/remove", { cookie: admin })).body.source, "server");
});

test("the weekly email uses the office's own subject and message", async () => {
  const set = (b) => call("/admin/api/reminders", { cookie: admin, body: { on: false, to: ["office@example.test"], day: notToday(), hour: 9, ...b } });
  assert.equal((await set({ message: "Ciao {nome}" })).status, 400, "unknown words in braces are refused");
  const r = await set({ subject: "Chi ha pagato?\r\nBcc: x@y.it", message: "Controllate, sono {lavori}." });
  assert.equal(r.body.subject, "Chi ha pagato? Bcc: x@y.it", "always one line");
  assert.equal((await set({})).body.message, "Controllate, sono {lavori}.", "an older app that doesn't send them doesn't clear them");
  await set({ subject: "", message: "" });
});

test("payment reminders reach only the customers they should, once, and never as soon as they're turned on", async (t) => {
  const job = (id, client, x = {}) => ["jobs", id, { title: "Lavoro " + id, client, date: day(-20), people: [], billing: "flat", fee: 100, invoiceStatus: "invoiced", ...x }];
  const cust = (id, name, x = {}) => ["clients", id, { name, email: `${id}@example.test`, contact: "Ref ${id}".replace("${id}", id), ...x }];
  await call("/admin/api/billing", { cookie: admin, body: { to: [], holder: "Agenzia", iban: "IT60X0542811101000000123456", other: "" } });
  await office(
    cust("due", "Deve Srl"), job("d1", "Deve Srl"), job("d2", " deve  srl", { fee: 50 }), job("d3", "Deve Srl", { invoiceStatus: "paid", clientPaidAt: day(-2) }), job("d4", "Deve Srl", { date: day(-2) }),
    cust("new", "Non Fatturato"), job("n1", "Non Fatturato", { invoiceStatus: "not invoiced" }),
    cust("stop", "Non Scrivere", { noReminders: true }), job("s1", "Non Scrivere"),
    cust("bare", "Senza Email", { email: "" }), job("b1", "Senza Email"),
    cust("fail", "Respinta", { email: "x@bounce.test" }), job("f1", "Respinta"),
    ["people", "zoe", { name: "Zoe", role: "model" }], cust("part", "Incompleto"), job("p1", "Incompleto", { people: ["zoe"], clientPays: "models" }),
    cust("hand", "Scritto A Mano"), job("h1", "Scritto A Mano"));
  const url = "/admin/api/payment-reminders", cfg = { on: true, day: today(), hour: 0, every: 1, after: 7, max: 2, invoiced: true, subject: "{agenzia}: {totale}", message: "Ciao {referente}, mancano {totale} per {lavori}." };
  const set = (b = {}) => call(url, { cookie: admin, body: { ...cfg, ...b } });
  assert.equal((await get("/api/payment-reminders", mia)).status, 403);
  assert.equal((await get(url, admin)).body.on, false, "off until someone turns it on");
  for (const bad of [{ day: 8 }, { hour: 24 }, { every: 0 }, { after: -1 }, { max: 1.5 }, { message: "{iban}" }]) assert.equal((await set(bad)).status, 400, JSON.stringify(bad));

  assert.equal((await call("/admin/api/billing/customer", { cookie: admin, body: { client: "Scritto A Mano", to: ["hand@example.test"], owe: ["h1"], paid: [] } })).status, 200);
  const n = mails.length, r = await set({ every: 2 }), plan = Object.fromEntries(r.body.plan.map((c) => [c.client, c]));
  await wait(600);
  assert.equal(mails.length, n, "turned on after today's hour: nothing goes out until the next time");
  assert.equal(plan["Deve Srl"].send, true);
  assert.equal(plan["Deve Srl"].n, 3, "by next week the most recent job counts too");
  assert.equal(plan["Non Fatturato"], undefined);
  assert.ok(r.body.notInvoiced >= 1);
  for (const [c, why] of [["Non Scrivere", /disattivati/], ["Senza Email", /manca l'email/], ["Incompleto", /Zoe/], ["Scritto A Mano", /già scritto/]]) { assert.equal(plan[c].send, false, c); assert.match(plan[c].why, why); }

  // As if it had been turned on yesterday: today is the day.
  const db = new DatabaseSync(path.join(dir, "ledger.db"));
  t.after(() => db.close());
  const kv = (k, change) => { const v = JSON.parse(db.prepare("SELECT v FROM kv WHERE k = ?").get(k).v); change(v); db.prepare("UPDATE kv SET v = ? WHERE k = ?").run(JSON.stringify(v), k); };
  await set();
  kv("payReminder", (v) => { v.from = day(-2); });
  await wait(900);
  assert.deepEqual(mails.slice(n).map((m) => m.to), [["due@example.test"]], "one email, to the one customer who should get it");
  const m = mails.at(-1);
  assert.match(m.subject, /^Lumia: 150,00/);
  assert.match(m.text, /Ciao Ref due, mancano 150,00.\S+ per 2 lavori\./);
  assert.match(m.text, /Lavoro d1[\s\S]*Lavoro d2/);
  assert.doesNotMatch(m.text, /Lavoro d3|Lavoro d4/);
  assert.match(m.text, /IT60X0542811101000000123456/);
  assert.match(m.raw, /^Auto-Submitted: auto-generated$/m);
  const log = (await get(url, admin)).body.log;
  assert.equal(log.find((x) => x.client === "Deve Srl").ok, true);
  assert.match(log.find((x) => x.client === "Respinta").error, /550/);

  // A week later, then once more: after two emails about the same jobs it stops.
  const aWeekAgo = (v) => { const c = v.clients["c deve srl"]; c.okDay = c.day = day(-7); };
  kv("payReminderLog", aWeekAgo); await wait(700);
  assert.equal(mails.length, n + 2);
  kv("payReminderLog", aWeekAgo); await wait(700);
  assert.equal(mails.length, n + 2);
  await set({ on: false });
});
