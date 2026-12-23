// Pooled Blood wasm32 + JSPI shim for the Dracula Coding Agent.
// Sync DO SQLite (format v3 append-only store) + only 2 JSPI host imports:
// `dracula_model_fetch` (LLM streaming) and `dracula_http_get` (public GitHub API/raw reads).
// All coding tools, virtual Git workspace, unified diffs, and GFM Markdown live in Blood Wasm.

const enc = new TextEncoder();
const dec = new TextDecoder();
const POOL_MAX = 16;
const MEMORY_MAX = 24 * 1024 * 1024;
const MAX_SAFE_SQL_INT = Number.MAX_SAFE_INTEGER;
const STALE = Symbol("dracula.stale");

export interface CodingHostCallbacks {
  readonly storage: DurableObjectStorage;
  readonly now: () => number;
  readonly monoNs: () => number;
  readonly onProgress?: (runId: string, event: unknown) => void;
  readonly modelFetch: (req: {
    readonly url: string;
    readonly body: Uint8Array;
    readonly timeoutMs: number;
    readonly maxBytes: number;
  }) => Promise<string | Uint8Array>;
  readonly httpGet: (req: { readonly url: string; readonly maxBytes: number }) => Promise<string>;
}

export interface StorageStats {
  readonly databaseSize: number;
  readonly records: number;
  readonly openRecords: number;
  readonly entries: number;
  readonly totalRows: number;
}

