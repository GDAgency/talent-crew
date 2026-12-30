// Talent & Crew — ledger server.
// Zero dependencies: Node 22+ (node:http + node:sqlite).
// Serves the installable web app from /public and a small JSON API:
//   accounts & sessions, offline-friendly record sync, receipt photo storage.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { cleanJpeg, createPortfolios } from "./portfolio.js";
import { createSite } from "./site.js";
import { createPapers } from "./papers.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, "data"));
const PHOTO_DIR = path.join(DATA_DIR, "photos");
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const SESSION_DAYS = 90;
const MAX_PHOTO_BYTES = 15 * 1024 * 1024;
const PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "application/pdf"]);
const COLLECTIONS = new Set(["people", "shifts", "payments", "receipts", "settings", "jobs", "places", "requests", "clients"]);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// ---------- Two sites, one server ----------
// ADMIN_HOSTS (e.g. adminlumia.rogatski.com) is the office site: admin accounts only.
// CLIENT_HOSTS (e.g. lumia.rogatski.com) is the public site: staff and customer accounts,
// and where both sign up (set SIGNUPS=off to close registration).
// With neither set (running on your own computer) any host serves everyone.
// ADMIN_PATH (e.g. /admin) instead puts the office site under that path of the public site:
// lumia.rogatski.com/admin/. ADMIN_HOSTS then only redirect there, so old links keep working.
const hostList = (v) => String(v || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
const ADMIN_HOSTS = hostList(process.env.ADMIN_HOSTS);
const CLIENT_HOSTS = hostList(process.env.CLIENT_HOSTS);
const ADMIN_PATH = (() => {
  const v = String(process.env.ADMIN_PATH || "").trim().replace(/\/+$/, "");
  if (!v) return "";
  if (!/^\/[a-z0-9_-]+$/i.test(v)) throw new Error("ADMIN_PATH must look like /admin");
  return v.toLowerCase();
})();
const SPLIT_SITES = ADMIN_HOSTS.length > 0 || CLIENT_HOSTS.length > 0 || !!ADMIN_PATH;
// First-run setup can require a one-time code, so nobody who finds the site first can claim it.
const SETUP_CODE = String(process.env.SETUP_CODE || "");
const SIGNUPS = String(process.env.SIGNUPS || "on").toLowerCase() !== "off";
const hostOf = (req) => String(req.headers.host || "").toLowerCase().replace(/:\d+$/, "");
const pathOf = (req) => String(req.url || "/").split("?")[0];
const underAdminPath = (req) => !!ADMIN_PATH && (pathOf(req) === ADMIN_PATH || pathOf(req).startsWith(ADMIN_PATH + "/"));
function siteOf(req) {
  if (!SPLIT_SITES) return "any";
  const host = hostOf(req);
  if (ADMIN_HOSTS.includes(host)) return "admin";
  // With ADMIN_PATH and no CLIENT_HOSTS, any other address is the public site.
  if (CLIENT_HOSTS.includes(host) || (ADMIN_PATH && !CLIENT_HOSTS.length)) return underAdminPath(req) ? "admin" : "client";
  return "unknown";
}
const roleAllowed = (site, role) => site === "any" || (site === "admin" && role === "admin") || (site === "client" && role !== "admin");
const ADMIN_URL = ADMIN_PATH ? (CLIENT_HOSTS[0] ? `https://${CLIENT_HOSTS[0]}` : "") + ADMIN_PATH + "/" : ADMIN_HOSTS[0] ? `https://${ADMIN_HOSTS[0]}` : null;
const CLIENT_URL = CLIENT_HOSTS[0] ? `https://${CLIENT_HOSTS[0]}` : ADMIN_PATH ? "/" : null;
const shortUrl = (u) => String(u || "").replace(/^https:\/\//, "").replace(/\/$/, "");
function wrongSiteMessage(site) {
  return site === "admin"
    ? `Questo è il sito dell'ufficio, per gli amministratori. La squadra accede da ${shortUrl(CLIENT_URL) || "il sito della squadra"}.`
    : `Gli amministratori accedono dal sito dell'ufficio: ${shortUrl(ADMIN_URL) || "il sito dell'ufficio"}.`;
}
// The office site under a path keeps its own sign-in, so one browser can be in both sites.
const cookieFor = (req) => (ADMIN_PATH && underAdminPath(req) ? { name: "tc_admin", path: ADMIN_PATH } : { name: "tc_session", path: "/" });

fs.mkdirSync(PHOTO_DIR, { recursive: true });

// ---------- Database ----------
const db = new DatabaseSync(path.join(DATA_DIR, "ledger.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    name TEXT NOT NULL,
    pw_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin','staff','client')),
    disabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS records (
    c TEXT NOT NULL,
    id TEXT NOT NULL,
    data TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    rev INTEGER NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (c, id)
  );
  CREATE INDEX IF NOT EXISTS records_rev ON records(rev);
  CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
  INSERT OR IGNORE INTO counters VALUES ('rev', 0);
`);

// Change history: one row per accepted change, written only by this server.
// It is not a synced collection, and triggers keep it append-only.
db.exec(`
  CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    user_id TEXT,
    actor TEXT NOT NULL,
    verb TEXT NOT NULL,
    c TEXT,
    rec_id TEXT,
    person_id TEXT,
    person_name TEXT,
    info TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS audit_person ON audit(person_id, id);
  CREATE INDEX IF NOT EXISTS audit_user ON audit(user_id, id);
  CREATE INDEX IF NOT EXISTS audit_verb_at ON audit(verb, at);
  CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
`);
// A login can be linked to the person it belongs to on the board ("My page").
if (!db.prepare("PRAGMA table_info(users)").all().some((c) => c.name === "person_id")) db.exec("ALTER TABLE users ADD COLUMN person_id TEXT");

// Customers are a third kind of account. Databases created before that have a CHECK that
// refuses the role, and SQLite can't alter a CHECK: rebuild the table once, in a transaction.
if (!db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get().sql.includes("'client'")) {
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec(`BEGIN IMMEDIATE;
    CREATE TABLE users_new (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name TEXT NOT NULL,
      pw_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin','staff','client')),
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      person_id TEXT
    );
    INSERT INTO users_new (id, username, name, pw_hash, role, disabled, created_at, person_id)
      SELECT id, username, name, pw_hash, role, disabled, created_at, person_id FROM users;
    DROP TABLE users;
    ALTER TABLE users_new RENAME TO users;
    COMMIT;`);
  db.exec("PRAGMA foreign_keys = ON");
  console.log("Accounts table upgraded for customer accounts.");
}
// Self sign-up: staff wait for the office (pending); customers say which company they are
// (company) and the office confirms which client they see jobs for (client_name).
{
  const cols = new Set(db.prepare("PRAGMA table_info(users)").all().map((c) => c.name));
  for (const [name, type] of [["pending", "INTEGER NOT NULL DEFAULT 0"], ["company", "TEXT"], ["client_name", "TEXT"], ["phone", "TEXT"], ["wants", "TEXT"]]) {
    if (!cols.has(name)) db.exec(`ALTER TABLE users ADD COLUMN ${name} ${type}`);
  }
}

const q = {
  userCount: db.prepare("SELECT COUNT(*) AS n FROM users"),
  userByName: db.prepare("SELECT * FROM users WHERE username = ?"),
  userById: db.prepare("SELECT * FROM users WHERE id = ?"),
  users: db.prepare("SELECT id, username, name, role, disabled, created_at, person_id AS personId, pending, company, client_name AS clientName, phone, wants FROM users ORDER BY name COLLATE NOCASE"),
  liveRecs: db.prepare("SELECT data FROM records WHERE c = ? AND deleted = 0"),
  insertUser: db.prepare("INSERT INTO users (id, username, name, pw_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)"),
  session: db.prepare("SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled = 0"),
  insertSession: db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)"),
  deleteSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
  deleteUserSessions: db.prepare("DELETE FROM sessions WHERE user_id = ?"),
  purgeSessions: db.prepare("DELETE FROM sessions WHERE expires_at < ?"),
  getRec: db.prepare("SELECT * FROM records WHERE c = ? AND id = ?"),
  upsertRec: db.prepare(`INSERT INTO records (c, id, data, updated_at, rev, deleted) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (c, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, rev = excluded.rev, deleted = excluded.deleted`),
  since: db.prepare("SELECT c, id, data, rev FROM records WHERE rev > ? ORDER BY rev LIMIT ?"),
  bumpRev: db.prepare("UPDATE counters SET value = value + 1 WHERE name = 'rev' RETURNING value"),
  curRev: db.prepare("SELECT value FROM counters WHERE name = 'rev'"),
  insertAudit: db.prepare("INSERT INTO audit (at, user_id, actor, verb, c, rec_id, person_id, person_name, info) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"),
  checkins: db.prepare(`SELECT at, person_id, info FROM audit WHERE verb = 'person.checkin' AND at >= ? AND at < ?
    AND (? = '' OR person_id = ?) ORDER BY at LIMIT 5000`),
  auditPage: db.prepare(`SELECT a.*, u.name AS cur_name FROM audit a LEFT JOIN users u ON u.id = a.user_id
    WHERE a.id < ? AND (? = '' OR a.person_id = ?) AND (? = '' OR a.user_id = ?) ORDER BY a.id DESC LIMIT ?`),
};

// ---------- Helpers ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(pw, salt, 64);
  return `scrypt$${salt.toString("base64")}$${hash.toString("base64")}`;
}
function checkPassword(pw, stored) {
  const [, s, h] = String(stored).split("$");
  if (!s || !h) return false;
  const expected = Buffer.from(h, "base64");
  const got = crypto.scryptSync(pw, Buffer.from(s, "base64"), expected.length);
  return crypto.timingSafeEqual(expected, got);
}
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const publicUser = (u) => ({ id: u.id, username: u.username, name: u.name, role: u.role, personId: u.person_id || null, pending: !!u.pending, company: u.company || "", clientName: u.client_name || "" });
const str = (v, max = 500) => String(v ?? "").slice(0, max);

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function isSecure(req) {
  return process.env.COOKIE_SECURE === "1" || req.headers["x-forwarded-proto"] === "https";
}
function sessionCookie(req, token, maxAge) {
  const c = cookieFor(req);
  return `${c.name}=${token}; HttpOnly; Path=${c.path}; SameSite=Lax; Max-Age=${maxAge}${isSecure(req) ? "; Secure" : ""}`;
}
function currentUser(req) {
  const token = parseCookies(req)[cookieFor(req).name];
  if (!token) return null;
  const u = q.session.get(sha256(token), Date.now()) || null;
  // A session only works on the site that matches the account's role (re-checked on every
  // request, so promoting or demoting someone moves them to the other site).
  return u && roleAllowed(siteOf(req), u.role) ? u : null;
}
function startSession(req, res, user) {
  const token = crypto.randomBytes(32).toString("base64url");
  q.insertSession.run(sha256(token), user.id, Date.now() + SESSION_DAYS * 864e5);
  res.setHeader("Set-Cookie", sessionCookie(req, token, SESSION_DAYS * 86400));
}

function send(res, status, body, headers = {}) {
  const isJson = body !== undefined && !(body instanceof Buffer) && typeof body !== "string";
  res.writeHead(status, {
    "Content-Type": isJson ? "application/json; charset=utf-8" : headers["Content-Type"] || "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}
const fail = (res, status, error) => send(res, status, { error });

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error("too_large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJson(req, limit = 2 * 1024 * 1024) {
  const buf = await readBody(req, limit);
  try { return JSON.parse(buf.toString("utf8") || "{}"); }
  catch { throw Object.assign(new Error("bad_json"), { status: 400 }); }
}

// Simple in-memory login throttle: 10 failed attempts per IP per 15 minutes.
const loginFails = new Map();
function throttled(ip) {
  const e = loginFails.get(ip);
  if (!e || e.until < Date.now()) return false;
  return e.count >= 10;
}
function noteFail(ip) {
  const e = loginFails.get(ip);
  if (!e || e.until < Date.now()) loginFails.set(ip, { count: 1, until: Date.now() + 15 * 60e3 });
  else e.count++;
}

function validUsername(u) { return /^[a-zA-Z0-9._@-]{3,40}$/.test(u); }
function validPassword(p) { return typeof p === "string" && p.length >= 8 && p.length <= 200; }

// ---------- Pay terms ----------
// A shift carries a snapshot of the pay terms it was logged under, so later rate
// changes don't rewrite history. Staff can't choose those terms: a staff edit keeps
// the shift's existing snapshot (same person), otherwise it takes the person's
// current terms. Mirrors payTerms() in the app; missing fields = hourly, no overtime.
const PAY_KEYS = ["payType", "rate", "dayRate", "halfDayRate", "halfDayUnder", "otAfter", "otMult"];
const posNum = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
function payTermsOf(x) {
  const day = x.payType === "day";
  return {
    payType: day ? "day" : "hourly", rate: Number(x.rate) || 0,
    dayRate: day ? posNum(x.dayRate) : 0, halfDayRate: day ? posNum(x.halfDayRate) : 0, halfDayUnder: day ? posNum(x.halfDayUnder) : 0,
    otAfter: posNum(x.otAfter), otMult: posNum(x.otMult) || 1,
  };
}
function forceShiftTerms(prev, data) {
  if (prev && !prev.deleted && prev.personId === data.personId) {
    for (const k of PAY_KEYS) { if (k in prev) data[k] = prev[k]; else delete data[k]; }
    return true;
  }
  const rec = q.getRec.get("people", String(data.personId ?? ""));
  if (!rec || rec.deleted) return false;
  // Models are paid the fee on the job, so their hours carry no rate.
  const person = JSON.parse(rec.data);
  Object.assign(data, payTermsOf(person.role === "technician" ? person : {}));
  return true;
}

// ---------- Sync ----------
// Jobs (bookings) are admin-only to write: applyChange's staff branch denies any
// collection it doesn't list. Staff can read jobs, but not the client billing on them.
const JOB_MONEY_FIELDS = ["billing", "fee", "clientRate", "invoiceStatus", "clientPaidAt", "clientPayMethod", "clientPayNote", "crewPaid", "crewInvoice", "archived", "archivedAt", "payNote", "clientPays", "invoiceAskedAt"];
// Staff see only their own money. A login linked to a person on the board gets that
// person's rates, hours, receipts and payments, plus any hours or receipts the login
// entered itself. Everyone else on the board comes through as name, role and location,
// and other people's money records arrive as deletions so they vanish from devices.
// Where to send someone's money: they can change their own, the office anyone's; nobody else sees it.
const PAY_COORDS = { payHolder: 120, iban: 40, payOther: 500 };
const PERSON_MONEY_FIELDS = [...PAY_KEYS, ...Object.keys(PAY_COORDS)];
const ownsPerson = (user, personId) => !!user.person_id && personId === user.person_id;
function visibleTo(user, c, data) {
  if (user.role === "admin" || !data) return true;
  if (c === "requests" || c === "clients") return false; // customers' billing data: office only
  if (c === "payments") return ownsPerson(user, data.personId);
  if (c === "shifts" || c === "receipts") return ownsPerson(user, data.personId) || data.by === user.id;
  return true;
}
function redactFor(user, c, data) {
  if (user.role === "admin" || !data) return data;
  if (!visibleTo(user, c, data)) return { id: data.id, deleted: true, updatedAt: data.updatedAt };
  if (c === "jobs") {
    const out = { ...data };
    for (const k of JOB_MONEY_FIELDS) delete out[k];
    // Of what the models are paid for the job, only their own.
    const fee = user.person_id ? out.modelPay?.[user.person_id] : undefined;
    if (fee === undefined) delete out.modelPay; else out.modelPay = { [user.person_id]: fee };
    // Their own side of how it's paid, so their page shows the same balance as the office:
    // ticked as already paid, or paid by the customer directly.
    const mark = user.person_id ? data.crewPaid?.[user.person_id] : undefined;
    if (mark) out.crewPaid = { [user.person_id]: mark };
    if (user.person_id && data.clientPays === "models" && (data.people || []).includes(user.person_id)) out.clientPays = "models";
    return out;
  }
  if (c === "people" && !ownsPerson(user, data.id)) {
    const out = { ...data };
    for (const k of PERSON_MONEY_FIELDS) delete out[k];
    return out;
  }
  return data;
}

// Every device draws what others saved, so one value of the wrong type (a number where a date
// should be) would break everyone's screens. Known fields must have the type the app writes;
// empty is always fine. Mirrors tidy() in the app.
const DAY_FIELDS = new Set(["date", "endDate", "reimbursedAt", "clientPaidAt", "archivedAt"]);
const TEXT_FIELDS = new Set(["name", "role", "speciality", "phone", "location", "payType", ...Object.keys(PAY_COORDS), "personId", "jobId", "requestId", "userId",
  "job", "start", "end", "approval", "approvalNote", "method", "note", "category", "description", "status", "photoType",
  "client", "title", "call", "wrap", "notes", "payNote", "billing", "invoiceStatus", "clientPayMethod", "clientPayNote", "clientPays",
  "clientName", "contact", "reply", "company", "vat", "cf", "address", "zip", "city", "province", "country", "sdi", "pec", "email",
  "currency", "agencyName", "agencyAddress", "appServer"]);
const NUM_FIELDS = new Set(["rate", "dayRate", "halfDayRate", "halfDayUnder", "otAfter", "otMult", "hours", "amount", "receiptsAmount", "fee", "clientRate", "locationAt", "createdAt", "models", "technicians"]);
const LIST_FIELDS = new Set(["people", "receiptIds"]);
const isMap = (v) => typeof v === "object" && !Array.isArray(v);
const isNum = (v) => (typeof v === "number" || typeof v === "string") && Number.isFinite(Number(v));
function validFields(data) {
  return Object.entries(data).every(([k, v]) => {
    if (v === null || v === undefined || v === "") return true;
    if (DAY_FIELDS.has(k)) return typeof v === "string" && ISO_DAY.test(v);
    if (k === "currency") return typeof v === "string" && /^[A-Z]{3}$/.test(v);
    if (TEXT_FIELDS.has(k)) return typeof v === "string";
    if (NUM_FIELDS.has(k)) return isNum(v);
    if (LIST_FIELDS.has(k)) return Array.isArray(v) && v.every((x) => typeof x === "string");
    if (k === "modelPay") return isMap(v) && Object.values(v).every((x) => x === null || isNum(x));
    if (k === "crewPaid" || k === "crewInvoice") return isMap(v) && Object.values(v).every((x) => x === null || x === "" || (typeof x === "string" && ISO_DAY.test(x)));
    return true;
  });
}

// Applies one client change. Last writer wins by updatedAt. Staff accounts may
// log hours, add receipts, update anyone's location and their own payment details; everything that moves
// money (people, rates, payments, reimbursements, settings) is admin-only.
function applyChange(user, ch) {
  if (!ch || !COLLECTIONS.has(ch.c) || !ID_RE.test(String(ch.id)) || !ch.data || typeof ch.data !== "object" || Array.isArray(ch.data)) {
    return { result: "invalid" };
  }
  if (JSON.stringify(ch.data).length > 32 * 1024) return { result: "invalid" };
  const existing = q.getRec.get(ch.c, ch.id);
  if (!ch.data.deleted && !validFields(ch.data)) return { result: "invalid", existing }; // a deletion is never drawn
  const prev = existing ? JSON.parse(existing.data) : null;
  const t = Math.min(Number(ch.data.updatedAt) || Date.now(), Date.now() + 60e3);
  if (existing && existing.updated_at > t) return { result: "stale", existing };

  const admin = user.role === "admin";
  let data = { ...ch.data };
  if (!admin) {
    if (ch.c === "people") {
      if (!prev || prev.deleted) return { result: "denied", existing };
      const own = ownsPerson(user, ch.id), next = { ...prev, location: str(data.location, 200), locationAt: Number(data.locationAt) || Date.now() };
      if (own) for (const [k, max] of Object.entries(PAY_COORDS)) if (k in data) next[k] = str(data[k], max).trim();
      data = next;
    } else if (ch.c === "shifts" || ch.c === "receipts") {
      if (prev && prev.by !== user.id) return { result: "denied", existing };
      if (ch.c === "receipts") {
        data.status = prev?.status || "pending";
        data.reimbursedAt = prev?.reimbursedAt ?? null;
      }
      if (ch.c === "shifts" && !data.deleted && !forceShiftTerms(prev, data)) return { result: "denied", existing };
    } else {
      return { result: "denied", existing };
    }
  }
  // Once a photo is on the server, an edit made from an older copy can't unset it.
  if (ch.c === "receipts" && prev?.photoUploaded) {
    data.hasPhoto = true; data.photoType = prev.photoType; data.photoUploaded = true;
  }
  if (ch.c === "shifts" && !data.deleted) applyApproval(user, prev, data);
  data.id = ch.id;
  data.by = prev?.by ?? user.id;
  data.createdAt = prev?.createdAt ?? (Number(data.createdAt) || Date.now());
  data.updatedAt = t;
  data.deleted = !!data.deleted;

  const rev = q.bumpRev.get().value;
  q.upsertRec.run(ch.c, ch.id, JSON.stringify(data), t, rev, data.deleted ? 1 : 0);
  if (ch.c === "receipts" && data.deleted) fs.rm(photoPath(ch.id), { force: true }, () => {});
  if (ch.c === "people" && data.deleted) {
    portfolios.forget(ch.id); papers.forget("p:" + ch.id);
    for (const u of q.users.all()) if (u.personId === ch.id) web.forget(u.id);
  }
  auditChange(user, ch.c, ch.id, prev, data);
  return { result: "ok" };
}

// ---------- Approval of hours ----------
// Hours logged by staff wait for an admin. Only "approved" shifts count toward
// what is owed; a shift with no approval field (logged before this existed) is
// approved. Staff can't set these fields: they're derived here from the change.
const APPROVAL_FIELDS = ["approval", "approvalNote", "approvedBy", "approvedAt"];
const SHIFT_META = new Set(["id", "by", "createdAt", "updatedAt", "deleted", ...APPROVAL_FIELDS]);
function stable(v) {
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
  return JSON.stringify(v ?? null);
}
// What was worked (date, hours, rate, job…), ignoring bookkeeping fields.
const shiftContent = (s) => stable(Object.fromEntries(Object.entries(s || {}).filter(([k]) => !SHIFT_META.has(k))));
function applyApproval(user, prev, data) {
  const live = prev && !prev.deleted ? prev : null;
  const was = live ? live.approval || "approved" : null;
  if (user.role !== "admin") {
    if (!live || shiftContent(live) !== shiftContent(data)) {
      // New, or changed since it was reviewed: back in the queue.
      Object.assign(data, { approval: "pending", approvalNote: "", approvedBy: null, approvedAt: null });
    } else {
      for (const k of APPROVAL_FIELDS) data[k] = live[k] ?? (k === "approval" ? "approved" : null);
    }
    return;
  }
  if (!["approved", "rejected", "pending"].includes(data.approval)) data.approval = was || "approved";
  data.approvalNote = data.approval === "rejected" ? str(data.approvalNote, 300) : "";
  if (data.approval === "pending") { data.approvedBy = null; data.approvedAt = null; }
  else if (data.approval !== was) { data.approvedBy = user.id; data.approvedAt = Date.now(); }
  else { data.approvedBy = live?.approvedBy ?? user.id; data.approvedAt = live?.approvedAt ?? Date.now(); }
}

// ---------- Change history ----------
function personNameOf(id) {
  const r = id && q.getRec.get("people", id);
  return r ? JSON.parse(r.data).name || null : null;
}
function writeAudit(user, verb, { c = null, id = null, personId = null, personName = null, info = {} } = {}) {
  q.insertAudit.run(Date.now(), user.id, user.name, verb, c, id, personId, personName ?? personNameOf(personId), JSON.stringify(info));
}
const num = (v) => Math.round((Number(v) || 0) * 100) / 100;
function auditChange(user, c, id, prev, data) {
  const was = !!prev && !prev.deleted, is = !data.deleted;
  if (!was && !is) return;
  const strip = (o) => { const { updatedAt, ...rest } = o || {}; return stable(rest); };
  if (was && is && strip(prev) === strip(data)) return; // a resend of what's already stored
  const cur = is ? data : prev, add = !was, del = !is;
  let verb, info = {}, personId = cur.personId || null, personName = null;
  if (c === "shifts") {
    info = { hours: num(cur.hours), date: cur.date || "", job: str(cur.job, 80) };
    const before = was ? prev.approval || "approved" : null;
    if (add) { verb = "shift.add"; info.pending = data.approval === "pending"; }
    else if (del) verb = "shift.delete";
    else if (user.role === "admin" && data.approval !== before && data.approval !== "pending") {
      verb = data.approval === "approved" ? "shift.approve" : "shift.reject";
      if (data.approvalNote) info.note = data.approvalNote;
    } else { verb = "shift.edit"; info.reopened = before !== "pending" && data.approval === "pending"; }
  } else if (c === "receipts") {
    info = { amount: num(cur.amount), date: cur.date || "", category: cur.category || "", description: str(cur.description, 80) };
    if (add) verb = "receipt.add";
    else if (del) verb = "receipt.delete";
    else if (prev.status !== data.status) verb = data.status === "reimbursed" ? "receipt.reimburse" : "receipt.unreimburse";
    else verb = "receipt.edit";
  } else if (c === "payments") {
    info = { amount: num((Number(cur.amount) || 0) + (Number(cur.receiptsAmount) || 0)), receipts: (cur.receiptIds || []).length };
    verb = add ? "payment.add" : del ? "payment.delete" : "payment.edit";
  } else if (c === "people") {
    personId = id; personName = cur.name || null;
    const sameBut = (a, b) => strip({ ...a, location: 0, locationAt: 0 }) === strip({ ...b, location: 0, locationAt: 0 });
    if (add) verb = "person.add";
    else if (del) verb = "person.delete";
    else if (num(prev.rate) !== num(data.rate)) { verb = "person.rate"; info = { rate: num(data.rate) }; }
    else if (Object.keys(PAY_COORDS).some((k) => (prev[k] || "") !== (data[k] || ""))) verb = "person.paycoords"; // never the details themselves
    else if (sameBut(prev, data)) { verb = "person.checkin"; info = { location: str(data.location, 120) }; }
    else verb = "person.edit";
  } else if (c === "settings") {
    verb = "settings.edit"; info = { currency: str(cur.currency, 8) };
  } else if (c === "jobs") {
    // Only the settling of a job is history: client paid, a person ticked as paid, archived.
    if (add || del) return;
    info = { title: str([cur.title, cur.client].filter(Boolean).join(" · "), 120) };
    // What a model is paid for the job: one line per person whose amount changed.
    const was = prev.modelPay || {}, now = data.modelPay || {};
    for (const pid of new Set([...Object.keys(was), ...Object.keys(now)])) {
      if (was[pid] !== now[pid]) writeAudit(user, "job.fee", { c, id, personId: pid, info: { ...info, amount: now[pid] == null ? null : num(now[pid]) } });
    }
    const paidNow = Object.keys(data.crewPaid || {}).find((k) => !(prev.crewPaid || {})[k]);
    let fatNow;
    if (!!prev.archived !== !!data.archived) verb = data.archived ? "job.archive" : "job.unarchive";
    else if (prev.invoiceStatus !== data.invoiceStatus && data.invoiceStatus === "paid") verb = "job.clientpaid";
    else if (paidNow) { verb = "job.crewpaid"; personId = paidNow; }
    else if ((fatNow = Object.keys(data.crewInvoice || {}).find((k) => !(prev.crewInvoice || {})[k]))) { verb = "job.fattura"; personId = fatNow; }
    else return;
  } else if (c === "requests") {
    if (add || del || prev.status === data.status) return;
    verb = data.status === "accepted" ? "request.accept" : data.status === "declined" ? "request.decline" : null;
    if (!verb) return;
    personId = null;
    info = { title: str(cur.title, 120), client: str(cur.clientName, 80) };
  } else if (c === "places") {
    verb = add ? "place.add" : del ? "place.delete" : "place.edit"; info = { name: str(cur.name, 120) };
  } else if (c === "clients") {
    verb = add ? "client.add" : del ? "client.delete" : "client.edit"; info = { name: str(cur.name, 80) };
  } else return;
  writeAudit(user, verb, { c, id, personId, personName, info });
}

function handleSync(user, body) {
  const changes = Array.isArray(body.changes) ? body.changes.slice(0, 500) : [];
  const since = Math.max(0, Number(body.since) || 0);
  const fixes = [];
  let denied = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const ch of changes) {
      const r = applyChange(user, ch);
      if (r.result === "ok") continue;
      if (r.result === "denied" || r.result === "invalid") denied++;
      // Tell the client what the server really holds so it can undo its copy.
      if (r.existing) fixes.push({ c: r.existing.c, id: r.existing.id, data: redactFor(user, r.existing.c, JSON.parse(r.existing.data)) });
      else if (ch && COLLECTIONS.has(ch.c) && ID_RE.test(String(ch.id))) fixes.push({ c: ch.c, id: ch.id, data: null });
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
  const LIMIT = 2000;
  const rows = q.since.all(since, LIMIT + 1);
  const more = rows.length > LIMIT;
  const page = rows.slice(0, LIMIT);
  const rev = more ? page[page.length - 1].rev : q.curRev.get().value;
  return { rev, more, denied, records: page.map((r) => ({ c: r.c, id: r.id, data: redactFor(user, r.c, JSON.parse(r.data)) })), fixes, me: publicUser(user),
    // How many portfolios the office has to check, or how the person's own one stands.
    ...(user.role === "admin" ? { portfolios: portfolios.waiting(), web: web.waiting() } : { portfolio: portfolios.brief(user.person_id) }) };
}

// ---------- Agency address ----------
// The agency's own address is on the saved places list from day one, so check-ins and
// jobs can pick it with one tap. Inserted once; if an admin removes it, it stays removed.
(function seedAgencyPlace() {
  const ADDRESS = process.env.AGENCY_ADDRESS ?? "Piazza Duomo 20, Milano";
  if (!ADDRESS || q.getRec.get("places", "agency-address")) return;
  const now = Date.now(), rev = q.bumpRev.get().value;
  const data = { id: "agency-address", name: ADDRESS, by: null, createdAt: now, updatedAt: now, deleted: false };
  q.upsertRec.run("places", "agency-address", JSON.stringify(data), now, rev, 0);
})();

// ---------- Photos ----------
const photoPath = (id) => path.join(PHOTO_DIR, id);

async function putPhoto(req, res, user, id) {
  const type = String(req.headers["content-type"] || "").split(";")[0].trim();
  if (!PHOTO_TYPES.has(type)) return fail(res, 415, "Usa un file JPEG, PNG, WebP o PDF.");
  const rec = q.getRec.get("receipts", id);
  if (!rec || rec.deleted) return fail(res, 404, "Ricevuta non trovata.");
  const data = JSON.parse(rec.data);
  if (user.role !== "admin" && data.by !== user.id) return fail(res, 403, "Questa ricevuta non è tua.");
  const buf = await readBody(req, MAX_PHOTO_BYTES);
  if (!buf.length) return fail(res, 400, "Il file è vuoto.");
  const tmp = photoPath(id) + ".tmp";
  await fs.promises.writeFile(tmp, buf);
  await fs.promises.rename(tmp, photoPath(id));
  // Record the photo on the receipt so every device knows it is on the server.
  db.exec("BEGIN IMMEDIATE");
  try {
    const cur = JSON.parse(q.getRec.get("receipts", id).data);
    cur.hasPhoto = true; cur.photoType = type; cur.photoUploaded = true;
    const rev = q.bumpRev.get().value;
    const now = Math.max(Date.now(), cur.updatedAt || 0);
    cur.updatedAt = now;
    q.upsertRec.run("receipts", id, JSON.stringify(cur), now, rev, 0);
    db.exec("COMMIT");
  } catch (e) { db.exec("ROLLBACK"); throw e; }
  send(res, 200, { ok: true });
}

function getPhoto(req, res, user, id) {
  const rec = q.getRec.get("receipts", id);
  if (!rec || rec.deleted) return fail(res, 404, "Non trovato.");
  const data = JSON.parse(rec.data);
  if (!visibleTo(user, "receipts", data)) return fail(res, 404, "Non trovato.");
  const file = photoPath(id);
  fs.stat(file, (err, st) => {
    if (err) return fail(res, 404, "Non trovato.");
    res.writeHead(200, {
      "Content-Type": PHOTO_TYPES.has(data.photoType) ? data.photoType : "application/octet-stream",
      "Content-Length": st.size,
      "Cache-Control": "private, max-age=31536000, immutable",
      "Content-Disposition": "inline",
    });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- Portfolios ----------
// SITE_URL (e.g. https://www.example.com) is the agency's website, for the links to published portfolios.
const portfolios = createPortfolios({
  db, dataDir: DATA_DIR, siteUrl: String(process.env.SITE_URL || "").trim(), send, fail, readBody, readJson,
  getPerson: (id) => { const r = q.getRec.get("people", id); return r && !r.deleted ? JSON.parse(r.data) : null; },
  audit: (user, verb, personId, info) => writeAudit(user, verb, { personId, info }),
  starter: (userId) => web.starter(userId),
});

// ---------- Contracts, documents and personal details ----------
const papers = createPapers({
  db, dataDir: DATA_DIR, cleanJpeg, send, fail, readBody, readJson,
  getPerson: (id) => { const r = q.getRec.get("people", id); return r && !r.deleted ? JSON.parse(r.data) : null; },
  getUser: (id) => q.userById.get(id),
  audit: (user, verb, personId, info) => writeAudit(user, verb, { personId, info: personId ? info : { ...info, target: user.name } }),
  starter: (owner) => {
    const user = owner.startsWith("u:") ? owner.slice(2) : q.users.all().find((u) => u.personId === owner.slice(2))?.id;
    const a = user && web.applicant(user), rec = owner.startsWith("p:") && q.getRec.get("people", owner.slice(2));
    const out = a ? { phone: a.phone, email: a.email, birth: a.birth, city: a.city, nationality: a.nationality } : { phone: rec ? JSON.parse(rec.data).phone : "" };
    return Object.fromEntries(Object.entries(out).filter(([, v]) => v));
  },
});

// ---------- The agency's website ----------
const web = createSite({
  dataDir: DATA_DIR, cleanJpeg, send, fail, readBody, readJson,
  notify: async (subject, lines) => {
    if (!mailReady()) return;
    const body = lines.filter(Boolean);
    await smtpSend({ to: [mailFrom()], subject: subject.replace(/\s+/g, " "), text: body.join("\n\n"), html: mailBox("Sito web", subject, body.map(mpara).join(""), "Apri Lumia, sezione Sito, per rispondere."), auto: true });
  },
  accounts: {
    canJoin: () => SIGNUPS && q.userCount.get().n > 0,
    get: (id) => q.userById.get(id),
    papers: (id) => papers.of(q.userById.get(id)),
    // An application is also a sign-up: the login works once the office accepts it.
    open({ name, email, phone, password }) {
      const no = (code, say) => { throw Object.assign(new Error(say), { say, code }); };
      if (!SIGNUPS) no(403, "In questo momento le candidature sono chiuse.");
      if (!validPassword(password)) no(400, "La password deve avere almeno 8 caratteri.");
      let username = email;
      if (!validUsername(username) || q.userByName.get(username)) {
        const base = name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, ".").replace(/^\.+|\.+$/g, "").slice(0, 34).padEnd(3, "0");
        for (let n = 1; (username = n === 1 ? base : base + n) && q.userByName.get(username); n++);
      }
      const id = crypto.randomUUID();
      q.insertUser.run(id, username, name, hashPassword(password), "staff", Date.now());
      db.prepare("UPDATE users SET pending = 1, phone = ?, wants = 'model' WHERE id = ?").run(phone || null, id);
      return { id, username };
    },
    accept(user, id, job) {
      const u = q.userById.get(id);
      if (!papers.signed(u)) throw Object.assign(new Error("no contract"), { say: "Prima carica il contratto firmato.", code: 409 });
      const linked = new Set(q.users.all().map((x) => x.personId).filter(Boolean)), now = Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        let person = q.liveRecs.all("people").map((r) => JSON.parse(r.data)).find((p) => sameName(p.name, u.name) && !linked.has(p.id));
        if (!person) {
          person = { id: crypto.randomUUID(), name: u.name, role: "model", speciality: ["Hostess", "Steward", "Artista"].includes(job) ? job : "", phone: u.phone || "", payType: "hourly", rate: 0, by: user.id, createdAt: now, updatedAt: now, deleted: false };
          putRecord("people", person);
        }
        db.prepare("UPDATE users SET pending = 0, person_id = ? WHERE id = ?").run(person.id, id);
        papers.adopt(id, person.id);
        writeAudit(user, "account.approve", { info: { target: u.name } });
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
    },
    refuse(user, id) {
      const u = q.userById.get(id);
      if (!u?.pending || u.person_id || u.role !== "staff") return;
      q.deleteUserSessions.run(id);
      papers.forget("u:" + id);
      db.prepare("DELETE FROM users WHERE id = ?").run(id);
      if (user) writeAudit(user, "account.refuse", {});
    },
  },
});

// ---------- Customers ----------
// A customer sees two things: the requests they sent, and the jobs done for them with the
// people sent. A job is theirs when it was created from one of their requests, or when the
// office has confirmed which client the account belongs to and the job is for that client.
const signups = new Map();
const signupThrottled = (ip) => { const e = signups.get(ip); return !!e && e.until > Date.now() && e.count >= 5; };
function noteSignup(ip) {
  const e = signups.get(ip);
  if (!e || e.until < Date.now()) signups.set(ip, { count: 1, until: Date.now() + 3600e3 }); else e.count++;
}
const sameName = (a, b) => String(a || "").trim().toLowerCase() === String(b || "").trim().toLowerCase();
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/, HHMM = /^\d{2}:\d{2}$/;
const myRequests = (user) => q.liveRecs.all("requests").map((r) => JSON.parse(r.data)).filter((r) => r.userId === user.id);
function clientOverview(user) {
  const requests = myRequests(user), mine = new Set(requests.map((r) => r.id));
  const people = new Map(q.liveRecs.all("people").map((r) => { const p = JSON.parse(r.data); return [p.id, p]; }));
  const jobs = q.liveRecs.all("jobs").map((r) => JSON.parse(r.data))
    .filter((j) => (j.requestId && mine.has(j.requestId)) || (user.client_name && sameName(j.client, user.client_name)))
    .map((j) => ({
      id: j.id, title: j.title || "", client: j.client || "", date: j.date || "", endDate: j.endDate || "", call: j.call || "", wrap: j.wrap || "", location: j.location || "",
      requestId: j.requestId || "",
      people: (j.people || []).map((id) => people.get(id)).filter(Boolean).map((p) => ({ name: p.name || "", role: p.role || "", speciality: p.speciality || "" })),
      payment: j.invoiceStatus === "paid" ? "paid" : j.invoiceStatus === "invoiced" ? "invoiced" : "none", paidAt: j.clientPaidAt || "",
      fee: j.billing === "hourly" ? null : Number(j.fee) || 0,
    }));
  const set = q.getRec.get("settings", "main"), settings = set && !set.deleted ? JSON.parse(set.data) : {};
  return {
    requests: requests.map(({ userId, by, ...r }) => r).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)),
    jobs: jobs.sort((a, b) => b.date.localeCompare(a.date)),
    currency: settings.currency || "EUR", agency: settings.agencyName || "",
  };
}
function putRecord(c, data) {
  q.upsertRec.run(c, data.id, JSON.stringify(data), data.updatedAt, q.bumpRev.get().value, data.deleted ? 1 : 0);
}
function clientRequest(res, user, b) {
  const title = str(b.title, 120).trim(), date = str(b.date, 10), endDate = str(b.endDate, 10);
  const count = (v) => Math.min(50, Math.max(0, Math.floor(Number(v) || 0)));
  if (!title) return fail(res, 400, "Scrivi per cosa ti servono le persone.");
  if (!ISO_DAY.test(date)) return fail(res, 400, "Scegli la data.");
  if (endDate && (!ISO_DAY.test(endDate) || endDate < date)) return fail(res, 400, "La data di fine viene prima dell'inizio.");
  const models = count(b.models), technicians = count(b.technicians);
  if (!models && !technicians) return fail(res, 400, "Indica quante persone ti servono.");
  if (myRequests(user).filter((r) => r.status === "new").length >= 20) return fail(res, 429, "Hai già molte richieste in attesa. Aspetta la risposta dell'ufficio.");
  const now = Date.now();
  const data = {
    id: crypto.randomUUID(), userId: user.id, by: user.id, clientName: user.client_name || user.company || user.name, contact: user.name, phone: user.phone || "",
    title, date, endDate: endDate > date ? endDate : "", call: HHMM.test(b.call) ? b.call : "", wrap: HHMM.test(b.wrap) ? b.wrap : "", location: str(b.location, 200).trim(),
    models, technicians, notes: str(b.notes, 1000).trim(), status: "new", jobId: "", createdAt: now, updatedAt: now, deleted: false,
  };
  putRecord("requests", data);
  writeAudit(user, "request.add", { c: "requests", id: data.id, info: { title, client: data.clientName } });
  return send(res, 200, { ok: true, id: data.id });
}
function clientCancel(res, user, id) {
  const rec = q.getRec.get("requests", id), r = rec && !rec.deleted ? JSON.parse(rec.data) : null;
  if (!r || r.userId !== user.id) return fail(res, 404, "Richiesta non trovata.");
  if (r.status !== "new") return fail(res, 409, "L'ufficio ha già risposto a questa richiesta.");
  putRecord("requests", { ...r, status: "cancelled", updatedAt: Date.now() });
  writeAudit(user, "request.cancel", { c: "requests", id, info: { title: r.title, client: r.clientName } });
  return send(res, 200, { ok: true });
}

// ---------- Static files ----------
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json", ".json": "application/json", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
};
function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath);
  if (rel === "/" || !path.extname(rel)) rel = "/index.html";
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return fail(res, 404, "Non trovato");
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return fail(res, 404, "Non trovato");
    const ext = path.extname(file);
    // Shell files always come from here; the service worker keeps the offline copy. "private, no-store"
    // because Cloudflare turns a plain no-cache on .js/.css into four hours of browser caching.
    const cache = ext === ".png" || ext === ".svg" ? "public, max-age=86400" : "private, no-store";
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Content-Length": st.size, "Cache-Control": cache });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// Each site installs as its own app, with its own name.
function serveManifest(req, res, site) {
  fs.readFile(path.join(PUBLIC_DIR, "manifest.webmanifest"), "utf8", (err, text) => {
    if (err) return fail(res, 404, "Non trovato");
    const m = JSON.parse(text);
    if (site === "admin") { m.name = `${m.name} · Ufficio`; m.short_name = "Lumia Ufficio"; }
    send(res, 200, Buffer.from(JSON.stringify(m)), { "Content-Type": "application/manifest+json", "Cache-Control": "no-cache" });
  });
}

// ---------- Router ----------
const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Permissions-Policy": "geolocation=(), microphone=()",
  "Content-Security-Policy": "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

async function route(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const url = new URL(req.url, "http://x");
  let p = url.pathname;
  const ip = req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"]?.split(",")[0].trim() || req.socket.remoteAddress;
  const site = siteOf(req);

  if (p === "/api/health") return send(res, 200, { ok: true });
  if (site === "unknown") return fail(res, 404, "Sito sconosciuto.");
  // The office moved under ADMIN_PATH: send the old office address there.
  if (ADMIN_PATH && ADMIN_HOSTS.includes(hostOf(req)) && CLIENT_HOSTS[0]) {
    const rest = p.startsWith(ADMIN_PATH + "/") ? p.slice(ADMIN_PATH.length) : p;
    res.writeHead(301, { Location: `https://${CLIENT_HOSTS[0]}${ADMIN_PATH}${rest}${url.search}`, "Cache-Control": "no-store" });
    return res.end();
  }
  if (underAdminPath(req)) {
    if (p === ADMIN_PATH) { res.writeHead(301, { Location: `${ADMIN_PATH}/${url.search}`, "Cache-Control": "no-store" }); return res.end(); }
    p = p.slice(ADMIN_PATH.length); // the office site sees the same paths as the public one
  }
  // Behind Cloudflare: send plain-http visitors to https, and tell browsers to stay on https.
  if (SPLIT_SITES) {
    const proto = String(req.headers["x-forwarded-proto"] || "").toLowerCase();
    if (proto === "http") {
      res.writeHead(301, { Location: `https://${req.headers.host}${req.url}`, "Cache-Control": "no-store" });
      return res.end();
    }
    if (proto === "https") res.setHeader("Strict-Transport-Security", "max-age=31536000");
  }

  if (!p.startsWith("/api/")) {
    if (req.method !== "GET" && req.method !== "HEAD") return fail(res, 405, "Metodo non consentito");
    if (p === "/manifest.webmanifest") return serveManifest(req, res, site);
    return serveStatic(req, res, p);
  }

  // The agency's website reads and writes these from its own address, with no sign-in.
  if (p.startsWith("/api/public/") && await web.open(req, res, p.slice("/api/public/".length), url, ip)) return;

  // Every state-changing API call must carry this header. Browsers never add
  // it to cross-site form posts, so it blocks CSRF together with SameSite.
  if (req.method !== "GET" && req.headers["x-tc"] !== "1") return fail(res, 403, "Intestazione della richiesta mancante.");

  // Where the Android and iPhone apps should go. The apps ask this on every start, so
  // an administrator can move them to a new server (Impostazioni → App per telefono).
  // Public, and readable from the apps' own start page (another origin).
  if (p === "/api/app-config" && req.method === "GET") {
    const set = q.getRec.get("settings", "main"), cfg = set && !set.deleted ? JSON.parse(set.data) : {};
    const own = CLIENT_HOSTS[0] || String(req.headers.host || "").replace(/:\d+$/, "");
    return send(res, 200, { server: str(cfg.appServer, 200) || `https://${own}`, name: str(cfg.agencyName, 80) || "Lumia" },
      { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" });
  }

  // Approved portfolios, for the agency's website: no sign-in, and readable from its own address.
  if (p.startsWith("/api/public/")) return portfolios.open(req, res, p.slice("/api/public/".length));

  if (p === "/api/site" && req.method === "GET") {
    return send(res, 200, { site, adminUrl: ADMIN_URL, clientUrl: CLIENT_URL, setupCode: !!SETUP_CODE, signups: SIGNUPS && site !== "admin" });
  }

  if (p === "/api/me" && req.method === "GET") {
    if (q.userCount.get().n === 0) {
      if (site === "client") return fail(res, 401, "Questo sito non è ancora stato configurato.");
      return send(res, 200, { needsSetup: true });
    }
    const u = currentUser(req);
    return u ? send(res, 200, { user: publicUser(u) }) : fail(res, 401, "Accesso non effettuato.");
  }

  if (p === "/api/setup" && req.method === "POST") {
    if (q.userCount.get().n !== 0) return fail(res, 409, "La configurazione è già stata completata.");
    if (site === "client") return fail(res, 403, wrongSiteMessage("client"));
    if (throttled(ip)) return fail(res, 429, "Troppi tentativi. Aspetta 15 minuti e riprova.");
    const b = await readJson(req);
    if (SETUP_CODE) {
      const given = Buffer.from(str(b.code, 200).trim()), want = Buffer.from(SETUP_CODE);
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) { noteFail(ip); return fail(res, 403, "Il codice di attivazione non è corretto."); }
    }
    const username = str(b.username, 40).trim(), name = str(b.name, 80).trim();
    if (!validUsername(username)) return fail(res, 400, "Nome utente: 3–40 tra lettere, numeri o . _ @ -");
    if (!name) return fail(res, 400, "Inserisci il tuo nome.");
    if (!validPassword(b.password)) return fail(res, 400, "La password deve avere almeno 8 caratteri.");
    const user = { id: crypto.randomUUID(), username, name, role: "admin" };
    q.insertUser.run(user.id, username, name, hashPassword(b.password), "admin", Date.now());
    startSession(req, res, user);
    return send(res, 200, { user: publicUser(user) });
  }

  if (p === "/api/login" && req.method === "POST") {
    if (throttled(ip)) return fail(res, 429, "Troppi tentativi. Aspetta 15 minuti e riprova.");
    const b = await readJson(req, 10_000);
    const u = q.userByName.get(str(b.username, 40).trim());
    if (!u || u.disabled || !checkPassword(str(b.password, 200), u.pw_hash)) {
      noteFail(ip);
      return fail(res, 401, "Nome utente o password errati.");
    }
    loginFails.delete(ip);
    if (!roleAllowed(site, u.role)) return fail(res, 403, wrongSiteMessage(site));
    startSession(req, res, u);
    return send(res, 200, { user: publicUser(u) });
  }

  if (p === "/api/logout" && req.method === "POST") {
    // The office under a path has its own cookie; signing out there must end that session, not the team site's.
    const token = parseCookies(req)[cookieFor(req).name];
    if (token) q.deleteSession.run(sha256(token));
    res.setHeader("Set-Cookie", sessionCookie(req, "", 0));
    return send(res, 200, { ok: true });
  }

  // Anyone can register on the public site: people who work with the agency (they wait
  // for the office to approve them) and customers (they can send requests straight away).
  if (p === "/api/signup" && req.method === "POST") {
    if (!SIGNUPS || site === "admin") return fail(res, 403, "Le iscrizioni non sono aperte su questo sito.");
    if (q.userCount.get().n === 0) return fail(res, 409, "Questo sito non è ancora stato configurato.");
    if (signupThrottled(ip)) return fail(res, 429, "Troppe iscrizioni da questa connessione. Riprova più tardi.");
    const b = await readJson(req, 10_000);
    // Only the team signs up; customer accounts are made by the office (Impostazioni → Accessi).
    if (b.kind === "client") return fail(res, 403, "I clienti non si registrano: l'ufficio crea il loro accesso.");
    const kind = "staff";
    const username = str(b.username, 40).trim(), name = str(b.name, 80).trim();
    const company = kind === "client" ? str(b.company, 80).trim() : "", phone = str(b.phone, 40).trim();
    if (!name) return fail(res, 400, "Inserisci nome e cognome.");
    if (kind === "client" && !company) return fail(res, 400, "Inserisci il nome dell'azienda.");
    if (!validUsername(username)) return fail(res, 400, "Nome utente: 3–40 tra lettere, numeri o . _ @ -");
    if (!validPassword(b.password)) return fail(res, 400, "La password deve avere almeno 8 caratteri.");
    if (q.userByName.get(username)) return fail(res, 409, "Questo nome utente è già in uso.");
    const id = crypto.randomUUID();
    q.insertUser.run(id, username, name, hashPassword(b.password), kind, Date.now());
    db.prepare("UPDATE users SET pending = ?, company = ?, phone = ?, wants = ? WHERE id = ?")
      .run(kind === "staff" ? 1 : 0, company || null, phone || null, kind === "staff" ? (b.wants === "technician" ? "technician" : "model") : null, id);
    noteSignup(ip);
    const u = q.userById.get(id);
    writeAudit(u, "account.signup", { info: { target: name, role: kind, company } });
    startSession(req, res, u);
    return send(res, 200, { user: publicUser(u) });
  }

  // Everything below needs a signed-in user.
  const user = currentUser(req);
  if (!user) return fail(res, 401, "Accesso non effettuato.");

  // Customers have their own small API and nothing else (no sync: they never see the ledger).
  if (user.role === "client") {
    if (p === "/api/client/overview" && req.method === "GET") return send(res, 200, clientOverview(user));
    if (p === "/api/client/requests" && req.method === "POST") return clientRequest(res, user, await readJson(req, 20_000));
    const cr = p.match(/^\/api\/client\/requests\/([A-Za-z0-9_-]{1,64})\/cancel$/);
    if (cr && req.method === "POST") return clientCancel(res, user, cr[1]);
    if (p !== "/api/password") return fail(res, 403, "Non disponibile per gli account cliente.");
  }
  // A person who signed up sees nothing until the office approves them.
  // Except their own papers: the office needs the signed contract before it can say yes.
  if (user.role === "staff" && user.pending && !user.person_id && p === "/api/withdraw" && req.method === "POST") { // they changed their mind: nothing stays
    web.forget(user.id); papers.forget("u:" + user.id);
    q.deleteUserSessions.run(user.id);
    db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
    res.setHeader("Set-Cookie", sessionCookie(req, "", 0));
    return send(res, 200, { ok: true });
  }
  if (user.role === "staff" && user.pending && p !== "/api/password" && !/^\/api\/papers\/(mine|file\/)/.test(p)) return fail(res, 403, "La tua iscrizione è in attesa di approvazione da parte dell'ufficio.");

  if (p === "/api/sync" && req.method === "POST") {
    const body = await readJson(req, 8 * 1024 * 1024);
    return send(res, 200, handleSync(user, body));
  }

  const photo = p.match(/^\/api\/photos\/([A-Za-z0-9_-]{1,64})$/);
  if (photo) {
    if (req.method === "PUT") return putPhoto(req, res, user, photo[1]);
    if (req.method === "GET") return getPhoto(req, res, user, photo[1]);
    return fail(res, 405, "Metodo non consentito");
  }

  if (p === "/api/password" && req.method === "POST") {
    const b = await readJson(req, 10_000);
    const full = q.userById.get(user.id);
    if (!checkPassword(str(b.current, 200), full.pw_hash)) return fail(res, 400, "La password attuale non è corretta.");
    if (!validPassword(b.password)) return fail(res, 400, "La nuova password deve avere almeno 8 caratteri.");
    db.prepare("UPDATE users SET pw_hash = ? WHERE id = ?").run(hashPassword(b.password), user.id);
    return send(res, 200, { ok: true });
  }

  // Change history (admin only), newest first, paged by id.
  if (p === "/api/audit" && req.method === "GET") {
    if (user.role !== "admin") return fail(res, 403, "Solo gli amministratori possono vedere il registro attività.");
    const before = Math.floor(Number(url.searchParams.get("before"))) || Number.MAX_SAFE_INTEGER;
    const limit = Math.min(100, Math.max(1, Math.floor(Number(url.searchParams.get("limit"))) || 50));
    const person = str(url.searchParams.get("person"), 64), by = str(url.searchParams.get("user"), 64);
    const rows = q.auditPage.all(before, person, person, by, by, limit + 1);
    const page = rows.slice(0, limit);
    return send(res, 200, {
      entries: page.map((r) => ({ id: r.id, at: r.at, userId: r.user_id, actor: r.cur_name || r.actor, verb: r.verb, c: r.c, recId: r.rec_id, personId: r.person_id, personName: r.person_name, info: JSON.parse(r.info) })),
      next: rows.length > limit ? page[page.length - 1].id : null,
    });
  }

  // Where people said they were, for the calendar: every check-in between two times.
  // Admins see everyone; staff only themselves (nothing, if their login isn't linked).
  if (p === "/api/checkins" && req.method === "GET") {
    const from = Math.floor(Number(url.searchParams.get("from"))) || 0;
    const to = Math.min(Math.floor(Number(url.searchParams.get("to"))) || 0, from + 62 * 864e5);
    const only = user.role === "admin" ? "" : user.person_id || "\u0000";
    const rows = to > from ? q.checkins.all(from, to, only, only) : [];
    return send(res, 200, { checkins: rows.map((r) => ({ at: r.at, personId: r.person_id, location: JSON.parse(r.info).location || "" })).filter((c) => c.location) });
  }

  if (await portfolios.handle(req, res, user, p, url)) return;
  if (await web.handle(req, res, user, p, url)) return;
  if (await papers.handle(req, res, user, p, url)) return;
  if (p.startsWith("/api/reminders")) return remindersApi(req, res, user, p);
  if (p.startsWith("/api/billing")) return billingApi(req, res, user, p);
  if (p === "/api/mail" || p.startsWith("/api/mail/")) return mailApi(req, res, user, p);
  if (p.startsWith("/api/payment-reminders")) return paymentRemindersApi(req, res, user, p);

  // Account management (admin only).
  if (p.startsWith("/api/users")) {
    if (user.role !== "admin") return fail(res, 403, "Solo gli amministratori gestiscono gli account.");
    if (p === "/api/users" && req.method === "GET") return send(res, 200, { users: q.users.all() });
    if (p === "/api/users" && req.method === "POST") {
      const b = await readJson(req, 10_000);
      const username = str(b.username, 40).trim(), name = str(b.name, 80).trim();
      const role = b.role === "admin" ? "admin" : b.role === "client" ? "client" : "staff";
      const company = role === "client" ? str(b.company, 80).trim() : "";
      if (!validUsername(username)) return fail(res, 400, "Nome utente: 3–40 tra lettere, numeri o . _ @ -");
      if (!name) return fail(res, 400, "Inserisci il nome della persona.");
      if (role === "client" && !company) return fail(res, 400, "Inserisci il nome del cliente.");
      if (!validPassword(b.password)) return fail(res, 400, "La password deve avere almeno 8 caratteri.");
      if (q.userByName.get(username)) return fail(res, 409, "Questo nome utente è già in uso.");
      const id = crypto.randomUUID();
      q.insertUser.run(id, username, name, hashPassword(b.password), role, Date.now());
      if (company) db.prepare("UPDATE users SET company = ?, client_name = ? WHERE id = ?").run(company, company, id);
      writeAudit(user, "account.add", { info: { target: name, role } });
      return send(res, 200, { ok: true, id });
    }
    const m = p.match(/^\/api\/users\/([A-Za-z0-9-]{1,64})$/);
    if (m && req.method === "POST") {
      const target = q.userById.get(m[1]);
      if (!target) return fail(res, 404, "Account non trovato.");
      const b = await readJson(req, 10_000);
      if (target.id === user.id && (b.disabled || (b.role && b.role !== "admin"))) return fail(res, 400, "Non puoi disattivare o declassare il tuo account.");
      let personId;
      if (b.personId !== undefined) {
        personId = b.personId ? String(b.personId) : null;
        if (personId) {
          const rec = ID_RE.test(personId) && q.getRec.get("people", personId);
          if (!rec || rec.deleted) return fail(res, 400, "Questa persona non è in elenco.");
          const other = db.prepare("SELECT name FROM users WHERE person_id = ? AND id != ?").get(personId, target.id);
          if (other) return fail(res, 409, `${JSON.parse(rec.data).name} is already linked to ${other.name}'s login.`);
        }
      }
      const tgt = { target: target.name };
      if (b.password !== undefined) {
        if (!validPassword(b.password)) return fail(res, 400, "La password deve avere almeno 8 caratteri.");
        db.prepare("UPDATE users SET pw_hash = ? WHERE id = ?").run(hashPassword(b.password), target.id);
        if (target.id !== user.id) q.deleteUserSessions.run(target.id);
        writeAudit(user, "account.password", { info: tgt });
      }
      if (b.pending === false && target.pending) {
        if (web.applicant(target.id) && !papers.signed(target)) return fail(res, 409, "Prima carica il contratto firmato: Sito → Candidature.");
        db.prepare("UPDATE users SET pending = 0 WHERE id = ?").run(target.id);
        writeAudit(user, "account.approve", { info: tgt });
      }
      if (typeof b.clientName === "string" && target.role === "client" && str(b.clientName, 80).trim() !== (target.client_name || "")) {
        const cn = str(b.clientName, 80).trim();
        db.prepare("UPDATE users SET client_name = ? WHERE id = ?").run(cn || null, target.id);
        writeAudit(user, "account.client", { info: { ...tgt, client: cn } });
      }
      if ((b.role === "admin" || b.role === "staff") && b.role !== target.role && target.role !== "client") {
        db.prepare("UPDATE users SET role = ? WHERE id = ?").run(b.role, target.id);
        writeAudit(user, "account.role", { info: { ...tgt, role: b.role } });
      }
      if (typeof b.disabled === "boolean" && b.disabled !== !!target.disabled) {
        db.prepare("UPDATE users SET disabled = ? WHERE id = ?").run(b.disabled ? 1 : 0, target.id);
        if (b.disabled) q.deleteUserSessions.run(target.id);
        writeAudit(user, b.disabled ? "account.disable" : "account.enable", { info: tgt });
      }
      if (personId !== undefined && personId !== (target.person_id || null)) {
        db.prepare("UPDATE users SET person_id = ? WHERE id = ?").run(personId, target.id);
        if (personId) papers.adopt(target.id, personId);
        writeAudit(user, personId ? "account.link" : "account.unlink", { personId: personId || target.person_id || null, info: tgt });
      }
      return send(res, 200, { ok: true });
    }
  }

  return fail(res, 404, "Non trovato.");
}

// ---------- Mail account ----------
// Emails go out from the account an admin sets in Impostazioni → Account di posta. Until one is saved
// there, the one in the environment is used, if any:
//   SMTP_HOST, SMTP_PORT (465 = TLS from the start, 587 = STARTTLS), SMTP_USER, SMTP_PASS,
//   MAIL_FROM ("Lumia <ufficio@example.com>", defaults to SMTP_USER), REMINDER_TZ (Europe/Rome).
const ENV_MAIL = (() => {
  const host = process.env.SMTP_HOST || "", port = Number(process.env.SMTP_PORT) || 465, user = process.env.SMTP_USER || "", from = process.env.MAIL_FROM || user;
  if (!host || !/@/.test(from)) return null;
  return { source: "server", host, port, security: port === 465 ? "tls" : "starttls", user, pass: process.env.SMTP_PASS || "",
    name: from.includes("<") ? from.split("<")[0].trim().replace(/^"|"$/g, "") : "", addr: (/<([^>]+)>/.exec(from)?.[1] || from).trim(), replyTo: "" };
})();
// The password saved in the app is encrypted with a key kept in a file of its own, so a copy of the
// database (the daily backups are one) doesn't give it away. No browser ever receives it back.
const MAIL_KEY_FILE = path.join(DATA_DIR, "mail.key");
function mailKey(create) {
  try { const k = Buffer.from(fs.readFileSync(MAIL_KEY_FILE, "utf8").trim(), "base64"); if (k.length === 32) return k; } catch { /* not there yet */ }
  if (!create) return null;
  const k = crypto.randomBytes(32);
  fs.writeFileSync(MAIL_KEY_FILE, k.toString("base64") + "\n", { mode: 0o600 });
  return k;
}
function seal(text) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv("aes-256-gcm", mailKey(true), iv), out = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), out].map((b) => b.toString("base64")).join(".");
}
function unseal(v) { // null: the key is gone or isn't the one it was saved with
  try {
    const [iv, tag, out] = String(v).split(".").map((x) => Buffer.from(x, "base64")), d = crypto.createDecipheriv("aes-256-gcm", mailKey(false), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(out), d.final()]).toString("utf8");
  } catch { return null; }
}
function mailAccount() {
  const m = kvGet("mail", null);
  if (!m) return ENV_MAIL;
  const pass = m.pass ? unseal(m.pass) : "";
  return pass === null ? null : { ...m, source: "app", pass };
}
const REMIND_TZ = process.env.REMINDER_TZ || "Europe/Rome";
const mailReady = () => !!mailAccount();
const EMAIL_RE = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[A-Za-z]{2,}$/;
const mailFrom = () => mailAccount()?.addr || "";

