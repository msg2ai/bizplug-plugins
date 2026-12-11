/**
 * A stand-in for Mews's Connector API that answers `fetch` as its documentation describes it
 * (https://docs.mews.com/connector-api): every call an HTTP POST to /api/connector/v1/<Resource>/<Action> with
 * ClientToken, AccessToken and Client in the JSON body, PascalCase field names, ids that are UUIDs, a time unit
 * that starts at the property's local midnight written in UTC, paged lists with `Limitation` and `Cursor`, amounts as
 * { Currency, NetValue, GrossValue, TaxValues, Breakdown }, errors as an HTTP status with { Message, RequestId, Details }.
 * Its shapes were checked against Mews's public demo environment (README: Tested against Mews's demo environment).
 * And the adapter wired to it, with BizPlug's side played by the kit's caller. No network and no account:
 * `npm test` and `npm run demo` run on this.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, dayNumber, isoDay, localParts, zonedToUtc, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createMews } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://mews.adapter.example";
export const API = "https://api.mews.com";
/** The integration's ClientToken, as the operator sets it. */
export const CLIENT_TOKEN = "TEST-CLIENT-TOKEN-0000000000000000-1111111111111111111111111111111";
/** A property's AccessToken, as a business gives it. */
export const KEY = "TEST-ACCESS-TOKEN-0000000000000000-2222222222222222222222222222222";
/** An access token of a portfolio (several properties). */
export const PORTFOLIO_KEY = "TEST-PORTFOLIO-TOKEN-000000000000000-333333333333333333333333333333";
export const ENGINE = "https://app.mews.com/distributor/11111111-aaaa-4bbb-8ccc-222222222222";

export const ENTERPRISE = "c0ffee00-0000-4000-8000-000000000001";
export const SERVICE = "5e121ce0-0000-4000-8000-000000000001";
export const SERVICE_2 = "5e121ce0-0000-4000-8000-000000000002";
export const ROOM = "aaaaaaaa-0001-4000-8000-000000000001";
export const SUITE = "aaaaaaaa-0002-4000-8000-000000000002";
export const MEETING = "aaaaaaaa-0003-4000-8000-000000000003";
export const ADULT = "ad000000-0000-4000-8000-000000000001";
export const CHILD = "ad000000-0000-4000-8000-000000000002";
export const INFANT = "ad000000-0000-4000-8000-000000000003";
export const RATE = "7a7e0000-0000-4000-8000-000000000001";
export const ZONE = "Europe/Budapest";

