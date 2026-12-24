# Dracula and agent-rs, measured again

This suite replaces the earlier comparisons. It covers latency, concurrency, memory, startup, build time and executable size, and it runs both engines at their best known revision and settings.

**Neither engine wins overall.** Measured December 23, 2026 on an Apple M3 Ultra:

- **Instant tools: Dracula, if they are declared local.** It was 1.2–1.9× faster than stock agent-rs. Against agent-rs with a faster allocator and LTO it was up to 1.4× faster in four of six cases, tied one and lost one by 1.1×. Without the declaration, which is the default for a new tool, agent-rs was 1.1–1.6× faster on short histories.
- **One agent whose tools wait: agent-rs.** Once a call has to wait on another task, neither engine can skip its deadline and cancellation machinery. agent-rs was then 1.2–2.3× faster on short histories, and up to 3.1× when tuned. With 1,024 prior entries the two were within 10%.
- **SQLite: Dracula, by 1.4–1.8×** with both engines on the same SQLite library. It writes 2.3–3.6× fewer log frames, which is a difference in storage design. Reopening a run to approve a tool was a tie when each engine used the SQLite it ships with.
- **Many waiting agents: Dracula finishes 1.1–1.2× sooner, agent-rs uses less memory.** With 1,024 agents, Dracula peaked at 21 MiB and agent-rs at 18 MiB. This needs `resume_all` and tools that can defer. With a thread for each wait, Dracula peaked at 107 MiB and took four times as long.
- **Many busy agents: Dracula was 2.3× faster but used more memory,** 13 MiB against 9 MiB.
- **Builds: Dracula.** A clean release build took 2.6 s against 8.4 s with the same SQLite, or 19.5 s with the copy that agent-rs compiles from source. After an engine edit, Dracula rebuilt in 0.7 s. agent-rs took 1.6 s in development and 4.4 s in release. agent-rs was slightly quicker after an edit to the app in development.

These are two designs in two languages. The numbers do not isolate Blood from Rust.

## Results

The faster engine is named with the ratio of block averages and its 95% interval. "Too close to call" means that the interval includes 1, or that the gap is no larger than the one between two copies of the same executable.

### Tools that answer at once, µs (p50 / p95)

| Workload | Dracula | agent-rs | agent-rs tuned | Faster, stock (95% CI) | Faster, tuned (95% CI) | Stock, if Dracula's tools are not declared local |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct answer | 2.58 / 3.17 | 3.08 / 3.71 | 2.62 / 2.96 | **Dracula 1.19×** (1.18–1.20) | Too close to call | **agent-rs 1.33×** (1.26–1.42) |
| One tool | 3.79 / 4.25 | 5.88 / 6.54 | 4.58 / 5.12 | **Dracula 1.55×** (1.54–1.57) | **Dracula 1.21×** (1.21–1.22) | **agent-rs 1.14×** (1.11–1.18) |
| Four rounds | 7.33 / 8.79 | 14.25 / 16.12 | 10.25 / 11.58 | **Dracula 1.94×** (1.92–1.96) | **Dracula 1.39×** (1.38–1.40) | **agent-rs 1.08×** (1.05–1.11) |
| Eight parallel tools | 14.17 / 27.12 | 18.12 / 20.67 | 12.71 / 14.38 | **Dracula 1.27×** (1.23–1.32) | **agent-rs 1.12×** (1.08–1.16) | **agent-rs 1.56×** (1.49–1.65) |
| Direct, 1,024 prior entries | 32.79 / 36.00 | 54.42 / 60.12 | 46.46 / 51.33 | **Dracula 1.66×** (1.63–1.68) | **Dracula 1.42×** (1.41–1.43) | **Dracula 1.56×** (1.53–1.59) |
| Four rounds, 1,024 prior entries | 52.54 / 57.12 | 75.00 / 82.29 | 63.38 / 68.54 | **Dracula 1.43×** (1.42–1.44) | **Dracula 1.20×** (1.19–1.21) | **Dracula 1.17×** (1.14–1.18) |

### Tools and models that wait on another task, µs (p50 / p95)

| Workload | Dracula | agent-rs | agent-rs tuned | Faster, stock (95% CI) | Faster, tuned (95% CI) |
| --- | ---: | ---: | ---: | ---: | ---: |
| One tool | 10.21 / 28.04 | 8.92 / 11.29 | 6.71 / 8.67 | **agent-rs 1.25×** (1.19–1.32) | **agent-rs 1.64×** (1.58–1.72) |
| Four rounds | 36.21 / 71.46 | 23.00 / 27.71 | 17.54 / 21.88 | **agent-rs 1.65×** (1.56–1.75) | **agent-rs 2.15×** (2.07–2.24) |
| Eight parallel tools | 63.71 / 114.08 | 28.21 / 33.96 | 20.42 / 25.08 | **agent-rs 2.25×** (2.03–2.50) | **agent-rs 3.09×** (2.79–3.43) |
| Four rounds, 1,024 prior entries | 78.69 / 111.12 | 87.62 / 100.58 | 72.67 / 83.62 | **Dracula 1.10×** (1.08–1.12) | **agent-rs 1.10×** (1.08–1.12) |

