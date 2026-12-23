"""Compare the public agent paths using isolated Git snapshots and scripted replies."""

import argparse
from datetime import datetime, timezone
import hashlib
from itertools import permutations
import json
from math import ceil
import os
from pathlib import Path
import platform
import shutil
from statistics import median
import subprocess
import tempfile
from typing import NamedTuple


HERE = Path(__file__).resolve().parent
BLOCKS = 8


class Case(NamedTuple):
    name: str
    mode: str
    rounds: int
    width: int
    seed: int  # RAM history entries or bytes per previous SQLite input
    prior_runs: int
    warm: int
    samples: int


CASES = [
    Case("direct", "ram", 0, 0, 0, 0, 80, 800),
    Case("one-tool", "ram", 1, 1, 0, 0, 60, 600),
    Case("four-rounds", "ram", 4, 1, 0, 0, 40, 400),
    Case("eight-batch", "ram", 1, 8, 0, 0, 40, 400),
    Case("direct-1024", "ram", 0, 0, 1024, 0, 10, 100),
    Case("four-rounds-1024", "ram", 4, 1, 1024, 0, 8, 60),
    Case("sqlite-direct", "sqlite", 0, 0, 0, 0, 4, 25),
    Case("sqlite-four", "sqlite", 4, 1, 0, 0, 4, 25),
    *(Case(f"sqlite-four-{k}KiB", "sqlite", 4, 1, k * 1024, 1, 4, 25)
      for k in (4, 8, 16, 24, 32, 64, 128)),
    Case("sqlite-four-32x128B", "sqlite", 4, 1, 128, 32, 2, 15),
    Case("resume-approval", "resume", 1, 1, 0, 0, 4, 25),
]


def output(cmd, cwd, env=None):
    return subprocess.check_output(cmd, cwd=cwd, env=env, text=True, timeout=120).strip()


