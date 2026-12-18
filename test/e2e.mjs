// End-to-end test of the whole flow: office setup, staff on a phone (offline too),
// approvals, payments, statements, staff privacy and the calendar.
//
// Needs playwright-core and a Chromium headless shell (not dependencies of the app):
//   npm i --no-save playwright-core && npx playwright install chromium-headless-shell
// Run it against a throwaway server, never the live one (it creates accounts and data):
//   docker build -t talent-crew:qa .
//   docker run -d --rm --name tc-qa -p 127.0.0.1:3931:3000 -e CLIENT_HOSTS=localhost -e ADMIN_HOSTS=127.0.0.1 -e SETUP_CODE=qa talent-crew:qa
//   ADMIN_URL=http://127.0.0.1:3931 TEAM_URL=http://localhost:3931 QA_SETUP_CODE=qa node test/e2e.mjs /tmp/tc-shots
// Office under a path of the same site instead (ADMIN_PATH):
//   docker run -d --rm --name tc-qa2 -p 127.0.0.1:3932:3000 -e CLIENT_HOSTS=localhost -e ADMIN_PATH=/admin -e SETUP_CODE=qa talent-crew:qa
//   ADMIN_URL=http://localhost:3932/admin TEAM_URL=http://localhost:3932 QA_SETUP_CODE=qa node test/e2e.mjs /tmp/tc-shots2
// localhost and 127.0.0.1 count as secure origins, so the service worker runs over plain http.
import { chromium } from "playwright-core";
import fs from "node:fs";
const exe = process.env.CHROME || process.env.HOME + "/.cache/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell";
const ADMIN = process.env.ADMIN_URL, TEAM = process.env.TEAM_URL, CODE = process.env.QA_SETUP_CODE;
if (!ADMIN || !TEAM || !CODE) { console.error("Set ADMIN_URL, TEAM_URL and QA_SETUP_CODE (see the top of this file)."); process.exit(2); }
// What the sign-in screens name each site by: the host, plus the path when the office is under one.
const label = (u) => new URL(u).hostname + new URL(u).pathname.replace(/\/$/, "");
const ADMIN_HOST = label(ADMIN), TEAM_HOST = label(TEAM);
const OUT = process.argv[2] || "e2e-shots"; fs.mkdirSync(OUT, { recursive: true });
const results = [];
const ok = (name, cond, got) => { results.push([cond ? "PASS" : "FAIL", name]); console.log(cond ? "PASS" : "FAIL", name, got === undefined ? "" : "→ " + JSON.stringify(got)); };
const errors = [];
const b = await chromium.launch({ executablePath: exe });
const hidden = { state: "hidden" };
// "Ha pagato" opens a dialog (date, method, note): accept it as it comes.
const confirmPaid = async (pg = a) => { await pg.waitForSelector("#d-kpaid[open]"); await pg.click('#d-kpaid [type="submit"]'); await pg.waitForSelector("#d-kpaid", hidden); };
// A stand-in mail server for the weekly email (SMTP_TEST_PORT; the app server gets SMTP_HOST=127.0.0.1 and this port).
const mails = [];
if (process.env.SMTP_TEST_PORT) {
  const net = await import("node:net");
  net.createServer((c) => {
    let buf = "", data = null, msg = { to: [], auth: "" };
    c.write("220 qa-smtp ready\r\n");
    c.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 2);
        if (data !== null) { if (line === ".") { msg.raw = data.join("\r\n"); mails.push(msg); msg = { to: [], auth: "" }; data = null; c.write("250 queued\r\n"); } else data.push(line); continue; }
        const v = line.slice(0, 4).toUpperCase();
        if (v === "EHLO") c.write("250-qa-smtp\r\n250 AUTH PLAIN LOGIN\r\n");
        else if (v === "AUTH") { msg.auth = Buffer.from(line.split(" ")[2] || "", "base64").toString(); c.write("235 ok\r\n"); }
        else if (v === "MAIL") { msg.from = line; c.write("250 ok\r\n"); }
        else if (v === "RCPT") { msg.to.push(/<(.*)>/.exec(line)[1]); c.write("250 ok\r\n"); }
        else if (v === "DATA") { data = []; c.write("354 go\r\n"); }
        else if (v === "QUIT") { c.write("221 bye\r\n"); c.end(); }
        else c.write("250 ok\r\n");
      }
    });
  }).listen(Number(process.env.SMTP_TEST_PORT), "127.0.0.1").unref();
}
const mailText = (m) => [...m.raw.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+\/=\r\n]+?)\r\n--/g)].map((x) => Buffer.from(x[1].replace(/\s/g, ""), "base64").toString("utf8")).join("\n");
const watch = (p, who) => {
  p.on("pageerror", (e) => errors.push(`${who}: ${e.message}`));
  p.on("console", (m) => { if (m.type() === "error" && !/401|403|ERR_INTERNET_DISCONNECTED/.test(m.text())) errors.push(`${who}: ${m.text()}`); });
};
const synced = (p, t = 30000) => p.waitForFunction(() => document.querySelector("#sync-txt").textContent.startsWith("Sincronizzato"), null, { timeout: t });
const step = async (name, fn) => { try { await fn(); } catch (e) { ok(name, false, e.message.split("\n")[0]); } };
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

// ---------- Office: first-run setup ----------
const ac = await b.newContext({ viewport: { width: 1360, height: 860 }, acceptDownloads: true });
const a = await ac.newPage(); watch(a, "admin");
let ids = {};
await step("office setup", async () => {
  await a.goto(ADMIN); await a.waitForSelector("#setup-form:not([hidden])");
  ok("office shows setup with code field", await a.isVisible("#su-code"));
  await a.fill("#su-code", "wrong-code"); await a.fill("#su-name", "QA Admin"); await a.fill("#su-user", "qa-admin"); await a.fill("#su-pass", "qa-admin-pass-1");
  await a.click("#su-btn"); await a.waitForSelector("#su-err:not([hidden])");
  ok("wrong setup code refused", (await a.textContent("#su-err")).includes("non è corretto"), await a.textContent("#su-err"));
  await a.fill("#su-code", CODE); await a.click("#su-btn"); await a.waitForSelector("#app:not([hidden])");
  ok("admin set up and signed in on office", true);
  ok("office lands on the calendar", await a.isVisible('[data-view="calendar"]'));
  await a.goto(ADMIN + "/#team"); await a.waitForSelector('[data-view="team"]:not([hidden])');
  for (const [n, r, rate] of [["Martina Rossi", "model", ""], ["Luca Bianchi", "technician", "38"]]) {
    await a.click('.view-actions [data-act="add-person"]'); await a.fill("#pf-name", n); await a.selectOption("#pf-role", r);
    if (rate) await a.fill("#pf-rate", rate); else ok("adding a model asks for no rate", await a.isHidden("#pf-rate") && await a.isHidden("#pf-paytype"));
    await a.click('#d-person [type="submit"]'); await a.waitForSelector("#d-person", hidden);
  }
  await synced(a);
  ids = await a.evaluate(async () => {
    const j = await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json();
    return Object.fromEntries(j.records.filter((r) => r.c === "people").map((r) => [r.data.name, r.id]));
  });
  ok("people saved on server", !!ids["Martina Rossi"] && !!ids["Luca Bianchi"]);
  const staff = await a.evaluate(async (pid) => {
    const h = { "x-tc": "1", "content-type": "application/json" };
    const r = await (await fetch("api/users", { method: "POST", headers: h, body: JSON.stringify({ name: "Martina Rossi", username: "qa-martina", password: "qa-staff-pass-1", role: "staff" }) })).json();
    const l = await fetch("api/users/" + r.id, { method: "POST", headers: h, body: JSON.stringify({ personId: pid }) });
    return { link: l.status };
  }, ids["Martina Rossi"]);
  ok("staff login created and linked to Martina", staff.link === 200, staff);
  await a.click('.comp:has-text("Luca") [data-act="add-shift"]'); await a.fill("#sf-hours", "6"); await a.fill("#sf-job", "Night shoot");
  await a.click('#d-shift [type="submit"]'); await a.waitForSelector("#d-shift", hidden);
  await a.waitForTimeout(800);
  await a.screenshot({ path: OUT + "/01-office-board.png" });
});

// ---------- Team site on a phone ----------
const sc = await b.newContext(phone);
const s = await sc.newPage(); watch(s, "staff");
await step("team site", async () => {
  await s.goto(ADMIN); await s.waitForSelector("#login-form:not([hidden])");
  await s.fill("#li-user", "qa-martina"); await s.fill("#li-pass", "qa-staff-pass-1"); await s.click("#li-btn"); await s.waitForSelector("#li-err:not([hidden])");
  ok("staff refused on office site", (await s.textContent("#li-err")).includes(TEAM_HOST), await s.textContent("#li-err"));
  await s.goto(TEAM); await s.waitForSelector("#login-form:not([hidden])");
  ok("team sign-in links to office", (await s.textContent("#li-other")).includes(ADMIN_HOST), await s.textContent("#li-other"));
  await s.screenshot({ path: OUT + "/02-team-login.png" });
  await s.fill("#li-user", "qa-martina"); await s.fill("#li-pass", "qa-staff-pass-1"); await s.click("#li-btn"); await s.waitForSelector("#app:not([hidden])");
  await s.waitForTimeout(1500);
  ok("staff lands on My page", await s.isVisible('[data-view="me"]'), await s.evaluate(() => location.hash));
  await s.screenshot({ path: OUT + "/03-team-mypage.png" });
  await s.click("#fab"); await s.click('#quick [data-act="add-shift"]');
  ok("shift form pre-filled with herself", (await s.$eval("#sf-person", (e) => e.selectedOptions[0].textContent)).includes("Martina"));
  await s.fill("#sf-start", "07:00"); await s.fill("#sf-end", "15:30"); await s.fill("#sf-job", "Spring lookbook");
  await s.click('#d-shift [type="submit"]'); await s.waitForSelector("#d-shift", hidden);
  await s.click("#fab"); await s.click('#quick [data-act="add-receipt"]');
  await s.setInputFiles("#rf-file-in", process.env.PHOTO || new URL("../public/icons/icon-512.png", import.meta.url).pathname); await s.waitForSelector("#rf-preview:not([hidden]) img");
  await s.fill("#rf-amount", "22.40"); await s.fill("#rf-desc", "Taxi to the studio"); await s.click('#d-receipt [type="submit"]'); await s.waitForSelector("#d-receipt", hidden);
  await synced(s);
  ok("hours and receipt photo sent", true, await s.textContent("#sync-txt"));
  const sw = await s.evaluate(async () => { await navigator.serviceWorker.ready; return true; });
  ok("offline support (service worker) installed", sw);
  await s.reload(); await s.waitForSelector("#app:not([hidden])"); await s.waitForTimeout(800);
  ok("service worker controls the page", await s.evaluate(() => !!navigator.serviceWorker.controller));
});
await step("offline", async () => {
  await sc.setOffline(true); await s.evaluate(() => window.dispatchEvent(new Event("offline")));
  await s.click("#fab"); await s.click('#quick [data-act="add-shift"]'); await s.fill("#sf-hours", "5"); await s.fill("#sf-job", "Fittings");
  await s.click('#d-shift [type="submit"]'); await s.waitForSelector("#d-shift", hidden);
  ok("offline: entry kept on phone", (await s.textContent("#sync-txt")).includes("Offline"), await s.textContent("#sync-txt"));
  await s.reload(); await s.waitForSelector("#app:not([hidden])", { timeout: 15000 });
  ok("offline: app reopens with no signal", true, await s.textContent("#sync-txt"));
  await s.screenshot({ path: OUT + "/04-team-offline.png" });
  await sc.setOffline(false); await s.evaluate(() => window.dispatchEvent(new Event("online")));
  await synced(s);
  ok("back online: offline entry sent", true, await s.textContent("#sync-txt"));
});

