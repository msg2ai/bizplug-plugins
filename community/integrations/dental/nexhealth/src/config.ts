/** What the NexHealth adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** NexHealth's Synchronizer API, without a closing slash: https://nexhealth.info for sandbox and production keys alike. */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "nexhealth", tokenPrefix: "nex" });
  // Every API key and every patient's details are sent there: https only, or http on this machine (a stand-in).
  return { ...kit, api: serviceUrl(env.NEXHEALTH_API_BASE?.trim() || "https://nexhealth.info", "NEXHEALTH_API_BASE", kit.local).replace(/\/+$/, "") };
}
