/** What the BigCommerce adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** BigCommerce's API host, without a closing slash: every call is <api>/stores/<store_hash>/v2|v3/... */
  api: string;
};

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  const kit = loadKitConfig(env, who);
  // A store's access token is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.BIGCOMMERCE_API_BASE?.trim() || "https://api.bigcommerce.com", "BIGCOMMERCE_API_BASE", kit.local) };
}
