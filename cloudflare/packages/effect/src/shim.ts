// Pooled Blood wasm32 + JSPI host for Dracula (format v3 append-only DO SQLite store).
// - Synchronous DO SQLite reads, scans (done=0 partial index), append-only stream entries,
//   and atomic `transactionSync` CAS commits need no JSPI.
// - Async Worker I/O (model bridge calls, host tool execution) suspends via WebAssembly.Suspending.
// - Wasm instances are pooled statelessly across calls and dropped on traps or excessive memory growth.

const enc = new TextEncoder();
const dec = new TextDecoder();
const POOL_MAX = 16;
const MEMORY_MAX = 16 * 1024 * 1024;
const MAX_SAFE_SQL_INT = Number.MAX_SAFE_INTEGER;
const STALE = Symbol("dracula.stale");

export type DraculaSqlValue = ArrayBuffer | string | number | null;

export interface DraculaSqlCursor<T = Record<string, DraculaSqlValue>> {
  toArray(): T[];
  raw(): IterableIterator<DraculaSqlValue[]>;
}

export interface DraculaSqlExecutor {
  exec<T extends Record<string, DraculaSqlValue> = Record<string, DraculaSqlValue>>(
    query: string,
    ...bindings: unknown[]
  ): DraculaSqlCursor<T>;
  readonly databaseSize: number;
}

export interface DraculaSqlStorage {
  readonly sql: DraculaSqlExecutor;
  transactionSync<T>(closure: () => T): T;
}

export const DRACULA_CAP_HOOKS = 1;
export const DRACULA_CAP_AUTHORIZER = 2;
export const DRACULA_CAP_MEMORY = 4;
export const DRACULA_CAP_COMPACTION = 8;

export interface DraculaLayerCallRequest {
  readonly service: string;
  readonly op: string;
  readonly payload: unknown;
}

export interface DraculaHostCallbacks {
  readonly storage: DraculaSqlStorage;
  readonly now: () => number;
  readonly monoNs: () => number;
  readonly onProgress?: (runId: string, event: unknown) => void;
  readonly modelFetch: (req: {
    readonly url: string;
    readonly body: Uint8Array;
    readonly timeoutMs: number;
    readonly maxBytes: number;
  }) => Promise<string | Uint8Array>;
  readonly toolExec?: (req: DraculaToolExecRequest) => Promise<DraculaToolExecResponse>;
  readonly httpGet?: (req: { readonly url: string; readonly maxBytes: number }) => Promise<string>;
  readonly hostCaps?: () => number;
  readonly layerCall?: (req: DraculaLayerCallRequest) => Promise<unknown>;
}

export interface DraculaToolExecRequest {
  readonly run_id: string;
  readonly call_id: string;
  readonly name: string;
  readonly version: string;
  readonly idempotency_key: string;
  readonly arguments: Record<string, unknown>;
  readonly timeout_ms: number;
  readonly max_output_bytes: number;
  readonly traceparent?: string | null;
}

export type DraculaToolExecResponse =
  | { readonly kind: "complete"; readonly value: unknown }
  | { readonly kind: "failed"; readonly value: unknown }
  | { readonly kind: "rejected"; readonly reason: string }
  | { readonly kind: "wait_until"; readonly at_ms: number }
  | { readonly kind: "wait_input"; readonly prompt: string }
  | {
      readonly kind: "wait_signal";
      readonly signal_name: string;
      readonly signal_key: string;
      readonly deadline_ms?: number | null;
    };

export interface DraculaStorageStats {
  readonly databaseSize: number;
  readonly records: number;
  readonly openRecords: number;
  readonly entries: number;
  readonly totalRows: number;
}

export interface DraculaErrorShape {
  readonly Agent?: Record<string, unknown>;
  readonly Store?: Record<string, unknown>;
}

export class DraculaInvokeError extends Error {
  readonly dracula: DraculaErrorShape;

