# S.C.R.V — v2.14.37

## v2.14.38 — Android apps (customer + join)

- Join app: new "Compte S.C.R.V" card (holder, CCP, RIP, RIB) with Copy buttons, shown to pending, approved and inactive members. Data comes from Company Info.
- Company name in the header follows the language in the customer app (FR/EN/AR/ZH/ES; Spanish was falling back to French) and in the join app (FR/EN/AR).
- Layout: safe-area insets (status/navigation bar), no horizontal overflow at 320-412 px.
- Camera: QR scan works without the browser BarcodeDetector (bundled jsQR), clear message when the camera is denied. The Android wrapper now asks for camera and location permission when the app opens.
- Reminder: bank details are DATA (Admin > Company Info > payment account) — fill them on the server the app points to.

## v2.14.37 changes

- **Selected text no longer disappears**: the customer app rebuilt the account block (RIP / CCP / holder) every 5 s, which cleared whatever the person had selected to copy. Blocks are now rewritten only when their content really changes (customer app and intervenant app).
- **Inactive intervenant account**: a member whose account is switched off, and who enters the right PIN on the join page, now sees a clear "Compte intervenant inactif" screen with the reason and the company phone number(s) / e-mail (taken from Company Info, tap-to-call) instead of the generic "request accepted" message. The administrator can type an optional reason when deactivating (Intervenants and Broadcast tabs); it is cleared on reactivation. A wrong PIN still looks like any other failed login.

## v2.14.36 changes

- **Journal (new admin tab, before Company Info)**: every action that changes something is recorded — who (administrator, intervenant, Broadcast member, customer), when, from which IP, what, on which record, and with which result (accepted or refused). Filters: period, actor, result, free search; paging; CSV export. The table is append-only (the database refuses UPDATE and DELETE). Passwords, PINs, tokens, API keys and URLs are never stored (shown as "masqué"); reads (GET) are not logged. Access: general administrators with the "Journal" permission (station accounts have none).
- **Company Info** forms no longer reset every 5 seconds: what you type or choose (RIP, SATIM, …) stays until you save.
- **Service area (East–West motorway)** moved from Tarifs to Company Info.
- **Dashboard**: new "Broadcast team" section (members, active / awaiting payment / expired, applications and subscriptions to handle, broadcasts and replies today, team subscriptions collected, members by speciality, top responders over 30 days).

## v2.14.35 changes

- **Company Info now holds all the configuration** (global admin only): payment account (holder, RIP, CCP, RIB), online-payment provider (none / test / SATIM / Chargily with their credentials) and the **driver app on/off** switch. The SMS notification settings moved here from "Tarifs".
- Values saved in the admin override `.env`; an empty field falls back to `.env`. Passwords and API keys are stored encrypted (key derived from `SESSION_SECRET`) and are never sent back to the browser.
- **Copier** buttons next to the RIB / RIP / CCP in the customer app and in the intervenant (driver) app.
- **All intervenant and broadcast sign-ins happen on the join page only.** `driver.html` has no login form any more and sends visitors without a session to `join.html`.
- Driver app switched off: members see an "unavailable" card; join login answers a clear message (applicants can still follow their request).
- Removed the two shortcut buttons (config, Broadcast) from the requests bar.

## Start (Windows / PowerShell)

Use the explicit environment-file command:

```powershell
node --env-file=.env server.js
```

Copy your existing `.env` into this project folder before starting. Do not reset or recreate the PostgreSQL database.

## v2.14.34 changes (account closed until the payment is validated)
- A Broadcast member who has **never paid** (accepted from /join.html, or created with the subscription required) is shown in the admin as **« En attente de paiement »** instead of « Actif » (« Abonnement expiré » once a plan has run out).
- His app opens **only the payment screen** (choose a plan, pay, attach the proof): no missions, no pool, no alert/sound/notification buttons, no online status. The server returns him no mission at all (`sub.payOnly`).
- **No request can be given to him**, not even by the administration (`403 subscription_required`), until the payment is validated; offers he made before are refused too. A member who already paid and only renews keeps working until his current plan ends.
- The acceptance SMS now says the account opens after the payment. Admin and driver texts in FR/EN/AR. Service-worker cache `rafiki-v37`.

