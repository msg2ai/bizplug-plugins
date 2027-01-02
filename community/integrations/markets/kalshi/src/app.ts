/**
 * The market/1 adapter for Kalshi (DRAFT contract: the kit's contracts/market-1.md): what Kalshi's markets expect, read
 * only, from its public market data. One Kalshi event is one market of market/1; the event's own markets are its
 * answers. There is no account, no key and no way to trade here.
 *
 *   left out   sports, elections, politics and crypto, by Kalshi's categories (a series may have several, and one is
 *              enough) and by words, because some such series are filed elsewhere ("Super Bowl ads" under Companies)
 *   chance     the middle of the best yes bid and ask while they are at most 10 cents apart, else the last trade,
 *              else none: a figure is never guessed
 *   search     Kalshi has no search by words, so the series of each category are read and matched here
 */
import { AdapterError, createKit, createMarketApp, plain, type AdapterModule, type Env, type FetchLike, type Kv, type Market, type MarketCategory, type MarketOutcome, type MarketPoint, type MarketSearch, type MarketShape } from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { Kalshi, num, type Candle, type KalshiEvent, type KalshiMarket, type Series } from "./system.ts";

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; /** How long to wait after a 429, for tests. */ pause?: number };

/** Kalshi's categories that are served, in market/1's words. Any other category is left out until it is added here. */
export const CATEGORIES: Record<string, MarketCategory> = {
  Economics: "economy",
  Financials: "finance",
  Commodities: "commodities",
  Companies: "companies",
  "Climate and Weather": "weather",
  "Science and Technology": "technology",
  Entertainment: "entertainment",
  Health: "health",
  Transportation: "transport",
  World: "world",
};
const LEFT_OUT = /\b(sports?|elections?|politics|crypto(currency|currencies)?)\b/i;
const LEFT_OUT_WORDS =
  /\b(super bowl|pro football|nfl|nba|wnba|mlb|nhl|ncaa\w*|fifa|uefa|ufc|pga|atp|wta|nascar|formula (1|one)|world cup|world series|stanley cup|olympics?|olympic games|grand slam|wimbledon|playoffs?|touchdowns?|heisman|elections?|elected|electoral|midterms?|primary winner|ballots?|senate|senators?|congress\w*|parliament\w*|president(ial)?|prime minister|governors?|mayors?|impeach\w*|republicans?|democrats?|trump|bitcoin|btc|ethereum|solana|dogecoin|xrp|crypto\w*)\b/i;

/** "Nominee" is an election's word, except in the series of an award ("Oscar nominees: Best Picture"), which says so itself. */
const NOMINEE = /\bnominees?\b/i;
const AWARD = /\b(awards?|oscars?|emmys?|grammys?|tonys?|golden globes?|baftas?|critics choice)\b/i;
const isAward = (s: Pick<Series, "title" | "category" | "tags">) => s.category === "Entertainment" && [s.title, ...s.tags].some((t) => AWARD.test(t));

/** Why a series or an event is not served, or its category. */
export function categoryOf(s: Pick<Series, "title" | "category" | "categories" | "tags">, ...alsoRead: string[]): MarketCategory | null {
  if ([s.category, ...s.categories, ...s.tags].some((c) => LEFT_OUT.test(c))) return null;
  const said = [s.title, ...s.tags, ...alsoRead];
  if (said.some((t) => LEFT_OUT_WORDS.test(t)) || (!isAward(s) && said.some((t) => NOMINEE.test(t)))) return null;
  return CATEGORIES[s.category] ?? null;
}

const MAX_OUTCOMES = 30;
/** Bid and ask further apart than this say little about the chance. */
const MAX_SPREAD = 0.1;
/** Series asked for their open events in one search, and how many at a time: Kalshi limits how fast it is asked. */
const MAX_SERIES = 24;
const AT_ONCE = 4;
const PER_SERIES = 4;
/** After this long a search answers with what it has. */
const SEARCH_MS = 5_000;
/** A market that closes within three days is not offered by a search: a card would lose it at once. Its address still finds it. */
const SOON_MS = 3 * 86_400_000;

