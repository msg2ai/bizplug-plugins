/** What the Cal.com adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /**
   * Cal.com's API v2: https://api.cal.com/v2 for cal.com accounts. A deployment for a self-hosted Cal.com sets its own
   * (the API v2 app of that instance, such as https://cal.example.org/api/v2); one deployment serves one Cal.com.
   */
  calApi: string;
};

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  const kit = loadKitConfig(env, who);
  // Every business's API key is sent here: https only, or http on this machine (a local Cal.com, a stand-in).
  const calApi = serviceUrl(env.CALCOM_API_BASE?.trim() || "https://api.cal.com/v2", "CALCOM_API_BASE", kit.local);
  return { ...kit, calApi };
}
