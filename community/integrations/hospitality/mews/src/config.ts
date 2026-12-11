/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Mews's platform address without a closing slash: https://api.mews.com, or https://api.mews-demo.com for the demo. */
  api: string;
  /** The integration's own ClientToken, the same for every business (docs: Authentication). An operator's secret. */
  clientToken: string;
  /** `Client` in every call: the name and version of this application. */
  client: string;
};

/** The ClientToken is issued per environment: a demo token is not a production one (docs: Authentication). */
export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "mews", tokenPrefix: "mew" });
  const clientToken = env.MEWS_CLIENT_TOKEN?.trim() ?? "";
  // Printable characters only: it goes into a JSON body, and the platform address is never taken from a request.
  if (!clientToken || clientToken.length > 200 || /[^\x21-\x7e]/.test(clientToken)) {
    throw new Error("Set MEWS_CLIENT_TOKEN: the ClientToken Mews gave this integration, for the environment in MEWS_API_BASE (README: Deploy)");
  }
  const client = env.MEWS_CLIENT_NAME?.trim() || "BizPlug-Mews-Adapter 0.1.0";
  if (client.length > 100 || /[^\x20-\x7e]/.test(client)) throw new Error("MEWS_CLIENT_NAME must be printable text of at most 100 characters");
  // Every business's access token is sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.MEWS_API_BASE?.trim() || "https://api.mews.com", "MEWS_API_BASE", kit.local), clientToken, client };
}
