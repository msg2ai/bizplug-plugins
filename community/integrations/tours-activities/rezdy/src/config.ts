/** What the Rezdy adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Rezdy's API for suppliers, without a closing slash: https://api.rezdy.com/v1 (staging: https://api.rezdy-staging.com/v1). */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "rezdy", tokenPrefix: "rez" });
  // Every business's API key is sent there: https only, or http on this machine for a stand-in.
  return { ...kit, api: serviceUrl(env.REZDY_API_BASE?.trim() || "https://api.rezdy.com/v1", "REZDY_API_BASE", kit.local).replace(/\/$/, "") };
}
