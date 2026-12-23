import type { JsonValue } from "@earendil-works/chord/delta";
import type { WatchEnd, WatchHandle } from "@earendil-works/chord/watch";
import type {
  Api,
  AssistantMessage,
  Context as PiAiContext,
  ImageContent,
  Message,
  Model,
  Models,
  ModelThinkingLevel,
  TextContent,
  Tool as PiAiTool,
  ToolCall,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  LifecycleCapability,
  type CapabilityStartContext,
  type LifecycleJobContext,
  type LifecycleJobOutcome,
} from "agents/lifecycle";

import {
  createDraculaRuntime,
  DraculaInvokeError,
  initDraculaSchema,
  readDraculaStorageStats,
  type DraculaRuntime,
  type DraculaSqlStorage,
  type DraculaStorageStats,
  type DraculaToolExecRequest,
  type DraculaToolExecResponse,
} from "./shim.ts";
import {
  type ChildScoutRequest,
  type ChildScoutResult,
  type ConversationView,
  type DraculaModelRetryPolicy,
  type DraculaOperationResult,
  type DraculaPendingOperation,
  type DraculaReceipt,
  type DraculaSignalDelivery,
  type DraculaSpanRecord,
  type EntryModelMessage,
  type EntryRecord,
  type InputEntry,
  type LiveRunFailure,
  type LiveState,
  type LiveToolSlot,
  type ModelRef,
  type Registry,
  ROOT_CONVERSATION_ID,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
  type UsageBucket,
  type UsageState,
  type UserInput,
} from "./types.ts";
import { loadDraculaWasm } from "./wasm-loader.ts";

const ROOT_SESSION_ID = String(ROOT_CONVERSATION_ID);
const ROOT_CONVERSATION_KEY = "root";
const WAKE_JOB_ID = "dracula-wake";
const WAKE_FN = "wake";
const HEARTBEAT_MS = 30_000;
const DEFAULT_MAX_TURNS = 60;
const DEFAULT_TIMEOUT_MS = 120_000;
const MEDIA_SENTINEL_PREFIX = "__dracula_media__:";

const textDecoder = new TextDecoder();
let sharedRuntimePromise: Promise<DraculaRuntime> | undefined;

async function getSharedRuntime(explicitWasm?: WebAssembly.Module): Promise<DraculaRuntime> {
  if (explicitWasm) {
    return createDraculaRuntime(explicitWasm);
  }
  if (!sharedRuntimePromise) {
    sharedRuntimePromise = loadDraculaWasm().then((mod) => createDraculaRuntime(mod));
  }
  return sharedRuntimePromise;
}

export interface DraculaModelChoice {
  readonly provider: string;
  readonly id: string;
}

export interface DraculaCompactionSettings {
  readonly enabled: boolean;
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
  readonly summaryTokens?: number;
}

export interface DraculaProgressSettings {
  readonly partialIntervalMs?: number;
}

export interface DraculaSetupResult {
  readonly models: Models;
  readonly registry: Registry;
  readonly compaction?: DraculaCompactionSettings;
  readonly retry?: DraculaModelRetryPolicy;
  readonly progress?: DraculaProgressSettings;
  readonly streamTimeoutMs?: number;
  readonly cacheRetention?: "none" | "short" | "long";
  readonly onSpan?: (span: DraculaSpanRecord) => void;
  readonly onReport?: (report: { readonly kind: string; readonly error: unknown }) => void;
}

export interface DraculaHarnessOptions {
  readonly agentId?: string;
  readonly wasm?: WebAssembly.Module;
  readonly setup: (ctx: {
    readonly storage: DraculaSqlStorage;
  }) => DraculaSetupResult | Promise<DraculaSetupResult>;
  readonly defaults: {
    readonly model: DraculaModelChoice;
    readonly thinkingLevel?: ModelThinkingLevel;
    readonly maxTurns?: number;
  };
}

export interface DraculaSubmitOptions {
  readonly session?: string;
  readonly operationId?: string;
  readonly whenBusy?: "followUp" | "steer" | "reject";
  readonly entry?: InputEntry;
  readonly traceparent?: string;
}

export interface DraculaRootUpdate {
  readonly agent?: {
    readonly model?: ModelRef;
    readonly thinkingLevel?: ModelThinkingLevel;
    readonly maxTurns?: number;
  };
}

interface DraculaWakeSchedule {
  readonly active: boolean;
  readonly at: number | null;
}

interface DraculaRunStateJson {
  readonly id: string;
  readonly conversation_id: string;
  readonly key: string;
  readonly phase: unknown;
  readonly usage: {
    readonly model_calls: number;
    readonly tool_calls: number;
    readonly input_tokens: number;
    readonly output_tokens: number;
    readonly active_ms: number;
  };
  readonly history: readonly unknown[];
}

interface BridgeToolSpec {
  readonly name: string;
  readonly description?: string;
  readonly input_schema?: unknown;
}

interface BridgeModelRequest {
  readonly run_id: string;
  readonly binding: {
    readonly instructions?: string;
    readonly tools?: readonly BridgeToolSpec[];
    readonly [key: string]: unknown;
  };
  readonly history: readonly DraculaHistoryEntry[];
  readonly derived_context: readonly unknown[];
  readonly turn: number;
  readonly remaining_tokens: number;
  readonly timeout_ms: number;
  readonly allow_tool_calls: boolean;
}

type DraculaHistoryEntry =
  | { readonly Input: { readonly "0": unknown } }
  | { readonly Steering: { readonly "0": { readonly id: string; readonly instruction: string } } }
  | { readonly Compaction: { readonly summary: string; readonly kept: number } }
  | {
      readonly Exchange: {
        readonly response: {
          readonly reply:
            | { readonly Final: { readonly "0": unknown } }
            | {
                readonly Tools: {
                  readonly "0": readonly {
                    readonly id: string;
                    readonly name: string;
                    readonly arguments: string;
                  }[];
                };
              };
        };
        readonly results: readonly {
          readonly call_id: string;
          readonly value: unknown;
          readonly is_error: boolean;
        }[];
      };
    };

interface WatcherEntry {
  readonly min: number;
  listener: ((call: { readonly kind: "value" }) => void | Promise<void>) | null;
  closed: boolean;
  readonly resolveClosed: (end: WatchEnd) => void;
  readonly handle: WatchHandle<ConversationView>;
}

