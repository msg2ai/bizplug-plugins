/** What this adapter reads from its environment beyond what every adapter reads (the kit's README: Deploy). */
import { loadKitConfig, serviceUrl, type Env, type KitConfig } from "../../../kit/src/index.ts";

/** Glue Up's live servers: an organization is on one of them (Glue Up's API document, Servers). */
export const REGIONS = {
  global: "https://api-services.glueup.com/v2",
  cn: "https://api-services.glueup.cn/v2",
  ru: "https://api.glueup.ru/v2",
} as const;
export type Region = keyof typeof REGIONS;

export type Config = KitConfig & {
  /** Glue Up's API for each region, without a closing slash. GLUEUP_API_BASE sends every region to one address (the demo server, a stand-in). */
  apis: Record<Region, string>;
};

export function loadConfig(env: Env = process.env): Config {
  // The id is the listing's id and the path under a shared address; the prefix is what a connection token starts with.
  const kit = loadKitConfig(env, { id: "glueup", tokenPrefix: "glu" });
  const one = env.GLUEUP_API_BASE?.trim();
  // Every organization's keys sign calls there: never over plain http to another machine.
  const at = (url: string) => serviceUrl(one || url, "GLUEUP_API_BASE", kit.local);
  return { ...kit, apis: { global: at(REGIONS.global), cn: at(REGIONS.cn), ru: at(REGIONS.ru) } };
}
