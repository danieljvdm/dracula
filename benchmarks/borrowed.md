# Borrowed requests and inline local work

Blood finished four sequential in-memory tool rounds in **7.08 µs** at the median. The previous build took 22.67 µs and Rust took 20.67 µs. The new build had a lower median than Rust in all 17 scripted workloads on this machine. It won 201 of the 204 paired blocks against Rust.

The largest gains came from running bounded local callbacks without a timer task and from borrowing model requests. SQLite results were much closer between Blood revisions. Their WAL growth was identical in all ten submission workloads.

## Matched engine timings

Each cell gives **median / p95** per completed run. N is per implementation. Speedup divides the previous Blood median by the new median. The win columns count blocks with a lower median for the new Blood build. All 94,500 timed runs passed the response, usage and history checks. Every sample is included.

### In memory, microseconds

| Workload | N | Previous Blood | New Blood | Rust | Speedup | Wins vs previous | Wins vs Rust |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct answer | 9,600 | 4.12 / 6.04 | 2.58 / 4.29 | 3.42 / 4.08 | 1.60× | 11/12 | 11/12 |
| One tool | 7,200 | 8.46 / 12.38 | 3.67 / 4.25 | 7.38 / 8.58 | 2.31× | 12/12 | 12/12 |
| Four sequential rounds | 4,800 | 22.67 / 37.71 | 7.08 / 7.83 | 20.67 / 23.58 | 3.20× | 12/12 | 12/12 |
| Eight tools in one batch | 4,800 | 57.67 / 106.71 | 13.92 / 25.67 | 22.83 / 25.96 | 4.14× | 12/12 | 12/12 |
| Direct, 1,024 prior entries | 1,200 | 41.00 / 48.17 | 32.71 / 36.50 | 100.10 / 111.88 | 1.25× | 12/12 | 12/12 |
| Four rounds, 1,024 prior entries | 720 | 146.40 / 173.58 | 52.00 / 56.92 | 323.83 / 351.21 | 2.82× | 12/12 | 12/12 |

### SQLite, milliseconds

| Workload | N | Previous Blood | New Blood | Rust | Speedup | Wins vs previous | Wins vs Rust |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct answer | 300 | 0.29 / 0.43 | 0.29 / 0.61 | 0.54 / 0.76 | 1.02× | 8/12 | 11/12 |
| Four rounds, fresh conversation | 300 | 1.58 / 1.88 | 1.62 / 2.03 | 3.53 / 6.08 | 0.98× | 7/12 | 12/12 |
| Four rounds, 4 KiB | 300 | 1.77 / 2.13 | 1.68 / 2.02 | 3.58 / 5.09 | 1.06× | 9/12 | 12/12 |
| Four rounds, 8 KiB | 300 | 1.71 / 2.02 | 1.63 / 1.88 | 3.66 / 5.06 | 1.05× | 11/12 | 12/12 |
| Four rounds, 16 KiB | 300 | 1.70 / 2.07 | 1.64 / 2.08 | 3.52 / 4.73 | 1.04× | 9/12 | 12/12 |
| Four rounds, 24 KiB | 300 | 1.72 / 2.03 | 1.67 / 2.00 | 3.64 / 5.06 | 1.03× | 8/12 | 12/12 |
| Four rounds, 32 KiB | 300 | 1.75 / 2.05 | 1.70 / 2.04 | 3.69 / 5.14 | 1.03× | 8/12 | 12/12 |
| Four rounds, 64 KiB | 300 | 1.86 / 2.26 | 1.80 / 2.09 | 3.78 / 4.85 | 1.03× | 9/12 | 12/12 |
| Four rounds, 128 KiB | 300 | 2.08 / 2.40 | 2.01 / 2.46 | 3.91 / 5.23 | 1.03× | 10/12 | 12/12 |
| Four rounds, 32 × 128 B | 180 | 1.97 / 2.27 | 1.94 / 2.27 | 3.44 / 4.99 | 1.02× | 5/12 | 12/12 |
| Reopen and approve | 300 | 1.50 / 2.45 | 1.52 / 2.10 | 1.95 / 2.36 | 0.98× | 4/12 | 11/12 |

The new build's direct-answer p95 was slightly higher than Rust's. SQLite medians for fresh four-round runs and approval restarts were 2.5% and 1.7% slower than the previous Blood build. The following checks probe those differences without pooling the extra samples into the main comparison.

