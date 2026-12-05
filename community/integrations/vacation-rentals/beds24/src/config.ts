/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Beds24's API V2, without a closing slash: https://beds24.com/api/v2. */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "beds24", tokenPrefix: "bds" });
  // Every business's refresh token is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.BEDS24_API_BASE?.trim() || "https://beds24.com/api/v2", "BEDS24_API_BASE", kit.local) };
}
