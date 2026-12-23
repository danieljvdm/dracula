# Behavior and limits

What to know before you rely on Dracula. It is experimental, and no release has been published.

## Running

- The host advances runs only when you call it. `drive`, `resume` and `poll` advance one run at a time. `resume_all` and `drive_all` advance many together on the calling thread, and return when every one has settled or needs an outside answer. Use one writer and one driver per store. There is no background supervisor or lease failover.
- Under `resume_all` and `drive_all`, a call whose layer [defers](tool-arguments.md#calls-that-wait-without-a-thread) holds no thread while it waits. Any other call that isn't local holds a thread, and usually a second one for its deadline. All the runs of one call stay in memory until it returns, so pass very large sets in parts.
- Authorization, memory lookups, tool validation, progress events and saves run on the calling thread, so a slow one holds up every run of that `resume_all` or `drive_all`.
- At most 64 threads can be in `resume_all` or `drive_all` at once.
- Steering and cancellation take effect between drive calls, never during one.
- Store errors are not retried. After one, load the run again from its last checkpoint.
- Progress events are delivered synchronously, so use a fast sink.

## Storage

- A run is stored in three parts. Acceptance writes the binding, input and request key once. History goes to an append-only stream, one entry at a time, which the root runs of a conversation share. Only a small JSON checkpoint is rewritten as the run advances. It holds the phase, usage, current tool batch and attached children, whose own histories have separate streams.
- A new run points at the earlier entries it starts from instead of copying them. Discovery, automations and the check for a busy conversation read only runs with work left.
- The SQLite format is version 3, recorded in `user_version`. A database in any other format is refused without being changed, and there is no migration.
- Data is stored in plain text. Use a trusted local filesystem and protect the database, WAL and lock files together.

## Tool calls and recovery

- Calls in a parallel segment run in bounded groups, and each group records its outcomes together once every member returns. Sequential calls and child agents never overlap with other calls, and children run one at a time.
- A crash can leave several calls started without a result. Only `ReadOnly` and `Idempotent` calls repeat automatically, and `Idempotent` relies on the external system to deduplicate the key it is given. A call that fails with `ToolError.Rejected` did nothing, so the model just sees an error. An uncertain `Never` call needs someone to say what happened, even after cancellation.

## Deadlines and budgets

- Layers that declare `is_local` run inline, and a late result is rejected when they return. For the rest, `Deadline.Timer` relies on cooperative Blood tasks and transport timeouts, so a handler that blocks can outlive its deadline. A deferred call is given up at its deadline, whether or not the outside work stops.
- Waiting for an approval or an answer uses no active time. A crash keeps the time that was reserved, and usage a provider never reported cannot be recovered.

## Models

- A streamed response is buffered, and its events are delivered after the request finishes. The wire limit is eight times the configured response size, up to 64 MiB.
- Model requests reuse idle connections. If the server has closed one, libcurl sends that request again on a new connection.
- With `agent_native.CurlTogether`, every open request holds a connection, so the process needs that many file descriptors. macOS allows 256 by default. HTTPS requests to one server share an HTTP/2 connection when the server offers it. That sharing has not been tested.
- Live provider compatibility, billing and throughput have not been tested.

## Schemas

- [The validator](../agent/schema.blood) accepts primitive types, enums, constants, object properties, array items, bounds and common combinators. Anything else, including references and patterns, fails registration.
- Numbers are compared as floating point. Member order and number spelling affect whether two JSON values are equal.
- Set an output schema if an answer of the wrong shape must not count as success.

## Context and memory

- Compaction estimates tokens from encoded bytes. It does not calibrate against reported usage, retry after a context overflow or fall back to another summary. A bad summary fails the run.
- Automatic recall comes from the `Memory` layer the root provides. `Memory.Stored` adds the opening sentences of approved sources from the active store, and `Memory.None` recalls nothing. Use `MemoryPolicy.retrieve` with a vector for ranked retrieval.
- If recall fails, the drive stops before calling the model and the run stays resumable.

## Automations, MCP and Google Calendar

- Occurrence numbers start at 1 for each automation.
- MCP starts a new process for every call and reads one page of the catalog. Give it an explicit trusted command and restrict its environment. Change the server identity when its deployment or permissions change. Its tools need approval by default, and writes are never retried automatically.
- Google Calendar needs an access token from you. Its requests never reuse a connection, so a write is never sent twice. It has been tested only against fixtures.
