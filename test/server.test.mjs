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
  app = spawn(process.execPath, [SERVER], { stdio: "ignore", env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: dir, CLIENT_HOSTS: "localhost", ADMIN_HOSTS: "", ADMIN_PATH: "/admin", SETUP_CODE: "", COOKIE_SECURE: "", SITE_URL: "https://www.example.test", SMTP_HOST: "127.0.0.1", SMTP_PORT: String(smtpPort), SMTP_USER: "", SMTP_PASS: "", MAIL_FROM: "office@example.test", REMINDER_TZ: "Europe/Rome", REMINDER_TICK_MS: "150" } });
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

// ---------- Portfolios ----------
// A whole JPEG as far as its structure goes, with a location and a second picture hidden in it.
const seg = (mark, body) => { const b = Buffer.from(body, "latin1"), h = Buffer.from([0xff, mark, 0, 0]); h.writeUInt16BE(b.length + 2, 2); return Buffer.concat([h, b]); };
const jpeg = (tag = "a", w = 600, h = 800) => Buffer.concat([
  Buffer.from([0xff, 0xd8]), seg(0xe0, "JFIF\0\x01\x01\0\0\x01\0\x01\0\0"), seg(0xe1, "Exif\0\0GPS 45.4642 9.1900"), seg(0xe2, "ICC_PROFILE\0\x01\x01colours"), seg(0xe2, "MPF\0second"), seg(0xfe, "made by a phone"),
  seg(0xc0, String.fromCharCode(8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0)), seg(0xda, "\x01\x01\0\0\x3f\0"), Buffer.from(`pixels-${tag}`), Buffer.from([0xff, 0x00, 0xff, 0xd0, 7]), Buffer.from([0xff, 0xd9]), Buffer.from("AFTER THE END")]);
function raw(p, { method = "GET", body, cookie, type = "image/jpeg" } = {}) {
  return new Promise((res, rej) => {
    const r = http.request({ host: "127.0.0.1", port, path: p, method, headers: { host: "localhost", "x-tc": "1", ...(body ? { "content-type": type } : {}), ...(cookie ? { cookie } : {}) } }, (m) => {
      const parts = []; m.on("data", (d) => parts.push(d));
      m.on("end", () => { const data = Buffer.concat(parts); let json = null; try { json = JSON.parse(data); } catch { /* a picture */ } res({ status: m.statusCode, headers: m.headers, data, body: json }); });
    });
    r.on("error", rej); r.end(body);
  });
}
const pfAdd = (cookie, tag) => raw("/api/portfolio/photos", { method: "POST", cookie, body: jpeg(tag) });
const pfPost = (cookie, what, body = {}) => call(`/api/portfolio${what}`, { cookie, body });
const talent = async () => (await get("/api/public/talent")).body.talent;
const newModel = async (id, name) => {
  await office(["people", id, { name, role: "model", phone: "+39 333 1112223", iban: "IT60X0542811101000000123456" }]);
  const { body } = await call("/admin/api/users", { cookie: admin, body: { name, username: id, password: PW, role: "staff" } });
  await call("/admin/api/users/" + body.id, { cookie: admin, body: { personId: id } });
  return login("", id);
};
const review = async (id, what = "approve", extra = {}) => {
  const v = (await get(`/admin/api/portfolios/${id}`, admin)).body;
  return call(`/admin/api/portfolios/${id}/${what}`, { cookie: admin, body: { version: v?.version, photos: v?.photos?.map((p) => p.id), ...extra } });
};

