import {
  DraculaHost as DraculaHostBase,
  defaultModelFetch,
  getDraculaRuntimeStats,
  workersAiModelFetch,
  type DraculaHostOptions as DraculaHostBaseOptions,
  type DraculaHostStorage,
  type DraculaHttpGetRequest,
  type DraculaKvStorage,
  type DraculaModelFetchRequest,
  type DraculaSignalDelivery,
  type DraculaSpanRecord,
  type DraculaSubmitParams,
  type DraculaWakeSchedule,
  type DraculaWasmSource,
} from "./host.ts";
import { loadDraculaWasm } from "./wasm-loader.ts";

export type DraculaHostOptions = Omit<DraculaHostBaseOptions, "wasm"> & {
  readonly wasm?: DraculaWasmSource;
};

/** `DraculaHost` pre-wired with the bundled `dracula.wasm` module by default. */
export class DraculaHost extends DraculaHostBase {
  constructor(opts: DraculaHostOptions) {
    super({ ...opts, wasm: opts.wasm ?? loadDraculaWasm });
  }
}

export {
  defineAgent,
  defineModel,
  definePlugin,
  defineTool,
  type AgentConfig,
  type CompiledAgent,
  type ContextWindowInput,
  type LimitsInput,
  type ModelConfigInput,
  type OpenAiWireApi,
  type OutputLimitsInput,
  type PluginConfig,
  type RetryPolicyInput,
  type SubagentConfig,
  type ToolConfig,
  type ToolRetryInput,
} from "./config.ts";
export {
  defaultModelFetch,
  getDraculaRuntimeStats,
  workersAiModelFetch,
  type DraculaHostStorage,
  type DraculaHttpGetRequest,
  type DraculaKvStorage,
  type DraculaModelFetchRequest,
  type DraculaSignalDelivery,
  type DraculaSpanRecord,
  type DraculaSubmitParams,
  type DraculaWakeSchedule,
  type DraculaWasmSource,
};
export {
  createDraculaRuntime,
  DRACULA_CAP_AUTHORIZER,
  DRACULA_CAP_COMPACTION,
  DRACULA_CAP_HOOKS,
  DRACULA_CAP_MEMORY,
  DraculaInvokeError,
  initDraculaSchema,
  readDraculaStorageStats,
  type DraculaErrorShape,
  type DraculaHostCallbacks,
  type DraculaLayerCallRequest,
  type DraculaRuntime,
  type DraculaSqlCursor,
  type DraculaSqlExecutor,
  type DraculaSqlStorage,
  type DraculaSqlValue,
  type DraculaStorageStats,
  type DraculaToolExecRequest,
  type DraculaToolExecResponse,
} from "./shim.ts";
export { loadDraculaWasm };
