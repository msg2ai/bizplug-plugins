/** What the Booqable adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, type AdapterIdentity, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** The domain Booqable's company hosts sit under: `https://{company_slug}.<domain>/api/4/`. Default booqable.com. */
  booqableDomain: string;
};

export function loadConfig(env: Env, who: AdapterIdentity): Config {
  const kit = loadKitConfig(env, who);
  // Every business's access token is sent to this domain: a plain host name, always over https.
  const booqableDomain = (env.BOOQABLE_DOMAIN?.trim() || "booqable.com").toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(booqableDomain)) throw new Error("BOOQABLE_DOMAIN must be a host name such as booqable.com");
  return { ...kit, booqableDomain };
}

/** The API root of one Booqable company. */
export const apiRoot = (slug: string, domain: string) => `https://${slug}.${domain}/api/4`;
