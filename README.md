# Talent & Crew

A ledger for the agency: where each model and technician is, the hours they've worked, what each is owed, who has been paid, and photos of the receipts they need reimbursed.

It's one web address that works two ways:

- **Website**: open it in any browser on a computer.
- **App**: on a phone, "Add to Home Screen" (iPhone) or "Install app" (Android). It then opens full-screen like a normal app and **works without signal**. Hours, location check-ins and receipt photos are saved on the phone and sent to the server automatically when it's back online.

## Deploy on a server (Docker)

```
git clone https://github.com/GDAgency/talent-crew.git lumia && cd lumia
cp .env.example .env        # set CLIENT_HOSTS, ADMIN_PATH (or ADMIN_HOSTS) and SETUP_CODE
docker compose up -d --build
```

- The app listens on port 3000. Put it behind an HTTPS reverse proxy or tunnel and point the address(es) at it. A one-off `data-owner` step hands `./data` to the app's user before it starts.
- Open the office (`https://<your address>/admin/`, or the `ADMIN_HOSTS` address) and create the first administrator with the setup code.
- There is no separate database to install: everything is in `./data` (`ledger.db`, receipt photos, daily backups). To move an existing installation, stop the app and copy its `data` folder.
- Update: `git pull && docker compose up -d --build`. Older databases are upgraded on start.
- No Docker: `DATA_DIR=./data ADMIN_HOSTS=… CLIENT_HOSTS=… node server/server.js` with Node 22.5 or newer; there are no dependencies to install.

## Sign-up, customers and requests

- On the public site anyone can register (`SIGNUPS=off` closes it), as someone who works with the agency or as a customer.
- **People who work with the agency** wait for the office: until an administrator approves them in Impostazioni → Accessi della squadra, they see nothing. Approving adds them to Persone and links their login.
- **Customers** can ask for people straight away (what for, when, where, how many models and technicians). Requests arrive in Calendario → Lavori → Richieste; "Crea lavoro" turns one into a job, and the customer then sees who is sent, when and where, and whether the job is paid.
- A customer sees jobs created from their own requests. To also show them the other jobs under a client name, an administrator confirms which client the account belongs to (Accessi della squadra). Customers never see rates, hours or the rest of the ledger.
- Everyone on the team can enter their own payment details (account holder, IBAN, other: PayPal, or who to pay instead) on their page; the office can edit anyone's from their card and sees them when recording a payment. Colleagues never receive them.
- Each job has "Note sui pagamenti" for the office only (someone else is paid instead of the model, the client pays the models directly…), shown in Lavori, on the job and when paying.
- **Weekly email**: in Impostazioni → Promemoria settimanale via email the office picks the addresses, day and hour; the server then emails which clients still owe for finished jobs, which jobs have no client amount, which hourly jobs have no approved hours yet, and what was paid in the last 7 days. Subject and message can be rewritten. While reminders to customers are on, it also says who is about to get one and who can't, and why. "Invia una prova adesso" sends one straight away.
- **Mail account**: Impostazioni → Account di posta sets the SMTP server, user, password, sender name and address, and where replies go; "Invia una prova" checks it. Until one is saved there, the server's `SMTP_*` settings are used. The password is stored encrypted, with its key in `data/mail.key`, and is never sent back to a browser. Changing the server or user asks for it again.
- **Payment reminders to customers**: Impostazioni → Promemoria di pagamento ai clienti, off until an admin turns it on. On the chosen day and hour, every 1 to 4 weeks, each customer with finished jobs still to pay gets one email with all of them, the amounts and how to pay. The office chooses how many days after a job to start, how many reminders at most for the same jobs, whether only jobs marked Fatturato count, and the subject and message (`{referente}`, `{totale}`…). The panel shows who would get the next one and who wouldn't. It goes to the email in the customer's *Dati di fatturazione*, where one customer can also be left out. Nothing is sent when details needed to pay are missing, and an "Email al cliente" sent by hand counts as that period's reminder. Turning it on after the day's hour starts from the next time, never at once.
- **Customers' invoices and payment emails**: each customer in Agenzia has *Dati di fatturazione* (ragione sociale, P.IVA/C.F., address, SDI/PEC, email, contact; office only, never sent to staff), *Chiedi fattura* (emails the accountant set in Impostazioni → Fatture e pagamenti dei clienti the customer's data and the chosen jobs, and can mark them Fatturato) and *Email al cliente* (what is still to pay and to whom, the agency's bank details or, for jobs where "I modelli li paga: il cliente", each model's fee and details, plus the payments already received). Both have a preview; sending needs the mail account.
- The office marks a customer's payment with "Ha pagato" (on the job, in Lavori or in Agenzia): date, how (bank transfer, cash…) and a note. A client who pays several finished jobs at once gets "Ha pagato tutto" on their card in Agenzia. How a client paid is never sent to staff.

