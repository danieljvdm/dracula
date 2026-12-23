"""Aggregate block timings from trial.main. Keep every raw block for inspection."""
import json
from pathlib import Path
from statistics import median

samples = json.loads(Path("build/components.json").read_text())
assert len(samples) == 48
for label in ("dom", "bytes", "json", "pack"):
    rows = [x for x in samples if x["name"] == label]
    assert len(rows) == 12
    times = [x["ns"] / x["iterations"] for x in rows]
    alloc = [x["allocations"] / x["iterations"] for x in rows]
    print(f'{label:6} {median(times):8.2f} ns/op (range {min(times):.2f}–{max(times):.2f})'
          f'  {median(alloc):.0f} allocations/op  {rows[0]["bytes"]} bytes')
