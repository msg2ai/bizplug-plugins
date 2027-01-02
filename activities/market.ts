/**
 * What the `market` capability answers: the markets a business chose (its markets.csv rows) beside what their source
 * says now. Pure and without imports, so the kit's stand-in, BizPlug's server and the portal's preview all work it out
 * the same way. A figure is only ever the source's own: without an answer from it there is none.
 */

export const MARKET_DISPLAYS = ["number", "trend", "bars", "spread", "standings"] as const;
export type MarketDisplay = (typeof MARKET_DISPLAYS)[number];
export type MarketShape = "yes_no" | "one_of" | "range" | "levels" | "several";

/** One market as its source answers it (the `market/1` contract, community/integrations/kit/contracts/market-1.md). */
export type SourceMarket = {
  id: string;
  title: string;
  subtitle?: string;
  category: string;
  shape: MarketShape;
  status: "open" | "closed" | "settled";
  closes_at: string;
  settled_at?: string;
  outcomes: { id: string; name: string; question: string; chance: number | null; volume_24h?: number; result?: "yes" | "no" }[];
  outcomes_total?: number;
  volume: number;
  source: string;
  /** The market's own page at the source. */
  url?: string;
  /** The source's logo, for a black background. BizPlug adds it: an adapter does not send one. */
  logo?: string;
  read_at: string;
};
export type MarketPoint = { at: string; chance: number };

/** One row of markets.csv. */
export type MarketRow = { source?: string; market?: string; title?: string; answer?: string; display?: string; why?: string; button?: string; after?: string; guess?: string; list?: string };

/** One entry of a list the business published itself (its nominees), to draw beside the answer of the same name. */
export type OwnEntry = { name: string; group?: string; about?: string; image?: string; page?: string };

/**
 * `change`: the points its chance moved in a day. From 0.212.0, in standings: `volume` the contracts traded in 24 hours,
 * `trend` its chance as [days ago, chance] for the answers that lead, and what the business published about it itself.
 */
export type ShownOutcome = { name: string; chance: number | null; result?: "yes" | "no"; change?: number; volume?: number; trend?: [number, number][]; about?: string; image?: string; page?: string };

/** What the card draws for one market. */
export type ShownMarket = {
  title: string;
  why: string;
  button: string;
  /** The source did not answer: nothing but the title is known. */
  unavailable?: true;
  subtitle?: string;
  display?: MarketDisplay;
  status?: "open" | "closed" | "settled";
  /** What happened, once settled. */
  result?: string;
  settled_at?: string;
  closes_at?: string;
  /** The answer the figure is about: the only one, the one the business chose, or the one that leads. */
  lead?: { name: string; question: string; chance: number | null };
  /** One answer is in view, so its question can be answered with yes or no. */
  single?: boolean;
  /** The name of the one answer the business chose of several: what the figure is about. */
  answer?: string;
  /** `change` (standings): the points the answer's chance moved in a day, for the answers that lead. */
  outcomes?: ShownOutcome[];
  /** 0.212.0, standings of an open market: the reader may follow the prices while the card is open. */
  live?: true;
  /** How many answers the source has beside `outcomes`. */
  more?: number;
  /** spread: every band, in order. */
  bands?: { name: string; chance: number }[];
  /** trend: the lead's chance as [days ago, chance], oldest first. */
  trend?: [number, number][];
  guess?: "pick" | "yes_no";
  /** pick: the places of `outcomes` by name, so the order to choose from does not give the likeliest away. */
  order?: number[];
  source?: string;
  url?: string;
  logo?: string;
  read_at?: string;
};

export const MARKET_KEEP_DAYS = 7;
export const MARKET_TREND_DAYS = 30;
const SHOWN = 6;
/** standings: the answers ranked, and how many of them say how far they moved in a day (one read of the source each). */
export const MARKET_STANDINGS = 10;
export const MARKET_STANDING_MOVES = 5;
const DAY = 86_400_000;
const round = (n: number) => Math.round(n * 1000) / 1000;

/** The ways a market can be drawn, the best first. `one`: the business shows one of its answers only. */
export function marketDisplays(shape: MarketShape, one = false): MarketDisplay[] {
  if (shape === "yes_no" || one) return ["number", "trend"];
  if (shape === "range") return ["spread", "bars"];
  // Standings rank a field of contenders (the nominees of an award): not for levels, which are one scale.
  return shape === "levels" ? ["bars", "trend"] : ["bars", "standings", "trend"];
}

