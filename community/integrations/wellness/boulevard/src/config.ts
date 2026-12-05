/** What the Boulevard adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /**
   * Boulevard's host: https://dashboard.boulevard.io for live businesses, https://sandbox.joinblvd.com for a sandbox
   * business (Client API Authentication: "Environment"). The token endpoint is `<host>/oauth2/token`, the APIs
   * `<host>/api/2026-06/client` and `<host>/api/2026-06/admin`. One deployment serves one environment.
   */
  host: string;
};

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  const kit = loadKitConfig(env, who);
  // Every business's client secret is sent here: https only, or http on this machine (a stand-in).
  const host = serviceUrl(env.BOULEVARD_HOST?.trim() || "https://dashboard.boulevard.io", "BOULEVARD_HOST", kit.local);
  return { ...kit, host };
}
