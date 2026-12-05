/** What the Mindbody adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy; README: Deploy). */
import { loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Mindbody's Public API v6, without a closing slash. */
  api: string;
  /**
   * The deployment's Mindbody API key (a developer account's, Api-Key header). Mindbody gives a key to a developer
   * account, not to a business: each business (site) activates the integration for its own site instead.
   */
  apiKey: string;
};

export function loadConfig(env: Env, who: AdapterIdentity = { id: "mindbody", tokenPrefix: "mbo" }): Config {
  const kit = loadKitConfig(env, who);
  // Every business's staff login is sent there: https only, or http on this machine (a stand-in).
  const api = serviceUrl(env.MINDBODY_API_BASE?.trim() || "https://api.mindbodyonline.com/public/v6", "MINDBODY_API_BASE", kit.local);
  const apiKey = env.MINDBODY_API_KEY?.trim() ?? "";
  if (!/^[A-Za-z0-9_-]{8,200}$/.test(apiKey)) throw new Error("MINDBODY_API_KEY is required: the API key of the Mindbody developer account this deployment runs under.");
  return { ...kit, api, apiKey };
}