db.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
const kvGet = (k, d) => { const r = db.prepare("SELECT v FROM kv WHERE k = ?").get(k); return r ? JSON.parse(r.v) : d; };
const kvSet = (k, v) => db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, JSON.stringify(v));
const REMIND_DEFAULT = { on: false, to: [], day: 1, hour: 9, subject: "", message: "" }; // day: 1 = Monday … 7 = Sunday; no subject or message = the usual ones
const remindCfg = () => ({ ...REMIND_DEFAULT, ...kvGet("reminder", {}) });

// Subjects and messages can be rewritten in Impostazioni; words in braces are filled in for each email.
const OFFICE_VARS = ["agenzia", "data", "totale", "clienti", "lavori"], CLIENT_VARS = ["cliente", "referente", "agenzia", "data", "totale", "lavori"];
const fillVars = (t, vars) => t.replace(/\{([a-z]+)\}/gi, (m, k) => vars[k.toLowerCase()] ?? m);
const countOf = (n, one, many) => `${n} ${n === 1 ? one : many}`;
// Reads a subject and message from a request; returns what's wrong with them, if anything.
function readTexts(b, prev, allowed) {
  const subject = b.subject === undefined ? prev.subject : str(b.subject, 150).replace(/\s+/g, " ").trim(), message = b.message === undefined ? prev.message : str(b.message, 3000).replace(/\r\n?/g, "\n").trim();
  const bad = [...`${subject}\n${message}`.matchAll(/\{([^{}\n]*)\}/g)].map((x) => x[1]).find((k) => !allowed.includes(k.toLowerCase()));
  return { subject, message, error: bad === undefined ? "" : `Il campo {${bad}} non esiste. Puoi usare: ${allowed.map((k) => `{${k}}`).join(", ")}.` };
}

