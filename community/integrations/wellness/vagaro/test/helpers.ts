/**
 * A stand-in for Vagaro's API that answers `fetch` the way its documentation does (src/vagaro.ts lists the calls and
 * their pages; the shapes and example ids are the documentation's own), and the adapter wired to it, with BizPlug's
 * side played by the kit's caller. No network and no account: `npm test` and `npm run demo` run on this.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, addDays, createCaller, localParts, zonedToUtc, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createVagaro } from "../src/app.ts";

/** Thursday 2027-03-11, 10:00 in New York (UTC-5); the clocks go forward on Sunday the 14th, at 02:00. */
export const NOW = Date.parse("2027-03-11T15:00:00Z");
export const BASE = "https://adapters.example/vagaro";
export const API = "https://api.vagaro.example";
export const REGION = "us04";
export const ZONE = "America/New_York";
export const CLIENT_ID = "vg-client-1";
export const SECRET = "vg-secret-0123456789";
/** Credentials that open two locations. */
export const MULTI_ID = "vg-client-multi";
/** The connect fields BizPlug sends for this stand-in's business. */
export const FIELDS = { region: REGION, client_id: CLIENT_ID, client_secret: SECRET, timezone: ZONE };

/** The ids of Vagaro's own examples (retrieve-locations, search-availability): not appt/1 ids, so hashed. */
export const BUSINESS = "U2FsdGVkX18zRbwyUxRZaHNTYGwjKCpDdAkKP4eUDsE=";
export const OTHER_BUSINESS = "tYKEZF-L445YEDnCx0TIfA==";
export const MENS = "GHvXsVLGaU~pX~fB~7w==";
export const ANTHONY = "7L04VEM0GSjlKZjTE-Q==";
export const GABRIELLE = "cJrtTyE17aQ3h8N4jA==";
export const PAT = "pat-inactive";
export const LISTING = "https://www.vagaro.com/vsalonspa";

const location = (businessId: string, name: string, listing: string) => ({
  businessId,
  businessGroupId: "tYKEZF-L445YEDnCx0TIfA==",
  businessName: name,
  businessAlias: "VSalon",
  businessPhone: "1234567890",
  businessEmail: "vagarosalon@yopmail.com",
  streetAddress: "498 Edgecombe Avenue Manhattan",
  businessWebsite: "https://www.vsalonspa.com",
  vagaroListingUrl: listing,
  city: "New York",
  regionCode: "NY",
  regionName: "New York",
  countryCode: "US",
  countryName: "United States of America",
  postalCode: "10030",
  listedOnVagaro: true,
  createdDate: "2024-02-15T05:25:00Z",
});
const performer = (serviceProviderId: string, price: number, priceWithTax: number, durationMinutes: number) => ({ serviceProviderId, price, priceWithTax, currency: "USD", durationMinutes, pointsGiven: 0, pointsRedeem: 0 });
const service = (serviceId: string, serviceTitle: string, extra: Record<string, unknown>) => ({
  parentServiceId: "savf7ss7jeRPEn7gGQ==",
  parentServiceTitle: "Haircuts and Other",
  serviceId,
  serviceTitle,
  businessCost: 9.99,
  currency: "USD",
  isLiveStreamService: false,
  isMobileService: false,
  cleanUpTimeMinutes: 0,
  showOnlineStatus: "ServiceAndPrice",
  showPriceAsStartingPoint: false,
  type: "Service",
  addOnIds: [],
  servicePerformedBy: [],
  ...extra,
});
export const SERVICES = [
  // The same price and length from both: the service has one.
  service(MENS, "Mens Haircut", { servicePerformedBy: [performer(ANTHONY, 19.99, 21.99, 30), performer(GABRIELLE, 19.99, 21.99, 30)] }),
  // Prices not shown online, and two lengths: the shorter of the two equals.
  service("womens-cut", "Womens Haircut", { showOnlineStatus: "ServiceOnly", servicePerformedBy: [performer(ANTHONY, 40, 43.5, 45), performer(GABRIELLE, 50, 54.38, 60)] }),
  // A "from" price is never named.
  service("color", "Color", { parentServiceTitle: "Color", showPriceAsStartingPoint: true, servicePerformedBy: [performer(GABRIELLE, 90, 97.88, 90), performer(PAT, 90, 97.88, 90)] }),
  // An add-on, and a service nobody performs: not offered.
  service("addon-1", "Haircut Add On", { type: "AddOn", showOnlineStatus: "AddOnAndPrice", servicePerformedBy: [performer(ANTHONY, 9.99, 10.99, 0)] }),
  service("nobody", "Consultation", { servicePerformedBy: [] }),
];
const EMPLOYEES: Record<string, Record<string, unknown>> = {
  [ANTHONY]: { employeeFirstName: "Anthony", employeeLastName: "Smith", email: "anthony@example.com", phone: "1112223334", birthday: "1990-05-15", isActive: true, isOnlineBookingActive: true },
  [GABRIELLE]: { employeeFirstName: "Gabrielle", employeeLastName: "Smith", email: "gabrielle@example.com", phone: "1112223335", isActive: true, isOnlineBookingActive: true },
  [PAT]: { employeeFirstName: "Pat", employeeLastName: "Gone", isActive: false, isOnlineBookingActive: false },
};
const NAMES: Record<string, string> = { [ANTHONY]: "Anthony Smith", [GABRIELLE]: "Gabrielle Smith", [PAT]: "Pat Gone" };
/** Who works which weekdays: Anthony Monday to Saturday, Gabrielle Tuesday to Sunday, Pat never. */
const WORKS: Record<string, string[]> = { [ANTHONY]: ["mon", "tue", "wed", "thu", "fri", "sat"], [GABRIELLE]: ["tue", "wed", "thu", "fri", "sat", "sun"], [PAT]: [] };

