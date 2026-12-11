/** What this adapter reads from its environment: only what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, type Env, type KitConfig } from "../../../kit/src/index.ts";

export type Config = KitConfig;

/**
 * Freshdesk's MCP server is at an address fixed here, with only the account's own name put in: no variable sends a
 * business's API key anywhere else.
 */
export const mcpUrl = (subdomain: string) => `https://${subdomain}.freshdesk.com/mcp`;

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  return loadKitConfig(env, { id: "freshdesk", tokenPrefix: "fdk" });
}
