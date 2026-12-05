/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** ServiceM8's REST API, without a closing slash: https://api.servicem8.com/api_1.0. */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "servicem8", tokenPrefix: "sm8" });
  // Every business's API key is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.SERVICEM8_API_BASE?.trim() || "https://api.servicem8.com/api_1.0", "SERVICEM8_API_BASE", kit.local) };
}
