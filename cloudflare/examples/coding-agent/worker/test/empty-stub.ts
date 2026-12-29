// Minimal stub for Alchemy deploy-time CLI imports unused at runtime inside workerd.
import * as Layer from "effect/Layer";

export const exec = () => {
  throw new Error("unused in workerd");
};
export const spawn = exec;
export const layer = Layer.empty;
export default {};
