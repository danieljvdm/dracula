// Singleton SQLite-backed RouterDO modeled on lokl-bot's RouterDO:
// tracks active conversation threads, latest run/status metadata, and reasoning effort.
import { DurableObject } from "cloudflare:workers";

export interface ThreadSummary {
  id: string;
  title: string;
  last_run_id: string | null;
  status: string;
  message_count: number;
  updated_at_ms: number;
}

export class RouterDO extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        last_run_id TEXT,
        status TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      )
    `);
  }

  recordThread(entry: {
    id: string;
    title?: string;
    last_run_id?: string | null;
    status: string;
    incrementMessages?: boolean;
  }): ThreadSummary {
    const now = Date.now();
    const existing = this.ctx.storage.sql
      .exec("SELECT id, title, last_run_id, status, message_count FROM threads WHERE id = ?", entry.id)
      .raw()
      .next().value;

    const title = (entry.title ?? (existing ? String(existing[1]) : entry.id)).slice(0, 120);
    const lastRunId =
      entry.last_run_id !== undefined
        ? entry.last_run_id
        : existing && existing[2] !== null
          ? String(existing[2])
          : null;
    const messageCount =
      (existing ? Number(existing[4]) : 0) + (entry.incrementMessages ? 1 : 0);

    this.ctx.storage.sql.exec(
      `INSERT INTO threads (id, title, last_run_id, status, message_count, updated_at_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title = excluded.title,
         last_run_id = excluded.last_run_id,
         status = excluded.status,
         message_count = excluded.message_count,
         updated_at_ms = excluded.updated_at_ms`,
      entry.id,
      title,
      lastRunId,
      entry.status,
      messageCount,
      now,
    );

    return {
      id: entry.id,
      title,
      last_run_id: lastRunId,
      status: entry.status,
      message_count: messageCount,
      updated_at_ms: now,
    };
  }

  listThreads(limit = 50): ThreadSummary[] {
    const rows = [
      ...this.ctx.storage.sql
        .exec(
          "SELECT id, title, last_run_id, status, message_count, updated_at_ms FROM threads ORDER BY updated_at_ms DESC LIMIT ?",
          Math.max(1, Math.min(200, limit)),
        )
        .raw(),
    ];
    return rows.map((r) => ({
      id: String(r[0]),
      title: String(r[1]),
      last_run_id: r[2] === null ? null : String(r[2]),
      status: String(r[3]),
      message_count: Number(r[4]),
      updated_at_ms: Number(r[5]),
    }));
  }
}
