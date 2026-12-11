/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Hostfully's API, without a closing slash. */
  api: string;
};

/**
 * Hostfully's API v3.3 documentation (dev.hostfully.com) names only the sandbox, https://sandbox-api.hostfully.com.
 * The production host below is the one Hostfully's help-centre examples show (https://api.hostfully.com/v3/...); it was
 * not confirmed against the v3.3 reference. Set HOSTFULLY_API_BASE to change it, for example to the sandbox.
 */
export const DEFAULT_API = "https://api.hostfully.com";

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "hostfully", tokenPrefix: "hos" });
  // Every business's API key is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.HOSTFULLY_API_BASE?.trim() || DEFAULT_API, "HOSTFULLY_API_BASE", kit.local) };
}