## Portfolios on the agency's website

- A model whose login is linked opens **La mia pagina → Portfolio**, uploads up to 30 photos and 6 videos, fills in the details to show (name, category, city, measurements, hair, eyes, languages, skills, Instagram, a short text), agrees to the publication and sends it to the office. Phone, payment details and everything else in Lumia are never part of it.
- An administrator finds it under **Persone → Portfolio** (a number on Persone says how many are waiting), picks the photos and videos to publish, and approves it or sends it back with a note. The website shows only what was approved. Later edits wait for a new approval while the approved version stays online.
- Deleting a photo or "Togli dal sito" takes effect at once, without approval. Pages already open keep a photo for up to an hour. Removing the person from Persone deletes the portfolio and its photos.
- Photos are shrunk on the phone to 1800 px, and the server removes what phones hide in them (place, device). They are kept in `data/portfolio/`.
- Videos are MP4 or MOV up to 200 MB. The browser sends them in pieces of 16 MB, because Cloudflare refuses requests over 100 MB, and the server blanks the place and device written in them (`server/media.js`).
- The category (Modella, Modello, Hostess, Steward, Artista) decides where the person appears on the website's Talent page.
- The website reads `/api/public/talent` (the list), `/api/public/talent/<name>` (one portfolio) and `/api/public/photos/<id>`, without signing in and from any address. Set `SITE_URL` to get "Vedi sul sito" links inside Lumia.

## Contracts, identity documents and personal details

Every person has a private record (`server/papers.js`): the signed contract, an identity document (PDF or photo, up to 10 MB each) and birth date and place, tax code, nationality, address and contacts. The office opens it from the person's page (**Contratto e dati**), the person from **La mia pagina**. Nobody else can read it, it is never synced to other devices, and only the office can delete a file or empty a detail. The files are in `data/papers/` and go when the person is removed.

Someone who applied on the website can upload both while they wait. The office can accept an application only once the signed contract is there. While waiting they can also withdraw ("Ritira l'iscrizione"), which deletes everything.

## The rest of the agency's website

**Sito** in the office's menu (`/web.html`, admins only, with its own sign-in; the website links to it as "Area ufficio") runs everything on the website that isn't a portfolio:

- **Richieste**: messages from the contact form, and price requests with the sheet the customer received. The server works out every total from the saved price list, never from what the browser sends.
- **Candidature**: people who apply from the website. "Accetta" lets them sign in with the password they chose and starts their portfolio from what they wrote. "Rifiuta e cancella" deletes everything they sent.
- **Listino**: services, prices, unit (flat, per person, per day, per hour) and VAT. An item without a price shows as "su richiesta".
- **Foto**, **Stampa**, **Web TV**, **Materiale**: photo galleries, press releases, videos and their schedule, equipment. The website shows a page only when there is something in it. Videos can be up to 500 MB.
- **Foto → Immagini del sito** swaps the pictures built into the first page for the office's own, and puts the originals back. For the opening photo the office page also makes the orange version shown inside the big letters.
- Programmes for the first page play under the opening photo without sound, one after the other when several share a slot. The website looks for changes every minute.

