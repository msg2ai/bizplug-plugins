/** What the Airtable adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Airtable's Web API, without a closing slash and without the version: https://api.airtable.com. */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "airtable-members", tokenPrefix: "air" });
  // Every organization's personal access token is sent here: https only, or http on this machine for a stand-in.
  return { ...kit, api: serviceUrl(env.AIRTABLE_API_BASE?.trim() || "https://api.airtable.com", "AIRTABLE_API_BASE", kit.local).replace(/\/+$/, "") };
}
