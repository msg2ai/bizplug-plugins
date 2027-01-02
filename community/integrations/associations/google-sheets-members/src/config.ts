/** What the Google Sheets adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

/** This adapter's OAuth client in a Google Cloud project, and where Google's sign-in, token endpoint, Sheets API and Drive API are. */
export type GoogleApp = { clientId: string; clientSecret: string; authorizeUrl: string; tokenUrl: string; sheets: string; drive: string; redirectUri: string; issuer: string };
export type Config = KitConfig & { google: GoogleApp };

export function loadConfig(env: Env): Config {
  const kit = loadKitConfig(env, { id: "google-sheets-members", tokenPrefix: "gsm" });
  // The client secret, refresh tokens and everybody's spreadsheets go to these: https only, never another machine's http.
  const url = (name: string, usual: string) => serviceUrl(env[name]?.trim() || usual, name, kit.local);
  const clientId = env.GOOGLE_CLIENT_ID?.trim() ?? "";
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim() ?? "";
  if (!kit.local && (!clientId || !clientSecret)) throw new Error("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET: an OAuth client of the type Web application, from the Google Cloud console (README: Deploy)");
  const authorizeUrl = url("GOOGLE_AUTHORIZE_URL", "https://accounts.google.com/o/oauth2/v2/auth");
  return {
    ...kit,
    google: {
      clientId,
      clientSecret,
      authorizeUrl,
      tokenUrl: url("GOOGLE_TOKEN_URL", "https://oauth2.googleapis.com/token"),
      sheets: url("GOOGLE_SHEETS_API", "https://sheets.googleapis.com"),
      drive: url("GOOGLE_DRIVE_API", "https://www.googleapis.com"),
      redirectUri: `${kit.baseUrl.toString().replace(/\/$/, "")}/oauth/callback`,
      issuer: new URL(authorizeUrl).origin,
    },
  };
}