// ---------- Office: approve, pay, statement ----------
await step("office approvals and pay", async () => {
  await a.goto(ADMIN + "/#hours"); await a.reload(); await a.waitForSelector("#app:not([hidden])"); await synced(a); await a.waitForTimeout(1000);
  const waiting = await a.locator('[data-act="q-approve"]').count();
  ok("office sees 2 staff entries waiting for approval", waiting === 2, waiting);
  await a.screenshot({ path: OUT + "/05-office-approvals.png" });
  while (await a.locator('[data-act="q-approve"]').count()) { await a.locator('[data-act="q-approve"]').first().click(); await a.waitForTimeout(500); }
  await a.goto(ADMIN + "/#team"); await a.reload(); await a.waitForSelector("#app:not([hidden])"); await synced(a); await a.waitForTimeout(1000);
  const recOnly = await a.textContent('.comp:has-text("Martina") .figs .v.owed');
  ok("a model's hours alone earn nothing: only the receipt is owed", recOnly.replace(/[^0-9,]/g, "") === "22,40", recOnly);
  // Her fee goes on the job; a job still to come isn't owed yet.
  const addJob = async (name, off, fee) => {
    await a.goto(ADMIN + "/#calendar"); await a.waitForSelector('[data-view="calendar"]:not([hidden])'); await a.click('[data-view="calendar"] [data-act="job-add"]'); await a.waitForSelector("#d-jobform[open]");
    await a.fill("#jf-client", "Atelier QA"); await a.fill("#jf-name", name);
    await a.fill("#jf-date", await a.evaluate((o) => { const d = new Date(); d.setDate(d.getDate() + o); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }, off));
    await a.check(`#jf-people input[value="${ids["Luca Bianchi"]}"]`);
    ok("technicians get no fee box on the job", await a.isVisible("#jf-pay-wrap") && (await a.locator("#jf-pay input").count()) === 0 && (await a.textContent("#jf-pay-hint")).includes("Seleziona un modello"));
    await a.uncheck(`#jf-people input[value="${ids["Luca Bianchi"]}"]`); await a.check(`#jf-people input[value="${ids["Martina Rossi"]}"]`);
    await a.fill("#jf-pay input", fee); await a.locator("#jf-pay").scrollIntoViewIfNeeded(); await a.screenshot({ path: OUT + "/05b-job-fee.png" });
    await a.click('#d-jobform [type="submit"]'); await a.waitForSelector("#d-jobform", hidden);
  };
  await addJob("Editoriale QA", -40, "877.50"); await addJob("Futuro QA", 60, "500");
  await synced(a); await a.goto(ADMIN + "/#team"); await a.waitForSelector('[data-view="team"]:not([hidden])'); await a.waitForTimeout(600);
  const owed = await a.textContent('.comp:has-text("Martina") .figs .v.owed').catch(() => null);
  ok("Martina owed = €877.50 job fee + €22.40 receipt = €899.90 (future job not yet)", !!owed && owed.includes("899,90"), owed);
  const photo = await a.evaluate(async () => {
    const j = await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json();
    const r = j.records.find((x) => x.c === "receipts"); const res = await fetch("api/photos/" + r.id); return [r.data.photoUploaded, res.status];
  });
  ok("receipt photo stored on server", photo[0] === true && photo[1] === 200, photo);
  await a.click('.comp:has-text("Martina") [data-act="add-payment"]'); await a.waitForSelector("#d-pay[open]");
  await a.click('#d-pay [type="submit"]'); await a.waitForSelector("#d-pay", hidden); await a.waitForTimeout(1200);
  const pill = await a.textContent('.comp:has-text("Martina") .pill');
  ok("after payment Martina is paid up", pill.includes("In regola"), pill);
  await a.click('.comp-name:has-text("Martina")'); await a.click('#d-detail [data-act="statement"]'); await a.waitForSelector("#d-statement[open]"); await a.waitForTimeout(800);
  const [dl] = await Promise.all([a.waitForEvent("download"), a.click("#st-csv")]);
  const csvPath = OUT + "/" + dl.suggestedFilename(); await dl.saveAs(csvPath);
  ok("statement CSV downloads", fs.statSync(csvPath).size > 50, dl.suggestedFilename());
  await a.screenshot({ path: OUT + "/06-office-statement.png" });
  await a.keyboard.press("Escape"); await a.keyboard.press("Escape");
});
await step("cross-site", async () => {
  const ap = await (await b.newContext()).newPage();
  await ap.goto(TEAM); await ap.waitForSelector("#login-form:not([hidden])");
  await ap.fill("#li-user", "qa-admin"); await ap.fill("#li-pass", "qa-admin-pass-1"); await ap.click("#li-btn"); await ap.waitForSelector("#li-err:not([hidden])");
  ok("admin refused on team site", (await ap.textContent("#li-err")).includes(ADMIN_HOST), await ap.textContent("#li-err"));
  await s.reload(); await s.waitForSelector("#app:not([hidden])"); await s.waitForTimeout(2500);
  await s.screenshot({ path: OUT + "/07-team-mypage-paid.png", fullPage: true });
  ok("her payment is on her own page", (await s.textContent("#mypage")).includes("Pagamenti ricevuti") && (await s.textContent("#mypage")).includes("877,50"));
  const names = await Promise.all([ADMIN, TEAM].map(async (u) => { const p = await (await b.newContext()).newPage(); await p.goto(u + "/manifest.webmanifest"); return JSON.parse(await p.innerText("body")).name; }));
  ok("each site installs under its own name", names[0] !== names[1], names);
  // Team site opened first in the same browser (its service worker installed), then the office address typed in.
  const both = await (await b.newContext()).newPage();
  await both.goto(TEAM); await both.waitForSelector("#login-form:not([hidden])"); await both.waitForTimeout(1500);
  await both.goto(ADMIN); await both.waitForSelector("#login-form:not([hidden])");
  ok("office opens as the office after the team site", (await both.textContent("#auth-site")) === "Ufficio", await both.textContent("#auth-site"));
  await both.context().close();
  ok("phone page has no sideways scroll", (await s.evaluate(() => document.documentElement.scrollWidth)) <= 390);
});

