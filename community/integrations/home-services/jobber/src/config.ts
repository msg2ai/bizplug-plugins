/** What the Jobber adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

/** This adapter's OAuth app at Jobber (Developer Center), and where Jobber's sign-in and token endpoint live. */
export type OAuthApp = { clientId: string; clientSecret: string; authorizeUrl: string; tokenUrl: string; redirectUri: string };

export type Config = KitConfig & {
  /** Jobber's GraphQL endpoint: https://api.getjobber.com/api/graphql. */
  graphqlUrl: string;
  /** The API version sent in X-JOBBER-GRAPHQL-VERSION on every call (Jobber requires one; dated, supported 12 months or more). */
  apiVersion: string;
  oauth: OAuthApp;
};

/** The version this adapter's queries were written against (Jobber's docs' own examples use it). */
export const DEFAULT_API_VERSION = "2025-04-16";

export function loadConfig(env: Env): Config {
  const kit = loadKitConfig(env, { id: "jobber", tokenPrefix: "jbr" });
  // Every business's access token goes to the first address, the app's secret to the second: never over plain http
  // to another machine.
  const api = serviceUrl(env.JOBBER_API_BASE?.trim() || "https://api.getjobber.com/api", "JOBBER_API_BASE", kit.local);
  const apiVersion = env.JOBBER_API_VERSION?.trim() || DEFAULT_API_VERSION;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(apiVersion)) throw new Error("JOBBER_API_VERSION must be a date such as 2025-04-16");
  // On a developer's machine the stand-in's app is used when none is set; anywhere else the app must be named.
  const clientId = env.JOBBER_CLIENT_ID?.trim() || (kit.local ? "bizplug-dev-client" : "");
  const clientSecret = env.JOBBER_CLIENT_SECRET?.trim() || (kit.local ? "bizplug-dev-secret" : "");
  if (!clientId || !clientSecret) throw new Error("Set JOBBER_CLIENT_ID and JOBBER_CLIENT_SECRET: the OAuth app from Jobber's Developer Center (README: Deploy)");
  const base = kit.baseUrl.toString().replace(/\/$/, "");
  return {
    ...kit,
    graphqlUrl: `${api}/graphql`,
    apiVersion,
    oauth: { clientId, clientSecret, authorizeUrl: `${api}/oauth/authorize`, tokenUrl: `${api}/oauth/token`, redirectUri: `${base}/oauth/callback` },
  };
}