This has its own database, `data/site.db`, and its files are in `data/site/`: nothing of it is written in `ledger.db`. Requests are deleted after 24 months and unanswered applications after 12. The website's privacy policy states the same times, so change both together (`server/site.js`).

`node tools/import-site.mjs <folder with gd.sqlite and media/> <data folder>` brings in the price list, photos, press and videos of the earlier test site. It runs once, on an empty `site.db`.

## Android and iPhone apps

`mobile/app` is a small Capacitor app for both phones. It has no address built in for good: every time it opens it asks the last server it knew (`/api/app-config`) where Lumia lives now, then opens that site. To move the apps to a new server, an admin writes the new address in **Impostazioni → App per telefono** on the old server before switching it off. If no server answers, the app asks for the address; inside the app, Impostazioni also has **Cambia server**. Addresses must be https.

- **Android:** `mobile/app/prepare.sh android <version> <build>` then `mobile/app/build-android.sh <version>` (JDK 21, Android SDK, and the signing keystore in `KEYSTORE`/`KEYSTORE_PASSWORD`). Keep the keystore safe: every update must be signed with it. The `.apk` installs on any Android 6+ phone.
- **iPhone:** iOS apps can only be compiled with Xcode on a Mac, so GitHub builds it: Actions → **iPhone app** → Run workflow (or `gh workflow run ios.yml -f version=1.0.0 -f build=1 -f tag=ios-v1.0.0`). It attaches an unsigned `.ipa` to the release. Apple only installs signed apps: sign it with Sideloadly/AltStore (free Apple ID, every 7 days) or, with an Apple Developer account, distribute through TestFlight / the App Store.

## Who can do what

| | Staff | Admin |
|---|---|---|
| Log hours (call, wrap, job, location) | ✓ | ✓ |
| Photograph and add receipts | ✓ | ✓ |
| Update anyone's location | ✓ | ✓ |
| Edit or delete their own entries | ✓ | ✓ |
| Add people, set technicians' pay terms (hourly or day rate, half day, overtime) | | ✓ |
| Record payments, mark receipts reimbursed | | ✓ |
| See jobs and log hours from a booking | ✓ | ✓ |
| Book jobs, what each model is paid for the job, client fees and rates, invoice status, margins | | ✓ |
| View and download statements (CSV, printable HTML) | ✓ | ✓ |
| Create logins, reset passwords | | ✓ |
| Prepare their own portfolio, take it offline | models | |
| Approve portfolios for the website | | ✓ |

The server checks these rules itself, so a staff account can't change rates or payments, even from an old or modified copy of the app.

**Lavori** (admins only) lists every job with its customer, people and status: waiting for the customer, received from the customer, to pay the models, models paid. The status is worked out from the payments. *Compensi* changes what the models are paid, at any time before the job is archived. A customer can have any number of unpaid jobs; each is settled on its own.

*I modelli li paga: il cliente* (on the job) means the customer pays the models directly: their fees then don't count as owed by the agency or as a cost of the job, and the client amount is only the agency's part. *Già pagato* (on the job) is for someone paid some other way, with no payment recorded: it counts as a payment made that day in their balance, statements and totals, until it's undone on the job. A recorded payment not tied to a job is used up first, so the same money isn't counted twice.

**Agenzia** (admins only) keeps the other side: what each client owes the agency. That amount is entered on the job, separately from what the models and technicians are paid. A job counts as owed once it has ended and until it is marked as paid. The line graph shows, for any dates and by day, week, month, quarter or year, what clients owe for the finished jobs, what was paid out, and the profit (client amount − pay and receipts, paid or not).

