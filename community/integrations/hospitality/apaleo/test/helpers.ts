/**
 * A stand-in for Apaleo that answers `fetch` as its documentation and OpenAPI files say (https://apaleo.dev,
 * https://api.apaleo.com/swagger): the token call on identity.apaleo.com with HTTP Basic authentication, everything
 * else on api.apaleo.com with a bearer token; lists as { properties | unitGroups | ratePlans | rates: [...], count },
 * "nothing found" as 204, a token that ended or is not Apaleo's as 401, a scope the client lacks as 403, amounts as
 * decimals in the property's currency, times in the property's own zone ("2027-04-12T17:00:00+02:00"). The adapter
 * wired to it, with BizPlug's side played by the kit's caller. No network and no account: `npm test` and
 * `npm run demo` run on this.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://apaleo.adapter.example";
export const API = "https://api.apaleo.com";
export const IDENTITY = "https://identity.apaleo.com";
export const CLIENT_ID = "MUCX-HOTELMUNICH-BIZPLUG";
export const SECRET = "apaleo-secret-good";
export const BOOKING_URL = "https://hotel-munich.example/book?hotel={property_id}&room={unit}&in={check_in}&out={check_out}&guests={guests}";
/** Monday to Wednesday: three nights of the double room at 120.00, 15.00 more a night for a second adult. */
export const STAY = { unit: "MUC-DBL", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 0 };
export const STAY_TOTAL = 40500;

export type Call = { method: string; origin: string; path: string; query: URLSearchParams; auth: string; form?: URLSearchParams };

const PROPERTIES = [
  { id: "MUC", code: "MUC", name: "Hotel Munich", timeZone: "Europe/Berlin", currencyCode: "EUR", status: "Live", isArchived: false },
  { id: "BER", code: "BER", name: { en: "Hotel Berlin", de: "Hotel Berlin" }, timeZone: "Europe/Berlin", currencyCode: "EUR", status: "Test", isArchived: false },
];
const GROUPS = [
  { id: "MUC-DBL", code: "DBL", name: "Double room", description: "<p>Two guests, <b>city</b> side.</p>", memberCount: 2, maxPersons: 2, type: "BedRoom", property: { id: "MUC" }, rate: 12000, min: 1 },
  { id: "MUC-FAM", code: "FAM", name: { en: "Family room" }, description: "", memberCount: 1, maxPersons: 4, type: "BedRoom", property: { id: "MUC" }, rate: 18000, min: 2 },
  { id: "MUC-MEET", code: "MEET", name: "Meeting room", description: "", memberCount: 1, maxPersons: 20, type: "MeetingRoom", property: { id: "MUC" }, rate: 50000, min: 1 },
  { id: "BER-SGL", code: "SGL", name: "Single", description: "", memberCount: 3, maxPersons: 1, type: "BedRoom", property: { id: "BER" }, rate: 9000, min: 1 },
];
/** [rate plan code, unit group, extra fields]: FLEX on both bedrooms, NONREF on the double only, and rate plans a guest cannot book. */
const PLANS: [string, string, Record<string, unknown>][] = [
  ["FLEX", "MUC-DBL", {}],
  ["FLEX", "MUC-FAM", {}],
  ["NONREF", "MUC-DBL", {}],
  ["FLEX", "MUC-MEET", {}],
  ["FLEX", "BER-SGL", {}],
  ["PROMO", "MUC-DBL", { promoCodes: ["SPRING"] }],
  ["CORP", "MUC-DBL", { companies: [{ id: "ACME", code: "ACME", corporateCode: "ACME1", name: "Acme" }] }],
  ["CLOSED", "MUC-DBL", { isBookable: false }],
  ["CHAN", "MUC-DBL", { channelCodes: ["BookingCom"] }],
];
const PER_EXTRA_ADULT = 1500;

type Booked = { unit: string; from: string; to: string };
type Client = { secret: string; properties: string[] };

/**
 * `on` may answer any call itself; `currency` prices the property in another currency; `cityTax`, `services` and
 * `fees` put those on top of every offer; `denied` is the API paths this client has no scope for.
 */
