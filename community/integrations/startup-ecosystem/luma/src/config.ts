/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Luma's API, without a closing slash. */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "luma", tokenPrefix: "lum" });
  // Every organization's API key is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.LUMA_API_BASE?.trim() || "https://public-api.luma.com", "LUMA_API_BASE", kit.local) };
}