## v2.14.33 changes (join page)
- The **banner picture is shown whole** (it used to be cut to a thin strip, hiding the logo). It keeps its own proportions whatever picture is uploaded in the admin panel (wide or tall) and is scaled to the room left on the phone screen, so page 1 still fits without scrolling. On very short screens (about 670 px high or less, or 770 px when a saved request is shown) the banner is left out.
- The green flag **JOIN Dépanini is now the button** to the next page (with an arrow); the separate green "Suivant" button of page 1 is gone. Page 2 keeps its own "Suivant ›".
- The **"Installer l'application" button is removed** from the join page.
- Service-worker cache `rafiki-v36`.

## v2.14.32 changes
- **Proof of payment first.** A Broadcast member who chooses **Baridi Mob / CCP** must attach the transfer receipt (photo JPEG / PNG / WebP or PDF, up to 6 MB, up to 5 files) before the request can be sent. Until the administration has checked the proof and validated the payment, the member stays blocked from working (the missions already assigned stay reachable). If the upload fails after the request was created, the screen offers to send the proof again. **Cash** requests need no proof (the money is handed over in person and the administrator validates). Refusing a request never needs a proof.
- Admin (Broadcast > Abonnement): each pending transfer shows **📎 Preuve n** buttons that open the receipt, or the tag "Preuve de paiement manquante" with the *Valider* button disabled. The server also refuses the validation (`409 proof_required`). Station administrators only see the proofs of their own members.
- **Join page in three short screens** (made to fit a phone without scrolling): 1) login + "Pas encore dans l'équipe ?" + the green **JOIN Dépanini** flag + green **Suivant ›**; 2) the activity choice (Intervenant / Service and specialties) with a green **Suivant ›** that always stays in view; 3) the information form. The browser Back button walks back through the screens; the phone number typed on page 1 is carried over. On short screens (< 720 px high) the banner is hidden.
- **SMS gateway configurable from the admin panel** (Tarifs > Notifications SMS > *Passerelle SMS*): mode (server `.env` / Twilio / other web gateway / none), sender number or name, gateway address and method, headers, expected answer, Twilio SID / messaging service / token, and the **site address written in the SMS**. Values saved in the admin win over `.env`; a field left empty falls back to `.env`. Secrets (Twilio token, gateway address with key, headers) are stored **encrypted** (AES-256-GCM, key derived from `SESSION_SECRET`) and are never shown again; *Effacer* erases one. If `SESSION_SECRET` is changed, saved secrets become unreadable and must be typed again. The country code stays in `.env` (`SMS_COUNTRY_CODE`).
- New table `team_sub_proofs` (created automatically at start, nothing to run by hand). Service-worker cache `rafiki-v35`.

## v2.14.31 changes
- **One login for everybody** (`/join.html` and `/driver.html`, same server door `POST /api/entry`): type phone number + PIN. A registered member (intervenant or Broadcast) goes straight into the app; an applicant sees where the request stands (received / accepted / refused with reason); an unknown number or a wrong PIN gets the same polite message and is invited to follow the join procedure (the number is carried into the form). The number can be typed `0661…`, `+213661…` or `213661…`: all find the same account (also at registration, so one person cannot register twice with two spellings).
- **SMS notifications after validation.** The gateway account lives in `.env` (`SMS_PROVIDER=twilio` or `http`, see `.env.example`). In the admin panel (Tarifs > Notifications SMS) the general administrator switches SMS on, chooses the events (request accepted, request refused, subscription validated or free forfait granted, subscription payment refused), edits the texts in French, English and Arabic (variables `{nm} {url} {plan} {until} {reason}`), sends a test SMS and reads the list of the latest SMS. The applicant's language chosen on the join page is used. The PIN is never sent. A gateway failure never blocks an approval: it is recorded in the list.
- Without a gateway: a **✉ SMS** button on every decided join request opens the same text in the administrator's own SMS app (and copies it).
- Set `PUBLIC_URL` in `.env` to your real address: it is the link written in the SMS.
- New table `sms_log`, new column `broadcast_applications.lang` (created automatically). Service-worker cache `rafiki-v34`.

