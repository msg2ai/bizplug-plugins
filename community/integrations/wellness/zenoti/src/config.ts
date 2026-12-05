/** What the Zenoti adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /**
   * Zenoti's API, without a closing slash: https://api.zenoti.com, the server every reference page names. A
   * deployment for an organization Zenoti serves from another API address sets its own; one deployment serves one.
   */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "zenoti", tokenPrefix: "zen" });
  // Every business's API key is sent there: https only, or http on this machine (a stand-in).
  return { ...kit, api: serviceUrl(env.ZENOTI_API_BASE?.trim() || "https://api.zenoti.com", "ZENOTI_API_BASE", kit.local) };
}