// What a mail server's refusal usually means, for whoever is setting the account up.
function mailProblem(e) {
  const m = String(e.message || e), c = e.code || "";
  const why = /^53[045] /.test(m) ? "il server di posta non accetta il nome utente o la password"
    : c === "ENOTFOUND" || c === "EAI_AGAIN" ? "server di posta non trovato, controlla il nome"
    : c === "ECONNREFUSED" || c === "ETIMEDOUT" || c === "EHOSTUNREACH" ? "il server di posta non risponde su questa porta"
    : /WRONG_VERSION_NUMBER|packet length too long/i.test(c + m) ? "il tipo di connessione non è quello di questa porta (di solito 465 = TLS, 587 = STARTTLS)"
    : /CERT|certificate|ALTNAME/i.test(c + m) ? "il certificato del server di posta non è valido per questo nome" : "";
  return new Error(`Invio non riuscito: ${why ? `${why} (${m})` : m}`);
}
// A small SMTP client (no dependencies): TLS from the start or STARTTLS; plain text only to this machine.
function smtpSend({ to, subject, text, html, auto = false }, acc = mailAccount()) {
  if (!acc) return Promise.reject(new Error("Manca l'account di posta: impostalo in Impostazioni → Account di posta."));
  return new Promise((resolve, reject) => {
    const local = ["127.0.0.1", "localhost", "::1"].includes(acc.host), servername = net.isIP(acc.host) ? undefined : acc.host;
    let sock, buf = "", pending = [], waiters = [], broken = null, done = false;
    const finish = (e) => { if (done) return; done = true; try { sock?.destroy(); } catch { /* gone */ } e ? reject(e) : resolve(); };
    const attach = (s) => {
      s.setEncoding("utf8");
      s.setTimeout(30_000, () => s.destroy(new Error("il server di posta non risponde")));
      s.on("data", (d) => {
        buf += d;
        let m;
        while ((m = /^((?:\d{3}-[^\r\n]*\r?\n)*\d{3}(?: [^\r\n]*)?\r?\n)/.exec(buf))) {
          buf = buf.slice(m[0].length);
          const lines = m[0].trimEnd().split(/\r?\n/), r = { code: Number(lines.at(-1).slice(0, 3)), text: lines.map((l) => l.slice(4)).join("\n") };
          waiters.length ? waiters.shift().res(r) : pending.push(r);
        }
      });
      const gone = (e) => { broken = e || new Error("connessione chiusa dal server di posta"); while (waiters.length) waiters.shift().rej(broken); };
      s.on("error", gone); s.on("close", () => gone());
    };
    const read = () => (pending.length ? Promise.resolve(pending.shift()) : broken ? Promise.reject(broken) : new Promise((res, rej) => waiters.push({ res, rej })));
    const cmd = async (line, ok) => {
      if (line != null) sock.write(line + "\r\n");
      const r = await read();
      if (!ok.includes(r.code)) throw new Error(`${r.code} ${r.text.replace(/\s+/g, " ").slice(0, 200)}`);
      return r;
    };
    (async () => {
      sock = acc.security === "tls" ? tls.connect({ host: acc.host, port: acc.port, servername }) : net.connect({ host: acc.host, port: acc.port });
      attach(sock);
      await cmd(null, [220]);
      let ehlo = await cmd("EHLO lumia", [250]);
      if (acc.security !== "tls") {
        if (/^STARTTLS\b/im.test(ehlo.text)) {
          await cmd("STARTTLS", [220]);
          const raw = sock; raw.removeAllListeners(); broken = null;
          buf = ""; pending = []; // nothing sent before the encryption counts after it
          sock = tls.connect({ socket: raw, host: acc.host, servername }); // host: the name or address the certificate must match
          attach(sock);
          await new Promise((res, rej) => { sock.once("secureConnect", res); sock.once("error", rej); });
          ehlo = await cmd("EHLO lumia", [250]);
        } else if (!local) throw new Error("il server di posta non offre una connessione cifrata (STARTTLS)");
      }
      if (acc.user) {
        if (/AUTH[ =][^\n]*PLAIN/i.test(ehlo.text) || !/AUTH[ =][^\n]*LOGIN/i.test(ehlo.text)) await cmd(`AUTH PLAIN ${Buffer.from(`\0${acc.user}\0${acc.pass}`).toString("base64")}`, [235]);
        else { await cmd("AUTH LOGIN", [334]); await cmd(Buffer.from(acc.user).toString("base64"), [334]); await cmd(Buffer.from(acc.pass).toString("base64"), [235]); }
      }
      await cmd(`MAIL FROM:<${acc.addr}>`, [250]);
      for (const t of to) await cmd(`RCPT TO:<${t}>`, [250, 251]);
      await cmd("DATA", [354]);
      await cmd(mimeMessage({ to, subject, text, html, auto }, acc) + "\r\n.", [250]);
      await cmd("QUIT", [221]).catch(() => {});
    })().then(() => finish(), (e) => finish(mailProblem(e)));
  });
}
function mimeMessage({ to, subject, text, html, auto }, acc) {
  // Accented headers go in encoded words of at most 75 characters, one per line.
  const word = (s) => {
    if (/^[\x20-\x7e]*$/.test(s)) return s;
    const parts = [""];
    for (const ch of s) { if (Buffer.byteLength(parts.at(-1) + ch) > 45) parts.push(""); parts[parts.length - 1] += ch; }
    return parts.map((x) => `=?UTF-8?B?${Buffer.from(x).toString("base64")}?=`).join("\r\n ");
  };
  const b64 = (s) => Buffer.from(s, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
  const name = /^[\x20-\x7e]*$/.test(acc.name) && /[^A-Za-z0-9 '&_-]/.test(acc.name) ? `"${acc.name.replace(/["\\]/g, "\\$&")}"` : word(acc.name);
  const from = acc.name ? `${name} <${acc.addr}>` : acc.addr, b = "lumia-" + crypto.randomUUID();
  return [
    `From: ${from}`, `To: ${to.join(", ")}`, ...(acc.replyTo ? [`Reply-To: ${acc.replyTo}`] : []), `Subject: ${word(subject)}`, `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${acc.addr.split("@")[1] || "lumia"}>`, "MIME-Version: 1.0",
    ...(auto ? ["Auto-Submitted: auto-generated"] : []), // out-of-office replies stay away from automatic emails
    `Content-Type: multipart/alternative; boundary="${b}"`, "",
    `--${b}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(text),
    `--${b}`, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(html), `--${b}--`,
  ].join("\r\n");
}

// Today in the office's time zone, and the weekday (1 = Monday) and hour there.
function officeNow(at = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: REMIND_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(at).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, weekday: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(p.weekday) + 1, hour: Number(p.hour) };
}
const addDaysIso = (d, n) => { const t = new Date(d + "T12:00:00Z"); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };

// Which clients paid and which didn't: the same rules as the office's Agenzia tab.
// What the office's screens work out from the ledger, for the emails the server writes.
function ledgerTools() {
  const set = q.getRec.get("settings", "main"), settings = set && !set.deleted ? JSON.parse(set.data) : {};
  const fmt = new Intl.NumberFormat("it-IT", { style: "currency", currency: settings.currency || "EUR" });
  const money = (v) => fmt.format(Math.round((Number(v) || 0) * 100) / 100);
  const day = (d) => (d ? new Date(d + "T12:00:00Z").toLocaleDateString("it-IT", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }) : "");
  const jobs = q.liveRecs.all("jobs").map((r) => JSON.parse(r.data));
  const hours = new Map();
  for (const r of q.liveRecs.all("shifts")) {
    const s = JSON.parse(r.data);
    if (s.jobId && (!s.approval || s.approval === "approved")) hours.set(s.jobId, (hours.get(s.jobId) || 0) + (Number(s.hours) || 0));
  }
  const end = (j) => (j.endDate > j.date ? j.endDate : j.date || "");
  const billed = (j) => (j.billing === "hourly" ? (hours.get(j.id) || 0) * (Number(j.clientRate) || 0) : Number(j.fee) || 0);
  const hasAmount = (j) => Number(j.billing === "hourly" ? j.clientRate : j.fee) > 0;
  const name = (j) => [j.title, j.client].filter(Boolean).join(" · ") || "Lavoro senza titolo";
  const range = (j) => (end(j) > j.date ? `${day(j.date)} – ${day(end(j))}` : day(j.date));
  return { settings, money, day, jobs, hours, end, billed, hasAmount, name, range, agency: String(settings.agencyName || "").trim() || "Lumia" };
}
const escHtml = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

function paymentReport(now = new Date()) {
  const today = officeNow(now).day, weekAgo = addDaysIso(today, -7), cfg = remindCfg();
  const { money, day, jobs, end, billed, hasAmount, name, agency } = ledgerTools();
  const open = jobs.filter((j) => j.invoiceStatus !== "paid" && !j.archived && end(j) && end(j) <= today);
  const unpaid = open.filter((j) => hasAmount(j) && billed(j) > 0.004).sort((a, b) => end(a).localeCompare(end(b)));
  const noAmount = open.filter((j) => !hasAmount(j));
  // Billed by the hour with a rate, but no approved hours yet: worth nothing so far, and easy to forget.
  const noHours = open.filter((j) => hasAmount(j) && !(billed(j) > 0.004)).sort((a, b) => end(a).localeCompare(end(b)));
  const toCheck = noAmount.length + noHours.length;
  const paidWeek = jobs.filter((j) => j.invoiceStatus === "paid" && j.clientPaidAt && j.clientPaidAt > weekAgo && j.clientPaidAt <= today).sort((a, b) => b.clientPaidAt.localeCompare(a.clientPaidAt));
  const byClient = new Map();
  for (const j of unpaid) {
    const k = (j.client || "").trim().toLowerCase() || "\u0000";
    if (!byClient.has(k)) byClient.set(k, { client: (j.client || "").trim() || "Senza cliente", jobs: [], total: 0 });
    const c = byClient.get(k); c.jobs.push(j); c.total += billed(j);
  }
  const clients = [...byClient.values()].sort((a, b) => b.total - a.total);
  const total = clients.reduce((t, c) => t + c.total, 0);
  const METHOD = { "Bank transfer": "bonifico", Cash: "contanti", Card: "carta", Other: "altro" };
  const since = (j) => { const n = Math.round((Date.parse(today) - Date.parse(end(j))) / 864e5); return n <= 0 ? "concluso oggi" : n === 1 ? "da 1 giorno" : `da ${n} giorni`; };
  const inv = (j) => (j.invoiceStatus === "invoiced" ? "fatturato" : "non ancora fatturato");
  const link = ADMIN_URL && /^https?:/.test(ADMIN_URL) ? ADMIN_URL + "#agency" : "";
  const checkText = toCheck === 1 ? "1 lavoro concluso" : `${toCheck} lavori conclusi`;
  const vars = { agenzia: agency, data: day(today), totale: money(total), clienti: countOf(clients.length, "cliente", "clienti"), lavori: countOf(unpaid.length, "lavoro", "lavori") };
  const message = fillVars(cfg.message, vars);
  // Who gets an automatic payment reminder next, so whoever has already paid can be marked first.
  const pr = payRemindCfg(), next = pr.on ? nextPayReminder(pr, officeNow(now)) : "", plan = next ? payReminderPlan(pr, next) : [];
  const willGet = plan.filter((c) => c.send), wont = plan.filter((c) => !c.send && c.tell);
  const nextText = next ? `${WEEKDAY_IT[pr.day - 1]} ${day(next)} alle ${String(pr.hour).padStart(2, "0")}:00` : "";
  const subject = cfg.subject ? fillVars(cfg.subject, vars) : unpaid.length ? `Lumia · ${money(total)} da incassare da ${clients.length} ${clients.length === 1 ? "cliente" : "clienti"}` : toCheck ? `Lumia · ${checkText} da controllare` : "Lumia · tutti i clienti hanno pagato";
  const intro = unpaid.length ? `Oggi (${day(today)}) i clienti devono ancora ${money(total)} per ${unpaid.length} ${unpaid.length === 1 ? "lavoro concluso" : "lavori conclusi"}.` : toCheck ? `Oggi (${day(today)}) non risultano importi da incassare, ma ${checkText} ${toCheck === 1 ? "è" : "sono"} da controllare.` : `Oggi (${day(today)}) nessun cliente deve pagare lavori conclusi.`;
  const text = [
    "Promemoria settimanale dei pagamenti dei clienti", "", ...(message ? [message, ""] : []), intro, "",
    ...(clients.length ? ["DA INCASSARE", ...clients.flatMap((c) => [`${c.client}: ${money(c.total)}`, ...c.jobs.map((j) => `  - ${name(j)} (${day(end(j))}): ${money(billed(j))}, ${inv(j)}, ${since(j)}`)]), ""] : []),
    ...(noAmount.length ? ["SENZA IMPORTO DEL CLIENTE (da inserire)", ...noAmount.map((j) => `  - ${name(j)} (${day(end(j))})`), ""] : []),
    ...(noHours.length ? ["A ORE, SENZA ORE APPROVATE (da controllare)", ...noHours.map((j) => `  - ${name(j)} (${day(end(j))}): ${money(j.clientRate)} / h`), ""] : []),
    ...(paidWeek.length ? ["PAGATI NEGLI ULTIMI 7 GIORNI", ...paidWeek.map((j) => `  - ${name(j)}: ${money(billed(j))}, il ${day(j.clientPaidAt)}${j.clientPayMethod ? `, ${METHOD[j.clientPayMethod] || j.clientPayMethod}` : ""}`), ""] : ["Nessun pagamento segnato negli ultimi 7 giorni.", ""]),
    ...(willGet.length ? [`PROMEMORIA AUTOMATICO AI CLIENTI (${nextText})`, ...willGet.map((c) => `  - ${c.client}: ${c.total}`), "  Se qualcuno ha già pagato, segnalo prima: non lo riceverà.", ""] : []),
    ...(wont.length ? ["NON RICEVONO IL PROMEMORIA AUTOMATICO", ...wont.map((c) => `  - ${c.client}: ${c.why}`), ""] : []),
    link ? `Apri l'ufficio: ${link}` : "", "Quando un cliente paga, segnalo nel lavoro con «Ha pagato».",
  ].join("\n");
  const e = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const td = 'style="padding:6px 8px;border-bottom:1px solid #e5e5e5;vertical-align:top"', tdn = 'style="padding:6px 8px;border-bottom:1px solid #e5e5e5;text-align:right;white-space:nowrap;vertical-align:top"';
  const h2 = (t) => `<h2 style="font-size:16px;margin:24px 0 8px">${t}</h2>`;
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f6f4;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
<div style="max-width:640px;margin:0 auto;background:#fff;border-radius:10px;padding:24px">
<p style="margin:0;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#666">Promemoria settimanale</p>
<h1 style="font-size:22px;margin:6px 0 12px">${unpaid.length ? `${e(money(total))} da incassare` : toCheck ? `${e(checkText)} da controllare` : "Tutti i clienti hanno pagato"}</h1>
${message ? mpara(message) : ""}<p style="margin:0 0 8px">${e(intro)}</p>
${clients.length ? h2("Da incassare") + clients.map((c) => `<table style="width:100%;border-collapse:collapse;margin:0 0 14px;font-size:14px">
<tr><th align="left" style="padding:6px 8px;background:#f1f1ee">${e(c.client)}</th><th align="right" style="padding:6px 8px;background:#f1f1ee;white-space:nowrap">${e(money(c.total))}</th></tr>
${c.jobs.map((j) => `<tr><td ${td}>${e(j.title || "Lavoro senza titolo")}<br><span style="color:#666;font-size:12px">${e(day(end(j)))} · ${e(inv(j))} · ${e(since(j))}</span></td><td ${tdn}>${e(money(billed(j)))}</td></tr>`).join("")}
</table>`).join("") : ""}
${noAmount.length ? h2("Senza importo del cliente") + `<p style="margin:0 0 6px;color:#666;font-size:13px">Lavori conclusi a cui manca quanto paga il cliente: finché manca, non risultano da incassare.</p><ul style="margin:0;padding-left:18px;font-size:14px">${noAmount.map((j) => `<li>${e(name(j))} (${e(day(end(j)))})</li>`).join("")}</ul>` : ""}
${noHours.length ? h2("A ore, senza ore approvate") + `<p style="margin:0 0 6px;color:#666;font-size:13px">Lavori conclusi pagati a ore dal cliente, ma senza ore registrate e approvate: finché mancano, non risultano da incassare.</p><ul style="margin:0;padding-left:18px;font-size:14px">${noHours.map((j) => `<li>${e(name(j))} (${e(day(end(j)))}), ${e(money(j.clientRate))} / h</li>`).join("")}</ul>` : ""}
${h2("Pagati negli ultimi 7 giorni")}${paidWeek.length ? `<table style="width:100%;border-collapse:collapse;font-size:14px">${paidWeek.map((j) => `<tr><td ${td}>${e(name(j))}<br><span style="color:#666;font-size:12px">il ${e(day(j.clientPaidAt))}${j.clientPayMethod ? ` · ${e(METHOD[j.clientPayMethod] || j.clientPayMethod)}` : ""}${j.clientPayNote ? ` · ${e(j.clientPayNote)}` : ""}</span></td><td ${tdn}>${e(money(billed(j)))}</td></tr>`).join("")}</table>` : `<p style="margin:0;color:#666;font-size:14px">Nessun pagamento segnato.</p>`}
${willGet.length ? h2("Promemoria automatico ai clienti") + `<p style="margin:0 0 6px;color:#666;font-size:13px">Parte ${e(nextText)}. Se qualcuno ha già pagato, segnalo prima: non lo riceverà.</p><ul style="margin:0;padding-left:18px;font-size:14px">${willGet.map((c) => `<li>${e(c.client)}: ${e(c.total)}</li>`).join("")}</ul>` : ""}
${wont.length ? h2("Non ricevono il promemoria automatico") + `<ul style="margin:0;padding-left:18px;font-size:14px">${wont.map((c) => `<li>${e(c.client)}: ${e(c.why)}</li>`).join("")}</ul>` : ""}
${link ? `<p style="margin:24px 0 0"><a href="${e(link)}" style="display:inline-block;background:#2b3fd6;color:#fff;text-decoration:none;padding:10px 16px;border-radius:8px;font-weight:bold">Apri l'ufficio</a></p>` : ""}
<p style="margin:18px 0 0;color:#888;font-size:12px">Quando un cliente paga, segnalo nel lavoro con «Ha pagato». Questa email arriva una volta a settimana: si cambia in Impostazioni.</p>
</div></body></html>`;
  return { subject, text, html, unpaid: unpaid.length, total };
}

let reminderBusy = false;
async function sendReport(to) {
  const r = paymentReport();
  await smtpSend({ to, subject: r.subject, text: r.text, html: r.html, auto: true });
  return r;
}
// Every few minutes: is it the chosen day and hour, and has this week's email not gone yet?
async function reminderTick() {
  if (reminderBusy) return;
  const cfg = remindCfg();
  if (!cfg.on || !cfg.to?.length || !mailReady()) return;
  const now = officeNow();
  if (now.weekday !== cfg.day || now.hour < cfg.hour) return;
  const last = kvGet("reminderLast", {});
  if (last.day === now.day && (last.ok || (last.tries || 0) >= 5 || Date.now() - (last.at || 0) < 30 * 60e3)) return;
  reminderBusy = true;
  const tries = last.day === now.day ? (last.tries || 0) + 1 : 1;
  try {
    const r = await sendReport(cfg.to);
    kvSet("reminderLast", { day: now.day, at: Date.now(), ok: true, tries, to: cfg.to.length });
    console.log(`Weekly reminder sent to ${cfg.to.length} address(es): ${r.unpaid} unpaid job(s)`);
  } catch (e) {
    kvSet("reminderLast", { day: now.day, at: Date.now(), ok: false, tries, error: e.message });
    console.error("Weekly reminder failed:", e.message);
  } finally { reminderBusy = false; }
}
const mailTick = () => Promise.all([reminderTick(), payReminderTick()].map((x) => x.catch((e) => console.error("Reminder:", e.message))));
setInterval(mailTick, Number(process.env.REMINDER_TICK_MS) || 5 * 60e3).unref(); // the env value is for tests
setTimeout(mailTick, 20e3).unref();
let lastTestMail = 0;
async function remindersApi(req, res, user, p) {
  if (user.role !== "admin") return fail(res, 403, "Solo gli amministratori.");
  const state = () => ({ ...remindCfg(), mail: mailReady(), from: mailFrom(), tz: REMIND_TZ, last: kvGet("reminderLast", null), vars: OFFICE_VARS });
  if (p === "/api/reminders" && req.method === "GET") return send(res, 200, state());
  if (p === "/api/reminders" && req.method === "POST") {
    const b = await readJson(req, 10_000);
    const to = [...new Set((Array.isArray(b.to) ? b.to : []).map((x) => str(x, 120).trim().toLowerCase()).filter(Boolean))];
    const bad = to.find((x) => !EMAIL_RE.test(x));
    if (bad) return fail(res, 400, `Questo indirizzo email non sembra valido: ${bad}`);
    if (to.length > 10) return fail(res, 400, "Al massimo 10 indirizzi.");
    const day = Math.floor(Number(b.day)), hour = Math.floor(Number(b.hour));
    if (!(day >= 1 && day <= 7) || !(hour >= 0 && hour <= 23)) return fail(res, 400, "Scegli il giorno e l'ora.");
    if (b.on && !to.length) return fail(res, 400, "Inserisci almeno un indirizzo email.");
    const { subject, message, error } = readTexts(b, remindCfg(), OFFICE_VARS);
    if (error) return fail(res, 400, error);
    kvSet("reminder", { on: !!b.on, to, day, hour, subject, message });
    writeAudit(user, "reminders.edit", { info: { on: !!b.on, n: to.length, day, hour } });
    return send(res, 200, state());
  }
  if (p === "/api/reminders/test" && req.method === "POST") {
    if (!mailReady()) return fail(res, 400, "Manca l'account di posta: impostalo in Impostazioni → Account di posta.");
    const cfg = remindCfg();
    if (!cfg.to.length) return fail(res, 400, "Salva prima almeno un indirizzo email.");
    if (Date.now() - lastTestMail < 30e3) return fail(res, 429, "Aspetta qualche secondo prima di inviare un'altra prova.");
    lastTestMail = Date.now();
    try { const r = await sendReport(cfg.to); return send(res, 200, { ok: true, unpaid: r.unpaid }); }
    catch (e) { return fail(res, 502, e.message); }
  }
  return fail(res, 404, "Non trovato.");
}

// ---------- Customers: invoice requests to the accountant, payment summaries to customers ----------
// Billing data of each customer is a synced record ("clients", office only) matched to jobs by name.
// The office's settings for these emails: who issues the invoices, and where customers pay the agency.
const BILL_DEFAULT = { to: [], holder: "", iban: "", other: "" };
const normName = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
const clientRecord = (name) => q.liveRecs.all("clients").map((r) => JSON.parse(r.data)).find((c) => normName(c.name) === normName(name)) || null;
const personRecord = (id) => { const r = id && q.getRec.get("people", id); return r && !r.deleted ? JSON.parse(r.data) : null; };
const emailList = (v, max) => [...new Set((Array.isArray(v) ? v : String(v || "").split(/[\s,;]+/)).map((x) => str(x, 120).trim().toLowerCase()).filter(Boolean))].slice(0, max + 1);
const mailBox = (eyebrow, title, inner, foot) => `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f6f4;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
<div style="max-width:640px;margin:0 auto;background:#fff;border-radius:10px;padding:24px">
<p style="margin:0;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#666">${escHtml(eyebrow)}</p>
<h1 style="font-size:22px;margin:6px 0 12px">${escHtml(title)}</h1>
${inner}
${foot ? `<p style="margin:22px 0 0;color:#888;font-size:12px">${foot}</p>` : ""}
</div></body></html>`;
const MTD = 'style="padding:6px 8px;border-bottom:1px solid #e5e5e5;vertical-align:top"', MTDN = 'style="padding:6px 8px;border-bottom:1px solid #e5e5e5;text-align:right;white-space:nowrap;vertical-align:top"';
const MTH = 'style="padding:6px 8px;background:#f1f1ee;text-align:left;font-size:12px"', MTHN = 'style="padding:6px 8px;background:#f1f1ee;text-align:right;font-size:12px"';
const mh2 = (t) => `<h2 style="font-size:16px;margin:24px 0 8px">${escHtml(t)}</h2>`;
const mpara = (t) => String(t || "").trim().split(/\n{2,}/).map((x) => `<p style="margin:0 0 10px">${escHtml(x).replace(/\n/g, "<br>")}</p>`).join("");
// The customer's billing data, one line each, as the accountant needs it.
const CLIENT_FIELDS = [["company", "Ragione sociale"], ["vat", "Partita IVA"], ["cf", "Codice fiscale"], ["address", "Indirizzo"], ["zip", "CAP"], ["city", "Città"], ["province", "Provincia"], ["country", "Paese"], ["sdi", "Codice destinatario (SDI)"], ["pec", "PEC"], ["email", "Email"], ["contact", "Referente"], ["notes", "Note per la fattura"]];
const clientMissing = (c) => [!(c?.company || "").trim() && "ragione sociale", !(c?.vat || c?.cf || "").trim() && "partita IVA o codice fiscale", !(c?.address || "").trim() && "indirizzo", !(c?.sdi || c?.pec || "").trim() && "codice SDI o PEC"].filter(Boolean);

// Jobs of one customer by id, as they are on the server (an edit not yet synced isn't here).
function clientJobs(client, ids) {
  const want = [...new Set((Array.isArray(ids) ? ids : []).map(String))].slice(0, 200);
  const out = [];
  for (const id of want) {
    const r = ID_RE.test(id) && q.getRec.get("jobs", id), j = r && !r.deleted ? JSON.parse(r.data) : null;
    if (!j || normName(j.client) !== normName(client)) return null;
    out.push(j);
  }
  return out;
}

function invoiceMail(client, jobs, note) {
  const L = ledgerTools(), c = clientRecord(client), miss = clientMissing(c);
  jobs.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  const total = jobs.reduce((t, j) => t + L.billed(j), 0);
  const detail = (j) => (j.billing === "hourly" ? `${String(Math.round((L.hours.get(j.id) || 0) * 100) / 100).replace(".", ",")} ore × ${L.money(j.clientRate)}` : "compenso fisso");
  const who = (c?.company || "").trim() || client;
  const subject = `Richiesta fattura · ${who} · ${L.money(total)}`;
  const data = CLIENT_FIELDS.filter(([k]) => k !== "notes").map(([k, l]) => [l, String(c?.[k] || "").trim()]);
  const text = [
    `Richiesta di fattura da ${L.agency}`, "",
    `Cliente: ${client}`, ...data.map(([l, v]) => `${l}: ${v || "—"}`), ...(c?.notes ? [`Note per la fattura: ${c.notes}`] : []),
    ...(miss.length ? ["", `ATTENZIONE: mancano ${miss.join(", ")}.`] : []), "",
    "LAVORI DA FATTURARE", ...jobs.map((j) => `- ${L.range(j)} · ${j.title || "Lavoro senza titolo"}${j.location ? ` · ${j.location}` : ""} · ${detail(j)}: ${L.money(L.billed(j))}`),
    `Totale: ${L.money(total)}`, "", "Gli importi sono quelli registrati in Lumia, senza IVA né ritenute: applicale secondo il caso.",
    ...(note ? ["", "NOTA", note] : []),
  ].join("\n");
  const html = mailBox(`Richiesta di fattura · ${L.agency}`, `Fattura per ${who}: ${L.money(total)}`,
    `${note ? mpara(note) : ""}
${miss.length ? `<p style="margin:0 0 10px;padding:8px 10px;background:#fff4e5;border-radius:6px;color:#8a4b00;font-size:14px">Mancano: ${escHtml(miss.join(", "))}.</p>` : ""}
${mh2("Dati del cliente")}<table style="width:100%;border-collapse:collapse;font-size:14px">
<tr><td ${MTD}>Cliente in Lumia</td><td ${MTD}><b>${escHtml(client)}</b></td></tr>
${data.map(([l, v]) => `<tr><td ${MTD} width="40%">${escHtml(l)}</td><td ${MTD}>${v ? escHtml(v) : '<span style="color:#999">—</span>'}</td></tr>`).join("")}
${c?.notes ? `<tr><td ${MTD}>Note per la fattura</td><td ${MTD}>${escHtml(c.notes).replace(/\n/g, "<br>")}</td></tr>` : ""}
</table>
${mh2("Lavori da fatturare")}<table style="width:100%;border-collapse:collapse;font-size:14px">
<tr><th ${MTH}>Lavoro</th><th ${MTHN}>Importo</th></tr>
${jobs.map((j) => `<tr><td ${MTD}>${escHtml(j.title || "Lavoro senza titolo")}<br><span style="color:#666;font-size:12px">${escHtml(L.range(j))}${j.location ? ` · ${escHtml(j.location)}` : ""} · ${escHtml(detail(j))}</span></td><td ${MTDN}>${escHtml(L.money(L.billed(j)))}</td></tr>`).join("")}
<tr><td ${MTD}><b>Totale</b></td><td ${MTDN}><b>${escHtml(L.money(total))}</b></td></tr></table>`,
    "Gli importi sono quelli registrati in Lumia, senza IVA né ritenute: applicale secondo il caso.");
  return { subject, text, html, total, missing: miss };
}

// To the customer: what is still to pay and to whom, and what they have already paid.
// texts: the subject and message of an automatic reminder, still with their words in braces.
function customerMail(client, owe, paid, message, { texts = null, L = ledgerTools() } = {}) {
  const c = clientRecord(client), bill = kvGet("billing", BILL_DEFAULT);
  const METHOD = { "Bank transfer": "bonifico", Cash: "contanti", Card: "carta", Other: "altro" };
  owe.sort((a, b) => (a.date || "").localeCompare(b.date || "")); paid.sort((a, b) => (b.clientPaidAt || "").localeCompare(a.clientPaidAt || ""));
  const direct = (j) => j.clientPays === "models";
  // What goes to whom for each job still to pay: the agency's part, and for jobs paid to the models directly, each model's fee.
  const lines = owe.map((j) => {
    const toAgency = L.billed(j), models = direct(j) ? (j.people || []).map(personRecord).filter((p) => p && p.role !== "technician").map((p) => ({ p, fee: j.modelPay?.[p.id] ?? null })) : [];
    return { j, toAgency, models };
  });
  const agencyTotal = lines.reduce((t, x) => t + x.toAgency, 0);
  const modelTotal = lines.reduce((t, x) => t + x.models.reduce((s, m) => s + (Number(m.fee) || 0), 0), 0);
  const total = agencyTotal + modelTotal;
  const hasAgencyCoords = !!(bill.iban || bill.other);
  const problems = [];
  if (agencyTotal > 0.004 && !hasAgencyCoords) problems.push("mancano le coordinate di pagamento dell'agenzia (Impostazioni)");
  for (const x of lines) for (const m of x.models) {
    if (m.fee == null) problems.push(`manca il compenso di ${m.p.name} per ${x.j.title || "un lavoro"}`);
    if (!(m.p.iban || m.p.payOther)) problems.push(`mancano le coordinate di pagamento di ${m.p.name}`);
  }
  const hello = (c?.contact || "").trim() || (c?.company || "").trim() || client;
  const vars = { cliente: (c?.company || "").trim() || client, referente: hello, agenzia: L.agency, data: L.day(officeNow().day), totale: L.money(total), lavori: countOf(owe.length, "lavoro", "lavori") };
  if (texts) message = fillVars(texts.message || CLIENT_MESSAGE, vars);
  const subject = texts ? fillVars(texts.subject || CLIENT_SUBJECT, vars) : owe.length ? `${L.agency} · da pagare ${L.money(total)}` : `${L.agency} · riepilogo dei pagamenti`;
  const foot = texts ? `Promemoria automatico di ${L.agency}. Se non vuoi più riceverlo, rispondi a questa email.` : "";
  const agencyHow = [bill.holder && `Intestatario: ${bill.holder}`, bill.iban && `IBAN: ${bill.iban}`, bill.other].filter(Boolean);
  const modelHow = (p) => [p.payHolder && `Intestatario: ${p.payHolder}`, p.iban && `IBAN: ${p.iban}`, p.payOther].filter(Boolean);
  const paidOf = (j) => `${L.money(L.billed(j))}${j.clientPaidAt ? `, pagato il ${L.day(j.clientPaidAt)}` : ""}${j.clientPayMethod ? ` (${METHOD[j.clientPayMethod] || j.clientPayMethod})` : ""}`;
  const text = [
    `Gentile ${hello},`, "", ...(message ? [message, ""] : []),
    ...(owe.length ? [`DA PAGARE: ${L.money(total)}`, ...lines.flatMap((x) => [
      `- ${x.j.title || "Lavoro"} (${L.range(x.j)})`,
      ...(x.toAgency > 0.004 ? [`    all'agenzia ${L.agency}: ${L.money(x.toAgency)}`] : []),
      ...x.models.map((m) => `    direttamente a ${m.p.name}: ${m.fee == null ? "importo da concordare" : L.money(m.fee)}${modelHow(m.p).length ? ` (${modelHow(m.p).join(", ")})` : ""}`),
    ]), "", ...(agencyTotal > 0.004 ? [`COME PAGARE L'AGENZIA (${L.money(agencyTotal)})`, ...agencyHow, ""] : [])] : []),
    ...(paid.length ? ["PAGAMENTI GIÀ RICEVUTI", ...paid.map((j) => `- ${j.title || "Lavoro"} (${L.range(j)}): ${paidOf(j)}`), ""] : []),
    "Per qualsiasi domanda rispondi a questa email.", "", L.agency, ...(foot ? ["", foot] : []),
  ].join("\n");
  const block = (rows) => `<p style="margin:4px 0 0;padding:10px 12px;background:#f6f6f4;border-radius:6px;font-size:14px;line-height:1.5">${rows.map(escHtml).join("<br>")}</p>`;
  const html = mailBox(L.agency, owe.length ? `Da pagare: ${L.money(total)}` : "Riepilogo dei pagamenti",
    `<p style="margin:0 0 10px">Gentile ${escHtml(hello)},</p>${message ? mpara(message) : ""}
${owe.length ? mh2("Da pagare") + `<table style="width:100%;border-collapse:collapse;font-size:14px"><tr><th ${MTH}>Lavoro</th><th ${MTH}>A chi</th><th ${MTHN}>Importo</th></tr>
${lines.map((x) => [
  ...(x.toAgency > 0.004 ? [[`all'agenzia ${L.agency}`, L.money(x.toAgency)]] : []),
  ...x.models.map((m) => [`direttamente a ${m.p.name}`, m.fee == null ? "da concordare" : L.money(m.fee)]),
].map(([to, amt], i) => `<tr><td ${MTD}>${i ? "" : `${escHtml(x.j.title || "Lavoro")}<br><span style="color:#666;font-size:12px">${escHtml(L.range(x.j))}</span>`}</td><td ${MTD}>${escHtml(to)}</td><td ${MTDN}>${escHtml(amt)}</td></tr>`).join("")).join("")}
<tr><td ${MTD} colspan="2"><b>Totale</b></td><td ${MTDN}><b>${escHtml(L.money(total))}</b></td></tr></table>
${mh2("Come pagare")}${agencyTotal > 0.004 ? `<p style="margin:0">All'agenzia <b>${escHtml(L.agency)}</b>, ${escHtml(L.money(agencyTotal))}:</p>${block(agencyHow.length ? agencyHow : ["Coordinate da richiedere all'agenzia."])}` : ""}
${lines.flatMap((x) => x.models.map((m) => `<p style="margin:12px 0 0">A <b>${escHtml(m.p.name)}</b>${m.fee == null ? "" : `, ${escHtml(L.money(m.fee))}`} per ${escHtml(x.j.title || "il lavoro")}:</p>${block(modelHow(m.p).length ? modelHow(m.p) : ["Coordinate da richiedere all'agenzia."])}`)).join("")}` : ""}
${paid.length ? mh2("Pagamenti già ricevuti") + `<table style="width:100%;border-collapse:collapse;font-size:14px"><tr><th ${MTH}>Lavoro</th><th ${MTH}>Pagato il</th><th ${MTHN}>Importo</th></tr>
${paid.map((j) => `<tr><td ${MTD}>${escHtml(j.title || "Lavoro")}<br><span style="color:#666;font-size:12px">${escHtml(L.range(j))}</span></td><td ${MTD}>${escHtml(L.day(j.clientPaidAt) || "—")}${j.clientPayMethod ? `<br><span style="color:#666;font-size:12px">${escHtml(METHOD[j.clientPayMethod] || j.clientPayMethod)}</span>` : ""}</td><td ${MTDN}>${escHtml(L.money(L.billed(j)))}</td></tr>`).join("")}
<tr><td ${MTD} colspan="2"><b>Totale pagato</b></td><td ${MTDN}><b>${escHtml(L.money(paid.reduce((t, j) => t + L.billed(j), 0)))}</b></td></tr></table>` : ""}
<p style="margin:22px 0 0">Per qualsiasi domanda rispondi a questa email.</p><p style="margin:8px 0 0">${escHtml(L.agency)}</p>`, escHtml(foot));
  return { subject, text, html, total, problems };
}

