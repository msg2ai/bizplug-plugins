/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy; README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

/** The API client Lightspeed issued to whoever runs this adapter, and where Lightspeed's sign-in lives. */
export type OAuthClient = { clientId: string; clientSecret: string; authorizeUrl: string; tokenUrl: string; scope: string };

export type Config = KitConfig & {
  /** K-Series API: https://api.lsk.lightspeed.app (production) or https://api.trial.lsk.lightspeed.app (trial). */
  api: string;
  oauth: OAuthClient;
};

/**
 * orders-api: menus, order profiles, orders; financial-api: a business's currency and each location's time zone
 * (GET /f/data/businesses); offline_access: a refresh token that lasts 40 days instead of 30 minutes (Access Tokens).
 */
export const SCOPE = "orders-api financial-api offline_access";

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "lightspeed-restaurant", tokenPrefix: "lsk" });
  const clientId = env.LIGHTSPEED_RESTAURANT_CLIENT_ID?.trim();
  const clientSecret = env.LIGHTSPEED_RESTAURANT_CLIENT_SECRET?.trim();
  // K-Series has no personal token: every connection is a sign-in with an API client Lightspeed approved.
  if (!clientId || !clientSecret) throw new Error("Set LIGHTSPEED_RESTAURANT_CLIENT_ID and LIGHTSPEED_RESTAURANT_CLIENT_SECRET: the API client Lightspeed issued for this adapter (README: Deploy)");
  // Every business's access token goes to the first, the client secret to the second: never plain http to another machine.
  const api = serviceUrl(env.LIGHTSPEED_RESTAURANT_API_BASE?.trim() || "https://api.lsk.lightspeed.app", "LIGHTSPEED_RESTAURANT_API_BASE", kit.local);
  const auth = serviceUrl(env.LIGHTSPEED_RESTAURANT_AUTH_BASE?.trim() || "https://auth.lsk-prod.app/realms/k-series/protocol/openid-connect", "LIGHTSPEED_RESTAURANT_AUTH_BASE", kit.local);
  return { ...kit, api, oauth: { clientId, clientSecret, authorizeUrl: `${auth}/auth`, tokenUrl: `${auth}/token`, scope: SCOPE } };
}