const round = (n: number) => Math.round(n * 10_000) / 10_000;
function priced(bid: unknown, ask: unknown, last: unknown): number | null {
  const b = num(bid);
  const a = num(ask);
  if (b >= 0 && a > 0 && a <= 1 && a >= b && a - b <= MAX_SPREAD + 1e-9) return round((a + b) / 2);
  const l = num(last);
  return l > 0 && l <= 1 ? round(l) : null;
}
const resultOf = (m: KalshiMarket) => (m.result === "yes" || m.result === "no" ? m.result : undefined);
const chanceOf = (m: KalshiMarket) => (resultOf(m) ? (m.result === "yes" ? 1 : 0) : priced(m.yes_bid_dollars, m.yes_ask_dollars, m.last_price_dollars));

const ABOVE = ["greater", "greater_or_equal"];
const BELOW = ["less", "less_or_equal"];
/** Where an answer sits on the scale: "51 or below" first, "above 60" last. */
const place = (m: KalshiMarket) => (Number.isFinite(m.floor_strike) ? m.floor_strike! : Number.isFinite(m.cap_strike) ? m.cap_strike! - 1e-6 : 0);

export function shapeOf(e: KalshiEvent): MarketShape {
  if (e.markets.length === 1) return "yes_no";
  const kinds = new Set(e.markets.map((m) => m.strike_type ?? ""));
  const numeric = [...kinds].every((k) => k === "between" || ABOVE.includes(k) || BELOW.includes(k));
  if (e.mutually_exclusive) return numeric && kinds.has("between") ? "range" : "one_of";
  return numeric && ([...kinds].every((k) => ABOVE.includes(k)) || [...kinds].every((k) => BELOW.includes(k))) ? "levels" : "several";
}

const iso = (v: unknown) => {
  const ms = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isNaN(ms) ? "" : new Date(ms).toISOString();
};
const latest = (dates: string[]) => dates.filter(Boolean).sort().at(-1) ?? "";

/** A Kalshi event as a market of market/1, or null when it is left out or has nothing to show. */
export function marketOf(e: KalshiEvent, s: Series): Market | null {
  const category = categoryOf(s, e.title, e.sub_title ?? "", ...e.markets.map((m) => `${m.title ?? ""} ${m.yes_sub_title ?? ""}`));
  if (!category || !e.markets.length) return null;
  const shape = shapeOf(e);
  let markets = e.markets;
  if (markets.length > MAX_OUTCOMES) {
    // The most likely ones; of levels, the ones nearest to even, where the question still is.
    const weight = (m: KalshiMarket) => (shape === "levels" ? -Math.abs((chanceOf(m) ?? 0) - 0.5) : (chanceOf(m) ?? -1));
    const kept = new Set([...markets].sort((a, b) => weight(b) - weight(a)).slice(0, MAX_OUTCOMES));
    markets = markets.filter((m) => kept.has(m));
  }
  if (shape === "range" || shape === "levels") markets = [...markets].sort((a, b) => place(a) - place(b));
  const open = e.markets.filter((m) => m.status === "active");
  const settled = e.markets.every(resultOf);
  const closes = latest((open.length ? open : e.markets).map((m) => iso(m.close_time)));
  if (!closes) return null;
  const settledAt = settled ? latest(e.markets.map((m) => iso(m.settlement_ts))) : "";
  const subtitle = plain(e.sub_title, 120);
  return {
    id: e.event_ticker,
    title: plain(e.title, 200),
    ...(subtitle ? { subtitle } : {}),
    category,
    shape,
    status: settled ? "settled" : open.length ? "open" : "closed",
    closes_at: closes,
    ...(settledAt ? { settled_at: settledAt } : {}),
    outcomes: markets.map((m): MarketOutcome => {
      const result = resultOf(m);
      const today = num(m.volume_24h_fp);
      return { id: m.ticker, name: shape === "yes_no" ? "Yes" : plain(m.yes_sub_title, 80) || m.ticker, question: plain(m.title, 240) || plain(e.title, 200), chance: chanceOf(m), ...(today >= 0 ? { volume_24h: Math.round(today) } : {}), ...(result ? { result } : {}) };
    }),
    ...(markets.length < e.markets.length ? { outcomes_total: e.markets.length } : {}),
    volume: Math.round(e.markets.reduce((n, m) => n + (num(m.volume_fp) || 0), 0)),
    source: "Kalshi",
    // Kalshi sends this short address on to the market's own page.
    url: `https://kalshi.com/events/${encodeURIComponent(e.event_ticker)}`,
    read_at: new Date(e.readAt).toISOString(),
  };
}

