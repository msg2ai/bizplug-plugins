/**
 * A stand-in for Hostfully that answers `fetch` the way its API v3.3 documentation (https://dev.hostfully.com, read
 * 2026-12-11; src/pms.ts lists the calls) says it does, with Hostfully's own field names, and the adapter wired to
 * it, with BizPlug's side played by the kit's caller. No network and no account: `npm test` and `npm run demo` run on
 * this. Where the documentation is silent (whether the calendar's `to` day is included, whether a quote refuses a
 * taken stay) the stand-in is deliberately permissive, so the tests prove the adapter does not depend on it.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, isoSeconds, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://hostfully.adapter.example";
export const API = "https://api.hostfully.com";
export const KEY = "hostfully-key-good";
export const AGENCY = "3f5c2a10-8d4e-4b7a-9c61-0a1b2c3d4e5f";
export const VILLA = "6b0c8f2e-1a53-4d7b-8e11-5c9d3a7f2b01";
export const STUDIO = "c41e77d0-52a9-4f0e-b6a3-90d1e8f3a722";
/** Monday to Thursday: three nights of the villa at 240.00, cleaning 60.00, tourist tax 1.50 a night for each adult. */
export const STAY = { unit: VILLA, check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
export const STAY_TOTAL = 78900;

export type Call = { method: string; path: string; query: URLSearchParams; body?: Record<string, any>; key: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
export type Lead = { uid: string; property: string; from: string; to: string; status: string };

const PROPERTIES = [
  // Amounts in cents here; Hostfully answers decimals in the major unit (240, 95.5).
  { uid: VILLA, name: "Villa Azul", maxGuests: 6, bedrooms: 3, nightly: 24000, cleaning: 6000, min: 2 },
  { uid: STUDIO, name: "Garden studio", maxGuests: 2, bedrooms: 1, nightly: 9550, cleaning: 2500, min: 1 },
];
/** What the properties list also holds: a property that is switched off, and a hotel (booked by unit, not offered). */
const NOT_OFFERED = [
  { uid: "0d9a6b1c-77aa-4e20-9a0e-1f2e3d4c5b6a", name: "Old cottage", isActive: false, businessType: "STANDALONE_PROPERTY", availability: { maxGuests: 4 }, pricing: { currency: "EUR" } },
  { uid: "9e8d7c6b-5a4f-4321-8fed-cba987654321", name: "Casa Azul Hotel", isActive: true, businessType: "HOTEL", availability: { maxGuests: 40 }, pricing: { currency: "EUR" } },
];
const TAX_A_NIGHT = 150;

/**
 * `on` may answer any call itself (an error, a slow answer, another shape); `keys` are the API keys it knows;
 * `closedToArrival` and `closedToDeparture` are days with no arrival or no departure; `pageSize` makes the properties
 * list come in pages of that size.
 */
export function fakePms(opts: {
  /** Unused: the stand-in has no hold that ends by itself. */
  now?: () => number;
  keys?: string[];
  currency?: string;
  pageSize?: number;
  closedToArrival?: string[];
  closedToDeparture?: string[];
  on?: (c: Call) => Response | undefined | Promise<Response | undefined>;
} = {}) {
  const keys = new Set(opts.keys ?? [KEY]);
  const calls: Call[] = [];
  const leads = new Map<string, Lead>();
  let next = 1001;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => ok({ message }, status);
  /** A night is taken by any lead that blocks the calendar (docs: leads-flow): BOOKED, BLOCKED, PENDING, ON_HOLD. */
  const blocks = (l: Lead) => ["BOOKED", "BLOCKED", "PENDING", "ON_HOLD"].includes(l.status);
  const taken = (property: string, day: number) => [...leads.values()].some((l) => blocks(l) && l.property === property && day >= dayNumber(l.from) && day < dayNumber(l.to));
  /** Saturdays cost a fifth more. */
  const rate = (p: (typeof PROPERTIES)[number], day: number) => (new Date(day * DAY_MS).getUTCDay() === 6 ? Math.round(p.nightly * 1.2) : p.nightly);
  const currency = () => opts.currency ?? "EUR";

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, key: init.headers["x-hostfully-apikey"] ?? "", ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return no(404, "Not this API.");
    if (!keys.has(call.key)) return no(401, "Unauthorized.");
    const p = u.pathname;

    const agency = /^\/api\/v3\.3\/agencies\/([^/]+)$/.exec(p);
    if (agency && init.method === "GET") {
      if (decodeURIComponent(agency[1]) !== AGENCY) return no(403, "Forbidden.");
      return ok({ agency: { uid: AGENCY, name: "Casa Azul", currencyCode: currency(), countryCode: "PT" } });
    }

    if (p === "/api/v3.3/properties" && init.method === "GET") {
      if (u.searchParams.get("agencyUid") !== AGENCY) return no(403, "Forbidden.");
      const all = [
        ...PROPERTIES.map((x) => ({
          uid: x.uid, agencyUid: AGENCY, name: x.name, isActive: true, businessType: "STANDALONE_PROPERTY", bedrooms: x.bedrooms,
          availability: { baseGuests: 2, maxGuests: x.maxGuests, minimumStay: x.min }, pricing: { currency: currency(), dailyRate: x.nightly / 100 },
        })),
        ...NOT_OFFERED,
      ];
      const size = Math.min(Number(u.searchParams.get("_limit") ?? 20), opts.pageSize ?? 1000);
      const from = Number(u.searchParams.get("_cursor") ?? 0);
      const page = all.slice(from, from + size);
      return ok({ properties: page, _metadata: { count: page.length, totalCount: all.length }, _paging: { _limit: size, ...(from + size < all.length ? { _nextCursor: String(from + size) } : {}) } });
    }

    const cal = /^\/api\/v3\.3\/property-calendar\/([^/]+)$/.exec(p);
    if (cal && init.method === "GET") {
      const prop = PROPERTIES.find((x) => x.uid === decodeURIComponent(cal[1]));
      const from = dayNumber(u.searchParams.get("from"));
      const to = dayNumber(u.searchParams.get("to"));
      if (!prop) return no(404, "No such property.");
      if (Number.isNaN(from) || Number.isNaN(to)) return no(400, "from and to are dates.");
      const entries = [];
      // The `to` day is included here: the documentation does not say, and the adapter works either way.
      for (let d = from; d <= to; d++) {
        const date = isoDay(d);
        const unavailable = taken(prop.uid, d);
        entries.push({
          date,
          pricing: { currency: currency(), value: rate(prop, d) / 100 },
          availability: {
            unavailable,
            ...(unavailable ? { unavailabilityReason: "BOOKING" } : {}),
            availableForCheckIn: !unavailable && !(opts.closedToArrival ?? []).includes(date),
            availableForCheckOut: !(opts.closedToDeparture ?? []).includes(date),
            minimumStayLength: prop.min,
          },
          adjustedByCustomPricingPeriod: false,
        });
      }
      return ok({ calendar: { propertyUid: prop.uid, entries } });
    }

    if (p === "/api/v3.3/quotes" && init.method === "POST") {
      const b = call.body ?? {};
      const prop = PROPERTIES.find((x) => x.uid === b.propertyUid);
      if (b.agencyUid !== AGENCY || !prop || Number.isNaN(dayNumber(b.checkInDate)) || Number.isNaN(dayNumber(b.checkOutDate))) return no(400, "An agency, a property and dates are required.");
      // The documentation does not say whether a taken stay is refused: this stand-in prices it anyway.
      let rent = 0;
      let nights = 0;
      for (let d = dayNumber(b.checkInDate); d < dayNumber(b.checkOutDate); d++) (rent += rate(prop, d)), nights++;
      const adults = Number(b.guests) - Number(b.childrenCount ?? 0);
      const tax = TAX_A_NIGHT * adults * nights;
      return ok({
        quote: {
          rent: { rentNetPrice: rent / 100 },
          fees: { cleaningFee: { netPrice: prop.cleaning / 100 }, otherFees: [], totalFeeAmount: prop.cleaning / 100 },
          securityDeposit: 0,
          includeSecurityDepositInTotal: false,
          totalAmount: (rent + prop.cleaning + tax) / 100,
          currency: currency(),
          totalTaxAmount: tax / 100,
        },
      });
    }

    if (p === "/api/v3.3/leads" && init.method === "POST") {
      const b = call.body ?? {};
      const prop = PROPERTIES.find((x) => x.uid === b.propertyUid);
      if (b.agencyUid !== AGENCY || !prop || !b.guestInformation?.email || b.status !== "PENDING") return no(400, "An agency, a property, an email and a status are required.");
      if (Number.isNaN(dayNumber(b.checkInLocalDate)) || Number.isNaN(dayNumber(b.checkOutLocalDate))) return no(400, "Dates are required.");
      for (let d = dayNumber(b.checkInLocalDate); d < dayNumber(b.checkOutLocalDate); d++) if (taken(prop.uid, d)) return no(409, "A night is taken.");
      const lead: Lead = { uid: `lead-${next++}`, property: prop.uid, from: b.checkInLocalDate, to: b.checkOutLocalDate, status: "PENDING" };
      leads.set(lead.uid, lead);
      return ok({ lead: { uid: lead.uid, propertyUid: lead.property, agencyUid: AGENCY, status: lead.status, type: "BOOKING_REQUEST" } });
    }
    const one = /^\/api\/v3\.3\/leads\/([^/]+)$/.exec(p);
    if (one && init.method === "GET") {
      const lead = leads.get(decodeURIComponent(one[1]));
      return lead ? ok({ lead: { uid: lead.uid, propertyUid: lead.property, agencyUid: AGENCY, status: lead.status } }) : no(404, "No such lead.");
    }
    return no(404, "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return { fetch, calls, to, leads, revoke: (key: string) => keys.delete(key) };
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
export function makeApp(opts: { env?: Env; store?: Kv; pms?: ReturnType<typeof fakePms>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const pms = opts.pms ?? fakePms({ now: time.now });
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "hostfully", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: pms.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { agency_uid: AGENCY, api_key: KEY, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, pms, store, memory, time, bizplug, connect };
}