def build(roots, tmp, out, before=None):
    if before:
        roots = dict(roots, before=roots["blood"])
    dirs = {engine: tmp / engine for engine in roots}
    revisions = {}
    for engine, repo in roots.items():
        dest = dirs[engine]
        dest.mkdir()
        ref = before if engine == "before" else "HEAD"
        revisions[engine] = output(["git", "rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], repo)
        with tempfile.TemporaryFile() as archive:
            subprocess.run(["git", "archive", revisions[engine]], cwd=repo,
                           stdout=archive, check=True, timeout=60)
            archive.seek(0)
            subprocess.run(["tar", "-xf", "-"], cwd=dest, stdin=archive, check=True, timeout=60)
    shutil.copyfile(HERE / "matched.rs", dirs["rust"] / "src/bin/matched.rs")
    shutil.copyfile(HERE / "matched.blood", dirs["blood"] / "examples/matched.blood")
    blood = roots["blood"] / "bloodw"
    bins = {"rust": tmp / "target/release/matched", "blood": tmp / "blood-driver"}
    commands = {
        "rust": ["cargo", "build", "--locked", "--release", "--offline", "--no-default-features",
                 "--features", "sqlite,tokio/rt-multi-thread", "--bin", "matched",
                 "--target-dir", str(tmp / "target")],
        "blood": [str(blood), "build", "examples.matched.main", "--release", "--opt", "3",
                  "-o", str(bins["blood"])],
    }
    if before:
        # Each version must compile the driver matching its tool argument API.
        previous = dirs["before"] / "benchmarks/matched.blood"
        shutil.copyfile(previous, dirs["before"] / "examples/matched.blood")
        bins["before"] = tmp / "before-driver"
        commands["before"] = [*commands["blood"][:-1], str(bins["before"])]
    meta = {
        "revisions": revisions,
        "platform": platform.platform(),
        "logical_cpus": os.cpu_count(),
        "rustc": output(["rustc", "-Vv"], dirs["rust"]),
        "cargo": output(["cargo", "--version"], dirs["rust"]),
        "blood": output([blood, "--version"], dirs["blood"]),
        "commands": commands,
        "harness_sha256": {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                           for p in (HERE / "matched.rs", HERE / "matched.blood", Path(__file__))},
        "workers": 4,
        "blocks": 12 if before else BLOCKS,
        "cases": [case._asdict() for case in CASES],
    }
    if before:
        meta["harness_sha256"]["previous.blood"] = hashlib.sha256(previous.read_bytes()).hexdigest()
    for engine, command in commands.items():
        print(f"Building {engine} {revisions[engine][:10]}", flush=True)
        with (out / f"{engine}-build.log").open("w") as log:
            subprocess.run(command, cwd=dirs[engine], stdout=log, stderr=subprocess.STDOUT,
                           timeout=300, check=True)
    meta["start"] = datetime.now(timezone.utc).isoformat()
    (out / "run.json").write_text(json.dumps(meta, indent=2) + "\n")
    return bins


def measure(bins, tmp, out):
    engines = tuple(bins)
    orders = list(permutations(engines))
    blocks = 12 if "before" in bins else BLOCKS
    data = {case.name: {engine: [] for engine in engines} for case in CASES}
    env = dict(os.environ, BLOOD_THREADS="4")
    with (out / "samples.jsonl").open("w") as log:
        for b in range(blocks):
            # Rotate the first case and balance every engine order per case.
            first = (b * 5) % len(CASES)
            for i in list(range(first, len(CASES))) + list(range(first)):
                case = CASES[i]
                order = orders[(i + b) % len(orders)]
                for engine in order:
                    with tempfile.TemporaryDirectory(dir=tmp) as db:
                        args = [case.mode, case.rounds, case.width, case.seed,
                                case.warm, case.samples, db, case.prior_runs]
                        samples = json.loads(output([bins[engine], *map(str, args)], tmp, env))
                    if len(samples) != case.samples or not all(type(ns) is int and ns > 0 for ns in samples):
                        raise RuntimeError(f"bad output for {case.name} from {engine}")
                    data[case.name][engine].append(samples)
                    print(json.dumps(dict(block=b + 1, case=case.name, engine=engine,
                                          ns=samples)), file=log, flush=True)
            print(f"Finished block {b + 1}/{blocks}", flush=True)
    return data


def wal_growth(bins, tmp, out):
    """Measure appended bytes on fresh, short runs where SQLite never recycles the WAL."""
    sizes = {}
    for case in CASES:
        if case.mode != "sqlite":
            continue
        row = {}
        for engine, binary in bins.items():
            with tempfile.TemporaryDirectory(dir=tmp) as db:
                args = ["wal", case.rounds, case.width, case.seed, 0, 1, db, case.prior_runs]
                output([binary, *map(str, args)], tmp, dict(os.environ, BLOOD_THREADS="4"))
                before = (Path(db) / "before").read_bytes()
                after = (Path(db) / "after").read_bytes()
            # A 32-byte WAL header gives the page size. Each frame adds 24 header bytes.
            page = int.from_bytes(before[8:12], "big")
            delta = len(after) - len(before)
            if not after.startswith(before):
                # Auto-checkpoint can restart the log. Its length no longer measures writes.
                row[engine] = dict(page_bytes=page, added_bytes=None, reason="WAL restarted")
                continue
            if (len(before) < 32 or page == 0 or delta <= 0 or (len(before) - 32) % (page + 24)
                    or delta % (page + 24)):
                raise RuntimeError(f"invalid WAL for {case.name} from {engine}")
            row[engine] = dict(page_bytes=page, frames=delta // (page + 24), added_bytes=delta)
        sizes[case.name] = row
    (out / "wal.json").write_text(json.dumps(sizes, indent=2) + "\n")


def describe(blocks):
    ns = sorted(t for block in blocks for t in block)
    return dict(n=len(ns), p50_ns=median(ns), p95_ns=ns[ceil(0.95 * len(ns)) - 1],
                block_medians_ns=list(map(median, blocks)))


def report(data, out):
    summary = {}
    print("Times in microseconds. Ratio = Blood p50 / Rust p50.")
    print(f"{'case':23} {'n':>5}  {'Rust p50':>10} {'p95':>10} {'Blood p50':>10} {'p95':>10}  ratio  Blood wins")
    for name, observations in data.items():
        row = {engine: describe(blocks) for engine, blocks in observations.items()}
        rust, blood = row["rust"], row["blood"]
        ratio = blood["p50_ns"] / rust["p50_ns"]
        wins = sum(b < r for r, b in zip(rust["block_medians_ns"], blood["block_medians_ns"]))
        summary[name] = dict(**row, ratio=ratio, blood_wins=wins)
        blocks = len(blood["block_medians_ns"])
        print(f"{name:23} {rust['n']:5}  {rust['p50_ns']/1e3:10.2f} {rust['p95_ns']/1e3:10.2f} "
              f"{blood['p50_ns']/1e3:10.2f} {blood['p95_ns']/1e3:10.2f} {ratio:6.2f}  {wins}/{blocks}")
        if "before" in row:
            old = row["before"]
            gain = old["p50_ns"] / blood["p50_ns"]
            print(f"  previous Blood p50 {old['p50_ns']/1e3:.2f}, p95 {old['p95_ns']/1e3:.2f}, speedup {gain:.2f}x")
    (out / "summary.json").write_text(json.dumps(summary, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--before", help="Also run an earlier Blood commit and its matched driver in 12 balanced blocks")
    parser.add_argument("--blood", type=Path, default=HERE.parent)
    parser.add_argument("--rust", type=Path, default=HERE.parent.parent / "agent-rs")
    parser.add_argument("--out", type=Path, required=True, help="New directory for results")
    args = parser.parse_args()
    roots = {"rust": args.rust.resolve(), "blood": args.blood.resolve()}
    out = args.out.resolve()
    out.mkdir(parents=True, exist_ok=False)
    with tempfile.TemporaryDirectory(prefix="agent-bench-") as work:
        tmp = Path(work)
        bins = build(roots, tmp, out, args.before)
        report(measure(bins, tmp, out), out)
        wal_growth(bins, tmp, out)


if __name__ == "__main__":
    main()