// ---------- Agency: client side of the money ----------
await step("agency", async () => {
  const digits = (t) => t.replace(/[^0-9,-]/g, "");
  const open = async () => { await a.goto(ADMIN + "/#agency"); await a.waitForSelector('[data-view="agency"]:not([hidden])'); await a.waitForTimeout(500); };
  await open();
  ok("agency tab flags jobs with no client amount", (await a.textContent("#ag-now")).includes("2 lavori non hanno"), await a.textContent("#ag-now"));
  const job = '.ag-job:has-text("Editoriale QA")';
  await a.click(`${job} [data-act="job-edit"]`); await a.waitForSelector("#d-jobform[open]");
  ok("client amount is in plain sight on the job form", await a.isVisible("#jf-amount"));
  await a.fill("#jf-amount", "1500"); await a.click('#d-jobform [type="submit"]'); await a.waitForSelector("#d-jobform", hidden); await a.waitForTimeout(400);
  ok("clients owe us 1500 (not the model's 877.50)", digits(await a.textContent("#ag-now .big")) === "1500,00", await a.textContent("#ag-now .big"));
  const leg = async () => (await a.$$eval(".ag-legend b", (e) => e.map((x) => x.textContent))).map(digits);
  let l = await leg();
  ok("graph totals: clients 1500, paid out 899.90, profit 1500 − 877.50 − 22.40 − Luca's 6 h × 38", JSON.stringify(l) === JSON.stringify(["1500,00", "899,90", "372,10"]), l);
  const lines = () => a.$$eval("#ag-plot polyline", (e) => e.map((x) => x.getAttribute("points").trim().split(" ").length));
  ok("line graph: three lines, 12 months", JSON.stringify(await lines()) === "[12,12,12]", await lines());
  const iso = (o) => a.evaluate((o) => { const d = new Date(); d.setDate(d.getDate() + o); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }, o);
  const setDate = async (id, v) => { await a.fill(id, v); await a.locator(id).dispatchEvent("change"); await a.waitForTimeout(150); };
  await a.selectOption("#ag-unit", "quarter"); ok("interval: quarters", (await lines())[0] >= 4 && (await lines())[0] <= 5, await lines());
  await a.selectOption("#ag-unit", "day"); ok("interval: days", (await lines())[0] > 330, await lines());
  await setDate("#ag-from", await iso(-41)); await setDate("#ag-to", await iso(-39));
  ok("own dates: only those three days", (await a.inputValue("#ag-period")) === "custom" && JSON.stringify(await lines()) === "[3,3,3]", await lines());
  l = await leg(); ok("own dates: only the job that ended then", JSON.stringify(l) === JSON.stringify(["1500,00", "0,00", "622,50"]), l);
  await setDate("#ag-from", await iso(5)); ok("dates the wrong way round are explained", (await a.textContent("#ag-note")).includes("viene dopo") && (await lines()).length === 0);
  await setDate("#ag-from", "1990-01-01"); await setDate("#ag-to", await iso(0)); ok("too long for days: longer interval, and says so", (await a.textContent("#ag-note")).includes("troppo lungo") && (await lines())[0] <= 420, await lines());
  await a.selectOption("#ag-period", "12m"); l = await leg(); ok("back to 12 months", (await lines())[0] === 12 && l[0] === "1500,00", l);
  await a.locator("#ag-plot svg").scrollIntoViewIfNeeded(); await a.hover("#ag-plot svg"); ok("pointing at the graph shows its numbers", await a.isVisible("#ag-tip") && (await a.textContent("#ag-tip")).includes("Pagato alla squadra"));
  await a.screenshot({ path: OUT + "/06b-agency.png", fullPage: true });
  await a.click(`${job} [data-act="job-inv"][data-v="paid"]`); await confirmPaid(); await a.waitForTimeout(500); l = await leg();
  ok("client paid: nothing left to collect, profit unchanged", (await a.textContent(".ag-legend small")).replace(/[^0-9,]/g, "") === "0,00" && l[0] === "1500,00" && l[2] === "372,10", l);
  await a.click('#ag-seg [data-ag="all"]'); ok("Tutti lists the paid client job", (await a.textContent("#ag-clients")).includes("Editoriale QA"));
  await a.setViewportSize({ width: 390, height: 844 }); await a.waitForTimeout(400);
  ok("agency on a phone: no sideways scroll", (await a.evaluate(() => document.documentElement.scrollWidth)) <= 390);
  await a.screenshot({ path: OUT + "/06c-agency-phone.png", fullPage: true }); await a.setViewportSize({ width: 1360, height: 860 }); await synced(a);
  await s.goto(TEAM + "/#agency"); await s.reload(); await s.waitForSelector("#app:not([hidden])"); await s.waitForTimeout(800);
  ok("staff can't open the agency tab", await s.isHidden('[data-view="agency"]') && await s.isHidden('.nav a[data-tab="agency"]'));
  ok("staff get no client amounts", await s.evaluate(async () => !JSON.stringify((await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records.filter((r) => r.c === "jobs")).match(/"fee"|clientRate|invoiceStatus/)));
});

// ---------- Lavori: rows with status, quick fee edit, several unpaid jobs for one customer ----------
await step("lavori", async () => {
  const num = (t) => t.replace(/[^0-9,-]/g, "");
  const row = (n) => `#lv tr:has-text("${n}")`, pill = async (n) => (await a.textContent(`${row(n)} .lv-st .pill`)).trim();
  const go = async (tab) => { await a.goto(ADMIN + "/#" + tab); await a.waitForSelector(`[data-view="${tab}"]:not([hidden])`); await a.waitForTimeout(400); };
  const make = async (client, name, amount, off) => {
    await go("jobs"); await a.click('[data-view="jobs"] [data-act="job-add"]'); await a.waitForSelector("#d-jobform[open]");
    await a.fill("#jf-client", client); await a.fill("#jf-name", name); await a.fill("#jf-amount", amount);
    await a.fill("#jf-date", await a.evaluate((o) => { const d = new Date(); d.setDate(d.getDate() + o); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }, off));
    await a.check(`#jf-people input[value="${ids["Martina Rossi"]}"]`);
    await a.click('#d-jobform [type="submit"]'); await a.waitForSelector("#d-jobform", hidden); await a.waitForTimeout(300);
  };
  await make("Banca QA", "Primo QA", "1000", -20); await make("banca  qa ", "Secondo QA", "600", -15);
  ok("row shows job, customer and people", (await a.textContent(row("Primo QA"))).includes("Banca QA") && (await a.textContent(row("Primo QA"))).includes("Martina Rossi"));
  ok("status 1: waiting for the customer", (await pill("Primo QA")) === "In attesa del cliente", await pill("Primo QA"));
  await go("agency");
  const card = '.client:has-text("Primo QA")', cards = await a.locator(card).count(), txt = await a.textContent(card);
  ok("one customer, two outstanding payments, added up", cards === 1 && txt.includes("2 pagamenti in sospeso") && txt.includes("Secondo QA") && num(await a.textContent(`${card} .figs .v`)) === "1600,00", txt);
  await go("jobs"); await a.click(`${row("Primo QA")} [data-act="job-inv"]`); await confirmPaid(); await a.waitForTimeout(400);
  ok("status 2: received from the customer, pay still to enter", (await pill("Primo QA")) === "Ricevuto dal cliente" && (await a.textContent(row("Primo QA"))).includes("1 compenso da inserire"));
  ok("the customer's other payment is still outstanding", (await pill("Secondo QA")) === "In attesa del cliente");
  await go("agency"); const t2 = await a.textContent('.client:has-text("Secondo QA")');
  ok("…and the total drops to the one left", t2.includes("1 pagamento in sospeso") && num(await a.textContent('.client:has-text("Secondo QA") .figs .v')) === "600,00", t2);
  await go("jobs");
  const setFee = async (v) => { await a.click(`${row("Primo QA")} [data-act="job-fees"]`); await a.waitForSelector("#d-fees[open]"); await a.fill("#fe-rows input", v); await a.click('#d-fees [type="submit"]'); await a.waitForTimeout(400); };
  await setFee("-5"); ok("a negative amount is refused", await a.isVisible("#fe-err")); await a.keyboard.press("Escape"); await a.waitForSelector("#d-fees", hidden);
  await setFee("300"); ok("status 3: to pay the models", (await pill("Primo QA")) === "Da pagare ai modelli" && (await a.textContent(row("Primo QA"))).includes("300,00"));
  await setFee("350.50"); ok("amount owed changes in two taps", (await a.textContent(row("Primo QA"))).includes("350,50"));
  await go("team"); ok("what we owe her follows", num(await a.textContent('.comp:has-text("Martina") .figs .v.owed')) === "350,50", await a.textContent('.comp:has-text("Martina") .figs'));
  await go("jobs"); await a.screenshot({ path: OUT + "/06d-lavori.png", fullPage: true });
  await a.click(`${row("Primo QA")} [data-act="job-pay"]`); await a.waitForSelector("#d-pay[open]"); ok("pay form has the new amount", (await a.inputValue("#yf-amount")) === "350.50");
  await a.click('#d-pay [type="submit"]'); await a.waitForSelector("#d-pay", hidden); await a.waitForTimeout(400);
  ok("status 4: models paid", (await pill("Primo QA")) === "Modelli pagati", await pill("Primo QA"));
  ok("a job already covered by a general payment is flagged", (await a.textContent(row("Editoriale QA"))).includes("risulta già pagato"));
  await a.click(`${row("Editoriale QA")} [data-act="job-pay"]`); await a.waitForSelector("#d-pay[open]"); ok("…and the pay form doesn't suggest paying it again", (await a.inputValue("#yf-amount")) === "0.00", await a.inputValue("#yf-amount")); await a.keyboard.press("Escape"); await a.waitForSelector("#d-pay", hidden);
  await setFee("400"); ok("raising a paid amount reopens the difference", (await pill("Primo QA")) === "Da pagare ai modelli");
  await setFee("350.50"); ok("…and putting it back closes it", (await pill("Primo QA")) === "Modelli pagati");
  await a.selectOption("#lv-status", "paid"); ok("status filter", (await a.locator(row("Primo QA")).count()) === 1 && (await a.locator(row("Secondo QA")).count()) === 0); await a.selectOption("#lv-status", "");
  await a.setViewportSize({ width: 390, height: 844 }); await a.waitForTimeout(400);
  ok("lavori on a phone: no sideways scroll", (await a.evaluate(() => document.documentElement.scrollWidth)) <= 390);
  ok("lavori on a phone: every value is on screen", await a.$$eval("#lv td, #lv td button, #lv td .pill", (e) => e.every((x) => x.getBoundingClientRect().right <= 390)));
  ok("all menu labels fit on a phone", await a.$$eval(".nav a > span", (e) => e.filter((x) => x.offsetParent).every((x) => x.scrollWidth <= x.clientWidth + 1)));
  await a.screenshot({ path: OUT + "/06e-lavori-phone.png" }); await a.setViewportSize({ width: 1360, height: 860 }); await synced(a);
  const log = await a.evaluate(async () => JSON.stringify(await (await fetch("api/audit", { headers: { "x-tc": "1" } })).json()));
  ok("pay changes are in the activity log", log.includes("job.fee") && log.includes("350.5"), log.slice(0, 120));
  await s.goto(TEAM + "/#jobs"); await s.reload(); await s.waitForSelector("#app:not([hidden])"); await s.waitForTimeout(600);
  ok("staff can't open Lavori", await s.isHidden('[data-view="jobs"]') && await s.isHidden('.nav a[data-tab="jobs"]'));
});

// ---------- Staff see only their own money ----------
await step("privacy", async () => {
  const sync0 = (pg) => pg.evaluate(async () => (await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records);
  const sr = await sync0(s), ar = await sync0(a);
  const live = (rs, c) => rs.filter((r) => r.c === c && !r.data.deleted);
  const luca = ids["Luca Bianchi"], martina = ids["Martina Rossi"];
  ok("office still sees Luca's hours and rate", live(ar, "shifts").some((r) => r.data.personId === luca) && live(ar, "people").find((r) => r.id === luca).data.rate > 0);
  ok("staff gets none of Luca's hours", !live(sr, "shifts").some((r) => r.data.personId === luca));
  ok("staff gets only her own payments", live(sr, "payments").length > 0 && live(sr, "payments").every((r) => r.data.personId === martina));
  const sl = live(sr, "people").find((r) => r.id === luca).data, sm = live(sr, "people").find((r) => r.id === martina).data;
  ok("staff sees Luca's name but not his rate", sl.name === "Luca Bianchi" && !("rate" in sl) && !("payType" in sl), Object.keys(sl));
  ok("staff gets her own job fees", live(sr, "jobs").some((r) => r.data.modelPay?.[martina] === 877.5) && sm.rate === 0);
  ok("staff gets nobody else's job fee", live(sr, "jobs").every((r) => Object.keys(r.data.modelPay || {}).every((k) => k === martina)));
  const forged = await s.evaluate(async (pid) => {
    const id = "qa-forged-1", post = async (b) => (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: JSON.stringify(b) })).json();
    await post({ since: 1e15, changes: [{ c: "shifts", id, data: { id, personId: pid, date: "2020-01-01", hours: 1, rate: 999, updatedAt: Date.now() } }] });
    const r = (await post({ since: 0, changes: [] })).records.find((x) => x.id === id);
    await post({ since: 1e15, changes: [{ c: "shifts", id, data: { ...r.data, deleted: true, updatedAt: Date.now() + 5 } }] });
    return r.data.rate;
  }, martina);
  ok("server puts no rate on a model's hours", forged === 0, forged);
  ok("agency address is a saved place", live(sr, "places").some((r) => r.data.name === "Piazza Duomo 20, Milano"));
  ok("staff has no Payments tab", await s.evaluate(() => !document.querySelector('.nav a[data-tab="payments"]').offsetParent));
  await s.goto(TEAM + "/#team"); await s.waitForSelector('[data-view="team"]:not([hidden])'); await s.waitForTimeout(1200);
  ok("board: no money on Luca's card", (await s.locator('.comp:has-text("Luca") .figs').count()) === 0 && (await s.locator('.comp:has-text("Luca") .pill').count()) === 0);
  ok("board: no team totals for staff", await s.isHidden("#summary"));
  ok("board: her own card still shows her money", (await s.locator('.comp:has-text("Martina") .figs').count()) === 1);
  await s.click('.comp-name:has-text("Luca")'); await s.waitForSelector("#d-detail[open]");
  const dt = await s.textContent("#dt-body");
  ok("Luca's detail shows no pay", !dt.includes("€") && dt.includes("solo all'ufficio"), dt.slice(0, 120));
  await s.keyboard.press("Escape");
});

