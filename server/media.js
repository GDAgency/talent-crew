// Videos and other big files: received in pieces, sent from any point, and without the data phones
// hide in them.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";

const refuse = (code, say) => { throw Object.assign(new Error(say), { say, code }); };
const busy = new Set();

// Adds one piece of a file (?from=<bytes so far>&total=<bytes in all>) to `file`. Cloudflare refuses
// requests over 100 MB, so browsers send big videos this way. True once the last piece is in.
export async function receive(req, file, url, max, tooBig) {
  const num = (k) => { const v = url.searchParams.get(k); return v === null ? null : /^\d{1,12}$/.test(v) ? Number(v) : refuse(400, "Richiesta non valida."); };
  const from = num("from") ?? 0, total = num("total");
  if ((total ?? 0) > max || Number(req.headers["content-length"] || 0) > max) { req.resume(); refuse(413, tooBig); }
  if (busy.has(file)) { req.resume(); refuse(409, "Un altro caricamento è già in corso. Aspetta che finisca."); }
  if (from && fs.statSync(file, { throwIfNoEntry: false })?.size !== from) { req.resume(); refuse(409, "Il caricamento si è interrotto. Ricomincia da capo."); }
  busy.add(file);
  let size = from;
  try {
    await pipeline(req, async function* (parts) {
      for await (const p of parts) { size += p.length; if (size > (total ?? max)) refuse(413, tooBig); yield p; }
    }, fs.createWriteStream(file, { flags: from ? "a" : "w", mode: 0o600 }));
  } catch (e) { try { fs.truncateSync(file, from); } catch { /* nothing was written */ } throw e; } // the same piece can be sent again
  finally { busy.delete(file); }
  return total === null || size === total;
}

// A video sent in pieces: ?up=<an id the browser makes up>&from=&total=. The finished file, cleaned
// and still under its temporary name, or null while more is to come.
export async function takeVideo(req, url, dir, max) {
  const up = url.searchParams.get("up") || crypto.randomUUID(), big = `Il video supera i ${max / 1024 / 1024} MB.`;
  if (!/^[a-f0-9-]{32,36}$/.test(up)) refuse(400, "Richiesta non valida.");
  const file = path.join(dir, "up-" + up);
  if (!(await receive(req, file, url, max, big))) return null;
  if (cleanVideo(file)) return file;
  fs.rmSync(file, { force: true });
  return refuse(415, "Usa un video MP4 o MOV.");
}

// Is it a whole MP4 or iPhone MOV? Also blanks its notes (where it was filmed, which phone), in place:
// the boxes keep their size, so nothing else in the file moves.
export function cleanVideo(file) {
  const fd = fs.openSync(file, "r+");
  try {
    const end = fs.fstatSync(fd).size, head = Buffer.alloc(16);
    let at = 0, found = false;
    while (at + 8 <= end) {
      head.fill(0); fs.readSync(fd, head, 0, 16, at);
      const type = head.toString("latin1", 4, 8);
      let size = head.readUInt32BE(0), skip = 8;
      if (size === 1) { size = Number(head.readBigUInt64BE(8)); skip = 16; } else if (size === 0) size = end - at;
      if (size < skip || at + size > end || (at === 0 && type !== "ftyp")) return false;
      if (type === "moov") {
        if (size > 64 * 1024 * 1024) return false;
        const box = Buffer.alloc(size);
        fs.readSync(fd, box, 0, size, at);
        blank(box, skip, size);
        fs.writeSync(fd, box, 0, size, at);
        found = true;
      } else if (type === "udta" || type === "meta" || type === "uuid") {
        fs.writeSync(fd, "free", at + 4, "latin1");
        for (let i = at + skip; i < at + size; i += 65536) fs.writeSync(fd, Buffer.alloc(Math.min(65536, at + size - i)), 0, undefined, i);
      }
      at += size;
    }
    return found;
  } finally { fs.closeSync(fd); }
}
function blank(box, at, end) {
  while (at + 8 <= end) {
    const size = box.readUInt32BE(at) || end - at, type = box.toString("latin1", at + 4, at + 8);
    if (size < 8 || at + size > end) return;
    if (type === "udta" || type === "meta" || type === "uuid") { box.write("free", at + 4, "latin1"); box.fill(0, at + 8, at + size); }
    else if (type === "trak") blank(box, at + 8, at + size);
    at += size;
  }
}

// Sends a file, or the part of it a video player asks for.
export function sendPart(req, res, file, headers, missing) {
  fs.stat(file, (err, st) => {
    if (err) return missing();
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || ""), last = st.size - 1;
    let from = 0, to = last;
    if (range?.[1]) { from = Number(range[1]); if (range[2]) to = Math.min(Number(range[2]), last); }
    else if (range?.[2]) from = Math.max(st.size - Number(range[2]), 0);
    if (from > to) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); return res.end(); }
    res.writeHead(range ? 206 : 200, { ...headers, "Content-Length": to - from + 1, "Accept-Ranges": "bytes", ...(range ? { "Content-Range": `bytes ${from}-${to}/${st.size}` } : {}) });
    if (req.method === "HEAD") return res.end();
    const out = fs.createReadStream(file, { start: from, end: to });
    out.on("error", () => res.destroy()); // the headers have gone: cut it short
    res.on("close", () => out.destroy());
    out.pipe(res);
  });
}

// Uploads that were started and never finished.
export function dropUnfinished(dir) {
  for (const f of fs.readdirSync(dir)) if (f.startsWith("up-") && fs.statSync(`${dir}/${f}`).mtimeMs < Date.now() - 864e5) fs.rmSync(`${dir}/${f}`, { force: true });
}
