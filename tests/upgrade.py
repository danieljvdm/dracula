"""Test the raw-argument transition with two binaries built from Git snapshots."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parent.parent


def build(tmp, revision):
    directory = tmp / revision
    directory.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "archive", revision], cwd=ROOT, stdout=archive, check=True, timeout=45)
        archive.seek(0)
        subprocess.run(["tar", "-xf", "-"], stdin=archive, cwd=directory, check=True, timeout=45)
    source = (ROOT / "tests/upgrade.blood").read_bytes()
    (directory / "examples/upgrade.blood").write_bytes(source)
    exe = directory / "upgrade"
    subprocess.run([ROOT / "bloodw", "build", "examples.upgrade.main", "--release", "--opt", "3",
                    "-o", exe], cwd=directory, check=True, timeout=120)
    return exe


def check(tmp, creator, reader, version):
    db = tmp / f"{creator.parent.name}-{version}.sqlite"

    def run(exe, *args):
        return subprocess.check_output([exe, db, *args], text=True, timeout=15,
                                       env=dict(os.environ, BLOOD_THREADS="4"))

    uid = run(creator, "seed" if version == 2 else "create")
    with sqlite3.connect(db) as sql:
        body, = sql.execute("SELECT body FROM agent_records WHERE collection='runs' AND id=?", (uid,)).fetchone()
        state = json.loads(json.loads(body)["data"])
        assert state["version"] == version
        assert state["operations"][0]["call"]["arguments"] == {"message": "hello 🦀", "n": 42}
    sql.close()
    run(reader, "approve", uid)
    with sqlite3.connect(db) as sql:
        # Whichever build settled them, current stores must end with an indexed flag.
        flags = [name for _, name, *_ in sql.execute("PRAGMA table_info(agent_records)")]
        assert "done" in flags
        if reader.parent.name == "HEAD":
            assert sql.execute("SELECT count(*) FROM agent_records WHERE collection='runs' AND done=0").fetchone() == (0,)
    sql.close()
    run(creator, "verify", uid)
    run(reader, "verify", uid)
    print(f"v{version} {creator.parent.name} → {reader.parent.name} approval and reopen passed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as work:
        tmp = Path(work)
        previous = build(tmp, "ea829f5")
        current = build(tmp, "HEAD")
        for version in (1, 2):
            check(tmp, previous, current, version)
            check(tmp, current, previous, version)