/** Three nights, Monday to Wednesday, in the sea-view double: 120.00 a night with VAT in it, 10.00 a night for the child, city tax 2.50 an adult a night. */
export const STAY = { unit: ROOM, check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
/** 3 x 120.00 + 3 x 10.00 for the rooms, 3 x 2 x 2.50 city tax. */
export const STAY_ROOMS = 39000;
export const STAY_CITY_TAX = 1500;
export const STAY_TOTAL = STAY_ROOMS + STAY_CITY_TAX;

export type Call = { path: string; url: string; body: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Nightly prices in cents; Mews answers decimals (120, 132.5). */
const NIGHTLY: Record<string, number> = { [ROOM]: 12000, [SUITE]: 21050, [MEETING]: 5000 };
const EXTRA_CHILD = 1000;
const CITY_TAX = 250;
const CATEGORIES = [
  { Id: ROOM, ServiceId: SERVICE, IsActive: true, Type: "Room", Names: { "en-GB": "Sea view double", "es-ES": "Doble con vistas al mar" }, ShortNames: { "en-GB": "SVD" }, Descriptions: { "en-GB": "<p>A double room <b>above</b> the bay.</p>" }, Ordering: 1, Capacity: 2, ExtraCapacity: 1 },
  { Id: SUITE, ServiceId: SERVICE, IsActive: true, Type: "Suite", Names: { "en-GB": "Family suite" }, ShortNames: {}, Descriptions: {}, Ordering: 2, Capacity: 4, ExtraCapacity: 1 },
  { Id: MEETING, ServiceId: SERVICE, IsActive: true, Type: "MeetingRoom", Names: { "en-GB": "Boardroom" }, ShortNames: {}, Descriptions: {}, Ordering: 3, Capacity: 12, ExtraCapacity: 0 },
  // Deleted in Mews: asked for as ActivityStates "Active", so never answered.
  { Id: "aaaaaaaa-0009-4000-8000-000000000009", ServiceId: SERVICE, IsActive: false, Type: "Room", Names: { "en-GB": "Old wing" }, ShortNames: {}, Descriptions: {}, Ordering: 9, Capacity: 2, ExtraCapacity: 0 },
];
const AGE_CATEGORIES = [
  { Id: INFANT, ServiceId: SERVICE, Classification: "Child", MinimalAge: 0, MaximalAge: 2, IsActive: true },
  { Id: ADULT, ServiceId: SERVICE, Classification: "Adult", MinimalAge: null, MaximalAge: null, IsActive: true },
  { Id: CHILD, ServiceId: SERVICE, Classification: "Child", MinimalAge: 3, MaximalAge: 17, IsActive: true },
];

const amount = (cents: number, currency: string, vat = 0.1) => {
  const gross = cents / 100;
  const net = Math.round(cents / (1 + vat)) / 100;
  const tax = Math.round((gross - net) * 100) / 100;
  return { Currency: currency, NetValue: net, GrossValue: gross, TaxValues: [{ Code: "XX-S", Value: tax }], Breakdown: { Items: [{ TaxRateCode: "XX-S", NetValue: net, TaxValue: tax }] } };
};

/** `on` may answer any call itself; `tokens` are the AccessTokens it knows. */
export function fakeMews(opts: { tokens?: string[]; currency?: string; pricing?: "Gross" | "Net"; twoServices?: boolean; hourlyOnly?: boolean; childless?: boolean; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const tokens = new Set(opts.tokens ?? [KEY, PORTFOLIO_KEY]);
  const calls: Call[] = [];
  const currency = opts.currency ?? "EUR";
  /** Nights with no room left, by category: "<category id> 2027-04-13". */
  const full = new Set<string>();
  /** Nights nobody priced, by category: Mews prices them 0. */
  const unpriced = new Set<string>([`${ROOM} 2027-04-20`]);
  const error = (status: number, message: string, headers: Record<string, string> = {}) => Response.json({ Message: message, RequestId: "3f0a8a4e-1c3b-4a4e-9f55-0c8f5a7e1d11", Details: null }, { status, headers });

  /** The rates, newest first as Mews answers them: hundreds for availability blocks, and the default one last. */
  const rates = [
    ...Array.from({ length: 230 }, (_, i) => ({ Id: `b10c0000-0000-4000-8000-${String(i).padStart(12, "0")}`, ServiceId: SERVICE, IsActive: true, IsEnabled: true, IsPublic: false, IsDefault: false, IsBaseRate: true, Type: "AvailabilityBlock", Names: { "en-GB": `Block ${i}` } })),
    { Id: "0fa7e000-0000-4000-8000-000000000001", ServiceId: SERVICE, IsActive: true, IsEnabled: true, IsPublic: false, IsDefault: false, IsBaseRate: true, Type: "Private", Names: { "en-GB": "Corporate" } },
    { Id: "0fa7e000-0000-4000-8000-000000000002", ServiceId: SERVICE, IsActive: true, IsEnabled: false, IsPublic: true, IsDefault: false, IsBaseRate: true, Type: "Public", Names: { "en-GB": "Switched off" } },
    { Id: "0fa7e000-0000-4000-8000-000000000003", ServiceId: SERVICE, IsActive: true, IsEnabled: true, IsPublic: true, IsDefault: false, IsBaseRate: false, Type: "Public", Names: { "en-GB": "Non-refundable" }, BaseRateId: RATE },
    { Id: RATE, ServiceId: SERVICE, IsActive: true, IsEnabled: true, IsPublic: true, IsDefault: true, IsBaseRate: true, Type: "Public", Names: { "en-GB": "Best available rate" } },
  ];

  const day = (id: string, name: string, active = true) => ({ Id: id, EnterpriseId: ENTERPRISE, IsActive: active, Names: { "en-GB": name }, Ordering: 0, Options: { BillAsPackage: false }, Data: { Discriminator: "Bookable", Value: { StartOffset: "P0M0DT15H0M0S", EndOffset: "P0M0DT11H0M0S", OccupancyStartOffset: "P0M0DT15H0M0S", OccupancyEndOffset: "P0M0DT10H0M0S", TimeUnitPeriod: "Day" } } });
  const services = () => [
    ...(opts.hourlyOnly ? [] : [day(SERVICE, "Accommodation")]),
    { Id: "5e121ce0-0000-4000-8000-0000000000aa", EnterpriseId: ENTERPRISE, IsActive: true, Names: { "en-GB": "Meeting rooms by the hour" }, Ordering: 1, Options: { BillAsPackage: false }, Data: { Discriminator: "Bookable", Value: { StartOffset: "P0M0DT0H0M0S", EndOffset: "P0M0DT0H0M0S", OccupancyStartOffset: "P0M0DT0H0M0S", OccupancyEndOffset: "P0M0DT0H0M0S", TimeUnitPeriod: "Hour" } } },
    { Id: "5e121ce0-0000-4000-8000-0000000000bb", EnterpriseId: ENTERPRISE, IsActive: true, Names: { "en-GB": "Restaurant" }, Ordering: 2, Options: { BillAsPackage: false }, Data: { Discriminator: "Additional", Value: { Promotions: {} } } },
    day("5e121ce0-0000-4000-8000-0000000000cc", "Closed annex", false),
    ...(opts.twoServices ? [day(SERVICE_2, "Annex")] : []),
  ];

  /** A page of `items` as Mews's pagination gives it: `Count` items after `Cursor`, and the id of the last one as the next cursor. */
  const page = (key: string, items: { Id: string }[], limitation: any) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const after = limitation?.Cursor ? items.findIndex((i) => i.Id === limitation.Cursor) + 1 : 0;
    const slice = items.slice(after, after + Number(limitation?.Count ?? 100));
    return Response.json({ [key]: slice, Cursor: slice.at(-1)?.Id ?? null });
  };
  /** The time units from `first` to `last`: both must be the start of a local day in the property's zone, or Mews refuses (docs: Time units). */
  const units = (first: string, last: string): string[] | null => {
    const start = Date.parse(first);
    const end = Date.parse(last);
    if (Number.isNaN(start) || Number.isNaN(end) || end < start || end - start > 367 * 86_400_000) return null;
    const out: string[] = [];
    for (let d = dayNumber(localParts(start + 6 * 3_600_000, ZONE).date); ; d++) {
      const at = zonedToUtc(isoDay(d), 0, ZONE);
      if (at > end) break;
      out.push(new Date(at).toISOString().replace(".000Z", "Z"));
    }
    return out.length && Date.parse(out[0]) === start && Date.parse(out.at(-1)!) === end ? out : null;
  };
  const dateOf = (unit: string) => localParts(Date.parse(unit) + 6 * 3_600_000, ZONE).date;
  const nightly = (id: string, date: string) => {
    if (unpriced.has(`${id} ${date}`)) return 0;
    // Saturdays cost a quarter more.
    return new Date(`${date}T00:00:00Z`).getUTCDay() === 6 ? Math.round(NIGHTLY[id] * 1.25) : NIGHTLY[id];
  };

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace("/api/connector/v1/", "");
    let body: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      body = init.body ? JSON.parse(init.body) : {};
    } catch {
      return error(400, "Invalid JSON");
    }
    const call: Call = { path, url, body };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API || !u.pathname.startsWith("/api/connector/v1/") || init.method !== "POST") return new Response("Not found", { status: 404 });
    if (body.ClientToken !== CLIENT_TOKEN || !tokens.has(body.AccessToken) || typeof body.Client !== "string" || !body.Client) return error(401, "Cannot perform operation or session has expired.");

    if (path === "configuration/get") {
      return Response.json({
        NowUtc: new Date(NOW).toISOString(),
        Enterprise: {
          Id: ENTERPRISE,
          Name: "Hotel Azul",
          TimeZoneIdentifier: ZONE,
          DefaultLanguageCode: "en-GB",
          Pricing: opts.pricing ?? "Gross",
          IsPortfolio: body.AccessToken === PORTFOLIO_KEY,
          Currencies: [{ Currency: currency, IsDefault: true, IsEnabled: true }, { Currency: "USD", IsDefault: false, IsEnabled: true }],
          WebsiteUrl: "https://hotel-azul.example",
        },
        Service: null,
        PaymentCardStorage: null,
        IsIdentityDocumentNumberRequired: false,
      });
    }
    if (path === "services/getAll") return page("Services", services().filter((s) => !body.ServiceType || s.Data.Discriminator === body.ServiceType), body.Limitation);
    if (path === "resourceCategories/getAll") {
      if (![SERVICE, SERVICE_2].includes(body.ServiceIds?.[0])) return error(400, "Invalid ServiceIds");
      return page("ResourceCategories", body.ServiceIds[0] === SERVICE ? CATEGORIES.filter((c) => c.IsActive || !body.ActivityStates?.includes("Active")) : [], body.Limitation);
    }
    if (path === "ageCategories/getAll") return page("AgeCategories", opts.childless ? AGE_CATEGORIES.filter((a) => a.Id === ADULT) : AGE_CATEGORIES, body.Limitation);
    if (path === "rates/getAll") {
      if (body.ServiceIds?.[0] !== SERVICE) return error(400, "Invalid ServiceIds");
      const wanted = Array.isArray(body.RateIds) ? rates.filter((r) => body.RateIds.includes(r.Id)) : rates;
      return page("Rates", wanted, body.Limitation);
    }
    if (path === "services/getAvailability") {
      const starts = units(body.FirstTimeUnitStartUtc, body.LastTimeUnitStartUtc);
      if (body.ServiceId !== SERVICE || !starts) return error(400, "Invalid FirstTimeUnitStartUtc");
      return Response.json({
        DatesUtc: starts,
        TimeUnitStartsUtc: starts,
        CategoryAvailabilities: CATEGORIES.filter((c) => c.IsActive).map((c) => ({ CategoryId: c.Id, Availabilities: starts.map((s) => (full.has(`${c.Id} ${dateOf(s)}`) ? 0 : 3)), Adjustments: starts.map(() => 0) })),
      });
    }
    if (path === "rates/getPricing") {
      const starts = units(body.FirstTimeUnitStartUtc, body.LastTimeUnitStartUtc);
      if (body.RateId !== RATE || !starts) return error(400, "Invalid RateId");
      return Response.json({
        Currency: currency,
        DatesUtc: starts,
        TimeUnitStartsUtc: starts,
        BaseAmountPrices: starts.map(() => amount(10000, currency)),
        CategoryPrices: CATEGORIES.filter((c) => c.IsActive).map((c) => ({ CategoryId: c.Id, AmountPrices: starts.map((s) => amount(nightly(c.Id, dateOf(s)), currency)) })),
        CategoryAdjustments: [],
        AgeCategoryAdjustments: [],
        RelativeAdjustment: 0,
        AbsoluteAdjustment: 0,
        EmptyUnitAdjustment: 0,
        ExtraUnitAdjustment: 0,
      });
    }
    if (path === "reservations/price") {
      const r = body.Reservations?.[0];
      const start = Date.parse(r?.StartUtc);
      const end = Date.parse(r?.EndUtc);
      const room = CATEGORIES.find((c) => c.Id === r?.RequestedCategoryId);
      const persons: { AgeCategoryId: string; Count: number }[] = r?.PersonCounts ?? [];
      if (body.ServiceId !== SERVICE || !room || r?.RateId !== RATE || Number.isNaN(start) || Number.isNaN(end) || end <= start || !persons.length || persons.some((p) => !AGE_CATEGORIES.some((a) => a.Id === p.AgeCategoryId) || !(p.Count > 0))) return error(400, "Invalid Reservations");
      const checkIn = localParts(start, ZONE).date;
      const checkOut = localParts(end, ZONE).date;
      const nights = dayNumber(checkOut) - dayNumber(checkIn);
      const adults = persons.filter((p) => p.AgeCategoryId === ADULT).reduce((n, p) => n + p.Count, 0);
      const children = persons.filter((p) => p.AgeCategoryId === CHILD).reduce((n, p) => n + p.Count, 0);
      let rooms = 0;
      for (let d = dayNumber(checkIn); d < dayNumber(checkOut); d++) rooms += nightly(room.Id, isoDay(d)) + children * EXTRA_CHILD;
      return Response.json({
        ReservationPrices: [
          {
            Identifier: r.Identifier,
            TotalAmount: amount(rooms, currency),
            AdditionalExpenses: [{ Type: "CityTax", Amount: amount(CITY_TAX * adults * nights, currency, 0) }],
            Total: { Currency: currency, Value: rooms / 100, Net: rooms / 110, Tax: rooms / 1100, TaxRate: 0.1 },
          },
        ],
      });
    }
    return error(404, "Not found");
  };

  /** The calls made so far to a Mews operation, such as "reservations/price". */
  const to = (path: string) => calls.filter((c) => c.path === path);
  return { fetch, calls, to, full, unpriced, revoke: (token: string) => tokens.delete(token) };
}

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
export function makeApp(opts: { env?: Env; store?: Kv; mews?: ReturnType<typeof fakeMews>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const stand = opts.mews ?? fakeMews();
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "mews", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), MEWS_API_BASE: API, MEWS_CLIENT_TOKEN: CLIENT_TOKEN, ...opts.env };
  const made = createMews(env, { store, fetch: stand.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { access_token: KEY, booking_url: ENGINE, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, mews: stand, store, memory, time, bizplug, connect };
}