// ---------- Calendar ----------
await step("calendar", async () => {
  // Martina reports where she is; the office books Luca on a job for today from the calendar.
  await s.goto(TEAM + "/#me"); await s.waitForSelector('[data-view="me"]:not([hidden])'); await s.waitForTimeout(600);
  await s.click('.me-quick [data-act="loc"]'); await s.waitForSelector("#d-loc[open]");
  await s.click('#lf-places button:has-text("Piazza Duomo 20, Milano")'); // one tap checks in
  await s.waitForSelector("#d-loc", hidden); await synced(s);
  ok("one tap on the saved place checks in", (await s.textContent(".me-quick")).includes("Piazza Duomo 20, Milano"));

  await a.goto(ADMIN + "/#calendar"); await a.reload(); await a.waitForSelector('[data-view="calendar"]:not([hidden])'); await synced(a); await a.waitForTimeout(800);
  ok("desktop opens on the week time grid", (await a.locator(".tg-head").count()) === 7 && (await a.getAttribute('#cal-seg [data-cv="week"]', "aria-pressed")) === "true");
  // Tap a free hour (17:00) in today's column to book.
  const top = await a.evaluate(() => Number(document.querySelector(".tg-axis span").textContent.slice(0, 2)));
  await a.click(".tg-col.today", { position: { x: 30, y: (17 - top) * 48 + 8 } }); await a.waitForSelector("#d-jobform[open]");
  const today = await a.evaluate(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; });
  ok("tapping a free hour starts a booking there", (await a.inputValue("#jf-date")) === today && (await a.inputValue("#jf-call")) === "17:00", [await a.inputValue("#jf-date"), await a.inputValue("#jf-call")]);
  await a.fill("#jf-client", "Maison Verdi"); await a.fill("#jf-name", "Campagna inverno"); await a.fill("#jf-loc", "Studio Tortona 27");
  await a.fill("#jf-call", "16:00"); await a.fill("#jf-wrap", "19:30");
  await a.check(`#jf-people input[value="${ids["Luca Bianchi"]}"]`);
  await a.click('#d-jobform [type="submit"]'); await a.waitForSelector("#d-jobform", hidden); await a.waitForTimeout(1500);
  const job = a.locator('.tg-col.today .ev.k-job:has-text("Campagna inverno")');
  const jobTxt = await job.textContent().catch(() => "");
  ok("week: job block with time, crew and place", jobTxt.includes("16:00–19:30") && jobTxt.includes("Luca") && jobTxt.includes("Studio Tortona 27"), jobTxt);
  const box = await job.boundingBox();
  ok("week: block height matches 3.5 hours", !!box && Math.abs(box.height - 3.5 * 48) < 6, box && box.height);
  ok("week: Martina's logged hours are a block", (await a.locator('.tg-col.today .ev.k-shift:has-text("07:00–15:30")').count()) === 1);
  ok("week: reported position shown for the day", (await a.locator('.tg-all.today .ev.k-here:has-text("Piazza Duomo 20")').count()) === 1);
  await a.screenshot({ path: OUT + "/08-office-calendar-week.png", fullPage: true });
  await a.click('#cal-seg [data-cv="day"]'); await a.waitForTimeout(300);
  const heads = await a.$$eval(".tg-head", (els) => els.map((e) => e.textContent));
  ok("day: one column per person, with where they are", heads.length === 2 && heads.some((h) => h.includes("Martina") && h.includes("Piazza Duomo 20")), heads);
  ok("day: Luca's column has his booking", (await a.locator(`.tg-col[data-pid="${ids["Luca Bianchi"]}"] .ev.k-job`).count()) === 1);
  ok("day: Martina's column has her hours and a position pin", (await a.locator(`.tg-col[data-pid="${ids["Martina Rossi"]}"] .ev.k-shift`).count()) === 1 && (await a.locator(`.tg-col[data-pid="${ids["Martina Rossi"]}"] .tg-pin`).count()) >= 1);
  await a.screenshot({ path: OUT + "/09-office-calendar-day.png", fullPage: true });
  await a.click('#cal-seg [data-cv="month"]'); await a.waitForTimeout(300);
  ok("month: today shows both people", (await a.locator(".cal-mday.today .ml").count()) === 2);
  await a.screenshot({ path: OUT + "/10-office-calendar-month.png", fullPage: true });
  await a.click('[data-cal="next"]'); await a.click('[data-cal="today"]');
  ok("month: back to today", (await a.locator(".cal-mday.today").count()) === 1);
  await a.click('#cal-seg [data-cv="list"]'); await a.waitForTimeout(300);
  ok("jobs list still there", (await a.locator('.jcard:has-text("Campagna inverno")').count()) === 1);

  await s.goto(TEAM + "/#calendar"); await s.reload(); await s.waitForSelector('[data-view="calendar"]:not([hidden])'); await s.waitForTimeout(1500);
  ok("phone opens on the day view, staff sees one column", (await s.locator(".tg-head").count()) === 1 && (await s.textContent(".tg-head")).includes("Martina"));
  await s.screenshot({ path: OUT + "/11-team-calendar-day.png", fullPage: true });
  await s.click('#cal-seg [data-cv="week"]'); await s.waitForTimeout(300);
  ok("staff week shows only her own things", !(await s.textContent("#cal")).includes("Luca") && (await s.locator(".tg-col.today .ev.k-shift").count()) >= 1);
  ok("phone week view has no sideways page scroll", (await s.evaluate(() => document.documentElement.scrollWidth)) <= 390);
  await s.screenshot({ path: OUT + "/12-team-calendar-week.png", fullPage: true });
  await s.click('#cal-seg [data-cv="month"]'); await s.waitForTimeout(300);
  ok("phone month view has no sideways page scroll", (await s.evaluate(() => document.documentElement.scrollWidth)) <= 390);
  const mob = await (await b.newContext({ ...phone, storageState: await ac.storageState() })).newPage(); watch(mob, "admin-phone");
  await mob.goto(ADMIN + "/#calendar"); await mob.waitForSelector('[data-view="calendar"]:not([hidden])'); await mob.waitForTimeout(1500);
  ok("office calendar on a phone: no sideways page scroll", (await mob.evaluate(() => document.documentElement.scrollWidth)) <= 390);
  await mob.screenshot({ path: OUT + "/13-office-calendar-phone.png", fullPage: true });
});

