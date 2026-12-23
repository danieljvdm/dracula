# agent-rs and Dracula latency

**The [current comparison](suite/README.md) covers latency, concurrency, memory and builds with both engines at their latest.** The pages below are kept as a record. They compare against agent-rs 0.3.0 with instant tools only.

The [borrowed-request measurements](borrowed.md) compare borrowed requests and inline execution with Rust and the [first optimization pass](optimized.md). The figures below describe the original Blood port.

On this Mac, Rust completed all six in-memory workloads faster. For four sequential tool rounds on a new conversation, the median was 20.62 µs in Rust and 235.42 µs in Blood. The extra 215 µs is engine overhead with immediate replies. A remote model or tool would add its own latency.

SQLite changed the result. Blood took 34% less time on a new conversation with four tool rounds. Its median advantage dwindled as prior input grew, and Rust led at every size tested from 24 KiB up. The crossover between 16 and 24 KiB is specific to this workload and machine. History shape also mattered. With the same 4 KiB of previous input spread across 32 runs, Blood went from 20% faster to 29% slower relative to Rust. The split history also contains 31 more replies and their metadata.

## Results from December 22, 2026

Each row reports wall time per completed run. N is the sample count per engine. The ratio divides Blood's median by Rust's using unrounded times. A value below 1 favors Blood. The last column counts paired blocks where Blood had the lower median. P95 is the nearest-rank 95th percentile. All 84,000 measured runs passed the response, usage and history checks. The data retain all slow samples.

### In memory, microseconds

| Workload | N | Rust p50 | Blood p50 | Rust p95 | Blood p95 | Ratio | Blood wins |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct answer | 12,800 | 3.38 | 27.54 | 6.21 | 43.00 | 8.16× | 0/16 |
| One tool | 9,600 | 7.38 | 77.17 | 8.33 | 115.04 | 10.46× | 0/16 |
| Four sequential rounds | 6,400 | 20.62 | 235.42 | 22.92 | 322.62 | 11.41× | 0/16 |
| Eight tools in one batch | 6,400 | 23.12 | 286.58 | 25.50 | 363.08 | 12.39× | 0/16 |
| Direct, 1,024 prior entries | 1,600 | 99.46 | 451.35 | 107.83 | 496.00 | 4.54× | 0/16 |
| Four rounds, 1,024 prior entries | 960 | 324.96 | 1779.90 | 353.04 | 2001.50 | 5.48× | 0/16 |

### SQLite, milliseconds

| Workload | N | Rust p50 | Blood p50 | Rust p95 | Blood p95 | Ratio | Blood wins |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct answer | 400 | 0.56 | 0.38 | 1.17 | 0.98 | 0.68× | 15/16 |
| Four rounds, fresh conversation | 400 | 3.23 | 2.13 | 7.54 | 5.45 | 0.66× | 14/16 |
| Four rounds, 4 KiB | 400 | 3.36 | 2.68 | 8.79 | 9.72 | 0.80× | 14/16 |
| Four rounds, 8 KiB | 400 | 3.32 | 2.85 | 14.33 | 12.13 | 0.86× | 15/16 |
| Four rounds, 16 KiB | 400 | 3.44 | 3.29 | 6.54 | 15.10 | 0.96× | 10/16 |
| Four rounds, 24 KiB | 400 | 3.48 | 3.65 | 6.36 | 8.93 | 1.05× | 2/16 |
| Four rounds, 32 KiB | 400 | 3.45 | 4.09 | 7.34 | 15.25 | 1.18× | 0/16 |
| Four rounds, 64 KiB | 400 | 3.60 | 5.42 | 10.22 | 29.97 | 1.51× | 0/16 |
| Four rounds, 128 KiB | 400 | 3.99 | 12.73 | 8.67 | 22.58 | 3.19× | 0/16 |
| Four rounds, 32 × 128 B | 240 | 3.14 | 4.05 | 8.12 | 7.28 | 1.29× | 1/16 |
| Reopen and approve | 400 | 1.86 | 1.65 | 3.19 | 4.35 | 0.89× | 12/16 |

SQLite tails varied between passes. At 64 KiB, Blood's p95 was 30.20 ms in the first pass and 18.87 ms in the second. Rust's was 14.60 and 7.27 ms. Reopening for approval favored Blood at the median, but its pooled p95 was higher.

### What the stores did

In memory, [Blood](../agent/engine.blood) writes the initial run to a temporary store and [encodes a JSON snapshot](../agent/store.blood) at each checkpoint. Rust's [MemoryCheckpoint](https://github.com/danieljvdm/agent-rs/blob/227bda9da469703cebae07d5a3e9959c6c7d0820/src/engine.rs#L832-L843) just advances the revision. These public APIs perform different amounts of work. The timings compare these implementations and their runtimes, and do not isolate language speed.