const lastClientMail = new Map(); // a double click doesn't send the same email twice
// Previews are shown in a frame from their own address: the app's own pages allow no inline styles, emails need them.
const mailPreviews = new Map();
function keepPreview(user, html) {
  const now = Date.now();
  for (const [k, v] of mailPreviews) if (v.exp < now) mailPreviews.delete(k);
  while (mailPreviews.size >= 50) mailPreviews.delete(mailPreviews.keys().next().value);
  const token = crypto.randomBytes(18).toString("base64url");
  mailPreviews.set(token, { html, uid: user.id, exp: now + 10 * 60e3 });
  return `/api/billing/preview/${token}`;
}
async function billingApi(req, res, user, p) {
  if (user.role !== "admin") return fail(res, 403, "Solo gli amministratori.");
  const pv = p.match(/^\/api\/billing\/preview\/([A-Za-z0-9_-]{24})$/);
  if (pv && req.method === "GET") {
    const v = mailPreviews.get(pv[1]);
    if (!v || v.uid !== user.id || v.exp < Date.now()) return fail(res, 404, "Anteprima scaduta: aprila di nuovo.");
    return send(res, 200, v.html, { "Content-Type": "text/html; charset=utf-8", "X-Frame-Options": "SAMEORIGIN",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; sandbox" });
  }
  const state = () => ({ ...BILL_DEFAULT, ...kvGet("billing", BILL_DEFAULT), mail: mailReady(), from: mailFrom() });
  if (p === "/api/billing" && req.method === "GET") return send(res, 200, state());
  if (p === "/api/billing" && req.method === "POST") {
    const b = await readJson(req, 10_000);
    const to = emailList(b.to, 5), bad = to.find((x) => !EMAIL_RE.test(x));
    if (bad) return fail(res, 400, `Questo indirizzo email non sembra valido: ${bad}`);
    if (to.length > 5) return fail(res, 400, "Al massimo 5 indirizzi per l'amministrazione.");
    const iban = str(b.iban, 40).replace(/\s+/g, "").toUpperCase();
    kvSet("billing", { to, holder: str(b.holder, 120).trim(), iban, other: str(b.other, 500).trim() });
    writeAudit(user, "billing.edit", { info: { n: to.length } });
    return send(res, 200, state());
  }
  if ((p === "/api/billing/invoice" || p === "/api/billing/customer") && req.method === "POST") {
    const b = await readJson(req, 50_000), client = str(b.client, 120).trim(), preview = !!b.preview;
    if (!client) return fail(res, 400, "Manca il cliente.");
    const cfg = kvGet("billing", BILL_DEFAULT);
    let mail, to;
    if (p === "/api/billing/invoice") {
      const jobs = clientJobs(client, b.jobs);
      if (!jobs) return fail(res, 409, "Alcuni lavori non sono ancora sul server: aspetta che si sincronizzino e riprova.");
      if (!jobs.length) return fail(res, 400, "Scegli almeno un lavoro da fatturare.");
      mail = invoiceMail(client, jobs, str(b.note, 2000).trim()); to = cfg.to;
      if (!preview && !to.length) return fail(res, 400, "Inserisci prima in Impostazioni l'indirizzo email dell'amministrazione.");
    } else {
      const owe = clientJobs(client, b.owe), paid = clientJobs(client, b.paid);
      if (!owe || !paid) return fail(res, 409, "Alcuni lavori non sono ancora sul server: aspetta che si sincronizzino e riprova.");
      if (!owe.length && !paid.length) return fail(res, 400, "Scegli almeno un lavoro da includere.");
      to = emailList(b.to, 5);
      const bad = to.find((x) => !EMAIL_RE.test(x));
      if (!preview && bad) return fail(res, 400, `Questo indirizzo email non sembra valido: ${bad}`);
      if (!preview && !to.length) return fail(res, 400, "Inserisci l'email del cliente.");
      if (to.length > 5) return fail(res, 400, "Al massimo 5 indirizzi.");
      mail = customerMail(client, owe, paid, str(b.message, 3000).trim());
      if (!preview && mail.problems.some((x) => x.startsWith("mancano le coordinate di pagamento dell'agenzia"))) return fail(res, 400, "Inserisci prima in Impostazioni le coordinate di pagamento dell'agenzia.");
    }
    if (preview) return send(res, 200, { subject: mail.subject, url: keepPreview(user, mail.html), to, problems: mail.problems || [], missing: mail.missing || [] });
    if (!mailReady()) return fail(res, 400, "Manca l'account di posta: impostalo in Impostazioni → Account di posta.");
    const once = `${user.id} ${p} ${normName(client)}`;
    if (Date.now() - (lastClientMail.get(once) || 0) < 10e3) return fail(res, 429, "Email appena inviata: aspetta qualche secondo prima di rimandarla.");
    lastClientMail.set(once, Date.now());
    if (lastClientMail.size > 500) lastClientMail.clear();
    try { await smtpSend({ to, subject: mail.subject, text: mail.text, html: mail.html }); }
    catch (e) { return fail(res, 502, e.message); }
    if (p === "/api/billing/customer" && (b.owe || []).length) notePayMail(client, { state: "ok", okDay: officeNow().day, day: officeNow().day, manual: true, to, n: b.owe.length, total: num(mail.total) }); // the automatic one waits its turn
    writeAudit(user, p === "/api/billing/invoice" ? "mail.invoice" : "mail.customer", { info: { client, n: (b.jobs || b.owe || []).length, paid: (b.paid || []).length, total: num(mail.total) } });
    return send(res, 200, { ok: true, to });
  }
  return fail(res, 404, "Non trovato.");
}

// ---------- Automatic payment reminders to customers ----------
// On the chosen day and hour each customer with something to pay gets one email with all of it: the same
// email as "Email al cliente", with the office's own subject and message. Off until an admin turns it on.
// Nobody is written to twice in the chosen interval, and after "max" emails about the same jobs it stops.
const PAY_REMIND_DEFAULT = { on: false, day: 3, hour: 10, every: 1, after: 7, max: 4, invoiced: true, subject: "", message: "", from: "" };
const payRemindCfg = () => ({ ...PAY_REMIND_DEFAULT, ...kvGet("payReminder", {}) });
const CLIENT_SUBJECT = "Promemoria di pagamento · {agenzia} · {totale}";
const CLIENT_MESSAGE = "ti ricordiamo che risultano ancora da pagare {totale} per {lavori}: trovi i dettagli qui sotto.\n\nSe hai già pagato, ignora questa email.";
const WEEKDAY_IT = ["lunedì", "martedì", "mercoledì", "giovedì", "venerdì", "sabato", "domenica"];
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
// What was sent: { clients: { "c <name>": { okDay, day, at, tries, state, error, to, n, total, manual } }, jobs: { id: emails } }
const payLog = () => kvGet("payReminderLog", { clients: {}, jobs: {} });
const payKey = (client) => "c " + normName(client);
function notePayMail(client, entry, jobs = []) {
  const log = payLog(), k = payKey(client);
  log.clients[k] = { ...log.clients[k], client, at: Date.now(), error: "", manual: false, ...entry };
  for (const j of jobs) log.jobs[j.id] = (log.jobs[j.id] || 0) + 1;
  kvSet("payReminderLog", log);
}
// The next day it goes out, from now on. "from" keeps a change made after today's hour from sending at once.
function nextPayReminder(cfg, now) {
  let d = now.day;
  for (let i = 0; i < 15; i++, d = addDaysIso(d, 1)) if (((now.weekday - 1 + i) % 7) + 1 === cfg.day && d >= cfg.from && (i || now.hour < cfg.hour)) return d;
  return "";
}
// Every customer with something due on that day: what they'd receive, or why they wouldn't.
// tell: the office should know, because there is something to put right.
function payReminderPlan(cfg, onDay, only = "") {
  const L = ledgerTools(), log = payLog(), by = new Map();
  for (const j of L.jobs) {
    const k = payKey(j.client), end = L.end(j);
    if (k === "c " || (only && k !== only) || j.invoiceStatus === "paid" || j.archived || !ISO_DAY.test(end) || !(L.billed(j) > 0.004)) continue;
    if ((cfg.invoiced && j.invoiceStatus !== "invoiced") || daysBetween(end, onDay) < cfg.after) continue;
    if (!by.has(k)) by.set(k, { key: k, client: String(j.client).trim(), jobs: [] });
    by.get(k).jobs.push(j);
  }
  return [...by.values()].map((x) => {
    const rec = clientRecord(x.client), last = log.clients[x.key], to = emailList(rec?.email, 5), mail = customerMail(x.client, x.jobs, [], "", { texts: cfg, L });
    const [why, tell] = rec?.noReminders ? ["promemoria automatici disattivati", false]
      : !to.length ? ["manca l'email nei dati di fatturazione", true]
      : to.length > 5 || to.some((t) => !EMAIL_RE.test(t)) ? ["l'email nei dati di fatturazione non è valida", true]
      : mail.problems.length ? [[...new Set(mail.problems)].join("; "), true]
      : cfg.max && x.jobs.every((j) => (log.jobs[j.id] || 0) >= cfg.max) ? [`già ricordato ${cfg.max === 1 ? "una volta" : `${cfg.max} volte`}, conviene sentirlo di persona`, true]
      : last?.okDay && daysBetween(last.okDay, onDay) < cfg.every * 7 ? [`già scritto il ${L.day(last.okDay)}`, false] : ["", false];
    return { ...x, to, mail, total: L.money(mail.total), send: !why, why, tell };
  }).sort((a, b) => b.mail.total - a.mail.total);
}
let payBusy = false;
async function payReminderTick() {
  const cfg = payRemindCfg(), now = officeNow();
  if (payBusy || !cfg.on || now.weekday !== cfg.day || now.hour < cfg.hour || now.day < cfg.from || !mailReady()) return;
  payBusy = true;
  try {
    for (const { key } of payReminderPlan(cfg, now.day).filter((c) => c.send)) {
      if (!payRemindCfg().on) break; // turned off meanwhile
      const c = payReminderPlan(cfg, now.day, key)[0], last = payLog().clients[key]; // again: they may have been marked as paid meanwhile
      if (!c?.send) continue;
      const today = last?.day === now.day;
      // "sending" is left by a stop halfway: it may have gone, and once too few is better than twice.
      if (today && (last.state === "sending" || last.tries >= 5 || Date.now() - last.at < 30 * 60e3)) continue;
      const entry = { day: now.day, tries: today ? last.tries + 1 : 1, to: c.to, n: c.jobs.length, total: num(c.mail.total) };
      notePayMail(c.client, { ...entry, state: "sending" });
      try {
        await smtpSend({ to: c.to, subject: c.mail.subject, text: c.mail.text, html: c.mail.html, auto: true });
        notePayMail(c.client, { ...entry, state: "ok", okDay: now.day }, c.jobs);
        writeAudit({ id: null, name: "Lumia" }, "mail.payreminder", { info: { client: c.client, n: entry.n, total: entry.total } });
      } catch (e) {
        notePayMail(c.client, { ...entry, state: "failed", error: e.message });
        console.error("Payment reminder failed:", e.message);
      }
    }
  } finally { payBusy = false; }
}
let lastPayTest = 0;
async function paymentRemindersApi(req, res, user, p) {
  if (user.role !== "admin") return fail(res, 403, "Solo gli amministratori.");
  const state = () => {
    const cfg = payRemindCfg(), now = officeNow(), next = nextPayReminder(cfg, now), L = ledgerTools();
    const log = Object.values(payLog().clients).filter((x) => !x.manual).sort((a, b) => b.at - a.at).slice(0, 15);
    return { ...cfg, mail: mailReady(), from: mailFrom(), next, vars: CLIENT_VARS, defaults: { subject: CLIENT_SUBJECT, message: CLIENT_MESSAGE }, testTo: testAddresses(),
      plan: payReminderPlan(cfg, next).map((c) => ({ client: c.client, to: c.to, n: c.jobs.length, total: c.total, send: c.send, why: c.why })),
      // Finished, unpaid, but not marked Fatturato: left out while "only invoiced" is on.
      notInvoiced: cfg.invoiced ? L.jobs.filter((j) => j.invoiceStatus !== "paid" && j.invoiceStatus !== "invoiced" && !j.archived && L.end(j) && L.end(j) <= now.day && L.billed(j) > 0.004).length : 0,
      log: log.map((x) => ({ client: x.client, day: x.day, ok: x.state === "ok", error: x.error || (x.state === "sending" ? "interrotto a metà: potrebbe essere partito" : ""), to: x.to })) };
  };
  // The first customer who would get one, or a made-up one while there's nobody.
  const sample = (texts) => {
    const cfg = payRemindCfg(), c = payReminderPlan(cfg, nextPayReminder(cfg, officeNow())).sort((a, b) => b.send - a.send)[0];
    return c ? customerMail(c.client, c.jobs, [], "", { texts })
      : customerMail("Cliente di esempio", [{ id: "esempio", title: "Servizio fotografico", date: addDaysIso(officeNow().day, -15), billing: "flat", fee: 500, people: [] }], [], "", { texts });
  };
  const testAddresses = () => { const to = remindCfg().to; return to.length ? to : [mailFrom()].filter(Boolean); };
  if (p === "/api/payment-reminders" && req.method === "GET") return send(res, 200, state());
  if (p === "/api/payment-reminders" && req.method === "POST") {
    const b = await readJson(req, 20_000), whole = (v, min, max) => { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : null; };
    const day = whole(b.day, 1, 7), hour = whole(b.hour, 0, 23), every = whole(b.every, 1, 8), after = whole(b.after, 0, 365), max = whole(b.max, 0, 52);
    if (day === null || hour === null) return fail(res, 400, "Scegli il giorno e l'ora.");
    if (every === null || after === null || max === null) return fail(res, 400, "Controlla ogni quanto, dopo quanti giorni e quante volte.");
    const { subject, message, error } = readTexts(b, payRemindCfg(), CLIENT_VARS);
    if (error) return fail(res, 400, error);
    const now = officeNow(), from = now.weekday === day && now.hour >= hour ? addDaysIso(now.day, 1) : now.day;
    kvSet("payReminder", { on: b.on === true, day, hour, every, after, max, invoiced: b.invoiced !== false, subject, message, from });
    writeAudit(user, "payreminders.edit", { info: { on: b.on === true, day, hour, every } });
    return send(res, 200, state());
  }
  if ((p === "/api/payment-reminders/preview" || p === "/api/payment-reminders/test") && req.method === "POST") {
    const { subject, message, error } = readTexts(await readJson(req, 20_000), payRemindCfg(), CLIENT_VARS);
    if (error) return fail(res, 400, error);
    const mail = sample({ subject, message });
    if (p.endsWith("/preview")) return send(res, 200, { subject: mail.subject, url: keepPreview(user, mail.html) });
    const to = testAddresses();
    if (!mailReady() || !to.length) return fail(res, 400, "Manca l'account di posta: impostalo in Impostazioni → Account di posta.");
    if (Date.now() - lastPayTest < 10e3) return fail(res, 429, "Aspetta qualche secondo prima di inviare un'altra prova.");
    lastPayTest = Date.now();
    try { await smtpSend({ to, subject: `[Prova] ${mail.subject}`, text: mail.text, html: mail.html }); return send(res, 200, { ok: true, to }); }
    catch (e) { return fail(res, 502, e.message); }
  }
  return fail(res, 404, "Non trovato.");
}

// ---------- The mail account, from Impostazioni ----------
let lastMailTest = 0;
async function mailApi(req, res, user, p) {
  if (user.role !== "admin") return fail(res, 403, "Solo gli amministratori.");
  const state = () => {
    const saved = kvGet("mail", null), a = saved || ENV_MAIL || {};
    return { source: saved ? "app" : ENV_MAIL ? "server" : "none", ready: mailReady(), host: a.host || "", port: a.port || 465, security: a.security || "tls", user: a.user || "", name: a.name || "", addr: a.addr || "",
      replyTo: a.replyTo || "", hasPass: !!a.pass, lostPass: !!saved && !mailReady(), server: !!ENV_MAIL };
  };
  if (p === "/api/mail" && req.method === "GET") return send(res, 200, state());
  if (p === "/api/mail" && req.method === "POST") {
    const b = await readJson(req, 10_000), prev = kvGet("mail", null), line = (v, n) => str(v, n).replace(/[\x00-\x1f\x7f]+/g, " ").trim();
    const host = line(b.host, 253).toLowerCase(), port = Number(b.port), security = b.security === "starttls" ? "starttls" : "tls", login = line(b.user, 200), name = line(b.name, 80), addr = line(b.addr, 120), replyTo = line(b.replyTo, 120);
    if (!/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host)) return fail(res, 400, "Scrivi il server di posta, per esempio smtp.gmail.com.");
    if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(res, 400, "La porta è un numero, di solito 465 o 587.");
    if (!EMAIL_RE.test(addr)) return fail(res, 400, "Scrivi l'indirizzo email da cui partono i messaggi.");
    if (replyTo && !EMAIL_RE.test(replyTo)) return fail(res, 400, `Questo indirizzo email non sembra valido: ${replyTo}`);
    let pass = "";
    if (login) {
      const typed = str(b.pass, 300);
      // A saved password only ever goes to the server and user it was typed for.
      const same = prev?.pass && prev.host === host && prev.user === login && unseal(prev.pass) !== null;
      if (typed) pass = seal(typed);
      else if (same) pass = prev.pass;
      else return fail(res, 400, prev?.pass ? "Il server o l'utente sono cambiati: scrivi di nuovo la password." : "Scrivi la password dell'account di posta.");
    }
    kvSet("mail", { host, port, security, user: login, pass, name, addr, replyTo });
    writeAudit(user, "mail.account", { info: { addr, host } });
    return send(res, 200, state());
  }
  if (p === "/api/mail/remove" && req.method === "POST") {
    db.prepare("DELETE FROM kv WHERE k = 'mail'").run();
    writeAudit(user, "mail.accountremove", { info: { server: !!ENV_MAIL } });
    return send(res, 200, state());
  }
  if (p === "/api/mail/test" && req.method === "POST") {
    const to = str((await readJson(req, 2000)).to, 120).trim();
    if (!EMAIL_RE.test(to)) return fail(res, 400, "Scrivi un indirizzo a cui mandare la prova.");
    if (!mailReady()) return fail(res, 400, "Salva prima l'account di posta.");
    if (Date.now() - lastMailTest < 10e3) return fail(res, 429, "Aspetta qualche secondo prima di inviare un'altra prova.");
    lastMailTest = Date.now();
    const agency = ledgerTools().agency, line = "Se leggi questo messaggio, l'account di posta funziona e Lumia può inviare email.";
    try { await smtpSend({ to: [to], subject: `${agency} · email di prova`, text: line, html: mailBox(agency, "Email di prova", mpara(line), "") }); return send(res, 200, { ok: true, to }); }
    catch (e) { return fail(res, 502, e.message); }
  }
  return fail(res, 404, "Non trovato.");
}

const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    if (res.headersSent) { res.destroy(); return; }
    if (e.status) return fail(res, e.status, e.status === 413 ? "Il file è troppo grande." : "Richiesta non valida.");
    console.error(e);
    fail(res, 500, "Errore del server.");
  });
});
server.listen(PORT, HOST, () => {
  console.log(`Lumia running on http://localhost:${PORT}  (data in ${DATA_DIR})`);
});
setInterval(() => q.purgeSessions.run(Date.now()), 3600e3).unref();

// ---------- Daily backups ----------
// A consistent copy of the database once a day in DATA_DIR/backups (14 kept).
// Receipt photos are plain files in DATA_DIR/photos; back up the whole DATA_DIR off this machine too.
const BACKUP_DIR = path.join(DATA_DIR, "backups");
function backupToday() {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const file = path.join(BACKUP_DIR, `ledger-${new Date().toISOString().slice(0, 10)}.db`);
    if (fs.existsSync(file)) return;
    const siteFile = file.replace("ledger-", "site-");
    if (!fs.existsSync(siteFile)) web.backup(siteFile);
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    const kept = fs.readdirSync(BACKUP_DIR).filter((f) => /^(ledger|site)-\d{4}-\d{2}-\d{2}\.db$/.test(f));
    const old = ["ledger", "site"].flatMap((n) => kept.filter((f) => f.startsWith(n)).sort().slice(0, -14));
    for (const f of old) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
    console.log(`Backup written: ${file}`);
  } catch (e) { console.error("Backup failed:", e.message); }
}
backupToday();
setInterval(backupToday, 3600e3).unref();
web.tidy();
setInterval(web.tidy, 24 * 3600e3).unref();
