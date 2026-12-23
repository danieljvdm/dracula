# Blood engine performance after the checkpoint and scheduling changes

On December 22, 2026, the optimized engine took 23.54 µs for four sequential tool rounds in a new in-memory conversation. The original Blood build took 248.58 µs and Rust took 20.71 µs. With 1,024 prior history entries, the same four rounds took 144.85 µs in optimized Blood and 325.83 µs in Rust.

**Rust led on short in-memory runs**, particularly a batch of eight tools. **Blood led with long histories and on SQLite submissions.** Reopening to approve a tool was inconclusive in the main comparison. The two engines split those blocks evenly.

## Matched results

Each timing cell shows **median / p95** latency per completed run. N counts samples per implementation. Speedup divides the original Blood median by the optimized one before rounding. The two win columns count blocks where optimized Blood's median was lower than each comparator's. The two passes include 94,500 timed runs and retain every slow observation.

### In memory, microseconds

| Workload | N | Original Blood | Optimized Blood | Rust | Speedup | Wins vs original | Wins vs Rust |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct answer | 9,600 | 28.71 / 75.67 | 4.21 / 11.25 | 3.50 / 12.12 | 6.82× | 12/12 | 3/12 |
| One tool | 7,200 | 81.58 / 177.67 | 8.71 / 21.25 | 7.46 / 15.92 | 9.37× | 12/12 | 0/12 |
| Four sequential rounds | 4,800 | 248.58 / 491.38 | 23.54 / 44.21 | 20.71 / 25.21 | 10.56× | 12/12 | 0/12 |
| Eight tools in one batch | 4,800 | 308.60 / 462.42 | 58.33 / 185.33 | 23.29 / 25.79 | 5.29× | 12/12 | 0/12 |
| Direct, 1,024 prior entries | 1,200 | 453.15 / 955.42 | 41.33 / 76.67 | 100.50 / 109.71 | 10.96× | 12/12 | 12/12 |
| Four rounds, 1,024 prior entries | 720 | 1796.94 / 3173.54 | 144.85 / 335.79 | 325.83 / 707.04 | 12.41× | 12/12 | 12/12 |

### SQLite, milliseconds

| Workload | N | Original Blood | Optimized Blood | Rust | Speedup | Wins vs original | Wins vs Rust |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct answer | 300 | 0.43 / 16.36 | 0.34 / 1.22 | 0.61 / 6.84 | 1.27× | 11/12 | 11/12 |
| Four rounds, fresh conversation | 300 | 2.19 / 9.46 | 1.74 / 4.86 | 3.73 / 14.26 | 1.26× | 11/12 | 11/12 |
| Four rounds, 4 KiB | 300 | 2.97 / 83.23 | 1.86 / 6.22 | 3.86 / 29.84 | 1.59× | 12/12 | 11/12 |
| Four rounds, 8 KiB | 300 | 3.18 / 12.32 | 1.86 / 6.05 | 3.81 / 6.10 | 1.71× | 12/12 | 12/12 |
| Four rounds, 16 KiB | 300 | 3.43 / 13.03 | 1.83 / 114.65 | 3.77 / 12.30 | 1.88× | 8/12 | 10/12 |
| Four rounds, 24 KiB | 300 | 3.69 / 15.42 | 1.88 / 6.76 | 4.05 / 25.13 | 1.96× | 12/12 | 12/12 |
| Four rounds, 32 KiB | 300 | 4.28 / 122.76 | 2.03 / 9.02 | 3.86 / 12.21 | 2.11× | 12/12 | 11/12 |
| Four rounds, 64 KiB | 300 | 5.75 / 19.15 | 2.05 / 6.44 | 3.94 / 10.24 | 2.81× | 12/12 | 11/12 |
| Four rounds, 128 KiB | 300 | 13.37 / 24.19 | 2.30 / 52.83 | 4.18 / 29.87 | 5.81× | 12/12 | 12/12 |
| Four rounds, 32 × 128 B | 180 | 4.20 / 9.35 | 2.08 / 6.27 | 3.56 / 18.99 | 2.02× | 12/12 | 12/12 |
| Reopen and approve | 300 | 2.07 / 36.80 | 1.91 / 13.16 | 1.93 / 3.76 | 1.08× | 6/12 | 6/12 |

