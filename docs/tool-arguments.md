# Tools, adapters and borrowed requests

`ToolCall.arguments` now holds an `agent.Arguments`. Provider streams validate one complete JSON value after assembling the fragments. Tool authors can construct and read the same type directly.

```blood
let args = agent.arguments(Add { a: 2, b: 3 })?
let call = agent.ToolCall { id: "sum", name: "add", arguments: args }
let input = agent.decode_args<Add>(call.arguments)?
```

- For JSON text use `agent.Arguments.parse(move text)?`. Use `agent.Arguments.null()` for a null argument. For a dynamic tree use `call.arguments.value()?`. The borrowed `raw()` preserves internal whitespace and escapes. `size()` counts encoded bytes, so internal whitespace contributes to byte limits.
- `ModelRequest` borrows its binding, run ID and selected history. `ToolContext` borrows the call, IDs and version. Read them during the callback. To construct a model request in tests, bind the agent and entries to locals, then use `binding: assistant, history: agent.borrow_history(entries)`. Own any data that must outlive the callback.
- `Model` and `Tools` layers may implement `fn is_local() -> bool { true }` when **every** operation, including cleanup, is synchronous, bounded and free of I/O. This skips the timer task and still rejects late results on return. Leave the default for blocking or cancellable handlers.
- `decode_args` and `json` fail with `std.json.Bad`, which `validate` and `execute` may pass on with `?`. Use `agent.ToolError` for everything else. `.Rejected` promises that nothing happened, so the model sees an error and the run goes on. After `.Failed` the outcome is uncertain. A `Model` fails with `agent.ModelError`. The checkpoint records which case it was and leaves out the text.
- `validate` also receives the matching `ToolSpec`. A layer declared `agent.Tools needs { agent.Tools }` handles its own specs and passes the rest to the layer it wraps. `agent.mcp.Client` and `agent_native.GoogleCalendar` both do this, so they need another `Tools` below them. `agent.Tools.None` refuses whatever nobody claimed.
- `agent.Authorizer` decides whether a call may run, for every toolset and child agent at once. `Authorizer.AllowAll` trusts the agent's tool list and approvals. To add a rule, write a layer declared `agent.Authorizer needs { agent.Authorizer }` that refuses some calls and asks the layer below about the rest.
- `agent.status`, `history`, `due`, `automation`, `occurrences` and `Memory.Stored` need only `agent.StoreReader`, which cannot write. Provide `agent.StoreReader.FromStore` next to your store to call them.
- `agent.Deadline` is how the engine waits. `Deadline.Timer`, part of `agent.Defaults`, cancels work that waits too long. `Deadline.Checked` only looks at the clock afterwards, for a host whose own I/O times out.
- `agent.openai.Client(route, key)` needs only `agent.HttpClient`. Provide `agent_native.Curl` on a native host, or your own transport elsewhere. Pass a key of `.None` when the transport adds the credential.
- `agent.openai.body_into(api, request, mut buffer)?` writes a request into reusable `std.bytes.Bytes`. The string-returning `body` remains available.

## Calls that wait without a thread

Under `resume_all` and `drive_all` a `Model` or `Tools` layer can start its work and return at once. This is optional, and existing layers work as before.

1. Answer `true` from `can_defer`. If one call of a parallel batch can't defer, the whole batch blocks a thread.
2. When the request carries a `ticket`, start the work and return `.Later`. The intent checkpoint is already saved. Without a ticket, or when the answer is there at once, answer as usual.
3. When the answer arrives, call `agent.Waits.ready(ticket)` from any thread. For a plain delay call `Waits.ready_at(ticket, at_ns)` up front.
4. Return the answer from `finish` without waiting. The host also calls `finish` when the deadline passes, so release whatever the ticket holds and expect the answer to be thrown away.

A request borrows its data only until `stream` or `execute` returns, so copy what the work still needs. `agent.openai.Client` defers whenever its `HttpClient` can `start` a request, as `agent_native.CurlTogether` can.

These changes affect Blood source only. Saved runs keep their format, and tool arguments remain ordinary JSON values.