## v2.14.30 changes
- **Distance from the East-West motorway is now set in the admin panel** (Tarifs tab → "Zone de service"). 0 = no limit. Until it is saved the server default is used (`HIGHWAY_MAX_KM`, 15 km).
- **Subscription prices of the joining Broadcast team are set in the admin panel** (Tarifs tab → "Abonnement de l'équipe Broadcast"): plans per type (Intervenant / Service), duration, price, active or hidden, and an on/off switch "subscription required for new members". The seeded prices (3 000 / 8 000 / 28 000 DA for interventions, 2 000 / 5 500 / 20 000 DA for services) are placeholders: edit them.
- After the admin accepts a join request, the member signs in on `/driver.html` and sees a subscription screen (plans, cash or Baridi Mob / CCP). A member whose subscription is missing or ended no longer sees or answers the Broadcast pool; missions already assigned to him stay usable. A plan at 0 DA activates at once.
- Broadcast tab, new "Abonnement" column: validate or refuse a payment, 🎁 grant a free forfait (days), require or stop requiring, end now. Payments for team plans are validated by hand (online card payment is not wired for them).
- New tables `team_sub_plans`, `team_subscriptions`; new columns `drivers.team_sub_required`, `drivers.team_sub_until` (created automatically at start-up). Service-worker cache `rafiki-v33`.

## v2.14.27 changes

- **Arabic prices (customer app):** the number is kept in one piece (e.g. `3 050`) with the currency after it, so groups of digits no longer get reversed or split in right-to-left text. Group separators are non-breaking spaces in every language.
- **Join page, Arabic:** the confirmation tick box now sits on the right, next to the start of its sentence (it was pushed to the left).

## v2.14.26 changes

- **Fix: *Suivre ma demande* showed "Une erreur est survenue".** A decided request no longer holds the PIN, so the check failed. An accepted request is now verified against the account created from it (the PIN the applicant uses to sign in); a rejected request keeps its hashed PIN so the applicant can read the reason. Requests rejected before this version cannot be tracked (their PIN was already erased).
- **Join page: specialities are always up to date.** The list (e.g. a new *Scanner* service added in the admin Broadcast tab) reloads when the app returns to the foreground, every 30 s on the first page, and when switching Intervenant / Service.

## v2.14.24 changes

- **Join app: *Suivre ma demande* now asks for the phone number and the PIN** chosen at registration (new `POST /api/applications/track`; limited tries per IP and per number). The button is always shown on the landing page; the status page can be refreshed during the session.
- **Admin: *Aperçu* tab moved to the end**, after *Company Info*.
- **Admin: the Join cards editor is now a compact collapsible panel** (click the 🚩 line to open): two small cards side by side with icon tile, 🖼 picture upload, ✕ remove, and FR / EN / ع tabs for name and description. The Join page always reloads the cards from the server (and again when the app comes back to the foreground).
- Note: each language is edited separately — the Join page shows the language of the visitor, so a change made in the EN tab is visible when the page is in English.

## v2.14.23 changes

- **Join app, page 1 now holds the activity choice.** The *Intervenant / Service* cards and the specialities moved from page 2 to the landing page, above **Suivant**. **Suivant** is refused until at least one speciality is ticked.
- **Page 2 = details only** (identity, PIN, documents). It starts with a short recap of the chosen activity, has **Retour** at the top and at the bottom (nothing typed is lost), and its final button is **Enregistrer et quitter**: it saves the request, then shows the follow-up page.
- **The two cards are editable by the administrator**: Broadcast tab → *Page Join — cartes Intervenant / Service*. For each card: icon (emoji or a small uploaded picture), name and description in French, English and Arabic. *Rétablir par défaut* restores the original cards.
- New endpoints: `GET /api/join/config` (public) and `GET/PUT /api/admin/join-page` (general administrators, Broadcast `View` / `Edit`). Stored in `app_settings` (key `join_page`): no schema change.
- Version 2.14.27, service-worker cache `rafiki-v28`.

