/** What the Open Dental adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Open Dental's API in Remote mode: https://api.opendental.com/api/v1 (API Implementation page). */
  api: string;
  /**
   * The developer key: one per developer, from Open Dental's API Developer Portal. It belongs to whoever runs this
   * adapter, never to a practice: a practice gives only its customer key, which the developer generated for it.
   */
  developerKey: string;
};

/** Open Dental's developer keys: letters and digits (the shape of the published test key; README: To verify). */
export const DEVELOPER_KEY = /^[A-Za-z0-9]{8,64}$/;

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "opendental", tokenPrefix: "bpod" });
  const developerKey = env.OPENDENTAL_DEVELOPER_KEY?.trim() ?? "";
  if (!DEVELOPER_KEY.test(developerKey)) throw new Error("OPENDENTAL_DEVELOPER_KEY is not set (README: Deploy): the developer key from Open Dental's API Developer Portal.");
  // Every practice's customer key is sent there: https only, or http on this machine (a stand-in).
  const api = serviceUrl(env.OPENDENTAL_API_BASE?.trim() || "https://api.opendental.com/api/v1", "OPENDENTAL_API_BASE", kit.local);
  return { ...kit, api, developerKey };
}
