# Dracula and agent-rs build and runtime footprint

Measured December 22, 2026 on an Apple M3 Ultra with 32 logical CPUs and macOS 27.2.1 (26B131), arm64. Both binaries run the [matched scripted workloads](README.md). [Raw measurements](compile-2026-12-22.jsonl) include every build, launch, and timed workload sample.

Clean agent-rs builds took **4.75× as long in development** and **12.90× as long in release**. agent-rs rebuilt a one-line driver edit in 0.40 s versus 0.59 s for Dracula. The stripped Dracula executable was 3.54× smaller. agent-rs reached its first result sooner and used less resident memory while running the SQLite workload.

## Build time

All times are wall-clock seconds. Ranges are the observed minimum and maximum.

| Build | Runs per engine | Dracula median (range) | agent-rs median (range) |
| --- | ---: | ---: | ---: |
| Clean development | 3 | 1.651 (1.597–4.696) | 7.844 (7.712–8.410) |
| Clean release | 3 | 1.506 (1.355–1.666) | 19.431 (19.363–21.300) |
| Development, unchanged | 5 | 0.050 (0.044–0.063) | 0.076 (0.075–0.091) |
| Development, one-line edit | 5 | 0.594 (0.556–0.639) | 0.398 (0.386–0.636) |

The first clean Dracula development build was the 4.696 s sample. Each clean build started with an empty Blood project store or Cargo target directory and with dependencies already available locally. The two engines built sequentially, with the order alternating by sample. The edit changed a tool description in the benchmark driver. Each rebuilt executable was checked for the new string.

## Build memory and size on disk

| Metric | Dracula | agent-rs |
| --- | ---: | ---: |
| Peak build RSS, clean development | 1.95 GiB | 2.64 GiB |
| Peak build RSS, clean release | 0.59 GiB | 2.37 GiB |
| Development build artifacts | 100 MiB | 333 MiB |
| Release build artifacts | 37 MiB | 174 MiB |
| Development executable | 2.575 MiB | 10.097 MiB |
| Release executable | 1.015 MiB | 4.435 MiB |
| Stripped release executable | 1.010 MiB | 3.577 MiB |
| Release machine code (Mach-O `__text`) | 0.854 MiB | 2.835 MiB |

Build RSS is the median peak from three separate instrumented builds per profile. The sampler sums the resident memory of the build process tree roughly every 25 ms, so it can count shared pages more than once and miss short peaks. The raw data also include the OS-reported maximum RSS of any single build process. Disk usage includes the executable and either the Blood project store or Cargo target directory. The stripped executables were ad hoc signed and smoke-tested.

## Startup and runtime

| Metric | Samples per engine | Dracula | agent-rs |
| --- | ---: | ---: | ---: |
| Launch to first result, in memory, p50 / p95 | 30 | 4.41 / 4.97 ms | 3.15 / 3.59 ms |
| Launch to first result, fresh SQLite DB, p50 / p95 | 30 | 12.15 / 14.66 ms | 8.34 / 9.59 ms |
| Peak RSS, four tool rounds in memory, median | 7 | 6.94 MiB | 4.34 MiB |
| Peak RSS, four tool rounds with SQLite, median | 7 | 8.86 MiB | 6.73 MiB |
| Warm four tool rounds in memory, p50 / p95 | 7,000 | 7.29 / 7.79 µs | 18.42 / 20.04 µs |
| Warm four tool rounds with SQLite, p50 / p95 | 350 | 1.86 / 2.84 ms | 3.62 / 6.95 ms |

Startup measures from process launch until the harness reads the first output from a direct scripted response. The SQLite startup case also includes opening a fresh database and running the fixture's primer. Runtime RSS is the operating system's high-water mark per release process. The warm workload samples use the drivers' internal timers, four worker threads, and the same scripted replies. Each timed SQLite observation starts with a fresh database. P95 uses the nearest rank.

## Reproduce

The recorded builds used Dracula [`da3fbd5`](https://github.com/danieljvdm/dracula/commit/da3fbd5dbe5c246a080b35cf01d92e26c72c13b1) and local agent-rs commit `b210c2b`, whose tree matches the merged [`298e71f`](https://github.com/danieljvdm/agent-rs/commit/298e71f7a1a1bb9ee08e33bae87395295e8244c1). The instrumented agent-rs builds used [`a7d98c3`](https://github.com/danieljvdm/agent-rs/commit/a7d98c3b7a94f0de5c82b15a51b82053898325e5), the 0.3.1 release commit with the same Rust source.

Use Apple Silicon macOS, Xcode command-line tools, Python 3.10 or newer, and a sibling agent-rs checkout with Rust 1.99.1 and its locked Cargo dependencies cached. Select the pinned toolchain via Rustup or put its `cargo` and `rustc` first on `PATH`. From the Dracula root, run the harness with a new output directory.

```sh
python3 benchmarks/compile.py --rust ../agent-rs --blood-ref da3fbd5 --rust-ref 298e71f --out build/compile-benchmark
```

[`compile.py`](compile.py) archives the requested revisions into a temporary directory and copies in the two drivers. It uses the active checkout's `./bloodw` wrapper, which pins Blood 0.0.19 for this comparison. Builds use Blood `--dev` or `--release --opt 3` and Cargo's development or release profile. Cargo runs locked and offline with default features disabled and `sqlite,tokio/rt-multi-thread` enabled. Dracula links the system SQLite and libcurl. agent-rs compiles bundled SQLite. The output directory contains per-build logs, toolchain and revision metadata in `run.json`, and individual observations in `samples.jsonl`.
