declare module "*.wasm" {
  const wasmModule: WebAssembly.Module | string;
  export default wasmModule;
}
