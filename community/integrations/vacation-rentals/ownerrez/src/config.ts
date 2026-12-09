/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";
import type { OAuthClient } from "./ownerrez.ts";

export type Config = KitConfig & {
  /** OwnerRez's API, without the /v2 and without a closing slash. */
  api: string;
  /** What every call to OwnerRez names itself as: OwnerRez refuses a call without a User-Agent. */
  userAgent: string;
  /**
   * Set when the operator has an OAuth app at OwnerRez: businesses then connect by signing in to OwnerRez (listing
   * `connect.kind: "redirect"`). Unset, they connect with their email and a personal access token (`"fields"`).
   */
  oauth: OAuthClient | null;
  /**
   * The user name and password OwnerRez sends with its notices to the app's Webhook URL (`<base_url>/webhook`), as
   * set in the app at OwnerRez. Unset, notices are refused.
   */
  webhook: { user: string; password: string } | null;
};

/** The User-Agent of a personal-access-token call. An OAuth app's must end in its client id, "(c_...)". */
export const USER_AGENT = "BizPlug-OwnerRez-Adapter/0.1 (+https://www.bizplug.ai)";

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "ownerrez", tokenPrefix: "orz" });
  const userAgent = env.OWNERREZ_USER_AGENT?.trim() || USER_AGENT;
  if (userAgent.length > 200 || /[^\x20-\x7e]/.test(userAgent)) throw new Error("OWNERREZ_USER_AGENT must be at most 200 printable characters.");
  // Every business's email and token are sent there: never over plain http to another machine.
  const api = serviceUrl(env.OWNERREZ_API_BASE?.trim() || "https://api.ownerrez.com", "OWNERREZ_API_BASE", kit.local);
  const clientId = env.OWNERREZ_CLIENT_ID?.trim();
  const clientSecret = env.OWNERREZ_CLIENT_SECRET?.trim();
  if (!clientId !== !clientSecret) throw new Error("Set both OWNERREZ_CLIENT_ID and OWNERREZ_CLIENT_SECRET, or neither");
  let oauth: OAuthClient | null = null;
  if (clientId && clientSecret) {
    // They travel as "id:secret" in HTTP Basic, and the id is named in the User-Agent.
    if (!/^c_[A-Za-z0-9_-]{1,100}$/.test(clientId)) throw new Error("OWNERREZ_CLIENT_ID must be the app's client id: it starts with c_.");
    if (!/^[\x21-\x7e]{1,300}$/.test(clientSecret)) throw new Error("OWNERREZ_CLIENT_SECRET must be the app's client secret, without spaces.");
    // The business signs in at the first address; the app's secret is sent to the second.
    const app = serviceUrl(env.OWNERREZ_APP_BASE?.trim() || "https://app.ownerrez.com", "OWNERREZ_APP_BASE", kit.local);
    // "should contain your app name and client id": My Awesome App/1.0 (c_51234234).
    oauth = { clientId, clientSecret, authorizeUrl: `${app}/oauth/authorize`, tokenUrl: `${api}/oauth/access_token`, userAgent: env.OWNERREZ_USER_AGENT?.trim() ? `${userAgent} (${clientId})` : `BizPlug-OwnerRez-Adapter/0.2 (${clientId})` };
  }
  const hookUser = env.OWNERREZ_WEBHOOK_USER?.trim();
  const hookPassword = env.OWNERREZ_WEBHOOK_PASSWORD?.trim();
  if (!hookUser !== !hookPassword) throw new Error("Set both OWNERREZ_WEBHOOK_USER and OWNERREZ_WEBHOOK_PASSWORD, or neither");
  if (hookPassword && hookPassword.length < 16) throw new Error("OWNERREZ_WEBHOOK_PASSWORD must be at least 16 characters.");
  return { ...kit, api, userAgent, oauth, webhook: hookUser && hookPassword ? { user: hookUser, password: hookPassword } : null };
}
