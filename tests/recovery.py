"""Exercise the shipped Blood binary across real process and database boundaries."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time


def main(exe, db):
    def step(*args):
        out = subprocess.check_output([exe, db, *args], timeout=10, text=True)
        # The only stdout other than a checkpoint is an externally visible effect.
        assert len(out.splitlines()) == 1, out
        return json.loads(out)

    s = step()
    assert s["operations"][0]["status"] == "Approval"
    assert step()["id"] == s["id"]
    details = step("approve")
    assert "Input" in details["operations"][0]["status"]["Waiting"]["0"]
    later = step("reply", 'hello "world" 💬')
    deadline = later["operations"][0]["status"]["Waiting"]["0"]["Until"]["0"]
    time.sleep(max(0, deadline / 1000 - time.time()) + 0.05)

    with subprocess.Popen([exe, db], stdout=subprocess.PIPE, text=True) as worker:
        assert worker.stdout.readline() == "recorded record-123\n"
        worker.kill()
        worker.wait(timeout=5)

    unknown = step()
    assert "Unknown" in unknown["operations"][0]["status"]
    assert unknown["usage"]["tool_calls"] == 4
    assert unknown["usage"]["active_ms"] >= 31_000
    assert step() == unknown
    done = step("reconcile", "record-123")
    assert done["id"] == s["id"]
    assert done["phase"]["Settled"]["0"]["Completed"]["0"] == "Recorded record-123"
    assert done["usage"]["tool_calls"] == 4
    assert done["usage"]["model_calls"] == 5
    assert step() == done
    print("Passed SQLite process recovery and reconciliation")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as root:
        main(sys.argv[1], Path(root) / "agent.sqlite")
