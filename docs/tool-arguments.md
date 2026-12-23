# Tool arguments and borrowed requests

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

These changes affect Blood source. Saved tool arguments remain ordinary JSON values in both supported checkpoint versions. Run `python3 tests/upgrade.py` from the repository root to check approvals in both directions between the previous version and the current Git commit.