  constructor(op: string, json: string, parsed: DraculaErrorShape) {
    super(`Dracula error (${op}): ${json}`);
    this.name = "DraculaInvokeError";
    this.dracula = parsed;
  }
}

interface BloodWasmExports {
  readonly memory: WebAssembly.Memory;
  readonly blood_alloc: (size: number, align: number) => number;
  readonly blood_free: (ptr: number, size: number) => void;
  readonly dracula_call: (opPtr: number, opLen: number, bodyPtr: number, bodyLen: number) => number;
  readonly __wasm_call_ctors?: () => void;
  readonly __blood_last_trap_ptr?: () => number;
}

interface InstanceContext {
  host: DraculaHostCallbacks | null;
  pending: Uint8Array | null;
  reply: [boolean, string] | null;
}

interface PooledInstance {
  readonly inst: WebAssembly.Instance;
  readonly exports: BloodWasmExports;
  readonly ctx: InstanceContext;
  readonly call: (
    opPtr: number,
    opLen: number,
    bodyPtr: number,
    bodyLen: number,
  ) => Promise<number>;
}

interface WireWrite {
  readonly record: {
    readonly collection: string;
    readonly id: string;
    readonly group: string;
    readonly revision: number;
    readonly done: boolean;
    readonly data: string;
  };
  readonly expected: number | null;
}

interface WireEntry {
  readonly stream: string;
  readonly at: number;
  readonly data: string;
}

interface WireTransaction {
  readonly writes?: readonly WireWrite[];
  readonly entries?: readonly WireEntry[];
}

export interface DraculaRuntime {
  <T = unknown>(host: DraculaHostCallbacks, op: string, payload?: unknown): Promise<T>;
  stats(): { readonly pooled: number; readonly memory: readonly number[] };
}

interface WebAssemblyJspiApi {
  readonly Suspending: new <T extends (...args: never[]) => Promise<unknown>>(
    fn: T,
  ) => WebAssembly.ImportValue;
  readonly promising: <T extends (...args: never[]) => unknown>(
    fn: T,
  ) => (...args: Parameters<T>) => Promise<ReturnType<T>>;
}

function jspiApi(): WebAssemblyJspiApi {
  return WebAssembly as unknown as WebAssemblyJspiApi;
}

export function initDraculaSchema(storage: DraculaSqlStorage): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS agent_records (
      collection TEXT NOT NULL,
      id TEXT NOT NULL,
      bucket TEXT NOT NULL,
      revision INTEGER NOT NULL,
      done INTEGER NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (collection, id)
    )
  `);
  storage.sql.exec(
    "CREATE INDEX IF NOT EXISTS agent_open ON agent_records (collection, bucket) WHERE done = 0",
  );
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS agent_entries (
      stream TEXT NOT NULL,
      seq INTEGER NOT NULL,
      body TEXT NOT NULL,
      PRIMARY KEY (stream, seq)
    ) WITHOUT ROWID
  `);
}

export function readDraculaStorageStats(storage: DraculaSqlStorage): DraculaStorageStats {
  const records = Number(
    storage.sql.exec("SELECT COUNT(*) FROM agent_records").raw().next().value?.[0] ?? 0,
  );
  const openRecords = Number(
    storage.sql.exec("SELECT COUNT(*) FROM agent_records WHERE done = 0").raw().next().value?.[0] ??
      0,
  );
  const entries = Number(
    storage.sql.exec("SELECT COUNT(*) FROM agent_entries").raw().next().value?.[0] ?? 0,
  );
  return {
    databaseSize: storage.sql.databaseSize,
    records,
    openRecords,
    entries,
    totalRows: records + entries,
  };
}

function clampSqlInt(value: bigint | number): number {
  if (typeof value === "bigint") {
    const unsigned = BigInt.asUintN(64, value);
    if (unsigned > BigInt(MAX_SAFE_SQL_INT)) {
      return MAX_SAFE_SQL_INT;
    }
    return Number(unsigned);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) {
    return 0;
  }
  return Math.min(Math.trunc(n), MAX_SAFE_SQL_INT);
}

