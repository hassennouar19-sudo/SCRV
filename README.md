# S.C.R.V backend (PostgreSQL)

Node 18+ and PostgreSQL 13+. One dependency: `pg`. The tables are created automatically on start (`db/schema.sql`).

## First start

    # 1. create a database and a user (once)
    sudo -u postgres psql -c "CREATE USER scrv WITH PASSWORD 'change-me';"
    sudo -u postgres psql -c "CREATE DATABASE scrv OWNER scrv;"

    # 2. install and run
    npm install
    DATABASE_URL=postgres://scrv:change-me@localhost:5432/scrv \
    ADMIN_TOKEN=choose-a-long-secret \
    SESSION_SECRET=another-long-secret \
    node server.js

With Node 20.6+ you can put these in a `.env` file (see `.env.example`) and run `node --env-file=.env server.js`.

- Customer app: http://localhost:3000/
- Admin panel: http://localhost:3000/admin.html  (username `admin`, password = ADMIN_TOKEN; other accounts in the Comptes tab)
- Intervenant app (رفيقي Intervenant): http://localhost:3000/driver.html (phone + PIN, created in the admin panel, Intervenants tab)

## Updating to a new version — always restart the server

1. Stop the running server (Ctrl + C in its window, or stop the service).
2. Copy the new files over the old ones (keep your `.env`).
3. Start it again: `node --env-file=.env server.js` (run `npm install` first if `package.json` changed). The first lines show `[scrv] version 2.12`.
   If it says `port 3000 is already used — another server (probably the old version) is still running`, the old one was not stopped:
   find its window and press Ctrl + C (or end the `node` process in the Task Manager), then start again.

The pages (`public/`) are read from disk at each visit, but `server.js` is only read when the server starts. Copying the files without
restarting gives new pages talking to the old program: buttons such as **Accepter la mission** then do nothing. Since 2.8 the server
sends its version with every answer (`X-SCRV-Version`, also `GET /api/health`) and the admin panel and the intervenant app show a red
warning — "Le serveur n’a pas été redémarré après la mise à jour…" — when it does not match theirs. Since 2.9 the customer app does
the same where it matters: sending a payment proof to an old server says "Envoi impossible : le serveur S.C.R.V n’est pas à jour (il
doit être redémarré)" instead of "Erreur du serveur". Error pages from a proxy in front of the server (nginx 502, 413…) are not taken
for an old version. If you change the version, change it everywhere: `APP_VERSION` in server.js and `APP_V` in index.html, admin.html
and driver.html.

## Moving the old data/db.json into PostgreSQL

    DATABASE_URL=postgres://scrv:change-me@localhost:5432/scrv node scripts/import-json.js path/to/db.json