### Checking the slow SQLite samples

The optimized 16 and 128 KiB cases showed higher p95s than the original in the main comparison. Slow samples tended to occur together. To test sensitivity to changing conditions, a separate run rotated the three engines every 10 observations, with two warmups each. This added 36 blocks and 3,240 samples. The numbers below are separate from the main tables.

| Workload | Original Blood ms | Optimized Blood ms | Rust ms | Wins vs original | Wins vs Rust |
| --- | ---: | ---: | ---: | ---: | ---: |
| Four rounds, 16 KiB | 2.99 / 5.69 | 1.64 / 2.77 | 2.88 / 3.58 | 34/36 | 34/36 |
| Four rounds, 128 KiB | 11.36 / 13.29 | 2.00 / 2.26 | 3.39 / 4.33 | 36/36 | 36/36 |
| Reopen and approve | 1.64 / 2.32 | 1.51 / 3.58 | 1.91 / 2.40 | 30/36 | 34/36 |

The two large p95 regressions did not repeat. The cause of the spikes remains unconfirmed. Approval latency still had a higher p95 than Rust in both comparisons. Treat the SQLite tails as variable.

## What changed

- [In-memory runs](../agent/engine.blood) advance revisions in the live state. The same drive loop handles durable runs. Both paths checkpoint intent before external execution and publish progress.
- [Deadline handling](../agent/deadline.blood) keeps work on the calling thread, schedules a timer, and joins it before returning. Cancellation remains cooperative. Blocking code can run past a deadline.
- [Context selection](../agent/model.blood) borrows entries until it knows which ones fit. The JSON writer counts encoded bytes without building temporary strings. Validation checks the structure and number tokens directly.
- [Durable storage](../agent/store.blood) writes prior context once in the acceptance transaction. The SQLite adapter also avoids rewriting the conversation index on every checkpoint. At 64 KiB, four rounds added 48 write-ahead log frames, down from 465. Rust added 152. With no prior input the three counts were 29, 52 and 135 respectively. The diagnostic ran separately on both passes with the same results. Each frame held a 4,096-byte page and a 24-byte header. File growth measures appended log data only.

At this commit, version 1 Blood checkpoints remained readable and older builds could not open version 2 runs with separately stored prior history. The [current format](../PORT.md#operational-boundaries) replaces both. The cross-version check created a waiting run in the old build, approved it in the new one and reopened it again to verify exactly one tool call and intact history.

## Method

The same Apple M3 Ultra (32 logical CPUs, 512 GiB RAM, macOS 27.2.1 arm64) ran all builds. The revisions were Blood `ab46f9c` and `eb67b7f` with Blood 0.0.19 release optimization level 3, and agent-rs `227bda9` with Homebrew Rust 1.100.0 release and locked dependencies. The Rust project pins 1.99.1. Each pass rebuilt all three Git snapshots and used the unchanged [Blood](matched.blood) and [Rust](matched.rs) drivers. Each case ran in all six possible engine orders per pass, sequentially, with the first case rotated each block. P95 uses the nearest rank.

The [workloads and timing boundaries](README.md#method) match the original comparison. They use scripted replies, a typed integer echo tool, four workers and one active run. Every timed sample passed the driver's completion and history checks. These timings cover engine overhead. Live model latency, concurrent request throughput and application-specific tools remain unmeasured.

Run [compare.py](compare.py) against the sibling Rust checkout to compare the current two revisions. For a three-way repeat, use each of the two Blood commits above with the same drivers, and alternate engine order as described here.