function writeBytes(exports: BloodWasmExports, bytes: Uint8Array): [number, number, number] {
  if (bytes.length === 0) {
    return [0, 0, 0];
  }
  const ptr = exports.blood_alloc(bytes.length, 16) >>> 0;
  if (!ptr) {
    throw new Error("dracula: blood_alloc failed");
  }
  new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
  return [ptr, bytes.length, bytes.length];
}

function trapMessage(exports: BloodWasmExports): string {
  try {
    const p = (exports.__blood_last_trap_ptr?.() ?? 0) >>> 0;
    const buf = exports.memory.buffer;
    if (!p || p + 16 > buf.byteLength) {
      return "";
    }
    const v = new DataView(buf, p, 16);
    const kind = v.getUint32(0, true);
    const expr = v.getUint32(4, true);
    const fnPtr = v.getUint32(8, true);
    const fnLen = v.getUint32(12, true);
    const fn =
      fnLen > 0 && fnPtr + fnLen <= buf.byteLength
        ? dec.decode(new Uint8Array(buf, fnPtr, fnLen))
        : `#${fnPtr}`;
    return ` (Blood trap kind ${kind}, expr ${expr}, in ${fn})`;
  } catch {
    return "";
  }
}

export function createDraculaRuntime(
  wasmModule: WebAssembly.Module,
  options: { readonly pool?: boolean } = {},
): DraculaRuntime {
  const pool: PooledInstance[] = [];
  const reuse = options.pool !== false;
  const { Suspending, promising } = jspiApi();

  function instantiate(): PooledInstance {
    const ctx: InstanceContext = { host: null, pending: null, reply: null };
    let exportsRef: BloodWasmExports | null = null;

    const getExports = (): BloodWasmExports => {
      if (!exportsRef) {
        throw new Error("dracula: wasm instance not initialized");
      }
      return exportsRef;
    };
    const getHost = (): DraculaHostCallbacks => {
      if (!ctx.host) {
        throw new Error("dracula: missing active host callbacks");
      }
      return ctx.host;
    };

    const mem = () => new Uint8Array(getExports().memory.buffer);
    const view = (p: number, n: number) =>
      new Uint8Array(getExports().memory.buffer, p >>> 0, n >>> 0);
    const text = (p: number, n: number) => (n >>> 0 ? dec.decode(view(p, n)) : "");
    const hold = (s: string | Uint8Array): number => {
      ctx.pending = typeof s === "string" ? enc.encode(s) : s;
      return ctx.pending.length;
    };

    const imports: WebAssembly.Imports = {
      env: {
        dracula_pending: () => (ctx.pending ? ctx.pending.length : 0),

        dracula_take: (p: number, n: number) => {
          if (!ctx.pending) {
            return 0;
          }
          const len = Math.min(n >>> 0, ctx.pending.length);
          mem().set(ctx.pending.subarray(0, len), p >>> 0);
          ctx.pending = null;
          return len;
        },

        dracula_reply: (ok: number, p: number, n: number) => {
          ctx.reply = [ok === 1, text(p, n)];
        },

        dracula_store_read: (cp: number, cn: number, ip: number, inLen: number) => {
          try {
            const sql = getHost().storage.sql;
            const row = sql
              .exec(
                "SELECT collection, id, bucket, revision, done, body FROM agent_records WHERE collection = ? AND id = ?",
                text(cp, cn),
                text(ip, inLen),
              )
              .raw()
              .next().value;
            if (!row) {
              return -1;
            }
            return hold(
              JSON.stringify({
                collection: row[0],
                id: row[1],
                group: row[2],
                revision: Number(row[3]),
                done: Number(row[4]) !== 0,
                data: row[5],
              }),
            );
          } catch (error) {
            hold(error instanceof Error ? error.message : String(error));
            return -2;
          }
        },

        dracula_store_scan: (cp: number, cn: number, gp: number, gn: number, hasGroup: number) => {
          try {
            const sql = getHost().storage.sql;
            const collection = text(cp, cn);
            const cur =
              hasGroup >>> 0 !== 0
                ? sql.exec(
                    "SELECT collection, id, bucket, revision, done, body FROM agent_records WHERE collection = ? AND bucket = ? AND done = 0 ORDER BY rowid ASC",
                    collection,
                    text(gp, gn),
                  )
                : sql.exec(
                    "SELECT collection, id, bucket, revision, done, body FROM agent_records WHERE collection = ? AND done = 0 ORDER BY rowid ASC",
                    collection,
                  );
            const rows: Array<Record<string, unknown>> = [];
            for (const row of cur.raw()) {
              rows.push({
                collection: row[0],
                id: row[1],
                group: row[2],
                revision: Number(row[3]),
                done: Number(row[4]) !== 0,
                data: row[5],
              });
            }
            return hold(JSON.stringify(rows));
          } catch (error) {
            hold(error instanceof Error ? error.message : String(error));
            return -2;
          }
        },

        dracula_store_entries: (sp: number, sn: number, start: bigint, end: bigint) => {
          try {
            const sql = getHost().storage.sql;
            const stream = text(sp, sn);
            const lo = clampSqlInt(start);
            const hi = clampSqlInt(end);
            const out: string[] = [];
            if (hi > lo) {
              const cur = sql.exec(
                "SELECT body FROM agent_entries WHERE stream = ? AND seq >= ? AND seq < ? ORDER BY seq ASC",
                stream,
                lo,
                hi,
              );
              for (const row of cur.raw()) {
                out.push(String(row[0]));
              }
            }
            return hold(JSON.stringify(out));
          } catch (error) {
            hold(error instanceof Error ? error.message : String(error));
            return -2;
          }
        },

        dracula_store_newest: (sp: number, sn: number, bytes: bigint) => {
          try {
            const sql = getHost().storage.sql;
            const stream = text(sp, sn);
            let room = clampSqlInt(bytes);
            let start = 0;
            let end = 0;
            const cur = sql.exec(
              "SELECT seq, length(CAST(body AS BLOB)) FROM agent_entries WHERE stream = ? ORDER BY seq DESC",
              stream,
            );
            for (const row of cur.raw()) {
              const seq = Number(row[0]);
              const bodyBytes = Number(row[1]);
              const need = bodyBytes + (end !== 0 ? 1 : 0);
              if (end === 0) {
                start = seq + 1;
                end = seq + 1;
              }
              if (need > room) {
                break;
              }
              room -= need;
              start = seq;
            }
            return hold(JSON.stringify({ start, end }));
          } catch (error) {
            hold(error instanceof Error ? error.message : String(error));
            return -2;
          }
        },

        dracula_store_commit: (tp: number, tn: number) => {
          try {
            const tx = JSON.parse(text(tp, tn)) as WireTransaction;
            const writes = Array.isArray(tx.writes) ? tx.writes : [];
            const entries = Array.isArray(tx.entries) ? tx.entries : [];
            const storage = getHost().storage;
            const sql = storage.sql;

            storage.transactionSync(() => {
              const seen = new Set<string>();
              for (const w of writes) {
                const rec = w.record;
                const key = `${rec.collection}\0${rec.id}`;
                if (seen.has(key)) {
                  throw STALE;
                }
                seen.add(key);

                const doneInt = rec.done ? 1 : 0;
                const existing = sql
                  .exec(
                    "SELECT revision, bucket, done FROM agent_records WHERE collection = ? AND id = ?",
                    rec.collection,
                    rec.id,
                  )
                  .raw()
                  .next().value;

                if (w.expected !== null && w.expected !== undefined) {
                  if (!existing || Number(existing[0]) !== Number(w.expected)) {
                    throw STALE;
                  }
                  if (rec.collection === "runs" && String(existing[1]) !== rec.group) {
                    throw STALE;
                  }
                  if (rec.collection === "runs") {
                    sql.exec(
                      "UPDATE agent_records SET revision = ?, body = ? WHERE collection = ? AND id = ? AND bucket = ? AND revision = ?",
                      rec.revision,
                      rec.data,
                      rec.collection,
                      rec.id,
                      rec.group,
                      w.expected,
                    );
                  } else {
                    sql.exec(
                      "UPDATE agent_records SET bucket = ?, revision = ?, body = ? WHERE collection = ? AND id = ? AND revision = ?",
                      rec.group,
                      rec.revision,
                      rec.data,
                      rec.collection,
                      rec.id,
                      w.expected,
                    );
                  }
                  if (Number(existing[2]) !== doneInt) {
                    sql.exec(
                      "UPDATE agent_records SET done = ? WHERE collection = ? AND id = ?",
                      doneInt,
                      rec.collection,
                      rec.id,
                    );
                  }
                } else {
                  if (existing) {
                    throw STALE;
                  }
                  sql.exec(
                    "INSERT INTO agent_records (collection, id, bucket, revision, done, body) VALUES (?, ?, ?, ?, ?, ?)",
                    rec.collection,
                    rec.id,
                    rec.group,
                    rec.revision,
                    doneInt,
                    rec.data,
                  );
                }
              }

              for (const e of entries) {
                const nextRow = sql
                  .exec(
                    "SELECT COALESCE(MAX(seq) + 1, 0) FROM agent_entries WHERE stream = ?",
                    e.stream,
                  )
                  .raw()
                  .next().value;
                const expectedSeq = nextRow ? Number(nextRow[0]) : 0;
                if (Number(e.at) !== expectedSeq) {
                  throw STALE;
                }
                sql.exec(
                  "INSERT INTO agent_entries (stream, seq, body) VALUES (?, ?, ?)",
                  e.stream,
                  Number(e.at),
                  e.data,
                );
              }
            });
            return 0;
          } catch (error) {
            if (error === STALE) {
              return -3;
            }
            hold(error instanceof Error ? error.message : String(error));
            return -2;
          }
        },

        dracula_clock_wall_ms: () => BigInt(Math.max(0, Math.trunc(getHost().now()))),

        dracula_clock_mono_ns: () => BigInt(Math.max(0, Math.trunc(getHost().monoNs()))),

        dracula_random_bytes: (p: number, n: number) => {
          try {
            const len = n >>> 0;
            if (len > 0) {
              crypto.getRandomValues(view(p, len));
            }
            return 0;
          } catch (error) {
            hold(error instanceof Error ? error.message : String(error));
            return -2;
          }
        },

        dracula_progress_emit: (rp: number, rn: number, ep: number, en: number) => {
          try {
            getHost().onProgress?.(text(rp, rn), JSON.parse(text(ep, en)));
          } catch {
            // Never let progress observers abort a Blood transition.
          }
        },

        dracula_model_fetch: new Suspending(
          async (
            up: number,
            un: number,
            bp: number,
            bn: number,
            timeoutMs: bigint,
            maxBytes: bigint,
          ) => {
            try {
              const url = text(up, un);
              const body = mem().slice(bp >>> 0, (bp >>> 0) + (bn >>> 0));
              const wire = await getHost().modelFetch({
                url,
                body,
                timeoutMs: Number(timeoutMs),
                maxBytes: Number(maxBytes),
              });
              const bytes = typeof wire === "string" ? enc.encode(wire) : wire;
              if (bytes.length > Number(maxBytes)) {
                hold("model response exceeded wire cap");
                return -2;
              }
              return hold(bytes);
            } catch (error) {
              hold(error instanceof Error ? error.message : String(error));
              return -2;
            }
          },
        ),

        dracula_tool_exec: new Suspending(async (rp: number, rn: number) => {
          try {
            const exec = getHost().toolExec;
            if (!exec) {
              hold("dracula: toolExec callback not provided");
              return -2;
            }
            const req = JSON.parse(text(rp, rn)) as DraculaToolExecRequest;
            const resp = await exec(req);
            return hold(JSON.stringify(resp));
          } catch (error) {
            hold(error instanceof Error ? error.message : String(error));
            return -2;
          }
        }),

        dracula_http_get: new Suspending(async (up: number, un: number, maxBytes: bigint) => {
          try {
            const get = getHost().httpGet;
            if (!get) {
              hold("dracula: httpGet callback not provided");
              return -2;
            }
            const body = await get({ url: text(up, un), maxBytes: Number(maxBytes) });
            const bytes = enc.encode(body);
            if (bytes.length > Number(maxBytes)) {
              hold("http response exceeded byte cap");
              return -2;
            }
            return hold(bytes);
          } catch (error) {
            hold(error instanceof Error ? error.message : String(error));
            return -2;
          }
        }),

        dracula_host_caps: () => (getHost().hostCaps?.() ?? 0) >>> 0,

        dracula_layer_call: new Suspending(
          async (sp: number, sn: number, op: number, on: number, rp: number, rn: number) => {
            try {
              const call = getHost().layerCall;
              if (!call) {
                hold("dracula: layerCall callback not provided");
                return -2;
              }
              const service = text(sp, sn);
              const opName = text(op, on);
              const payload = JSON.parse(text(rp, rn)) as unknown;
              const resp = await call({ service, op: opName, payload });
              return hold(JSON.stringify(resp ?? {}));
            } catch (error) {
              hold(error instanceof Error ? error.message : String(error));
              return -2;
            }
          },
        ),
      },
    };

    const inst = new WebAssembly.Instance(wasmModule, imports);
    const exports = inst.exports as unknown as BloodWasmExports;
    exportsRef = exports;
    exports.__wasm_call_ctors?.();
    return {
      inst,
      exports,
      ctx,
      call: promising(exports.dracula_call),
    };
  }

  const invoke = async <T = unknown>(
    host: DraculaHostCallbacks,
    op: string,
    payload: unknown = {},
  ): Promise<T> => {
    const it = pool.pop() ?? instantiate();
    const ex = it.exports;
    const ctx = it.ctx;
    ctx.host = host;
    ctx.pending = null;
    ctx.reply = null;

    let opPtr = 0;
    let opSize = 0;
    let bodyPtr = 0;
    let bodySize = 0;
    let ok = false;

    try {
      const opBytes = enc.encode(op);
      const bodyBytes = enc.encode(JSON.stringify(payload));
      let opUsed = 0;
      let bodyUsed = 0;
      [opPtr, opSize, opUsed] = writeBytes(ex, opBytes);
      [bodyPtr, bodySize, bodyUsed] = writeBytes(ex, bodyBytes);
      await it.call(opPtr, opUsed, bodyPtr, bodyUsed);
      if (opPtr) {
        ex.blood_free(opPtr, opSize);
      }
      if (bodyPtr) {
        ex.blood_free(bodyPtr, bodySize);
      }
      ok = ctx.reply !== null;
    } catch (error) {
      const msg = `dracula: ${op} trapped: ${error instanceof Error ? error.message : String(error)}${trapMessage(ex)}`;
      ctx.host = null;
      ctx.pending = null;
      ctx.reply = null;
      throw new Error(msg);
    }

    const reply = ctx.reply as [boolean, string] | null;
    ctx.host = null;
    ctx.pending = null;
    ctx.reply = null;

    if (ok && reuse && pool.length < POOL_MAX && ex.memory.buffer.byteLength <= MEMORY_MAX) {
      pool.push(it);
    }

    if (!reply) {
      throw new Error(`dracula: ${op} returned without reply`);
    }

    const [succeeded, json] = reply;
    const parsed = JSON.parse(json) as unknown;
    if (!succeeded) {
      throw new DraculaInvokeError(op, json, parsed as DraculaErrorShape);
    }
    return parsed as T;
  };

  const runtime = invoke as DraculaRuntime;
  runtime.stats = () => ({
    pooled: pool.length,
    memory: pool.map((it) => it.exports.memory.buffer.byteLength),
  });
  return runtime;
}
