#!/usr/bin/env node
// Matched Cloudflare Durable Object benchmark runner comparing
// Dracula (Blood wasm32 + JSPI) vs. @earendil-works/pi-durable.
//
// Usage:
//   node bench/run.mjs --dracula <url> --pi <url> [--history 30] [--objects 6] [--warm 5] [--out <jsonPath>] [--md <mdPath>]

import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArgs } from "node:util";

const CYCLE = [1, 1, 0];
const MEASURED_TOOLS = 8;
const SEED_BATCH_SIZE = 50;

function turn(id, tools) {
  return { id, text: `turn ${id} tools=${tools}` };
}

function history(from, to) {
  const turns = [];
  for (let i = from; i < to; i++) {
    const idx = ((i % CYCLE.length) + CYCLE.length) % CYCLE.length;
    turns.push(turn(`h-${i}`, CYCLE[idx]));
  }
  return turns;
}

function usage() {
  console.log(
    [
      "Usage: node bench/run.mjs --dracula <url> --pi <url> [options]",
      "",
      "Options:",
      "  --dracula <url>    Base URL of dracula-bench Worker (required)",
      "  --pi <url>         Base URL of pi-bench Worker (required)",
      "  --history <N>      Number of history turns to seed per DO (default: 30)",
      "  --objects <N>      Number of fresh DO pairs to benchmark (default: 6)",
      "  --warm <N>         Number of warm 8-tool turns per DO (default: 5)",
      "  --prefix <str>     Unique DO thread prefix (default: bench-<ts>-<rand>)",
      "  --out <jsonPath>   Optional path to write full JSON results",
      "  --md <mdPath>      Optional path to write Markdown summary report",
      "  -h, --help         Show this help message",
    ].join("\n"),
  );
}

function parseIntArg(raw, name, min = 0) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`Invalid --${name} value: ${raw} (expected integer >= ${min})`);
  }
  return value;
}

