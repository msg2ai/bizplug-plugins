/** What the Tilby adapters read from their environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Tilby's API with its version: https://api.tilby.com/v2 (the docs also name api.scloby.com/v2, the same service). */
  tilbyApi: string;
  /** The currency of the shops this deployment connects. Tilby's API gives none per shop; its shops are Italian. */
  currency: string;
};

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  const kit = loadKitConfig(env, who);
  // Every business's static token is sent here: https only, or http on this machine for a stand-in.
  const tilbyApi = serviceUrl(env.TILBY_API_BASE?.trim() || "https://api.tilby.com/v2", "TILBY_API_BASE", kit.local);
  const currency = (env.TILBY_CURRENCY?.trim() || "EUR").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("TILBY_CURRENCY must be a currency code such as EUR");
  return { ...kit, tilbyApi, currency };
}