// ---------- Settling a job: client paid us, we paid the people, archive ----------
await step("settling", async () => {
  const card = '.jcard:has-text("Campagna inverno")';
  await a.goto(ADMIN + "/#calendar"); await a.waitForSelector('[data-view="calendar"]:not([hidden])');
  await a.click('#cal-seg [data-cv="list"]'); await a.click('#job-seg [data-jv="list"]'); await a.click(card); await a.waitForSelector("#d-job[open]");
  ok("new job: nothing to archive yet", (await a.locator('[data-act="job-archive"]').count()) === 0 && (await a.textContent(".settle-foot")).includes("manca"), await a.textContent(".settle-foot"));
  await a.click('#d-job [data-act="job-log"]'); await a.waitForSelector("#d-shift[open]"); await a.fill("#sf-hours", "3");
  await a.click('#d-shift [type="submit"]'); await a.waitForSelector("#d-shift", hidden); await a.waitForTimeout(600);
  const row = '.settle-people li:has-text("Luca")';
  ok("Luca is owed 3 h × €38 for this job", (await a.textContent(row)).includes("Da pagare") && (await a.textContent(row)).includes("114,00"), await a.textContent(row));
  ok("…waiting for the customer, no fattura yet", (await a.textContent(row)).includes("il cliente non ha ancora pagato") && (await a.textContent(row)).includes("Fattura non ricevuta"), await a.textContent(row));
  await a.click(`${row} [data-act="job-fattura"]`); await a.waitForTimeout(500);
  ok("office ticks Luca's fattura as received", (await a.textContent(row)).includes("Fattura ricevuta") && (await a.textContent(".settle-h:has-text('Fatture')")).includes("tutte le fatture ricevute"), await a.textContent(row));
  { // Pagamenti in a second tab of the same browser (same device data), so this job stays open here.
    await synced(a); const pp = await a.context().newPage(); await pp.setViewportSize({ width: 1280, height: 900 });
    await pp.goto(ADMIN + "/#payments"); await pp.waitForSelector('[data-view="payments"]:not([hidden])'); await pp.waitForTimeout(800);
    ok("Pagamenti lists Luca as waiting for the customer", (await pp.textContent('.topay-g:has-text("In attesa del cliente")')).includes("Luca Bianchi"), await pp.textContent(".topay").catch(() => "no Da pagare section"));
    await pp.screenshot({ path: OUT + "/13b-da-pagare.png", fullPage: true }); await pp.close();
  }
  await a.click(`${row} [data-act="job-pay"]`); await a.waitForSelector("#d-pay[open]");
  ok("payment form is for this job and this amount", (await a.$eval("#yf-job", (e) => e.selectedOptions[0].textContent)).includes("Campagna inverno") && (await a.inputValue("#yf-amount")) === "114.00", await a.inputValue("#yf-amount"));
  await a.click('#d-pay [type="submit"]'); await a.waitForSelector("#d-pay", hidden); await a.waitForTimeout(800);
  ok("after paying, Luca is paid for this job", (await a.textContent(row)).includes("Pagato") && (await a.locator(`${row} [data-act="job-pay"]`).count()) === 0, await a.textContent(row));
  ok("crew paid but client not: still can't archive", (await a.locator('[data-act="job-archive"]').count()) === 0 && (await a.textContent(".settle-foot")).includes("cliente"));
  await a.click('.settle [data-act="job-inv"][data-v="paid"]'); await confirmPaid(); await a.waitForTimeout(600);
  ok("client paid + crew paid: settled", (await a.textContent(".settle-foot")).includes("Tutto saldato"));
  await a.screenshot({ path: OUT + "/14-job-settled.png" });
  await a.click('[data-act="job-archive"]'); await a.waitForSelector("#d-job", hidden); await a.waitForTimeout(600);
  ok("archived job leaves the bookings list", (await a.locator(card).count()) === 0);
  await a.click('#job-seg [data-jv="archive"]'); await a.waitForTimeout(300);
  ok("…and is in the archive", (await a.locator(card).count()) === 1 && (await a.textContent('#job-seg [data-jv="archive"]')).includes("1"));
  await a.screenshot({ path: OUT + "/15-archive.png" });
  await a.click(card); await a.waitForSelector("#d-job[open]");
  ok("archived job keeps its record", (await a.textContent(".settle")).includes("Archiviato il") && (await a.textContent(row)).includes("Pagato"));
  await a.click('[data-act="job-unarchive"]'); await a.waitForTimeout(600); await a.keyboard.press("Escape");
  await a.click('#job-seg [data-jv="list"]'); await a.waitForTimeout(300);
  ok("restoring brings it back", (await a.locator(card).count()) === 1);
  await synced(a); await s.waitForTimeout(500);
  const sj = await s.evaluate(async () => (await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records.filter((r) => r.c === "jobs").map((r) => Object.keys(r.data)));
  ok("staff get no payment status of jobs", sj.length > 0 && sj.every((k) => !k.includes("invoiceStatus") && !k.includes("crewPaid") && !k.includes("crewInvoice") && !k.includes("clientPaidAt")), sj[0]);
});

// ---------- Sign-up, customers and their requests ----------
await step("sign-up and customers", async () => {
  const sync403 = (pg) => pg.evaluate(async () => (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).status);
  const signup = async (kind, name, user, extra) => {
    const pg = await (await b.newContext(phone)).newPage(); watch(pg, user);
    await pg.goto(TEAM); await pg.waitForSelector("#login-form:not([hidden])");
    await pg.click("#go-signup");
    await pg.fill("#sg-name", name); await pg.fill("#sg-user", user); await pg.fill("#sg-pass", "password-123"); await pg.fill("#sg-phone", "+39 333 000 1111");
    await extra(pg); await pg.click("#sg-btn"); await pg.waitForSelector("#portal:not([hidden])"); await pg.waitForTimeout(800);
    return pg;
  };
  const main = (pg) => pg.textContent("#pt-main");
  const again = async (pg) => { await pg.reload(); await pg.waitForSelector("#portal:not([hidden])"); await pg.waitForTimeout(1200); };

  // Customers don't sign up: the form is for the team only and the server refuses it.
  const probe = await (await b.newContext()).newPage(); await probe.goto(TEAM); await probe.waitForSelector("#login-form:not([hidden])"); await probe.click("#go-signup");
  ok("sign-up has no customer option", (await probe.locator('[data-kind="client"], #sg-company').count()) === 0 && (await probe.textContent("#signup-form")).includes("modelli/e e tecnici"));
  const refused = await probe.evaluate(async () => (await fetch("api/signup", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: JSON.stringify({ kind: "client", name: "Carla Verdi", company: "Maison Verdi", username: "carla.probe", password: "password-123" }) })).status);
  ok("server refuses a customer sign-up", refused === 403, refused);
  await probe.context().close();
  // The office makes the customer's login instead.
  await a.goto(ADMIN + "/#settings"); await a.waitForSelector('[data-view="settings"]:not([hidden])');
  const made = await a.evaluate(async () => (await fetch("api/users", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: JSON.stringify({ name: "Carla Verdi", username: "carla@maisonverdi.it", password: "password-123", role: "client", company: "Maison Verdi" }) })).status);
  ok("office creates the customer's account", made === 200, made);
  const cp = await (await b.newContext(phone)).newPage(); watch(cp, "carla");
  await cp.goto(TEAM); await cp.waitForSelector("#login-form:not([hidden])");
  await cp.fill("#li-user", "carla@maisonverdi.it"); await cp.fill("#li-pass", "password-123"); await cp.click("#li-btn"); await cp.waitForSelector("#portal:not([hidden])"); await cp.waitForTimeout(800);
  ok("customer signs in to their own area", (await main(cp)).includes("Richiedi persone"));
  ok("customer made by the office sees the company's jobs", (await main(cp)).includes("Campagna inverno"));
  ok("customer has no access to the ledger", (await sync403(cp)) === 403);
  await cp.click("#pt-new"); await cp.waitForSelector("#d-request[open]");
  await cp.fill("#rq-title", "Shooting primavera"); await cp.fill("#rq-loc", "Via Tortona 27, Milano"); await cp.fill("#rq-call", "09:00"); await cp.fill("#rq-techs", "1");
  await cp.click('#d-request [type="submit"]'); await cp.waitForSelector("#d-request", hidden); await cp.waitForTimeout(800);
  ok("request is listed as sent", (await main(cp)).includes("Shooting primavera") && (await main(cp)).includes("Inviata"));
  await cp.screenshot({ path: OUT + "/16-customer-request.png", fullPage: true });

  await a.goto(ADMIN + "/#calendar"); await a.reload(); await a.waitForSelector('[data-view="calendar"]:not([hidden])'); await synced(a); await a.waitForTimeout(800);
  ok("office gets a badge for the new request", (await a.textContent("#nav-req")) === "1");
  await a.click('#cal-seg [data-cv="list"]'); await a.click('#job-seg [data-jv="requests"]'); await a.waitForTimeout(300);
  ok("office sees the request with who asked", (await a.textContent("#jobs")).includes("Shooting primavera") && (await a.textContent("#jobs")).includes("Carla Verdi"));
  await a.screenshot({ path: OUT + "/17-office-requests.png" });
  await a.click('[data-act="req-accept"]'); await a.waitForSelector("#d-jobform[open]");
  ok("job form is filled from the request", (await a.inputValue("#jf-client")) === "Maison Verdi" && (await a.inputValue("#jf-name")) === "Shooting primavera" && (await a.inputValue("#jf-call")) === "09:00");
  await a.check(`#jf-people input[value="${ids["Luca Bianchi"]}"]`); await a.check(`#jf-people input[value="${ids["Martina Rossi"]}"]`);
  await a.click('#d-jobform [type="submit"]'); await a.waitForSelector("#d-jobform", hidden); await synced(a); await a.waitForTimeout(600);
  ok("request is now accepted on the office side", (await a.textContent("#jobs")).includes("Accettata") && (await a.locator('[data-act="req-accept"]').count()) === 0);
  await again(cp);
  ok("customer sees the people sent", (await main(cp)).includes("Luca Bianchi") && (await main(cp)).includes("Martina Rossi") && (await main(cp)).includes("Tecnico"));
  ok("customer sees it is not paid yet", (await main(cp)).includes("Non ancora fatturato"));
  ok("customer gets no rates or hours", !(await cp.evaluate(async () => JSON.stringify(await (await fetch("api/client/overview")).json()))).match(/"rate"|dayRate|"hours"|crewPaid|clientRate|modelPay/));

  await a.click('#job-seg [data-jv="list"]'); await a.waitForTimeout(300); await a.click('.jcard:has-text("Shooting primavera")'); await a.waitForSelector("#d-job[open]");
  await a.click('.settle [data-act="job-inv"][data-v="paid"]'); await confirmPaid(); await a.waitForTimeout(500); await a.keyboard.press("Escape"); await synced(a);
  await again(cp);
  ok("office marks the customer's payment: customer sees paid", (await main(cp)).includes("Pagato"));

  await a.goto(ADMIN + "/#settings"); await a.reload(); await a.waitForSelector('[data-view="settings"]:not([hidden])'); await a.waitForTimeout(800);
  await cp.screenshot({ path: OUT + "/18-customer-jobs.png", fullPage: true });

  const sp = await signup("staff", "Nadia Colombo", "nadia.colombo", (pg) => pg.selectOption("#sg-wants", "technician"));
  ok("new staff sign-up waits for approval", (await main(sp)).includes("Iscrizione ricevuta") && (await sync403(sp)) === 403);
  await a.reload(); await a.waitForSelector('[data-act="approve-signup"]');
  await a.click('[data-act="approve-signup"]'); await a.waitForSelector('.acct:has(.nm:has-text("Nadia Colombo")) select[data-link]', { timeout: 15000 });
  ok("approving adds them to the team and links the login", (await a.$eval('.acct:has(.nm:has-text("Nadia Colombo")) select[data-link]', (e) => e.selectedOptions[0].textContent)) === "Nadia Colombo");
  await sp.click("#pt-check"); await sp.waitForSelector("#app:not([hidden])"); await sp.waitForTimeout(1500);
  ok("approved staff gets their own page", (await sp.textContent('[data-view="me"]')).includes("NADIA COLOMBO") || (await sp.textContent('[data-view="me"]')).includes("Nadia Colombo"));
  const sr = await sp.evaluate(async () => (await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records.filter((r) => r.c === "requests" && !r.data.deleted).length);
  ok("staff never receive customer requests", sr === 0, sr);
});

