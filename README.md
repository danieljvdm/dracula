<div align="center">

# Dracula

**AI agents that can stop, wait and pick up where they left off.**

[Try it](#try-it) · [Examples](#examples) · [Port notes](PORT.md) · [Benchmarks](benchmarks/borrowed.md)

</div>

> [!WARNING]
> **Dracula is experimental, and so is [Blood](https://blood-lang.org/), the pre-alpha language it's written in.** Live model providers haven't been tested yet, and saved data is stored in plain text.

Dracula is a library for building agents in Blood. An agent asks a model what to do, runs the tools the model picks, and repeats until it has an answer. Dracula can save that progress to SQLite, so a run can wait for a person or a timer and survive a crash.

- **Approvals and questions.** A run can pause until someone approves a tool call or answers a question.
- **Restarts.** A new process picks up a saved run. If a crash leaves it unclear whether an action happened, and that action isn't safe to repeat, Dracula waits for you to say instead of guessing.
- **Typed tools.** Every call in a batch is validated before any of them runs.
- **Limits.** Runs have budgets for model calls, tool calls, tokens and time.
- **More than one run.** Schedule recurring work and hand tasks to child agents.
- **Your choice of model.** Adapters for OpenAI (Chat Completions and Responses) and llama.cpp, plus a scripted model for tests.
- **Fast.** In [scripted benchmarks](benchmarks/borrowed.md) on one Apple M3 Ultra, Dracula had a lower median time than the Rust original in all 17 workloads. These measure the engine only, not model latency.

Dracula is a port of [agent-rs 0.3.0](https://github.com/danieljvdm/agent-rs/tree/227bda9da469703cebae07d5a3e9959c6c7d0820). The API and database format are different, so read the [port notes](PORT.md) before moving anything over.

## Try it

```sh
git clone https://github.com/danieljvdm/dracula && cd dracula
make demo
```

The demo prints `2 + 3 = 5`. It uses a scripted model, so you don't need an account or an API key.

You need Clang, Make, Python 3, SQLite 3 and the libcurl development headers.

| Platform | How to get them |
|---|---|
| macOS on Apple Silicon | Install the Xcode Command Line Tools |
| Ubuntu (x86-64 or arm64) | Install `clang`, `make`, `python3`, `libsqlite3-dev` and `libcurl4-openssl-dev` |

You don't need to install Blood. If Blood 0.0.19 is missing, `./bloodw` downloads the [official release](https://github.com/anomalyco/blood/releases/tag/v0.0.19), checks its SHA-256 digest and keeps it in `.toolchain/`.

## Examples

### Say hello

The smallest agent. The model here is scripted to reply "Hello".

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

### Give it a tool

A tool is a layer that implements `agent.Tools`:

| Function | What it does |
|---|---|
| `validate` | Rejects bad arguments before anything in the batch runs |
| `authorize` | Decides whether this call is allowed to run |
| `execute` | Returns a result, a failure the model can see, or a wait for input or a timer |
| `cleanup` | Tidies up after the call |

The [calculator example](examples/demo.blood) is a complete one with an `add` tool.

### Pause, quit and resume

The [workflow example](examples/workflow.blood) needs approval, asks a question, waits on a timer and then records something. Each command below is a separate process using the same database.

```sh
make build
db="$(mktemp -d)/agent.sqlite"

build/workflow "$db"                              # stops: needs approval
build/workflow "$db" approve                      # stops: asks what to record
build/workflow "$db" reply 'Review the proposal'  # stops: waits on a timer
sleep 1
build/workflow "$db"                              # finishes
```

Each command prints the saved run as JSON. The "recording" is only a line of output, so nothing outside the database changes. The [recovery test](tests/recovery.py) kills the process right after that line and checks that the action isn't run again.

### Chat with a real model

> [!NOTE]
> Hosted models can cost money.

```sh
make build
build/chat chat gpt-4.1 'Why is the sky blue?'       # OpenAI Chat Completions
build/chat responses gpt-4.1 'Why is the sky blue?'  # OpenAI Responses
build/chat llama local-model 'Why is the sky blue?'  # llama.cpp
```

The OpenAI modes read `OPENAI_API_KEY`. The llama.cpp mode connects to `http://127.0.0.1:8080/v1` and reads `LLAMA_API_KEY` if set. `AGENT_BASE_URL` changes the server. Only point it at one you trust, because it receives your key and your conversation.

## Use it in your project

Add `agent/` to your Blood workspace and declare `Dep { name: "agent" }`. For SQLite, HTTP and Calendar support, also add `native/` and `Dep { name: "agent_native", allow_ffi: true }`. [This package file](examples/package.blood) shows both.

For an application:

1. Choose storage: `agent.Store.Memory`, or `agent_native.SqliteDriver` with `agent_native.Sqlite(path)`.
2. Start a run with `submit`, then call `drive` until it finishes or needs input.
3. Check on it with `agent.status(id)`.

To manage several agents, use `agent.Host` and call `host.poll` from your event loop. There's no background worker, so runs only move forward when you call it.

To use another model, implement [`agent.Model`](agent/contracts.blood). Keep `ModelConfig.route` stable and free of secrets, and change the agent ID or tool version when behavior changes.

> [!IMPORTANT]
> Back up your database before upgrading. New runs that carry earlier conversation history can't be read by older builds. See [storage compatibility](PORT.md#operational-boundaries).

## Repository

| Directory | Contents |
|---|---|
| [`agent/`](agent) | The engine, scheduling, memory, MCP and model formats. No FFI or Rust dependencies |
| [`native/`](native) | SQLite, HTTP and Calendar adapters |
| [`examples/`](examples) | Calculator, workflow, chat and an MCP test |
| [`tests/`](tests) | Recovery, provider and upgrade tests |
| [`benchmarks/`](benchmarks/borrowed.md) | Comparisons with the Rust original |
| [`lab/`](lab/README.md) | A separate experiment with its own database format |

## Development

```sh
make all                         # check, lint, test, build and integration tests
make integration                 # only the examples, recovery and HTTP tests
./bloodw test -k 'interrupted'   # tests matching a name
./bloodw test --engine native --asan
./bloodw map --sig 'agent.*'     # list the API
```

The tests run locally with temporary files and dummy credentials.

If you write tools or model adapters, also read [tool arguments and borrowed requests](docs/tool-arguments.md).

## License

[MIT](LICENSE)
