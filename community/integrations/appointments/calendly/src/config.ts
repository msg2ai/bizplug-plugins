/** What the Calendly adapter reads from its environment beyond what every adapter reads (../../../kit/src/config.ts; README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** Calendly's API v2: https://api.calendly.com. A stand-in on this machine may set its own (http on localhost only). */
  api: string;
};

export function loadConfig(env: Env = process.env): Config {
  // "cly": not "cal", which reads like a Cal.com key.
  const kit = loadKitConfig(env, { id: "calendly", tokenPrefix: "cly" });
  // Every business's access token is sent here: https only, or http on this machine.
  return { ...kit, api: serviceUrl(env.CALENDLY_API_BASE?.trim() || "https://api.calendly.com", "CALENDLY_API_BASE", kit.local).replace(/\/+$/, "") };
}
