import draculaWasm from "./dracula.wasm";

/**
 * Returns the compiled Dracula Blood Wasm module in Cloudflare Workers (`workerd`),
 * where Wrangler / Alchemy bundles `.wasm` directly as a pre-compiled `WebAssembly.Module`.
 */
export async function loadDraculaWasm(): Promise<WebAssembly.Module> {
  if (!(draculaWasm instanceof WebAssembly.Module)) {
    throw new Error("Expected dracula.wasm to resolve to a compiled WebAssembly.Module");
  }
  return draculaWasm;
}
