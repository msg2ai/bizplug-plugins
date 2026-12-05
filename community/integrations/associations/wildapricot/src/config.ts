/** What the Wild Apricot adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Wild Apricot's Admin API with its version: https://api.wildapricot.org/v2.3 (the 9.14 OpenAPI's server). */
  waApi: string;
  /** Wild Apricot's OAuth token endpoint. */
  waOauth: string;
};

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  const kit = loadKitConfig(env, who);
  // Every organization's API key is sent here: https only, or http on this machine for a stand-in.
  const waApi = serviceUrl(env.WILDAPRICOT_API_BASE?.trim() || "https://api.wildapricot.org/v2.3", "WILDAPRICOT_API_BASE", kit.local);
  const waOauth = serviceUrl(env.WILDAPRICOT_OAUTH_URL?.trim() || "https://oauth.wildapricot.org/auth/token", "WILDAPRICOT_OAUTH_URL", kit.local);
  return { ...kit, waApi, waOauth };
}
