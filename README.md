# S.C.R.V — v2.14.27

## Start (Windows / PowerShell)

Use the explicit environment-file command:

```powershell
node --env-file=.env server.js
```

Copy your existing `.env` into this project folder before starting. Do not reset or recreate the PostgreSQL database.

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
