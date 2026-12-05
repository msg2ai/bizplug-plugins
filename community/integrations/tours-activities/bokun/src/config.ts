/** What the Bókun adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Bókun's OCTO API: https://api.bokun.io/octo/v1 (test: https://api.bokuntest.com/octo/v1), or another OCTO supplier system's. */
  octoApi: string;
  /** `Octo-Env` to send (Ventrata's test supplier wants `test`); none for Bókun. */
  octoEnv?: string;
};

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  const kit = loadKitConfig(env, who);
  // Every business's token is sent here: https only, or http on this machine for a stand-in.
  const octoApi = serviceUrl(env.BOKUN_OCTO_API?.trim() || "https://api.bokun.io/octo/v1", "BOKUN_OCTO_API", kit.local).replace(/\/$/, "");
  const octoEnv = env.OCTO_ENV?.trim() || undefined;
  if (octoEnv && !/^(test|live)$/.test(octoEnv)) throw new Error("OCTO_ENV must be test or live");
  return { ...kit, octoApi, ...(octoEnv ? { octoEnv } : {}) };
}
