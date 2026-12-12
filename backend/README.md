# PocketBase backend

## Start a local instance

From the repository root in PowerShell:

    Set-Location backend/pocketbase
    .\setup.ps1

The script installs the checksum-pinned PocketBase 0.40.6 runtime using Python 3.11 or newer, starts it on loopback, and applies the tracked migrations. The schema JSON files are historical fixtures. Use the migrations for new installations and rehearsals of upgrades.

When starting the executable directly, run from the backend/pocketbase directory so PocketBase can resolve migration modules:

    python ../../ops/install_runtime.py
    .\.runtime\pocketbase.exe serve --http=127.0.0.1:8090 --hooksDir=pb_hooks --migrationsDir=pb_migrations

Open the first-run administrator URL printed by PocketBase and create an individual local superuser. The API exposes GET /api/health for liveness and GET /api/ready for readiness. Start the frontend with npm ci and npm run dev in the frontend directory.

Back up an existing database before an upgrade. Rehearse the migration on a copy and compare the attendance record IDs, relations, and totals.

## Provision portal users

Create the person’s existing application profile in professors, students, or teaching_assistants. In the private PocketBase admin interface, create a portal_accounts record with a unique login email, an individual password, and its role. Fill exactly one matching profile relation, using professor_profile, student_profile, or ta_profile. For an application administrator, set the role to admin and leave all three profile relations empty. Share initial credentials through the institution’s approved private channel.

The portal uses HTTPS on a single origin. Sign-in sets a browser-session cookie with a 12-hour server limit. Remember me sets a seven-day limit and a persistent cookie. Sign-out, disabling the account, and password reset invalidate the relevant sessions. The application admin role has access to timetable, reporting, profile, room, and terminal operations. Infrastructure settings and account provisioning use the private PocketBase admin interface.

Set ATTENDANCE_PUBLIC_ORIGIN to the gateway's exact HTTPS origin on the backend. Set the PocketBase Application URL to the same value and configure SMTP in PocketBase Settings. Send a reset to a staging account and follow its link to verify SMTP and the portal route. For loopback development, the Vite proxy preserves the portal host. Run PocketBase on loopback and open the Vite URL on 127.0.0.1.

## Demo data and the attendance terminal

Run seed.js against an empty disposable demo database with PB_ADMIN_EMAIL and PB_ADMIN_PASSWORD. It creates academic terms, offerings and registrations alongside the sample timetable and historical attendance. Add demo logins from **Admin → Academic**. Review and publish the timetable before opening room sessions. See the [academic catalog and upgrade guide](../docs/academic-database.md) for the admin workflow, migration checks and recovery.

Before upgrading, back up PocketBase and close or reconcile any old active session. The migration preserves schedule and attendance IDs, normalizes weekday, semester and card formats, and stops on duplicate canonical card UIDs. Existing unversioned timetable rows are available for review in the timetable editor. Save and publish each active level and term to authorize terminal starts.

## Provision a room terminal

In the admin portal, open **Terminals** to set or reset a professor's or TA's PIN by name. Select a room to check its devices, current session, and today's and tomorrow's timetable in Cairo time. **Refresh** updates the room status. A class can open up to 15 minutes early when it is published and an active assigned instructor has a PIN. If both assigned staff use the same PIN, reset one of them. A matching PIN shared by two eligible accounts is rejected and PocketBase records a warning without logging the PIN.

Use an authorized admin session to call these routes. The browser session sends its cookie and CSRF header with each request. Private infrastructure operators can use their PocketBase Bearer credential on the backend.

| Operation | Request | Result |
| --- | --- | --- |
| POST /api/custom/admin/devices | room_id and a device label | device_id, room_id and device_token. Store the token when it is issued. |
| POST /api/custom/admin/devices/{id}/revoke | Empty body | Revokes the terminal credential immediately. |
| POST /api/custom/admin/instructor-pin | account_id and a four-to-eight-digit PIN string | Sets the assigned instructor's personal terminal PIN. |

For a [local laptop camera pilot](../hardware/camera_pilot/README.md), set `face_enabled` to `true` when provisioning the room device. This authorizes that device to read the active room's roster and submit recognized student IDs. Use a separate credential for the pilot.

To register a student's face, sign in to the portal as an administrator and choose **Users → Students → Register face**. The portal issues a ten-minute, one-time code for the camera laptop. PocketBase records the completed registration, and the encrypted face template stays on the laptop.

Use the staged HTTPS gateway for a real terminal. The backend computes timetable windows in Africa/Cairo. The pilot uses September–January as first term, February–August as second term, and same-day timetable entries. An occurrence is identified by subject, type, cohort and scheduled Cairo date and start. Moving it to another room preserves its existing attendance.

## Verify locally

Run the disposable fixture from the repository root. The runner binds PocketBase to loopback and stops its own process when finished.

```powershell
./backend/pocketbase/tests/run-local.ps1
```

Use -Suite phase2 or -Suite phase3 to run one suite. Use -NodePath if Node is outside PATH. The release workflow uses Node.js 24. Run the release rehearsal against the installed binary with Python from the repository root. Add --backup when age and age-keygen are installed.

```powershell
python ops/verify_local.py --pocketbase backend/pocketbase/.runtime/pocketbase.exe --backup
```

[Hardware guide](../hardware/README.md) · [Deployment and recovery runbook](../docs/deployment-and-handover.md)
