/**
 * What the Zoho Bookings adapter reads from its environment: what every adapter reads (../../../kit/src/config.ts;
 * README: Deploy) and nothing more. Zoho's addresses are not settings: each connection names its data centre, and
 * src/zoho.ts DATA_CENTRES is the only list of hosts a business's credentials are sent to.
 */
import { loadKitConfig, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig;

export function loadConfig(env: Env = process.env): Config {
  return loadKitConfig(env, { id: "zoho-bookings", tokenPrefix: "zbk" });
}
