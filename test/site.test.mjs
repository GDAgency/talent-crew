// The website section: what visitors can send and read, and what only the office can do.
// Starts its own server on a free port with throwaway data: npm test
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { estimate, onAir, videoSource } from "../server/site.js";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server", "server.js"), PW = "test-pass-1";
let dir, base, app, admin, ip = 1;
// A complete 1×1 JPEG, with a comment hidden in it.
const JPEG = Buffer.concat([Buffer.from("ffd8fffe000a6e6173636f73746f", "hex"), Buffer.from("ffc0000b080001000101011100ffda0008010100003f0037ffd9", "hex")]);
const box = (type, body) => { const b = Buffer.alloc(8); b.writeUInt32BE(8 + body.length); b.write(type, 4, "latin1"); return Buffer.concat([b, body]); };
const MP4 = Buffer.concat([box("ftyp", Buffer.from("mp42\0\0\0\0mp42")), box("moov", box("mvhd", Buffer.alloc(100, 1))), box("mdat", Buffer.alloc(3000, 7))]);

async function call(p, { method = "POST", body, cookie, raw, headers = {} } = {}) {
  const r = await fetch(base + p, { method, redirect: "manual", headers: { "x-tc": "1", "x-forwarded-for": `10.0.0.${ip}`, ...(cookie ? { cookie } : {}), ...(raw ? {} : { "content-type": "application/json" }), ...headers }, body: raw ?? (method === "GET" || method === "OPTIONS" ? undefined : JSON.stringify(body ?? {})) });
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, raw: buf, body: /json/.test(r.headers.get("content-type")) ? JSON.parse(buf) : null, cookie: r.headers.get("set-cookie")?.split(";")[0] };
}
const get = (p, cookie) => call(p, { method: "GET", cookie });
const web = (method, p, body) => call("/api/web" + p, { method, body, cookie: admin });
const all = async () => (await get("/api/web", admin)).body;
const PRICES = { vat: 22, note: "Stima indicativa.", items: [{ group: "Talent", name: "Modella", unit: "person_day", price: 20000 }, { group: "Service", name: "Luci", unit: "day", price: 40000 }, { group: "Catering", name: "Catering", unit: "person", price: 4300 }, { group: "Location", name: "Spazio", unit: "day", price: null }] };
const PERSON = { first: "Anna", last: "Rossi", role: "Modella", birth: "2000-02-29", city: "Milano", phone: "333", height: "175,5", shoes: "39", languages: "Italiano", hair: "Castani", instagram: "@anna.rossi", email: "anna@example.test", password: PW, agree: true };

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumia-site-"));
  const s = net.createServer(), port = await new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)));
  await new Promise((r) => s.close(r));
  base = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SERVER], { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, DATA_DIR: dir, PORT: String(port), HOST: "127.0.0.1", ADMIN_HOSTS: "", CLIENT_HOSTS: "", ADMIN_PATH: "", SETUP_CODE: "" } });
  for (let i = 0; i < 100; i++) { if (await fetch(base + "/api/health").then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 50)); }
  admin = (await call("/api/setup", { body: { username: "ufficio", name: "Ufficio", password: PW } })).cookie;
});
after(async () => { const gone = new Promise((r) => app.on("exit", r)); app.kill(); await gone; fs.rmSync(dir, { recursive: true, force: true }); });

test("the sum: people and days multiply, prices on request stay out of the total", () => {
  const items = PRICES.items.map((x, i) => ({ id: i + 1, ...x }));
  const s = estimate(items, [{ id: 1, qty: 3, days: 2 }, { id: 2, qty: 9, days: 2 }, { id: 3, qty: 50, days: 9 }, { id: 4, qty: 1, days: 1 }], 22);
  assert.deepEqual(s.lines.map((l) => l.amount), [120000, 80000, 215000, null]);
  assert.deepEqual([s.net, s.tax, s.total, s.open], [415000, 91300, 506300, 1]);
});

