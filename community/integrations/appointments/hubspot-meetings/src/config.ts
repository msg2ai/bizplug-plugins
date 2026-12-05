/** What the HubSpot Meetings adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** HubSpot's API: https://api.hubapi.com. A stand-in on this machine may set its own. */
  hubspotApi: string;
};

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  const kit = loadKitConfig(env, who);
  // Every business's access token is sent here: https only, or http on this machine (a stand-in).
  const hubspotApi = serviceUrl(env.HUBSPOT_API_BASE?.trim() || "https://api.hubapi.com", "HUBSPOT_API_BASE", kit.local);
  return { ...kit, hubspotApi };
}