/** The answer the figure is about. Of levels ("above 3%", "above 3.5%"), the last one still more likely than not. */
export function marketLead(m: SourceMarket, answer?: string): SourceMarket["outcomes"][number] | undefined {
  const named = answer ? m.outcomes.find((o) => o.id === answer) : undefined;
  if (named || m.outcomes.length < 2) return named ?? m.outcomes[0];
  const best = [...m.outcomes].sort((a, b) => (b.chance ?? -1) - (a.chance ?? -1))[0];
  if (m.shape !== "levels") return best;
  const likely = m.outcomes.filter((o) => (o.chance ?? 0) >= 0.5);
  const falling = (m.outcomes[0].chance ?? 1) >= (m.outcomes[m.outcomes.length - 1].chance ?? 0);
  return (falling ? likely[likely.length - 1] : likely[0]) ?? best;
}

/** The outcome whose days are needed to draw the row, when it is drawn as a trend. */
export const trendOutcome = (row: MarketRow, m: SourceMarket) => (displayOf(row, m) === "trend" && m.status !== "settled" ? marketLead(m, row.answer)?.id : undefined);

const ranked = (m: SourceMarket) => [...m.outcomes].sort((a, b) => (b.chance ?? -1) - (a.chance ?? -1));
/** The outcomes whose days are needed to say how far each moved in a day, when the row is drawn as standings. */
export const standingMoves = (row: MarketRow, m: SourceMarket): string[] => (displayOf(row, m) === "standings" && m.status === "open" ? ranked(m).slice(0, MARKET_STANDING_MOVES).map((o) => o.id) : []);
/** The points a chance moved since the last day's figure at least 18 hours old; undefined without one. */
function dayChange(points: MarketPoint[], chance: number | null, now: number): number | undefined {
  if (chance === null) return undefined;
  const before = [...points].reverse().find((p) => now - Date.parse(p.at) >= 0.75 * DAY);
  return before ? Math.round(chance * 100) - Math.round(before.chance * 100) : undefined;
}

/** A row's `list`: the key of one of the business's own lists, and after a colon the one category its entries are of. */
export function ownList(list: string | undefined): { key: string; group: string } {
  const at = (list ?? "").indexOf(":");
  return at < 0 ? { key: (list ?? "").trim(), group: "" } : { key: list!.slice(0, at).trim(), group: list!.slice(at + 1).trim() };
}
const plainName = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** The business's own entry of that name, or none: never a near match, and never one of two with the same name. */
export function ownEntry(own: OwnEntry[], name: string, group = ""): OwnEntry | undefined {
  const want = plainName(name);
  const fits = want ? own.filter((e) => plainName(e.name) === want && (!group || plainName(e.group ?? "") === plainName(group))) : [];
  return fits.length === 1 ? fits[0] : undefined;
}
const ABOUT = 300;

function displayOf(row: MarketRow, m: SourceMarket): MarketDisplay {
  const fits = marketDisplays(m.shape, Boolean(row.answer && m.outcomes.some((o) => o.id === row.answer)));
  return fits.includes(row.display as MarketDisplay) ? (row.display as MarketDisplay) : fits[0];
}

const sinceDays = (points: MarketPoint[], now: number) => points.map((p): [number, number] => [Math.round((now - Date.parse(p.at)) / DAY), round(p.chance)]);

/**
 * One row as the card draws it; null once a settled market's time is over. `m` null: the source did not answer.
 * `own` (0.212.0): the entries of the list the row names; without it standings are drawn as before that version.
 */