await step("new model from the job form", async () => {
  await a.goto(ADMIN + "/#calendar"); await a.waitForSelector('[data-view="calendar"]:not([hidden])'); await a.click('[data-view="calendar"] [data-act="job-add"]'); await a.waitForSelector("#d-jobform[open]");
  const n0 = await a.locator("#jf-people input").count();
  await a.fill("#jf-client", "Cliente prova"); await a.check(`#jf-people input[value="${ids["Luca Bianchi"]}"]`);
  await a.fill("#jf-new", "Sara Nuova"); await a.click('#d-jobform [type="submit"]');
  ok("a typed name not yet added isn't lost on save", await a.isVisible("#d-jobform") && (await a.textContent("#jf-err")).includes("Sara Nuova"));
  await a.press("#jf-new", "Enter"); await a.waitForSelector('#jf-pay .payrow:has-text("Sara Nuova")');
  ok("new model is added and booked, the rest of the form is kept", (await a.locator("#jf-people input").count()) === n0 + 1 && (await a.locator("#jf-people input:checked").count()) === 2 && (await a.inputValue("#jf-client")) === "Cliente prova");
  ok("cursor moves to the new model's fee", await a.evaluate(() => !!document.activeElement.dataset.pay));
  await a.keyboard.type("321"); await a.fill("#jf-new", " sara  NUOVA "); await a.click("#jf-new-add"); await a.waitForTimeout(400);
  ok("same name again makes no double and keeps the fee", (await a.locator("#jf-people input").count()) === n0 + 1 && (await a.inputValue("#jf-pay input")) === "321");
  await a.locator("#jf-new").scrollIntoViewIfNeeded(); await a.screenshot({ path: OUT + "/19-job-new-model.png" });
  const vp = a.viewportSize(); await a.setViewportSize({ width: 375, height: 760 }); await a.locator("#jf-new").scrollIntoViewIfNeeded(); await a.screenshot({ path: OUT + "/19b-job-new-model-phone.png" }); await a.setViewportSize(vp);
  await a.click('#d-jobform [type="submit"]'); await a.waitForSelector("#d-jobform", hidden); await synced(a); await a.waitForTimeout(800);
  const rs = await a.evaluate(async () => (await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records);
  const p = rs.find((r) => r.c === "people" && r.data.name === "Sara Nuova"), j = rs.find((r) => r.c === "jobs" && r.data.client === "Cliente prova");
  ok("server has the model, booked with the fee", p?.data.role === "model" && j?.data.people.includes(p.id) && j.data.modelPay[p.id] === 321, j?.data);
});

await step("job notes on the calendar and in Lavori", async () => {
  const NOTE = "Portare i tacchi neri\nChiedere di Giulia";
  await a.goto(ADMIN + "/#calendar"); await a.waitForSelector('[data-view="calendar"]:not([hidden])');
  await a.click('#cal-seg [data-cv="list"]'); await a.waitForTimeout(300);
  await a.click('.jcard:has-text("Campagna inverno")'); await a.waitForSelector("#d-job[open]");
  await a.click('#d-job [data-act="job-edit"]'); await a.waitForSelector("#d-jobform[open]");
  await a.fill("#jf-notes", NOTE); await a.click('#d-jobform [type="submit"]'); await a.waitForSelector("#d-jobform", hidden);
  if (await a.isVisible("#d-job")) await a.keyboard.press("Escape");
  await a.waitForTimeout(300);
  ok("notes switch is on by default", await a.isChecked('[data-view="calendar"] .notes-on'));
  ok("job board shows the notes", (await a.textContent('.jcard:has-text("Campagna inverno") .jnote')).includes("tacchi neri"));
  await a.click('#cal-seg [data-cv="week"]'); await a.waitForTimeout(400);
  ok("calendar block shows the notes", (await a.locator('.ev:has-text("Campagna inverno") .ev-notes').first().textContent()).includes("tacchi neri"));
  await a.locator('.ev:has-text("Campagna inverno")').first().scrollIntoViewIfNeeded(); await a.screenshot({ path: OUT + "/20-calendar-notes.png" });
  await a.click('#cal-seg [data-cv="month"]'); await a.waitForTimeout(400);
  ok("month view: the day's list shows the notes", (await a.locator('.cal-agenda .jnote').first().textContent()).includes("tacchi neri"));
  await a.goto(ADMIN + "/#jobs"); await a.waitForSelector('[data-view="jobs"]:not([hidden])'); await a.waitForTimeout(300);
  ok("Lavori shows the notes, switch remembered", await a.isChecked('[data-view="jobs"] .notes-on') && (await a.textContent('#lv tr:has-text("Campagna inverno") .jnote')).includes("Giulia"));
  await a.screenshot({ path: OUT + "/20b-lavori-notes.png" });
  await a.uncheck('[data-view="jobs"] .notes-on'); await a.waitForTimeout(300);
  ok("switch off hides them again", (await a.locator("#lv .jnote").count()) === 0);
  await a.check('[data-view="jobs"] .notes-on');
  const vp = a.viewportSize(); await a.setViewportSize({ width: 375, height: 760 }); await a.goto(ADMIN + "/#calendar"); await a.waitForTimeout(500); await a.click('#cal-seg [data-cv="day"]'); await a.waitForTimeout(400); await a.screenshot({ path: OUT + "/20c-calendar-notes-phone.png" }); await a.locator('.ev:has-text("Campagna inverno")').first().scrollIntoViewIfNeeded(); await a.screenshot({ path: OUT + "/20d-calendar-notes-phone-block.png" }); await a.setViewportSize(vp);
});

await step("payment details and payment notes", async () => {
  const IBAN = "IT60X0542811101000000123456";
  const recs = (pg) => pg.evaluate(async () => (await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records);
  // The model fills in her own, from her page.
  await s.goto(TEAM + "/#me"); await s.waitForSelector('[data-view="me"]:not([hidden])'); await s.waitForTimeout(800);
  await s.click('.me-coords [data-act="coords"]'); await s.waitForSelector("#d-coords[open]");
  await s.fill("#co-holder", "Martina Rossi"); await s.fill("#co-iban", "IT60 X054 2811 1010 0000 0123 457"); await s.click('#d-coords [type="submit"]');
  ok("a mistyped IBAN is caught", (await s.textContent("#co-err")).includes("IBAN non è valido"));
  await s.fill("#co-iban", "it60 x054 2811 1010 0000 0123 456"); await s.fill("#co-other", "PayPal martina@example.test");
  await s.click('#d-coords [type="submit"]'); await s.waitForSelector("#d-coords", hidden); await synced(s); await s.waitForTimeout(500);
  ok("model sees her details on her page", (await s.textContent(".me-coords")).includes("IT60 X054 2811 1010 0000 0123 456"));
  await s.screenshot({ path: OUT + "/21-mypage-coords.png" });
  const mid = ids["Martina Rossi"], lid = ids["Luca Bianchi"];
  ok("server keeps her details", (await recs(a)).find((r) => r.id === mid)?.data.iban === IBAN);
  // She can't change anyone else's.
  const luca = (await recs(s)).find((r) => r.id === lid);
  await s.evaluate(async (r) => { await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: JSON.stringify({ since: 1e15, changes: [{ c: "people", id: r.id, data: { ...r.data, iban: "XX00HACK", payOther: "pay me", updatedAt: Date.now() } }] }) }); }, luca);
  ok("a model can't set someone else's payment details", !(await recs(a)).find((r) => r.id === lid)?.data.payOther);
  // The office sets Luca's; Martina never receives them.
  await a.goto(ADMIN + "/#team"); await a.waitForSelector('[data-view="team"]:not([hidden])'); await a.waitForTimeout(500);
  await a.evaluate((id) => document.querySelector(`[data-act="detail"][data-id="${id}"]`).click(), lid); await a.waitForSelector("#d-detail[open]");
  await a.click('#dt-body [data-act="coords"]'); await a.waitForSelector("#d-coords[open]");
  await a.fill("#co-other", "Pagare a Studio Luci Srl"); await a.click('#d-coords [type="submit"]'); await a.waitForSelector("#d-coords", hidden);
  ok("office edits anyone's details from their card", (await a.textContent("#dt-body")).includes("Studio Luci Srl"));
  await a.keyboard.press("Escape"); await synced(a);
  await s.reload(); await s.waitForSelector("#app:not([hidden])"); await synced(s); await s.waitForTimeout(500);
  const lr = (await recs(s)).find((r) => r.id === lid);
  ok("colleagues never get someone's payment details", lr && !("payOther" in lr.data) && !("iban" in lr.data), lr?.data);
  // Payment note on a job, from the quick pay editor; shown when paying.
  await a.goto(ADMIN + "/#jobs"); await a.waitForSelector('[data-view="jobs"]:not([hidden])'); await a.waitForTimeout(400);
  await a.click('#lv tr:has-text("Futuro QA") [data-act="job-fees"]'); await a.waitForSelector("#d-fees[open]");
  await a.fill("#fe-paynote", "Il cliente paga Martina direttamente"); await a.click('#d-fees [type="submit"]'); await a.waitForSelector("#d-fees", hidden); await a.waitForTimeout(300);
  ok("payment note shows in Lavori, without the switch", (await a.textContent('#lv tr:has-text("Futuro QA") .paynote')).includes("direttamente"));
  await a.screenshot({ path: OUT + "/21b-lavori-paynote.png" });
  await a.goto(ADMIN + "/#payments"); await a.waitForSelector('[data-view="payments"]:not([hidden])'); await a.waitForTimeout(300);
  const jf = (await recs(a)).find((r) => r.c === "jobs" && r.data.title === "Futuro QA");
  await a.evaluate(([pid, jid]) => { const b = document.createElement("button"); b.dataset.act = "job-pay"; b.dataset.id = jid; b.dataset.person = pid; document.body.append(b); b.click(); b.remove(); }, [mid, jf.id]);
  await a.waitForSelector("#d-pay[open]"); await a.waitForTimeout(300);
  ok("paying shows where to send it and the job's payment note", (await a.textContent("#yf-coords")).includes("IT60 X054") && (await a.textContent("#yf-jobnote")).includes("direttamente"), [await a.textContent("#yf-coords"), await a.textContent("#yf-jobnote")]);
  await a.screenshot({ path: OUT + "/21c-pay-coords.png" });
  await a.keyboard.press("Escape"); await synced(a);
  await s.reload(); await s.waitForSelector("#app:not([hidden])"); await synced(s);
  const sj = (await recs(s)).find((r) => r.id === jf.id);
  ok("staff never get the payment note", sj && !("payNote" in sj.data), sj?.data);
});