Runs in one transaction (all or nothing) and can be run again safely: rows that already exist are skipped.
Drivers keep their PINs. After importing, keep db.json somewhere private, it holds personal data.

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | – | `postgres://user:pass@host:5432/db` (or the standard `PGHOST`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`) |
| `PGSSL` | `false` | `true` to connect with TLS (`PGSSL_NO_VERIFY=true` for self-signed certificates) |
| `PG_POOL_MAX` | `10` | max database connections |
| `ADMIN_TOKEN` | random per run | password of the main admin account (username `admin`) |
| `SESSION_SECRET` | stored in DB | signs driver sessions; if unset, generated once and kept in the `settings` table |
| `APP_TZ` | `Africa/Algiers` | time zone used for "today" (stats, driver list) |
| `TRUST_PROXY` | off | `true` (= 1) or a number of reverse proxies in front of the app (nginx/Caddy) |
| `AUTO_ACTIVATE` | `false` | `false` = each new subscription waits for an admin to click **Valider** before the customer gets the code. `true` = old behaviour (code given at once, card subscriptions activated by the payment) |
| `PAY_HOLDER`, `PAY_RIP`, `PAY_CCP`, `PAY_RIB` | empty | S.C.R.V account details shown to customers who pay by Baridi Mob / Dahabia (RIP, CCP) or CIB (RIB). Empty = "S.C.R.V will give you the payment details" |
| `OSRM_URL` | `https://router.project-osrm.org` | routing server used to get the road distance and time to the nearest station (see "Nearest station on the customer's map") |
| `HIGHWAY_MAX_KM` | 15 | service area: a request whose position is farther than this (km) from the east-west motorway is refused with a friendly message. The motorway is the line through the stations, west to east. `0` = no limit |
| `ROUTING` | on | `off` = never call the routing server, always show an estimate |
| `TILE_URL`, `TILE_ATTR` | OpenStreetMap | map tiles of the customer map (`https://…/{z}/{x}/{y}.png`) and the credit line shown on the map |
| `PORT`, `HOST` | `3000`, `0.0.0.0` | |

Behind nginx, use `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` and `TRUST_PROXY=true`.
The server takes the client IP from the **right** end of that header, so a client cannot fake it.

## Terms of use (customer app)

The terms (FR / AR / EN / ZH) are in `public/index.html`, in the last `<script>` block.
- Fill in `COMPANY` (RC, NIF, address, phone, e-mail): they are shown in article 2 and required by the e-commerce law 18-05.
- Tapping the terms line or the 18-07 line opens the text; the box is ticked only with "J'accepte".
- The accepted version (`TERMS_VERSION`) is saved with each consent. When you change the text, raise the version.

## Subscription formulas (prices in DZD, set in `PACKS` at the top of server.js)

| Formula | Daily (1 day) | Weekly (7 days) | Monthly (30 days) |
|---|---|---|---|
| F1 · Breakdown service only (خدمة العطل فقط) | 150 | 750 | 3 000 |
| F2 · + spare parts at purchase price (قطع الغيار بسعر الشراء) | 200 | 1 000 | 4 000 |
| F3 · + parts at purchase price + towing to the road exit (السحب إلى مخرج الطريق) | 250 | 1 250 | 5 000 |

Pack keys: `f1d f1w f1m f2d f2w f2m f3d f3w f3m`. Old packs (d1, d2, d3, d7, m1) can no longer be bought; subscribers who have one keep it until it expires (shown as "Ancien pack", counted as F1).
The intervenant sees the subscriber's formula after claiming the job; the admin sees it in the requests list. Terms of use article 9 describes the three formulas (version 1.1).

## Proof of payment (Baridi Mob, Dahabia, CIB)

1. The customer chooses Baridi Mob, Carte Dahabia or Carte CIB. The app shows the amount and **your account details** (`PAY_RIP`, `PAY_CCP`, `PAY_RIB`, `PAY_HOLDER` in `.env`).
2. After sending the request (tracking screen) — or after subscribing (waiting screen) — the customer taps **📎 Envoyer la preuve (photo ou PDF)**: a screenshot / photo of the receipt or a PDF. Photos are made lighter on the phone (max 1600 px); limit 6 MB, 5 proofs per request or subscription. The server checks the file content (JPEG, PNG, WebP or PDF only).
3. Admin panel: the payment cell shows "Preuve à vérifier" with **📎 Vérifier la preuve** (Demandes) — also in Abonnés. A chip "📎 Preuves à vérifier (n)" lists them, and a message appears when a new proof arrives.
4. The viewer shows the photo or the PDF (all proofs of that customer, newest first) with **✓ Confirmer le paiement** (→ "Payé"; for a waiting subscription: "Paiement reçu — valider l’abonnement", which also gives the customer the code) or **✕ Refuser la preuve** with a reason. The customer then reads "Preuve refusée : reason. Envoyez une preuve valide." and can send another one.
- Proofs are stored in the database (table `payment_proofs`), so they are included in your PostgreSQL backups. A station account sees the proofs of its own requests; subscription proofs stay with the general administrators.
- "Marquer payé" still works without a proof (e.g. payment checked by phone).
- If the customer reads "Les coordonnées de paiement vous seront communiquées par S.C.R.V." instead of your account, the `PAY_*` lines are missing from `.env` (restart after adding them).
- Behind nginx, allow the 6 MB files: `client_max_body_size 8m;` (nginx refuses anything over 1 MB by default; the customer then reads "Fichier trop lourd").

## Online card payment (Edahabia / CIB)

Optional. Set `PAY_PROVIDER` in `.env`, then restart the server. With a provider, a Dahabia / CIB customer is also offered the secure card page ("Payer par carte"); the proof upload stays available. Without a provider (default), Dahabia / CIB work with proofs only.

| Value | What happens |
|---|---|
| `none` (default) | No online payment. Dahabia / CIB are paid by transfer with a **proof of payment** (see above). |
| `test` | A fake payment page with "accepted" / "refused" buttons. **No real money.** Use it to try the whole flow. |
| `satim` | SATIM e-paiement (CIB + Edahabia). Needs a merchant contract with your bank: `SATIM_USERNAME`, `SATIM_PASSWORD`, `SATIM_TERMINAL_ID`, and `SATIM_API_URL` for production. |
| `chargily` | Chargily Pay V2 (Edahabia + CIB). Needs `CHARGILY_SECRET_KEY` from the Chargily dashboard. |

Also set `PUBLIC_URL` to the address customers use (your https domain in production): the customer comes back to `PUBLIC_URL/api/pay/return`.

How it maps to the integration checklist:
1. Merchant ID: `SATIM_TERMINAL_ID` (Chargily: your account key)
2. API credentials: `SATIM_USERNAME` / `SATIM_PASSWORD`, or `CHARGILY_SECRET_KEY`
3. Payment request: `POST /api/payments` (server calls SATIM `register.do` / Chargily `POST /checkouts`)
4. Payment URL: the customer is redirected to the SATIM / Chargily page
5. Return URL: `PUBLIC_URL/api/pay/return?pid=…`
6. Callback / IPN: `PUBLIC_URL/api/pay/webhook/chargily` (Chargily, signed with your key, needs https). SATIM has no IPN: the server checks the order on return, when the app asks, and with the "Vérifier" button in the admin panel.
7. Transaction ID: SATIM `orderId` / Chargily checkout id, plus the SATIM approval code, saved in the `payments` table
8. Payment verification: SATIM `confirmOrder.do` / Chargily `GET /checkouts/{id}`, amount always compared. URL parameters are never trusted.

- Guest request paid by card: the request is sent first (help is not delayed), then the tracking screen shows "Payer par carte".
- Subscription paid by card: the account is created as *pending*; the code works once the payment is confirmed.
- Admin panel → **Paiements** tab: every online payment with order number, transaction ID, approval code and the bank message.
- SATIM requires a certification of your payment pages before going live (they check the receipt, the 3020 number, etc.). Ask SATIM / your bank for their checklist.

## Admin accounts

- Main account: username **admin**, password = `ADMIN_TOKEN`. Only it sees the **Comptes** tab.
- Comptes tab: create one account per person (username 3–30 lowercase letters/digits/`.`/`_`/`-`, display name, password of 8+ characters), give a new password, deactivate/reactivate. A new password or a deactivation logs that person out at once.
- The logged-in name is shown in the top right, next to the logo. Every action is recorded under that name (request history `admin:karima`, subscription "validé par karima").
- Login limits: 5 wrong passwords per username per IP and 20 per IP in 15 minutes.
- Scripts can still send `Authorization: Bearer <ADMIN_TOKEN>` directly.

## Subscription confirmation (code given after validation)

1. The customer subscribes. Baridi Mob / CCP: the app shows **"En cours de traitement… Veuillez attendre la confirmation."** Card: after the payment the receipt shows the same message instead of the code.
2. Admin panel → Abonnés: new subscriptions are counted on the tab and show "code visible après validation". Check the payment, then click **Valider** (if the payment is not marked "Payé" the panel asks first). Optional: **SMS code** opens your phone's SMS app with the code ready to send.
3. If the customer's screen is still open, it switches by itself to **"Compte créé"** with the code and QR code.
4. Otherwise, in "Demander de l'aide" → ABONNÉ → **"Code oublié ou en attente ? Retrouvez-le"**, the customer types name, phone and plate: the code is filled in and checked ("Code validé ✓ — valable jusqu'au …"). Before validation it says the subscription is being processed. Limited to 10 failed lookups per IP per 10 minutes.
- If the app is closed while waiting, the home screen shows "⏳ Mon abonnement en attente de confirmation".
- Suspending a waiting subscription tells the customer it was not confirmed. The 1, 7 or 30 days start at validation.

## Feedback and timings

- When a job is "Terminée" (or "Annulée"), the tracking screen asks the customer for a rating from 1 to 10 and a comment (once per request). The scale is `FB_MAX` at the top of `server.js`. Ratings given before v2.4 were out of 9 and keep their value.
- Admin panel → **Avis** tab: rating, comment, time of the feedback, and five durations: Prise en charge (Nouvelle → Assignée), Départ (Assignée → En route), Trajet (En route → Sur place), **ETS** (Sur place → Terminée) and Total (Assignée → Terminée).
  - Every finished job gets all five times, computed from its status history. A skipped status (e.g. "Nouvelle" straight to "Sur place") is counted at the moment of the next recorded step (0) and marked °; it is left out of averages and sorted after real times. If a status went backwards, only the last forward run counts; a reopened job counts from its reopening.
  - "Trier par" (or click any column header, twice to reverse): most recent, best rating, fastest pick-up / departure / trip / ETS / total. Filter by intervenant.
  - **Classement des intervenants**: jobs, average rating and average times per intervenant, sortable by any column.
- The CSV export of requests includes the rating and comment.

## Stations (intervention sites)

- Admin panel → **Stations** tab: add a station with a name, a position, an optional place (PK, direction, exit) and phone, and whether it is **available**.
- Position: type `36.3746, 3.9012`, paste a Google Maps link (the exact pin is used), use degrees-minutes-seconds (`36°22'28.6"N 3°54'04.3"E`), or click **📍 Ma position** (needs HTTPS or localhost). The panel shows the parsed point with a "vérifier sur la carte" link and warns if it falls outside Algeria (usually latitude and longitude swapped).
- "Rendre indisponible / disponible" switches availability. A station already used by requests cannot be deleted (history), only made unavailable.
- Demandes tab → **Station** column: available stations sorted by distance from the customer (★ = nearest, e.g. "★ Bouira Est · 3,4 km"); unavailable ones are greyed out. A filter "Toutes les stations / Sans station / <station>" sits next to the search box.
- The intervenant sees the station (name, place, map link, phone) on his mission. The requests CSV export has a `station` column.

## Station of attribution and station accounts

- **Intervenants tab**: choose the intervenant's station when adding him ("Station d’attribution"), or change it later in the list.
- **Comptes tab** (main account): choose the station of each account when creating it, or change it in the list. "Toutes les stations" = general administrator.
- An account **attached to a station** only sees that station:
  - Demandes: its station's requests, plus new requests no station has taken yet ("Pas encore prise : toutes les stations la voient"). Assigning one of its intervenants, or choosing its station, takes the request for the station; the other stations stop seeing it. It can give a request back only while it is still "Nouvelle".
  - Intervenants: only its own (a new one is added to its station automatically).
  - Stations: only its own station (availability, place, phone…), no add / delete.
  - Avis, Aperçu and CSV export: its station only.
  - Abonnés, Paiements and Comptes stay with the general administrators (hidden for station accounts; the server refuses them with 403 `global_only`).
- Intervenant app: an intervenant attached to a station sees his station's new requests and the ones not yet taken (not the other stations'); taking one gives it to his station. His station is shown under his name.
- When a general administrator assigns an intervenant to a request without a station, the request goes to that intervenant's station.
- A station used by requests, intervenants or accounts cannot be deleted (make it unavailable).