test("a portfolio reaches the website only once the office approves it, and later edits wait", async () => {
  const bea = await newModel("bea", "Bèa D'Angelo");
  const first = (await get("/api/portfolio", bea)).body;
  assert.equal(first.privacy, "https://www.example.test/privacy.html", "the privacy policy is offered before the agreement");
  assert.equal(first.state, "draft");
  assert.equal(first.info.name, "Bèa D'Angelo", "starts from the name in the team");
  assert.equal((await pfPost(bea, "", { info: { name: "Bea D'Angelo", city: "Milano", height: "178", shoes: "39,5", hair: "Castani", instagram: "https://www.instagram.com/bea.dangelo/?hl=it", bio: "Riga uno\nRiga due", phone: "+39 333", iban: "X" } })).status, 200);
  assert.match((await pfPost(bea, "/send", { consent: true })).body.error, /almeno una foto/);
  const a = (await pfAdd(bea, "one")).body.photos[0].id, two = (await pfAdd(bea, "two")).body;
  const b = two.photos[1].id;
  assert.deepEqual(two.info, { name: "Bea D'Angelo", city: "Milano", height: 178, shoes: 39.5, hair: "Castani", bio: "Riga uno\nRiga due", instagram: "bea.dangelo" }, "only the listed details are kept");
  assert.match((await pfPost(bea, "/send")).body.error, /18 anni/);

  const hidden = async () => {
    assert.deepEqual(await talent(), []);
    assert.equal((await raw(`/api/public/photos/${a}`)).status, 404);
  };
  await hidden();
  assert.equal((await get("/admin/api/portfolios/bea", admin)).status, 404, "the office doesn't see what wasn't sent");
  assert.equal((await pfPost(bea, "/send", { consent: true })).body.state, "pending");
  await hidden();
  assert.equal((await office()).portfolios, 1);

  assert.equal((await review("bea", "approve", { photos: [a] })).status, 200);
  assert.equal((await office()).portfolios, 0);
  assert.deepEqual((await push("", bea)).portfolio, { state: "approved", online: true, note: "" });
  assert.deepEqual(await talent(), [{ slug: "bea-d-angelo", name: "Bea D'Angelo", city: "Milano", role: "", cover: { id: a, w: 600, h: 800 } }]);
  const page = await raw("/api/public/talent/bea-d-angelo");
  assert.equal(page.headers["access-control-allow-origin"], "*");
  assert.deepEqual(page.body.photos.map((p) => p.id), [a], "the photo left out stays out");
  for (const secret of ["333", "IT60", "person", "version"]) assert.ok(!page.data.includes(secret), secret);
  assert.equal((await raw(`/api/public/photos/${b}`)).status, 404);
  const pic = await raw(`/api/public/photos/${a}`);
  assert.equal(pic.headers["content-type"], "image/jpeg");
  for (const s of ["GPS", "made by", "second", "AFTER"]) assert.ok(!pic.data.includes(s), `${s} must not be published`);
  for (const s of ["pixels-one", "ICC_PROFILE", "JFIF"]) assert.ok(pic.data.includes(s), s);

  // Editing afterwards changes nothing online until it is approved again.
  await pfPost(bea, "", { info: { name: "Altro Nome", city: "Roma" } });
  const c = (await pfAdd(bea, "three")).body.photos[2].id;
  assert.equal((await pfPost(bea, `/photos/${c}/cover`)).body.photos[0].id, c);
  assert.equal((await talent())[0].name, "Bea D'Angelo");
  assert.equal((await raw(`/api/public/photos/${c}`)).status, 404);
  assert.equal((await get("/admin/api/portfolios/bea", admin)).body.info.name, "Bea D'Angelo", "unsent changes aren't shown to the office");
  assert.equal((await pfPost(bea, "/send")).body.state, "pending", "agreeing once is enough");
  assert.match((await review("bea", "reject")).body.error, /cosa va corretto/);
  await review("bea", "reject", { note: "Serve il nome vero" });
  const back = (await get("/api/portfolio", bea)).body;
  assert.deepEqual([back.state, back.note, back.live.info.name], ["rejected", "Serve il nome vero", "Bea D'Angelo"]);
  await pfPost(bea, "/send"); await review("bea", "approve", { note: "Serve il nome vero" });
  assert.equal((await get("/api/portfolio", bea)).body.note, "", "an approval leaves no correction behind");
  assert.deepEqual((await talent()).map((t) => [t.slug, t.name, t.cover.id]), [["bea-d-angelo", "Altro Nome", c]], "the address stays the same");

  // Taking things away needs nobody's approval.
  await pfPost(bea, `/photos/${c}/delete`);
  assert.equal((await raw(`/api/public/photos/${c}`)).status, 404);
  assert.equal((await raw(`/api/portfolio/photos/${c}`, { cookie: bea })).status, 404);
  assert.equal((await talent())[0].cover.id, a);
  assert.equal((await pfPost(bea, "/offline")).body.live, null);
  await hidden();
  assert.match((await pfPost(bea, "/send")).body.error, /18 anni/, "publishing again asks again");
  const verbs = (await get("/admin/api/audit?person=bea", admin)).body.entries.map((e) => e.verb).filter((v) => v.startsWith("portfolio"));
  assert.deepEqual(verbs, ["portfolio.offline", "portfolio.approve", "portfolio.send", "portfolio.reject", "portfolio.send", "portfolio.approve", "portfolio.send"]);
});

