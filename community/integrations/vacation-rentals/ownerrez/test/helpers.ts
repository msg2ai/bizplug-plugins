/**
 * A stand-in for OwnerRez's API v2 that answers `fetch` as its documentation says (https://api.ownerrez.com/help/v2
 * and its OpenAPI document): HTTP Basic with the account's email and a personal access token, a User-Agent on every
 * call, properties paged by `next_page_url`, a calendar of nights that leaves out the ones it has no data for, a
 * test quote made of charges without a total, amounts as decimals with zero amounts left out, an error as
 * { messages, code, status, status_code }, and (as from 5 January 2027) a 400 for an unknown query parameter or an
 * offset above 0. The adapter wired to it, with BizPlug's side played by the kit's caller. No network and no
 * account: `npm test` and `npm run demo` run on this.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://ownerrez.adapter.example";
export const API = "https://api.ownerrez.com";
export const EMAIL = "host@casa-azul.example";
export const TOKEN = "pt_stand-in-token-good";
export const BOOKING_URL = "https://casa-azul.example/book?property={unit}&arrival={check_in}&departure={check_out}&guests={guests}";
/** Monday to Thursday: three nights of the condo at 189.00, cleaning 150.00, lodging tax 12% of both. */
export const STAY = { unit: "310045", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
export const STAY_TOTAL = 80304;

export type Call = { method: string; path: string; query: URLSearchParams; body?: unknown; headers: Record<string, string> };
type Booked = { property: number; from: string; to: string };

const PROPERTIES = [
  { id: 310045, name: "GV-1204", external_name: "Gulf View 1204", active: true, max_guests: 8, max_adults: 6, bedrooms: 3, bathrooms: 2, currency_code: "USD", time_zone: "America/Chicago", check_in: "16:00", check_out: "10:00", public_url: "https://casa-azul.example/gulf-view-1204", nightly: 18900, cleaning: 15000, min_nights: 2 },
  { id: 310046, name: "Dune cottage", external_name: "", active: true, max_guests: 4, bedrooms: 2, bathrooms: 1, currency_code: "USD", time_zone: "America/Chicago", check_in: "16:00", check_out: "10:00", public_url: "https://casa-azul.example/dune-cottage", nightly: 12600, cleaning: 9000, min_nights: 1 },
  { id: 310047, name: "Winter flat", external_name: "Winter flat", active: true, is_snoozed: true, max_guests: 2, bedrooms: 1, bathrooms: 1, currency_code: "USD", public_url: "https://casa-azul.example/winter-flat", nightly: 9000, cleaning: 0, min_nights: 1 },
  { id: 310048, name: "Old barn", external_name: "Old barn", active: false, max_guests: 4, bedrooms: 2, bathrooms: 1, currency_code: "USD", public_url: "https://casa-azul.example/old-barn", nightly: 10000, cleaning: 0, min_nights: 1 },
];
const TAX_PERCENT = 12;
const cents = (n: number) => n / 100;

/**
 * `on` may answer any call itself; `currency` prices every property in another currency; `pageSize` pages the
 * properties; `publicUrls: false` gives no property a public website; `window` is the last night OwnerRez has data for.
 */
export function fakeOwnerRez(opts: { currency?: string; pageSize?: number; publicUrls?: boolean; window?: string; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const calls: Call[] = [];
  const tokens = new Map([[EMAIL, TOKEN]]);
  const booked: Booked[] = [];
  const blocked = new Set<string>();
  const arrivalDisallowed = new Set<string>();
  const departureDisallowed = new Set<string>();
  const stayDisallowed = new Set<string>();
  const error = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
    Response.json({ code, doc_url: `${API}/help/guides/api-errors#${code}`, messages: [message], status: code, status_code: status }, { status, headers });
  const taken = (property: number, day: number) => booked.some((b) => b.property === property && day >= dayNumber(b.from) && day < dayNumber(b.to));
  /** Saturdays cost a fifth more. */
  const rate = (p: (typeof PROPERTIES)[number], day: number) => (new Date(day * DAY_MS).getUTCDay() === 6 ? Math.round(p.nightly * 1.2) : p.nightly);
  const shown = ({ nightly, cleaning, min_nights, public_url, ...p }: (typeof PROPERTIES)[number]) => ({ ...p, currency_code: opts.currency ?? p.currency_code, ...(opts.publicUrls === false ? {} : { public_url }), key: `00000000-0000-0000-0000-${String(p.id).padStart(12, "0")}` });
  const statusOf = (p: (typeof PROPERTIES)[number], d: number) => (taken(p.id, d) ? "booked" : blocked.has(`${p.id}:${isoDay(d)}`) ? "blocked" : "available");

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, headers };
    if (init.body) call.body = JSON.parse(init.body);
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return error(404, "not_found", "Not this API.");
    if (!headers["user-agent"]) return error(400, "user_agent_required", "A User-Agent header is required.");
    const basic = /^Basic (.+)$/.exec(headers.authorization ?? "");
    const [email, ...rest] = basic ? Buffer.from(basic[1], "base64").toString("utf8").split(":") : [""];
    if (!basic || tokens.get(email) !== rest.join(":")) return error(401, "invalid_token", "The token is invalid, expired or inactive.");
    const p = u.pathname;
    const unknown = (allowed: string[]) => [...u.searchParams.keys()].find((k) => !allowed.includes(k));

    if (p === "/v2/properties" && init.method === "GET") {
      const odd = unknown(["active", "limit", "cursor", "offset", "include_rules"]);
      if (odd) return error(400, "unknown_parameter", `Unknown query parameter ${odd}.`);
      if (Number(u.searchParams.get("offset") ?? 0) > 0) return error(400, "offset_not_supported", "offset above 0 is not supported.");
      const all = PROPERTIES.filter((x) => (u.searchParams.get("active") ?? "true") === "true" ? x.active : !x.active).map(shown);
      const size = Math.min(Number(u.searchParams.get("limit") ?? 20), opts.pageSize ?? 100);
      const start = u.searchParams.has("cursor") ? Number(u.searchParams.get("cursor")!.replace(/^c/, "")) : 0;
      if (Number.isNaN(start)) return error(400, "invalid_cursor", "The cursor cannot be read.");
      const next = start + size < all.length ? `${API}/v2/properties?active=true&limit=${u.searchParams.get("limit") ?? 20}&cursor=c${start + size}` : null;
      return Response.json({ count: all.length, items: all.slice(start, start + size), limit: size, next_page_url: next, offset: 0 });
    }
    const cal = /^\/v2\/calendar\/(\d+)$/.exec(p);
    if (cal && init.method === "GET") {
      const odd = unknown(["from", "to", "since_utc"]);
      if (odd) return error(400, "unknown_parameter", `Unknown query parameter ${odd}.`);
      const prop = PROPERTIES.find((x) => x.id === Number(cal[1]) && x.active);
      if (!prop) return error(404, "not_found", "Record not found.");
      const from = dayNumber(u.searchParams.get("from"));
      const to = dayNumber(u.searchParams.get("to"));
      if (Number.isNaN(from) || Number.isNaN(to) || to - from > 366) return error(400, "validation_failed", "from and to are required dates, at most 366 days apart.");
      const days = [];
      // `to` is included. A night past the booking window has no data and is left out.
      for (let d = from; d <= to && (!opts.window || d <= dayNumber(opts.window)); d++) {
        const key = `${prop.id}:${isoDay(d)}`;
        const status = statusOf(prop, d);
        days.push({
          date: isoDay(d),
          status,
          ...(status === "booked" ? { booking_id: 9_000_000 + d } : {}),
          rate: { amount: cents(rate(prop, d)), rent: cents(prop.nightly), is_spot_rate: false },
          rules: {
            min_nights: prop.min_nights,
            ...(arrivalDisallowed.has(key) ? { is_arrival_disallowed: true } : {}),
            ...(departureDisallowed.has(key) ? { is_departure_disallowed: true } : {}),
            ...(stayDisallowed.has(key) ? { is_stay_disallowed: true } : {}),
          },
        });
      }
      return Response.json({ property_id: prop.id, currency_code: opts.currency ?? prop.currency_code, ...(days.length ? { days } : {}) });
    }
    if (p === "/v2/quotes" && init.method === "POST") {
      const b = (call.body ?? {}) as Record<string, unknown>;
      // Since 21 October 2026 a quote needs a guest unless it is a test.
      if (b.test !== true && b.guest_id === undefined) return error(400, "validation_failed", "guest_id is required unless test is true.");
      const prop = PROPERTIES.find((x) => x.id === b.property_id && x.active);
      if (!prop) return error(400, "validation_failed", "property_id does not reference a property on this account.");
      const from = dayNumber(b.arrival);
      const to = dayNumber(b.departure);
      if (Number.isNaN(from) || Number.isNaN(to) || to <= from || !Number.isInteger(b.adults) || (b.adults as number) < 1) return error(400, "validation_failed", "arrival, departure and adults are required.");
      if (to - from < prop.min_nights) return error(400, "validation_failed", `The minimum stay is ${prop.min_nights} nights.`);
      for (let d = from; d < to; d++) if (statusOf(prop, d) !== "available") return error(400, "validation_failed", "The dates are not available.");
      let rent = 0;
      for (let d = from; d < to; d++) rent += rate(prop, d);
      const tax = Math.round(((rent + prop.cleaning) * TAX_PERCENT) / 100);
      const charges = [
        { type: "rent", description: "Rent", amount: cents(rent), position: 1, is_taxable: true },
        // A charge of zero carries no amount.
        { type: "surcharge", description: "Cleaning fee", ...(prop.cleaning ? { amount: cents(prop.cleaning) } : {}), position: 2, is_taxable: true, surcharge_id: 71 },
        { type: "tax", description: "Lodging tax", amount: cents(tax), position: 3, rate: TAX_PERCENT, rate_is_percent: true, tax_id: 4 },
      ];
      // A test quote is priced and never saved: no id, no payment form.
      return Response.json({ property_id: prop.id, arrival: b.arrival, departure: b.departure, adults: b.adults, children: b.children ?? 0, check_in: prop.check_in, check_out: prop.check_out, charges });
    }
    return error(404, "not_found", "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return {
    fetch,
    calls,
    to,
    booked,
    blocked,
    arrivalDisallowed,
    departureDisallowed,
    stayDisallowed,
    /** The business deleted the token in OwnerRez: it stops working. */
    revoke: () => void tokens.set(EMAIL, "pt_another-token"),
  };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

/** One deployment's two secrets. */
export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; api?: ReturnType<typeof fakeOwnerRez>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const api = opts.api ?? fakeOwnerRez();
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "ownerrez", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: api.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { email: EMAIL, token: TOKEN, booking_url: BOOKING_URL, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, api, store, memory, time, bizplug, connect };
}