## How much came from skipping timers?

The local path is opt-in. The scripted provider and pure integer echo tool return synchronously. They still check elapsed time, account for the active budget and run cleanup. I/O adapters keep the cooperative timer. A single tool executes inline. Independent tools can still run in parallel. Running with this opt-in disabled on both the scripted model and the echo layer isolates the cost of the timer tasks on this workload.

For each of these six cases a separate run rotated the previous build, the new build with timers and the new build with local callbacks through all six orders twice. Medians are in microseconds.

| Workload | Previous Blood | New with timers | New with local callbacks |
| --- | ---: | ---: | ---: |
| Direct answer | 4.12 | 3.92 | 2.54 |
| One tool | 8.71 | 7.46 | 3.67 |
| Four sequential rounds | 24.96 | 18.29 | 7.12 |
| Eight tools in one batch | 72.21 | 54.48 | 14.33 |
| Direct, 1,024 prior entries | 41.35 | 34.96 | 33.33 |
| Four rounds, 1,024 prior entries | 145.44 | 67.96 | 52.65 |

Timer tasks account for most of the short-run improvement. With timers enabled, four long-history rounds still fell from 145.44 to 67.96 µs. The same workload includes request borrowing, length caching, typed decoding and other changes, so that difference cannot be assigned to a single change.

## Short SQLite blocks

A separate check alternated the two Blood revisions in 40 blocks of 10 runs per case and revision, with two warmups. Median / p95 are in milliseconds.

| Workload | Previous Blood | New Blood | Wins vs previous |
| --- | ---: | ---: | ---: |
| Direct answer | 0.312 / 0.582 | 0.306 / 0.395 | 24/40 |
| Four rounds, fresh conversation | 1.657 / 2.644 | 1.623 / 2.959 | 28/40 |
| Reopen and approve | 1.656 / 2.119 | 1.644 / 2.205 | 20/40 |

The two median slowdowns did not repeat. Approvals split the blocks evenly, and p95 increased for both the four-round run and the approval restart. Treat small SQLite differences as inconclusive.

## Provider codecs

[The wire driver](wire.blood) assembles a streamed call with nested objects, arrays, escapes and UTF-8. The request fixture uses eight completed tool exchanges. It checks IDs, arguments and results outside the timed loop. Each version uses the public string-returning request builder, including output allocation. The native HTTP adapter can reuse a byte buffer directly.

| Operation | Previous ns/op | New ns/op | Previous allocations | New allocations | Speedup |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chat stream | 3,244.1 | 3,061.5 | 101 | 95 | 1.06× |
| Responses stream | 2,947.8 | 2,806.3 | 78 | 72 | 1.05× |
| Chat request | 31,727.9 | 5,253.9 | 509 | 4 | 6.04× |
| Responses request | 18,671.2 | 4,772.1 | 225 | 4 | 3.91× |

The [codec comparison](wire.py) alternated process order over eight pairs, with 12 blocks per process. Each block warmed up with 16 parses or four renders, then timed 128 parses or 32 renders. Values are medians of the 96 per-block averages. Input and rendered sizes matched across versions. Streaming still parses the outer event envelopes into dynamic values.

## Reproduce

The December 22, 2026 run used an Apple M3 Ultra, macOS 27.2.1 arm64, Blood 0.0.19 release optimization level 3 and Homebrew Rust 1.100.0 release with locked dependencies. The Rust checkout pins 1.99.1. Both engines used four workers, one active run and scripted responses. No live network, provider latency or concurrent request throughput was measured.

The snapshots were Blood `ea829f5` and `92665b6` and agent-rs `227bda9`. Each Blood snapshot compiled its own [matched driver](matched.blood). The newer driver uses the typed argument API and declares its echo tool local. Workloads, sample boundaries and completion checks were unchanged. [The harness](compare.py) rotates the first case and runs each case twice in each of six engine orders. P95 uses nearest rank. See [timing boundaries](README.md#method) and [the first optimization pass](optimized.md).

Run these commands in agent-blood with a sibling agent-rs checkout and an unused output directory. The scripts build from Git commits. Raw timings, build metadata and WAL diagnostics stay under `build/`.

```sh
python3 benchmarks/compare.py --before ea829f5 --out build/matched
python3 benchmarks/wire.py --out build/matched/wire.json
python3 tests/upgrade.py
```