test("nobody can skip the approval or touch someone else's portfolio", async () => {
  const ada = await newModel("ada", "Ada"), eva = await newModel("eva", "Eva");
  await pfAdd(ada, "ada");
  const photo = (await pfAdd(ada, "ada2")).body.photos[1].id;
  await pfPost(ada, "/send", { consent: true });
  const v = (await get("/admin/api/portfolios/ada", admin)).body;
  for (const what of ["", "/ada"]) assert.equal((await get(`/api/portfolios${what}`, ada)).status, 403);
  assert.equal((await call("/api/portfolios/ada/approve", { cookie: ada, body: { version: v.version, photos: [photo] } })).status, 403);
  assert.equal((await pfPost(ada, "/approve", { version: v.version })).status, 404);
  for (const what of ["cover", "delete"]) assert.equal((await pfPost(eva, `/photos/${photo}/${what}`)).status, 404);
  assert.equal((await raw(`/api/portfolio/photos/${photo}`, { cookie: eva })).status, 404);
  assert.equal((await raw(`/api/portfolio/photos/${photo}`, { cookie: ada })).status, 200);
  assert.equal((await raw(`/admin/api/portfolio/photos/${photo}`, { cookie: admin })).status, 200);
  for (const p of ["/api/portfolio", "/api/portfolios", `/api/portfolio/photos/${photo}`]) assert.equal((await raw(p)).status, 401, p);
  assert.equal((await raw(`/api/portfolio/photos/${photo}`, { method: "PUT", cookie: ada, body: jpeg("swap") })).status, 405, "a stored photo can't be replaced");
  assert.equal((await raw(`/api/public/photos/${photo}`, { method: "POST", body: jpeg("swap") })).status, 405);
  await pfPost(ada, "", { info: { name: "Ada", state: "approved", live: { a: 1 } }, state: "approved", live: {} });
  assert.deepEqual(await talent(), []);

  // The office looked at an older version: that approval doesn't count.
  await pfPost(ada, "", { info: { name: "Ada cambiata" } });
  assert.equal((await call("/admin/api/portfolios/ada/approve", { cookie: admin, body: { version: v.version, photos: [photo] } })).status, 409);
  assert.equal((await call("/admin/api/portfolios/ada/approve", { cookie: admin, body: { photos: [photo] } })).status, 409);
  assert.equal((await review("ada", "approve", { photos: [] })).status, 400);
  assert.equal((await review("ada", "approve", { photos: ["../../ledger", photo.replace(/.$/, "0"), 5] })).status, 400);
  assert.deepEqual(await talent(), []);

  const teo = (await call("/admin/api/users", { cookie: admin, body: { name: "Tea", username: "tea", password: PW, role: "staff" } })).body.id;
  const tea = await login("", "tea");
  assert.equal((await get("/api/portfolio", tea)).status, 409, "a login that isn't linked has no portfolio");
  await office(["people", "tecnico", { name: "Tea", role: "technician" }]);
  await call("/admin/api/users/" + teo, { cookie: admin, body: { personId: "tecnico" } });
  assert.equal((await get("/api/portfolio", tea)).status, 409, "nor do technicians");
  const waiting = await call("/api/signup", { body: { name: "Nuova", username: "nuova", password: PW } });
  assert.equal((await get("/api/portfolio", waiting.cookie)).status, 403, "nor people the office hasn't let in yet");
});