function initHarnessTables(storage: DraculaSqlStorage): void {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS dracula_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      provider TEXT NOT NULL,
      model_id TEXT NOT NULL,
      thinking_level TEXT NOT NULL,
      max_turns INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dracula_ops (
      operation_id TEXT PRIMARY KEY,
      session TEXT NOT NULL,
      run_id TEXT,
      status TEXT NOT NULL,
      reason TEXT,
      text TEXT,
      entry_kind TEXT,
      entry_data TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dracula_transcript (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      session TEXT NOT NULL,
      kind TEXT NOT NULL,
      data TEXT,
      model TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dracula_steer_inbox (
      run_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      instruction TEXT NOT NULL,
      entry_kind TEXT,
      entry_data TEXT,
      input_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (run_id, operation_id)
    );
    CREATE TABLE IF NOT EXISTS dracula_followup_queue (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id TEXT UNIQUE NOT NULL,
      input_json TEXT NOT NULL,
      entry_kind TEXT,
      entry_data TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dracula_usage (
      bucket TEXT NOT NULL,
      key TEXT NOT NULL,
      input INTEGER NOT NULL,
      output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      total_tokens INTEGER NOT NULL,
      cost_input REAL NOT NULL,
      cost_output REAL NOT NULL,
      cost_cache_read REAL NOT NULL,
      cost_cache_write REAL NOT NULL,
      cost_total REAL NOT NULL,
      PRIMARY KEY (bucket, key)
    );
    CREATE TABLE IF NOT EXISTS dracula_live_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_failure TEXT
    );
    CREATE TABLE IF NOT EXISTS dracula_media (
      ref_key TEXT PRIMARY KEY,
      content_json TEXT NOT NULL
    );
  `);
}

function userInputToText(input: UserInput): string {
  if (typeof input === "string") {
    return input;
  }
  const parts: string[] = [];
  let images = 0;
  for (const part of input) {
    if (part.type === "text") {
      parts.push(part.text);
    } else if (part.type === "image") {
      images += 1;
    }
  }
  const text = parts.join("\n\n").trim();
  if (text.length > 0) {
    return text;
  }
  return images > 0 ? `[${images} image attachment${images === 1 ? "" : "s"}]` : "";
}

function userInputToParts(input: UserInput): readonly (TextContent | ImageContent)[] {
  if (typeof input === "string") {
    return [{ type: "text", text: input }];
  }
  return input;
}

function extractCompletedText(phase: unknown): string | undefined {
  if (typeof phase !== "object" || phase === null) {
    return undefined;
  }
  const settled = (phase as Record<string, Record<string, unknown>>).Settled?.["0"];
  if (typeof settled === "object" && settled !== null && "Completed" in settled) {
    const val = (settled as Record<string, Record<string, unknown>>).Completed?.["0"];
    return typeof val === "string" ? val : JSON.stringify(val ?? "");
  }
  return undefined;
}

function extractFailureReason(phase: unknown): {
  readonly reason: string;
  readonly detail?: string;
} | null {
  if (typeof phase !== "object" || phase === null) {
    return null;
  }
  const settled = (phase as Record<string, Record<string, unknown>>).Settled?.["0"];
  if (settled === "Cancelled") {
    return { reason: "aborted" };
  }
  if (typeof settled !== "object" || settled === null) {
    return null;
  }
  if ("Stopped" in settled) {
    const stop = String((settled as Record<string, Record<string, unknown>>).Stopped?.["0"] ?? "");
    if (stop === "ModelCalls") {
      return { reason: "turn_limit" };
    }
    if (stop === "Tokens") {
      return { reason: "context_length_exceeded" };
    }
    if (stop === "ActiveBudget" || stop === "Expired") {
      return { reason: "timeout" };
    }
    return { reason: stop.toLowerCase() || "stopped" };
  }
  if ("Failed" in settled) {
    const raw = String((settled as Record<string, Record<string, unknown>>).Failed?.["0"] ?? "");
    try {
      const parsed = JSON.parse(raw) as Record<string, Record<string, string>>;
      if (parsed.Provider?.["0"]) {
        return { reason: "model_error", detail: parsed.Provider["0"] };
      }
      if (parsed.ModelOutput?.["0"]) {
        return { reason: "model_error", detail: parsed.ModelOutput["0"] };
      }
      if (parsed.Config?.["0"]) {
        return { reason: "no_model", detail: parsed.Config["0"] };
      }
      if (parsed.Tool?.["0"]) {
        return { reason: "tool_error", detail: parsed.Tool["0"] };
      }
    } catch {
      // Raw text fallback.
    }
    return { reason: "model_error", detail: raw || undefined };
  }
  return null;
}

function isTerminalPhase(phase: unknown): boolean {
  return typeof phase === "object" && phase !== null && "Settled" in phase;
}

function parseToolArgs(raw: string): Record<string, JsonValue> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, JsonValue>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Dracula durable agent harness for Cloudflare Durable Objects (`agents/lifecycle`).
 *
 * Runs Dracula's Blood `dracula.wasm` engine (format v3 append-only DO SQLite,
 * intent checkpoints before every external model/tool op, optimistic CAS fencing,
 * crash/eviction recovery, native `tool_search` deferred tool discovery, and
 * deterministic `OutputLimits` truncation) while bridging `pi-ai` providers,
 * multimodal images, optional `codemode`, child subagents, and live watchers.
 */
export class DraculaHarness extends LifecycleCapability {
  private readonly options: DraculaHarnessOptions;
  private storage?: DraculaSqlStorage;
  private setupState?: DraculaSetupResult;
  private setupPromise?: Promise<DraculaSetupResult>;
  private runtimePromise?: Promise<DraculaRuntime>;
  private driving: Promise<void> | null = null;
  private driveAbort: AbortController | null = null;
  private activeRunId: string | null = null;
  private activeOperationIds = new Set<string>();
  private recordedBuiltinToolIds = new Set<string>();
  private liveState: LiveState = {};
  private lastPartialPushAt = 0;
  private readonly watchers = new Set<WatcherEntry>();
  private readonly opWaiters = new Map<string, Set<() => void>>();
  private lastProviderError?: { readonly provider: string; readonly detail: string };

  constructor(options: DraculaHarnessOptions) {
    super("dracula-harness");
    this.options = options;
  }

  private getRuntime(): Promise<DraculaRuntime> {
    if (this.options.wasm) {
      if (!this.runtimePromise) {
        this.runtimePromise = getSharedRuntime(this.options.wasm);
      }
      return this.runtimePromise;
    }
    return getSharedRuntime();
  }

  override async onStart(_context: CapabilityStartContext): Promise<void> {
    await this.attachStorage(this.lifecycle.storage as unknown as DraculaSqlStorage);
    const wake = await this.wake();
    if (wake.active || wake.at !== null) {
      await this.scheduleWakeJob(wake);
    }
  }

  async onJob(context: LifecycleJobContext): Promise<LifecycleJobOutcome> {
    if (context.job.fn !== WAKE_FN) {
      return undefined;
    }
    await this.ensureSetup();
    await this.kickDrive();
    const wake = await this.wake();
    if (wake.active) {
      return { rescheduleAt: Date.now() + HEARTBEAT_MS };
    }
    if (wake.at !== null) {
      return { rescheduleAt: Math.max(Date.now() + 250, wake.at) };
    }
    return undefined;
  }

  /** Attach DO SQLite directly (also used in isolated unit tests without Lifecycle). */
  async attachStorage(storage: DraculaSqlStorage): Promise<void> {
    this.storage = storage;
    initDraculaSchema(storage);
    initHarnessTables(storage);
    this.ensureConfigRow();
  }

  private getStorage(): DraculaSqlStorage {
    if (!this.storage) {
      throw new Error("DraculaHarness has not been started yet");
    }
    return this.storage;
  }

  private async ensureSetup(): Promise<DraculaSetupResult> {
    if (this.setupState) {
      return this.setupState;
    }
    if (!this.setupPromise) {
      const storage = this.getStorage();
      this.setupPromise = Promise.resolve(this.options.setup({ storage })).then((res) => {
        this.setupState = res;
        return res;
      });
    }
    return this.setupPromise;
  }

  private ensureConfigRow(): {
    readonly provider: string;
    readonly modelId: string;
    readonly thinkingLevel: ModelThinkingLevel;
    readonly maxTurns: number;
  } {
    const sql = this.getStorage().sql;
    const row = sql
      .exec<{
        readonly provider: string;
        readonly model_id: string;
        readonly thinking_level: string;
        readonly max_turns: number;
      }>("SELECT provider, model_id, thinking_level, max_turns FROM dracula_config WHERE id = 1")
      .toArray()[0];

    if (row) {
      return {
        provider: row.provider,
        modelId: row.model_id,
        thinkingLevel: row.thinking_level as ModelThinkingLevel,
        maxTurns: Number(row.max_turns),
      };
    }

    const provider = this.options.defaults.model.provider;
    const modelId = this.options.defaults.model.id;
    const thinkingLevel = this.options.defaults.thinkingLevel ?? "medium";
    const maxTurns = this.options.defaults.maxTurns ?? DEFAULT_MAX_TURNS;

    sql.exec(
      `INSERT INTO dracula_config (id, provider, model_id, thinking_level, max_turns)
       VALUES (1, ?, ?, ?, ?)`,
      provider,
      modelId,
      thinkingLevel,
      maxTurns,
    );

    return { provider, modelId, thinkingLevel, maxTurns };
  }

  async root(update?: DraculaRootUpdate): Promise<void> {
    await this.ensureSetup();
    const current = this.ensureConfigRow();
    const nextProvider = update?.agent?.model?.provider ?? current.provider;
    const nextModelId = update?.agent?.model?.modelId ?? current.modelId;
    const nextThinking = update?.agent?.thinkingLevel ?? current.thinkingLevel;
    const nextMaxTurns = update?.agent?.maxTurns ?? current.maxTurns;

    this.getStorage().sql.exec(
      `UPDATE dracula_config
       SET provider = ?, model_id = ?, thinking_level = ?, max_turns = ?
       WHERE id = 1`,
      nextProvider,
      nextModelId,
      nextThinking,
      nextMaxTurns,
    );
  }

  storageStats(): DraculaStorageStats {
    return readDraculaStorageStats(this.getStorage());
  }

  async wake(): Promise<DraculaWakeSchedule> {
    const runtime = await this.getRuntime();
    return runtime<DraculaWakeSchedule>(this.buildHostCallbacks(), "wake", {});
  }

  private async scheduleWakeJob(wake: DraculaWakeSchedule): Promise<void> {
    const services = this.lifecycleServices;
    if (!services) {
      return;
    }
    try {
      if (wake.active) {
        await services.jobs.push({
          id: WAKE_JOB_ID,
          fn: WAKE_FN,
          time: Date.now() + HEARTBEAT_MS,
          singleflight: true,
          recoveryLoop: true,
        });
      } else if (wake.at !== null) {
        await services.jobs.push({
          id: WAKE_JOB_ID,
          fn: WAKE_FN,
          time: Math.max(Date.now() + 250, wake.at),
          singleflight: true,
          recoveryLoop: true,
        });
      }
    } catch {
      // Best-effort lifecycle alarm arming.
    }
  }

  private saveMediaRef(refKey: string, parts: readonly (TextContent | ImageContent)[]): void {
    this.getStorage().sql.exec(
      "INSERT OR REPLACE INTO dracula_media (ref_key, content_json) VALUES (?, ?)",
      refKey,
      JSON.stringify(parts),
    );
  }

  private loadMediaRef(refKey: string): readonly (TextContent | ImageContent)[] | null {
    const row = this.getStorage()
      .sql.exec<{ readonly content_json: string }>(
        "SELECT content_json FROM dracula_media WHERE ref_key = ?",
        refKey,
      )
      .toArray()[0];
    if (!row) {
      return null;
    }
    try {
      return JSON.parse(row.content_json) as readonly (TextContent | ImageContent)[];
    } catch {
      return null;
    }
  }

  private recordTranscriptEntry(
    session: string,
    kind: string,
    model: readonly EntryModelMessage[],
    data?: JsonValue,
  ): EntryRecord {
    const sql = this.getStorage().sql;
    const now = Date.now();
    sql.exec(
      `INSERT INTO dracula_transcript (session, kind, data, model, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      session,
      kind,
      data !== undefined ? JSON.stringify(data) : null,
      JSON.stringify(model),
      now,
    );
    const seqRow = sql
      .exec<{ readonly seq: number }>("SELECT last_insert_rowid() AS seq")
      .toArray()[0];
    const entry: EntryRecord = {
      id: Number(seqRow?.seq ?? 0),
      kind,
      ...(data !== undefined ? { data } : {}),
      model,
    };
    if (session === ROOT_SESSION_ID) {
      this.notifyWatchers();
    }
    return entry;
  }

  private recordUsage(
    bucket: "models" | "tools",
    key: string,
    usage: AssistantMessage["usage"] | undefined,
  ): void {
    if (!usage) {
      return;
    }
    const input = usage.input ?? 0;
    const output = usage.output ?? 0;
    const cacheRead = usage.cacheRead ?? 0;
    const cacheWrite = usage.cacheWrite ?? 0;
    const totalTokens = usage.totalTokens ?? input + output + cacheRead + cacheWrite;
    const costInput = usage.cost?.input ?? 0;
    const costOutput = usage.cost?.output ?? 0;
    const costCacheRead = usage.cost?.cacheRead ?? 0;
    const costCacheWrite = usage.cost?.cacheWrite ?? 0;
    const costTotal = usage.cost?.total ?? costInput + costOutput + costCacheRead + costCacheWrite;

    this.getStorage().sql.exec(
      `INSERT INTO dracula_usage
         (bucket, key, input, output, cache_read, cache_write, total_tokens,
          cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (bucket, key) DO UPDATE SET
         input = input + excluded.input,
         output = output + excluded.output,
         cache_read = cache_read + excluded.cache_read,
         cache_write = cache_write + excluded.cache_write,
         total_tokens = total_tokens + excluded.total_tokens,
         cost_input = cost_input + excluded.cost_input,
         cost_output = cost_output + excluded.cost_output,
         cost_cache_read = cost_cache_read + excluded.cost_cache_read,
         cost_cache_write = cost_cache_write + excluded.cost_cache_write,
         cost_total = cost_total + excluded.cost_total`,
      bucket,
      key,
      input,
      output,
      cacheRead,
      cacheWrite,
      totalTokens,
      costInput,
      costOutput,
      costCacheRead,
      costCacheWrite,
      costTotal,
    );
  }

  snapshotUsage(): UsageState {
    const rows = this.getStorage()
      .sql.exec<{
        readonly bucket: string;
        readonly key: string;
        readonly input: number;
        readonly output: number;
        readonly cache_read: number;
        readonly cache_write: number;
        readonly total_tokens: number;
        readonly cost_input: number;
        readonly cost_output: number;
        readonly cost_cache_read: number;
        readonly cost_cache_write: number;
        readonly cost_total: number;
      }>("SELECT * FROM dracula_usage")
      .toArray();

    const models: Record<string, UsageBucket> = {};
    const tools: Record<string, UsageBucket> = {};

    for (const row of rows) {
      const bucket: UsageBucket = {
        input: Number(row.input),
        output: Number(row.output),
        cacheRead: Number(row.cache_read),
        cacheWrite: Number(row.cache_write),
        totalTokens: Number(row.total_tokens),
        cost: {
          input: Number(row.cost_input),
          output: Number(row.cost_output),
          cacheRead: Number(row.cost_cache_read),
          cacheWrite: Number(row.cost_cache_write),
          total: Number(row.cost_total),
        },
      };
      if (row.bucket === "tools") {
        tools[row.key] = bucket;
      } else {
        models[row.key] = bucket;
      }
    }

    return { models, tools };
  }

  snapshotLive(): LiveState {
    if (this.liveState.run !== undefined || this.liveState.runFailure !== undefined) {
      return this.liveState;
    }
    const row = this.getStorage()
      .sql.exec<{ readonly last_failure: string | null }>(
        "SELECT last_failure FROM dracula_live_meta WHERE id = 1",
      )
      .toArray()[0];
    if (row?.last_failure) {
      try {
        const parsed = JSON.parse(row.last_failure) as LiveRunFailure;
        return { runFailure: parsed };
      } catch {
        // Ignore corrupt failure cache.
      }
    }
    return {};
  }

  private setLastFailure(failure: LiveRunFailure | undefined): void {
    this.getStorage().sql.exec(
      `INSERT INTO dracula_live_meta (id, last_failure) VALUES (1, ?)
       ON CONFLICT (id) DO UPDATE SET last_failure = excluded.last_failure`,
      failure ? JSON.stringify(failure) : null,
    );
  }

  private updateLive(next: LiveState, forceNotify = false): void {
    this.liveState = next;
    const minInterval = this.setupState?.progress?.partialIntervalMs ?? 0;
    const now = Date.now();
    if (forceNotify || minInterval === 0 || now - this.lastPartialPushAt >= minInterval) {
      this.lastPartialPushAt = now;
      this.notifyWatchers();
    }
  }

  private notifyWatchers(): void {
    if (this.watchers.size === 0) {
      return;
    }
    for (const watcher of this.watchers) {
      if (watcher.closed || !watcher.listener) {
        continue;
      }
      const entries = this.readTranscriptWindow(ROOT_SESSION_ID, watcher.min);
      (watcher.handle as { value: ConversationView }).value = {
        entries,
        docs: { "pi.live": this.snapshotLive() },
      };
      void Promise.resolve(watcher.listener({ kind: "value" })).catch(() => {
        // Ignore disconnected stream listeners.
      });
    }
  }

  private readTranscriptWindow(session: string, min: number): readonly EntryRecord[] {
    const rows = this.getStorage()
      .sql.exec<{
        readonly seq: number;
        readonly kind: string;
        readonly data: string | null;
        readonly model: string;
      }>(
        `SELECT seq, kind, data, model FROM (
           SELECT seq, kind, data, model FROM dracula_transcript
           WHERE session = ?
           ORDER BY seq DESC
           LIMIT ?
         ) ORDER BY seq ASC`,
        session,
        Math.max(1, min),
      )
      .toArray();
    return rows.map((r) => ({
      id: Number(r.seq),
      kind: r.kind,
      ...(r.data !== null ? { data: JSON.parse(r.data) as JsonValue } : {}),
      model: JSON.parse(r.model) as readonly EntryModelMessage[],
    }));
  }

  async messages(session = ROOT_SESSION_ID): Promise<readonly EntryRecord[]> {
    const rows = this.getStorage()
      .sql.exec<{
        readonly seq: number;
        readonly kind: string;
        readonly data: string | null;
        readonly model: string;
      }>(
        "SELECT seq, kind, data, model FROM dracula_transcript WHERE session = ? ORDER BY seq ASC",
        session,
      )
      .toArray();
    return rows.map((r) => ({
      id: Number(r.seq),
      kind: r.kind,
      ...(r.data !== null ? { data: JSON.parse(r.data) as JsonValue } : {}),
      model: JSON.parse(r.model) as readonly EntryModelMessage[],
    }));
  }

  async readEntries(options: {
    readonly session?: string;
    readonly order?: "ascending" | "descending";
    readonly minEntryId?: number;
    readonly limit?: number;
  }): Promise<readonly EntryRecord[]> {
    const session = options.session ?? ROOT_SESSION_ID;
    const order = options.order === "ascending" ? "ASC" : "DESC";
    const limit = Math.max(1, Math.min(options.limit ?? 500, 2000));
    const rows =
      options.minEntryId !== undefined
        ? this.getStorage()
            .sql.exec<{
              readonly seq: number;
              readonly kind: string;
              readonly data: string | null;
              readonly model: string;
            }>(
              `SELECT seq, kind, data, model FROM dracula_transcript
               WHERE session = ? AND seq >= ?
               ORDER BY seq ${order}
               LIMIT ?`,
              session,
              options.minEntryId,
              limit,
            )
            .toArray()
        : this.getStorage()
            .sql.exec<{
              readonly seq: number;
              readonly kind: string;
              readonly data: string | null;
              readonly model: string;
            }>(
              `SELECT seq, kind, data, model FROM dracula_transcript
               WHERE session = ?
               ORDER BY seq ${order}
               LIMIT ?`,
              session,
              limit,
            )
            .toArray();

    return rows.map((r) => ({
      id: Number(r.seq),
      kind: r.kind,
      ...(r.data !== null ? { data: JSON.parse(r.data) as JsonValue } : {}),
      model: JSON.parse(r.model) as readonly EntryModelMessage[],
    }));
  }

  async watchConversation(
    options: { readonly min?: number } = {},
  ): Promise<WatchHandle<ConversationView>> {
    const min = options.min ?? 400;
    const initialEntries = this.readTranscriptWindow(ROOT_SESSION_ID, min);
    let resolveClosed!: (end: WatchEnd) => void;
    const closed = new Promise<WatchEnd>((resolve) => {
      resolveClosed = resolve;
    });

    const watcher: WatcherEntry = {
      min,
      listener: null,
      closed: false,
      resolveClosed,
      handle: null as unknown as WatchHandle<ConversationView>,
    };

    const handle: WatchHandle<ConversationView> = {
      value: {
        entries: initialEntries,
        docs: { "pi.live": this.snapshotLive() },
      },
      closed,
      start: (listener) => {
        watcher.listener = listener as (call: { readonly kind: "value" }) => void | Promise<void>;
        this.watchers.add(watcher);
      },
      stop: async (): Promise<WatchEnd> => {
        const end: WatchEnd = { kind: "stopped" };
        if (watcher.closed) {
          return end;
        }
        watcher.closed = true;
        this.watchers.delete(watcher);
        watcher.resolveClosed(end);
        return end;
      },
    };
    (watcher as { handle: WatchHandle<ConversationView> }).handle = handle;
    return handle;
  }

  session(sessionId = ROOT_SESSION_ID): {
    readonly busy: () => Promise<boolean>;
    readonly entries: (
      query: { readonly order?: "ascending" | "descending"; readonly minEntryId?: number },
      limit?: number,
    ) => Promise<{ readonly items: readonly EntryRecord[] }>;
  } {
    return {
      busy: async () => this.isBusy(),
      entries: async (query, limit = 100) => ({
        items: await this.readEntries({
          session: sessionId,
          order: query.order ?? "descending",
          minEntryId: query.minEntryId,
          limit,
        }),
      }),
    };
  }

  async isBusy(): Promise<boolean> {
    if (this.activeRunId !== null) {
      return true;
    }
    const pendingOps = this.getStorage()
      .sql.exec<{ readonly c: number }>(
        "SELECT COUNT(*) AS c FROM dracula_ops WHERE session = ? AND status IN ('queued', 'running')",
        ROOT_SESSION_ID,
      )
      .toArray()[0];
    if (Number(pendingOps?.c ?? 0) > 0) {
      return true;
    }
    const followups = this.getStorage()
      .sql.exec<{ readonly c: number }>("SELECT COUNT(*) AS c FROM dracula_followup_queue")
      .toArray()[0];
    return Number(followups?.c ?? 0) > 0;
  }

  async pending(filter?: {
    readonly session?: string;
  }): Promise<readonly DraculaPendingOperation[]> {
    const session = filter?.session ?? ROOT_SESSION_ID;
    const rows = this.getStorage()
      .sql.exec<{
        readonly operation_id: string;
        readonly session: string;
        readonly status: string;
      }>(
        "SELECT operation_id, session, status FROM dracula_ops WHERE session = ? AND status IN ('queued', 'running') ORDER BY created_at ASC",
        session,
      )
      .toArray();
    return rows.map((r) => ({
      operationId: r.operation_id,
      session: r.session,
      status: r.status === "running" ? "running" : "queued",
    }));
  }

  private notifyOpWaiters(operationId: string): void {
    const waiters = this.opWaiters.get(operationId);
    if (!waiters) {
      return;
    }
    this.opWaiters.delete(operationId);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private readOpResult(operationId: string): DraculaOperationResult | null {
    const row = this.getStorage()
      .sql.exec<{
        readonly operation_id: string;
        readonly session: string;
        readonly status: string;
        readonly reason: string | null;
        readonly text: string | null;
      }>(
        "SELECT operation_id, session, status, reason, text FROM dracula_ops WHERE operation_id = ?",
        operationId,
      )
      .toArray()[0];
    if (!row || (row.status !== "done" && row.status !== "unanswered")) {
      return null;
    }
    return {
      operationId: row.operation_id,
      session: row.session,
      status: row.status,
      ...(row.reason !== null ? { reason: row.reason } : {}),
      ...(row.text !== null ? { text: row.text } : {}),
    };
  }

  private settleOperation(
    operationId: string,
    status: "done" | "unanswered",
    details: { readonly text?: string; readonly reason?: string },
  ): void {
    this.getStorage().sql.exec(
      `UPDATE dracula_ops SET status = ?, text = ?, reason = ?, updated_at = ?
       WHERE operation_id = ?`,
      status,
      details.text ?? null,
      details.reason ?? null,
      Date.now(),
      operationId,
    );
    this.activeOperationIds.delete(operationId);
    this.notifyOpWaiters(operationId);
  }

  private async buildSystemInstructions(registry: Registry): Promise<string> {
    const parts: string[] = [];
    for (const s of registry.sections()) {
      const rendered = await s.render();
      if (rendered && rendered.trim().length > 0) {
        parts.push(rendered.trim());
      }
    }
    return parts.join("\n\n");
  }

  private buildDraculaAgentBinding(params: {
    readonly id: string;
    readonly instructions: string;
    readonly model: ModelRef;
    readonly thinkingLevel: ModelThinkingLevel;
    readonly maxTurns: number;
    readonly tools: readonly { readonly tool: ToolRegistration; readonly group?: string }[];
    readonly compaction?: DraculaCompactionSettings;
    readonly retry?: DraculaModelRetryPolicy;
    readonly contextWindowTokens?: number;
  }): Record<string, unknown> {
    const toolSpecs = params.tools.map(({ tool: t, group }) => ({
      name: t.name,
      version: "1",
      description: t.description.slice(0, 1024),
      input_schema: true,
      retry: t.replay === "safe" ? "ReadOnly" : "Never",
      execution: t.executionMode === "sequential" ? "Sequential" : "Parallel",
      requires_approval: false,
      deferred: Boolean(t.deferred),
      group: group ?? "",
      output_limits: t.outputLimits
        ? {
            max_bytes: t.outputLimits.maxBytes ?? null,
            max_lines: t.outputLimits.maxLines ?? null,
            retain: t.outputLimits.retain === "tail" ? "Tail" : "Head",
          }
        : null,
    }));

    const contextWindow =
      params.compaction?.enabled && params.contextWindowTokens && params.contextWindowTokens >= 4096
        ? {
            tokens: params.contextWindowTokens,
            reserve_tokens: Math.min(
              params.compaction.reserveTokens,
              Math.floor(params.contextWindowTokens / 3),
            ),
            keep_recent_tokens: Math.min(
              params.compaction.keepRecentTokens,
              Math.floor(params.contextWindowTokens / 3),
            ),
            summary_tokens: Math.min(
              params.compaction.summaryTokens ?? 4_096,
              Math.floor(params.compaction.reserveTokens / 2),
            ),
          }
        : null;

    return {
      id: params.id,
      instructions: params.instructions,
      config: {
        model: params.model.modelId,
        temperature: null,
        route: `bridge:${params.model.provider}/${params.model.modelId}`,
        reasoning_effort: params.thinkingLevel === "off" ? null : params.thinkingLevel,
      },
      limits: {
        max_model_calls: Math.max(1, params.maxTurns),
        max_tool_calls: Math.max(16, params.maxTurns * 8),
        max_tokens: 4_000_000,
        max_parallel_tools: 6,
        max_response_bytes: 1_048_576,
        max_tool_output_bytes: 262_144,
        max_context_bytes: 2_097_152,
        operation_timeout_ms: this.setupState?.streamTimeoutMs ?? DEFAULT_TIMEOUT_MS,
        cleanup_timeout_ms: 1_000,
        active_budget_ms: 900_000,
      },
      retry: params.retry
        ? {
            max_retries: Math.max(0, Math.trunc(params.retry.maxRetries)),
            initial_delay_ms: Math.max(1, Math.trunc(params.retry.initialDelayMs ?? 500)),
            max_delay_ms: Math.max(1, Math.trunc(params.retry.maxDelayMs ?? 30_000)),
            multiplier: Math.max(1, Math.trunc(params.retry.multiplier ?? 2)),
          }
        : { max_retries: 0, initial_delay_ms: 500, max_delay_ms: 30_000, multiplier: 2 },
      tools: toolSpecs,
      subagents: [],
      context_window: contextWindow,
      memory: null,
      input_schema: true,
      output_schema: { type: "string" },
    };
  }

  private resolvePiAiModel(models: Models, ref: ModelRef): Model<Api> | undefined {
    const direct = models.getModel(ref.provider, ref.modelId);
    if (direct) {
      return direct;
    }
    const list = models.getModels(ref.provider);
    return list.find((m) => m.id === ref.modelId) ?? list[0];
  }

  private reconstructMessages(
    history: readonly DraculaHistoryEntry[],
    toolCallNames: Map<string, string>,
  ): Message[] {
    const out: Message[] = [];
    const now = Date.now();

    for (const entry of history) {
      if ("Input" in entry) {
        const val = entry.Input["0"];
        if (typeof val === "string" && val.startsWith(MEDIA_SENTINEL_PREFIX)) {
          const refKey = val.slice(MEDIA_SENTINEL_PREFIX.length);
          const media = this.loadMediaRef(refKey);
          out.push({
            role: "user",
            content: media ? [...media] : [{ type: "text", text: "" }],
            timestamp: now,
          });
        } else {
          const text = typeof val === "string" ? val : JSON.stringify(val ?? "");
          out.push({ role: "user", content: [{ type: "text", text }], timestamp: now });
        }
      } else if ("Steering" in entry) {
        out.push({
          role: "user",
          content: [{ type: "text", text: entry.Steering["0"].instruction }],
          timestamp: now,
        });
      } else if ("Compaction" in entry) {
        out.push({
          role: "user",
          content: [
            {
              type: "text",
              text: `Earlier conversation summary:\n<summary>\n${entry.Compaction.summary}\n</summary>`,
            },
          ],
          timestamp: now,
        });
      } else if ("Exchange" in entry) {
        const reply = entry.Exchange.response.reply;
        if ("Final" in reply) {
          const val = reply.Final["0"];
          const text = typeof val === "string" ? val : JSON.stringify(val ?? "");
          out.push({
            role: "assistant",
            content: [{ type: "text", text }],
            api: "openai-completions",
            provider: "dracula",
            model: "dracula",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: now,
          } as AssistantMessage);
        } else if ("Tools" in reply) {
          const calls = reply.Tools["0"];
          const content: ToolCall[] = calls.map((c) => {
            toolCallNames.set(c.id, c.name);
            return {
              type: "toolCall",
              id: c.id,
              name: c.name,
              arguments: parseToolArgs(c.arguments),
            };
          });
          out.push({
            role: "assistant",
            content,
            api: "openai-completions",
            provider: "dracula",
            model: "dracula",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "toolUse",
            timestamp: now,
          } as AssistantMessage);

          for (const res of entry.Exchange.results) {
            const toolName = toolCallNames.get(res.call_id) ?? "tool";
            let parts: (TextContent | ImageContent)[];
            if (typeof res.value === "string" && res.value.startsWith(MEDIA_SENTINEL_PREFIX)) {
              const media = this.loadMediaRef(res.value.slice(MEDIA_SENTINEL_PREFIX.length));
              parts = media ? [...media] : [{ type: "text", text: "" }];
            } else {
              const text =
                typeof res.value === "string" ? res.value : JSON.stringify(res.value ?? "");
              parts = [{ type: "text", text }];
            }
            out.push({
              role: "toolResult",
              toolCallId: res.call_id,
              toolName,
              content: parts,
              isError: res.is_error,
              timestamp: now,
            } as ToolResultMessage);
          }
        }
      }
    }

    return out;
  }

  /** Record any Blood built-in tool results (e.g. `tool_search`) into the watcher transcript. */
  private syncBuiltinToolTranscript(
    sessionId: string,
    history: readonly DraculaHistoryEntry[],
  ): void {
    for (const entry of history) {
      if (!("Exchange" in entry)) {
        continue;
      }
      const reply = entry.Exchange.response.reply;
      if (!("Tools" in reply)) {
        continue;
      }
      const callsById = new Map(reply.Tools["0"].map((c) => [c.id, c.name]));
      for (const res of entry.Exchange.results) {
        const name = callsById.get(res.call_id);
        if (name !== "tool_search" || this.recordedBuiltinToolIds.has(res.call_id)) {
          continue;
        }
        this.recordedBuiltinToolIds.add(res.call_id);
        const text =
          typeof res.value === "object" &&
          res.value !== null &&
          "summary" in res.value &&
          typeof (res.value as { readonly summary?: unknown }).summary === "string"
            ? (res.value as { readonly summary: string }).summary
            : typeof res.value === "string"
              ? res.value
              : JSON.stringify(res.value ?? "");
        this.recordToolResultTranscript(
          sessionId,
          res.call_id,
          name,
          [{ type: "text", text }],
          res.is_error,
        );
      }
    }
  }

  private buildHostCallbacks(options?: {
    readonly signal?: AbortSignal;
    readonly sessionId?: string;
    readonly isScout?: boolean;
    readonly tools?: readonly ToolRegistration[];
    readonly modelRef?: ModelRef;
    readonly thinkingLevel?: ModelThinkingLevel;
    readonly maxTurns?: number;
    readonly usageBucket?: { readonly bucket: "models" | "tools"; readonly key: string };
  }) {
    const storage = this.getStorage();
    const sessionId = options?.sessionId ?? ROOT_SESSION_ID;
    const isScout = options?.isScout ?? false;

    return {
      storage,
      now: () => Date.now(),
      monoNs: () => performance.now() * 1_000_000,
      onProgress: (_runId: string, event: unknown) => {
        if (
          typeof event === "object" &&
          event !== null &&
          (event as { readonly kind?: string }).kind === "trace_span" &&
          "span" in event &&
          (event as { readonly span?: DraculaSpanRecord }).span
        ) {
          this.setupState?.onSpan?.((event as { readonly span: DraculaSpanRecord }).span);
        }
      },
      modelFetch: async (req: {
        readonly url: string;
        readonly body: Uint8Array;
        readonly timeoutMs: number;
        readonly maxBytes: number;
      }): Promise<string> => {
        const setup = await this.ensureSetup();
        const bridgeReq = JSON.parse(textDecoder.decode(req.body)) as BridgeModelRequest;
        const cfg = this.ensureConfigRow();
        const modelRef = options?.modelRef ?? { provider: cfg.provider, modelId: cfg.modelId };
        const thinkingLevel = options?.thinkingLevel ?? cfg.thinkingLevel;
        const maxTurns = options?.maxTurns ?? cfg.maxTurns;
        const model = this.resolvePiAiModel(setup.models, modelRef);

        if (!model) {
          this.lastProviderError = {
            provider: modelRef.provider,
            detail: `${modelRef.provider}/${modelRef.modelId} not found`,
          };
          return JSON.stringify({
            kind: "failure",
            error: `Model ${modelRef.provider}/${modelRef.modelId} unavailable`,
            usage: { input: 0, output: 0 },
          });
        }

        if (!isScout) {
          this.syncBuiltinToolTranscript(sessionId, bridgeReq.history);
        }

        const toolCallNames = new Map<string, string>();
        let messages: readonly Message[] = this.reconstructMessages(
          bridgeReq.history,
          toolCallNames,
        );

        const turnsCompleted = Math.max(0, bridgeReq.turn - 1);
        for (const h of setup.registry.hooks()) {
          if (h.kind === "beforeRequest") {
            const mod = await h.run({
              messages,
              turns: turnsCompleted,
              maxTurns,
              isScout,
            });
            if (mod?.messages) {
              messages = mod.messages;
            }
          }
        }

        // Blood's `project_model_binding()` already filters deferred tools and injects `tool_search`.
        const availableByName = new Map(
          (options?.tools ?? setup.registry.tools().map((e) => e.tool)).map((t) => [t.name, t]),
        );
        const bloodTools = Array.isArray(bridgeReq.binding.tools) ? bridgeReq.binding.tools : [];
        const visibleTools: PiAiTool[] = bridgeReq.allow_tool_calls
          ? bloodTools.map((spec) => {
              const reg = availableByName.get(spec.name);
              return reg
                ? { name: reg.name, description: reg.description, parameters: reg.parameters }
                : {
                    name: spec.name,
                    description: spec.description ?? "",
                    parameters: (spec.input_schema ?? {
                      type: "object",
                    }) as PiAiTool["parameters"],
                  };
            })
          : [];

        const systemPrompt =
          typeof bridgeReq.binding.instructions === "string" ? bridgeReq.binding.instructions : "";

        const context: PiAiContext = {
          systemPrompt,
          messages: [...messages],
          ...(visibleTools.length > 0 ? { tools: visibleTools } : {}),
        };

        const timeoutSignal = AbortSignal.timeout(req.timeoutMs);
        const combinedSignal = options?.signal
          ? AbortSignal.any([timeoutSignal, options.signal])
          : timeoutSignal;

        if (!isScout) {
          this.updateLive(
            {
              run: { id: bridgeReq.run_id, turns: turnsCompleted },
              generation: { message: { role: "assistant", content: [] } },
            },
            true,
          );
        }

        try {
          const stream = setup.models.streamSimple(model, context, {
            signal: combinedSignal,
            ...(thinkingLevel && thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
            ...(setup.cacheRetention ? { cacheRetention: setup.cacheRetention } : {}),
          });

          let partialText = "";
          const partialCalls: {
            readonly type: "toolCall";
            readonly id: string;
            readonly name: string;
            readonly arguments: Record<string, unknown>;
          }[] = [];

          for await (const ev of stream) {
            if (!isScout) {
              if (ev.type === "text_delta") {
                partialText += ev.delta;
                this.updateLive({
                  run: { id: bridgeReq.run_id, turns: turnsCompleted },
                  generation: {
                    message: {
                      role: "assistant",
                      content: [
                        ...(partialText ? [{ type: "text" as const, text: partialText }] : []),
                        ...partialCalls,
                      ],
                    },
                  },
                });
              } else if (ev.type === "toolcall_end") {
                partialCalls.push({
                  type: "toolCall",
                  id: ev.toolCall.id,
                  name: ev.toolCall.name,
                  arguments: ev.toolCall.arguments,
                });
                this.updateLive(
                  {
                    run: { id: bridgeReq.run_id, turns: turnsCompleted },
                    generation: {
                      message: {
                        role: "assistant",
                        content: [
                          ...(partialText ? [{ type: "text" as const, text: partialText }] : []),
                          ...partialCalls,
                        ],
                      },
                    },
                  },
                  true,
                );
              }
            }
          }

          const finalMessage = await stream.result();
          const usageTarget = options?.usageBucket ?? {
            bucket: "models" as const,
            key: `${model.provider}/${model.id}`,
          };
          this.recordUsage(usageTarget.bucket, usageTarget.key, finalMessage.usage);

          if (!isScout) {
            this.recordTranscriptEntry(sessionId, "pi.assistant", [finalMessage]);
          }

          const tokenUsage = {
            input: Math.max(0, Math.trunc(finalMessage.usage?.input ?? 0)),
            output: Math.max(0, Math.trunc(finalMessage.usage?.output ?? 0)),
          };

          if (finalMessage.stopReason === "error" || finalMessage.stopReason === "aborted") {
            const detail = finalMessage.errorMessage ?? finalMessage.stopReason;
            this.lastProviderError = { provider: model.provider, detail };
            return JSON.stringify({
              kind: "failure",
              error: detail,
              usage: tokenUsage,
            });
          }

          const toolCalls = finalMessage.content.filter(
            (p): p is ToolCall => p.type === "toolCall",
          );
          if (toolCalls.length > 0 && bridgeReq.allow_tool_calls) {
            if (!isScout) {
              this.updateLive(
                {
                  run: { id: bridgeReq.run_id, turns: turnsCompleted + 1 },
                  tools: toolCalls.map((c) => ({ callId: c.id, status: "running" })),
                },
                true,
              );
            }
            return JSON.stringify({
              kind: "tools",
              calls: toolCalls.map((c) => ({
                id: c.id,
                name: c.name,
                arguments: JSON.stringify(c.arguments ?? {}),
              })),
              usage: tokenUsage,
            });
          }

          const text = finalMessage.content
            .filter((p): p is TextContent => p.type === "text")
            .map((p) => p.text)
            .join("");

          return JSON.stringify({
            kind: "final",
            value: text,
            usage: tokenUsage,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          this.lastProviderError = { provider: model.provider, detail };
          setup.onReport?.({ kind: "model_error", error });
          return JSON.stringify({
            kind: "failure",
            error: detail,
            usage: { input: 0, output: 0 },
          });
        }
      },
      toolExec: async (req: DraculaToolExecRequest): Promise<DraculaToolExecResponse> => {
        const setup = await this.ensureSetup();
        const availableTools = options?.tools ?? setup.registry.tools().map((e) => e.tool);
        const tool = availableTools.find((t) => t.name === req.name);
        if (!tool) {
          return { kind: "rejected", reason: `Unknown tool: ${req.name}` };
        }

        const api: ToolExecutionApi = {
          conversationId: isScout ? 2 : ROOT_CONVERSATION_ID,
          taskId: req.call_id,
          isScout,
          registry: setup.registry,
          runScout: (scoutReq, signal) => this.runScoutChild(scoutReq, signal),
          details: async () => undefined,
        };

        for (const h of setup.registry.hooks()) {
          if (h.kind === "beforeTool") {
            const check = await h.run(
              { id: req.call_id, name: req.name, arguments: req.arguments },
              api,
            );
            if (check?.block) {
              const blockedText = `Tool call blocked: ${check.block}`;
              if (!isScout) {
                this.recordToolResultTranscript(
                  sessionId,
                  req.call_id,
                  req.name,
                  [{ type: "text", text: blockedText }],
                  true,
                );
              }
              return { kind: "failed", value: blockedText };
            }
          }
        }

        const timeoutSignal = AbortSignal.timeout(req.timeout_ms);
        const signal = options?.signal
          ? AbortSignal.any([timeoutSignal, options.signal])
          : timeoutSignal;

        let result: ToolExecutionResult;
        try {
          result = await tool.execute(req.arguments, api, { abortSignal: signal });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result = { output: [{ type: "text", text: message }], isError: true };
        }

        for (const h of setup.registry.hooks()) {
          if (h.kind === "afterTool") {
            const next = await h.run(
              { id: req.call_id, name: req.name, arguments: req.arguments },
              result,
              api,
            );
            if (next) {
              result = next;
            }
          }
        }

        if (result.waitSignal) {
          return {
            kind: "wait_signal",
            signal_name: result.waitSignal.name,
            signal_key: result.waitSignal.key,
            deadline_ms: result.waitSignal.deadlineMs ?? null,
          };
        }

        if (!isScout) {
          this.recordToolResultTranscript(
            sessionId,
            req.call_id,
            req.name,
            result.output,
            Boolean(result.isError),
          );
          const nextTools: LiveToolSlot[] = (this.liveState.tools ?? []).map((slot) =>
            slot.callId === req.call_id ? { ...slot, status: "done" } : slot,
          );
          this.updateLive({ ...this.liveState, tools: nextTools }, true);
        }

        const hasImage = result.output.some((p) => p.type === "image");
        let wireValue: unknown;
        if (hasImage) {
          const refKey = `tool:${req.run_id}:${req.call_id}`;
          this.saveMediaRef(refKey, result.output);
          wireValue = `${MEDIA_SENTINEL_PREFIX}${refKey}`;
        } else {
          // Blood's `agent/tools.blood` deterministically enforces `ToolSpec.output_limits` on string values.
          wireValue = result.output
            .filter((p): p is TextContent => p.type === "text")
            .map((p) => p.text)
            .join("\n");
        }

        return result.isError
          ? { kind: "failed", value: wireValue }
          : { kind: "complete", value: wireValue };
      },
    };
  }

  private recordToolResultTranscript(
    sessionId: string,
    callId: string,
    toolName: string,
    content: readonly (TextContent | ImageContent)[],
    isError: boolean,
  ): void {
    const msg: ToolResultMessage = {
      role: "toolResult",
      toolCallId: callId,
      toolName,
      content: [...content],
      isError,
      timestamp: Date.now(),
    };
    this.recordTranscriptEntry(sessionId, "pi.toolResult", [msg]);
  }

  /** Run an isolated child scout conversation through Dracula's Blood engine. */
  private async runScoutChild(
    request: ChildScoutRequest,
    signal: AbortSignal,
  ): Promise<ChildScoutResult> {
    await this.ensureSetup();
    const runtime = await this.getRuntime();
    const cfg = this.ensureConfigRow();
    const modelRef = request.model ?? { provider: cfg.provider, modelId: cfg.modelId };
    const thinkingLevel = request.thinkingLevel ?? "low";
    const convKey = `scout:${request.taskId}`;
    const agent = this.buildDraculaAgentBinding({
      id: `dracula-scout-${request.taskId}`,
      instructions: request.instructions,
      model: modelRef,
      thinkingLevel,
      maxTurns: request.maxTurns,
      tools: request.allowedTools.map((tool) => ({ tool })),
    });

    const host = this.buildHostCallbacks({
      signal,
      sessionId: convKey,
      isScout: true,
      tools: request.allowedTools,
      modelRef,
      thinkingLevel,
      maxTurns: request.maxTurns,
      usageBucket: { bucket: "tools", key: "scout" },
    });

    const submitted = await runtime<{ readonly id: string }>(host, "submit", {
      agent,
      conversation: convKey,
      key: `scout:${request.taskId}`,
      input: request.prompt,
      expires_at_ms: null,
    });
    const driven = await runtime<{ readonly state: DraculaRunStateJson }>(host, "drive", {
      agent,
      id: submitted.id,
    });

    const completed = extractCompletedText(driven.state.phase);
    if (completed !== undefined) {
      return { status: "done", text: completed, conversationId: convKey };
    }
    const failed = extractFailureReason(driven.state.phase);
    return {
      status: "unanswered",
      reason: failed?.reason ?? "unknown",
      conversationId: convKey,
    };
  }

  private async buildCurrentRootAgent(): Promise<Record<string, unknown>> {
    const setup = await this.ensureSetup();
    const cfg = this.ensureConfigRow();
    const model = this.resolvePiAiModel(setup.models, {
      provider: cfg.provider,
      modelId: cfg.modelId,
    });
    const instructions = await this.buildSystemInstructions(setup.registry);
    const tools = setup.registry.tools().map((entry) => ({
      tool: entry.tool,
      group: entry.extension.namespace?.name ?? entry.extension.name,
    }));
    return this.buildDraculaAgentBinding({
      id: this.options.agentId ?? "dracula-root",
      instructions,
      model: { provider: cfg.provider, modelId: cfg.modelId },
      thinkingLevel: cfg.thinkingLevel,
      maxTurns: cfg.maxTurns,
      tools,
      compaction: setup.compaction,
      retry: setup.retry,
      contextWindowTokens: model?.contextWindow,
    });
  }

  private async drainSteerInbox(runId: string): Promise<boolean> {
    const sql = this.getStorage().sql;
    const rows = sql
      .exec<{
        readonly operation_id: string;
        readonly instruction: string;
        readonly entry_kind: string | null;
        readonly entry_data: string | null;
        readonly input_json: string;
      }>(
        "SELECT operation_id, instruction, entry_kind, entry_data, input_json FROM dracula_steer_inbox WHERE run_id = ? ORDER BY created_at ASC",
        runId,
      )
      .toArray();
    if (rows.length === 0) {
      return false;
    }

    const runtime = await this.getRuntime();
    let applied = false;
    for (const row of rows) {
      try {
        await runtime(this.buildHostCallbacks(), "steer", {
          id: runId,
          key: row.operation_id,
          instruction: row.instruction,
        });
        const input = JSON.parse(row.input_json) as UserInput;
        const entryKind = row.entry_kind ?? "pi.user";
        const entryData = row.entry_data ? (JSON.parse(row.entry_data) as JsonValue) : undefined;
        this.recordTranscriptEntry(
          ROOT_SESSION_ID,
          entryKind,
          [{ role: "user", content: userInputToParts(input) }],
          entryData,
        );
        this.activeOperationIds.add(row.operation_id);
        sql.exec(
          "UPDATE dracula_ops SET run_id = ?, status = 'running', updated_at = ? WHERE operation_id = ?",
          runId,
          Date.now(),
          row.operation_id,
        );
        applied = true;
      } catch {
        // Run may already be terminal; will fall through to follow-up handling if needed.
      }
      sql.exec(
        "DELETE FROM dracula_steer_inbox WHERE run_id = ? AND operation_id = ?",
        runId,
        row.operation_id,
      );
    }
    return applied;
  }

  private kickDrive(): Promise<void> {
    if (this.driving) {
      return this.driving;
    }
    const task = this.driveLoop()
      .catch((error) => {
        const msg = error instanceof Error ? error.message : String(error);
        if (!msg.includes("Stale")) {
          this.setupState?.onReport?.({ kind: "drive_error", error });
        }
      })
      .finally(() => {
        if (this.driving === task) {
          this.driving = null;
        }
        this.driveAbort = null;
      });
    this.driving = task;
    return task;
  }

  private async driveLoop(): Promise<void> {
    const runtime = await this.getRuntime();
    const sql = this.getStorage().sql;

    for (let pass = 0; pass < 32; pass += 1) {
      const openRun = sql
        .exec<{ readonly id: string }>(
          "SELECT id FROM agent_records WHERE collection = 'runs' AND bucket = ? AND done = 0 ORDER BY rowid ASC LIMIT 1",
          ROOT_CONVERSATION_KEY,
        )
        .toArray()[0];

      if (!openRun) {
        const nextFollowUp = sql
          .exec<{
            readonly seq: number;
            readonly operation_id: string;
            readonly input_json: string;
            readonly entry_kind: string | null;
            readonly entry_data: string | null;
          }>(
            "SELECT seq, operation_id, input_json, entry_kind, entry_data FROM dracula_followup_queue ORDER BY seq ASC LIMIT 1",
          )
          .toArray()[0];
        if (!nextFollowUp) {
          this.activeRunId = null;
          this.updateLive({}, true);
          await this.scheduleWakeJob(await this.wake());
          return;
        }

        sql.exec("DELETE FROM dracula_followup_queue WHERE seq = ?", nextFollowUp.seq);
        const input = JSON.parse(nextFollowUp.input_json) as UserInput;
        const entryKind = nextFollowUp.entry_kind ?? "pi.user";
        const entryData = nextFollowUp.entry_data
          ? (JSON.parse(nextFollowUp.entry_data) as JsonValue)
          : undefined;
        await this.submitFreshRun(nextFollowUp.operation_id, input, {
          kind: entryKind,
          ...(entryData !== undefined ? { data: entryData } : {}),
        });
        continue;
      }

      const runId = openRun.id;
      this.activeRunId = runId;
      await this.drainSteerInbox(runId);

      const agent = await this.loadRunBindingOrCurrent(runId);
      const abort = new AbortController();
      this.driveAbort = abort;
      this.lastProviderError = undefined;

      let state: DraculaRunStateJson | null = null;
      try {
        const res = await runtime<{
          readonly state: DraculaRunStateJson;
          readonly wake: DraculaWakeSchedule;
        }>(this.buildHostCallbacks({ signal: abort.signal }), "drive", {
          agent,
          id: runId,
        });
        state = res.state;
      } catch (error) {
        if (error instanceof DraculaInvokeError && error.dracula.Store?.["0"] === "Stale") {
          const st = await runtime<{ readonly state: DraculaRunStateJson }>(
            this.buildHostCallbacks(),
            "status",
            { id: runId },
          );
          state = st.state;
        } else {
          throw error;
        }
      } finally {
        if (this.driveAbort === abort) {
          this.driveAbort = null;
        }
      }

      if (state && !isTerminalPhase(state.phase)) {
        const steered = await this.drainSteerInbox(runId);
        if (steered) {
          continue;
        }
        await this.scheduleWakeJob(await this.wake());
        return;
      }

      if (state) {
        const linkedOps = sql
          .exec<{ readonly operation_id: string }>(
            "SELECT operation_id FROM dracula_ops WHERE run_id = ? AND status IN ('queued', 'running')",
            runId,
          )
          .toArray()
          .map((r) => r.operation_id);

        this.activeRunId = null;
        const completedText = extractCompletedText(state.phase);
        if (completedText !== undefined) {
          this.setLastFailure(undefined);
          this.updateLive({}, true);
          for (const opId of linkedOps) {
            this.settleOperation(opId, "done", { text: completedText });
          }
        } else {
          const failure = extractFailureReason(state.phase) ?? { reason: "unknown" };
          const providerErr = this.lastProviderError as
            | { readonly provider: string; readonly detail: string }
            | undefined;
          const detail = providerErr?.detail ?? failure.detail;
          const liveFailure: LiveRunFailure = {
            reason: failure.reason,
            ...(detail ? { detail } : {}),
          };
          this.setLastFailure(liveFailure);
          this.updateLive({ runFailure: liveFailure }, true);
          for (const h of this.setupState?.registry.hooks() ?? []) {
            if (h.kind === "afterFailedRun") {
              await h.run(liveFailure);
            }
          }
          for (const opId of linkedOps) {
            this.settleOperation(opId, "unanswered", { reason: failure.reason });
          }
        }
      }
    }
  }

  private async loadRunBindingOrCurrent(runId: string): Promise<Record<string, unknown>> {
    const sql = this.getStorage().sql;
    const runRow = sql
      .exec<{ readonly bucket: string; readonly body: string }>(
        "SELECT bucket, body FROM agent_records WHERE collection = 'runs' AND id = ?",
        runId,
      )
      .toArray()[0];
    if (runRow) {
      try {
        const checkpoint = JSON.parse(runRow.body) as { readonly key?: string };
        if (checkpoint.key) {
          const reqId = JSON.stringify([runRow.bucket, checkpoint.key]);
          const accRow = sql
            .exec<{ readonly body: string }>(
              "SELECT body FROM agent_records WHERE collection = 'accepted' AND id = ?",
              reqId,
            )
            .toArray()[0];
          if (accRow) {
            const accepted = JSON.parse(accRow.body) as {
              readonly binding?: Record<string, unknown>;
            };
            if (accepted.binding) {
              return accepted.binding;
            }
          }
        }
      } catch {
        // Fall back to freshly constructed root agent binding.
      }
    }
    return this.buildCurrentRootAgent();
  }

  private async submitFreshRun(
    operationId: string,
    input: UserInput,
    entry?: InputEntry,
    traceparent?: string,
  ): Promise<{ readonly runId: string; readonly wake: DraculaWakeSchedule }> {
    const runtime = await this.getRuntime();
    const agent = await this.buildCurrentRootAgent();
    const parts = userInputToParts(input);
    const hasImage = parts.some((p) => p.type === "image");
    let wireInput: unknown;
    if (hasImage) {
      const refKey = `input:${operationId}`;
      this.saveMediaRef(refKey, parts);
      wireInput = `${MEDIA_SENTINEL_PREFIX}${refKey}`;
    } else {
      wireInput = userInputToText(input);
    }

    const res = await runtime<{ readonly id: string; readonly wake: DraculaWakeSchedule }>(
      this.buildHostCallbacks(),
      "submit",
      {
        agent,
        conversation: ROOT_CONVERSATION_KEY,
        key: operationId,
        input: wireInput,
        expires_at_ms: null,
        traceparent: traceparent ?? null,
      },
    );

    const entryKind = entry?.kind ?? "pi.user";
    this.recordTranscriptEntry(
      ROOT_SESSION_ID,
      entryKind,
      [{ role: "user", content: parts }],
      entry?.data,
    );
    this.setLastFailure(undefined);

    this.getStorage().sql.exec(
      `INSERT INTO dracula_ops
         (operation_id, session, run_id, status, entry_kind, entry_data, created_at, updated_at)
       VALUES (?, ?, ?, 'running', ?, ?, ?, ?)
       ON CONFLICT (operation_id) DO UPDATE SET
         run_id = excluded.run_id,
         status = 'running',
         updated_at = excluded.updated_at`,
      operationId,
      ROOT_SESSION_ID,
      res.id,
      entryKind,
      entry?.data !== undefined ? JSON.stringify(entry.data) : null,
      Date.now(),
      Date.now(),
    );
    this.activeOperationIds.add(operationId);
    this.activeRunId = res.id;
    await this.scheduleWakeJob(res.wake);
    return { runId: res.id, wake: res.wake };
  }

  async submit(input: UserInput, options: DraculaSubmitOptions = {}): Promise<DraculaReceipt> {
    await this.ensureSetup();
    const session = options.session ?? ROOT_SESSION_ID;
    const operationId = options.operationId ?? crypto.randomUUID();
    const whenBusy = options.whenBusy ?? "followUp";
    const sql = this.getStorage().sql;

    const existing = sql
      .exec<{ readonly operation_id: string }>(
        "SELECT operation_id FROM dracula_ops WHERE operation_id = ?",
        operationId,
      )
      .toArray()[0];
    if (existing) {
      return { operationId, session, accepted: false };
    }

    const busy = await this.isBusy();
    if (!busy) {
      await this.submitFreshRun(operationId, input, options.entry, options.traceparent);
      void this.kickDrive();
      return { operationId, session, accepted: true };
    }

    if (whenBusy === "reject") {
      throw new Error("ConversationBusy");
    }

    const now = Date.now();
    const entryKind = options.entry?.kind ?? "pi.user";
    const entryData = options.entry?.data !== undefined ? JSON.stringify(options.entry.data) : null;

    if (whenBusy === "steer") {
      const openRun =
        this.activeRunId ??
        sql
          .exec<{ readonly id: string }>(
            "SELECT id FROM agent_records WHERE collection = 'runs' AND bucket = ? AND done = 0 ORDER BY rowid DESC LIMIT 1",
            ROOT_CONVERSATION_KEY,
          )
          .toArray()[0]?.id;

      if (openRun) {
        sql.exec(
          `INSERT INTO dracula_ops
             (operation_id, session, run_id, status, entry_kind, entry_data, created_at, updated_at)
           VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`,
          operationId,
          session,
          openRun,
          entryKind,
          entryData,
          now,
          now,
        );
        sql.exec(
          `INSERT OR IGNORE INTO dracula_steer_inbox
             (run_id, operation_id, instruction, entry_kind, entry_data, input_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          openRun,
          operationId,
          userInputToText(input),
          entryKind,
          entryData,
          JSON.stringify(input),
          now,
        );
        if (!this.driving) {
          void this.kickDrive();
        }
        return { operationId, session, accepted: true };
      }
    }

    sql.exec(
      `INSERT INTO dracula_ops
         (operation_id, session, run_id, status, entry_kind, entry_data, created_at, updated_at)
       VALUES (?, ?, NULL, 'queued', ?, ?, ?, ?)`,
      operationId,
      session,
      entryKind,
      entryData,
      now,
      now,
    );
    sql.exec(
      `INSERT INTO dracula_followup_queue (operation_id, input_json, entry_kind, entry_data, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      operationId,
      JSON.stringify(input),
      entryKind,
      entryData,
      now,
    );
    if (!this.driving) {
      void this.kickDrive();
    }
    return { operationId, session, accepted: true };
  }

  async wait(operationId: string): Promise<DraculaOperationResult> {
    const immediate = this.readOpResult(operationId);
    if (immediate) {
      return immediate;
    }

    if (!this.driving && (await this.isBusy())) {
      void this.kickDrive();
    }

    await new Promise<void>((resolve) => {
      const set = this.opWaiters.get(operationId) ?? new Set<() => void>();
      set.add(resolve);
      this.opWaiters.set(operationId, set);
      if (this.readOpResult(operationId)) {
        this.notifyOpWaiters(operationId);
      }
    });

    return (
      this.readOpResult(operationId) ?? {
        operationId,
        session: ROOT_SESSION_ID,
        status: "unanswered",
        reason: "not_found",
      }
    );
  }

  async prompt(
    input: UserInput,
    options: DraculaSubmitOptions = {},
  ): Promise<DraculaOperationResult> {
    const receipt = await this.submit(input, options);
    return this.wait(receipt.operationId);
  }

  async abort(): Promise<boolean> {
    await this.ensureSetup();
    const sql = this.getStorage().sql;
    const runtime = await this.getRuntime();

    const openRuns = sql
      .exec<{ readonly id: string }>(
        "SELECT id FROM agent_records WHERE collection = 'runs' AND bucket = ? AND done = 0",
        ROOT_CONVERSATION_KEY,
      )
      .toArray();
    const queuedFollowUps = sql
      .exec<{ readonly operation_id: string }>("SELECT operation_id FROM dracula_followup_queue")
      .toArray();

    if (openRuns.length === 0 && queuedFollowUps.length === 0 && !this.driving) {
      return false;
    }

    for (const row of openRuns) {
      try {
        const cancelled = await runtime<{
          readonly state: {
            readonly operations?: readonly {
              readonly call: { readonly id: string };
              readonly status: unknown;
            }[];
          };
        }>(this.buildHostCallbacks(), "cancel", { id: row.id });
        for (const op of cancelled.state.operations ?? []) {
          if (typeof op.status === "object" && op.status !== null && "Unknown" in op.status) {
            await runtime(this.buildHostCallbacks(), "resolve", {
              id: row.id,
              call_id: op.call.id,
              resolution: {
                Reconcile: {
                  "0": { call_id: op.call.id, value: "cancelled by user", is_error: true },
                },
              },
            });
          }
        }
      } catch {
        // Already terminal.
      }
      sql.exec("DELETE FROM dracula_steer_inbox WHERE run_id = ?", row.id);
    }

    this.activeRunId = null;
    this.driveAbort?.abort("aborted");

    sql.exec("DELETE FROM dracula_followup_queue");
    const pendingOps = sql
      .exec<{ readonly operation_id: string }>(
        "SELECT operation_id FROM dracula_ops WHERE status IN ('queued', 'running')",
      )
      .toArray();

    const failure: LiveRunFailure = { reason: "aborted" };
    this.setLastFailure(failure);
    this.updateLive({ runFailure: failure }, true);

    for (const op of pendingOps) {
      this.settleOperation(op.operation_id, "unanswered", { reason: "aborted" });
    }

    await this.scheduleWakeJob(await this.wake());
    return true;
  }

  /** Deliver a typed durable signal `(name, key)` to a paused run and wake it immediately. */
  async deliverSignal(
    runId: string,
    name: string,
    key: string,
    value: unknown,
  ): Promise<DraculaSignalDelivery> {
    await this.ensureSetup();
    const runtime = await this.getRuntime();
    const res = await runtime<{
      readonly delivery: DraculaSignalDelivery;
      readonly wake: DraculaWakeSchedule;
    }>(this.buildHostCallbacks(), "deliver_signal", { id: runId, name, key, value });
    await this.scheduleWakeJob(res.wake);
    if (res.wake.active) {
      void this.kickDrive();
    }
    return res.delivery;
  }

  async waitIdle(): Promise<void> {
    if (this.driving) {
      await this.driving;
    }
  }
}