export class DraculaInvokeError extends Error {
  readonly dracula: Record<string, unknown>;
  constructor(op: string, json: string, parsed: Record<string, unknown>) {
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

interface InstanceCtx {
  host: CodingHostCallbacks | null;
  pending: Uint8Array | null;
  reply: [boolean, string] | null;
}

interface PooledInstance {
  readonly exports: BloodWasmExports;
  readonly ctx: InstanceCtx;
  readonly call: (opPtr: number, opLen: number, bodyPtr: number, bodyLen: number) => Promise<number>;
}

interface WebAssemblyJspiApi {
  readonly Suspending: new <T extends (...args: never[]) => Promise<unknown>>(fn: T) => WebAssembly.ImportValue;
  readonly promising: <T extends (...args: never[]) => unknown>(
    fn: T,
  ) => (...args: Parameters<T>) => Promise<ReturnType<T>>;
}

export interface CodingRuntime {
  <T = unknown>(host: CodingHostCallbacks, op: string, payload?: unknown): Promise<T>;
  stats(): { readonly pooled: number; readonly memory: readonly number[] };
}

export function initSchema(storage: DurableObjectStorage): void {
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

export function readStorageStats(storage: DurableObjectStorage): StorageStats {
  const records = Number(storage.sql.exec("SELECT COUNT(*) FROM agent_records").raw().next().value?.[0] ?? 0);
  const openRecords = Number(
    storage.sql.exec("SELECT COUNT(*) FROM agent_records WHERE done = 0").raw().next().value?.[0] ?? 0,
  );
  const entries = Number(storage.sql.exec("SELECT COUNT(*) FROM agent_entries").raw().next().value?.[0] ?? 0);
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
    return unsigned > BigInt(MAX_SAFE_SQL_INT) ? MAX_SAFE_SQL_INT : Number(unsigned);
  }
  const n = Number(value);
  return !Number.isFinite(n) || n < 0 ? 0 : Math.min(Math.trunc(n), MAX_SAFE_SQL_INT);
}

function writeBytes(ex: BloodWasmExports, bytes: Uint8Array): [number, number, number] {
  if (bytes.length === 0) return [0, 0, 0];
  const ptr = ex.blood_alloc(bytes.length, 16) >>> 0;
  if (!ptr) throw new Error("dracula: blood_alloc failed");
  new Uint8Array(ex.memory.buffer, ptr, bytes.length).set(bytes);
  return [ptr, bytes.length, bytes.length];
}

function trapMessage(ex: BloodWasmExports): string {
  try {
    const p = (ex.__blood_last_trap_ptr?.() ?? 0) >>> 0;
    const buf = ex.memory.buffer;
    if (!p || p + 16 > buf.byteLength) return "";
    const v = new DataView(buf, p, 16);
    const kind = v.getUint32(0, true);
    const expr = v.getUint32(4, true);
    const fnPtr = v.getUint32(8, true);
    const fnLen = v.getUint32(12, true);
    const fn = fnLen > 0 && fnPtr + fnLen <= buf.byteLength
      ? dec.decode(new Uint8Array(buf, fnPtr, fnLen))
      : `#${fnPtr}`;
    return ` (Blood trap kind ${kind}, expr ${expr}, in ${fn})`;
  } catch {
    return "";
  }
}

export function createCodingRuntime(wasmModule: WebAssembly.Module): CodingRuntime {
  const pool: PooledInstance[] = [];
  const { Suspending, promising } = WebAssembly as unknown as WebAssemblyJspiApi;

  function instantiate(): PooledInstance {
    const ctx: InstanceCtx = { host: null, pending: null, reply: null };
    let exportsRef: BloodWasmExports | null = null;
    const getEx = () => {
      if (!exportsRef) throw new Error("dracula: wasm uninitialized");
      return exportsRef;
    };
    const getHost = () => {
      if (!ctx.host) throw new Error("dracula: missing host");
      return ctx.host;
    };
    const mem = () => new Uint8Array(getEx().memory.buffer);
    const view = (p: number, n: number) => new Uint8Array(getEx().memory.buffer, p >>> 0, n >>> 0);
    const text = (p: number, n: number) => (n >>> 0 ? dec.decode(view(p, n)) : "");
    const hold = (s: string | Uint8Array): number => {
      ctx.pending = typeof s === "string" ? enc.encode(s) : s;
      return ctx.pending.length;
    };

    const imports: WebAssembly.Imports = {
      env: {
        dracula_pending: () => (ctx.pending ? ctx.pending.length : 0),
        dracula_take: (p: number, n: number) => {
          if (!ctx.pending) return 0;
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
            const row = getHost()
              .storage.sql.exec(
                "SELECT collection, id, bucket, revision, done, body FROM agent_records WHERE collection = ? AND id = ?",
                text(cp, cn),
                text(ip, inLen),
              )
              .raw()
              .next().value;
            if (!row) return -1;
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
          } catch (err) {
            hold(err instanceof Error ? err.message : String(err));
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
          } catch (err) {
            hold(err instanceof Error ? err.message : String(err));
            return -2;
          }
        },
        dracula_store_entries: (sp: number, sn: number, start: bigint, end: bigint) => {
          try {
            const lo = clampSqlInt(start);
            const hi = clampSqlInt(end);
            const out: string[] = [];
            if (hi > lo) {
              const cur = getHost().storage.sql.exec(
                "SELECT body FROM agent_entries WHERE stream = ? AND seq >= ? AND seq < ? ORDER BY seq ASC",
                text(sp, sn),
                lo,
                hi,
              );
              for (const row of cur.raw()) out.push(String(row[0]));
            }
            return hold(JSON.stringify(out));
          } catch (err) {
            hold(err instanceof Error ? err.message : String(err));
            return -2;
          }
        },
        dracula_store_newest: (sp: number, sn: number, bytes: bigint) => {
          try {
            let room = clampSqlInt(bytes);
            let start = 0;
            let end = 0;
            const cur = getHost().storage.sql.exec(
              "SELECT seq, length(CAST(body AS BLOB)) FROM agent_entries WHERE stream = ? ORDER BY seq DESC",
              text(sp, sn),
            );
            for (const row of cur.raw()) {
              const seq = Number(row[0]);
              const bodyBytes = Number(row[1]);
              const need = bodyBytes + (end !== 0 ? 1 : 0);
              if (end === 0) {
                start = seq + 1;
                end = seq + 1;
              }
              if (need > room) break;
              room -= need;
              start = seq;
            }
            return hold(JSON.stringify({ start, end }));
          } catch (err) {
            hold(err instanceof Error ? err.message : String(err));
            return -2;
          }
        },
        dracula_store_commit: (tp: number, tn: number) => {
          try {
            const tx = JSON.parse(text(tp, tn)) as {
              writes?: Array<{
                record: {
                  collection: string;
                  id: string;
                  group: string;
                  revision: number;
                  done: boolean;
                  data: string;
                };
                expected: number | null;
              }>;
              entries?: Array<{ stream: string; at: number; data: string }>;
            };
            const storage = getHost().storage;
            const sql = storage.sql;
            storage.transactionSync(() => {
              const seen = new Set<string>();
              for (const w of tx.writes ?? []) {
                const rec = w.record;
                const key = `${rec.collection}\0${rec.id}`;
                if (seen.has(key)) throw STALE;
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
                  if (!existing || Number(existing[0]) !== Number(w.expected)) throw STALE;
                  if (rec.collection === "runs" && String(existing[1]) !== rec.group) throw STALE;
                  sql.exec(
                    "UPDATE agent_records SET bucket = ?, revision = ?, done = ?, body = ? WHERE collection = ? AND id = ? AND revision = ?",
                    rec.group,
                    rec.revision,
                    doneInt,
                    rec.data,
                    rec.collection,
                    rec.id,
                    w.expected,
                  );
                } else {
                  if (existing) throw STALE;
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
              for (const e of tx.entries ?? []) {
                const nextRow = sql
                  .exec("SELECT COALESCE(MAX(seq) + 1, 0) FROM agent_entries WHERE stream = ?", e.stream)
                  .raw()
                  .next().value;
                if (Number(e.at) !== (nextRow ? Number(nextRow[0]) : 0)) throw STALE;
                sql.exec(
                  "INSERT INTO agent_entries (stream, seq, body) VALUES (?, ?, ?)",
                  e.stream,
                  Number(e.at),
                  e.data,
                );
              }
            });
            return 0;
          } catch (err) {
            if (err === STALE) return -3;
            hold(err instanceof Error ? err.message : String(err));
            return -2;
          }
        },
        dracula_clock_wall_ms: () => BigInt(Math.max(0, Math.trunc(getHost().now()))),
        dracula_clock_mono_ns: () => BigInt(Math.max(0, Math.trunc(getHost().monoNs()))),
        dracula_random_bytes: (p: number, n: number) => {
          try {
            if (n >>> 0 > 0) crypto.getRandomValues(view(p, n >>> 0));
            return 0;
          } catch (err) {
            hold(err instanceof Error ? err.message : String(err));
            return -2;
          }
        },
        dracula_progress_emit: (rp: number, rn: number, ep: number, en: number) => {
          try {
            getHost().onProgress?.(text(rp, rn), JSON.parse(text(ep, en)));
          } catch {}
        },
        dracula_model_fetch: new Suspending(
          async (up: number, un: number, bp: number, bn: number, timeoutMs: bigint, maxBytes: bigint) => {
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
            } catch (err) {
              hold(err instanceof Error ? err.message : String(err));
              return -2;
            }
          },
        ),
        dracula_http_get: new Suspending(async (up: number, un: number, maxBytes: bigint) => {
          try {
            const url = text(up, un);
            const body = await getHost().httpGet({ url, maxBytes: Number(maxBytes) });
            const bytes = enc.encode(body);
            if (bytes.length > Number(maxBytes)) {
              hold("http response exceeded byte cap");
              return -2;
            }
            return hold(bytes);
          } catch (err) {
            hold(err instanceof Error ? err.message : String(err));
            return -2;
          }
        }),
      },
    };

    const inst = new WebAssembly.Instance(wasmModule, imports);
    const exports = inst.exports as unknown as BloodWasmExports;
    exportsRef = exports;
    exports.__wasm_call_ctors?.();
    return { exports, ctx, call: promising(exports.dracula_call) };
  }

  const invoke = async <T = unknown>(host: CodingHostCallbacks, op: string, payload: unknown = {}): Promise<T> => {
    const it = pool.pop() ?? instantiate();
    const ex = it.exports;
    it.ctx.host = host;
    it.ctx.pending = null;
    it.ctx.reply = null;
    let ok = false;

    try {
      const [opPtr, opSize, opUsed] = writeBytes(ex, enc.encode(op));
      const [bodyPtr, bodySize, bodyUsed] = writeBytes(ex, enc.encode(JSON.stringify(payload)));
      await it.call(opPtr, opUsed, bodyPtr, bodyUsed);
      if (opPtr) ex.blood_free(opPtr, opSize);
      if (bodyPtr) ex.blood_free(bodyPtr, bodySize);
      ok = it.ctx.reply !== null;
    } catch (err) {
      const msg = `dracula: ${op} trapped: ${err instanceof Error ? err.message : String(err)}${trapMessage(ex)}`;
      it.ctx.host = null;
      it.ctx.pending = null;
      it.ctx.reply = null;
      throw new Error(msg);
    }

    const reply = it.ctx.reply as [boolean, string] | null;
    it.ctx.host = null;
    it.ctx.pending = null;
    it.ctx.reply = null;
    if (ok && pool.length < POOL_MAX && ex.memory.buffer.byteLength <= MEMORY_MAX) {
      pool.push(it);
    }
    if (!reply) throw new Error(`dracula: ${op} returned without reply`);
    const [succeeded, json] = reply;
    const parsed = JSON.parse(json) as unknown;
    if (!succeeded) throw new DraculaInvokeError(op, json, parsed as Record<string, unknown>);
    return parsed as T;
  };

  const runtime = invoke as CodingRuntime;
  runtime.stats = () => ({ pooled: pool.length, memory: pool.map((it) => it.exports.memory.buffer.byteLength) });
  return runtime;
}
