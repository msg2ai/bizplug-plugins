/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Hostaway's public API, without the /v1 and without a closing slash. */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "hostaway", tokenPrefix: "hwy" });
  // Every business's account id and secret are sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.HOSTAWAY_API_BASE?.trim() || "https://api.hostaway.com", "HOSTAWAY_API_BASE", kit.local) };
}