test("which video addresses are accepted, and when a programme is on in Italy", () => {
  assert.equal(videoSource("https://youtu.be/dQw4w9WgXcQ").by, "YouTube");
  assert.equal(videoSource("https://vimeo.com/12345").by, "Vimeo");
  for (const bad of ["javascript:alert(1)", "http://youtube.com/watch?v=dQw4w9WgXcQ", "https://evil.test/x", "media/../ledger.db", ""]) assert.equal(videoSource(bad), null, bad);
  const night = { days: "1", start: "22:00", stop: "02:00", since: "", until: "" }; // Mondays, past midnight
  assert.equal(onAir(night, new Date("2026-12-28T21:30:00Z")), true);  // Monday 22:30 in Italy
  assert.equal(onAir(night, new Date("2026-12-29T00:30:00Z")), true);  // Tuesday 01:30
  assert.equal(onAir(night, new Date("2026-12-29T01:30:00Z")), false); // Tuesday 02:30
  assert.equal(onAir({ ...night, until: "2026-12-27" }, new Date("2026-12-28T21:30:00Z")), false);
});

test("nothing to show at first, and only the office gets in", async () => {
  const s = (await get("/api/public/site")).body;
  assert.deepEqual([s.quote, s.press, s.tv, s.home, s.gear, s.images, Object.keys(s.gallery).length], [false, 0, false, [], null, {}, 0]);
  assert.equal((await get("/api/web")).status, 401);
  const pre = await call("/api/public/quote", { method: "OPTIONS" });
  assert.deepEqual([pre.status, pre.headers.get("access-control-allow-origin"), pre.headers.get("access-control-allow-headers")], [204, "*", "content-type, x-tc"]);
  assert.equal((await call("/api/web", { method: "OPTIONS" })).headers.get("access-control-allow-origin"), null);
});

test("a quote: priced by the server, kept for the office", async () => {
  assert.equal((await web("PUT", "/prices", PRICES)).status, 200);
  const list = (await get("/api/public/quote")).body, id = (n) => list.items.find((i) => i.name === n).id;
  const ask = { name: "Cliente", email: "Cliente@Example.test", phone: "", day: "2027-01-10", notes: "x", lang: "fr", chosen: [{ id: id("Modella"), qty: 2, days: 1, price: 1 }, { id: id("Spazio"), qty: 1, days: 1 }], total: 1 };
  const q = await call("/api/public/quote", { body: ask });
  assert.equal(q.status, 200);
  assert.deepEqual([q.body.net, q.body.total, q.body.open, q.body.email], [40000, 48800, 1, "cliente@example.test"]);
  assert.match(q.body.number, /^20\d\d\/001$/);
  for (const bad of [{ chosen: [] }, { chosen: [{ id: 999, qty: 1, days: 1 }] }, { chosen: [{ id: id("Luci"), qty: 1, days: 0 }] }, { chosen: [{ id: id("Luci"), qty: 1.5, days: 1 }] }, { chosen: [null] }, { email: "no" }, { name: "" }, { day: "2027-02-31" }]) assert.equal((await call("/api/public/quote", { body: { ...ask, ...bad } })).status, 400, JSON.stringify(bad));
  const kept = (await all()).inbox;
  assert.deepEqual([kept.length, kept[0].kind, kept[0].seen, kept[0].sum.total, kept[0].lang], [1, "quote", false, 48800, "fr"]);
  assert.equal((await call("/api/sync", { cookie: admin, body: { since: 0, changes: [] } })).body.web, 1);
  await web("POST", `/inbox/${kept[0].id}`);
  assert.equal((await call("/api/sync", { cookie: admin, body: { since: 0, changes: [] } })).body.web, 0);
});

