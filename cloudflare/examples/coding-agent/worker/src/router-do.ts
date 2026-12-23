// Lightweight thread directory Durable Object for the coding agent workbench.
import { DurableObject } from "cloudflare:workers";

export interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly repo: string;
  readonly status: string;
  readonly updated_at: number;
}

export class RouterDO extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS threads (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          repo TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'idle',
          updated_at INTEGER NOT NULL
        )
      `);
    });
  }

  record(entry: { readonly id: string; readonly title?: string; readonly repo?: string; readonly status?: string }): void {
    const existing = this.ctx.storage.sql
      .exec<{ title: string; repo: string; status: string }>("SELECT title, repo, status FROM threads WHERE id = ?", entry.id)
      .toArray()[0];
    this.ctx.storage.sql.exec(
      `INSERT INTO threads (id, title, repo, status, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         title = excluded.title,
         repo = excluded.repo,
         status = excluded.status,
         updated_at = excluded.updated_at`,
      entry.id,
      entry.title ?? existing?.title ?? entry.id,
      entry.repo ?? existing?.repo ?? "",
      entry.status ?? existing?.status ?? "idle",
      Date.now(),
    );
  }

  list(limit = 40): ThreadSummary[] {
    return this.ctx.storage.sql
      .exec<ThreadSummary>("SELECT id, title, repo, status, updated_at FROM threads ORDER BY updated_at DESC LIMIT ?", limit)
      .toArray();
  }
}