await step("payment details in the person form", async () => {
  const recs = () => a.evaluate(async () => (await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records);
  await a.goto(ADMIN + "/#team"); await a.waitForSelector('[data-view="team"]:not([hidden])');
  await a.click('.view-actions [data-act="add-person"]'); await a.waitForSelector("#d-person[open]");
  await a.fill("#pf-name", "Elena Conti"); await a.selectOption("#pf-role", "model");
  await a.fill("#pf-holder", "Elena Conti"); await a.fill("#pf-iban", "IT60 X054 2811 1010 0000 0123 450"); await a.click('#d-person [type="submit"]');
  ok("person form catches a wrong IBAN", (await a.textContent("#pf-err")).includes("IBAN non è valido"));
  await a.fill("#pf-iban", "IT60 X054 2811 1010 0000 0123 456"); await a.fill("#pf-other", "Oppure Satispay");
  await a.locator("#pf-coords").scrollIntoViewIfNeeded(); await a.screenshot({ path: OUT + "/22-person-form-coords.png" });
  await a.click('#d-person [type="submit"]'); await a.waitForSelector("#d-person", hidden); await synced(a); await a.waitForTimeout(400);
  let e = (await recs()).find((r) => r.c === "people" && r.data.name === "Elena Conti");
  ok("new model saved with payment details", e?.data.iban === "IT60X0542811101000000123456" && e.data.payOther === "Oppure Satispay" && e.data.payHolder === "Elena Conti", e?.data);
  // Editing: details are filled in, and changes are kept.
  await a.evaluate((id) => document.querySelector(`[data-act="edit-person"][data-id="${id}"]`)?.click(), e.id);
  if (!(await a.isVisible("#d-person"))) { await a.evaluate((id) => document.querySelector(`[data-act="detail"][data-id="${id}"]`).click(), e.id); await a.waitForSelector("#d-detail[open]"); await a.click('#d-detail [data-act="edit-person"]'); }
  await a.waitForSelector("#d-person[open]");
  ok("editing shows the saved details", (await a.inputValue("#pf-iban")) === "IT60 X054 2811 1010 0000 0123 456" && (await a.inputValue("#pf-holder")) === "Elena Conti");
  await a.fill("#pf-iban", ""); await a.fill("#pf-other", "Pagare all'agenzia Nova"); await a.click('#d-person [type="submit"]'); await a.waitForSelector("#d-person", hidden); await synced(a); await a.waitForTimeout(400);
  e = (await recs()).find((r) => r.id === e.id);
  ok("edited details are saved", e.data.iban === "" && e.data.payOther === "Pagare all'agenzia Nova", e.data);
});

await step("client payments and the weekly email", async () => {
  const post = (pg, changes) => pg.evaluate(async (ch) => (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: JSON.stringify({ since: 1e15, changes: ch }) })).json(), changes);
  const recs = (pg) => pg.evaluate(async () => (await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records);
  const day = (off) => { const d = new Date(); d.setDate(d.getDate() + off); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const now = Date.now();
  await post(a, [
    { c: "jobs", id: "qa-sb-1", data: { id: "qa-sb-1", client: "Studio Bianco", title: "Catalogo estate", date: day(-20), people: [], billing: "flat", fee: 400, invoiceStatus: "invoiced", updatedAt: now } },
    { c: "jobs", id: "qa-sb-2", data: { id: "qa-sb-2", client: "Studio Bianco", title: "Sfilata autunno", date: day(-9), people: [], billing: "flat", fee: 600, invoiceStatus: "not invoiced", updatedAt: now } },
    { c: "jobs", id: "qa-ro-1", data: { id: "qa-ro-1", client: "Rossi Moda", title: "Lookbook gennaio", date: day(-12), people: [], billing: "flat", fee: 750, invoiceStatus: "invoiced", updatedAt: now } },
  ]);
  await a.goto(ADMIN + "/#agency"); await a.reload(); await a.waitForSelector('[data-view="agency"]:not([hidden])'); await synced(a); await a.waitForTimeout(600);
  const card = '.client:has(h3:text-is("Studio Bianco"))';
  ok("a client owing several jobs gets one button for all", (await a.textContent(`${card} [data-act="client-paid-all"]`)).includes("(2)"));
  await a.locator(card).scrollIntoViewIfNeeded(); await a.locator(card).screenshot({ path: OUT + "/23a-client-card.png" });
  await a.click(`${card} [data-act="client-paid-all"]`); await a.waitForSelector("#d-kpaid[open]");
  ok("the dialog lists both jobs, ticked, with the total", (await a.locator("#kp-jobs input:checked").count()) === 2 && (await a.textContent("#kp-total")).replace(/\s/g, "").includes("1000,00"), await a.textContent("#kp-total"));
  await a.fill("#kp-date", day(3)); await a.click('#d-kpaid [type="submit"]');
  ok("a payment date in the future is refused", (await a.textContent("#kp-err")).includes("futuro"));
  await a.fill("#kp-date", day(-1)); await a.selectOption("#kp-method", "Cash"); await a.fill("#kp-note", "Rif. 4471");
  await a.screenshot({ path: OUT + "/23-client-paid.png" });
  await a.click('#d-kpaid [type="submit"]'); await a.waitForSelector("#d-kpaid", hidden); await synced(a); await a.waitForTimeout(400);
  const sb = (await recs(a)).filter((r) => r.id.startsWith("qa-sb-"));
  ok("both jobs are paid, with date, method and note", sb.length === 2 && sb.every((r) => r.data.invoiceStatus === "paid" && r.data.clientPaidAt === day(-1) && r.data.clientPayMethod === "Cash" && r.data.clientPayNote === "Rif. 4471"), sb.map((r) => r.data));
  await a.evaluate(() => { const b = document.createElement("button"); b.dataset.act = "job-open"; b.dataset.id = "qa-sb-1"; document.body.append(b); b.click(); b.remove(); }); await a.waitForSelector("#d-job[open]");
  ok("the job says how it was paid", (await a.textContent(".settle")).includes("contanti · Rif. 4471"), await a.textContent(".settle-h p"));
  await a.keyboard.press("Escape");
  await s.reload(); await s.waitForSelector("#app:not([hidden])"); await synced(s);
  const sj = (await recs(s)).find((r) => r.id === "qa-sb-1");
  ok("staff never get how a client paid", sj && !("clientPayMethod" in sj.data) && !("clientPayNote" in sj.data), sj?.data);

  // Weekly email: set it up in Impostazioni, send a test, then let the schedule send it.
  await a.goto(ADMIN + "/#settings"); await a.waitForSelector("#rem-panel #rem-to"); await a.waitForTimeout(300);
  ok("settings show the mail account the server sends from", (await a.textContent("#rem-panel")).includes("ufficio@example.test"));
  await a.check("#rem-on"); await a.fill("#rem-to", "ufficio@example.test, non-una-email"); await a.click("#rem-save"); await a.waitForTimeout(400);
  ok("a wrong address is refused", (await a.textContent("#rem-err")).includes("non-una-email"));
  const wd = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Rome", weekday: "short" }).format(new Date())) + 1;
  const notToday = String((wd % 7) + 1); // not today, or it would go out as soon as it's saved
  await a.fill("#rem-to", "Ufficio@Example.test, socio@example.test"); await a.selectOption("#rem-day", notToday); await a.selectOption("#rem-hour", "9");
  await a.click("#rem-save"); await a.waitForTimeout(500);
  await a.reload(); await a.waitForSelector("#rem-panel #rem-to"); await a.waitForTimeout(600);
  ok("the settings are kept", (await a.inputValue("#rem-to")) === "ufficio@example.test, socio@example.test" && await a.isChecked("#rem-on") && (await a.inputValue("#rem-day")) === notToday && (await a.inputValue("#rem-hour")) === "9");
  await a.locator("#rem-panel").scrollIntoViewIfNeeded(); await a.screenshot({ path: OUT + "/23b-reminder-settings.png" });
  const n0 = mails.length;
  await a.click("#rem-test"); await a.waitForFunction((n) => !document.querySelector("#rem-test").disabled && document.querySelector("#rem-test").textContent.includes("prova"), n0); await a.waitForTimeout(300);
  const m = mails[n0], body = m ? mailText(m) : "";
  ok("test email goes to both addresses, signed in to the mail account", !!m && m.to.join(",") === "ufficio@example.test,socio@example.test" && m.auth === "\0qa\0qa-pass", m && { to: m.to, auth: m.auth });
  ok("it lists who still owes and who paid this week", body.includes("Rossi Moda") && body.includes("Lookbook gennaio") && body.includes("Pagati negli ultimi 7 giorni") && body.includes("Catalogo estate") && /750,00/.test(body), body.slice(0, 400));
  ok("subject says how much is to collect", /Subject: =\?UTF-8\?B\?/.test(m?.raw || "") || /Subject: Lumia/.test(m?.raw || ""), (m?.raw || "").split("\r\n").find((l) => l.startsWith("Subject")));
  fs.writeFileSync(OUT + "/23c-weekly-email.html", (body.match(/<!doctype html>[\s\S]*<\/html>/) || [""])[0]);
  // The schedule: today, from midnight on → it goes once, not again.
  await a.selectOption("#rem-day", String(wd)); await a.selectOption("#rem-hour", "0"); await a.click("#rem-save"); await a.waitForTimeout(300);
  const n1 = mails.length;
  for (let i = 0; i < 20 && mails.length === n1; i++) await a.waitForTimeout(500);
  await a.waitForTimeout(5000);
  ok("the weekly email goes out on its day, once", mails.length === n1 + 1, mails.length - n1);
  await a.reload(); await a.waitForSelector("#rem-panel #rem-to"); await a.waitForTimeout(500);
  ok("settings show when it was last sent", (await a.textContent("#rem-last")).includes("Ultimo invio"), await a.textContent("#rem-last"));
  const r403 = await s.evaluate(async () => (await fetch("api/reminders")).status);
  ok("staff can't see or change the email settings", r403 === 403, r403);
});

await step("job with the model absent", async () => {
  const row = '#lv tr:has-text("Senza modella QA")';
  await a.goto(ADMIN + "/#jobs"); await a.waitForSelector('[data-view="jobs"]:not([hidden])'); await a.click('[data-view="jobs"] [data-act="job-add"]'); await a.waitForSelector("#d-jobform[open]");
  await a.fill("#jf-client", "Cliente assente"); await a.fill("#jf-name", "Senza modella QA");
  await a.check(`#jf-people input[value="${ids["Martina Rossi"]}"]`); await a.check(`#jf-people input[value="${ids["Luca Bianchi"]}"]`);
  await a.check("#jf-nomodel");
  const offModels = await a.locator("#jf-people .pickp.off input:disabled").count();
  ok("Modella assente unticks and locks the models (technicians stay) and hides the new-model box", offModels > 0 && !(await a.isChecked(`#jf-people input[value="${ids["Martina Rossi"]}"]`)) && await a.isChecked(`#jf-people input[value="${ids["Luca Bianchi"]}"]`) && await a.isHidden("#jf-new-row") && (await a.locator("#jf-pay .payrow").count()) === 0);
  await a.locator("#jf-nomodel").scrollIntoViewIfNeeded(); await a.screenshot({ path: OUT + "/40-job-absent-form.png" });
  await a.click('#d-jobform [type="submit"]'); await a.waitForSelector("#d-jobform", hidden); await synced(a); await a.waitForTimeout(600);
  ok("Lavori shows Modella assente", (await a.textContent(`${row} .pill.absent`)).includes("Modella assente"));
  await a.selectOption("#lv-status", "absent"); await a.waitForTimeout(200);
  ok("filter by Modella assente", (await a.locator("#lv tbody tr").count()) >= 1 && (await a.locator("#lv tbody tr .pill.absent").count()) === (await a.locator("#lv tbody tr").count()));
  await a.screenshot({ path: OUT + "/41-lavori-absent.png" }); await a.selectOption("#lv-status", "");
  const rs = await a.evaluate(async () => (await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records);
  const j = rs.find((r) => r.c === "jobs" && r.data.title === "Senza modella QA");
  ok("server keeps the job with no model", j?.data.noModel === true && j.data.people.length === 1 && j.data.people[0] === ids["Luca Bianchi"], j?.data);
  await a.click(`${row} .comp-name`); await a.waitForSelector("#d-job[open]");
  ok("job page says Modella assente", (await a.locator(".pill.absent:visible").count()) >= 1);
  await a.screenshot({ path: OUT + "/42-job-absent-detail.png" });
  const edit = a.locator('#d-job [data-act="job-edit"]').first();
  if (await edit.count()) {
    await edit.click(); await a.waitForSelector("#d-jobform[open]");
    ok("editing keeps the mark", await a.isChecked("#jf-nomodel"));
    await a.uncheck("#jf-nomodel"); await a.check(`#jf-people input[value="${ids["Martina Rossi"]}"]`);
    await a.click('#d-jobform [type="submit"]'); await a.waitForSelector("#d-jobform", hidden); await synced(a); await a.waitForTimeout(500);
    await a.goto(ADMIN + "/#jobs"); await a.waitForSelector('[data-view="jobs"]:not([hidden])'); await a.waitForTimeout(400);
    ok("booking a model later clears the mark", (await a.locator(`${row} .pill.absent`).count()) === 0 && (await a.textContent(row)).includes("Martina"));
  } else ok("edit button on the job page", false);
});

await step("customer billing data, invoice request and customer email", async () => {
  const post = (pg, changes) => pg.evaluate(async (ch) => (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: JSON.stringify({ since: 1e15, changes: ch }) })).json(), changes);
  const recs = (pg) => pg.evaluate(async () => (await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records);
  const day = (off) => { const d = new Date(); d.setDate(d.getDate() + off); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const now = Date.now(), M = ids["Martina Rossi"];
  const martina = (await recs(a)).find((r) => r.c === "people" && r.id === M).data;
  await post(a, [
    { c: "people", id: M, data: { ...martina, payHolder: "Martina Rossi", iban: "IT60X0542811101000000123456", updatedAt: now } },
    { c: "jobs", id: "qa-vd-1", data: { id: "qa-vd-1", client: "Verdi Srl", title: "Shooting catalogo", date: day(-6), people: [], billing: "flat", fee: 500, invoiceStatus: "not invoiced", updatedAt: now } },
    { c: "jobs", id: "qa-vd-2", data: { id: "qa-vd-2", client: "Verdi Srl", title: "Evento negozio", date: day(-4), people: [M], modelPay: { [M]: 200 }, clientPays: "models", billing: "flat", fee: 100, invoiceStatus: "not invoiced", updatedAt: now } },
    { c: "jobs", id: "qa-vd-3", data: { id: "qa-vd-3", client: "Verdi Srl", title: "Sfilata estate", date: day(-30), people: [], billing: "flat", fee: 900, invoiceStatus: "paid", clientPaidAt: day(-10), clientPayMethod: "Bank transfer", updatedAt: now } },
  ]);
  // Settings: the accountant's address and the agency's bank details.
  await a.goto(ADMIN + "/#settings"); await a.reload(); await a.waitForSelector("#bill-panel #bill-to"); await a.waitForTimeout(400);
  await a.fill("#bill-to", "commercialista@example.test"); await a.fill("#bill-holder", "Agenzia QA");
  await a.fill("#bill-iban", "IT60 X054 2811 1010 0000 0123 499"); await a.click("#bill-save"); await a.waitForTimeout(300);
  ok("a wrong IBAN for the agency is refused", (await a.textContent("#bill-err")).includes("IBAN"));
  await a.fill("#bill-iban", "IT92A0306909606100000063190"); await a.fill("#bill-other", "Causale: numero di fattura"); await a.click("#bill-save"); await a.waitForTimeout(500);
  await a.reload(); await a.waitForSelector("#bill-panel #bill-to"); await a.waitForTimeout(500);
  ok("billing settings are kept", (await a.inputValue("#bill-to")) === "commercialista@example.test" && (await a.inputValue("#bill-iban")).replace(/\s/g, "") === "IT92A0306909606100000063190");
  await a.locator("#bill-panel").scrollIntoViewIfNeeded(); await a.screenshot({ path: OUT + "/50-billing-settings.png" });
  // Agenzia → Verdi Srl: billing data.
  await a.goto(ADMIN + "/#agency"); await a.reload(); await a.waitForSelector('[data-view="agency"]:not([hidden])'); await synced(a); await a.waitForTimeout(600);
  const card = 'article.client:has(h3:text-is("Verdi Srl"))';
  ok("Agenzia offers billing data, invoice and email", (await a.textContent(`${card} .client-acts`)).includes("Aggiungi dati di fatturazione") && (await a.textContent(`${card} [data-act="client-invoice"]`)).includes("(2)"));
  await a.click(`${card} [data-act="client-info"]`); await a.waitForSelector("#d-client[open]");
  ok("company name starts as the client name", (await a.inputValue("#cl-company")) === "Verdi Srl");
  await a.fill("#cl-company", "Verdi S.r.l."); await a.fill("#cl-vat", "1234567890"); await a.click('#d-client [type="submit"]'); await a.waitForTimeout(200);
  ok("a short partita IVA is refused", (await a.textContent("#cl-err")).includes("11 cifre"));
  await a.fill("#cl-vat", "12345678903"); await a.fill("#cl-address", "Via Torino 5"); await a.fill("#cl-city", "Milano"); await a.fill("#cl-zip", "20123"); await a.fill("#cl-province", "mi");
  await a.fill("#cl-sdi", "m5uxcr1"); await a.fill("#cl-email", "Pagamenti@Verdi.example"); await a.fill("#cl-contact", "Anna Verdi");
  await a.screenshot({ path: OUT + "/51-client-data.png" });
  await a.click('#d-client [type="submit"]'); await a.waitForSelector("#d-client", hidden); await synced(a); await a.waitForTimeout(400);
  const cl = (await recs(a)).find((r) => r.c === "clients" && r.data.name === "Verdi Srl");
  ok("billing data saved on the server", cl?.data.vat === "12345678903" && cl.data.sdi === "M5UXCR1" && cl.data.province === "MI" && cl.data.email === "pagamenti@verdi.example".replace("pagamenti@verdi", "Pagamenti@Verdi") || cl?.data.email?.toLowerCase() === "pagamenti@verdi.example", cl?.data);
  // Invoice request.
  await a.click(`${card} [data-act="client-invoice"]`); await a.waitForSelector("#d-invoice[open]"); await a.waitForTimeout(500);
  ok("invoice dialog: both jobs ticked, data complete, goes to the accountant", (await a.locator("#iv-jobs input:checked").count()) === 2 && (await a.textContent("#iv-total")).includes("600") && (await a.textContent("#iv-data")).includes("12345678903") && !(await a.textContent("#iv-data")).includes("Mancano") && (await a.textContent("#iv-to")).includes("commercialista@example.test"));
  await a.fill("#iv-note", "Scadenza 30 giorni"); await a.click("#iv-preview"); await a.waitForTimeout(800);
  const prevTxt = await a.frameLocator("#iv-prev").locator("body").textContent();
  ok("invoice preview shows the data and jobs", prevTxt.includes("Verdi S.r.l.") && prevTxt.includes("Shooting catalogo") && prevTxt.includes("Scadenza 30 giorni"));
  await a.screenshot({ path: OUT + "/52-invoice-dialog.png" });
  const n0 = mails.length;
  await a.click("#iv-send"); await a.waitForSelector("#d-invoice", hidden, { timeout: 15000 }); await synced(a); await a.waitForTimeout(400);
  const im = mails[n0], it = im ? mailText(im) : "";
  ok("invoice request sent to the accountant with the client's data", !!im && im.to.join() === "commercialista@example.test" && it.includes("12345678903") && it.includes("M5UXCR1") && it.includes("Evento negozio") && /600,00/.test(it), im && im.to);
  const jr = (await recs(a)).filter((r) => r.c === "jobs" && ["qa-vd-1", "qa-vd-2"].includes(r.id));
  ok("jobs marked Fatturato and the request remembered", jr.length === 2 && jr.every((r) => r.data.invoiceStatus === "invoiced" && r.data.invoiceAskedAt > 0));
  // Email to the customer.
  await a.click(`${card} [data-act="client-mail"]`); await a.waitForSelector("#d-cmail[open]"); await a.waitForTimeout(500);
  ok("customer email: address filled in, jobs to pay and paid ticked", (await a.inputValue("#cm-to")).toLowerCase() === "pagamenti@verdi.example" && (await a.locator("#cm-owe input:checked").count()) === 2 && (await a.locator("#cm-paid input:checked").count()) === 1 && !(await a.textContent("#cm-warn")));
  await a.fill("#cm-msg", "Ecco il riepilogo di questo mese."); await a.click("#cm-preview"); await a.waitForTimeout(800);
  await a.locator("#cm-prev").scrollIntoViewIfNeeded(); await a.screenshot({ path: OUT + "/53-customer-mail.png" });
  const n1 = mails.length;
  await a.click("#cm-send"); await a.waitForSelector("#d-cmail", hidden, { timeout: 15000 }); await a.waitForTimeout(300);
  const cm = mails[n1], ct = cm ? mailText(cm) : "";
  ok("customer email says what to pay and to whom", !!cm && cm.to.join() === "pagamenti@verdi.example" && ct.includes("Anna Verdi") && ct.includes("IT92A0306909606100000063190") && ct.includes("direttamente a Martina Rossi") && ct.includes("IT60X0542811101000000123456") && /800,00/.test(ct), ct.slice(0, 600));
  ok("and the payments already received", ct.includes("PAGAMENTI GIÀ RICEVUTI") && ct.includes("Sfilata estate") && /900,00/.test(ct));
  fs.writeFileSync(OUT + "/53b-customer-mail.html", (ct.match(/<!doctype html>[\s\S]*<\/html>/) || [""])[0]);
  fs.writeFileSync(OUT + "/52b-invoice-mail.html", (it.match(/<!doctype html>[\s\S]*<\/html>/) || [""])[0]);
  // Staff never see customers' billing data or these settings.
  const st = await s.evaluate(async () => [(await fetch("api/billing")).status, (await (await fetch("api/sync", { method: "POST", headers: { "x-tc": "1", "content-type": "application/json" }, body: '{"since":0,"changes":[]}' })).json()).records.filter((r) => r.c === "clients" && !r.data.deleted).length]);
  ok("staff can't see billing settings or customers' data", st[0] === 403 && st[1] === 0, st);
});

console.log("errors:", errors.length ? errors : "none");
const passed = results.filter((r) => r[0] === "PASS").length;
console.log(`${passed}/${results.length} passed`);
await b.close();
process.exit(passed === results.length && !errors.length ? 0 : 1);