**Amount owed** (to a person) = job fees and pay for the hours worked − wages paid + receipts not yet reimbursed. Models are paid per job: the fee for each booked model is entered on the job, becomes owed on the job's last day, and covers all their hours on it. (Hours models logged under an hourly or day rate before job fees existed keep that pay, unless a fee is entered on their job.) Technicians are paid for their hours: hours × hourly rate, or a day rate per shift (optionally a half-day rate for short shifts), plus any overtime past a set number of hours in one shift at a multiplier of the hourly rate. Each shift keeps the terms it was logged under, so changing a rate never rewrites past pay.

**Statements**: from a person's page or Payments → Statements, pick a month or dates to see the opening balance, each shift with its pay, receipts, payments and the closing balance. Download it as CSV or as a printable HTML file, or print it (A4). "Everyone · CSV" gives one row per person for the period, for the accountant.

## Staff pages, approvals and history

- **My page**: in **Settings → Team logins**, set who each login *is* on the board. That person's login then opens on their own page: what they're owed, what's been paid, receipts waiting, this month's hours, and one-tap buttons to log hours, add a receipt or check in.
- **Approving hours**: hours logged by staff wait for an admin and don't count toward what's owed until approved. Admins see them at the top of **Hours** (the count shows on the tab) and approve or reject them, one at a time or several at once. Rejecting asks for a short note the person sees. If someone changes hours that were already approved, they go back to waiting. Hours logged by an admin, and everything logged before this feature, count straight away.
- **Activity**: admins see who did what, newest first, at the bottom of **Settings**. The server writes it; nobody can edit or delete it.
- **Saved places**: admins keep a list of studios and venues in **Settings**; they show as one-tap buttons when checking in, with recently used places after them.
- **Receipt categories**: Travel, Meals, Wardrobe, Hair & make-up, Equipment or Other. Filter by category in **Receipts**, see totals per category, and find the category in the CSV export.

## Run it on this computer

You need Node.js 22.5 or newer. There's nothing else to install.

```bash
npm start
```

Open http://localhost:3000. The first visit asks you to create the admin account. Then go to **Settings → Team logins** to create a login for each person.

All data lives in the `data/` folder: `ledger.db` holds the records, `photos/` holds the receipt images, `portfolio/` the portfolio photos and videos, `papers/` contracts and identity documents, and `mail.key` unlocks the mail password saved in Impostazioni. **To back up, copy that folder.** Without `mail.key` everything else still works, but the mail password has to be typed again.

Settings (all optional):

| Variable | Default | What it does |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `DATA_DIR` | `./data` | Where the database and photos are kept |
| `COOKIE_SECURE` | off | Set to `1` to force secure cookies (normally detected automatically behind HTTPS) |
| `ADMIN_PATH` | – | Put the office under this path of the public site, e.g. `/admin` → `https://lumia.rogatski.com/admin/`. It has its own sign-in, so the same browser can be in both. `ADMIN_HOSTS`, if also set, then just redirect there. |
| `ADMIN_HOSTS` | – | Office site host name(s), comma-separated. Only admin accounts can sign in there. |
| `CLIENT_HOSTS` | – | Team site host name(s). Only staff accounts can sign in there. With neither set, any address serves everyone. |
| `SITE_URL` | – | The agency's website, for the links to published portfolios and to its privacy policy (`privacy.html`), which models are shown before they agree to publish, e.g. `https://www.example.com/`. |
| `SETUP_CODE` | – | One-time code required to create the first admin account. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | –, `465` | Mail account for all emails, until one is saved in Impostazioni → Account di posta. 465 = TLS, 587 = STARTTLS. |
| `MAIL_FROM` | `SMTP_USER` | Sender, e.g. `Lumia <ufficio@example.com>`. |
| `REMINDER_TZ` | `Europe/Rome` | Time zone for the day and hour of the weekly email and the reminders to customers. |

The server also writes a copy of the database to `data/backups/` once a day and keeps the last 14.

## Live: lumia.rogatski.com

| Site | Address | Who signs in |
|---|---|---|
| Team | https://lumia.rogatski.com | Models and technicians (staff accounts) |
| Office | https://lumia.rogatski.com/admin/ | Agency admins |

