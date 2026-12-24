"""Summarize a run.py result directory as summary.json and report.md."""

from collections import defaultdict
import json
from math import ceil, exp, log
from pathlib import Path
import random
from statistics import mean, median
import sys

LANES = ("dracula", "agent-rs", "agent-rs-tuned")
NAMES = ["Dracula", "agent-rs", "agent-rs tuned"]
LABELS = {
    "direct": "Direct answer", "one-tool": "One tool", "four-rounds": "Four rounds",
    "eight-tools": "Eight parallel tools", "direct-1024": "Direct, 1,024 prior entries",
    "four-rounds-1024": "Four rounds, 1,024 prior entries",
    "handoff-one-tool": "One tool", "handoff-four-rounds": "Four rounds",
    "handoff-eight-tools": "Eight parallel tools",
    "handoff-four-rounds-1024": "Four rounds, 1,024 prior entries",
    "sqlite-direct": "Direct answer", "sqlite-four-rounds": "Four rounds",
    "sqlite-four-rounds-64KiB": "Four rounds, 64 KiB prior input",
    "sqlite-four-rounds-128KiB": "Four rounds, 128 KiB prior input",
    "sqlite-four-rounds-32-runs": "Four rounds, 32 prior runs",
    "sqlite-approval": "Reopen and approve",
    "busy-1024-agents": "1,024 agents, instant tools",
    "waiting-64-agents": "64 agents, 10 ms tools", "waiting-256-agents": "256 agents, 10 ms tools",
    "waiting-1024-agents": "1,024 agents, 10 ms tools",
}


def midmean(values):
    """Mean of the middle half. The 24 MHz clock steps by 42 ns, which a median would inherit."""
    ordered = sorted(values)
    cut = len(ordered) // 4
    return mean(ordered[cut:len(ordered) - cut])


def interval(ratios):
    """Geometric mean of per-block ratios with a 95% bootstrap interval over blocks."""
    logs = [log(r) for r in ratios]
    rng = random.Random(0)
    means = sorted(mean(rng.choices(logs, k=len(logs))) for _ in range(10_000))
    return [exp(mean(logs)), exp(means[249]), exp(means[9749])]


def compare(blocks, blood, rust):
    shared = sorted(blocks[blood].keys() & blocks[rust].keys())
    return interval([blocks[blood][b] / blocks[rust][b] for b in shared])


def summarize(rows):
    runtime = defaultdict(lambda: defaultdict(dict))
    pooled = defaultdict(lambda: defaultdict(list))
    memory = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    for row in rows:
        if row["kind"] == "runtime":
            case, lane = row["case"], row["lane"]
            runtime[case][lane][row["block"]] = midmean(row["ns"])
            pooled[case][lane] += row["ns"]
            for key in ("peak_rss", "peak_footprint"):
                memory[case][lane][key].append(row[key])
    cases = {}
    for case, blocks in runtime.items():
        lanes = {}
        for lane, samples in pooled[case].items():
            ordered = sorted(samples)
            lanes[lane] = dict(
                n=len(ordered), p50_ns=median(ordered), p95_ns=ordered[ceil(0.95 * len(ordered)) - 1],
                block_midmeans_ns=[round(v) for _, v in sorted(blocks[lane].items())],
                **{key: median(values) for key, values in memory[case][lane].items()})
        control = compare(blocks, "control", "agent-rs")
        # Two runs of one executable differ by this much, so smaller gaps mean nothing.
        noise = max(abs(log(v)) for v in control)
        pairs = {"stock": ("dracula", "agent-rs"), "tuned": ("dracula", "agent-rs-tuned"),
                 "undeclared": ("dracula-undeclared", "agent-rs"),
                 "shipped": ("dracula", "agent-rs-bundled")}
        ratios = {name: compare(blocks, *pair) for name, pair in pairs.items() if set(pair) <= blocks.keys()}
        cases[case] = dict(lanes=lanes, control=control, noise=exp(noise), ratios=ratios)
    startup, builds = defaultdict(list), defaultdict(list)
    for row in rows:
        if row["kind"] == "startup":
            startup[row["mode"], row["lane"]].append(row["first_output_ns"])
        if row["kind"] == "build":
            builds[row["build"], row["phase"]].append(row)
    return dict(
        cases=cases,
        startup={f"{mode}/{lane}": dict(n=len(v), p50_ns=median(v), p95_ns=sorted(v)[ceil(0.95 * len(v)) - 1])
                 for (mode, lane), v in startup.items()},
        builds={f"{build}/{phase}": dict(
            n=len(v), min_ns=min(r["wall_ns"] for r in v), max_ns=max(r["wall_ns"] for r in v),
            **{key: median(r[key] for r in v) for key in
               ("wall_ns", "cpu_s", "peak_footprint", "disk_bytes", "crates") if key in v[0]})
            for (build, phase), v in builds.items()},
        sizes={r["build"]: r for r in rows if r["kind"] == "size"},
        wal={f'{r["case"]}/{r["lane"]}': r["frames"] for r in rows if r["kind"] == "wal"},
        load_average=[r["load_average"] for r in rows if r["kind"] == "block"],
    )