### SQLite, ms (p50 / p95)

| Workload | Dracula | agent-rs | agent-rs tuned | agent-rs, bundled SQLite | Log frames, Dracula / agent-rs | Faster, stock (95% CI) | Faster, tuned (95% CI) | Faster, each as shipped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Direct answer | 0.30 / 0.36 | 0.44 / 0.61 | 0.44 / 0.59 | 0.50 / 0.68 | 9 / 21 | **Dracula 1.50×** (1.45–1.55) | **Dracula 1.46×** (1.42–1.51) | **Dracula 1.69×** (1.66–1.72) |
| Four rounds | 1.38 / 1.61 | 2.28 / 2.89 | 2.23 / 2.86 | 2.77 / 3.58 | 33 / 85 | **Dracula 1.67×** (1.64–1.72) | **Dracula 1.69×** (1.61–1.81) | **Dracula 2.02×** (1.98–2.06) |
| Four rounds, 64 KiB prior input | 1.45 / 1.63 | 2.48 / 3.01 | 2.48 / 3.01 | 2.96 / 3.65 | 33 / 102 | **Dracula 1.72×** (1.66–1.79) | **Dracula 1.71×** (1.68–1.76) | **Dracula 2.06×** (2.02–2.11) |
| Four rounds, 128 KiB prior input | 1.53 / 1.75 | 2.69 / 3.38 | 2.66 / 3.09 | 3.26 / 3.89 | 33 / 118 | **Dracula 1.76×** (1.73–1.80) | **Dracula 1.73×** (1.70–1.76) | **Dracula 2.11×** (2.03–2.18) |
| Four rounds, 32 prior runs | 1.49 / 1.66 | 2.44 / 2.85 | 2.38 / 2.93 | 2.72 / 3.74 | 38 / 90 | **Dracula 1.65×** (1.62–1.68) | **Dracula 1.60×** (1.57–1.63) | **Dracula 1.83×** (1.80–1.88) |
| Reopen and approve | 1.65 / 2.22 | 2.32 / 3.14 | 2.38 / 3.42 | 1.67 / 2.15 | – / – | **Dracula 1.42×** (1.33–1.51) | **Dracula 1.46×** (1.34–1.58) | Too close to call |

### Many agents on four workers, ms to finish all (p50 / p95)

| Workload | Dracula | agent-rs | agent-rs tuned | Faster, stock (95% CI) | Faster, tuned (95% CI) |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1,024 agents, instant tools | 2.77 / 2.97 | 6.22 / 6.82 | 4.30 / 4.83 | **Dracula 2.27×** (2.23–2.32) | **Dracula 1.55×** (1.51–1.58) |
| 64 agents, 10 ms tools | 47.63 / 48.64 | 55.16 / 61.56 | 55.95 / 63.11 | **Dracula 1.16×** (1.14–1.19) | **Dracula 1.18×** (1.16–1.20) |
| 256 agents, 10 ms tools | 48.70 / 50.09 | 56.33 / 62.58 | 56.02 / 61.73 | **Dracula 1.16×** (1.15–1.18) | **Dracula 1.15×** (1.13–1.17) |
| 1,024 agents, 10 ms tools | 51.60 / 55.24 | 57.27 / 61.60 | 56.35 / 62.55 | **Dracula 1.10×** (1.07–1.12) | **Dracula 1.09×** (1.07–1.11) |

### Peak memory while running, MiB (footprint / RSS)

| Workload | Dracula | agent-rs | agent-rs tuned |
| --- | ---: | ---: | ---: |
| Four rounds | 1.9 / 3.3 | 2.4 / 4.1 | 2.9 / 4.5 |
| Four rounds, 1,024 prior entries | 2.5 / 3.9 | 3.0 / 4.6 | 3.5 / 5.1 |
| Four rounds, SQLite | 3.5 / 5.1 | 4.0 / 6.1 | 5.5 / 7.4 |
| 1,024 agents, instant tools | 12.8 / 14.1 | 9.2 / 10.9 | 10.0 / 11.6 |
| 64 agents, 10 ms tools | 5.4 / 7.1 | 3.4 / 5.1 | 4.7 / 6.3 |
| 256 agents, 10 ms tools | 8.9 / 11.9 | 6.3 / 8.0 | 7.5 / 9.1 |
| 1,024 agents, 10 ms tools | 21.4 / 29.2 | 17.9 / 19.5 | 18.7 / 20.3 |