/** What people write, as Kalshi's titles say it. */
const ALSO: Record<string, string[]> = { inflation: ["cpi"], cpi: ["inflation"], job: ["payroll", "unemployment"], employment: ["payroll", "unemployment"], interest: ["fed"], housing: ["home"], house: ["home"], petrol: ["gas"], gasoline: ["gas"], stock: ["s&p", "nasdaq"], temperature: ["temp"], snow: ["snowfall"], ai: ["llm"] };
const SKIP = new Set("a an and are be by for how in is it of on or the thi to what when will with next new price market".split(" "));
/** Lower case, and a plural's s taken off ("prices", "price"). */
const words = (t: string) => t.toLowerCase().split(/[^a-z0-9&]+/).filter(Boolean).map((w) => (w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w));

/** How well a series fits the words: the share of them it has, the title before the tags; 0 when none. */
export function fit(s: Series, asked: string[]): number {
  const title = words(s.title);
  const tags = words(s.tags.join(" "));
  const has = (list: string[], w: string) => list.some((x) => x === w || (w.length >= 4 && x.startsWith(w)));
  let score = 0;
  for (const w of asked) {
    if (has(title, w)) score += 1;
    else if ((ALSO[w] ?? []).some((x) => has(title, x))) score += 0.8;
    else if (has(tags, w)) score += 0.6;
  }
  return asked.length ? score / asked.length : 0;
}

