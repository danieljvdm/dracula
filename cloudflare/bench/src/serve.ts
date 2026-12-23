// Shared HTTP router and SQLite inspection helper for benchmark Workers.
import type { Turn } from "./plan";

export interface BenchWakeResult {
  ok: true;
  durationMs: number;
}

export interface BenchTurnResult {
  id: string;
  answer: string;
  fingerprint: string;
  durationMs: number;
}

export interface BenchSeedResult {
  turns: number;
  fingerprint: string;
  durationMs: number;
}

export interface BenchStatsResult {
  bytes: number;
  tables: Record<string, number>;
  pool?: {
    pooled: number;
    memory: number[];
  };
}

export interface BenchActor {
  wake(): Promise<BenchWakeResult>;
  turn(t: Turn): Promise<BenchTurnResult>;
  seed(turns: Turn[]): Promise<BenchSeedResult>;
  stats(): Promise<BenchStatsResult>;
}

export interface BenchEnv {
  BENCH: DurableObjectNamespace<BenchActor & Rpc.DurableObjectBranded>;
}

export function tables(sql: SqlStorage): Record<string, number> {
  const counts: Record<string, number> = {};
  const rows = sql
    .exec<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name",
    )
    .toArray();
  for (const row of rows) {
    const quoted = `"${row.name.replaceAll('"', '""')}"`;
    const countRow = sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${quoted}`).one();
    counts[row.name] = Number(countRow.n);
  }
  return counts;
}

export function serve(name = "bench"): ExportedHandler<BenchEnv> {
  return {
    async fetch(request: Request, env: BenchEnv): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/" || url.pathname === "/health") {
        return Response.json({ ok: true, name });
      }

      const thread = url.searchParams.get("thread") ?? "default";
      const stub = env.BENCH.get(env.BENCH.idFromName(thread));

      try {
        if (url.pathname === "/wake" && (request.method === "GET" || request.method === "POST")) {
          return Response.json(await stub.wake());
        }

        if (url.pathname === "/turn" && request.method === "POST") {
          const body = (await request.json()) as Turn;
          return Response.json(await stub.turn(body));
        }

        if (url.pathname === "/seed" && request.method === "POST") {
          const body = (await request.json()) as Turn[] | { turns: Turn[] };
          const turns = Array.isArray(body) ? body : body.turns;
          return Response.json(await stub.seed(turns));
        }

        if (url.pathname === "/stats" && request.method === "GET") {
          return Response.json(await stub.stats());
        }

        return new Response("Not Found", { status: 404 });
      } catch (err) {
        const message = err instanceof Error ? err.stack ?? err.message : String(err);
        return Response.json({ error: message }, { status: 500 });
      }
    },
  };
}
