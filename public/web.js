/* The website section: what visitors send, and what the site shows. Needs a connection;
   the server (server/site.js) checks everything again. */
(() => {
  "use strict";
  const ROOT = new URL(".", document.currentScript.src).pathname, API = ROOT + "api/web", FILES = ROOT + "api/public/media/", PAPERS = ROOT + "api/papers";
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const euro = (c) => (c / 100).toLocaleString("it-IT", { style: "currency", currency: "EUR", useGrouping: "always" });
  const when = (t) => new Date(t).toLocaleString("it-IT", { day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const day = (d) => (d ? new Date(d + "T12:00").toLocaleDateString("it-IT", { day: "numeric", month: "long", year: "numeric" }) : "");
  const mail = (to, subject, body = "") => `mailto:${encodeURIComponent(to).replace("%40", "@")}?subject=${encodeURIComponent(subject)}${body ? "&body=" + encodeURIComponent(body) : ""}`;
  const main = $("#main");
  let all = null, dirty = false, showing = "all";

  const UNIT = { flat: "Forfait", person: "A persona", person_day: "A persona, al giorno", day: "Al giorno", hour: "All'ora" };
  const AREA = { service: "Service", talent: "Talent", content: "Content", location: "Location", catering: "Catering" };
  const GEAR = { audio: "Audio", video: "Video", lights: "Luci", structures: "Strutture", effects: "Effetti" };
  const LANG = { en: "inglese", fr: "francese", de: "tedesco" };
  const SHOT = { face: "Primo piano", half: "Mezzo busto", full: "Figura intera", swim: "In costume" };
  const PAPER = { contract: "contratto", id: "documento" };
  // The pictures built into the site, by where they are.
  const SPOT = { hero: "Apertura, la foto grande", about1: "Frase, in alto a sinistra", about2: "Frase, in alto a destra", about3: "Frase, in basso a sinistra", about4: "Frase, in basso a destra", about5: "Frase, in basso al centro", shop: "Servizi, E-commerce", talent: "Servizi, Talent", video: "Servizi, Video", team: "Servizi, Un lavoro di squadra", blob1: "Fondo pagina, forma in movimento 1", blob2: "Fondo pagina, forma in movimento 2", blob3: "Fondo pagina, forma in movimento 3", tv: "Web TV, copertina della diretta" };
  const PLACE = { home: "Prima pagina", tv: "Web TV", both: "Tutte e due" }, DAYS = ["Lun", "Mar", "Mer", "Gio", "Ven", "Sab", "Dom"];

  let hush;
  function toast(t) { const el = $("#toast"); el.textContent = t; el.hidden = false; clearTimeout(hush); hush = setTimeout(() => (el.hidden = true), 4500); }

  // One way to the server. XMLHttpRequest because a video needs a progress figure.
  function api(method, path, body, progress, root = API) {
    return new Promise((ok, no) => {
      const x = new XMLHttpRequest(), file = body instanceof Blob;
      x.open(method, root + path); x.setRequestHeader("x-tc", "1");
      if (body !== undefined && !file) x.setRequestHeader("content-type", "application/json");
      if (progress) x.upload.onprogress = (e) => e.lengthComputable && progress(Math.round((e.loaded / e.total) * 100));
      x.onerror = () => no(new Error("Serve internet per gestire il sito. Riprova quando sei online."));
      x.onload = () => {
        let j = null; try { j = JSON.parse(x.responseText); } catch { /* not ours */ }
        x.status < 300 ? ok(j) : no(Object.assign(new Error(x.status === 413 && !j ? "Il file è troppo grande." : j?.error || "Non ha funzionato. Riprova."), { status: x.status }));
      };
      x.send(body === undefined ? null : file ? body : JSON.stringify(body));
    });
  }
  // In pieces of 16 MB: Cloudflare refuses requests over 100, and a lost connection only costs the last one.
  async function film(path, file) {
    if (file.size > 500 * 1024 * 1024) throw new Error("Il video supera i 500 MB. Caricalo su YouTube o Vimeo e incolla il link.");
    const up = ([...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")), size = 16 * 1024 * 1024;
    for (let from = 0, tries = 0; from < file.size;) {
      try {
        await api("POST", `${path}?up=${up}&from=${from}&total=${file.size}`, file.slice(from, from + size), (n) => toast(`Carico il video: ${Math.round(((from + (Math.min(size, file.size - from) * n) / 100) / file.size) * 100)}%`));
        from += size; tries = 0;
      } catch (e) { if (e.status || ++tries > 3) throw e; await new Promise((r) => setTimeout(r, 1500 * tries)); }
    }
  }
  // The big letters on the first page show the opening photo in heat colours: dark is red, light is pale yellow.
  // The steps are read off the original pair of pictures; the photo is stretched to the same range first.
  const HEAT = [[8, 255, 19, 1], [24, 254, 21, 1], [40, 254, 28, 1], [56, 254, 39, 2], [72, 254, 55, 7], [88, 254, 100, 27], [104, 254, 133, 45], [120, 254, 177, 75], [136, 255, 205, 97], [152, 254, 225, 121], [168, 255, 237, 138], [184, 255, 239, 142]];
  async function heat(jpeg) {
    const pic = await createImageBitmap(jpeg), c = document.createElement("canvas"), g = c.getContext("2d");
    c.width = pic.width; c.height = pic.height; g.drawImage(pic, 0, 0);
    const im = g.getImageData(0, 0, c.width, c.height), d = im.data, lum = new Uint8Array(d.length / 4), count = new Uint32Array(256);
    for (let i = 0; i < lum.length; i++) count[(lum[i] = 0.2126 * d[i * 4] + 0.7152 * d[i * 4 + 1] + 0.0722 * d[i * 4 + 2])]++;
    const at = (share) => { let n = 0, v = 0; while (v < 255 && (n += count[v]) < share * lum.length) v++; return v; };
    const low = at(0.01), high = Math.max(low + 1, at(0.99));
    const lut = Array.from({ length: 256 }, (_, v) => {
      const x = Math.min(184, Math.max(8, 14 + ((v - low) / (high - low)) * 164)), n = Math.min(10, Math.floor((x - 8) / 16)), k = (x - HEAT[n][0]) / 16;
      return [1, 2, 3].map((j) => HEAT[n][j] + (HEAT[n + 1][j] - HEAT[n][j]) * k);
    });
    for (let i = 0; i < lum.length; i++) [d[i * 4], d[i * 4 + 1], d[i * 4 + 2]] = lut[lum[i]];
    g.putImageData(im, 0, 0);
    return new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error("La foto non si legge."))), "image/jpeg", 0.88));
  }
  // Photos straight from a camera are huge: 2000 px are plenty for the site.
  async function shrink(file) {
    let pic; try { pic = await createImageBitmap(file); } catch { throw new Error(`${file.name}: questo formato non si legge qui. Salvala come JPEG e riprova.`); }
    const k = Math.min(1, 2000 / Math.max(pic.width, pic.height)), c = document.createElement("canvas");
    c.width = Math.round(pic.width * k); c.height = Math.round(pic.height * k);
    const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(pic, 0, 0, c.width, c.height);
    return new Promise((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error("La foto non si legge."))), "image/jpeg", 0.88));
  }

  // ---------- Pieces ----------
  const head = (title, text, actions = "") => `<div class="view-head"><div><h1>${title}</h1><p>${text}</p></div><div class="view-actions">${actions}</div></div>`;
  const facts = (rows) => `<dl class="facts">${rows.filter(([, v]) => v !== undefined && v !== "" && v !== null).map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")}</dl>`;
  const field = (label, name, value = "", attrs = "") => `<div class="field"><label>${label}<input name="${name}" value="${esc(value)}" ${attrs}></label></div>`;
  const area = (label, name, value, rows, max) => `<div class="field"><label>${label}<textarea name="${name}" rows="${rows}" maxlength="${max}">${esc(value)}</textarea></label></div>`;
  const choose = (list, value) => Object.entries(list).map(([k, v]) => `<option value="${k}"${k === value ? " selected" : ""}>${v}</option>`).join("");
  const pick = (label, attrs, accept) => `<label class="btn sm file">${label}<input type="file" accept="${accept}" ${attrs}></label>`;
  const del = (path, label = "Elimina", kind = "del") => `<button class="btn sm danger" type="button" data-${kind}="${path}">${label}</button>`;
  const signed = (a) => a.papers.files.some((f) => f.kind === "contract"), CLIP = "video/mp4,video/quicktime,.mp4,.mov";
  const none = (title, text) => `<div class="empty"><h3>${title}</h3><p>${text}</p></div>`;

  const quote = (q) => `<table class="sums"><tbody>${q.sum.lines.map((l) => `<tr><th scope="row">${esc(l.name)}<small>${[l.qty > 1 || l.unit === "person" || l.unit === "person_day" ? `${l.qty} ${l.unit === "hour" ? "ore" : l.qty === 1 ? "persona" : "persone"}` : "", l.days > 1 || l.unit === "day" || l.unit === "person_day" ? `${l.days} ${l.days === 1 ? "giorno" : "giorni"}` : "", l.price === null ? "" : euro(l.price)].filter(Boolean).join(" × ")}</small></th><td>${l.amount === null ? "da definire" : euro(l.amount)}</td></tr>`).join("")}
    <tr><th scope="row">Imponibile</th><td>${euro(q.sum.net)}</td></tr><tr><th scope="row">IVA ${q.sum.vat}%</th><td>${euro(q.sum.tax)}</td></tr><tr class="total"><th scope="row">Totale</th><td>${euro(q.sum.total)}</td></tr></tbody></table>`;

  // ---------- Views ----------
  const VIEWS = {
    inbox: () => head("Richieste", "Preventivi e messaggi arrivati dal sito.") + (all.inbox.length ? all.inbox.map((r) => `<article class="panel${r.seen ? "" : " new"}">
        <div class="top"><h2>${esc(r.name)}</h2><span class="pill ${r.kind === "quote" ? "owed" : "wait"}">${r.kind === "quote" ? `Preventivo ${r.number}` : "Messaggio"}</span>${r.seen ? "" : `<span class="pill inv">Nuovo</span>`}<time>${when(r.at)}</time></div>
        ${facts([["Email", esc(r.email)], ["Telefono", r.phone && `<a href="tel:${esc(r.phone.replace(/[^+\d]/g, ""))}">${esc(r.phone)}</a>`], ["Data dell'evento", day(r.day)], ["Luogo", esc(r.place)], ["Servizi", esc((r.services || []).join(", "))], ["Quando", esc(r.when)], ["Dove", esc(r.where)], ["Scrive in", LANG[r.lang]]])}
        ${r.kind === "quote" ? quote(r) : ""}${r.text || r.notes ? `<p class="said">${esc(r.text || r.notes)}</p>` : ""}
        <div class="acts"><a class="btn sm primary" href="${esc(mail(r.email, r.kind === "quote" ? `Preventivo ${r.number}, GD Agency` : "GD Agency"))}" data-seen="${r.id}">Rispondi</a>${r.seen ? "" : `<button class="btn sm" type="button" data-seen="${r.id}">Segna come letta</button>`}${del("/inbox/" + r.id)}</div>
      </article>`).join("") : none("Ancora nessuna richiesta", "Qui arrivano i preventivi e i messaggi inviati dal sito.")),

    applications: () => { const waiting = all.applications.filter((a) => a.pending), tabs = [["all", "Tutte", all.applications], ["new", "In attesa", waiting], ["in", "Accettate", all.applications.filter((a) => !a.pending)]], list = tabs.find(([k]) => k === showing)[2]; return head("Candidature", "Chi vuole lavorare con voi. Accettando, la persona entra in Lumia e può completare il suo portfolio. Se rifiuti, la candidatura viene cancellata.") + (all.applications.length ? `<div class="seg" role="group" aria-label="Mostra">${tabs.map(([k, label, l]) => `<button type="button" data-show="${k}" aria-pressed="${k === showing}">${label} (${l.length})</button>`).join("")}</div>` + (list.map((a) => `<article class="panel${a.pending ? " new" : ""}">
        <div class="top"><h2>${esc(a.first)} ${esc(a.last)}</h2><span class="pill wait">${esc(a.role)}</span>${a.pending ? `<span class="pill inv">Nuova</span>` : `<span class="pill paid">Accettata</span>`}<time>${when(a.at)}</time></div>
        ${a.photos.length ? `<div class="shots">${Object.keys(SHOT).map((s) => a.photos.find((p) => p.shot === s)).filter(Boolean).map((p) => `<a href="${API}/applications/photo/${p.id}" target="_blank" rel="noopener"><img src="${API}/applications/photo/${p.id}" alt="${SHOT[p.shot]}" loading="lazy">${SHOT[p.shot]}</a>`).join("")}</div>` : `<p>Non ha caricato foto.</p>`}
        ${facts([["Email", esc(a.email)], ["Telefono", `<a href="tel:${esc(a.phone.replace(/[^+\d]/g, ""))}">${esc(a.phone)}</a>`], ["Nascita", day(a.birth)], ["Città", esc(a.city)], ["Nazionalità", esc(a.nationality)], ...[["Altezza", a.height], ["Petto", a.bust], ["Vita", a.waist], ["Fianchi", a.hips]].map(([k, v]) => [k, v && v.toLocaleString("it-IT") + " cm"]), ["Scarpe", a.shoes && a.shoes.toLocaleString("it-IT")], ["Taglia", esc(a.size)], ["Pantaloni", esc(a.trousers)], ["Capelli", a.hair], ["Occhi", a.eyes], ["Lingue", esc(a.languages)], ["Automunita/o", a.car], ["Trasferte", a.travel], ["Instagram", esc(a.instagram)], ["Scrive in", LANG[a.lang]], ["Nome utente", esc(a.username)]])}
        ${a.experience ? `<p class="said"><b>Esperienze</b>\n${esc(a.experience)}</p>` : ""}${a.skills ? `<p class="said"><b>Capacità e talenti</b>\n${esc(a.skills)}</p>` : ""}
        <div class="papers"><b>Contratto e documenti</b>${a.papers.files.map((f) => `<span><a href="${PAPERS}/file/${f.id}" target="_blank" rel="noopener">${esc(f.name)}</a> <small>${PAPER[f.kind]}, ${esc(f.by)}</small>${del("file/" + f.id, "Elimina", "paper")}</span>`).join("")}<span class="acts">${pick("Carica contratto firmato", `data-paper="${a.papers.who}/files?kind=contract"`, "application/pdf,image/*")}${pick("Carica documento", `data-paper="${a.papers.who}/files?kind=id"`, "application/pdf,image/*")}</span>${a.pending && !signed(a) ? `<small>Per accettare serve il contratto firmato. Può caricarlo anche ${esc(a.first)}, entrando in Lumia con il suo nome utente.</small>` : ""}</div>
        <div class="acts">${a.pending ? `<button class="btn sm primary" type="button" data-accept="${a.id}"${signed(a) ? "" : " disabled"}>Accetta</button>` : ""}<a class="btn sm" href="${esc(mail(a.email, "GD Agency", a.pending ? `Ciao ${a.first},\n\nti mandiamo il contratto in allegato. Firmalo e caricalo qui, entrando con il nome utente ${a.username} e la password che hai scelto:\n${location.origin}/` : `Ciao ${a.first},\n\nbenvenuta/o in GD Agency. Ora puoi entrare in Lumia con il nome utente ${a.username} e la password che hai scelto:\n${location.origin}/#portfolio\n\nLì trovi il tuo portfolio, da completare con le foto per il sito.`))}">${a.pending ? "Scrivi e manda il contratto" : "Scrivi che può entrare"}</a>${a.pending ? del("/applications/" + a.id, "Rifiuta e cancella") : ""}</div>
      </article>`).join("") || none("Nessuna candidatura qui", "Prova con un altro filtro.")) : none("Ancora nessuna candidatura", "Qui arrivano le persone che si candidano dal sito, con foto e misure.")); },

    prices: () => head("Listino", "I prezzi del preventivo sul sito, IVA esclusa. Se lasci vuoto il prezzo, sul sito compare “su richiesta” e la voce resta fuori dal totale. I nomi nuovi restano in italiano anche nelle altre lingue.", `<button class="btn" type="button" data-add="price" aria-label="Aggiungi voce"><svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>Aggiungi voce</button>`) + `<form data-save="prices" class="web"><div class="panel" id="lines">${all.prices.items.map(priceLine).join("") || priceLine()}</div>
        <div class="panel"><div class="narrow">${field("IVA %", "vat", all.prices.vat, `inputmode="decimal" required`)}</div>${area("Nota sotto il totale", "note", all.prices.note, 2, 500)}</div>
        <datalist id="groups">${[...new Set([...all.prices.items.map((i) => i.group), ...Object.values(AREA)])].map((g) => `<option value="${esc(g)}">`).join("")}</datalist>${save("Salva il listino")}</form>`,

    photos: () => head("Foto", "Le gallerie della pagina Servizi e le immagini della prima pagina.") + `<section class="panel"><div class="top"><h2>Immagini del sito</h2></div><p>Cambia una foto della prima pagina, o torna all'originale quando vuoi. Per l'apertura usa una foto orizzontale: le lettere grandi prendono i suoi colori da sole.</p>
        <div class="thumbs">${Object.entries(SPOT).map(([k, label]) => { const m = all.images[k]; return `<figure class="thumb">${m ? `<img src="${FILES}${m.id}" alt="" loading="lazy">` : `<span class="same">${k === "tv" ? "Nessuna" : "Originale"}</span>`}<figcaption>${label}</figcaption><div class="acts">${pick(k === "tv" && !m ? "Aggiungi" : "Cambia", `data-spot="${k}"`, "image/*")}${m ? del("/images/" + k, k === "tv" ? "Togli" : "Torna all'originale") : ""}</div></figure>`; }).join("")}</div></section>` + all.areas.map((k) => { const list = all.gallery[k] || []; return `<section class="panel">
        <div class="top"><h2>${AREA[k]}</h2>${pick("Aggiungi foto", `data-photos="${k}" multiple`, "image/*")}</div>
        ${list.length ? `<div class="thumbs">${list.map((g, i) => `<figure class="thumb"><img src="${FILES}${g.id}" alt="${esc(g.caption)}" loading="lazy"><div class="field"><input data-caption="${g.id}" value="${esc(g.caption)}" maxlength="200" placeholder="Descrizione" aria-label="Descrizione della foto"></div><div class="acts">${i ? `<button class="btn sm" type="button" data-first="${g.id}">Metti prima</button>` : ""}${del("/gallery/" + g.id, "Togli")}</div></figure>`).join("")}</div>` : `<p>Nessuna foto: sul sito questa galleria non compare.</p>`}
      </section>`; }).join(""),

    press: () => head("Stampa", "I comunicati. La pagina Stampa compare nel sito appena ne pubblichi uno.") + `<section class="panel"><details${all.press.length ? "" : " open"}><summary>Nuovo comunicato</summary>${pressForm()}</details></section>` + all.press.map((p) => `<article class="panel">
        <div class="top"><h2>${esc(p.title)}</h2><span class="pill ${p.published ? "paid" : "wait"}">${p.published ? "Sul sito" : "Bozza"}</span><time>${day(p.day)}</time></div>
        ${p.image && p.published ? `<img class="ok-pic" src="${FILES}${p.image.id}" alt="">` : ""}
        <div class="acts">${pick(p.image ? "Cambia foto" : "Aggiungi foto", `data-image="/press/${p.id}/image"`, "image/*")}${p.image && !p.published ? `<span class="muted">Foto caricata, si vede dopo la pubblicazione</span>` : ""}${del("/press/" + p.id)}</div>
        <details><summary>Modifica</summary>${pressForm(p)}</details></article>`).join(""),

    tv: () => head("Web TV", "Diretta, programmi a orario e archivio video. La pagina Web TV compare nel sito appena c'è qualcosa da vedere.") + `
      <section class="panel"><div class="top"><h2>Diretta</h2>${all.live.on ? `<span class="pill over">In onda</span>` : `<span class="pill wait">Spenta</span>`}</div>
        <form class="edit" data-save="live"><div class="grid2">${field("Titolo", "title", all.live.title, `maxlength="120"`)}${field("Link", "url", all.live.url, `maxlength="500" inputmode="url" placeholder="https://youtube.com/live/…"`)}</div>
        <label class="check"><input type="checkbox" name="on"${all.live.on ? " checked" : ""}>In onda adesso</label>${foot("Salva")}</form></section>
      <section class="panel"><div class="top"><h2>Video</h2></div><p>YouTube, Vimeo, Twitch, un link .mp4 o .m3u8, oppure un file MP4 o MOV fino a 500 MB. Ogni categoria diventa un pulsante della pagina.</p><details${all.videos.length ? "" : " open"}><summary>Nuovo video</summary>${videoForm()}</details></section>
      ${all.videos.map((v) => `<article class="panel"><div class="top"><h2>${esc(v.title)}</h2><span class="pill wait">${esc(v.category)}</span>${v.url ? "" : `<span class="pill owed">Manca il video</span>`}</div>
        ${v.poster ? `<img class="ok-pic" src="${FILES}${v.poster}" alt="">` : ""}<div class="acts">${pick("Carica video", `data-video="/videos/${v.id}/file"`, CLIP)}${pick(v.poster ? "Cambia copertina" : "Aggiungi copertina", `data-image="/videos/${v.id}/poster"`, "image/*")}${del("/videos/" + v.id)}</div><details><summary>Modifica</summary>${videoForm(v)}</details></article>`).join("")}
      <section class="panel"><div class="top"><h2>Programmi a orario</h2></div><p>Un video che parte da solo nei giorni e nelle ore che scegli, con l'ora italiana. Se la fine viene prima dell'inizio, continua dopo mezzanotte. Con due orari uguali va tutto il giorno. Se nello stesso orario ce ne sono più di uno, si alternano.</p><details><summary>Nuovo programma</summary>${showForm()}</details></section>
      ${all.schedule.map((s) => `<article class="panel"><div class="top"><h2>${esc(s.title)}</h2>${s.on ? `<span class="pill over">In onda</span>` : ""}${s.url ? "" : `<span class="pill owed">Manca il video</span>`}</div>
        ${facts([["Dove", PLACE[s.place]], ["Giorni", [...s.days].map((d) => DAYS[d - 1]).join(", ")], ["Orario", s.start === s.stop ? "Tutto il giorno" : `${s.start}–${s.stop}`], ["Dal", day(s.since)], ["Al", day(s.until)]])}
        <div class="acts">${pick("Carica video", `data-video="/schedule/${s.id}/file"`, CLIP)}${del("/schedule/" + s.id)}</div><details><summary>Modifica</summary>${showForm(s)}</details></article>`).join("")}<datalist id="cats">${[...new Set([...all.videos.map((v) => v.category), "Podcast", "Sport", "Varietà"])].map((c) => `<option value="${esc(c)}">`).join("")}</datalist>`,

    gear: () => head("Materiale", "Quello che avete in magazzino, per la pagina Servizi. Compare solo quello che scrivi qui.") + `<form data-save="gear" class="web">${all.gearGroups.map((g) => `<section class="panel" data-group="${g}"><div class="top"><h2>${GEAR[g]}</h2><button class="btn sm" type="button" data-add="${g}">Aggiungi</button></div>${(all.gear?.[g] || []).map(gearLine).join("")}</section>`).join("")}${save("Salva il materiale")}</form>`,
  };
  const save = (label) => `<div class="save"><button class="btn primary" type="submit">${label}</button><span class="err" role="alert"></span></div>`;
  const foot = (label) => `<div class="acts"><button class="btn sm primary" type="submit">${label}</button><span class="err" role="alert"></span></div>`;
  function priceLine(i = { group: "", name: "", unit: "day", price: null }) {
    const cell = (label, k, v, attrs = "") => `<div class="field"><label>${label}<input data-k="${k}" value="${esc(v)}" ${attrs}></label></div>`;
    return `<div class="line price" data-id="${i.id || ""}">${cell("Gruppo", "group", i.group, `list="groups" maxlength="40" required`)}${cell("Voce", "name", i.name, `maxlength="80" required`)}<div class="field"><label>Si conta<select data-k="unit">${choose(UNIT, i.unit)}</select></label></div>${cell("Prezzo €", "price", i.price === null ? "" : (i.price / 100).toLocaleString("it-IT", { minimumFractionDigits: i.price % 100 ? 2 : 0 }), `inputmode="decimal" placeholder="su richiesta"`)}<div class="acts"><button class="btn sm" type="button" data-up aria-label="Sposta su">↑</button><button class="btn sm danger" type="button" data-out aria-label="Togli la voce">×</button></div></div>`;
  }
  const gearLine = (x = { name: "", qty: 1, note: "" }) => `<div class="line item"><div class="field"><label>Nome<input data-k="name" value="${esc(x.name)}" maxlength="120" required></label></div><div class="field"><label>Quantità<input data-k="qty" value="${esc(x.qty)}" inputmode="numeric" required></label></div><div class="field"><label>Nota<input data-k="note" value="${esc(x.note)}" maxlength="200"></label></div><div class="acts"><button class="btn sm danger" type="button" data-out aria-label="Togli">×</button></div></div>`;
  const today = () => new Date().toLocaleDateString("en-CA");
  const pressForm = (p) => `<form class="edit" data-save="press" data-id="${p?.id || ""}"><div class="grid2">${field("Titolo", "title", p?.title, `maxlength="200" required`)}${field("Data", "day", p?.day || today(), `type="date" required`)}</div>${area("Testo", "text", p?.text, 8, 20000)}<label class="check"><input type="checkbox" name="published"${p?.published ? " checked" : ""}>Pubblica sul sito</label>${foot("Salva")}</form>`;
  const videoForm = (v) => `<form class="edit" data-save="videos" data-id="${v?.id || ""}"><div class="grid2">${field("Titolo", "title", v?.title, `maxlength="120" required`)}${field("Categoria", "category", v?.category, `list="cats" maxlength="60" required placeholder="Podcast"`)}</div>${v?.url?.startsWith("media/") ? `<p>Usa il file caricato. <label class="check"><input type="checkbox" name="swap">Metti un link al suo posto</label></p>` : ""}${field("Link", "url", v?.url?.startsWith("media/") ? "" : v?.url, `maxlength="500" inputmode="url" placeholder="Lascia vuoto se carichi un MP4 dopo"`)}${area("Descrizione", "about", v?.about, 2, 600)}${foot("Salva")}</form>`;
  const showForm = (s) => `<form class="edit" data-save="schedule" data-id="${s?.id || ""}"><div class="grid2">${field("Titolo", "title", s?.title, `maxlength="120" required`)}<div class="field"><label>Dove<select name="place">${choose(PLACE, s?.place || "tv")}</select></label></div></div>${s?.url?.startsWith("media/") ? `<p>Usa il file caricato. <label class="check"><input type="checkbox" name="swap">Metti un link al suo posto</label></p>` : ""}${field("Link", "url", s?.url?.startsWith("media/") ? "" : s?.url, `maxlength="500" inputmode="url" placeholder="Lascia vuoto se carichi un MP4 dopo"`)}
    <fieldset class="days"><legend>Giorni</legend>${DAYS.map((d, i) => `<label class="check"><input type="checkbox" name="days" value="${i + 1}"${!s || s.days.includes(i + 1) ? " checked" : ""}>${d}</label>`).join("")}</fieldset>
    <div class="grid2">${field("Dalle", "start", s?.start || "18:00", `type="time" required`)}${field("Alle", "stop", s?.stop || "22:00", `type="time" required`)}${field("Dal giorno", "since", s?.since, `type="date"`)}${field("Al giorno", "until", s?.until, `type="date"`)}</div>${foot("Salva")}</form>`;

  const tab = () => (Object.hasOwn(VIEWS, location.hash.slice(1)) ? location.hash.slice(1) : "inbox");
  function paint() {
    const now = tab();
    for (const a of $$(".nav a")) a.hash === "#" + now ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current");
    for (const [id, n] of [["#n-inbox", all.inbox.filter((r) => !r.seen).length], ["#n-applications", all.applications.filter((a) => a.pending).length]]) { $(id).textContent = n; $(id).hidden = !n; }
    main.innerHTML = `<div class="web">${VIEWS[now]()}</div>`;
    dirty = false;
  }
  async function load() {
    try { all = await api("GET", ""); document.body.classList.remove("out"); paint(); }
    catch (e) {
      const out = e.status === 401 || e.status === 403;
      document.body.classList.toggle("out", out);
      main.innerHTML = out
        ? `<div class="web"><form class="panel signin" data-save="signin"><h1>Gestione del sito</h1><p>Entra con il tuo account amministratore, lo stesso di Lumia.</p>${field("Nome utente", "username", "", `autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="40" required`)}${field("Password", "password", "", `type="password" autocomplete="current-password" maxlength="200" required`)}${foot("Entra")}</form></div>`
        : head("Sito", "") + `<div class="empty"><h3>Il sito non si carica</h3><p>${esc(e.message)}</p><a class="btn primary" href="web.html">Riprova</a></div>`;
    }
  }
  const act = async (job, done) => { try { await job(); if (done) toast(done); } catch (e) { toast(e.message); } await load(); };
  addEventListener("hashchange", () => all && (paint(), scrollTo(0, 0)));
  addEventListener("beforeunload", (e) => { if (dirty) e.preventDefault(); });
  // Leaving a half-written price list or stock list by the menu asks first.
  $(".nav").addEventListener("click", (e) => { if (dirty && e.target.closest("a") && !confirm("Le modifiche non sono salvate. Vuoi uscire lo stesso?")) e.preventDefault(); });

  // ---------- Saving ----------
  const cents = (t) => { const s = t.trim().replace(/[€\s]/g, ""); if (!s) return null; const n = Number(/,/.test(s) ? s.replace(/\./g, "").replace(",", ".") : /^\d{1,3}(\.\d{3})+$/.test(s) ? s.replace(/\./g, "") : s); return Number.isFinite(n) ? Math.round(n * 100) : NaN; };
  const link = (f, id, list) => (f.url || !id || f.swap ? f.url : list.find((x) => x.id === Number(id))?.url?.startsWith("media/") ? null : "");
  main.addEventListener("submit", async (e) => {
    e.preventDefault();
    const form = e.target, kind = form.dataset.save, id = form.dataset.id, f = Object.fromEntries(new FormData(form)), err = $(".err", form), btn = $("[type=submit]", form);
    const line = (el) => Object.fromEntries($$("[data-k]", el).map((x) => [x.dataset.k, x.value.trim()]));
    err.textContent = ""; btn.disabled = true;
    try {
      if (kind === "signin") { await api("POST", "api/login", f, null, ROOT); return await load(); }
      if (kind === "prices") {
        const items = $$(".line", form).map((el) => { const l = line(el), price = cents(l.price); if (Number.isNaN(price)) throw new Error(`Controlla il prezzo di “${l.name}”.`); return { ...l, price, id: Number(el.dataset.id) || null }; });
        await api("PUT", "/prices", { items, note: f.note, vat: Number(f.vat.replace(",", ".")) });
      } else if (kind === "gear") await api("PUT", "/gear", { gear: Object.fromEntries($$("[data-group]", form).map((g) => [g.dataset.group, $$(".line", g).map(line)])) });
      else if (kind === "live") await api("PUT", "/live", { ...f, on: f.on === "on" });
      else if (kind === "press") await api(id ? "PUT" : "POST", "/press" + (id ? "/" + id : ""), { ...f, published: f.published === "on" });
      else { const url = link(f, id, all[kind]); await api(id ? "PUT" : "POST", `/${kind}` + (id ? "/" + id : ""), { ...f, url, keep: url === null, days: new FormData(form).getAll("days").join("") }); }
      toast("Salvato."); await load();
    } catch (x) { err.textContent = x.message; btn.disabled = false; }
  });

  main.addEventListener("input", (e) => { if (e.target.closest("[data-save=prices], [data-save=gear]")) dirty = true; });
  main.addEventListener("change", async (e) => {
    const t = e.target, d = t.dataset;
    if (d.caption) return api("PUT", "/gallery/" + d.caption, { caption: t.value }).then(() => toast("Descrizione salvata."), (x) => toast(x.message));
    if (t.type !== "file" || !t.files.length) return;
    const files = [...t.files];
    if (d.photos) return act(async () => { for (const [i, f] of files.entries()) { toast(`Carico la foto ${i + 1} di ${files.length}…`); await api("POST", `/gallery?area=${d.photos}`, await shrink(f)); } }, files.length === 1 ? "Foto aggiunta." : `${files.length} foto aggiunte.`);
    if (d.image) return act(async () => api("POST", d.image, await shrink(files[0])), "Foto salvata.");
    if (d.video) return act(() => film(d.video, files[0]), "Video caricato.");
    if (d.spot) return act(async () => { // the letters first: if that fails, the two still match
      const jpeg = await shrink(files[0]);
      if (d.spot === "hero") await api("POST", "/images/hero-heat", await heat(jpeg));
      await api("POST", `/images/${d.spot}`, jpeg);
    }, "Foto cambiata. Sul sito si vede entro un minuto.");
    if (d.paper) return act(async () => {
      const f = files[0], body = f.type === "application/pdf" ? f : f.type.startsWith("image/") ? await shrink(f) : null;
      if (!body) throw new Error("Usa un PDF o una foto.");
      if (body.size > 10 * 1024 * 1024) throw new Error("Il file supera i 10 MB.");
      await api("POST", `/${d.paper}&name=${encodeURIComponent(f.name)}`, body, null, PAPERS);
    }, "File caricato.");
  });

  $("#leave").addEventListener("click", async () => {
    if (dirty && !confirm("Le modifiche non sono salvate. Vuoi uscire lo stesso?")) return;
    dirty = false;
    try { await api("POST", "api/logout", {}, null, ROOT); } catch (e) { return toast(e.message); }
    all = null; await load();
  });
  main.addEventListener("click", (e) => {
    const t = e.target.closest("button, a"); if (!t) return;
    const d = t.dataset;
    if (d.seen) { const r = all.inbox.find((x) => x.id === Number(d.seen)); if (!r.seen) act(() => api("POST", "/inbox/" + d.seen)); return; }
    if (d.accept) { t.disabled = true; const a = all.applications.find((x) => x.id === d.accept); return act(() => api("POST", `/applications/${d.accept}/accept`), `${a.first} ora può entrare in Lumia. Imposta la tariffa in Persone.`); }
    if (d.first) return act(() => api("POST", `/gallery/${d.first}/first`));
    if (d.show) { showing = d.show; return paint(); }
    if (d.del || d.paper) { // first press asks, second one deletes
      if (!t.classList.contains("armed")) { const was = t.textContent; t.classList.add("armed"); t.textContent = "Sicuro? Premi ancora"; setTimeout(() => { t.classList.remove("armed"); t.textContent = was; }, 4000); return; }
      t.disabled = true;
      if (d.paper) return act(() => api("DELETE", "/" + d.paper, undefined, null, PAPERS), "Cancellato.");
      return act(async () => { if (d.del === "/images/hero") await api("DELETE", "/images/hero-heat"); await api("DELETE", d.del); }, "Fatto.");
    }
    if ("out" in d) { t.closest(".line").remove(); dirty = true; }
    if ("up" in d) { const l = t.closest(".line"); if (l.previousElementSibling) l.previousElementSibling.before(l); t.focus(); dirty = true; }
    if (d.add) {
      const box = d.add === "price" ? $("#lines") : t.closest("[data-group]");
      box.insertAdjacentHTML("beforeend", d.add === "price" ? priceLine() : gearLine());
      const last = box.lastElementChild; last.scrollIntoView({ block: "center" }); $("input", last).focus(); dirty = true;
    }
  });
  load();
})();