## Languages and day / night mode

- Admin panel: **العربية / Français / English** (Arabic right to left) and a 🌙/☀️ button, on the login screen and in the top bar. Texts are in `public/admin-i18n.js` (French is written in `admin.html`).
- Intervenant app: **العربية / Français / English** and 🌙/☀️. Texts are in `public/driver-i18n.js`.
- The choice is kept on each device. Cancel reasons chosen by the intervenant are saved in French and shown in each reader's language; a reason typed by hand ("Autre") is shown as written.
- Customer app: **Français / English / العربية / 中文 / Español** (day / night). The terms of use (v1.3) exist in the five languages; article 8 explains the proof of payment.

## Logo

`public/logo.png` is the logo without background (used by the three apps). The app icons (`icon-*.png`, `driver-*.png`, `apple-touch-icon*.png`) are made from the same 1024 px logo; iPhone and round Android icons keep a white background because those systems require it.

## Intervenant app (رفيقي Intervenant)

- Logo and the name رفيقي Intervenant, his station, language and day/night buttons; shows "En ligne" / "Hors ligne" (connection to the server).
- **Accepting a mission**: a mission assigned by the admin first appears in red with **✅ Accepter la mission** and **✖ Refuser**. Until he answers:
  - a red counter (1, 2…) is shown on "Mes missions", in the tab title "(1) رفيقي Intervenant" and — on an installed app — on the app icon;
  - an alert sound + vibration repeats every 4 seconds;
  - a phone notification "Nouvelle mission R0000x" is shown if he allowed notifications (button **🔔 Activer les notifications**); tapping it opens the app.
  - Browsers only play sound after a first touch: after reopening the app, a **🔊 Activer le son des alertes** button appears until he touches the screen.
  - He cannot go "En route" before accepting. **Refuser** asks for a reason (déjà en intervention, trop loin, véhicule ou matériel indisponible, autre): the request goes back to "Nouvelle" without intervenant, and the admin reads "Refusée par l’intervenant X : motif" and assigns someone else.
  - Admin panel, under the intervenant: "⏳ En attente d’acceptation · n min" (red after 3 minutes) or "✓ Acceptée à hh:mm". A request given to him because the admin accepted his proposal (see below) counts as accepted.
  - The green banner "🔔 Nouvelle mission : R0000x · panne" lists only the missions still waiting for his answer. A mission leaves it as soon as he accepts or refuses it, or the admin gives it to another intervenant, cancels it or finishes it; the banner closes by itself when none is left (OK still closes it at once).
  - If an acceptance does not go through, the app says so ("La mission n’a pas pu être acceptée…") instead of doing nothing.
  - Sound and counter work while the app is open (also in the background on Android, less often). For alerts with the app fully closed, a push server would be needed.
