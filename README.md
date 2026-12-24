<div align="center">

# Dracula

**Agents that stop, wait and pick up where they left off. Written in [Blood](https://blood-lang.org/).**

[Examples](examples/) · [Behavior and limits](docs/limits.md) · [Benchmarks](benchmarks/suite/README.md)

</div>

## Give an agent a tool

A refund tool that only runs once a person says yes.

```rust
@derive(Copy, std.Json)
priv struct Refund { order: u64 }

priv layer Shop: agent.Tools {
    fn validate(call: agent.ToolCall, _spec: agent.ToolSpec) fails { std.json.Bad } {
        let _ = agent.decode_args<Refund>(call.arguments)?
    }
    fn execute(ctx: agent.ToolContext) -> agent.ToolOutput fails { std.json.Bad } {
        let refund = agent.decode_args<Refund>(ctx.call.arguments)?
        // Call your payment provider here.
        .Complete(.Str("refunded order ${refund.order}"))
    }
    fn cleanup(_ctx: agent.ToolContext) {}
}

priv fn support(config: agent.ModelConfig) -> agent.Agent fails { std.json.Bad } {
    .{
        id: "support-v1"
        config: config.clone()
        instructions: "Help customers with their orders."
        output_schema: std.json.Value.parse(r#"{"type":"string"}"#)?
        tools: [.{
            name: "refund", version: "1", description: "Refund an order."
            requires_approval: true // a person has to say yes
            retry: .Never           // never silently refund twice
            input_schema: std.json.Value.parse(r#"{"type":"object","properties":{"order":{"type":"integer"}},"required":["order"]}"#)?
        }]
    }
}
```

## Run it

The run stops at the refund. Approve it and the agent carries on.

```rust
pub fn main() fails { agent.Error, agent.StoreError, std.sys.IoError, std.json.Bad } {
    provide { std.sys.Host, std.tasks.PoolTasks, agent.Defaults, agent.Memory.None, agent.Authorizer.AllowAll, Shop,
              agent_native.HttpDriver, agent_native.Curl } {
        let route = agent.openai.Route { api: .Responses, base_url: "https://api.openai.com/v1" }
        let assistant = support(route.config("gpt-6.2-sol"))?

        provide { agent.openai.Client(move route, std.sys.Env.var("OPENAI_API_KEY")) } {
            let chat = agent.Conversation.new("alice")

            // The model asks for a refund, so the run stops here.
            let answer = assistant.run(mut chat, .Str("Please refund order 42")) catch {
                agent.Error.Waiting => {
                    // Ask a human, then carry on where it left off.
                    let .Some(run) = chat.last_run else { return }
                    let call = run.operations[0].call.id.clone()
                    chat.resolve(call, .Approve(true))?
                    assistant.resume(mut chat)?
                }
                _ => ?
            }
            std.sys.Stdio.write_out("${std.json.encode(answer)}\n")?
        }
    }
}
```

Everything a run can touch is in that `provide`. Leave one out, or swap in another, and the compiler checks the rest.

## Survive a restart

Add `agent_native.SqliteDriver` to the outer `provide` block and swap the in-memory conversation for SQLite. The approval can arrive hours later.

```rust
provide { agent_native.Sqlite("support.sqlite") } {
    // The same key finds the same run, even after a restart.
    let id = assistant.submit("alice", "ticket-981", .Str("Refund order 42"), .None)?
    let waiting = assistant.drive(id)? // saved, waiting for approval

    // Hours later, from any process:
    agent.resolve(id, waiting.operations[0].call.id.clone(), .Approve(true))?
    let done = assistant.drive(id)?
}
```

## Run many at once

A run that waits on a model doesn't need its own thread. Add `agent.Waits.Queue` and `agent_native.CurlTogether` after `agent_native.Curl`, and one thread can wait on them all.

```rust
for i in 0..chats.len() { assistant.accept(mut chats[i], .Str(questions[i].clone()))? }
let faults = assistant.resume_all(mut chats)?   // or drive_all(ids) for saved runs
```

The [full example](examples/together/together.blood) asks a local server every question at the same time.

## Test it without a model

Script the model's replies and assert on what happens.

```rust
test "refunds wait for a person" {
    let call = agent.ToolCall { id: "c1", name: "refund", arguments: agent.arguments(Refund { order: 42 })? }
    let replies: Vec<agent.ModelResponse> = [
        .{ reply: .Tools([call]) },
        .{ reply: .Final(.Str("Done")) },
    ]
    let assistant = support(.{ model: "scripted", route: "scripted" })?

    provide { std.sys.Host, std.tasks.PoolTasks, agent.Defaults, agent.Memory.None, agent.Authorizer.AllowAll, Shop,
              agent.Model.Scripted(move replies) } {
        let chat = agent.Conversation.new("alice")
        let _: Option<std.json.Value> = try assistant.run(mut chat, .Str("Refund order 42"))
        assert chat.last_run is .Some(run) && run.operations[0].status is .Approval
        chat.resolve("c1", .Approve(true))?
        assert assistant.resume(mut chat)? == std.json.Value.Str("Done")
    }
}
```

## Also in the box

- **Questions and timers.** A tool can wait for an answer or a deadline, not only an approval.
- **Crash recovery.** If an action that isn't safe to repeat may or may not have happened, Dracula asks instead of guessing.
- **Budgets** for model calls, tool calls, tokens and time.
- **Scheduled runs, child agents, memory and MCP.** Toolsets stack: `provide { Shop, agent.mcp.Client(move server) }`.
- **OpenAI and llama.cpp adapters.** Or implement [`agent.Model`](agent/contracts.blood) yourself.

## Add it to your project

Put `agent/` in your workspace. Add only the adapters your application uses.

| Workspace member | Package | Provides |
| --- | --- | --- |
| `native/http` | `agent_http` | HTTP via libcurl for the OpenAI and llama.cpp adapters, and Google Calendar |
| `native/sqlite` | `agent_sqlite` | Durable storage via SQLite |

If you're upgrading, replace the `native` workspace member and `agent_native` dependency with the entries above. Calls to `agent_native.*` stay the same. An app using both adapters declares both dependencies in `package.blood`.

```rust
Package {
    name: "my_app"
    deps: [
        Dep { name: "agent" }
        Dep { name: "agent_http", allow_ffi: true }
        Dep { name: "agent_sqlite", allow_ffi: true }
    ]
}
```

## Good to know

Dracula is experimental, and Blood is pre-alpha. Live model providers haven't been tested, and saved runs are stored in plain text.

- **Requirements:** Clang and Make on Apple Silicon or Linux. `make demo` fetches Blood and runs the calculator. The full test suite also needs Python 3, SQLite and libcurl development headers, and `otool` on macOS or `readelf` on Linux.
- **Upgrading?** Databases in an older format are refused, and there is no migration. See [storage](docs/limits.md#storage).
- **Writing tools or adapters?** Read [tool arguments and borrowed requests](docs/tool-arguments.md).

[MIT licensed](LICENSE).