/** The tickers a pasted Kalshi address (or a bare ticker) may mean: an event, and the series it is in. */
export function addressed(q: string): { event: string; series: string } | null {
  const path = /^(?:https?:\/\/)?(?:www\.)?kalshi\.com\/(?:markets|events)\/([^?#\s]+)/i.exec(q);
  if (path) {
    const parts = path[1].split("/").filter(Boolean);
    const ok = (p: string | undefined) => (p && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(p) ? p.toUpperCase() : "");
    return { event: ok(parts.at(-1)), series: ok(parts[0]) };
  }
  return /^KX[A-Z0-9]+(-[A-Z0-9.]+)*$/i.test(q) ? { event: q.toUpperCase(), series: q.toUpperCase().split("-")[0] } : null;
}

export function createAdapter(env: Env = process.env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Record<string, never>>(cfg, deps);
  const now = deps.now ?? Date.now;
  const kalshi = new Kalshi({ api: cfg.api, fetch: kit.fetch, now, pause: deps.pause });

  const served = async (e: KalshiEvent | null): Promise<Market | null> => {
    const s = e && (await kalshi.series(e.series_ticker));
    return e && s ? marketOf(e, s) : null;
  };
  const find = async (id: string) => (await kalshi.event(id)) ?? (await kalshi.eventOfMarket(id));

  async function open(s: Series, from: number): Promise<Market[]> {
    const events = await kalshi.openEvents(s.ticker);
    return events
      .map((e) => marketOf(e, s))
      .filter((m): m is Market => Boolean(m && m.status === "open" && Date.parse(m.closes_at) > from))
      .sort((a, b) => a.closes_at.localeCompare(b.closes_at));
  }

  async function search(ask: MarketSearch): Promise<Market[]> {
    const address = addressed(ask.q);
    if (address) {
      const one = address.event ? await served(await find(address.event)) : null;
      if (one) return [one];
      const s = address.series ? await kalshi.series(address.series) : null;
      return s ? (await open(s, now())).slice(0, ask.limit) : [];
    }
    // An address that is not Kalshi's has no words to look for; a question about what is left out has no near match.
    if (/^https?:\/\//i.test(ask.q) || LEFT_OUT.test(ask.q) || LEFT_OUT_WORDS.test(ask.q)) return [];

    const names = Object.keys(CATEGORIES).filter((c) => !ask.category || CATEGORIES[c] === ask.category);
    const lists = await inTurn(names, (c) => kalshi.seriesIn(c));
    const all = new Map<string, Series>();
    for (const s of lists.flat()) if (categoryOf(s)) all.set(s.ticker, s);
    const asked = words(ask.q).filter((w) => !SKIP.has(w));
    // Best fit first. Between two that fit alike the busier one: most series of old have no open market any more.
    const worth = (f: number, s: Series) => f + 0.06 * Math.log10(s.volume + 1);
    const ranked = [...all.values()]
      .map((s) => ({ s, fit: fit(s, asked) }))
      .filter((x) => !asked.length || x.fit > 0)
      .sort((a, b) => worth(b.fit, b.s) - worth(a.fit, a.s));

    const out: Market[] = [];
    const started = Date.now();
    for (let i = 0; i < Math.min(ranked.length, MAX_SERIES) && out.length < ask.limit; i += AT_ONCE) {
      const some = await Promise.allSettled(ranked.slice(i, Math.min(i + AT_ONCE, MAX_SERIES)).map((x) => open(x.s, now() + SOON_MS)));
      for (const r of some) if (r.status === "fulfilled") out.push(...r.value.slice(0, PER_SERIES));
      const failed = some.find((r) => r.status === "rejected");
      if (failed) {
        // What was found before Kalshi stopped answering is still worth showing.
        if (out.length) break;
        throw failed.reason;
      }
      if (out.length && Date.now() - started > SEARCH_MS) break;
    }
    return out.slice(0, ask.limit);
  }

  async function market(id: string): Promise<Market> {
    const m = await served(await find(id));
    if (!m) throw new AdapterError("not_found", "No such market here.");
    return m;
  }

  async function history(id: string, ask: { outcome: string; days: number }): Promise<MarketPoint[]> {
    const e = await find(id);
    if (!e || !(await served(e)) || !e.markets.some((m) => m.ticker === ask.outcome)) throw new AdapterError("not_found", "No such market here.");
    const point = (c: Candle) => priced(c.yes_bid?.close_dollars, c.yes_ask?.close_dollars, c.price?.close_dollars);
    return (await kalshi.candles(e.series_ticker, ask.outcome, ask.days)).flatMap((c) => {
      const chance = point(c);
      return chance === null ? [] : [{ at: new Date(c.end_period_ts * 1000).toISOString(), chance }];
    });
  }

  const status = async () => ({ ok: await kalshi.exchangeOpen(), label: "Kalshi" });
  return { handle: createMarketApp(kit, { status, search, market, history }), cfg, kit, contract: "market/1" };
}

/** `work` for each, a few at a time, in order. */
async function inTurn<A, B>(of: A[], work: (a: A) => Promise<B>): Promise<B[]> {
  const out: B[] = [];
  for (let i = 0; i < of.length; i += AT_ONCE) out.push(...(await Promise.all(of.slice(i, i + AT_ONCE).map(work))));
  return out;
}

export const adapter: AdapterModule = { id: "kalshi", create: (env, deps) => createAdapter(env, deps) };
