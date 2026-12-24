// Lightweight thread directory Durable Object for the coding agent workbench (Alchemy v2 + Effect).
import { DurableObject } from "@alchemy.run/cloudflare/Workers/DurableObject";
import { DurableObjectState } from "@alchemy.run/cloudflare/Workers/DurableObjectState";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

export interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly repo: string;
  readonly status: string;
  readonly updated_at: number;
}

export class RouterDO extends DurableObject<RouterDO>()(
  "RouterDO",
  Effect.gen(function* () {
    const state = yield* DurableObjectState;

    return Effect.gen(function* () {
      yield* state.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS threads (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          repo TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'idle',
          updated_at INTEGER NOT NULL
        )
      `);

      return {
        record: Effect.fn("RouterDO.record")(function* (entry: {
          readonly id: string;
          readonly title?: string;
          readonly repo?: string;
          readonly status?: string;
        }) {
          const cur = yield* state.storage.sql.exec<{
            title: string;
            repo: string;
            status: string;
          }>("SELECT title, repo, status FROM threads WHERE id = ?", entry.id);
          const existing = (yield* cur.toArray())[0];
          const now = yield* Clock.currentTimeMillis;
          yield* state.storage.sql.exec(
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
            now,
          );
        }),

        list: Effect.fn("RouterDO.list")(function* (limit = 40) {
          const cur = yield* state.storage.sql.exec<ThreadSummary>(
            "SELECT id, title, repo, status, updated_at FROM threads ORDER BY updated_at DESC LIMIT ?",
            limit,
          );
          return yield* cur.toArray();
        }),
      };
    });
  }),
) {}
