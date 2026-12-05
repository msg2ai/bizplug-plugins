/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /**
   * SimplyBook.me's API host, without a closing slash: https://user-api.simplybook.me (the documented one). Its login
   * service is <api>/login, the public service <api>/ and the admin service <api>/admin/.
   */
  api: string;
  /** The domain a company's own booking site is a subdomain of (<login>.simplybook.me). */
  site: string;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "simplybook", tokenPrefix: "sbk" });
  // Every business's API key is sent there: never over plain http to another machine.
  const api = serviceUrl(env.SIMPLYBOOK_API_BASE?.trim() || "https://user-api.simplybook.me", "SIMPLYBOOK_API_BASE", kit.local);
  const site = (env.SIMPLYBOOK_SITE_DOMAIN?.trim() || "simplybook.me").toLowerCase();
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(site)) throw new Error("SIMPLYBOOK_SITE_DOMAIN must be a domain such as simplybook.me.");
  return { ...kit, api, site };
}