### Startup, ms from launch to first result (p50 / p95)

| Case | Dracula | agent-rs | agent-rs tuned | agent-rs again (control) |
| --- | ---: | ---: | ---: | ---: |
| In memory | 5.00 / 5.41 | 5.08 / 5.41 | 5.29 / 5.71 | 5.11 / 5.59 |
| Fresh SQLite file | 12.09 / 12.90 | 14.04 / 14.68 | 14.00 / 15.07 | 13.68 / 15.00 |

### Build time, wall seconds (range), then CPU seconds

| Build | Dracula | agent-rs | agent-rs, bundled SQLite |
| --- | ---: | ---: | ---: |
| Everything, dev | 3.38 (3.34–3.54), 8.7 CPU | 7.47 (7.25–7.88), 29.9 CPU | 7.44 (7.36–7.72), 31.4 CPU |
| Own code only, dev | 3.38 (3.34–3.54), 8.7 CPU | 3.78 (3.51–3.90), 6.1 CPU | 3.73 (3.68–3.80), 6.0 CPU |
| Everything, release | 2.56 (2.55–2.69), 13.6 CPU | 8.41 (8.36–8.65), 45.7 CPU | 19.48 (19.06–19.62), 58.7 CPU |
| Own code only, release | 2.56 (2.55–2.69), 13.6 CPU | 4.44 (4.27–4.85), 15.8 CPU | 4.47 (4.35–4.55), 15.8 CPU |
| Everything, agent-rs tuned | – | 16.25 (15.87–16.49), 45.6 CPU | – |
| Edit the app, dev | 0.66 (0.64–0.79), 0.9 CPU | 0.54 (0.52–0.55), 2.0 CPU | – |
| Edit the app, release | 0.65 (0.64–0.68), 1.4 CPU | 1.14 (1.09–1.15), 4.8 CPU | – |
| Edit the engine, dev | 0.67 (0.64–0.78), 0.9 CPU | 1.61 (1.57–1.62), 4.5 CPU | – |
| Edit the engine, release | 0.72 (0.70–0.85), 1.6 CPU | 4.43 (4.35–4.64), 15.8 CPU | – |
| No change, dev | 0.09 (0.07–0.09), 0.1 CPU | 0.11 (0.10–0.13), 0.1 CPU | – |
| No change, release | 0.08 (0.07–0.09), 0.1 CPU | 0.11 (0.10–0.13), 0.1 CPU | – |
| Type-check after an engine edit | 0.14 (0.13–0.24), 0.1 CPU | 0.66 (0.64–0.69), 0.6 CPU | – |

### Build footprint

| Build | Peak build memory, MiB | Build output, MiB | Crates compiled | Stripped executable, MiB | Machine code, MiB |
| --- | ---: | ---: | ---: | ---: | ---: |
| dracula-dev | 620 | 120 | 0 | – | – |
| agent-rs-dev | 688 | 327 | 57 | – | – |
| dracula-release | 443 | 111 | 0 | 1.08 | 0.91 |
| agent-rs-release | 794 | 163 | 57 | 1.98 | 1.35 |
| agent-rs-bundled | 794 | 174 | 57 | 3.58 | 2.81 |
| agent-rs-tuned | 756 | 170 | 59 | 1.71 | 1.21 |

Two copies of the same agent-rs executable differed by up to 1.07× (worst case: Reopen and approve). Load average during the run: 4.7–6.1.

## What changed from the earlier benchmarks