export function fakeApaleo(opts: { now?: () => number; currency?: string; cityTax?: boolean; fees?: boolean; services?: boolean; denied?: string[]; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const now = opts.now ?? Date.now;
  const calls: Call[] = [];
  const clients = new Map<string, Client>([[CLIENT_ID, { secret: SECRET, properties: ["MUC", "BER"] }], ["ONLY-MUC", { secret: SECRET, properties: ["MUC"] }]]);
  /** Tokens Apaleo made: the client and when each ends. */
  const tokens = new Map<string, { client: string; until: number }>();
  const booked: Booked[] = [];
  const closedOnArrival = new Set<string>();
  const bodyOverride = new Map<string, unknown>();
  let issued = 0;
  const taken = (unit: string, day: number) => booked.some((b) => b.unit === unit && day >= dayNumber(b.from) && day < dayNumber(b.to));
  /** Saturdays cost a fifth more. */
  const rate = (g: (typeof GROUPS)[number], day: number) => (new Date(day * DAY_MS).getUTCDay() === 6 ? Math.round(g.rate * 1.2) : g.rate);
  const money = (cents: number) => ({ amount: cents / 100, currency: opts.currency ?? "EUR" });
  const planList = (propertyId: string) =>
    PLANS.map(([code, unit, extra]) => {
      const g = GROUPS.find((x) => x.id === unit)!;
      return {
        id: `${g.property.id}-${code}-${g.code}`,
        code,
        name: code,
        description: "",
        property: { id: g.property.id },
        unitGroup: { id: unit },
        channelCodes: ["Direct", "Ibe", "BookingCom"],
        timeSliceDefinition: { id: `${g.property.id}-NIGHT`, name: "Over Night", template: "OverNight", checkInTime: "15:00:00", checkOutTime: "11:00:00" },
        isBookable: true,
        isDerived: false,
        derivationLevel: 0,
        isArchived: false,
        ...extra,
      };
    }).filter((p) => p.property.id === propertyId);

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const headers = init.headers as Record<string, string>;
    const call: Call = { method: init.method, origin: u.origin, path: u.pathname, query: u.searchParams, auth: headers.authorization ?? "" };
    if (init.body && headers["content-type"] === "application/x-www-form-urlencoded") call.form = new URLSearchParams(init.body);
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    const p = u.pathname;

    if (u.origin === IDENTITY) {
      if (p !== "/connect/token" || init.method !== "POST") return Response.json({ error: "not_found" }, { status: 404 });
      const [id, secret] = Buffer.from(call.auth.replace(/^Basic /, ""), "base64").toString().split(":");
      if (call.form?.get("grant_type") !== "client_credentials" || call.form.has("scope")) return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
      if (clients.get(id)?.secret !== secret) return Response.json({ error: "invalid_client" }, { status: 400 });
      const token = `eyJ.apaleo-token-${++issued}`;
      tokens.set(token, { client: id, until: now() + 3600_000 });
      return Response.json({ access_token: token, expires_in: 3600, token_type: "Bearer", scope: "identity:permissions" });
    }
    if (u.origin !== API) return Response.json({}, { status: 404 });
    const t = tokens.get(call.auth.replace(/^Bearer /, ""));
    if (!t || t.until <= now() || !clients.has(t.client)) return new Response(null, { status: 401 });
    if (opts.denied?.some((d) => p.startsWith(d))) return new Response(null, { status: 403 });
    if (init.method !== "GET") return Response.json({}, { status: 405 });
    const override = bodyOverride.get(p);
    if (override !== undefined) return Response.json(override);
    const client = clients.get(t.client)!;
    const q = u.searchParams;

    if (p === "/inventory/v1/properties") {
      const list = PROPERTIES.filter((x) => client.properties.includes(x.id)).map((x) => ({ ...x, currencyCode: opts.currency ?? x.currencyCode }));
      return list.length ? Response.json({ properties: list, count: list.length }) : new Response(null, { status: 204 });
    }
    const one = /^\/inventory\/v1\/properties\/([^/]+)$/.exec(p);
    if (one) {
      const x = PROPERTIES.find((y) => y.id === one[1] && client.properties.includes(y.id));
      return x ? Response.json({ ...x, currencyCode: opts.currency ?? x.currencyCode }) : new Response(null, { status: 404 });
    }
    if (p === "/inventory/v1/unit-groups") {
      const types = q.getAll("unitGroupTypes");
      const list = GROUPS.filter((g) => g.property.id === q.get("propertyId") && (!types.length || types.includes(g.type))).map(({ rate: _r, min: _m, ...g }) => g);
      return list.length ? Response.json({ unitGroups: list, count: list.length }) : new Response(null, { status: 204 });
    }
    if (p === "/rateplan/v1/rate-plans") {
      const codes = q.getAll("ratePlanCodes");
      const channels = q.getAll("channelCodes");
      const list = planList(q.get("propertyId") ?? "").filter((x) => (!codes.length || codes.includes(x.code)) && (!channels.length || channels.some((c) => x.channelCodes.includes(c))));
      return list.length ? Response.json({ ratePlans: list, count: list.length }) : new Response(null, { status: 204 });
    }
    const rates = /^\/rateplan\/v1\/rate-plans\/([^/]+)\/rates$/.exec(p);
    if (rates) {
      const plan = PLANS.map(([code, unit]) => ({ unit, id: `${GROUPS.find((g) => g.id === unit)!.property.id}-${code}-${GROUPS.find((g) => g.id === unit)!.code}` })).find((x) => x.id === rates[1]);
      if (!plan) return new Response(null, { status: 404 });
      const g = GROUPS.find((x) => x.id === plan.unit)!;
      const from = dayNumber(q.get("from"));
      const to = dayNumber(q.get("to"));
      if (Number.isNaN(from) || Number.isNaN(to)) return Response.json({ messages: ["from and to are dates."] }, { status: 422 });
      const out = [];
      // The rates that begin from `from` on and before `to`: `to` is an end.
      for (let d = from; d < to; d++) {
        out.push({
          from: `${isoDay(d)}T15:00:00+02:00`,
          to: `${isoDay(d + 1)}T11:00:00+02:00`,
          price: money(rate(g, d)),
          restrictions: { ...(g.min > 1 ? { minLengthOfStay: g.min } : {}), closed: false, closedOnArrival: closedOnArrival.has(`${g.id}:${isoDay(d)}`), closedOnDeparture: false },
        });
      }
      return Response.json({ rates: out, count: out.length });
    }
    if (p === "/availability/v1/unit-groups") {
      const from = dayNumber(q.get("from"));
      const to = dayNumber(q.get("to"));
      if (Number.isNaN(from) || Number.isNaN(to)) return Response.json({ messages: ["from and to are dates."] }, { status: 422 });
      const ids = q.getAll("unitGroupIds");
      const slices = [];
      // `to` is included.
      for (let d = from; d <= to; d++) {
        const unitGroups = GROUPS.filter((g) => g.property.id === q.get("propertyId") && (!ids.length || ids.includes(g.id))).map((g) => ({ unitGroup: { id: g.id, code: g.code, name: g.code, type: g.type }, physicalCount: g.memberCount, houseCount: g.memberCount, soldCount: taken(g.id, d) ? g.memberCount : 0, availableCount: taken(g.id, d) ? 0 : g.memberCount, sellableCount: taken(g.id, d) ? 0 : g.memberCount }));
        slices.push({ from: `${isoDay(d)}T00:00:00+02:00`, to: `${isoDay(d + 1)}T00:00:00+02:00`, property: { physicalCount: 4, sellableCount: 4 }, unitGroups });
      }
      return Response.json({ timeSlices: slices, count: slices.length });
    }
    if (p === "/booking/v1/offers") {
      const arrival = dayNumber(q.get("arrival"));
      const departure = dayNumber(q.get("departure"));
      const adults = Number(q.get("adults"));
      if (!q.get("propertyId") || Number.isNaN(arrival) || Number.isNaN(departure) || departure <= arrival || !Number.isInteger(adults) || adults < 1 || q.get("channelCode") !== "Ibe") return Response.json({ messages: ["Invalid request."] }, { status: 422 });
      const ids = q.getAll("unitGroupIds");
      const all = q.get("includeUnavailable") === "true";
      const offers = [];
      for (const plan of planList(q.get("propertyId")!)) {
        const g = GROUPS.find((x) => x.id === plan.unitGroup.id)!;
        if ((ids.length && !ids.includes(g.id)) || !plan.isBookable || !plan.channelCodes.includes("Ibe") || (plan as { promoCodes?: unknown[] }).promoCodes || (plan as { companies?: unknown[] }).companies) continue;
        const nights = [];
        let total = 0;
        for (let d = arrival; d < departure; d++) {
          const cents = rate(g, d) + (adults > 1 ? PER_EXTRA_ADULT * (adults - 1) : 0);
          nights.push({ from: `${isoDay(d)}T15:00:00+02:00`, to: `${isoDay(d + 1)}T11:00:00+02:00`, availableUnits: taken(g.id, d) ? 0 : g.memberCount, baseAmount: { grossAmount: cents / 100, netAmount: cents / 107, vatType: "Reduced", vatPercent: 7, currency: "EUR" }, totalGrossAmount: money(cents) });
          total += cents;
        }
        const messages: { code: string; message: string }[] = [];
        if (nights.some((n) => n.availableUnits === 0)) messages.push({ code: "UnitGroupFullyBooked", message: "Fully booked." });
        if (adults > g.maxPersons) messages.push({ code: "UnitGroupCapacityExceeded", message: "Too many guests." });
        if (departure - arrival < g.min) messages.push({ code: "RatePlanRestrictionsViolated", message: "Minimum length of stay." });
        if (closedOnArrival.has(`${g.id}:${isoDay(arrival)}`)) messages.push({ code: "RateRestrictionsViolated", message: "Closed on arrival." });
        if (messages.length && !all) continue;
        offers.push({
          arrival: `${isoDay(arrival)}T15:00:00+02:00`,
          departure: `${isoDay(departure)}T11:00:00+02:00`,
          unitGroup: { id: g.id, code: g.code, name: g.code, description: "", maxPersons: g.maxPersons, type: g.type },
          minGuaranteeType: "CreditCard",
          availableUnits: messages.length ? 0 : g.memberCount,
          ratePlan: { id: plan.id, code: plan.code, name: plan.code, isSubjectToCityTax: true },
          totalGrossAmount: money(total),
          cancellationFee: { code: "FLEX", name: "Flexible", description: "", dueDateTime: `${isoDay(arrival - 1)}T23:59:00+02:00`, fee: money(rate(g, arrival)) },
          noShowFee: { code: "NOSHOW", name: "No show", description: "", fee: money(rate(g, arrival)) },
          timeSlices: nights,
          ...(opts.fees ? { fees: [{ id: "F1", code: "RES", name: "Resort fee", totalAmount: { grossAmount: 10, netAmount: 9, vatType: "Normal", vatPercent: 19, currency: "EUR" } }] } : {}),
          taxDetails: [{ vatType: "Reduced", vatPercent: 7, net: money(Math.round(total / 1.07)), tax: money(total - Math.round(total / 1.07)) }],
          ...(opts.services ? { services: [{ service: { id: "MUC-CLEAN", code: "CLEAN", name: "Cleaning", description: "", pricingUnit: "Room", defaultGrossPrice: money(5000) }, count: 1, totalAmount: { grossAmount: 50, netAmount: 42, vatType: "Normal", vatPercent: 19, currency: "EUR" }, dates: [] }] } : {}),
          ...(messages.length ? { validationMessages: messages } : {}),
          isCorporate: false,
          prePaymentAmount: money(total),
          ...(opts.cityTax ? { cityTaxes: [{ id: "CT", code: "CITY", name: "City tax", totalGrossAmount: money(300), dates: [] }] } : {}),
        });
      }
      return offers.length ? Response.json({ property: { id: q.get("propertyId") }, offers }) : new Response(null, { status: 204 });
    }
    return Response.json({}, { status: 404 });
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return {
    fetch,
    calls,
    to,
    booked,
    closedOnArrival,
    /** Makes the API answer a path with this body instead of its own (a form the documentation does not describe). */
    answer: (path: string, body: unknown) => void bodyOverride.set(path, body),
    /** The business made a new secret in Apaleo: the old one and its tokens stop working. */
    revoke: () => {
      clients.set(CLIENT_ID, { secret: "another-secret", properties: ["MUC", "BER"] });
      tokens.clear();
    },
    /** Every token Apaleo made ends (as after an hour), the secret still good. */
    expireTokens: () => tokens.clear(),
    issued: () => issued,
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

/** What a business types to connect the Munich property. */
export const FIELDS = { client_id: CLIENT_ID, client_secret: SECRET, property_id: "MUC", rate_plan_code: "FLEX", booking_url: BOOKING_URL };

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; api?: ReturnType<typeof fakeApaleo>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const api = opts.api ?? fakeApaleo({ now: time.now });
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "apaleo", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: api.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, api, store, memory, time, bizplug, connect };
}
