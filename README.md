# S.C.R.V — v2.14.20

## Start (Windows / PowerShell)

Use the explicit environment-file command:

```powershell
node --env-file=.env server.js
```

Copy your existing `.env` into this project folder before starting. Do not reset or recreate the PostgreSQL database.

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
