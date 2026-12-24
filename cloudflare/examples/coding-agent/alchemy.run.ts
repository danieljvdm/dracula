import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import CodingAgentWorker from "./worker/src/index.ts";

export default Alchemy.Stack(
  "DraculaCodingAgent",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const worker = yield* CodingAgentWorker;
    return { url: worker.url };
  }),
);
