/**
 * A stand-in for Hostaway's public API that answers `fetch` as its documentation says
 * (https://api.hostaway.com/documentation): the token call form-encoded and outside the status/result envelope,
 * everything else as { status: "success", result }, a refusal as { status: "fail", message }, an unknown token as
 * 403, booleans as 0 or 1, amounts as decimals. The adapter wired to it, with BizPlug's side played by the kit's
 * caller. No network and no account: `npm test` and `npm run demo` run on this.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://hostaway.adapter.example";
export const API = "https://api.hostaway.com";
export const ACCOUNT = "12345";
export const KEY = "hostaway-secret-good";
export const BOOKING_URL = "https://casa-azul.example/book?listing={unit}&in={check_in}&out={check_out}&guests={guests}";
/** Monday to Thursday: three nights of the villa at 240.00, cleaning 60.00, tourist tax 1.50 a night for each guest. */
export const STAY = { unit: "101", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
export const STAY_TOTAL = 79350;

export type Call = { method: string; path: string; query: URLSearchParams; body?: unknown; form?: URLSearchParams; token: string };
type Booked = { listing: number; from: string; to: string };

const LISTINGS = [
  { id: 101, name: "Villa Azul", externalListingName: "Villa Azul", internalListingName: "Villa #1", personCapacity: 6, bedroomsNumber: 3, bathroomsNumber: 2, description: "<p>Three bedrooms <b>above</b> the bay.</p>", currencyCode: "EUR", checkInTimeStart: 15, checkInTimeEnd: 21, checkOutTime: 11, specialStatus: null, nightly: 24000, cleaning: 6000, minimumStay: 2 },
  { id: 102, name: "Garden studio", externalListingName: "Garden studio", internalListingName: "Studio", personCapacity: 2, bedroomsNumber: 1, bathroomsNumber: 1, description: "", currencyCode: "EUR", checkInTimeStart: 15, checkInTimeEnd: 21, checkOutTime: 11, specialStatus: null, nightly: 9550, cleaning: 2500, minimumStay: 1 },
  { id: 103, name: "Old barn", externalListingName: "Old barn", internalListingName: "Barn", personCapacity: 4, bedroomsNumber: 2, bathroomsNumber: 1, description: "", currencyCode: "EUR", specialStatus: "archived", nightly: 10000, cleaning: 0, minimumStay: 1 },
];
const TAX_A_GUEST_NIGHT = 150;

/** `on` may answer any call itself; `currency` prices every listing in another currency. */
export function fakeHostaway(opts: { now?: () => number; currency?: string; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const now = opts.now ?? Date.now;
  const calls: Call[] = [];
  const secrets = new Map([[ACCOUNT, KEY]]);
  /** Tokens Hostaway made, with the account they open. */
  const tokens = new Map<string, string>();
  const booked: Booked[] = [];
  const closedOnArrival = new Set<string>();
  let issued = 0;
  const ok = (result: unknown, extra: Record<string, unknown> = {}) => Response.json({ status: "success", result, ...extra });
  const fail = (status: number, message: string) => Response.json({ status: "fail", message }, { status });
  const taken = (listing: number, day: number) => booked.some((b) => b.listing === listing && day >= dayNumber(b.from) && day < dayNumber(b.to));
  /** Saturdays cost a fifth more. */
  const rate = (l: (typeof LISTINGS)[number], day: number) => (new Date(day * DAY_MS).getUTCDay() === 6 ? Math.round(l.nightly * 1.2) : l.nightly);
  const shown = ({ nightly, cleaning, minimumStay, ...l }: (typeof LISTINGS)[number]) => ({ ...l, price: nightly / 100, cleaningFee: cleaning / 100, minNights: minimumStay, currencyCode: opts.currency ?? l.currencyCode, listingImages: [] });

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const headers = init.headers as Record<string, string>;
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, token: (headers.authorization ?? "").replace(/^Bearer /, "") };
    if (init.body && headers["content-type"] === "application/x-www-form-urlencoded") call.form = new URLSearchParams(init.body);
    else if (init.body) call.body = JSON.parse(init.body);
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return fail(404, "Not this API.");
    const p = u.pathname;

    if (p === "/v1/accessTokens" && init.method === "POST") {
      const f = call.form ?? new URLSearchParams();
      if (f.get("grant_type") !== "client_credentials" || f.get("scope") !== "general") return fail(400, "Invalid request.");
      if (secrets.get(f.get("client_id") ?? "") !== f.get("client_secret")) return Response.json({ error: "invalid_client", message: "Client authentication failed" }, { status: 401 });
      const token = `eyJ.hostaway-token-${++issued}`;
      tokens.set(token, f.get("client_id")!);
      return Response.json({ token_type: "Bearer", expires_in: 15897600, access_token: token });
    }
    const account = tokens.get(call.token);
    if (!account || headers["cache-control"] !== "no-cache") return fail(403, "Access denied.");
    if (secrets.get(account) === undefined) return fail(403, "Access denied.");

    if (p === "/v1/listings") {
      const active = u.searchParams.getAll("specialStatus[]").includes("active");
      const all = LISTINGS.filter((l) => !active || l.specialStatus !== "archived").map(shown);
      const offset = Number(u.searchParams.get("offset") ?? 0);
      const limit = Number(u.searchParams.get("limit") ?? 100);
      return ok(all.slice(offset, offset + limit), { limit, offset, count: all.length });
    }
    const about = /^\/v1\/listings\/(\d+)\/calendar(\/priceDetails)?$/.exec(p);
    if (about) {
      const l = LISTINGS.find((x) => x.id === Number(about[1]));
      if (!l) return fail(404, "Listing not found.");
      if (!about[2]) {
        const from = dayNumber(u.searchParams.get("startDate"));
        const to = dayNumber(u.searchParams.get("endDate"));
        if (Number.isNaN(from) || Number.isNaN(to)) return fail(400, "startDate and endDate are dates.");
        const out = [];
        // endDate included. [?] The documentation does not say.
        for (let d = from; d <= to; d++) {
          const free = !taken(l.id, d);
          out.push({ id: 46000 + d, date: isoDay(d), isAvailable: free ? 1 : 0, isProcessed: 1, status: free ? "available" : "reserved", price: rate(l, d) / 100, minimumStay: l.minimumStay, maximumStay: 1125, closedOnArrival: closedOnArrival.has(`${l.id}:${isoDay(d)}`) ? 1 : null, closedOnDeparture: null, note: null, reservations: [] });
        }
        return ok(out);
      }
      if (init.method !== "POST") return fail(405, "Method not allowed.");
      const b = (call.body ?? {}) as Record<string, unknown>;
      const from = dayNumber(b.startingDate);
      const to = dayNumber(b.endingDate);
      if (b.version !== 2 || Number.isNaN(from) || Number.isNaN(to) || to <= from || !Number.isInteger(b.numberOfGuests)) return fail(400, "Invalid request.");
      let base = 0;
      for (let d = from; d < to; d++) base += rate(l, d);
      const tax = TAX_A_GUEST_NIGHT * (b.numberOfGuests as number) * (to - from);
      const component = (type: string, name: string, title: string, cents: number) => ({ id: null, listingFeeSettingId: null, type, name, title, alias: null, quantity: null, value: cents / 100, total: cents / 100, isIncludedInTotalPrice: 1, isOverriddenByUser: 0, isQuantitySelectable: 0, isMandatory: null, isDeleted: 0 });
      return ok({
        totalPrice: (base + l.cleaning + tax) / 100,
        originalTotalPrice: 0,
        selectedComponentsAmount: 0,
        components: [component("price", "baseRate", "Base rate", base), component("fee", "cleaningFee", "Cleaning fee", l.cleaning), component("tax", "touristTax", "Tourist tax", tax)],
        extraComponents: [],
        selectedComponents: [],
      });
    }
    return fail(404, "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return {
    fetch,
    calls,
    to,
    booked,
    closedOnArrival,
    /** The business made a new secret in Hostaway: the old one and its tokens stop working. */
    revoke: () => {
      secrets.set(ACCOUNT, "another-secret");
      tokens.clear();
    },
    /** Every token Hostaway made ends (as after its expires_in), the secret still good. */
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

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; api?: ReturnType<typeof fakeHostaway>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const api = opts.api ?? fakeHostaway({ now: time.now });
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "hostaway", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const slept: number[] = [];
  const made = createAdapter(env, { store, fetch: api.fetch, now: time.now, sleep: async (ms) => void slept.push(ms) });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { account_id: ACCOUNT, api_key: KEY, booking_url: BOOKING_URL, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, api, store, memory, time, bizplug, connect, slept };
}