test("changing the price list never gives an old number to a new item", async () => {
  const before = (await get("/api/public/quote")).body, last = Math.max(...before.items.map((i) => i.id));
  const items = [{ group: "Talent", name: "Nuova", unit: "hour", price: 5000 }, ...before.items.filter((i) => i.id !== last)];
  assert.equal((await web("PUT", "/prices", { ...before, items })).status, 200);
  const now = (await get("/api/public/quote")).body.items;
  assert.deepEqual(now.map((i) => i.name), items.map((i) => i.name));
  assert.ok(now[0].id > last);
  assert.equal((await web("PUT", "/prices", { ...before, items: [{ group: "x", name: "y", unit: "nope", price: 1 }] })).status, 400);
  assert.equal((await get("/api/public/quote")).body.items.length, items.length);
});

test("messages arrive, programs that fill the hidden box don't, and too many are slowed down", async () => {
  ip = 2;
  const m = { name: "Lia", email: "lia@example.test", text: "Ciao\u0000 <b>", services: ["Foto"], when: "maggio" };
  assert.equal((await call("/api/public/message", { body: m })).status, 200);
  assert.equal((await call("/api/public/message", { body: { ...m, website: "http://spam" } })).status, 200);
  assert.deepEqual((await all()).inbox.filter((x) => x.kind === "message").map((x) => x.text), ["Ciao  <b>"]);
  let last; for (let i = 0; i < 9; i++) last = await call("/api/public/message", { body: { ...m, name: "" } });
  assert.equal(last.status, 429);
  ip = 3;
});

test("an application: adults only, photos cleaned, private until the office answers, then a ready portfolio", async () => {
  for (const bad of [{ birth: new Date(Date.now() - 17 * 365.25 * 864e5).toISOString().slice(0, 10) }, { birth: "2001-02-29" }, { agree: false }, { role: "Admin" }, { height: "20" }, { password: "corta" }, { city: "" }]) assert.equal((await call("/api/public/apply", { body: { ...PERSON, ...bad } })).status, 400, JSON.stringify(bad));
  assert.equal((await all()).applications.length, 0);
  ip = 4;
  const a = await call("/api/public/apply", { body: PERSON });
  assert.deepEqual([a.status, a.body.username], [200, "anna@example.test"]);
  assert.equal((await call("/api/public/apply", { body: PERSON })).status, 409);
  const up = (shot, raw, t = a.body.ticket) => call(`/api/public/apply/${t}/photo?shot=${shot}`, { raw, headers: { "content-type": "image/jpeg" } });
  assert.equal((await up("face", JPEG)).status, 200);
  assert.equal((await up("face", JPEG)).status, 200); // sending it again replaces it
  assert.equal((await up("half", Buffer.from("no"))).status, 415);
  assert.equal((await up("other", JPEG)).status, 400);
  assert.equal((await up("face", JPEG, "0".repeat(48))).status, 404);

  const signIn = () => call("/api/login", { body: { username: PERSON.email, password: PW } });
  let mia = (await signIn()).cookie;
  assert.equal((await get("/api/portfolio", mia)).status, 403); // still waiting
  const [app1] = (await all()).applications;
  assert.deepEqual([app1.first, app1.height, app1.pending, app1.photos.length], ["Anna", 175.5, true, 1]);
  const photo = await get(`/api/web/applications/photo/${app1.photos[0].id}`, admin);
  assert.equal(photo.status, 200);
  assert.ok(!photo.raw.includes("nascosto"));
  assert.equal((await get(`/api/web/applications/photo/${app1.photos[0].id}`, mia)).status, 403);
  assert.equal((await get(`/api/public/media/${app1.photos[0].id}`)).status, 404);

  // The office can say yes once the signed contract is there; she can send it herself while she waits.
  assert.equal((await web("POST", `/applications/${app1.id}/accept`)).status, 409);
  assert.equal((await call(`/api/users/${app1.papers.who.slice(2)}`, { cookie: admin, body: { pending: false } })).status, 409, "nor from the accounts page");
  const own = (await get("/api/papers/mine", mia)).body;
  assert.deepEqual([own.info.birth, own.info.phone, own.info.email], ["2000-02-29", "333", "anna@example.test"]);
  assert.equal((await call("/api/papers/mine/files?kind=contract&name=c.pdf", { raw: "%PDF-1.7", cookie: mia })).status, 200);
  assert.equal((await call(`/api/papers/${app1.papers.who}/files?kind=id&name=carta.jpg`, { raw: JPEG, cookie: admin })).status, 200);
  assert.deepEqual((await all()).applications[0].papers.files.map((f) => f.kind).sort(), ["contract", "id"]);
  assert.equal((await web("POST", `/applications/${app1.id}/accept`)).status, 200);
  assert.equal((await web("DELETE", `/applications/${app1.id}`)).status, 409);
  mia = (await signIn()).cookie;
  const pf = (await get("/api/portfolio", mia)).body;
  assert.deepEqual([pf.state, pf.info.name, pf.info.height, pf.info.hair, pf.info.instagram, pf.photos.length], ["draft", "Anna Rossi", 175.5, "Castani", "anna.rossi", 0]);
  assert.equal(pf.info.role, "Modella");
  const kept = (await get("/api/papers/mine", mia)).body;
  assert.deepEqual([kept.files.length, kept.info.birth], [2, "2000-02-29"], "contract and details follow her");
  assert.equal((await call("/api/withdraw", { cookie: mia })).status, 404, "too late to withdraw");
  assert.equal((await get("/api/web", mia)).status, 403);
  assert.equal((await get("/api/public/talent")).body.talent.length, 0);
});