| Earlier | Here |
| --- | --- |
| Dracula was optimized over several rounds and compared with an older agent-rs | Both at their latest: Dracula `eaab58b` plus the change that adds `resume_all`, and agent-rs `27d656c`, the head of [agent-rs #55](https://github.com/danieljvdm/agent-rs/pull/55) |
| Only tools that answer at once, declared local so that Dracula skips its deadline task | Also the same tools without that declaration, and tools and models that wait |
| The Rust driver ran on Tokio's main thread, so each wake-up crossed threads | It runs on a worker, as a service would. In a spot check, that made waiting tools 2–5× faster in agent-rs |
| System SQLite in one, bundled SQLite in the other | The same system library in both, with bundled SQLite shown separately |
| Plain `malloc` in Rust against the allocation cache in Blood's runtime | Adds agent-rs with mimalloc, thin LTO and one codegen unit |
| "Clean" Dracula builds reused compiled objects from `~/.cache/blood` | Every clean build gets an empty home directory |
| Clean builds included third-party crates and SQLite's C source without saying how much they cost | Also rebuilds only each project's own code |
| One agent at a time | Up to 1,024 at once |
| No measure of noise | A second copy of the agent-rs executable runs in every block |

Dracula has no tuned column because its stock flags were its best on average. In a separate check over seven cases, `--lto thin` and `--lto full` helped most short runs by a few percent and waiting tools by about 20%, but slowed long histories by 33–60%. Profile-guided optimization was not tried on either engine.

## Reading the results

**Waiting agents.** Four host threads each drive a quarter of the agents with `resume_all`. The tool starts a 10 ms timer and defers, so a waiting agent holds only its saved state. The same suite ran on `eaab58b` earlier that day, when every wait held a thread and a second one for its deadline:

| Workload | Peak footprint before, MiB | Now | Time before, ms (p50) | Now |
| --- | ---: | ---: | ---: | ---: |
| 64 agents, 10 ms tools | 27.6 | 5.4 | 57.8 | 47.6 |
| 256 agents, 10 ms tools | 104.1 | 8.9 | 58.3 | 48.7 |
| 1,024 agents, 10 ms tools | 107.3 | 21.4 | 218.1 | 51.6 |
| 1,024 agents, instant tools | 3.2 | 12.8 | 2.1 | 2.8 |

The machine was busier during the earlier run, with a load average of 7–22 against 5–6. agent-rs, which did not change, moved by about 2% in time between the two.

The last row got worse. `resume_all` keeps every conversation in memory until all of them are done, while the earlier driver dropped each one as it finished. Tools that never wait gain nothing from it.

The lead in time over agent-rs may come from the timers and not the engines. Four 10 ms waits leave 8 ms of overhead in Dracula and 16 ms in agent-rs, and Tokio's timers count in whole milliseconds. This was not investigated.

**Model requests over HTTP.** These are not in the tables above. A separate probe sent requests to a loopback server that answers after one second, with one host thread and five runs each. agent-rs was not measured.

| Requests | Client | Open at once | Threads | Peak RSS, MiB | Time, s |
| ---: | --- | ---: | ---: | ---: | ---: |
| 100 | `Curl` | 32 | 70 | 24.9 | 4.0 |
| 100 | `CurlTogether` | 100 | 4 | 12.4 | 1.0 |
| 500 | `Curl` | 32 | 72 | 28.3 | 16.1 |
| 500 | `CurlTogether` | 500 | 4 | 25.9 | 1.1 |

A request inside `Curl` holds one of Blood's workers, and this Mac has 32. In one of the five runs with 500 open requests the server reset 31 of them, because macOS caps its listen queue at 128.

**Builds.** agent-rs compiles 57 crates, its own included. Dracula has no dependencies besides Blood's standard library, which its clean build includes. The engines also differ in size: about 14,000 lines of Rust with these features, including inline tests, against about 5,100 lines of Blood and C. Blood's type-check covers its whole workspace.

**Memory.** Footprint is what macOS charges to the process. RSS also counts resident pages of shared libraries. Both are peaks over a whole process, including warmup.

## Method

- Apple M3 Ultra, 32 logical CPUs, macOS 27.2.1. Blood 0.0.19 with `--release --opt 3`. Rust 1.99.1, as agent-rs pins it, with the default release profile unless marked tuned. The machine was in normal use, and the run took place inside a macOS command sandbox.
- [driver.blood](driver.blood) and [driver.rs](driver.rs) are the same program. They use scripted replies and an integer echo tool, and check every answer, tool result, usage count and history length outside the timed section. There is no network or real model.
- 16 blocks. Each block runs every case once per engine in a new process, in random order. Ratios compare the mean of the middle half of the samples in each block, because the 24 MHz clock moves in 42 ns steps. Intervals come from resampling blocks. P50 and p95 pool all samples.
- Four workers. With many agents, each one gets its own Tokio task in agent-rs, and four `resume_all` calls share them in Dracula. SQLite cases start from a new file for every sample.
- Clean builds ran five times per kind in random order with dependencies already downloaded. Before each timed edit the project is rebuilt from its original source, and the edited text must appear in the new executable.
- Build memory is the summed footprint of the build's process tree, sampled every 20 ms, so short peaks can be missed.

## Reproduce

You need Apple silicon macOS, the Xcode command-line tools, Python 3.10 or newer, pkg-config, rustup with Rust 1.99.1, and an agent-rs checkout. The first run downloads mimalloc. A full run takes about 15 minutes.

```sh
python3 benchmarks/suite/run.py --rust ../agent-rs --rust-ref 27d656c --out build/suite-1
```

The script builds from Git commits, so uncommitted engine changes are ignored. It writes `report.md`, `summary.json`, build logs and every raw sample to the output directory. Use `--builds 0` to skip the build measurements. [The summary of this run](results-2026-12-23.json) includes each block's average.
