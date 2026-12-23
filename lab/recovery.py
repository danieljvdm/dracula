"""Exercise both sides of a real process loss with the lab SQLite journal."""
import json
from pathlib import Path
import selectors
import sqlite3
import subprocess
import sys
import tempfile


def check(exe, path):
    def step(action):
        p = subprocess.run([exe, path, action], check=True, timeout=8, capture_output=True)
        assert not p.stderr, p.stderr
        return json.loads(p.stdout)

    assert step("create")["phase"] == "Pending"
    with subprocess.Popen([exe, path, "dispatch"], stderr=subprocess.PIPE) as worker:
        try:
            with selectors.DefaultSelector() as events:
                events.register(worker.stderr, selectors.EVENT_READ)
                assert events.select(timeout=6), "missing external effect"
                assert worker.stderr.readline() == b"effect 42\n"
        finally:
            worker.kill()
            worker.wait(timeout=5)
    uncertain = step("recover")
    assert uncertain["phase"] == "Unknown" and uncertain["spent"] == 1
    assert step("recover") == uncertain
    done = step("reconcile")
    assert done["phase"] == "Done" and done["result"] == 42
    assert step("recover") == done
    second = step("next")
    assert second["prior_seq"] == 2 and second["result"] == 11
    with sqlite3.connect(path) as db:
        rows = db.execute("SELECT seq, raw FROM history_log ORDER BY seq").fetchall()
        assert rows == [(1,b'{"n":42}'),(2,b'42'),(3,b'{"n":11}'),(4,b'11')]
        assert db.execute("SELECT count(*) FROM events").fetchone()[0] == done["revision"] + second["revision"]
        assert db.execute("SELECT count(*) FROM run_head WHERE typeof(state)='blob' AND length(state)<=512").fetchone()[0] == 2
        assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
    db.close()
    print("Crash, fencing, reconciliation, binary heads and shared history passed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp:
        check(sys.argv[1], Path(tmp) / "lab.sqlite")
