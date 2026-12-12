# Academic catalog and database upgrade

## Admin workflow

1. Open **Admin → Academic** and create a department and an academic term. The term's date range controls when its timetable can open in Cairo time.
2. Add the subject, then create an offering for that term. Add groups to the offering for section attendance.
3. Create student and instructor profiles. Use **Create portal account** for people who need a login. You can enable, disable, or reset a linked login later from the profile. Set terminal PINs separately under **Admin → Terminals**.
4. Add teaching assignments and student enrollments. A student can take a different group in each offering. Use **Enrollments** to change a group or archive a registration.
5. In **Schedule**, select the year, semester and level. Use a group for a section. A lecture without a group includes the offering's active enrollment. Save a draft and publish it when ready.
6. In **Settings**, update the warning thresholds and how many minutes after the scheduled start count as late. Saved values apply to the portal and new attendance marks.
7. In **Reports**, filter closed sessions by term, subject, group, instructor or a student with recorded attendance. The export uses the filtered session list.

```mermaid
erDiagram
    DEPARTMENTS ||--o{ SUBJECTS : contains
    SUBJECTS ||--o{ SUBJECT_OFFERINGS : offered
    ACADEMIC_TERMS ||--o{ SUBJECT_OFFERINGS : contains
    SUBJECT_OFFERINGS ||--o{ GROUPS : contains
    SUBJECT_OFFERINGS ||--o{ ENROLLMENTS : accepts
    STUDENTS ||--o{ ENROLLMENTS : registers
    GROUPS o|--o{ ENROLLMENTS : places
    SUBJECT_OFFERINGS ||--o{ TEACHING_ASSIGNMENTS : staffed
    SUBJECT_OFFERINGS ||--o{ SCHEDULES : scheduled
    SCHEDULES ||--o{ SESSIONS : opens
    SESSIONS ||--o{ ATTENDANCE_RECORDS : records
    STUDENTS ||--o{ ATTENDANCE_RECORDS : receives
```

## Upgrade an existing installation

- Use the existing [backup and recovery runbook](deployment-and-handover.md) to create and restore a verified backup. Stop PocketBase before copying its data folder directly. Run the upgrade on the restored copy first.
- Start the new backend against the copy so PocketBase applies migrations `1775851191` and `1775851192`. Review **Admin → Academic → Migration review**. Check attendance mark IDs and totals, room assignments, active accounts, RFID cards and a representative roster before scheduling the production upgrade.
- The migration keeps session and attendance IDs, roster snapshots, account links, card IDs and face registrations. It creates offering-specific groups from legacy schedules and reports ambiguous group mappings, subject codes and historical enrollment terms for review. Resolve flagged enrollments before publishing a new version of any timetable marked for review.
- The database uses one subject code, one student enrollment status and one source for calculated student attendance percentages. Retired profile passwords and PIN fields are removed. A few old scheduling and assignment fields remain available for the compatibility path. New schedules use the offering-based model.
- If the production upgrade needs to be reversed, stop the new backend and restore the pre-upgrade data backup together with the prior backend and frontend. Forward migrations that remove columns are recovered from that backup.

## Verify locally

Run the standard PocketBase regression suites and frontend production build. To rehearse the upgrade and the fresh demo seed against synthetic project data, run this from the repository root.

```powershell
python ops/verify_academic_upgrade.py --pocketbase backend/pocketbase/.runtime/pocketbase.exe
```

The checked-in sample includes 210 sessions and 630 attendance marks. The rehearsal compares their IDs and mark data before and after the migration, checks database integrity, and repeats the migration command to verify it is safe to rerun.
