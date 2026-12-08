/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /** OwnerRez's API, without the /v2 and without a closing slash. */
  api: string;
  /** What every call to OwnerRez names itself as: OwnerRez refuses a call without a User-Agent. */
  userAgent: string;
};

/** The User-Agent of a personal-access-token call. An OAuth app's must end in its client id, "(c_...)". */
export const USER_AGENT = "BizPlug-OwnerRez-Adapter/0.1 (+https://www.bizplug.ai)";

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "ownerrez", tokenPrefix: "orz" });
  const userAgent = env.OWNERREZ_USER_AGENT?.trim() || USER_AGENT;
  if (userAgent.length > 200 || /[^\x20-\x7e]/.test(userAgent)) throw new Error("OWNERREZ_USER_AGENT must be at most 200 printable characters.");
  // Every business's email and token are sent there: never over plain http to another machine.
  return { ...kit, api: serviceUrl(env.OWNERREZ_API_BASE?.trim() || "https://api.ownerrez.com", "OWNERREZ_API_BASE", kit.local), userAgent };
}
