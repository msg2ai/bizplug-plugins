/** What the Dentally adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /**
   * Dentally's NexGen API with its `/v2` prefix: https://api.dentally.co/v2 for UK practices (the default),
   * https://api.apac.dentally.com/v2 for APAC practices, https://api.sandbox.dentally.co/v2 for the UK sandbox. One
   * deployment serves one of them: a token is issued for one API only (README: Deploy).
   */
  api: string;
  /** The `audience` asked for at the token endpoint: the API's origin, unless DENTALLY_AUDIENCE names another. */
  audience: string;
  /**
   * The partner product's client credentials, when Dentally issued this deployment some (partnership program): a
   * practice that subscribed to the product then connects with its practice id alone. Without them every practice
   * connects with credentials of its own (Practice Integration Program).
   */
  partner?: { clientId: string; clientSecret: string };
};

export function loadConfig(env: Env): Config {
  const kit = loadKitConfig(env, { id: "dentally", tokenPrefix: "den" });
  // Client secrets are sent here: https only, or http on this machine (a stand-in).
  const api = serviceUrl(env.DENTALLY_API_BASE?.trim() || "https://api.dentally.co/v2", "DENTALLY_API_BASE", kit.local);
  if (!/\/v2$/.test(api)) throw new Error("DENTALLY_API_BASE must end in /v2 (Dentally's NexGen API)");
  const audience = env.DENTALLY_AUDIENCE?.trim() || new URL(api).origin;
  const id = env.DENTALLY_CLIENT_ID?.trim();
  const secret = env.DENTALLY_CLIENT_SECRET?.trim();
  if (Boolean(id) !== Boolean(secret)) throw new Error("DENTALLY_CLIENT_ID and DENTALLY_CLIENT_SECRET are set together, or neither");
  return { ...kit, api, audience, ...(id && secret ? { partner: { clientId: id, clientSecret: secret } } : {}) };
}
