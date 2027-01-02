/**
 * Kalshi's public market data (https://docs.kalshi.com, "Trade API" v2), the calls that need no key and no account:
 *
 *   GET /series?category=          every series of a category, with its categories and tags
 *   GET /series/{ticker}           one series
 *   GET /events?series_ticker=     a series' open events with their markets
 *   GET /events/{ticker}           one event with its markets
 *   GET /markets/{ticker}          one market, for the event it belongs to
 *   GET /series/{s}/markets/{m}/candlesticks   a market's prices by day
 *
 * Nothing here signs in, and no call that could trade exists in this file. Answers are kept for a while in this
 * process, because Kalshi limits how fast it may be asked and every card of every plug-in reads the same markets.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

const TIMEOUT_MS = 6_000;
/** Prices. */
const EVENT_MS = 60_000;
const HISTORY_MS = 30 * 60_000;
/** Which series exist, and what they are about. */
const SERIES_MS = 6 * 3_600_000;
const MAX_KEPT = 500;

export type Series = { ticker: string; title: string; category: string; categories: string[]; tags: string[]; volume: number };
export type KalshiMarket = {
  ticker: string;
  event_ticker: string;
  title?: string;
  yes_sub_title?: string;
  strike_type?: string;
  floor_strike?: number;
  cap_strike?: number;
  yes_bid_dollars?: string;
  yes_ask_dollars?: string;
  last_price_dollars?: string;
  volume_fp?: string;
  volume_24h_fp?: string;
  close_time?: string;
  settlement_ts?: string;
  status?: string;
  result?: string;
};
export type KalshiEvent = { event_ticker: string; series_ticker: string; title: string; sub_title?: string; category?: string; mutually_exclusive?: boolean; markets: KalshiMarket[]; readAt: number };
export type Candle = { end_period_ts: number; price?: { close_dollars?: string }; yes_bid?: { close_dollars?: string }; yes_ask?: { close_dollars?: string } };

/* eslint-disable @typescript-eslint/no-explicit-any */
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const text = (v: unknown) => (typeof v === "string" ? v : "");
const texts = (v: unknown) => list(v).filter((x): x is string => typeof x === "string");
export const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN);

const seriesOf = (s: any): Series => ({ ticker: s.ticker, title: text(s.title), category: text(s.category), categories: texts(s.categories), tags: texts(s.tags), volume: num(s.volume_fp) || 0 });
const isEvent = (e: any) => e && typeof e.event_ticker === "string" && typeof e.series_ticker === "string" && typeof e.title === "string" && Array.isArray(e.markets);
const eventOf = (e: any, readAt: number): KalshiEvent => ({ ...e, markets: e.markets.filter((m: any) => m && typeof m.ticker === "string"), readAt });

export class Kalshi {
  private readonly kept = new Map<string, { until: number; value: Promise<unknown> }>();
  private readonly api: string;
  private readonly fetch: FetchLike;
  private readonly now: () => number;
  private readonly pause: number;
  constructor(deps: { api: string; fetch: FetchLike; now: () => number; pause?: number }) {
    this.pause = deps.pause ?? 1_000;
    this.api = deps.api;
    this.fetch = deps.fetch;
    this.now = deps.now;
  }

  /** The answer as JSON; null for a 404. Told to slow down, it waits a moment and asks once more. */
  private async get(path: string, again = true): Promise<any> {
    let res: Response;
    try {
      res = await this.fetch(`${this.api}${path}`, { method: "GET", headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new AdapterError("upstream_unavailable", "Kalshi did not answer in time.", 30);
    }
    if (res.status === 404) return null;
    if (res.status === 429) {
      const wait = Number(res.headers.get("retry-after"));
      if (again && !(wait > 1)) {
        await new Promise((ok) => setTimeout(ok, this.pause));
        return this.get(path, false);
      }
      throw new AdapterError("upstream_unavailable", "Kalshi's rate limit was reached; try again shortly.", wait > 0 ? Math.min(Math.ceil(wait), 300) : 15);
    }
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Kalshi answered ${res.status}.`, 30);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Kalshi's answer could not be read.", 30);
    }
  }

  /** One read at a time for one thing, and its answer kept for `ms`. A read that failed is not kept. */
  private keep<T>(key: string, ms: number, read: () => Promise<T>): Promise<T> {
    const had = this.kept.get(key);
    if (had && had.until > this.now()) return had.value as Promise<T>;
    const value = read();
    this.kept.delete(key);
    this.kept.set(key, { until: this.now() + ms, value });
    value.catch(() => this.kept.get(key)?.value === value && this.kept.delete(key));
    if (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value!);
    return value;
  }

  async exchangeOpen(): Promise<boolean> {
    const r = await this.keep("status", EVENT_MS, () => this.get("/exchange/status"));
    return Boolean(r);
  }

  seriesIn(category: string): Promise<Series[]> {
    return this.keep(`category:${category}`, SERIES_MS, async () => list((await this.get(`/series?${new URLSearchParams({ category, include_volume: "true" })}`))?.series).filter((s) => typeof s?.ticker === "string").map(seriesOf));
  }

  series(ticker: string): Promise<Series | null> {
    return this.keep(`series:${ticker}`, SERIES_MS, async () => {
      const s = (await this.get(`/series/${encodeURIComponent(ticker)}`))?.series;
      return typeof s?.ticker === "string" ? seriesOf(s) : null;
    });
  }

  openEvents(series: string): Promise<KalshiEvent[]> {
    return this.keep(`open:${series}`, EVENT_MS, async () => {
      const r = await this.get(`/events?${new URLSearchParams({ series_ticker: series, status: "open", with_nested_markets: "true", limit: "20" })}`);
      return list(r?.events).filter(isEvent).map((e) => eventOf(e, this.now()));
    });
  }

  event(ticker: string): Promise<KalshiEvent | null> {
    return this.keep(`event:${ticker}`, EVENT_MS, async () => {
      const e = (await this.get(`/events/${encodeURIComponent(ticker)}?with_nested_markets=true`))?.event;
      return isEvent(e) ? eventOf(e, this.now()) : null;
    });
  }

  async eventOfMarket(ticker: string): Promise<KalshiEvent | null> {
    const m = (await this.keep(`market:${ticker}`, EVENT_MS, () => this.get(`/markets/${encodeURIComponent(ticker)}`)))?.market;
    return typeof m?.event_ticker === "string" ? this.event(m.event_ticker) : null;
  }

  candles(series: string, market: string, days: number): Promise<Candle[]> {
    return this.keep(`candles:${market}:${days}`, HISTORY_MS, async () => {
      const end = Math.floor(this.now() / 1000);
      const q = new URLSearchParams({ start_ts: String(end - days * 86_400), end_ts: String(end), period_interval: "1440" });
      return list((await this.get(`/series/${encodeURIComponent(series)}/markets/${encodeURIComponent(market)}/candlesticks?${q}`))?.candlesticks).filter((c) => Number.isFinite(c?.end_period_ts));
    });
  }
}