## v2.14.22 changes

- **The JOIN flag is removed from the customer app** (`/`). The customer app no longer has anything about joining the team.
- **New separate app: Join** (`/join.html`). It is installable on its own (own icon with a "JOIN" label, own manifest `join.webmanifest`, scope `/join.html`), like the intervenant app. Still linked from the intervenant login page and from the admin Broadcast tab.
- **Two pages instead of one:**
  1. **Landing page** — banner and the *JOIN Dépanini* flag only, no information asked. Button **Suivant / Next / التالي**. If the applicant already sent a request, a **Suivre ma demande** button follows its decision. An install button appears when the browser allows it.
  2. **Information page** — the existing form (activity, specialities, details, PIN, documents), with a **Retour / Back** button. The phone's Back button also returns to the landing page.
- The service worker now also caches the Join app (cache `rafiki-v27`). No server, API or database change.

## v2.14.21 changes

- New public page **/join.html** (linked from the intervenant login page): intervenants and services ask to join the team. They choose Intervenant or Service, their specialities, enter their details, choose their own PIN and attach documents (ID required; licence/registration, insurance, other optional — photo or PDF, 6 MB max each).
- New **Demandes d’adhésion** section at the top of the admin **Broadcast** tab, with a badge on the tab. The administrator opens each document, then **Accepts** (confirms the documents were checked, adjusts specialities and station) or **Rejects** (optional reason shown to the applicant).
- Accepting creates the Broadcast account in the existing list, with the PIN the applicant chose. The applicant follows the decision on the same page.
- Permissions: uses the Broadcast module — `View` to see requests, `Approve` to accept/reject, `Delete` to remove decided requests. General administrators only (not station-scoped accounts).
- Protections: limit of 5 requests per hour per IP, file content is checked (not the file name), a phone number already in the team or already pending is refused, a request without documents cannot be accepted.

The new tables (`broadcast_applications`, `broadcast_application_docs`) are added automatically at startup.

## v2.14.20 changes

- Broadcast service accounts no longer volunteer: they answer Available / Not available with a note and an optional picture.
- Answers appear under the request in the admin panel and in the PDF report.
- A button opens the message box when the category is already selected.

The database changes are added automatically at startup.

## v2.14.19 changes

- Broadcast is locked once a request is finished or cancelled.
- Choosing a category opens a message box with Broadcast / Cancel; the message is shown to intervenants and printed in the PDF report.
- Categories are of type Intervention or Service. Service broadcasts are also open to company intervenants.
- New Broadcast accounts choose Intervenant or Service first.

The database columns are added automatically at startup.

## v2.14.18 changes

- Station-scoped Broadcast intervenants: station administrators with Broadcast `View` permission can open Broadcast and see only providers assigned to their station.
- Station administrators can create, edit, deactivate, and delete Broadcast intervenants at their own station, subject to the account's Broadcast action permissions.
- Broadcast intervenant creation now includes a station selector for the main administrator. A station administrator is automatically assigned to their own station.
- The main administrator can change a Broadcast intervenant's station from the Station column.
- Broadcast categories remain global configuration and are managed by the main administrator.
- Updated server, admin and driver page versions and service-worker cache revision to prevent the old-page/new-server mismatch warning.

## Important

Existing PostgreSQL data is preserved. No database reset or schema migration is required for these changes.

For station administrators, enable the **Broadcast** module's `View` permission and the required actions (`Create`, `Modify`, `Delete`, `Administer`) in Accounts. The API enforces both permissions and station boundaries.