- **Mes missions**: the list refreshes every 5 seconds. Each card shows the steps (Assignée → En route → Sur place → Terminée), the customer (📞 Appeler), vehicle, position (🧭 Itinéraire opens Google Maps directions), station, payment, note and ETA.
- One big button for the next step: **🚗 En route → 📍 Sur place → ✅ Terminée** (Terminée asks for confirmation and warns if cash was not marked as received).
- **✖ Annuler la mission**: the intervenant must choose a reason (client injoignable, déjà dépanné, véhicule introuvable, panne hors services, or "Autre" with text). The admin sees "Annulée par l’intervenant X : motif" under the status and in the history, and can reopen the request as "Nouvelle".
- **Demandes disponibles**: unassigned requests he can **propose himself for** (**Proposer mon intervention**) — see "Proposals" below. **Aujourd’hui**: his finished and cancelled missions of the day.

## v2.12 — deletions, editing, dashboard
- **Requests** and **Subscribers**: a checkbox on every row (and a select-all in the header, which selects what the current filter shows), then *Delete selection*.
- **Intervenants** and **Accounts**: *Modifier* (name, phone / username, station, optional new PIN / password) and *Supprimer*. **Stations**: *Supprimer* is always available; a station that is still used asks a second confirmation and detaches its requests and intervenants (an admin account attached to it must be moved first).
- **Overview** is now a dashboard: KPI cards, 14-day request and revenue charts, status donut, faults, top intervenants, station workload, subscribers.
- Deletions are permanent: take a backup first (see *Backups*).

