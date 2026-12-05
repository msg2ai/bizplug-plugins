/** The Odoo adapter reads only what every adapter reads (../../../kit/src/config.ts; README: Deploy): each business's Odoo address comes with its connection. */
import { loadKitConfig, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig;

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  return loadKitConfig(env, who);
}
