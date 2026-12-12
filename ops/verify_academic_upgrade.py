"""Rehearse the academic migration on the repository's synthetic pre-upgrade data."""
import argparse
import contextlib
import io
import os
from pathlib import Path
import secrets
import shutil
import socket
import sqlite3
import subprocess
import tempfile
import time
from urllib.request import urlopen
import zipfile


ROOT = Path(__file__).resolve().parents[1]
CURRENT = ROOT / "backend" / "pocketbase"
PRE_UPGRADE = "3a7189fb7c5c37e9e1c4f28aa9736c4703b8ca0d"
FLAGS = ["--dev=false", "--hooksDir=pb_hooks", "--migrationsDir=pb_migrations"]


def run(cmd, folder, **kwargs):
    return subprocess.run(cmd, cwd=folder, timeout=180, check=True, **kwargs)


@contextlib.contextmanager
def serve(binary, project, data, port, log):
    command = [binary, "serve", f"--dir={data}", f"--http=127.0.0.1:{port}", *FLAGS]
    with log.open("ab") as output:
        server = subprocess.Popen(command, cwd=project, stdout=output, stderr=output)
        try:
            for _ in range(100):
                if server.poll() is not None:
                    raise RuntimeError(f"PocketBase exited. See {log}")
                try:
                    with urlopen(f"http://127.0.0.1:{port}/api/health", timeout=1) as response:
                        if response.status == 200:
                            break
                except OSError:
                    time.sleep(0.1)
            else:
                raise RuntimeError(f"PocketBase did not start. See {log}")
            yield
        finally:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill()
                server.wait()


def history(folder):
    with contextlib.closing(sqlite3.connect(folder / "data.db")) as db:
        return {
            "sessions": db.execute("SELECT id, schedule_id, status, present_count, absent_count, late_count FROM sessions ORDER BY id").fetchall(),
            "marks": db.execute("SELECT id, session_id, student_id, subject_id, status, check_in_time FROM attendance_records ORDER BY id").fetchall(),
            "students": db.execute("SELECT id, rfid_card_id, rfid_status FROM students ORDER BY id").fetchall(),
            "faces": db.execute("SELECT id, student_id, registered_at FROM face_enrollments ORDER BY id").fetchall(),
        }


def inspect_catalog(folder):
    with contextlib.closing(sqlite3.connect(folder / "data.db")) as db:
        assert db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        assert db.execute("SELECT count(*) FROM schedules WHERE offering_id != ''").fetchone()[0] > 0
        assert db.execute("SELECT count(*) FROM enrollments").fetchone()[0] > 0
        assert db.execute("SELECT count(*) FROM teaching_assignments").fetchone()[0] > 0
        assert not db.execute("""SELECT schedules.id FROM schedules JOIN groups ON groups.id = schedules.group_id
            WHERE schedules.offering_id != '' AND groups.offering_id != schedules.offering_id""").fetchall()
        assert "password_hash" not in {row[1] for row in db.execute("PRAGMA table_info(professors)")}
        return dict(db.execute("SELECT resource, count(*) FROM migration_issues GROUP BY resource").fetchall())


def verify(binary, scratch):
    legacy = scratch / "legacy"
    export = run(["git", "archive", "--format=zip", PRE_UPGRADE, "backend/pocketbase"], ROOT, capture_output=True)
    with zipfile.ZipFile(io.BytesIO(export.stdout)) as archive:
        archive.extractall(legacy)
    project = legacy / "backend" / "pocketbase"
    original = scratch / "original-data"
    upgraded = scratch / "upgraded-data"
    email = "academic-upgrade-test@example.invalid"
    password = secrets.token_urlsafe(24)
    run([binary, "superuser", "upsert", email, password, f"--dir={original}", *FLAGS], project, capture_output=True)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    with serve(binary, project, original, port, scratch / "server.log"):
        fixture_env = dict(os.environ, PB_URL=f"http://127.0.0.1:{port}", PB_ADMIN_EMAIL=email, PB_ADMIN_PASSWORD=password)
        with (scratch / "seed.log").open("wb") as log:
            run(["node", "seed.js"], project, env=fixture_env, stdout=log, stderr=log)
    baseline = history(original)
    assert len(baseline["sessions"]) == 210 and len(baseline["marks"]) == 630
    shutil.copytree(original, upgraded)
    run([binary, "migrate", "up", f"--dir={upgraded}", *FLAGS], CURRENT)
    assert history(upgraded) == baseline
    issues = inspect_catalog(upgraded)
    run([binary, "migrate", "up", f"--dir={upgraded}", *FLAGS], CURRENT)
    assert history(upgraded) == baseline and inspect_catalog(upgraded) == issues
    assert history(original) == baseline
    print(f"PASS upgrade and repeat run preserved all 210 sessions and 630 marks. Review issues by resource: {issues}")
    new_data = scratch / "fresh-data"
    run([binary, "superuser", "upsert", email, password, f"--dir={new_data}", *FLAGS], CURRENT, capture_output=True)
    with serve(binary, CURRENT, new_data, port, scratch / "server.log"):
        with (scratch / "fresh-seed.log").open("wb") as log:
            run(["node", "seed.js"], CURRENT, env=fixture_env, stdout=log, stderr=log)
    assert history(new_data)["marks"] == baseline["marks"]
    inspect_catalog(new_data)
    print("PASS fresh demo seeding creates normalized terms, offerings, groups, assignments and enrollments")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pocketbase", required=True, type=Path)
    parser.add_argument("--scratch", type=Path, help="Keep logs and fixture in this new directory")
    args = parser.parse_args()
    binary = args.pocketbase.resolve(strict=True)
    if args.scratch:
        scratch = args.scratch.resolve()
        scratch.mkdir()
        verify(binary, scratch)
    else:
        with tempfile.TemporaryDirectory(prefix="academic-upgrade-") as directory:
            verify(binary, Path(directory))
