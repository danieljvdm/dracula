# A Blood-native agent kernel

**Decision** — adopt raw boundary bytes and typed tools first. Keep the event journal experimental until it can resume a real multi-tool conversation across upgrades. One component benchmark already removes two allocations per argument. A new database format changes what a user can recover, so it needs stronger evidence.

This workspace runs independently of [the current engine](../agent). It implements a single approval-gated integer tool call per run, including recovery, replay, and a second run on the same history. The context renderer, pure batch scheduler and simulated transport are separate testable components. There is no model provider, host scheduler, migration, or full engine parity here. **Use a fresh lab database.** Its tables are incompatible with the root workspace.

From the repository root, use `make -C lab all`. The build uses `../bloodw` (Blood 0.0.19), a C compiler, SQLite and Python 3. The test-only dependency [verify](https://github.com/anomalyco/blood/tree/v0.0.19/pkg/verify) is pinned in [package.lock](package.lock). The first build may need network access. Use `make -C lab bench` for just the component measurements. [Matched engine results](../benchmarks/optimized.md) cover the working port and Rust.

## Implementation status

The [working engine](../docs/tool-arguments.md) now uses validated raw tool arguments, borrowed requests, per-drive size caching, linear budget and dispatch tokens, and inline local execution. See [the matched measurements](../benchmarks/borrowed.md). The journal, typed receipt service, schema derive and finite model below remain experimental. The working engine also appends history to a log shared by the conversation and keeps its rewritten head small, both as JSON. It still owns a binding per run and records no transition events.

## What a run owns

[An agent](core/kernel.blood) has a nonzero binding ID and a refined quota of 1–1,024. The constructor checks both once. The host must assign a new ID when behavior changes. The run stores the ID and quota and checks them on resume. In a full engine, the host would resolve an immutable binding that also identifies the tool set, schemas, provider and policy versions. No credentials belong in it.

The byte path follows three ownership rules.

1. A boundary validates up to 1 MiB of UTF-8, skips one JSON value with `std.json.Cursor` and rejects trailing input. The resulting `Payload` borrows the slice. The tool decodes it directly with `std.json.decode_bytes<Echo>`. UTF-8, structural validation and typed decoding are separate checks. None builds a JSON tree.
2. Only the journal needs to keep input beyond the call. In memory it owns one copy of the input plus the decoded scalar. SQLite stores raw bytes. Reading from disk crosses a trust boundary and validates again. A history entry owns its bytes, whose length already gives the encoded size in O(1). Explicit history export copies data out of the journal.
3. The context picker walks backward to a sequence cutoff and byte limit, accounting for brackets and commas. It keeps indices in a turn-local `std.mem.Arena` and returns a `Vec<view HistoryEntry>` in chronological order. A reused `Bytes` buffer receives each selected slice once. This borrows the entries and still copies bytes into the final wire buffer. [Allocation tests](core/kernel_tests.blood) cap validation plus decode at zero heap allocations, and the pre-sized render fixture at one for the vector of views. Both cap Blood's buffer-copy counter at zero.

The [driver](core/drive.blood) moves linear tokens between transitions and copies a small, fixed-field head. Larger owned results in the current port use `std.mem.take` or `replace`. A future borrowed model request would contain views of the resolved binding, instructions and selected entries. Only records that cross a durable or task boundary should gain ownership.

## Where effects can happen

The kernel package declares `caps: []`. Validation and decoding have `needs {}`. The [schema deriver](core/schema.blood) generates a literal from the same record that derives `std.Json`. The example rejects unknown fields, dispatches an `Echo` directly to `Tool.invoke`, and has no name lookup in the tool. The derive accepts plain required `u64`, `bool` and `str` fields. Only the integer example is exercised end to end. Before broad use, cover JSON field renames, aliases, optional and nested types, duplicate keys and provider-specific numeric limits. Reject unsupported transformations at compile time.

The host supplies [journal layers](core/journal.blood) that compose through `needs { Journal }`. Approval and budget layers may tighten the protocol. `Tool.Record` observes results. Replay folds typed events over the origin and compares the reconstructed head to the stored head without invoking the tool. A host can grant only `Receipt.ForRun(id)` for read-only playback. It checks completion and the requested argument. A function that only needs `Receipt` cannot append events.

Package capabilities restrict which native services a package can provide. A host can still grant a powerful service to a dependency that requests it. Give a read-only tool a narrow service for its specific resource and withhold general filesystem, network and FFI capabilities. The example checks this distinction at compile time. It provides no operating-system isolation for untrusted code.

## Recovery protocol

```text
Pending → approve → Ready → claim → Ready (new generation)
                                  → dispatch + charge → Sent → receipt → Done
                                                         ↓
                                                  claim on recovery
                                                         ↓
                                                      Unknown → reconcile → Done
```

A [transition](core/state.blood) compares the expected head including revision and generation. A stale owner cannot complete a newer run. The driver must consume a `Lease` to reserve, consume a `BudgetReservation` to dispatch, then consume a `DispatchedIntent` to record completion. The charge becomes durable with the intent, before the external call. A linear SQLite `Tx` must reach commit or rollback. Linear checking catches missing consumption on ordinary control flow. It cannot force a remote receipt or disk write to succeed.

A crash after dispatch can leave the same local state whether the effect happened or not. Recovery fences the old owner and marks the outcome unknown. It spends no additional budget and requires an explicit reconciliation. A real provider needs a stable operation key and receipt lookup or a human decision. A live worker racing recovery also needs a host lease policy. The prototype has generation fencing and no wall-clock lease expiry.

## What gets written

`Journal.InMemory` holds typed records under a mutex and never serializes checkpoints. The small fixture scans vectors. Sustained throughput over many runs would need indexed lookup.

[The SQLite layer](sqlite/ledger.blood) uses [nine cached prepared statements](sqlite/journal.c), WAL and `synchronous=FULL`. Each write takes a short `BEGIN IMMEDIATE` transaction. No transaction spans a tool call.

| Table | Contents | Write rule |
| --- | --- | --- |
| `runs` | Run ID, conversation, prior sequence and initial head | Insert once if the history tip matches |
| `run_head` | Current packed head per run | Replace only if old bytes match |
| `events` | Packed transition keyed by run and revision | Append atomically with the head |
| `history_log` | Raw input or result keyed by conversation and sequence | Append once on creation or completion |

A run points to its prior history through `(conversation_id, prior_seq)`. Each example run adds two entries. The next run references them without copying them. A production journal needs variable-length turn ranges and explicit decisions on parallel writers, retention and compaction.

Heads and events derive `bind.Pack`. A two-byte magic and version header precedes the canonical bytes. A reader rejects blobs over 512 bytes, uses `bind.reader_with_budget(0, 4096, 16)`, rejects trailing bytes and checks head invariants. The small row fits within a typical SQLite page. Updating the table, event log and indexes can write multiple pages. Schema evolution needs versioned decoders and golden fixtures before rollout.

The first implementation keeps the SQLite library fixed so the data model can be evaluated independently. Two pure Blood candidates reviewed from the 0.0.19 sources remain unbenchmarked.

- [bsqlite](https://github.com/anomalyco/blood/tree/v0.0.19/pkg/bsqlite) can retain the SQL schema. Verify cross-process locking, statement lifetimes, WAL recovery and interoperability with the native adapter before switching.
- [kv](https://github.com/anomalyco/blood/tree/v0.0.19/pkg/kv) offers a WAL-backed store with linear write transactions. It would require explicit key encodings, indexes and a migration. Test exclusive directory ownership against the intended host model.

## Scheduling and evidence

The durable driver invokes one tool inline without a timer or scheduler. [The batch runner](checks/checks.blood) calls pure tools inline for zero or one call or one lane. For independent calls it forks windows of up to four, joins in input order and runs a singleton tail inline. Blood 0.0.19 required a literal `scope(max_concurrency = 4)` in this test. A runtime quota can narrow each window. The simulated I/O boundary accepts an absolute deadline and `CancelToken`. A real blocking adapter still needs transport-level cancellation.

- [Compiler probes](refusals.py) check four dropped linear values, an invalid quota, a write using only a receipt grant, a clock access in a pure function, a native filesystem grant without the package capability, and an unsupported schema field.
- [Native tests](core/kernel_tests.blood) inject a lost acknowledgment after each of the four appends with `Journal.CrashAfter(n)`, and separately lose the receipt after the effect. [VM tests](checks/runtime_tests.blood) exercise deterministic tasks and simulated time over 16 seeds per test, including recovery after an interrupted append.
- [The finite model](checks/protocol_tests.blood) exhausts 32 states using the actual transition and fencing functions. It covers one call, a budget of one, up to two pre-dispatch claims, stale writes and recovery on either side of the effect. This bounds the safety result to those actions. Liveness, disk behavior and arbitrary worker interleavings are outside the model.
- [The process test](recovery.py) observes a worker print the effect and kills it before the receipt. Fresh processes recover twice, reconcile, replay, and complete a second run. The test checks all four history entries, event counts, binary head sizes and SQLite integrity.

### Component measurements

On December 22, 2026, the Apple M3 Ultra used for the matched benchmarks ran [the release driver](cli/trial.blood) with optimization level 3. Each of 12 blocks alternated forward and reverse order, with 500 warmups followed by 20,000 measured iterations per variant. Timing covers validated integer input or an encode/decode round trip of a completed head. Each block checks a result checksum. [The summary script](bench.py) reads raw blocks from `lab/build/components.json`.

| Operation | Median ns/op | Block range | Heap allocations/op | Encoded bytes |
| --- | ---: | ---: | ---: | ---: |
| JSON tree → encode → typed decode | 57.83 | 56.61–58.97 | 2 | 8 |
| Validate bytes → typed decode | 25.68 | 24.96–30.03 | 0 | 8 |
| JSON head round trip | 258.02 | 243.88–273.97 | 1 | 131 |
| Versioned Pack head round trip | 29.76 | 27.61–35.78 | 1 | 13 |

For these fixtures the byte path was **2.25× faster** and the packed round trip **8.67× faster**. Both head codecs still allocated once. The measurement excludes disk I/O, providers, scheduling and the rest of the engine. The packed size varies with the values.

## Adoption order

1. Introduce a validated payload type behind the current tool and provider APIs. Compare exact rendered requests, invalid inputs, allocation counts and the existing matched workloads.
2. Move context selection and tool dispatch to borrowed inputs. Extend schema coverage and keep the dynamic path for runtime-discovered tools. Enforce deadlines where real transports block.
3. Add a journal adapter with multi-call replay, host fencing and upgrade tests for the [current format](../PORT.md#operational-boundaries). Compare completed runs, p95, WAL growth and reopen behavior under equal durability settings. Keep the current store available until migration and rollback have both been exercised.
