import { readFileSync } from "node:fs";

let cachedModule: WebAssembly.Module | undefined;

/**
 * Compiles the bundled Dracula Blood Wasm module in Node.js (e.g. Vitest / local harnesses).
 */
export async function loadDraculaWasm(): Promise<WebAssembly.Module> {
  if (!cachedModule) {
    const bytes = readFileSync(new URL("./dracula.wasm", import.meta.url));
    cachedModule = new WebAssembly.Module(bytes);
  }
  return cachedModule;
}
