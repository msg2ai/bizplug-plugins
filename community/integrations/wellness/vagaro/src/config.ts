/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Vagaro's API, without a closing slash (https://api.vagaro.com: the `servers` of every page of https://docs.vagaro.com/public/reference/api-introduction). */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "vagaro", tokenPrefix: "vag" });
  // Every business's client secret is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.VAGARO_API_BASE?.trim() || "https://api.vagaro.com", "VAGARO_API_BASE", kit.local) };
}
