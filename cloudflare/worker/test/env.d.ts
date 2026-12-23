/// <reference types="@cloudflare/workers-types" />
import type { DraculaEnv } from "../src/index.ts";

declare module "cloudflare:test" {
  interface ProvidedEnv extends DraculaEnv {}
}
