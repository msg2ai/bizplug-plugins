/** What the Acuity Scheduling adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Acuity Scheduling's API v1, without a closing slash: https://acuityscheduling.com/api/v1. */
  acuityApi: string;
};

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  const kit = loadKitConfig(env, who);
  // Every business's user id and API key are sent here: https only, or http on this machine (a stand-in).
  const acuityApi = serviceUrl(env.ACUITY_API_BASE?.trim() || "https://acuityscheduling.com/api/v1", "ACUITY_API_BASE", kit.local).replace(/\/$/, "");
  return { ...kit, acuityApi };
}
