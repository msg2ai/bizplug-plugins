/**
 * A stand-in for Cloudbeds' PMS API v1.3 that answers `fetch` as its reference pages describe it
 * (developers.cloudbeds.com/reference): the same method paths, the same field names, success:false on HTTP 200 for a
 * refusal it explains, 401 access_denied for a key it does not take. And the adapter wired to it, with BizPlug's
 * side played by the kit's caller. No network and no account: `npm test` and `npm run demo` run on this.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createCloudbeds } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://cloudbeds.adapter.example";
export const API = "https://api.cloudbeds.com/api/v1.3";
export const KEY = "cbat_test_good_key";
/** A key that opens two properties, as an organization-wide key does. */
export const MULTI_KEY = "cbat_test_two_properties";
export const ENGINE = "https://hotels.cloudbeds.com/reservation/AbCdEf";
/** Monday to Thursday in the sea-view double: 3 nights at 120.00 plus 10.00 for the child, cleaning 25.00, city tax 2.50 an adult a night, VAT 10% of the rooms. */
export const STAY = { unit: "RT101", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
export const STAY_TOTAL = 46900;

export type Call = { method: string; path: string; query: URLSearchParams; key: string };

const PROPERTY = { propertyID: "200001", propertyName: "Hotel Azul" };
const OTHER = { propertyID: "200002", propertyName: "Hotel Verde" };
/** Rates in cents here; Cloudbeds answers decimal numbers (120, 132.5). */
const ROOM_TYPES = [
  { roomTypeID: "RT101", roomTypeName: "Sea view double", roomTypeDescription: "<p>A double room <b>above</b> the bay.</p>", maxGuests: 3, roomTypePhotos: ["https://h-img.cloudbeds.example/rt101.jpg", "not a link"], nightly: 12000, minLos: 2 },
  { roomTypeID: "RT102", roomTypeName: "Family suite", roomTypeDescription: "", maxGuests: 5, roomTypePhotos: [], nightly: 21050, minLos: 1 },
];
const CHILD = 1000;
const EXTRA_ADULT = 2000;
const CLEANING = 2500;
const CITY_TAX = 250;

/** `on` may answer any call itself; `keys` are the API keys it knows. */
export function fakeCloudbeds(opts: { keys?: string[]; currency?: string; bookingUrl?: string | null; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const keys = new Set(opts.keys ?? [KEY, MULTI_KEY]);
  const calls: Call[] = [];
  /** Nights with no room left, by room type: "RT101 2027-04-13". */
  const full = new Set<string>();
  const ok = (body: Record<string, unknown>) => Response.json({ success: true, ...body });
  /** Cloudbeds explains a refusal with HTTP 200 (docs: Common API errors). */
  const refused = (message: string) => Response.json({ success: false, message });
  const rate = (t: (typeof ROOM_TYPES)[number], day: number) => {
    const d = new Date(day * DAY_MS).getUTCDay();
    // Saturdays cost a quarter more. 20 April is a night nobody priced: 0, and no room (docs: getRatePlans).
    if (isoDay(day) === "2027-04-20") return 0;
    return d === 6 ? Math.round(t.nightly * 1.25) : t.nightly;
  };

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: u.pathname.slice(u.pathname.lastIndexOf("/") + 1), path: u.pathname, query: u.searchParams, key: init.headers["x-api-key"] ?? "" };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (!url.startsWith(`${API}/`) || init.method !== "GET") return new Response("Not found", { status: 404 });
    if (!keys.has(call.key)) return Response.json({ error: "access_denied", message: "The resource owner or authorization server denied the request." }, { status: 401 });
    const q = u.searchParams;
    const opened = call.key === MULTI_KEY ? [PROPERTY, OTHER] : [PROPERTY];
    const prop = (id: string | null) => opened.find((p) => p.propertyID === id);

    if (call.method === "getHotels")
      return ok({ data: opened.map((p) => ({ ...p, organizationID: "9", propertyCurrency: [{ currencyCode: opts.currency ?? "EUR", currencySymbol: "€", currencyPosition: "before" }] })), count: opened.length, total: opened.length });

    if (call.method === "getHotelDetails") {
      const p = prop(q.get("propertyID"));
      if (!p) return refused("None of the included property id's match the access_token user's property id");
      return ok({
        data: {
          ...p,
          propertyType: "Hotel",
          propertyCurrency: { currencyCode: opts.currency ?? "EUR", currencySymbol: "€", currencyPosition: "before", currencyDecimalSeparator: ".", currencyThousandsSeparator: "," },
          propertyPolicy: { propertyCheckInTime: "15:00:00", propertyCheckOutTime: "11:00:00", propertyLateCheckOutAllowed: false },
          propertyBookingUrl: opts.bookingUrl === undefined ? ENGINE : opts.bookingUrl,
        },
      });
    }

    if (call.method === "getRoomTypes") {
      if (!prop(q.get("propertyIDs"))) return refused("None of the included property id's match the access_token user's property id");
      const data = [
        ...ROOM_TYPES.map(({ nightly: _n, minLos: _m, ...t }) => ({ ...t, propertyID: PROPERTY.propertyID, isPrivate: true, adultsIncluded: 2, childrenIncluded: 0, maxAdults: null, maxChildren: null, roomTypeUnits: 4, archivedAt: null })),
        // Archived, and one without a number of guests: neither can be offered.
        { roomTypeID: "RT900", roomTypeName: "Old wing", maxGuests: 2, roomTypePhotos: [], archivedAt: "2026-01-01T00:00:00Z" },
        { roomTypeID: "RT901", roomTypeName: "Parking", maxGuests: null, roomTypePhotos: [] },
      ];
      return ok({ data, count: data.length, total: data.length });
    }

    if (call.method === "getRatePlans") {
      const t = ROOM_TYPES.find((r) => r.roomTypeID === q.get("roomTypeID"));
      const from = dayNumber(q.get("startDate"));
      const to = dayNumber(q.get("endDate"));
      if (!t || !prop(q.get("propertyIDs")) || Number.isNaN(from) || Number.isNaN(to) || to < from) return refused("We are sorry but we could not accommodate your request. No rate found. Please verify roomTypeID or choose fewer number of guests.");
      const adults = Number(q.get("adults") || 2);
      const children = Number(q.get("children") || 0);
      const detailed = (cents: (day: number) => number) => {
        const out = [];
        for (let d = from; d <= to; d++) {
          const base = rate(t, d);
          const date = isoDay(d);
          const priced = base > 0;
          out.push({
            date,
            rateBase: base / 100,
            totalRate: priced ? cents(d) / 100 : 0,
            roomsAvailable: priced && !full.has(`${t.roomTypeID} ${date}`) ? 3 : 0,
            closedToArrival: date === "2027-04-18",
            closedToDeparture: date === "2027-04-25",
            blocked: false,
            minLos: t.minLos,
            maxLos: 14,
            cutOff: 0,
            lastMinuteBooking: 0,
          });
        }
        return out;
      };
      const extras = Math.max(0, adults - 2) * EXTRA_ADULT + children * CHILD;
      const data = [
        // The base rate (BAR): no ratePlanID.
        { rateID: `${t.roomTypeID}-bar`, isDerived: false, roomRate: t.nightly / 100, totalRate: (t.nightly + extras) / 100, roomsAvailable: 3, roomTypeID: t.roomTypeID, roomTypeName: t.roomTypeName, propertyID: PROPERTY.propertyID, ratePlanID: null, roomRateDetailed: detailed((d) => rate(t, d) + extras) },
        // A rate plan of its own (non-refundable, cheaper): not the one this adapter quotes.
        { rateID: `${t.roomTypeID}-nr`, isDerived: true, roomRate: 1, totalRate: 1, roomsAvailable: 3, roomTypeID: t.roomTypeID, propertyID: PROPERTY.propertyID, ratePlanID: "RP2", ratePlanNamePublic: "Non-refundable", roomRateDetailed: detailed((d) => Math.round((rate(t, d) + extras) * 0.9)) },
      ];
      return ok({ data });
    }

    if (call.method === "getRoomsFeesAndTaxes") {
      const from = dayNumber(q.get("startDate"));
      const to = dayNumber(q.get("endDate"));
      const roomsTotal = Number(q.get("roomsTotal"));
      const adults = Number(q.get("adultsPerRoom") ?? 0);
      if (!prop(q.get("propertyID")) || Number.isNaN(from) || Number.isNaN(to) || !Number.isFinite(roomsTotal) || q.get("roomsCount") !== "1") return refused("Invalid parameters.");
      const rooms = Math.round(roomsTotal * 100);
      const city = CITY_TAX * adults * (to - from);
      const vat = Math.round(rooms * 0.1);
      return ok({
        data: {
          fees: [{ feeName: "Cleaning fee", feeValue: CLEANING / 100, totalFees: CLEANING / 100 }],
          taxes: [
            { feeName: "City tax", feeValue: "2.50", totalTaxes: city / 100 },
            { feeName: "VAT", feeValue: "10", totalTaxes: vat / 100 },
          ],
          roomsTotalWithoutTaxes: roomsTotal,
          grandTotal: (rooms + CLEANING + city + vat) / 100,
        },
      });
    }
    return refused("Unknown method.");
  };

  /** The calls made so far to a Cloudbeds method. */
  const to = (method: string) => calls.filter((c) => c.method === method);
  return { fetch, calls, to, full, revoke: (key: string) => keys.delete(key) };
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
export function makeApp(opts: { env?: Env; store?: Kv; cloudbeds?: ReturnType<typeof fakeCloudbeds>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const cloudbeds = opts.cloudbeds ?? fakeCloudbeds();
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "cloudbeds", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), CLOUDBEDS_API_BASE: API, ...opts.env };
  const made = createCloudbeds(env, { store, fetch: cloudbeds.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, cloudbeds, store, memory, time, bizplug, connect };
}