test("a refused application leaves nothing behind", async () => {
  const a = await call("/api/public/apply", { body: { ...PERSON, first: "Bea", email: "bea+casting@example.test" } });
  assert.equal(a.body.username, "bea.rossi"); // this address can't be a user name
  await call(`/api/public/apply/${a.body.ticket}/photo?shot=face`, { raw: JPEG });
  const one = (await all()).applications.find((x) => x.first === "Bea");
  assert.equal((await web("DELETE", `/applications/${one.id}`)).status, 200);
  assert.equal((await call("/api/login", { body: { username: "bea.rossi", password: PW } })).status, 401);
  assert.equal((await all()).applications.some((x) => x.first === "Bea"), false);
  for (let i = 0; i < 40 && fs.existsSync(path.join(dir, "site", one.photos[0].id)); i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(fs.existsSync(path.join(dir, "site", one.photos[0].id)), false);
});

test("who is still waiting can withdraw, and everything goes", async () => {
  const a = await call("/api/public/apply", { body: { ...PERSON, first: "Cleo", email: "cleo@example.test" } });
  await call(`/api/public/apply/${a.body.ticket}/photo?shot=face`, { raw: JPEG });
  const cleo = (await call("/api/login", { body: { username: "cleo@example.test", password: PW } })).cookie;
  await call("/api/papers/mine/files?kind=id&name=x.pdf", { raw: "%PDF-1", cookie: cleo });
  assert.equal((await call("/api/withdraw", { cookie: cleo })).status, 200);
  assert.equal((await get("/api/me", cleo)).status, 401);
  assert.equal((await all()).applications.some((x) => x.first === "Cleo"), false);
  await new Promise((r) => setTimeout(r, 200));
  const db = new DatabaseSync(path.join(dir, "ledger.db"), { readOnly: true });
  assert.equal(fs.readdirSync(path.join(dir, "papers")).length, db.prepare("SELECT COUNT(*) AS n FROM papers").get().n);
  db.close();
});

test("the site's own pictures can be swapped and put back", async () => {
  const swap = (spot) => call(`/api/web/images/${spot}`, { raw: JPEG, cookie: admin }), now = async () => (await get("/api/public/site")).body.images;
  assert.equal((await swap("nope")).status, 404);
  assert.equal((await swap("hero")).status, 200);
  const first = (await now()).hero.id;
  await swap("hero");
  assert.notEqual((await now()).hero.id, first);
  assert.equal((await get(`/api/public/media/${first}`)).status, 404);
  await web("DELETE", "/images/hero");
  assert.deepEqual(await now(), {});
});

test("press: drafts and their pictures stay private", async () => {
  const { id } = (await web("POST", "/press", { title: "Titolo", day: "2026-12-28", text: "Testo", published: false })).body;
  await call(`/api/web/press/${id}/image`, { raw: JPEG, cookie: admin });
  const draft = (await all()).press[0];
  assert.equal((await get("/api/public/press")).body.press.length, 0);
  assert.equal((await get(`/api/public/media/${draft.image.id}`)).status, 404);
  await web("PUT", `/press/${id}`, { title: "Titolo", day: "2026-12-28", text: "Testo", published: true });
  const [shown] = (await get("/api/public/press")).body.press;
  assert.equal("published" in shown, false);
  assert.equal((await get(`/api/public/media/${shown.image.id}`)).status, 200);
  assert.equal((await get("/api/public/site")).body.press, 1);
});

test("web TV, programmes, gallery and equipment", async () => {
  assert.equal((await web("POST", "/videos", { title: "V", category: "Podcast", url: "https://evil.test/x" })).status, 400);
  const { id } = (await web("POST", "/videos", { title: "V", category: "Podcast", about: "" })).body;
  assert.equal((await get("/api/public/tv")).body.videos.length, 0); // no film yet
  assert.equal((await call(`/api/web/videos/${id}/file`, { raw: Buffer.from("not a film at all"), cookie: admin })).status, 415);
  const up = `/api/web/videos/${id}/file?up=${crypto.randomUUID()}&total=${MP4.length}`;
  assert.equal((await call(`${up}&from=0`, { raw: MP4.subarray(0, 900), cookie: admin })).body.more, true);
  assert.equal((await get("/api/public/tv")).body.videos.length, 0);
  assert.equal((await call(`${up}&from=900`, { raw: MP4.subarray(900), cookie: admin })).status, 200);
  const [v] = (await get("/api/public/tv")).body.videos;
  const part = await call(`/api/public/${v.src}`, { method: "GET", headers: { range: "bytes=4-7" } });
  assert.deepEqual([part.status, part.raw.toString(), part.headers.get("content-range")], [206, "ftyp", `bytes 4-7/${MP4.length}`]);
  assert.equal((await web("PUT", "/live", { on: true, title: "Diretta", url: "" })).status, 400);
  await web("PUT", "/live", { on: true, title: "Diretta", url: "https://youtu.be/dQw4w9WgXcQ" });
  assert.equal((await get("/api/public/tv")).body.live.by, "YouTube");
  await web("POST", "/schedule", { place: "both", title: "Sempre", url: "https://vimeo.com/1", days: "1234567", start: "00:00", stop: "00:00" });
  assert.equal((await get("/api/public/site")).body.home[0].title, "Sempre");

  for (const c of ["a", "b"]) assert.equal((await call(`/api/web/gallery?area=location&caption=${c}`, { raw: JPEG, cookie: admin })).status, 200);
  assert.equal((await call("/api/web/gallery?area=nope", { raw: JPEG, cookie: admin })).status, 400);
  const b = (await all()).gallery.location[1];
  await web("POST", `/gallery/${b.id}/first`);
  const shown = (await get("/api/public/site")).body.gallery.location;
  assert.deepEqual(shown.map((g) => g.caption), ["b", "a"]);
  await web("DELETE", `/gallery/${b.id}`);
  assert.equal((await get(`/api/public/media/${b.id}`)).status, 404);

  await web("PUT", "/gear", { gear: { audio: [{ name: "Cassa", qty: 8 }] } });
  assert.equal((await get("/api/public/site")).body.gear.audio[0].qty, 8);
  await web("PUT", "/gear", { gear: {} });
  assert.equal((await get("/api/public/site")).body.gear, null);
});

test("none of it is written in the accounts' database, and it is backed up too", () => {
  const db = new DatabaseSync(path.join(dir, "ledger.db"), { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  db.close();
  for (const t of ["prices", "inbox", "applications", "gallery", "press", "videos", "media"]) assert.equal(tables.includes(t), false, t);
  assert.ok(fs.readdirSync(path.join(dir, "backups")).some((f) => f.startsWith("site-")));
});
