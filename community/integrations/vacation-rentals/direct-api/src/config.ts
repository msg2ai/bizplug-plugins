/** What this adapter reads from its environment: only what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig;

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  // Each host's API address comes with its connection (connect field `api_base`), never from here.
  return loadKitConfig(env, { id: "direct-api", tokenPrefix: "dap" });
}
