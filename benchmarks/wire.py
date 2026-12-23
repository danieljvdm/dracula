"""Compare body rendering and stream assembly with the last DOM-based provider."""
from pathlib import Path
import argparse
import json
from statistics import median
import subprocess
import tempfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
BASE = "ea829f5"


def build(tmp, revision):
    dest = tmp / revision
    dest.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "archive", revision], cwd=ROOT, stdout=archive, check=True, timeout=60)
        archive.seek(0)
        subprocess.run(["tar", "-xf", "-"], cwd=dest, stdin=archive, check=True, timeout=60)
    driver = (HERE / "wire.blood").read_text()
    if revision == BASE:
        # This is the only difference between the drivers. History construction
        # happens before the timing and allocation counters start.
        assert driver.count("agent.borrow_history(entries)") == 1
        driver = driver.replace("agent.borrow_history(entries)", "entries")
    # The DOM baseline predates the separate in-memory example package.
    examples = dest / ("examples" if revision == BASE else "examples/memory")
    (examples / "wire.blood").write_text(driver)
    exe = dest / "wire"
    subprocess.run([ROOT / "bloodw", "build", "examples.wire.main", "--release", "--opt", "3",
                    "-o", exe], cwd=dest, check=True, timeout=120)
    return exe


def measure(tmp):
    binaries = {key: build(tmp, key) for key in (BASE, "HEAD")}
    runs = {key: [] for key in binaries}
    for i in range(8):
        for key in (list(binaries) if i % 2 == 0 else list(reversed(binaries))):
            rows = json.loads(subprocess.check_output([binaries[key]], cwd=tmp, timeout=30))
            assert len(rows) == 48
            runs[key].extend(rows)
    return runs


def report(runs):
    print("Median ns/op, allocations/op, bytes")
    for name in ("chat-stream", "responses-stream", "chat-body", "responses-body"):
        times = []
        lengths = set()
        for key, rows in runs.items():
            samples = [row for row in rows if row["name"] == name]
            assert len(samples) == 96
            times.append(median(s["ns"] / s["iterations"] for s in samples))
            alloc = median(s["allocations"] / s["iterations"] for s in samples)
            lengths.update(s["bytes"] for s in samples)
            print(f"{name:20} {key:8} {times[-1]:10.1f} {alloc:8.1f} {samples[0]['bytes']:6}")
        assert len(lengths) == 1
        print(f"  {times[0] / times[1]:.2f}x")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True, help="New JSON file for the raw blocks")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        runs = measure(Path(tmp))
    revisions = {key: subprocess.check_output(["git", "rev-parse", key], cwd=ROOT,
                                             text=True, timeout=10).strip() for key in runs}
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with args.out.open("x") as f:
        json.dump(dict(revisions=revisions, runs=runs), f)
    report(runs)
