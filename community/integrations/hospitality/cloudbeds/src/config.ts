/** What this adapter reads from its environment beyond what every adapter reads (../../kit/README.md: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Cloudbeds' PMS API, with its version and without a closing slash: https://api.cloudbeds.com/api/v1.3. */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "cloudbeds", tokenPrefix: "clb" });
  // Every business's API key is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.CLOUDBEDS_API_BASE?.trim() || "https://api.cloudbeds.com/api/v1.3", "CLOUDBEDS_API_BASE", kit.local) };
}