## Proposals: "Proposer mon intervention" (v2.11)

An intervenant no longer grabs a request: the button sends a **proposal** and the administrator decides.

- Driver: the card shows "⏳ Proposition envoyée — en attente de validation" (with **Retirer ma proposition**). When the admin decides, the app shows a message (and a phone notification if allowed): **accepted** → the mission appears in "Mes missions" already accepted (no second "Accepter"); **refused / given to someone else** → "Merci pour votre initiative 👍". A refused proposal cannot be sent again for the same request. At most 5 proposals can wait at the same time.
- Admin, "Demandes" tab: on a *Nouvelle* request, the box **🙋 Intervenants volontaires** lists every volunteer with his record and **✓ Accepter la proposition** / **✖ Refuser la proposition**. Accepting assigns the request to him (status *Assignée*, already accepted) and closes the other proposals. Assigning someone by hand in the "Intervenant" list also settles the proposals (the matching one is "accepted"). A toast announces each new proposal; the filter chip **🙋 Propositions** shows only those requests.
- **Record / encouragement**: every proposal is an *initiative* and counts in the intervenant's record **whatever the decision** (accepted, refused, or given to someone else). Only a proposal he withdraws himself does not count. The driver sees `🌱/🥉/🥈/🥇 n initiatives · n acceptées · n terminées` under his name (levels at 5, 20 and 50 initiatives); the admin sees the same in the "Intervenants" tab (column *Initiatives*) and next to each volunteer. A refusal never penalises him.
- Table `request_offers` (one row per request + intervenant, created automatically at start-up). Proposals made before v2.11 are not in the record (the old "claim" assigned the request at once).

### Stations and who sees a request (v2.11)

