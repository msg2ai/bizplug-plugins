/** What the Clover adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

/** Clover's REST API per region (docs.clover.com: Make REST API calls). */
export const REGIONS: Record<string, string> = {
  na: "https://api.clover.com",
  eu: "https://api.eu.clover.com",
  la: "https://api.la.clover.com",
  sandbox: "https://apisandbox.dev.clover.com",
};

export type Config = KitConfig & {
  /** The API of a region; CLOVER_API_BASE, when set, answers for every region (a stand-in on this machine). */
  api: (region: string) => string;
};

export function loadConfig(env: Env = process.env): Config {
  const kit = loadKitConfig(env, { id: "clover", tokenPrefix: "clv" });
  // Every merchant's token is sent there: never over plain http to another machine.
  const override = env.CLOVER_API_BASE?.trim() ? serviceUrl(env.CLOVER_API_BASE.trim(), "CLOVER_API_BASE", kit.local) : null;
  return { ...kit, api: (region) => override ?? REGIONS[region] ?? REGIONS.na };
}