export type Call = { path: string; query: URLSearchParams; body: Record<string, any>; token?: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * `on` may answer any call itself (an error, another shape). Times: every half hour 09:00 to 11:30 (Anthony) or
 * 10:00 to 12:00 (Gabrielle) local, on the days each works; on Sunday 2027-03-14 Gabrielle's list also has "02:30",
 * a time that does not exist in New York that night. `taken` removes "date HH:MM" from every list.
 */
export function fakeVagaro(opts: { on?: (c: Call) => Response | undefined } = {}) {
  const calls: Call[] = [];
  const tokens = new Set<string>();
  const taken = new Set<string>();
  let minted = 0;
  const ok = (data: unknown) => new Response(JSON.stringify({ status: 200, responseId: "00-x", responseCode: 1000, message: "Success", data }), { status: 200, headers: { "content-type": "application/json" } });
  const no = (status: number, responseCode: number, message: string) => new Response(JSON.stringify({ status, responseId: "00-x", responseCode, message }), { status, headers: { "content-type": "application/json" } });
  const unauthorized = () => no(401, 1034, "Unauthorized");
  const credentials: Record<string, { secret: string; locations: string[] }> = { [CLIENT_ID]: { secret: SECRET, locations: [BUSINESS] }, [MULTI_ID]: { secret: SECRET, locations: [BUSINESS, OTHER_BUSINESS] } };
  const opened = new Map<string, string[]>();
  const LOCATIONS: Record<string, ReturnType<typeof location>> = { [BUSINESS]: location(BUSINESS, "Vagaro Salon & Spa", LISTING), [OTHER_BUSINESS]: location(OTHER_BUSINESS, "Pleasanton Med Spa", "https://www.vagaro.com/pleasmedspa") };

  function times(provider: string, date: string): string[] {
    const day = localParts(zonedToUtc(date, 12 * 60, ZONE), ZONE).day;
    if (!WORKS[provider]?.includes(day)) return [];
    const list = provider === ANTHONY ? ["09:00", "09:30", "10:00", "10:30", "11:00", "11:30"] : ["10:00", "10:30", "11:00", "11:30", "12:00"];
    if (provider === GABRIELLE && date === "2027-03-14") list.unshift("02:30");
    return list.filter((t) => !taken.has(`${date} ${t}`));
  }

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : {};
    const call: Call = { path: u.pathname, query: u.searchParams, body, ...(init.headers.accessToken ? { token: init.headers.accessToken } : {}) };
    calls.push(call);
    const custom = opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) throw new TypeError(`The stand-in was asked for another address: ${u.origin}`);
    if (init.method !== "POST") return no(405, 1003, "POST only.");
    const m = /^\/([a-z0-9]+)\/api\/v2(\/.*)$/.exec(u.pathname);
    if (!m || m[1] !== REGION) return no(404, 1003, "Not found.");
    const path = m[2];
    if (path === "/merchants/generate-access-token") {
      if (!body.clientId || !body.clientSecretKey || !body.scope) return no(400, 1003, "One or more validation errors occurred.");
      const c = credentials[body.clientId];
      if (!c || c.secret !== body.clientSecretKey) return no(401, 1003, "Unauthorized: Access to the API requires proper authentication credentials.");
      const token = `tok-${++minted}`;
      tokens.add(token);
      opened.set(token, c.locations);
      return ok({ access_token: token, expires_in: 3600 });
    }
    if (!call.token || !tokens.has(call.token)) return unauthorized();
    const mine = opened.get(call.token)!;
    if (path === "/locations") {
      if (body.businessId && !mine.includes(body.businessId)) return no(400, 1003, "Invalid businessId.");
      const list = (body.businessId ? [body.businessId] : mine).map((id: string) => LOCATIONS[id]);
      return ok({ locations: list, nextPage: null });
    }
    if (!mine.includes(body.businessId)) return no(400, 1003, "Invalid businessId.");
    if (path === "/services") return ok({ services: SERVICES, nextPage: null });
    if (path === "/employees") {
      const e = EMPLOYEES[body.serviceProviderId];
      return e ? ok({ serviceProviderId: body.serviceProviderId, ...e }) : no(404, 1003, "Not found.");
    }
    if (path === "/appointments/availability") {
      const item = body.bookingItems?.[0];
      const s = SERVICES.find((x) => x.serviceId === item?.serviceId);
      if (!s) return no(400, 1003, "One or more validation errors occurred.");
      const date = body.appointmentDate as string;
      const wanted: string[] = item.serviceProviderIds?.length ? item.serviceProviderIds : (s.servicePerformedBy as { serviceProviderId: string }[]).map((p) => p.serviceProviderId);
      const data = wanted
        .map((id) => ({ id, slots: times(id, date), length: (s.servicePerformedBy as { serviceProviderId: string; durationMinutes: number }[]).find((p) => p.serviceProviderId === id)?.durationMinutes }))
        .filter((x) => x.slots.length && x.length)
        .map((x) => ({ items: [{ serviceProviderId: x.id, serviceProvider: NAMES[x.id], serviceId: s.serviceId, serviceTitle: s.serviceTitle, duration: x.length }], appointmentDate: date, timeSlot: x.slots }));
      return ok(data);
    }
    return no(404, 1003, "No such call.");
  };

  return { fetch, calls, take: (date: string, time: string) => taken.add(`${date} ${time}`), expire: () => tokens.clear(), revoke: (clientId: string) => delete credentials[clientId] };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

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
export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeVagaro>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeVagaro();
  const store = opts.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "vagaro", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, VAGARO_API_BASE: API, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createVagaro(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = FIELDS) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, time, bizplug, connect };
}

export { addDays };