export function shownMarket(row: MarketRow, m: SourceMarket | null, points: MarketPoint[] = [], now = Date.now(), days: Record<string, MarketPoint[]> = {}, own?: OwnEntry[]): ShownMarket | null {
  const words = { why: row.why ?? "", button: row.button ?? "" };
  if (!m) return { title: row.title || "Market", ...words, unavailable: true };
  if (m.status === "settled" && (/^remove/i.test(row.after ?? "") || now - Date.parse(m.settled_at ?? m.closes_at) > MARKET_KEEP_DAYS * DAY)) return null;
  const one = row.answer ? m.outcomes.find((o) => o.id === row.answer) : undefined;
  const single = Boolean(one) || m.outcomes.length === 1;
  const lead = marketLead(m, row.answer);
  const display = displayOf(row, m);
  const short = (o: SourceMarket["outcomes"][number]) => {
    const change = display === "standings" && days[o.id] ? dayChange(days[o.id], o.chance, now) : undefined;
    return { name: o.name, chance: o.chance === null ? null : round(o.chance), ...(o.result ? { result: o.result } : {}), ...(change === undefined ? {} : { change }), ...more(o) };
  };
  const more = (o: SourceMarket["outcomes"][number]): Partial<ShownOutcome> => {
    if (!own || display !== "standings") return {};
    const mine = ownEntry(own, o.name, ownList(row.list).group);
    const trend = sinceDays(days[o.id] ?? [], now);
    return {
      ...(o.volume_24h === undefined ? {} : { volume: o.volume_24h }),
      ...(trend.length > 1 ? { trend } : {}),
      ...(mine?.about ? { about: mine.about.length > ABOUT ? `${mine.about.slice(0, ABOUT - 1).trimEnd()}…` : mine.about } : {}),
      ...(mine?.image ? { image: mine.image } : {}),
      ...(mine?.page ? { page: mine.page } : {}),
    };
  };
  const most = display === "standings" ? MARKET_STANDINGS : SHOWN;

  let some = single ? [] : m.outcomes;
  if (some.length > most) {
    if (m.shape === "levels" || m.shape === "range") {
      // In their own order, around the one that leads.
      const at = Math.max(0, Math.min(some.indexOf(lead!) - SHOWN / 2 + 1, some.length - SHOWN));
      some = some.slice(at, at + SHOWN);
    } else some = ranked(m).slice(0, most);
  } else if (!single && m.shape !== "levels" && m.shape !== "range") some = [...some].sort((a, b) => (b.chance ?? -1) - (a.chance ?? -1));

  const guess = /^yes/i.test(row.guess ?? "") && m.status === "open" ? (!single && (m.shape === "one_of" || m.shape === "range") ? ("pick" as const) : ("yes_no" as const)) : undefined;
  const won = m.outcomes.filter((o) => o.result === "yes");
  const result = single ? (lead?.result === "yes" ? "Yes" : "No") : won.length ? won.slice(0, 4).map((o) => o.name).join(", ") + (won.length > 4 ? ` and ${won.length - 4} more` : "") : "None of the answers";
  return {
    title: m.title,
    ...(m.subtitle ? { subtitle: m.subtitle } : {}),
    ...words,
    display,
    status: m.status,
    closes_at: m.closes_at,
    ...(m.status === "settled" ? { result, settled_at: m.settled_at ?? m.closes_at } : {}),
    ...(lead ? { lead: { name: lead.name, question: lead.question, chance: lead.chance === null ? null : round(lead.chance) } } : {}),
    ...(one && m.outcomes.length > 1 ? { answer: one.name } : {}),
    ...(single ? { single: true } : { outcomes: some.map(short), more: Math.max(0, (m.outcomes_total ?? m.outcomes.length) - some.length) }),
    ...(display === "spread" ? { bands: m.outcomes.map((o) => ({ name: o.name, chance: round(o.chance ?? 0) })) } : {}),
    ...(display === "trend" ? { trend: sinceDays(points, now) } : {}),
    ...(own && display === "standings" && m.status === "open" ? { live: true as const } : {}),
    ...(guess ? { guess } : {}),
    ...(guess === "pick" ? { order: some.map((_, i) => i).sort((a, b) => (m.shape === "range" ? a - b : some[a].name.localeCompare(some[b].name))) } : {}),
    source: m.source,
    ...(m.url ? { url: m.url } : {}),
    ...(m.logo ? { logo: m.logo } : {}),
    read_at: m.read_at,
  };
}

/** A market as a card before plugin version 0.148.0 draws it: without the source's logo and page, or the answer's name. */
export function plainMarket(m: ShownMarket): ShownMarket {
  const out = { ...m };
  delete out.url;
  delete out.logo;
  delete out.answer;
  return out;
}

/** The tool's whole answer. `note` is said with every figure, by the card and by the assistant. */
export const marketsAnswer = (shown: (ShownMarket | null)[], business: string) => ({
  markets: shown.filter((x): x is ShownMarket => Boolean(x)),
  note: `Market prices, not advice or a forecast by ${business}.`,
});

/** What is wrong with the rows of markets.csv beyond what every data file is checked for. */
export function marketRowProblems(rows: MarketRow[]): string[] {
  const out: string[] = [];
  rows.forEach((r, i) => {
    const say = (m: string) => out.push(`Market ${i + 1}: ${m}`);
    if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(r.source ?? "")) say("the source is not one that is offered.");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(r.market ?? "")) say("the market's id is not one a source gives.");
    if (r.answer && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(r.answer)) say("the answer's id is not one a source gives.");
    if (r.display && !(MARKET_DISPLAYS as readonly string[]).includes(r.display)) say(`the display must be one of ${MARKET_DISPLAYS.join(", ")}.`);
    if ((r.why ?? "").length > 160) say("why it matters is at most 160 characters.");
    if (r.list && !/^[a-z][a-z0-9_-]{0,39}(:.{1,120})?$/.test(r.list)) say("your own list is the name of its file, and after a colon one category.");
    if ((r.button ?? "").length > 40) say("the button is at most 40 characters.");
    if (rows.findIndex((x) => x.source === r.source && x.market === r.market && (x.answer ?? "") === (r.answer ?? "")) < i) say("is there twice.");
  });
  return out;
}
