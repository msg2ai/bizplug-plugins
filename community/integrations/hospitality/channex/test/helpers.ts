/**
 * A stand-in for Channex's API v1 that answers `fetch` as its reference pages describe it (docs.channex.io, "FOR
 * PMS"): the same paths, the same field names, lists wrapped in `data` with `meta`, 401 for a key it does not take,
 * 404 for a property the key does not open. And the adapter wired to it, with BizPlug's side played by the kit's
 * caller. No network and no account: `npm test` and `npm run demo` run on this.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createChannex } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://channex.adapter.example";
export const API = "https://app.channex.io/api/v1";
export const KEY = "uU08XiMgk8a7CrY4xUjAReUIuTrn83Rtest/good+key";
/** A key that opens two properties, as a key made for a whole account does. */
export const MULTI_KEY = "uU08XiMgk8a7CrY4xUjAReUIuTrn83Rtest/two+properties";
export const BOOKING_PAGE = "https://hotel-azul.example/book?room={room_type_id}&rate={rate_plan_id}&in={check_in}&out={check_out}&a={adults}&c={children}";

export const PROPERTY_ID = "716305c4-561a-4561-a187-7f5b8aeb5920";
export const OTHER_ID = "37d1c98a-bb20-4ca4-a8ce-bc1ee78d9455";
export const DOUBLE = "6db77022-a078-49be-9270-cdb01d731730";
export const SUITE = "994d1375-dbbd-4072-8724-b2ab32ce781b";
export const DORM = "2e5a6f0c-3b7d-4c1e-9a58-0d4f6b7c8e91";
export const DOUBLE_BAR = "6b27f60c-e0ef-4600-aeb5-3fcb6ff2a54e";
export const DOUBLE_NR = "bab451e7-9ab1-4cc4-aa16-107bf7bbabb2";
export const DOUBLE_CHANNEL = "0c0c2a2e-5d53-4a8b-9d0a-41f5a1c2b3d4";
export const SUITE_RATE = "77229f71-8c8f-4d79-92ed-749002407267";
export const SUITE_PERSON = "f1d2c3b4-a596-4877-8695-a4b3c2d1e0f9";
export const DORM_RATE = "4a3b2c1d-0e9f-4876-a543-210fedcba987";
export const TAX_SET = "b70b756d-0b81-431d-a35c-f3dee28a00a7";
/** Monday to Thursday in the sea-view double: 3 nights at 120.00, one price whatever the guests. */
export const STAY = { unit: DOUBLE, check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
export const STAY_TOTAL = 36000;

export type Call = { path: string; query: URLSearchParams; key: string };
type Plan = { id: string; title: string; room: string; sell_mode: string; nightly: number; min: number; currency?: string; tax_set_id?: string | null; children_fee?: string; parent?: string; channel?: boolean };

const PROPERTIES = [
  { id: PROPERTY_ID, title: "Hotel Azul" },
  { id: OTHER_ID, title: "Hotel Verde" },
];
const ROOM_TYPES = [
  { id: DOUBLE, title: "Sea view double", occ_adults: 2, occ_children: 1, room_kind: "room", description: "<p>A double room <b>above</b> the bay.</p>", photos: [{ url: "https://img.channex.example/double.jpg", kind: "photo", position: 0 }, { url: "not a link", kind: "photo", position: 1 }] },
  { id: SUITE, title: "Family suite", occ_adults: 4, occ_children: 1, room_kind: "room", description: null, photos: [] },
  // Beds in a shared room: not one thing to book.
  { id: DORM, title: "Dormitory", occ_adults: 1, occ_children: 0, room_kind: "dorm", description: null, photos: [] },
];
/** Rates in cents here; Channex answers decimals as text ("120.00"). */
const plansOf = (opts: { currency?: string }): Plan[] => [
  { id: DOUBLE_BAR, title: "Best available rate", room: DOUBLE, sell_mode: "per_room", nightly: 12000, min: 2 },
  // Follows the best available rate, 10% cheaper: not the one offered unless it is named.
  { id: DOUBLE_NR, title: "Non-refundable", room: DOUBLE, sell_mode: "per_room", nightly: 10800, min: 2, parent: DOUBLE_BAR },
  // Made by a channel for its own mapping.
  { id: DOUBLE_CHANNEL, title: "Channel rate", room: DOUBLE, sell_mode: "per_room", nightly: 1, min: 1, channel: true },
  { id: SUITE_RATE, title: "Suite rate", room: SUITE, sell_mode: "per_room", nightly: 21050, min: 1, tax_set_id: TAX_SET, children_fee: "15.00" },
  { id: SUITE_PERSON, title: "Suite per person", room: SUITE, sell_mode: "per_person", nightly: 9000, min: 1 },
  { id: DORM_RATE, title: "Bed", room: DORM, sell_mode: "per_room", nightly: 3000, min: 1 },
].map((p) => ({ currency: opts.currency ?? "EUR", ...p }));

/** `on` may answer any call itself; `keys` are the API keys it knows. */
export function fakeChannex(opts: { keys?: string[]; currency?: string; exclusiveTax?: boolean; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const keys = new Set(opts.keys ?? [KEY, MULTI_KEY]);
  const calls: Call[] = [];
  const plans = plansOf(opts);
  /** Nights with no room left, by room type: "<room type id> 2027-04-13". */
  const full = new Set<string>();
  const error = (status: number, code: string, title: string) => Response.json({ errors: { code, title } }, { status });
  const rate = (p: Plan, day: number) => {
    // Saturdays cost a quarter more. 20 April is a night priced 0: closed (docs: stop_sell).
    if (isoDay(day) === "2027-04-20") return 0;
    return new Date(day * DAY_MS).getUTCDay() === 6 ? Math.round(p.nightly * 1.25) : p.nightly;
  };
  const page = <T>(all: T[], q: URLSearchParams) => {
    const n = Number(q.get("pagination[page]") ?? 1);
    // Ten entries unless more are asked for (docs: Pagination).
    const limit = Number(q.get("pagination[limit]") ?? 10);
    return Response.json({ data: all.slice((n - 1) * limit, n * limit), meta: { page: n, limit, total: all.length, order_by: "title", order_direction: "asc" } });
  };

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { path: u.pathname.replace(/^\/api\/v1/, ""), query: u.searchParams, key: init.headers["user-api-key"] ?? "" };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (!url.startsWith(`${API}/`) || init.method !== "GET") return error(404, "resource_not_found", "Resource Not Found");
    if (!keys.has(call.key)) return error(401, "unauthorized", "Unauthorized");
    const q = u.searchParams;
    const opened = call.key === MULTI_KEY ? PROPERTIES : PROPERTIES.slice(0, 1);
    const reaches = (id: string | null) => opened.some((p) => p.id === id);
    const property = (p: (typeof PROPERTIES)[number]) => ({ type: "property", id: p.id, attributes: { id: p.id, title: p.title, currency: opts.currency ?? "EUR", is_active: true, property_type: "hotel", timezone: "Europe/Lisbon", default_tax_set_id: TAX_SET }, relationships: { users: { data: [] }, groups: { data: [] } } });

    if (call.path === "/properties") return page(opened.map(property), q);
    const one = /^\/properties\/([^/]+)$/.exec(call.path);
    if (one) {
      const p = opened.find((x) => x.id === one[1]);
      return p ? Response.json({ data: property(p) }) : error(404, "resource_not_found", "Resource Not Found");
    }

    if (call.path === "/room_types") {
      const mine = q.get("filter[property_id]") === PROPERTY_ID && reaches(PROPERTY_ID);
      return page(
        (mine ? ROOM_TYPES : []).map(({ description, photos, ...t }, position) => ({
          type: "room_type",
          id: t.id,
          attributes: { ...t, position, count_of_rooms: 4, occ_infants: 0, default_occupancy: t.occ_adults, capacity: null, content: { description, photos } },
          relationships: { property: { data: { type: "property", id: PROPERTY_ID } }, facilities: { data: [] } },
        })),
        q,
      );
    }

    if (call.path === "/rate_plans") {
      const mine = q.get("filter[property_id]") === PROPERTY_ID && reaches(PROPERTY_ID);
      return page(
        (mine ? plans : []).map((p) => ({
          type: "rate_plan",
          id: p.id,
          attributes: { id: p.id, title: p.title, sell_mode: p.sell_mode, rate_mode: p.parent ? "derived" : "manual", currency: p.currency, meal_type: "none", tax_set_id: p.tax_set_id ?? null, children_fee: p.children_fee ?? "0.00", infant_fee: "0.00", options: [{ occupancy: 2, is_primary: true, rate: (p.nightly / 100).toFixed(2) }] },
          relationships: {
            room_type: { data: { type: "room_type", id: p.room } },
            property: { data: { type: "property", id: PROPERTY_ID } },
            ...(p.parent ? { parent_rate_plan: { data: { type: "rate_plan", id: p.parent } } } : {}),
            ...(p.channel ? { channel: { data: { type: "channel", id: "9f2a7c11-3d4e-4f5a-8b6c-7d8e9f0a1b2c" } } } : {}),
          },
        })),
        q,
      );
    }

    if (call.path === "/restrictions") {
      const from = dayNumber(q.get("filter[date][gte]"));
      const to = dayNumber(q.get("filter[date][lte]"));
      const asked = (q.get("filter[restrictions]") ?? "").split(",").filter(Boolean);
      if (!q.get("filter[property_id]") || Number.isNaN(from) || Number.isNaN(to) || to < from || !asked.length) return Response.json({ errors: { code: "bad_request", title: "Bad Request", details: { date: ["is required"] } } }, { status: 422 });
      // A property the key cannot reach: an empty `data`, not an error (docs: Read Restrictions API).
      if (q.get("filter[property_id]") !== PROPERTY_ID || !reaches(PROPERTY_ID)) return Response.json({ data: {} });
      const data: Record<string, Record<string, Record<string, unknown>>> = {};
      for (const p of plans) {
        data[p.id] = {};
        // `to` is included.
        for (let d = from; d <= to; d++) {
          const date = isoDay(d);
          const cents = rate(p, d);
          const left = cents > 0 && !full.has(`${p.room} ${date}`) ? 3 : 0;
          const values: Record<string, unknown> = {
            rate: (cents / 100).toFixed(2),
            availability: left,
            stop_sell: left === 0,
            stop_sell_manual: false,
            closed_to_arrival: date === "2027-04-18",
            closed_to_departure: date === "2027-04-25",
            min_stay_arrival: p.min,
            min_stay_through: 1,
            max_stay: 14,
            max_sell: null,
          };
          // Only the values named come back.
          data[p.id][date] = Object.fromEntries(Object.entries(values).filter(([k]) => asked.includes(k)));
        }
      }
      return Response.json({ data });
    }

    const taxSet = /^\/tax_sets\/([^/]+)$/.exec(call.path);
    if (taxSet) {
      if (taxSet[1] !== TAX_SET) return error(404, "resource_not_found", "Resource Not Found");
      const tax = (title: string, is_inclusive: boolean, logic: string, amount: string) => ({ id: randomId(), title, type: "tax", is_inclusive, logic, rate: amount, currency: null, applicable_date_ranges: [], max_nights: null, skip_nights: null, taxes: [], level: 0 });
      return Response.json({
        data: {
          type: "tax_set",
          id: TAX_SET,
          attributes: { id: TAX_SET, title: "Default", currency: "EUR", associated_rate_plan_ids: [SUITE_RATE], taxes: [tax("10% VAT", true, "percent", "10.00"), ...(opts.exclusiveTax ? [tax("City tax", false, "per_person_per_night", "2.50")] : [])] },
          relationships: { property: { data: { type: "property", id: PROPERTY_ID } } },
        },
      });
    }
    return error(404, "resource_not_found", "Resource Not Found");
  };

  /** The calls made so far to a Channex path. */
  const to = (path: string) => calls.filter((c) => c.path === path || c.path.startsWith(`${path}/`));
  return { fetch, calls, to, full, revoke: (key: string) => keys.delete(key) };
}

const randomId = () => `${randomBytes(4).toString("hex")}-0000-4000-8000-${randomBytes(6).toString("hex")}`;

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

/** One deployment's two secrets. Instances given the same ones are one deployment, as several machines would be. */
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
export function makeApp(opts: { env?: Env; store?: Kv; channex?: ReturnType<typeof fakeChannex>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const channex = opts.channex ?? fakeChannex();
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "channex", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), CHANNEX_API_BASE: API, ...opts.env };
  const made = createChannex(env, { store, fetch: channex.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  /** A connection that quotes totals: the business said its nightly rates are the whole price, and gave its page. */
  const connectWithTotals = (fields: Record<string, string> = {}) => connect({ booking_url: BOOKING_PAGE, totals: "nightly_rates", ...fields });
  return { ...made, env, channex, store, memory, time, bizplug, connect, connectWithTotals };
}
