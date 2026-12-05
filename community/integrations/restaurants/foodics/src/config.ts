/** What the Foodics adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

/** Foodics' production API (https://apidocs.foodics.com/core/introduction.html: Base URLs). */
export const PRODUCTION = "https://api.foodics.com/v5";
/** Foodics' sandbox, for an app and sandbox account Foodics creates on request. */
export const SANDBOX = "https://api-sandbox.foodics.com/v5";

export type Config = KitConfig & {
  /** Foodics' API with its version, without a closing slash. */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "foodics", tokenPrefix: "fdx" });
  // Every business's access token is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.FOODICS_API_BASE?.trim() || PRODUCTION, "FOODICS_API_BASE", kit.local) };
}