Both sites are the same server. Each one turns away the other kind of account and points to the right address. They install on phones as separate apps ("Lumia" and "Lumia Ufficio"). The old office address, adminlumia.rogatski.com, redirects to `/admin/`.

It runs on the agency's server (the `pc-lumia` machine) with Docker and its own Cloudflare Tunnel named `lumia`, so no ports are open on the router. Plain `http://` visits are redirected to `https://`.

```bash
docker compose -f deploy/docker-compose.yml up -d --build   # start, or deploy an update
docker compose -f deploy/docker-compose.yml logs -f         # watch logs
docker compose -f deploy/docker-compose.yml down            # stop
```

`tools/live-data.mjs` looks after the data. `rehearse` starts the new version on a copy of a backup, `compare` checks that nothing from the backup is missing, and `demo` lists the invented records that `tools/seed-*.mjs` put in (their id starts with `demo-`). It removes them only with `--remove`, and keeps any that something real uses:

```bash
docker compose -f deploy/docker-compose.yml exec app node tools/live-data.mjs demo /data            # only looks
docker compose -f deploy/docker-compose.yml exec app node tools/live-data.mjs demo /data --remove   # makes a backup, then removes
```

Both containers restart by themselves after a reboot. The files that aren't in this repo live in `LUMIA_HOME` (on the server `/home/pc-lumia/lumia-home`, set in `deploy/.env`):
- `data/`: the database, receipt photos, portfolio photos, daily backups and the key to the saved mail password (`mail.key`, keep it private). **Copy this folder off the machine regularly.**
- `lumia.env`: `SETUP_CODE`, needed once to create the first admin on the office site.
- `tunnel/`: the tunnel's settings and secret credentials.

## Put it online for the team

To be installed on phones and to work offline, the app must be served over **HTTPS** (an address starting `https://`). Any host that runs Docker or Node and gives you a **persistent disk** will do.

**Option A: a small server (VPS) with Docker**

```bash
docker build -t talent-crew .
docker run -d --name talent-crew --restart unless-stopped -p 3000:3000 -v talent-crew-data:/data talent-crew
```

Put an HTTPS proxy in front of it, such as Caddy, which gets the certificate for you automatically:

```
ledger.youragency.com {
    reverse_proxy localhost:3000
}
```

**Option B: a hosting platform** (Render, Railway, Fly.io, etc.). Deploy this folder using the Dockerfile, attach a persistent volume mounted at `/data`, and use the HTTPS address the platform gives you. Without a persistent volume, data is lost when the service restarts.

## How offline works

- The first sign-in on each device must be online. After that the app opens with no connection.
- Everything added offline is marked **On this device** and counted in the sync badge ("Offline · 3 saved here"). It's sent as soon as the device reconnects, or when you tap the badge.
- Receipt photos are shrunk on the phone (about 2000 px, which stays readable) before they're stored, so uploads are quick on weak signal.
- If two people edit the same entry, the most recent edit wins.
- Signing out clears the app's data from that device. If unsent changes are waiting, it warns you first.

## Files

```
server/server.js   API, accounts, sync rules, photo storage (no dependencies)
server/portfolio.js  portfolios: drafts, approval, what the website can read
server/site.js       the website: requests, applications, price list, galleries, press, web TV
public/            the app: index.html, app.js, styles.css, sw.js (offline), icons, fonts
Dockerfile         container for hosting
data/              created on first run: the database and photos (back this up)
```


## Tests

`npm test` checks the server on its own (sign-out, what it refuses, what staff receive, the mail account, the weekly email and the reminders to customers). It needs nothing installed, starts its own server with throwaway data and takes a few seconds.

`test/e2e.mjs` drives the whole flow in a headless browser (setup, staff on a phone offline, approvals, payments, statements, staff privacy, calendar). It needs `playwright-core` installed separately; the header of the file has the exact commands. Run it against a throwaway container, never the live site.
