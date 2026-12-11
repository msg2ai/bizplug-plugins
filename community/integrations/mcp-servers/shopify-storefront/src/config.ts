/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, publicHttps, type Env, type KitConfig } from "../../../kit/src/index.ts";

/** Shopify's own sample profile, for trying the adapter from a machine Shopify cannot reach. Not for a deployment. */
export const SAMPLE_PROFILE = "https://shopify.dev/ucp/agent-profiles/examples/2026-08-25/valid-with-capabilities.json";
/** Where this adapter serves its own agent profile, under its base URL. */
export const PROFILE_PATH = "/ucp-profile.json";

export type Config = KitConfig & {
  /** The agent profile named in every request to a store: an https address Shopify can read. */
  profile: string;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "shopify-storefront", tokenPrefix: "shs" });
  const given = env.SHOPIFY_STOREFRONT_AGENT_PROFILE?.trim();
  if (given && !publicHttps(given)) throw new Error("SHOPIFY_STOREFRONT_AGENT_PROFILE must be a public https address");
  // A deployed adapter names the profile it serves itself. On a developer's machine no store could read that one.
  const base = kit.baseUrl.toString().replace(/\/$/, "");
  return { ...kit, profile: given || (kit.local ? SAMPLE_PROFILE : `${base}${PROFILE_PATH}`) };
}