On disk, Blood rewrote the snapshot including prior context when this was measured. It now [appends history](../docs/limits.md#storage) too. Rust [separates immutable acceptance, checkpoint and append-only history](https://github.com/danieljvdm/agent-rs/blob/227bda9da469703cebae07d5a3e9959c6c7d0820/src/sqlite.rs#L1-L18). Both use WAL and synchronous FULL. Rust uses bundled SQLite on a dedicated worker and Blood calls system SQLite synchronously.

To check how this scales, a separate run measured the SQLite write-ahead log before submission and after the final status read. Each frame here holds a 4,096-byte page and a 24-byte header. With four tool rounds, Blood went from 52 frames to 465 as prior input grew to 64 KiB. Rust went from 135 to 152. This is consistent with the latency shift. The log measures appended bytes only and does not establish how much time each operation cost or how much data reached the physical disk.

| Prior input | Rust frames | Blood frames |
| --- | ---: | ---: |
| None | 135 | 52 |
| 4 KiB | 137 | 119 |
| 8 KiB | 138 | 142 |
| 16 KiB | 140 | 189 |
| 24 KiB | 142 | 235 |
| 32 KiB | 144 | 281 |
| 64 KiB | 152 | 465 |
| 128 KiB | 168 | Log restarted |
| 32 × 128 B | 140 | 141 |

## Method

- Apple M3 Ultra, 32 logical CPUs, 512 GiB RAM, macOS 27.2.1 (26B131), arm64. Single machine with normal background activity.
- agent-rs `227bda9`, Cargo release with locked dependencies, SQLite and Tokio multi-thread enabled. The installed Homebrew rustc was 1.100.0 (LLVM 23.1.6). The repository pins 1.99.1. Dracula `f82b7ba`, Blood 0.0.19 (`54f5e63e`), release with optimization level 3.
- Two independent builds and passes of eight paired blocks each. Each pair ran sequentially, alternating which engine went first and rotating case order. Each engine started one process per block per case and ran 2–80 untimed warmups before collecting samples. The second pass added a separate log diagnostic outside the timers. Both passes used the same cases and revisions.
- Four workers, at most four concurrent tools, one active run. Each engine used its own scripted model and a read-only integer echo tool. The drivers verify the answer, model and tool counts, ordered IDs and values, and history lengths. SQLite runs also check the revision and previous input sizes. No network, token streaming, real inference, tool I/O or artificial delays.
- In memory, the timer covers `Agent.run` on a new conversation. Preparing the prior history of alternating questions and answers happens before timing.
- SQLite uses a fresh file for every observation. The driver completes a primer on another conversation for empty-history cases. For seeded cases it completes the listed inputs on the same conversation. The timer covers acceptance, claiming, driving to completion and reading persisted status. The sizes refer to previous input text, excluding JSON and replies.
- Approval starts from a verified wait with no tool executed. Timing includes reopening the closed store in the same process, acquiring ownership, approving the tool, driving and reading status. It excludes initial submission and driving to the wait.
- Build time, process startup, fixtures, post-run assertions and final database close are outside the measured intervals.

## Reproduce

Run from the Dracula root with a sibling agent-rs checkout, a working Rust toolchain, locally cached Cargo dependencies and the [Blood build prerequisites](../README.md#good-to-know). If needed, run `cargo fetch --locked` in agent-rs once. Choose a new results directory each time.

```sh
python3 benchmarks/compare.py --rust ../agent-rs --out build/benchmarks-1
```

[compare.py](compare.py) archives each committed HEAD to a temporary directory and adds the [Rust](matched.rs) and [Blood](matched.blood) drivers to those copies. Local engine edits are excluded. One invocation runs eight blocks. To match the sample counts above, run twice with different output directories and pool the raw durations by case and engine.

The output includes `run.json` with revisions, commands, driver hashes and case settings, build logs, `samples.jsonl` with individual nanosecond durations, `summary.json` with percentiles and block medians, and `wal.json` with the separate log measurements. A restarted log has an unknown byte count.

## HTTP response memory

On macOS, build the chat example in each checkout with `./bloodw build examples.chat.main --release --opt 3 -o chat`. Pass the two binaries to [provider_rss.py](provider_rss.py) in baseline, candidate order.

```sh
python3 benchmarks/provider_rss.py ../baseline/chat ./chat > provider-rss.jsonl
```

Each process completes two loopback turns with four workers. The 256-byte and 8 MiB streams return the same short answer. The 512 KiB stream returns 256 KiB of text in 1,024 deltas. An SSE comment fills the remaining bytes. The script checks both answers and records peak RSS from `/usr/bin/time -l` for seven alternating pairs per case after two warmup pairs.