- A new request is created with the **closest available station** (straight-line distance from the customer's position). The admin sees it already chosen in the *Station* column and can change it. Without a position, or with no available station, the station stays empty and the admin chooses.
- An intervenant **with a station** only sees (and can only propose himself for) requests of **his station**. An intervenant *without station* still sees every request. Requests created before this version without a station are visible to the admin only until a station is chosen.

## Installing the apps on a phone (رفيقي and رفيقي Intervenant)

Both the customer app (`/`) and the intervenant app (`/driver.html`) can be installed like real apps (icon on the home screen, full screen, opens without network to show the last screens).
- Android (Chrome, Edge, Samsung Internet): the **📲 Installer l’application** button, or browser menu ⋮ → "Installer l’application".
- iPhone (Safari): Share button → "Sur l’écran d’accueil" (the button shows these instructions).
- **Phones only offer installation over HTTPS** (your domain with a certificate, e.g. https://scrv.dz). On http://192.168.x.x the button only adds a shortcut. `localhost` works for tests on the PC.
- Files: `manifest.webmanifest`, `driver.webmanifest`, `sw.js`, `icon-*.png`, `driver-*.png`, `apple-touch-icon.png` (made from `logo.jpg`). After changing app files, live data is never cached: `/api/` and the admin panel always come from the server.

## Customer history

In the Demandes tab, a customer who came more than once shows **👤 Historique (n)** (same phone, whatever the format: 0555…, +213…) and/or **🚗 Véhicule (n)** (same plate). The button opens all their requests, the names and plates used, and their average rating.

## Customer app

- After a refresh, the app stays on the tracking screen. If the customer goes back to the home screen while a request is open, a "Suivre ma demande en cours" button brings them back.
- One consent box (law 18-07 + terms of use) with a "Lire" button that opens the text.

## Nearest station on the customer's map

When the customer opens "Demander de l'aide", the app asks for the phone's position and shows a real map with:
- the customer's position (with the GPS accuracy circle),
- the **nearest available station** (red marker), the route line, and a label with the station name, **distance and travel time**,
- a card below with the station's name, place, phone number (tap to call), distance and time.

How it works:
- `GET /api/stations/nearby?lat=&lng=` (public, 20 requests per minute per IP) takes the **available** stations (Stations tab), keeps the 3 closest in straight line, and asks the routing server (OSRM) for the road distance and time. The nearest by travel time is returned, with the route line.
- If the routing server cannot be reached (down, slow, blocked, `ROUTING=off`), the answer is an **estimate** (straight line × 1.35, at 45 km/h). The app shows "estimation" under the figures so nobody takes it for a measured time.
- Results are kept 60 seconds per 110 m cell. Only coordinates rounded to about 11 m leave the server.
- Stations marked unavailable are never shown. The position is never stored by this endpoint.
- If the customer refuses the location, the screen says so with a "Réessayer" button; the request can still be sent. If no station is available, the screen says that too.

Things to know before going live:
- The default routing server and map tiles are **free public services for light use** (OSRM demo server, OpenStreetMap tiles). For a real launch use your own: `OSRM_URL` (self-hosted OSRM) and `TILE_URL` (a tile provider such as MapTiler, Stadia, or your own tile server) with its `TILE_ATTR` credit.
- The map is drawn by the app itself (no map library, no third-party script in the page). Tile images are requested from the tile server by the customer's phone; the server needs internet access only for the routing call.
- The map and the figures need a phone connection. Offline, the position and the station card are still shown if the last answer is fresh; otherwise the card says it cannot find the station.
- Phones only give the position over HTTPS (or `localhost`): test with your https domain.

## Request status rules

- Admin: any change while the job is open (new / assigned / enroute / arrived). A cancelled job can only be reopened as "new". "done" is final.
  Setting "new" or removing the driver puts the job back in the pool for drivers. Giving the job to another driver sets it back to "assigned".
- Driver: accepts or refuses an assigned job first (`409 accept_first` otherwise); then only forward on his own job (assigned → enroute → arrived → done), or cancelled with a reason while the job is open. Cannot change a cancelled or finished job.
- Errors: `409 bad_transition`, `409 closed`, `409 already_taken`.

## Drivers

- New PINs are 6–8 digits. Old 4–5 digit PINs still work for login; change them in the admin panel.
- Changing a driver's PIN or deactivating them logs out all their sessions immediately.
- Login limits (failed attempts only): 5 per phone per IP / 15 min, 20 per IP / 15 min, 50 per phone / 24 h.
  Changing the PIN or reactivating the driver in the admin panel clears these limits.

## API
Public
- POST /api/subscribers        create subscriber → {status:'pending', code:null, ticket} (code only when AUTO_ACTIVATE=true)
- GET  /api/subscribers/status?ticket=   status of my subscription; code once validated
- POST /api/subscribers/lookup  {nm, ph, pl} → {status, code (only if active), expiresAt}
- POST /api/requests           help request (subscriber code, or guest details + consent)
- GET  /api/requests/:id       live status + assigned driver (name, phone) for the tracking screen
- GET  /api/health             200 if the database answers, 503 if not
- POST /api/requests/:id/proof           body = the photo / PDF (raw, max 6 MB) → {id, mime, size, status:'new'}
- POST /api/subscribers/proof?ticket=    same for a subscription
- GET  /api/config                       {pay, fbMax, proofPm, bank:{holder, ccp, rip, rib}, tiles:{url, attr}}
- GET  /api/stations/nearby?lat=&lng=    {stations:[{id, nm, place, ph, lat, lng, km, min, estimated}] (nearest first, up to 3), route:[[lat,lng],…] | null, routing:'osrm'|'estimate'|'none'}

Driver (Authorization: Bearer <token from login>, valid 12 h)
- POST  /api/driver/login               {ph, pin}  (rate limited)
- GET   /api/driver/requests            my open jobs + unassigned new requests (no customer details until claimed)
- PATCH /api/driver/requests/:id        {action:'accept'} | {action:'refuse', reason} | {action:'claim'} (= proposal, status stays *new*; answer has `offer`) | {action:'withdraw'} | {status: enroute|arrived|done, etaMin} | {status:'cancelled', reason} | {paymentStatus:'paid'} (cash only)  — any other action → 400 {field:'action'}

Admin (Authorization: Bearer <token from POST /api/admin/login {username, password}>, valid 12 h, or ADMIN_TOKEN)
- GET   /api/admin/me                    logged-in account (+ station for a station account)
- GET/POST /api/admin/admins, PATCH/DELETE /api/admin/admins/:id   (main account only: username, nm, password, active, stationId — null = all stations)
- GET/POST /api/admin/drivers, PATCH/DELETE /api/admin/drivers/:id   (nm, ph, pin, active, stationId — station accounts: own station only; DELETE sends his open missions back to *new*, his finished jobs stay without his name)
- GET   /api/admin/requests?status=&q=&limit=   (limit 1–1000, default 200); each request has `offers` (pending proposals with the intervenant's record)
- DELETE /api/admin/requests             {ids:[…]} up to 500 — also deletes their history, offers, proofs and online payments (station accounts: own station only)
- DELETE /api/admin/subscribers          {codes:[…]} up to 500, general administrators only — deletes their proofs and subscription payments; their past requests stay (link cut)
- PATCH /api/admin/offers/:id            {status:'accepted'|'refused', note?}  accepted → request assigned to him; 409 closed / offer_closed / driver_inactive / other_station
- PATCH /api/admin/requests/:id|ref      status, etaMin, paymentStatus, note, driverId (null to unassign), stationId (null to remove; 409 station_unavailable)
- GET   /api/admin/proofs?requestId=|subscriberCode=   proofs (newest first); GET /api/admin/proofs/:id = the file; PATCH {status:'accepted'|'refused', note}
- GET/POST /api/admin/stations, PATCH/DELETE /api/admin/stations/:id   (nm, lat, lng, place, ph, available; DELETE → 409 in_use if used, `?force=1` detaches its requests and intervenants; 409 has_accounts while an admin account is attached)
- GET   /api/admin/subscribers?status=&q=
- GET   /api/admin/subscribers/:code     detail + request history
- PATCH /api/admin/subscribers/:code     status (active = Valider), paymentStatus, extendDays, nm, ph, pl, vt
- GET   /api/admin/stats                 totals + `daily` (last 14 days: requests, money) + `extra` (average rating, active intervenants, available stations, proofs to check) for the Overview dashboard
- GET   /api/admin/export/requests.csv | subscribers.csv

## Backups

    pg_dump -Fc scrv > scrv-$(date +%F).dump        # backup
    pg_restore -d scrv --clean scrv-2026-11-25.dump  # restore

Rate limits are kept in memory, so they assume one server process. Running several copies behind a load balancer would need a shared store (e.g. Redis) for them.