def verdict(ratio, noise):
    mid, low, high = ratio
    if low <= 1 <= high or abs(log(mid)) <= log(noise):
        return "Too close to call"
    if mid < 1:
        return f"**Dracula {1 / mid:.2f}×** ({1 / high:.2f}–{1 / low:.2f})"
    return f"**agent-rs {mid:.2f}×** ({low:.2f}–{high:.2f})"


def table(head, rows):
    lines = ["| " + " | ".join(head) + " |",
             "| --- |" + " ---: |" * (len(head) - 1)]
    return "\n".join(lines + ["| " + " | ".join(map(str, row)) + " |" for row in rows]) + "\n"


def render(meta, s):
    def times(case, lane, unit):
        row = s["cases"][case]["lanes"][lane]
        return f'{row["p50_ns"] / unit:.2f} / {row["p95_ns"] / unit:.2f}'

    def latency(group, unit, extra=lambda case: [], more=()):
        rows = []
        for case in (c["name"] for c in meta["cases"] if c["group"] == group):
            data = s["cases"][case]
            row = [LABELS[case], *(times(case, lane, unit) for lane in LANES), *extra(case)]
            rows.append(row + [verdict(data["ratios"][name], data["noise"])
                               for name in ("stock", "tuned", *more)])
        return rows

    def bundled(case):
        frames = [s["wal"].get(f"{case}/{lane}", "–") for lane in LANES[:2]]
        return [times(case, "agent-rs-bundled", 1e6),
                " / ".join("restarted" if f is None else str(f) for f in frames)]

    faster = ["Faster, stock (95% CI)", "Faster, tuned (95% CI)"]
    head = ["Workload", *NAMES, *faster]
    mib = 2 ** 20
    parts = ["## Tools that answer at once, µs (p50 / p95)\n",
             table([*head, "Stock, if Dracula's tools are not declared local"],
                   latency("instant", 1e3, more=["undeclared"])),
             "## Tools and models that wait on another task, µs (p50 / p95)\n",
             table(head, latency("handoff", 1e3)),
             "## SQLite, ms (p50 / p95)\n",
             table(["Workload", *NAMES, "agent-rs, bundled SQLite", "Log frames, Dracula / agent-rs",
                    *faster, "Faster, each as shipped"],
                   latency("sqlite", 1e6, bundled, more=["shipped"])),
             "## Many agents on four workers, ms to finish all (p50 / p95)\n",
             table(head, latency("load", 1e6)),
             "## Peak memory while running, MiB (footprint / RSS)\n"]
    rows = []
    for case in ("four-rounds", "four-rounds-1024", "sqlite-four-rounds", "busy-1024-agents",
                 "waiting-64-agents", "waiting-256-agents", "waiting-1024-agents"):
        lanes = s["cases"][case]["lanes"]
        name = LABELS[case] + (", SQLite" if case.startswith("sqlite") else "")
        rows.append([name, *(f'{lanes[l]["peak_footprint"] / mib:.1f} / {lanes[l]["peak_rss"] / mib:.1f}'
                             for l in LANES)])
    parts += [table(["Workload", *NAMES], rows),
              "## Startup, ms from launch to first result (p50 / p95)\n"]
    rows = []
    for mode, name in (("ram", "In memory"), ("sqlite", "Fresh SQLite file")):
        cells = [s["startup"][f"{mode}/{lane}"] for lane in (*LANES, "control")]
        rows.append([name, *(f'{c["p50_ns"] / 1e6:.2f} / {c["p95_ns"] / 1e6:.2f}' for c in cells)])
    parts.append(table(["Case", *NAMES, "agent-rs again (control)"], rows))
    if s["builds"]:
        def cell(name, phase):
            b = s["builds"].get(f"{name}/{phase}")
            return "–" if b is None else (f'{b["wall_ns"] / 1e9:.2f} ({b["min_ns"] / 1e9:.2f}–'
                                          f'{b["max_ns"] / 1e9:.2f}), {b["cpu_s"]:.1f} CPU')
        parts.append("## Build time, wall seconds (range), then CPU seconds\n")
        rows = []
        for profile, other in (("dev", "agent-rs-bundled-dev"), ("release", "agent-rs-bundled")):
            d, r = f"dracula-{profile}", f"agent-rs-{profile}"
            rows.append([f"Everything, {profile}", cell(d, "clean"), cell(r, "clean"), cell(other, "clean")])
            rows.append([f"Own code only, {profile}", cell(d, "clean"), cell(r, "own-code"),
                         cell(other, "own-code")])
        rows.append(["Everything, agent-rs tuned", "–", cell("agent-rs-tuned", "clean"), "–"])
        for phase, name in (("edit-app", "Edit the app"), ("edit-engine", "Edit the engine"), ("unchanged", "No change")):
            for profile in ("dev", "release"):
                rows.append([f"{name}, {profile}", cell(f"dracula-{profile}", phase), cell(f"agent-rs-{profile}", phase), "–"])
        rows.append(["Type-check after an engine edit", cell("dracula-dev", "check"), cell("agent-rs-dev", "check"), "–"])
        parts += [table(["Build", "Dracula", "agent-rs", "agent-rs, bundled SQLite"], rows),
                  "## Build footprint\n"]
        rows = []
        for name in ("dracula-dev", "agent-rs-dev", "dracula-release", "agent-rs-release", "agent-rs-bundled",
                     "agent-rs-tuned"):
            b, size = s["builds"][f"{name}/clean"], s["sizes"].get(name)
            rows.append([name, f'{b["peak_footprint"] / mib:,.0f}', f'{b["disk_bytes"] / mib:,.0f}',
                         f'{b["crates"]:.0f}' if "crates" in b else "0",
                         f'{size["stripped"] / mib:.2f}' if size else "–", f'{size["text"] / mib:.2f}' if size else "–"])
        parts.append(table(["Build", "Peak build memory, MiB", "Build output, MiB", "Crates compiled",
                            "Stripped executable, MiB", "Machine code, MiB"], rows))
    noise = {LABELS[c]: d["noise"] for c, d in s["cases"].items()}
    worst = max(noise, key=noise.get)
    parts.append(f'Two copies of the same agent-rs executable differed by up to {noise[worst]:.2f}× '
                 f'(worst case: {worst}). Load average during the run: '
                 f'{min(s["load_average"]):.1f}–{max(s["load_average"]):.1f}.\n')
    return "\n".join(parts)


def write(out):
    meta = json.loads((out / "run.json").read_text())
    rows = [json.loads(line) for line in (out / "samples.jsonl").read_text().splitlines()]
    summary = summarize(rows)
    (out / "summary.json").write_text(json.dumps(summary, indent=1) + "\n")
    (out / "report.md").write_text(render(meta, summary))
    print(out / "report.md")


if __name__ == "__main__":
    write(Path(sys.argv[1]))