test("portfolio details and photos are checked, and go when the person is removed", async () => {
  const ivy = await newModel("ivy", "Ivy");
  for (const info of [{ height: 20 }, { height: "alta" }, { waist: 60.3 }, { hair: "<b>" }, { eyes: "Rossi" }, { name: "x".repeat(61) }, { bio: "x".repeat(601) }, { instagram: "a b" }, { instagram: "javascript:alert(1)" }, { name: { a: 1 } }, { city: ["x"] }]) {
    assert.equal((await pfPost(ivy, "", { info: { name: "Ivy", ...info } })).status, 400, JSON.stringify(info).slice(0, 60));
  }
  const whole = jpeg("x");
  for (const bad of [Buffer.from("<svg onload=alert(1)>"), Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), whole.subarray(0, 60), whole.subarray(0, whole.length - 20), Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xff])]) {
    assert.equal((await raw("/api/portfolio/photos", { method: "POST", cookie: ivy, body: bad })).status, 415);
  }
  const up = await Promise.all(Array.from({ length: 33 }, (_, i) => pfAdd(ivy, "n" + i)));
  assert.deepEqual([up.filter((r) => r.status === 200).length, up.filter((r) => r.status === 409).length], [30, 3], "30 photos at most, also when sent together");
  const db = new DatabaseSync(path.join(dir, "ledger.db"), { readOnly: true });
  const ids = (sql) => db.prepare(sql).all().map((r) => `${r.id}.jpg`).sort();
  const stored = async (why) => { await wait(200); assert.deepEqual(fs.readdirSync(path.join(dir, "portfolio")).sort(), ids("SELECT id FROM portfolio_photos"), why); };
  await stored("refused photos leave no file behind");
  await pfPost(ivy, "/send", { consent: true }); await review("ivy");
  assert.equal((await get("/api/public/talent/ivy")).body.photos.length, 30);
  const pid = (await talent()).find((t) => t.slug === "ivy").cover.id;
  await office(["people", "ivy2", { name: "Ivy", role: "model" }]);
  await office(["people", "ivy", { name: "Ivy", role: "model", deleted: true }]);
  assert.equal((await get("/api/public/talent/ivy")).status, 404);
  assert.equal((await raw(`/api/public/photos/${pid}`)).status, 404);
  await stored("the photos are deleted too");
  assert.deepEqual(ids("SELECT id FROM portfolio_photos WHERE person_id = 'ivy'"), []);
  db.close();
});

test("portfolio videos wait for the office like photos do, and keep no trace of where they were filmed", async () => {
  const box = (type, body) => { const b = Buffer.alloc(8); b.writeUInt32BE(8 + body.length); b.write(type, 4, "latin1"); return Buffer.concat([b, body]); };
  const film = Buffer.concat([box("ftyp", Buffer.from("qt  \0\0\0\0qt  ")), box("mdat", Buffer.alloc(4000, 7)), box("moov", Buffer.concat([box("mvhd", Buffer.alloc(100, 1)), box("udta", Buffer.from("+45.4642+009.1900/")), box("trak", box("meta", Buffer.from("iPhone di Lia")))]))]);
  const lia = await newModel("lia", "Lia"), pid = (await pfAdd(lia, "lia")).body.photos[0].id;
  const up = crypto.randomUUID(), piece = (from, to, who = lia, id = up) => raw(`/api/portfolio/videos?up=${id}&from=${from}&total=${film.length}`, { method: "POST", cookie: who, body: film.subarray(from, to) });
  assert.deepEqual((await piece(0, 1500)).body, { more: true });
  assert.equal((await piece(3000, 4000)).status, 409, "a piece can't be skipped");
  const vid = (await piece(1500, film.length)).body.videos[0].id;
  assert.equal((await raw(`/api/portfolio/videos?up=${crypto.randomUUID()}&from=0&total=${201 * 1024 * 1024}`, { method: "POST", cookie: lia, body: "x" })).status, 413);
  assert.equal((await raw("/api/portfolio/videos?up=../../ledger", { method: "POST", cookie: lia, body: film })).status, 400);
  assert.equal((await raw("/api/portfolio/videos", { method: "POST", cookie: lia, body: "<html>" })).status, 415);
  const seen = await raw(`/api/portfolio/videos/${vid}`, { cookie: lia });
  assert.equal(seen.data.length, film.length, "nothing in the file moves");
  for (const s of ["45.46", "iPhone"]) assert.ok(!seen.data.includes(s), s);
  assert.equal((await raw(`/api/portfolio/videos/${vid}`, { cookie: await login("", "eva") })).status, 404);
  assert.equal((await raw(`/api/public/videos/${vid}`)).status, 404);

  await pfPost(lia, "", { info: { name: "Lia", role: "Hostess", skills: "Danza" } });
  await pfPost(lia, "/send", { consent: true });
  assert.equal((await review("lia", "approve", { videos: [] })).status, 200);
  assert.equal((await raw(`/api/public/videos/${vid}`)).status, 404, "the office left it out");
  await review("lia", "approve", { photos: [pid], videos: [vid] });
  const page = (await get("/api/public/talent/lia")).body;
  assert.deepEqual([page.videos, page.info.role, page.info.skills], [[{ id: vid }], "Hostess", "Danza"]);
  assert.equal((await talent()).find((t) => t.slug === "lia").role, "Hostess");
  const shown = await raw(`/api/public/videos/${vid}`);
  assert.deepEqual([shown.status, shown.data.length, shown.headers["content-type"]], [200, film.length, "video/mp4"]);
  assert.equal((await pfPost(await login("", "eva"), `/videos/${vid}/delete`)).status, 404);
  await pfPost(lia, `/videos/${vid}/delete`);
  assert.equal((await raw(`/api/public/videos/${vid}`)).status, 404, "deleting it takes it off the website");
  await pfPost(lia, "/offline");
});

