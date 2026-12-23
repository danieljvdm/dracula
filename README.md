# Dracula

Dracula is a resumable agent engine for [Blood](https://blood-lang.org/). An agent calls a model, validates whole batches of tool calls, waits for people or deadlines, and can resume from a SQLite checkpoint. The engine, protocol parsers, tool contracts, scheduler and recovery rules are Blood code.

This is a port of the [agent-rs 0.3.0 library](https://github.com/danieljvdm/agent-rs/tree/227bda9da469703cebae07d5a3e9959c6c7d0820). It has its own API and database format. See [port coverage](PORT.md) before migrating a workflow.

See the [matched Rust and Blood benchmarks](benchmarks/borrowed.md) for latency, provider costs and the effect of local execution. The separate [Blood-native experiment](lab/README.md) explores borrowed JSON bytes, typed journals and crash recovery. It uses its own workspace and database format.

## Try it

Use a recent Clang, Make, Python 3, SQLite 3 and libcurl development headers. The Xcode command line tools supply the native dependencies on Apple Silicon. On Ubuntu the corresponding packages include `clang`, `make`, `python3`, `libsqlite3-dev` and `libcurl4-openssl-dev`.

```sh
make demo
# 2 + 3 = 5
make all
```

The wrapper uses Blood 0.0.19. If that compiler is absent, `./bloodw` downloads the matching [official release](https://github.com/anomalyco/blood/releases/tag/v0.0.19) for Apple Silicon or Linux x86-64/arm64, verifies its SHA-256 digest and keeps it under `.toolchain/`. Blood is pre-alpha. Keep the compiler and its standard library together.

`make all` checks the workspace, lints the code, runs optimized native tests, builds all three examples and exercises process recovery and the HTTP adapters. Tests use temporary files, a local MCP process and a loopback server with dummy credentials. No hosted account is needed.

## An agent in memory

```blood
namespace hello

pub fn main() fails { agent.Error, std.sys.IoError } {
    let assistant = agent.Agent { id: "assistant-v1" }
    provide { std.sys.Host, std.tasks.PoolTasks, agent.Tools.None, agent.Progress.Quiet,
              agent.Model.Scripted([.{ reply: .Final(.Str("Hello")) }]) } {
        let c = agent.Conversation.new("chat")
        let answer = assistant.run_typed<str, str>(mut c, "Hi")?
        std.sys.Stdio.write_out("$answer\n")?
    }
}
```

The [calculator](examples/demo.blood) implements `agent.Tools` with a typed `Add` argument. Declare JSON schemas on the agent and tool specs, and use `agent.decode_args<T>` in `validate` to catch type errors before any tool in the batch runs. `authorize` is a separate check at dispatch. `execute` returns a completion, a model-visible failure, or an input or timer wait.

An in-memory wait raises `agent.Error.Waiting`. Inspect `c.last_run`, call `c.resolve` for the exact call ID, then `assistant.resume(mut c)`. Each exchange enters conversation history once.

## Tool arguments and borrowed requests

`ToolCall.arguments` now holds an `agent.Arguments`. Provider streams validate one complete JSON value after assembling the fragments. Tool authors can construct and read the same type directly.

```blood
let args = agent.arguments(Add { a: 2, b: 3 })?
let call = agent.ToolCall { id: "sum", name: "add", arguments: args }
let input = agent.decode_args<Add>(call.arguments)?
```

- For JSON text use `agent.Arguments.parse(move text)?`. Use `agent.Arguments.null()` for a null argument. For a dynamic tree use `call.arguments.value()?`. The borrowed `raw()` preserves internal whitespace and escapes. `size()` counts encoded bytes, so internal whitespace contributes to byte limits.
- `ModelRequest` borrows its binding, run ID and selected history. `ToolContext` borrows the call, IDs and version. Read them during the callback. To construct a model request in tests, bind the agent and entries to locals, then use `binding: assistant, history: agent.borrow_history(entries)`. Own any data that must outlive the callback.
- `Model` and `Tools` layers may implement `fn is_local() -> bool { true }` when **every** operation, including authorization and cleanup, is synchronous, bounded and free of I/O. This skips the timer task and still rejects late results on return. Leave the default for blocking or cancellable handlers.
- `agent.openai.body_into(api, request, mut buffer)?` writes a request into reusable `std.bytes.Bytes`. The string-returning `body` remains available.

These changes affect Blood source. Saved tool arguments remain ordinary JSON values in both supported checkpoint versions. Run `python3 tests/upgrade.py` to check approvals in both directions between the previous version and the current Git commit.

## A workflow across restarts

Current builds can resume version 1 Blood checkpoints. New runs with prior conversation history use version 2 and require this build or later. See [storage compatibility](PORT.md#operational-boundaries) before upgrading.

Build with `make build`. Use a fresh path for each walkthrough. Each invocation opens the same database, uses the same request key and prints its checkpoint as JSON.

```sh
db="$(mktemp -d)/agent.sqlite"
build/workflow "$db"
build/workflow "$db" approve
build/workflow "$db" reply 'Review the proposal'
sleep 1
build/workflow "$db"
```

The [workflow](examples/workflow.blood) uses a scripted model. Its only simulated external effect is printing `recorded record-123`. The [recovery test](tests/recovery.py) kills that process immediately after this line. The next process finds an unknown outcome and waits. After verifying the receipt, the test reconciles it and checks the mutation was dispatched exactly once in this scenario.

For an application, provide `agent.Store.Memory` or `agent_native.SqliteDriver` with `agent_native.Sqlite(path)`. Submit with `a.submit(conversation, key, input, expires_at_ms)` and call `a.drive(id)` until the run needs input or settles. Inspect it with `agent.status(id)`. A host can register several agents with `agent.Host.start`. Call `host.poll(limit)` from the application's event loop to advance due runs, including interrupted work after a restart. A poll returns incompatible IDs separately. `host.fire_automations` accepts due interval runs using an explicit Unix millisecond clock. The application controls poll cadence.

## Model adapters

[The chat example](examples/chat.blood) reads credentials from the environment. Running a hosted model can incur charges. Both hosted adapters read `OPENAI_API_KEY`. The llama.cpp adapter uses `http://127.0.0.1:8080/v1` and optionally `LLAMA_API_KEY`. Only set `AGENT_BASE_URL` to an API root you trust to receive those credentials and the conversation.

```sh
build/chat chat gpt-4.1 'Why is the sky blue?'
build/chat responses gpt-4.1 'Why is the sky blue?'
build/chat llama local-model 'Why is the sky blue?'
```

For custom models, implement [agent.Model](agent/contracts.blood). Use a stable, non-secret `ModelConfig.route` and change the agent ID or tool version when semantics change. Return cumulative usage snapshots followed by one final response. Text and reasoning deltas go to `Progress` and are excluded from stored history.

## Packages and development

| Package | Contents |
| --- | --- |
| [agent](agent) | Engine, service interfaces, memory store, host, schedules, children, context, memory, MCP and provider codecs |
| [agent_native](native) | SQLite, HTTP and Calendar adapters. [bindings.c](native/bindings.c) links system SQLite and libcurl |
| [examples](examples) | Workspace consumer, calculator, durable workflow, chat and an MCP integration test |

To use the library from a Blood workspace, include `agent/` as a member and declare `Dep { name: "agent" }` in the consumer. For native adapters include `native/` and add `Dep { name: "agent_native", allow_ffi: true }`. [examples/package.blood](examples/package.blood) shows both. The core package has no FFI or Rust dependencies.

```sh
./bloodw test -k 'interrupted'
./bloodw test --engine native --asan
./bloodw map --sig 'agent.*'
make integration
```

MIT. See [LICENSE](LICENSE).