async function httpJson(baseUrl, path, { method = "GET", body } = {}) {
  const url = `${baseUrl}${path}`;
  const t0 = performance.now();
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const wallMs = performance.now() - t0;
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${method} ${url} returned HTTP ${res.status} non-JSON: ${text.slice(0, 400)}`);
  }
  if (!res.ok) {
    throw new Error(`${method} ${url} failed (HTTP ${res.status}): ${JSON.stringify(data)}`);
  }
  return { data, wallMs };
}

function quantile(sorted, q) {
  if (sorted.length === 0) return Number.NaN;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const weight = pos - lo;
  return sorted[lo] * (1 - weight) + sorted[hi] * weight;
}

function summarize(values) {
  if (values.length === 0) {
    return { n: 0, min: Number.NaN, p50: Number.NaN, p90: Number.NaN, mean: Number.NaN, max: Number.NaN };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    n: sorted.length,
    min: sorted[0],
    p50: quantile(sorted, 0.5),
    p90: quantile(sorted, 0.9),
    mean: sum / sorted.length,
    max: sorted[sorted.length - 1],
  };
}

function fmtMs(v) {
  return Number.isFinite(v) ? `${v.toFixed(1)}` : "n/a";
}

function fmtInt(v) {
  return Number.isFinite(v) ? Math.round(v).toLocaleString("en-US") : "n/a";
}

function fmtRatio(d, p) {
  if (!Number.isFinite(d) || !Number.isFinite(p) || p === 0) return "n/a";
  return `${(d / p).toFixed(2)}x`;
}

function assertFingerprintMatch(phase, thread, draculaFp, piFp) {
  if (!draculaFp || !piFp || draculaFp !== piFp) {
    throw new Error(
      `Fingerprint mismatch during ${phase} on thread=${thread}: dracula=${draculaFp} pi=${piFp}`,
    );
  }
}

async function seedThread(baseUrl, thread, turns) {
  let totalWallMs = 0;
  let totalDoMs = 0;
  let lastFp = "";
  for (let offset = 0; offset < turns.length; offset += SEED_BATCH_SIZE) {
    const batch = turns.slice(offset, offset + SEED_BATCH_SIZE);
    const { data, wallMs } = await httpJson(
      baseUrl,
      `/seed?thread=${encodeURIComponent(thread)}`,
      { method: "POST", body: { turns: batch } },
    );
    totalWallMs += wallMs;
    totalDoMs += Number(data.durationMs ?? 0);
    lastFp = String(data.fingerprint ?? "");
  }
  return { wallMs: totalWallMs, doMs: totalDoMs, fingerprint: lastFp };
}

function buildMarkdown(report) {
  const { config, summary, fingerprints, objects } = report;
  const rows = [
    [
      "Cold 8-tool turn — DO server (ms)",
      fmtMs(summary.coldDoMs.dracula.p50),
      fmtMs(summary.coldDoMs.pi.p50),
      fmtRatio(summary.coldDoMs.dracula.p50, summary.coldDoMs.pi.p50),
      fmtMs(summary.coldDoMs.dracula.p90),
      fmtMs(summary.coldDoMs.pi.p90),
      fmtMs(summary.coldDoMs.dracula.mean),
      fmtMs(summary.coldDoMs.pi.mean),
      `${fmtMs(summary.coldDoMs.dracula.min)}..${fmtMs(summary.coldDoMs.dracula.max)}`,
      `${fmtMs(summary.coldDoMs.pi.min)}..${fmtMs(summary.coldDoMs.pi.max)}`,
    ],
    [
      "Cold 8-tool turn — HTTP wall (ms)",
      fmtMs(summary.coldWallMs.dracula.p50),
      fmtMs(summary.coldWallMs.pi.p50),
      fmtRatio(summary.coldWallMs.dracula.p50, summary.coldWallMs.pi.p50),
      fmtMs(summary.coldWallMs.dracula.p90),
      fmtMs(summary.coldWallMs.pi.p90),
      fmtMs(summary.coldWallMs.dracula.mean),
      fmtMs(summary.coldWallMs.pi.mean),
      `${fmtMs(summary.coldWallMs.dracula.min)}..${fmtMs(summary.coldWallMs.dracula.max)}`,
      `${fmtMs(summary.coldWallMs.pi.min)}..${fmtMs(summary.coldWallMs.pi.max)}`,
    ],
    [
      `Warm 8-tool turn (after ${config.history}h) — DO server (ms)`,
      fmtMs(summary.warmDoMs.dracula.p50),
      fmtMs(summary.warmDoMs.pi.p50),
      fmtRatio(summary.warmDoMs.dracula.p50, summary.warmDoMs.pi.p50),
      fmtMs(summary.warmDoMs.dracula.p90),
      fmtMs(summary.warmDoMs.pi.p90),
      fmtMs(summary.warmDoMs.dracula.mean),
      fmtMs(summary.warmDoMs.pi.mean),
      `${fmtMs(summary.warmDoMs.dracula.min)}..${fmtMs(summary.warmDoMs.dracula.max)}`,
      `${fmtMs(summary.warmDoMs.pi.min)}..${fmtMs(summary.warmDoMs.pi.max)}`,
    ],
    [
      `Warm 8-tool turn (after ${config.history}h) — HTTP wall (ms)`,
      fmtMs(summary.warmWallMs.dracula.p50),
      fmtMs(summary.warmWallMs.pi.p50),
      fmtRatio(summary.warmWallMs.dracula.p50, summary.warmWallMs.pi.p50),
      fmtMs(summary.warmWallMs.dracula.p90),
      fmtMs(summary.warmWallMs.pi.p90),
      fmtMs(summary.warmWallMs.dracula.mean),
      fmtMs(summary.warmWallMs.pi.mean),
      `${fmtMs(summary.warmWallMs.dracula.min)}..${fmtMs(summary.warmWallMs.dracula.max)}`,
      `${fmtMs(summary.warmWallMs.pi.min)}..${fmtMs(summary.warmWallMs.pi.max)}`,
    ],
    [
      "SQLite databaseSize (bytes)",
      fmtInt(summary.sqliteBytes.dracula.p50),
      fmtInt(summary.sqliteBytes.pi.p50),
      fmtRatio(summary.sqliteBytes.dracula.p50, summary.sqliteBytes.pi.p50),
      fmtInt(summary.sqliteBytes.dracula.p90),
      fmtInt(summary.sqliteBytes.pi.p90),
      fmtInt(summary.sqliteBytes.dracula.mean),
      fmtInt(summary.sqliteBytes.pi.mean),
      `${fmtInt(summary.sqliteBytes.dracula.min)}..${fmtInt(summary.sqliteBytes.dracula.max)}`,
      `${fmtInt(summary.sqliteBytes.pi.min)}..${fmtInt(summary.sqliteBytes.pi.max)}`,
    ],
  ];

  const lines = [
    "# Dracula vs. `@earendil-works/pi-durable` Cloudflare DO Benchmark",
    "",
    `- **Timestamp**: ${report.timestamp}`,
    `- **Run prefix**: \`${config.prefix}\``,
    `- **Shape**: ${config.objects} fresh DO pairs (AB/BA interleaved), cold ${MEASURED_TOOLS}-tool turn -> seed ${config.history} history turns -> ${config.warm} warm ${MEASURED_TOOLS}-tool turns`,
    `- **Dracula URL**: \`${config.dracula}\``,
    `- **Pi URL**: \`${config.pi}\``,
    `- **Transcript fingerprints**: ${fingerprints.verified}/${fingerprints.verified} matched byte-for-byte`,
    "",
    "| Metric | Dracula p50 | Pi p50 | Ratio (D/P) | Dracula p90 | Pi p90 | Dracula mean | Pi mean | Dracula min..max | Pi min..max |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...rows.map((r) => `| ${r.join(" | ")} |`),
    "",
    "*(Lower ratio = Dracula faster / smaller than Pi; e.g. `0.50x` means 2.0x faster or half the SQLite size.)*",
  ];

  const sample = objects[objects.length - 1];
  if (sample) {
    lines.push("", "## Sample SQLite Tables (last DO pair)", "");
    lines.push(`- **Dracula** (${fmtInt(sample.stats.dracula.bytes)} bytes): \`${JSON.stringify(sample.stats.dracula.tables)}\``);
    lines.push(`- **Pi** (${fmtInt(sample.stats.pi.bytes)} bytes): \`${JSON.stringify(sample.stats.pi.tables)}\``);
    if (sample.stats.dracula.pool) {
      lines.push(`- **Dracula Wasm pool**: \`${JSON.stringify(sample.stats.dracula.pool)}\``);
    }
  }

  return `${lines.join("\n")}\n`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      dracula: { type: "string" },
      pi: { type: "string" },
      history: { type: "string", default: "30" },
      objects: { type: "string", default: "6" },
      warm: { type: "string", default: "5" },
      prefix: { type: "string" },
      out: { type: "string" },
      md: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });

  if (values.help) {
    usage();
    return;
  }

  if (!values.dracula || !values.pi) {
    usage();
    process.exitCode = 1;
    return;
  }

  const config = {
    dracula: values.dracula.replace(/\/+$/, ""),
    pi: values.pi.replace(/\/+$/, ""),
    history: parseIntArg(values.history, "history", 0),
    objects: parseIntArg(values.objects, "objects", 1),
    warm: parseIntArg(values.warm, "warm", 0),
    prefix: values.prefix ?? `bench-${Date.now()}-${randomBytes(3).toString("hex")}`,
    out: values.out ?? null,
    md: values.md ?? null,
  };

  const urls = { dracula: config.dracula, pi: config.pi };
  const seedTurns = history(0, config.history);

  const coldDoMs = { dracula: [], pi: [] };
  const coldWallMs = { dracula: [], pi: [] };
  const warmDoMs = { dracula: [], pi: [] };
  const warmWallMs = { dracula: [], pi: [] };
  const sqliteBytes = { dracula: [], pi: [] };
  const objectRecords = [];
  let verifiedFingerprints = 0;

  console.error(
    `[bench] prefix=${config.prefix} objects=${config.objects} history=${config.history} warm=${config.warm}`,
  );

  for (let i = 0; i < config.objects; i++) {
    const thread = `${config.prefix}-obj-${i}`;
    const order = i % 2 === 0 ? ["dracula", "pi"] : ["pi", "dracula"];
    console.error(`[bench] object ${i + 1}/${config.objects} thread=${thread} order=${order.join("->")}`);

    // Phase 1: Cold 8-tool turn on fresh empty DO.
    const cold = { dracula: null, pi: null };
    const coldTurn = turn("cold", MEASURED_TOOLS);
    for (const side of order) {
      const { data, wallMs } = await httpJson(
        urls[side],
        `/turn?thread=${encodeURIComponent(thread)}`,
        { method: "POST", body: coldTurn },
      );
      cold[side] = {
        doMs: Number(data.durationMs),
        wallMs,
        answer: data.answer,
        fingerprint: data.fingerprint,
      };
      coldDoMs[side].push(cold[side].doMs);
      coldWallMs[side].push(cold[side].wallMs);
    }
    assertFingerprintMatch("cold", thread, cold.dracula.fingerprint, cold.pi.fingerprint);
    verifiedFingerprints++;

    // Phase 2: Seed history turns and verify identical transcript fingerprint.
    const seed = { dracula: null, pi: null };
    if (seedTurns.length > 0) {
      for (const side of order) {
        seed[side] = await seedThread(urls[side], thread, seedTurns);
      }
      assertFingerprintMatch("seed", thread, seed.dracula.fingerprint, seed.pi.fingerprint);
      verifiedFingerprints++;
    }

    // Phase 3: Warm sequential 8-tool turns on the seeded DO.
    const warmTurns = [];
    for (let w = 0; w < config.warm; w++) {
      const turnOrder = (i + w) % 2 === 0 ? ["dracula", "pi"] : ["pi", "dracula"];
      const t = turn(`warm-${w}`, MEASURED_TOOLS);
      const res = { dracula: null, pi: null };
      for (const side of turnOrder) {
        const { data, wallMs } = await httpJson(
          urls[side],
          `/turn?thread=${encodeURIComponent(thread)}`,
          { method: "POST", body: t },
        );
        res[side] = {
          doMs: Number(data.durationMs),
          wallMs,
          answer: data.answer,
          fingerprint: data.fingerprint,
        };
        warmDoMs[side].push(res[side].doMs);
        warmWallMs[side].push(res[side].wallMs);
      }
      assertFingerprintMatch(`warm-${w}`, thread, res.dracula.fingerprint, res.pi.fingerprint);
      verifiedFingerprints++;
      warmTurns.push({ index: w, order: turnOrder, ...res });
    }

    // Phase 4: SQLite storage stats.
    const stats = { dracula: null, pi: null };
    for (const side of order) {
      const { data } = await httpJson(
        urls[side],
        `/stats?thread=${encodeURIComponent(thread)}`,
      );
      stats[side] = data;
      sqliteBytes[side].push(Number(data.bytes));
    }

    objectRecords.push({ index: i, thread, order, cold, seed, warm: warmTurns, stats });
  }

  const report = {
    timestamp: new Date().toISOString(),
    config,
    fingerprints: { verified: verifiedFingerprints },
    summary: {
      coldDoMs: { dracula: summarize(coldDoMs.dracula), pi: summarize(coldDoMs.pi) },
      coldWallMs: { dracula: summarize(coldWallMs.dracula), pi: summarize(coldWallMs.pi) },
      warmDoMs: { dracula: summarize(warmDoMs.dracula), pi: summarize(warmDoMs.pi) },
      warmWallMs: { dracula: summarize(warmWallMs.dracula), pi: summarize(warmWallMs.pi) },
      sqliteBytes: { dracula: summarize(sqliteBytes.dracula), pi: summarize(sqliteBytes.pi) },
    },
    objects: objectRecords,
  };

  const markdown = buildMarkdown(report);
  process.stdout.write(markdown);

  if (config.out) {
    await mkdir(dirname(config.out), { recursive: true });
    await writeFile(config.out, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.error(`[bench] wrote JSON report to ${config.out}`);
  }
  if (config.md) {
    await mkdir(dirname(config.md), { recursive: true });
    await writeFile(config.md, markdown, "utf8");
    console.error(`[bench] wrote Markdown report to ${config.md}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