test("contracts, documents and personal details: the office and the person, nobody else", async () => {
  const pia = await newModel("pia", "Pia"), eva = await login("", "eva"), pdf = Buffer.from("%PDF-1.7 contratto");
  const papers = (who, what, opts = {}) => raw(`${who === admin ? "/admin" : ""}/api/papers/${what}`, { cookie: who, ...opts });
  assert.equal((await papers(null, "mine")).status, 401);
  const added = await papers(pia, "mine/files?kind=contract&name=Contratto%20Pia.pdf", { method: "POST", body: pdf });
  assert.equal(added.status, 200);
  const [f] = added.body.files;
  assert.deepEqual([f.kind, f.name, f.type, f.by], ["contract", "Contratto Pia.pdf", "application/pdf", "Pia"]);
  assert.equal((await papers(pia, "mine/files?kind=other", { method: "POST", body: pdf })).status, 400);
  assert.equal((await papers(pia, "mine/files?kind=id", { method: "POST", body: "<script>" })).status, 415);
  const file = await papers(admin, `file/${f.id}`);
  assert.deepEqual([file.status, String(file.data), file.headers["cache-control"]], [200, pdf.toString(), "private, no-store"]);
  assert.equal((await papers(eva, `file/${f.id}`)).status, 404);
  assert.equal((await papers(eva, "p/pia")).status, 403);
  assert.equal((await papers(pia, `file/${f.id}`, { method: "DELETE" })).status, 403, "only the office removes a contract");

  const save = (who, what, info) => call(`${who === admin ? "/admin" : ""}/api/papers/${what}`, { cookie: who, body: { info } });
  assert.equal((await save(pia, "mine", { taxCode: "123" })).status, 400);
  assert.equal((await save(pia, "mine", { taxCode: "rss mra 80a01 h501u", birth: "1998-04-02", note: "x" })).status, 200);
  assert.equal((await save(pia, "mine", { taxCode: "", birth: "1998-04-02" })).body.info.taxCode, "RSSMRA80A01H501U", "only the office empties a detail");
  assert.deepEqual((await save(admin, "p/pia", { birth: "1998-04-02" })).body.info, { birth: "1998-04-02" });
  assert.equal((await save(admin, "p/nessuno", {})).status, 404);
  const everyone = JSON.stringify((await push("", eva)).records);
  for (const secret of ["1998-04-02", "Contratto Pia"]) assert.ok(!everyone.includes(secret), secret);

  await office(["people", "pia", { name: "Pia", role: "model", deleted: true }]);
  assert.equal((await papers(admin, `file/${f.id}`)).status, 404);
  await wait(200);
  assert.equal(fs.existsSync(path.join(dir, "papers", f.id)), false, "gone with the person");
});

test("two models with the same name get two addresses, and the office can take one offline", async () => {
  for (const id of ["gaia1", "gaia2"]) {
    const g = await newModel(id, "Gaia Rossi");
    await pfAdd(g, id); await pfPost(g, "/send", { consent: true }); await review(id);
  }
  assert.deepEqual((await talent()).map((t) => t.slug).sort(), ["gaia-rossi", "gaia-rossi-2"]);
  await call("/admin/api/portfolios/gaia1/offline", { cookie: admin, body: { note: "In pausa" } });
  assert.deepEqual((await talent()).map((t) => t.slug), ["gaia-rossi-2"]);
  assert.deepEqual((await push("", await login("", "gaia1"))).portfolio, { state: "rejected", online: false, note: "In pausa" });
  await review("gaia1");
  assert.equal((await talent()).length, 2, "and put it back");
});
