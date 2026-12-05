/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** resOS's REST API with its version, without a closing slash: https://api.resos.com/v1. */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "resos", tokenPrefix: "rso" });
  // Every restaurant's API key is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.RESOS_API_BASE?.trim() || "https://api.resos.com/v1", "RESOS_API_BASE", kit.local) };
}
