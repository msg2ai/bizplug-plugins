/**
 * The `market/1` contract (DRAFT, contracts/market-1.md): what a prediction market expects, read only, for an activity
 * in a plug-in's card. Public data: no business account is behind it, so there is no connection and no token; every
 * call carries BizPlug's signature instead. Three calls, read and checked here the same way for every adapter:
 *
 *   search   open markets by words, by category, or by the address of a market's own page
 *   market   one market: its question, its answers and how likely the market makes each one
 *   history  one answer's chance, day by day
 *
 * Nothing here can trade: the contract has no price to take, no order and no
 * account. A market may name its own page at the source (`url`), for a reader who wants to see where a figure comes from.
 * It also has no category for sports or for elections and politics, and an adapter leaves those markets out, whatever
 * category its source files them under.
 */
import { createContractApp, json, within, type Handler } from "./app.ts";
import { bad } from "./errors.ts";
import type { Kit } from "./kit.ts";

/** What a market may be about. Sports, elections and politics are left out on purpose: an adapter answers not_found for them. */
export const MARKET_CATEGORIES = ["economy", "finance", "commodities", "companies", "weather", "technology", "entertainment", "health", "transport", "world"] as const;
export type MarketCategory = (typeof MARKET_CATEGORIES)[number];
/**
 * yes_no   one question with a chance of yes
 * one_of   several answers, exactly one comes true
 * range    several value ranges, the value lands in one
 * levels   "above 3%", "above 3.5%"...: each has its own chance, and they do not add up to 1
 * several  answers that are each their own yes or no question
 */
export const MARKET_SHAPES = ["yes_no", "one_of", "range", "levels", "several"] as const;
export type MarketShape = (typeof MARKET_SHAPES)[number];

export const MARKET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
/** At most this many markets in one search, and this many days of history. */
export const MARKET_LIMIT = 20;
export const MARKET_DAYS = 90;

export type MarketOutcome = {
  id: string;
  /** "Cut 25bps", "Above 3%". For yes_no: "Yes". */
  name: string;
  /** The same answer as a whole question: "Will the Federal Reserve cut rates by 25bps at their March meeting?" */
  question: string;
  /** From 0 to 1; null when nobody has priced it. */
  chance: number | null;
  /** Contracts of this answer traded in the last 24 hours, when the source says so. */
  volume_24h?: number;
  /** Once settled. */
  result?: "yes" | "no";
};
export type Market = {
  id: string;
  title: string;
  subtitle?: string;
  category: MarketCategory;
  shape: MarketShape;
  status: "open" | "closed" | "settled";
  /** When trading ends. */
  closes_at: string;
  settled_at?: string;
  /** At most 30. */
  outcomes: MarketOutcome[];
  /** How many the source has, when that is more. */
  outcomes_total?: number;
  /** Contracts traded so far: how much is behind the figures. */
  volume: number;
  /** Where the figures come from, as the card names it. */
  source: string;
  /** The market's own page at the source, https. BizPlug links to it only on a host in the listing's `source_hosts`. */
  url?: string;
  /** When the adapter read them from the source. */
  read_at: string;
};
export type MarketPoint = { at: string; chance: number };

export type MarketSearch = { q: string; category?: MarketCategory; limit: number };
export function readMarketSearch(url: URL): MarketSearch {
  const q = (url.searchParams.get("q") ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 300);
  const category = url.searchParams.get("category") || undefined;
  if (category && !(MARKET_CATEGORIES as readonly string[]).includes(category)) throw bad(`category must be one of ${MARKET_CATEGORIES.join(", ")}.`);
  const l = url.searchParams.get("limit");
  const limit = l === null || l === "" ? 10 : /^\d{1,3}$/.test(l) ? Number(l) : NaN;
  if (!(limit >= 1 && limit <= MARKET_LIMIT)) throw bad(`limit must be a whole number from 1 to ${MARKET_LIMIT}.`);
  return { q, ...(category ? { category: category as MarketCategory } : {}), limit };
}

export type HistoryQuery = { outcome: string; days: number };
export function readHistoryQuery(url: URL): HistoryQuery {
  const outcome = url.searchParams.get("outcome") ?? "";
  if (!MARKET_ID.test(outcome)) throw bad("outcome must be the id of one of the market's outcomes.");
  const d = url.searchParams.get("days");
  const days = d === null || d === "" ? 30 : /^\d{1,3}$/.test(d) ? Number(d) : NaN;
  if (!(days >= 1 && days <= MARKET_DAYS)) throw bad(`days must be a whole number from 1 to ${MARKET_DAYS}.`);
  return { outcome, days };
}

export type MarketAdapter = {
  /** The source's name and whether it answers: the label of GET /v1/status. */
  status: () => Promise<{ ok: boolean; label: string }>;
  /** GET /v1/markets. */
  search: (ask: MarketSearch) => Promise<Market[]>;
  /** GET /v1/markets/{id}. Throws not_found for a market it does not have or leaves out. */
  market: (id: string) => Promise<Market>;
  /** GET /v1/markets/{id}/history. */
  history: (id: string, ask: HistoryQuery) => Promise<MarketPoint[]>;
  deadlines?: { read: number; write: number };
};

export function createMarketApp<T extends object>(kit: Kit<T>, adapter: MarketAdapter): Handler {
  const ok = <R>(ms: number, work: Promise<R>, body: (r: R) => unknown) => within(ms, work).then((r) => json(200, body(r)));
  return createContractApp<T>(kit, {
    contract: "market/1",
    signed: ["/v1/"],
    deadlines: adapter.deadlines,
    open(m, path, url, d) {
      if (m !== "GET") return null;
      if (path === "/v1/status") return ok(d.read, adapter.status(), (s) => ({ ...s, billing: { state: "free" } }));
      if (path === "/v1/markets") return ok(d.read, adapter.search(readMarketSearch(url)), (markets) => ({ markets }));
      const one = /^\/v1\/markets\/([^/]+)(\/history)?$/.exec(path);
      if (!one || !MARKET_ID.test(one[1])) return null;
      if (!one[2]) return ok(d.read, adapter.market(one[1]), (market) => ({ market }));
      const ask = readHistoryQuery(url);
      return ok(d.read, adapter.history(one[1], ask), (points) => ({ market: one[1], outcome: ask.outcome, points }));
    },
    // There is no connection, so no call is ever made with one.
    route: () => null,
  });
}
