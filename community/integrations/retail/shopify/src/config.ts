/** What the Shopify adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** The GraphQL Admin API version every call names (Shopify releases one a quarter, each supported for a year). */
  apiVersion: string;
};

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  const kit = loadKitConfig(env, who);
  const apiVersion = env.SHOPIFY_API_VERSION?.trim() || "2026-10";
  if (!/^\d{4}-(01|04|07|10)$/.test(apiVersion)) throw new Error("SHOPIFY_API_VERSION must be a Shopify API version such as 2026-10");
  return { ...kit, apiVersion };
}
