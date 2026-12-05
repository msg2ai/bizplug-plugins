/** What the Checkfront adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig & {
  /**
   * The domains a business's Checkfront address may be under: `<company>.checkfront.com`, and
   * `<company>.bookingplatform.app` for accounts Checkfront moved (Connecting to the API: Redirects to new Domain).
   * Every business's key pair is sent to its address, always over https: no other host is accepted.
   */
  domains: string[];
};

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "checkfront", tokenPrefix: "chf" });
  const domains = (env.CHECKFRONT_DOMAINS?.trim() || "checkfront.com,bookingplatform.app").toLowerCase().split(",").map((d) => d.trim()).filter(Boolean);
  for (const d of domains) if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) throw new Error("CHECKFRONT_DOMAINS must be host names such as checkfront.com");
  return { ...kit, domains };
}

/** A Checkfront address as a business types it (`acme`, `acme.checkfront.com`, `https://acme.checkfront.com/`), as a host; null when not under `domains`. */
export function hostOf(input: string, domains: string[]): string | null {
  const v = input.trim().toLowerCase().replace(/^https:\/\//, "").replace(/\/.*$/, "");
  if (/^[a-z0-9][a-z0-9-]{0,62}$/.test(v)) return `${v}.${domains[0]}`;
  const m = /^([a-z0-9][a-z0-9-]{0,62})\.(.+)$/.exec(v);
  return m && domains.includes(m[2]) ? v : null;
}
