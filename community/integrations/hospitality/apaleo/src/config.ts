/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Apaleo's API, without a closing slash. */
  api: string;
  /** Apaleo's identity server (the token call), without a closing slash. */
  identity: string;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "apaleo", tokenPrefix: "apa" });
  // Every business's client id and secret are sent to these two: never over plain http to another machine.
  return {
    ...kit,
    api: serviceUrl(env.APALEO_API_BASE?.trim() || "https://api.apaleo.com", "APALEO_API_BASE", kit.local),
    identity: serviceUrl(env.APALEO_IDENTITY_BASE?.trim() || "https://identity.apaleo.com", "APALEO_IDENTITY_BASE", kit.local),
  };
}
