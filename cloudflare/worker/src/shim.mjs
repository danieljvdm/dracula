// Artery-inspired pooled Blood wasm32 + JSPI host for Dracula (format v3 append-only store).
// - Synchronous DO SQLite reads, scans (done=0 partial index), append-only stream entries,
//   and atomic `transactionSync` CAS commits need no JSPI.
// - Async Worker I/O (model fetch, host tool execution) suspends via WebAssembly.Suspending.
// - Instances are pooled statelessly across calls and dropped on traps or excessive memory growth.

const enc = new TextEncoder();
const dec = new TextDecoder();
const POOL_MAX = 16;
const MEMORY_MAX = 16 * 1024 * 1024;
const MAX_SAFE_SQL_INT = Number.MAX_SAFE_INTEGER;
const STALE = Symbol("dracula.stale");

export function initSchema(storage) {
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

export function storageStats(storage) {
  const records = Number(
    storage.sql.exec("SELECT COUNT(*) FROM agent_records").raw().next().value?.[0] ?? 0,
  );
  const openRecords = Number(
    storage.sql.exec("SELECT COUNT(*) FROM agent_records WHERE done = 0").raw().next().value?.[0] ?? 0,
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

function clampSqlInt(value) {
  if (typeof value === "bigint") {
    const u = BigInt.asUintN(64, value);
    if (u > BigInt(MAX_SAFE_SQL_INT)) return MAX_SAFE_SQL_INT;
    return Number(u);
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(Math.trunc(n), MAX_SAFE_SQL_INT);
}

function writeBytes(exports, bytes) {
  if (bytes.length === 0) return [0, 0, 0];
  const ptr = exports.blood_alloc(bytes.length, 16) >>> 0;
  if (!ptr) throw new Error("dracula: blood_alloc failed");
  new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
  return [ptr, bytes.length, bytes.length];
}

function trapMessage(inst) {
  try {
    const p = inst.exports.__blood_last_trap_ptr?.() >>> 0;
    const buf = inst.exports.memory.buffer;
    if (!p || p + 16 > buf.byteLength) return "";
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

export function createDraculaRuntime(wasmModule, options = {}) {
  const pool = [];
  const reuse = options.pool !== false;

  function instantiate() {
    const ctx = { host: null, pending: null, reply: null };
    let inst;

    const mem = () => new Uint8Array(inst.exports.memory.buffer);
    const view = (p, n) => new Uint8Array(inst.exports.memory.buffer, p >>> 0, n >>> 0);
    const text = (p, n) => ((n >>> 0) ? dec.decode(view(p, n)) : "");
    const hold = (s) => {
      ctx.pending = typeof s === "string" ? enc.encode(s) : s;
      return ctx.pending.length;
    };

    const suspending = (fn) => new WebAssembly.Suspending(fn);

    const imports = {
      env: {
        dracula_pending: () => (ctx.pending ? ctx.pending.length : 0),

        dracula_take: (p, n) => {
          if (!ctx.pending) return 0;
          const len = Math.min(n >>> 0, ctx.pending.length);
          mem().set(ctx.pending.subarray(0, len), p >>> 0);
          ctx.pending = null;
          return len;
        },

        dracula_reply: (ok, p, n) => {
          ctx.reply = [ok === 1, text(p, n)];
        },

        dracula_store_read: (cp, cn, ip, in_) => {
          try {
            const sql = ctx.host.storage.sql;
            const row = sql
              .exec(
                "SELECT collection, id, bucket, revision, done, body FROM agent_records WHERE collection = ? AND id = ?",
                text(cp, cn),
                text(ip, in_),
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
          } catch (e) {
            hold(String(e?.message ?? e));
            return -2;
          }
        },

        dracula_store_scan: (cp, cn, gp, gn, hasGroup) => {
          try {
            const sql = ctx.host.storage.sql;
            const collection = text(cp, cn);
            const cur =
              (hasGroup >>> 0) !== 0
                ? sql.exec(
                    "SELECT collection, id, bucket, revision, done, body FROM agent_records WHERE collection = ? AND bucket = ? AND done = 0 ORDER BY rowid ASC",
                    collection,
                    text(gp, gn),
                  )
                : sql.exec(
                    "SELECT collection, id, bucket, revision, done, body FROM agent_records WHERE collection = ? AND done = 0 ORDER BY rowid ASC",
                    collection,
                  );
            const rows = [];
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
          } catch (e) {
            hold(String(e?.message ?? e));
            return -2;
          }
        },

        dracula_store_entries: (sp, sn, start, end) => {
          try {
            const sql = ctx.host.storage.sql;
            const stream = text(sp, sn);
            const lo = clampSqlInt(start);
            const hi = clampSqlInt(end);
            const out = [];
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
          } catch (e) {
            hold(String(e?.message ?? e));
            return -2;
          }
        },

        dracula_store_newest: (sp, sn, bytes) => {
          try {
            const sql = ctx.host.storage.sql;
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
              if (need > room) break;
              room -= need;
              start = seq;
            }
            return hold(JSON.stringify({ start, end }));
          } catch (e) {
            hold(String(e?.message ?? e));
            return -2;
          }
        },

        dracula_store_commit: (tp, tn) => {
          try {
            const tx = JSON.parse(text(tp, tn));
            const writes = Array.isArray(tx.writes) ? tx.writes : [];
            const entries = Array.isArray(tx.entries) ? tx.entries : [];
            const storage = ctx.host.storage;
            const sql = storage.sql;

            storage.transactionSync(() => {
              const seen = new Set();
              for (const w of writes) {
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

              for (const e of entries) {
                const nextRow = sql
                  .exec("SELECT COALESCE(MAX(seq) + 1, 0) FROM agent_entries WHERE stream = ?", e.stream)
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
          } catch (e) {
            if (e === STALE) return -3;
            hold(String(e?.message ?? e));
            return -2;
          }
        },

        dracula_clock_wall_ms: () => BigInt(Math.max(0, Math.trunc(ctx.host.now()))),

        dracula_clock_mono_ns: () => BigInt(Math.max(0, Math.trunc(ctx.host.monoNs()))),

        dracula_random_bytes: (p, n) => {
          try {
            const len = n >>> 0;
            if (len > 0) crypto.getRandomValues(view(p, len));
            return 0;
          } catch (e) {
            hold(String(e?.message ?? e));
            return -2;
          }
        },

        dracula_progress_emit: (rp, rn, ep, en) => {
          try {
            ctx.host.onProgress?.(text(rp, rn), JSON.parse(text(ep, en)));
          } catch {}
        },

        dracula_model_fetch: suspending(async (up, un, bp, bn, timeoutMs, maxBytes) => {
          try {
            const url = text(up, un);
            const body = mem().slice(bp >>> 0, (bp >>> 0) + (bn >>> 0));
            const wire = await ctx.host.modelFetch({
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
          } catch (e) {
            hold(String(e?.message ?? e));
            return -2;
          }
        }),

        dracula_tool_exec: suspending(async (rp, rn) => {
          try {
            const req = JSON.parse(text(rp, rn));
            const resp = await ctx.host.toolExec(req);
            return hold(JSON.stringify(resp));
          } catch (e) {
            hold(String(e?.message ?? e));
            return -2;
          }
        }),
      },
    };

    inst = new WebAssembly.Instance(wasmModule, imports);
    inst.exports.__wasm_call_ctors?.();
    return {
      inst,
      ctx,
      call: WebAssembly.promising(inst.exports.dracula_call),
    };
  }

  async function invoke(host, op, payload = {}) {
    const it = pool.pop() ?? instantiate();
    const ex = it.inst.exports;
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
      if (opPtr) ex.blood_free(opPtr, opSize);
      if (bodyPtr) ex.blood_free(bodyPtr, bodySize);
      ok = ctx.reply !== null;
    } catch (e) {
      const msg = `dracula: ${op} trapped: ${e?.message ?? e}${trapMessage(it.inst)}`;
      ctx.host = null;
      ctx.pending = null;
      ctx.reply = null;
      throw new Error(msg);
    }

    const reply = ctx.reply;
    ctx.host = null;
    ctx.pending = null;
    ctx.reply = null;

    if (ok && reuse && pool.length < POOL_MAX && ex.memory.buffer.byteLength <= MEMORY_MAX) {
      pool.push(it);
    }

    const [succeeded, json] = reply;
    const parsed = JSON.parse(json);
    if (!succeeded) {
      const err = new Error(`Dracula error (${op}): ${json}`);
      err.dracula = parsed;
      throw err;
    }
    return parsed;
  }

  invoke.stats = () => ({
    pooled: pool.length,
    memory: pool.map((it) => it.inst.exports.memory.buffer.byteLength),
  });

  return invoke;
}
