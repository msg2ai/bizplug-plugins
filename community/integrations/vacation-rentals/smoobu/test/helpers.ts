/**
 * A stand-in for Smoobu that answers `fetch` the way its documentation (https://docs.smoobu.com/) says the API does,
 * and the adapter wired to it, with BizPlug's side played by the kit's caller. No network and no account: `npm test`
 * and `npm run demo` run on this.
 *
 * It checks every call's HMAC signature as the documentation describes it, written here a second time on its own
 * (not with src/smoobu.ts), so a mistake in the adapter's signing fails the tests.
 */
import { createHash, createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://smoobu.adapter.example";
export const API = "https://login.smoobu.com";
export const KEY = "smoobu-key-good";
export const SECRET = "smoobu-secret-good";
export const USER_ID = 7;
/** Monday to Thursday: three nights of the villa at 240.00 and cleaning 60.00, as Smoobu's booking tool prices it. */
export const STAY = { unit: "101", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
export const STAY_TOTAL = 78000;

export type Call = { method: string; path: string; query: URLSearchParams; rawQuery: string; body?: Record<string, unknown>; headers: Record<string, string> };
export type Booking = { id: number; apartment: number; arrival: string; departure: string; type: "reservation" | "modification of booking" | "cancellation"; body?: Record<string, unknown> };

const APARTMENTS = [
  // Amounts in cents here; Smoobu answers decimals in the major unit.
  { id: 101, name: "Villa Azul", maxOccupancy: 6, bedrooms: 3, nightly: 24000, cleaning: 6000, min: 2 },
  { id: 102, name: "Garden studio", maxOccupancy: 2, bedrooms: 1, nightly: 9550, cleaning: 2500, min: 1 },
];

/** RFC 3986, as the documentation asks for the signed query. */
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/**
 * `on` may answer any call itself (an error, a slow answer, another shape); `keys` maps each API key Smoobu knows
 * to its secret. `currency` is the apartments' currency (one for each apartment id when an object).
 */
export function fakeSmoobu(opts: { now?: () => number; keys?: Record<string, string>; currency?: string | Record<number, string>; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const now = opts.now ?? Date.now;
  const keys = new Map(Object.entries(opts.keys ?? { [KEY]: SECRET }));
  const calls: Call[] = [];
  const bookings = new Map<number, Booking>();
  const nonces = new Set<string>();
  let next = 906;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const problem = (status: number, title: string, detail: string) => ok({ status, title, detail }, status);
  const currencyOf = (id: number) => (typeof opts.currency === "object" ? opts.currency[id] : opts.currency) ?? "EUR";
  const taken = (apartment: number, day: number) => [...bookings.values()].some((b) => b.type !== "cancellation" && b.apartment === apartment && day >= dayNumber(b.arrival) && day < dayNumber(b.departure));
  /** Saturdays cost a fifth more. */
  const rate = (a: (typeof APARTMENTS)[number], day: number) => (new Date(day * DAY_MS).getUTCDay() === 6 ? Math.round(a.nightly * 1.2) : a.nightly);

  /** Smoobu's HMAC check (docs: Authentication): four headers, a known key, a fresh timestamp, a new nonce, the signature. */
  function signedBy(call: Call, rawBody: string): boolean {
    const h = call.headers;
    const secret = keys.get(h["x-api-key"] ?? "");
    if (!secret || !h["x-timestamp"] || !h["x-nonce"] || !h["x-signature"]) return false;
    if (Math.abs(Date.parse(h["x-timestamp"]) - now()) > 5 * 60_000 || !/Z$/.test(h["x-timestamp"])) return false;
    if (nonces.has(h["x-nonce"]) || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(h["x-nonce"])) return false;
    nonces.add(h["x-nonce"]);
    const pairs = [...call.query.entries()].map(([k, v]) => [enc(k), enc(v)]).sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
    const canonical = [call.method, call.path, pairs.map(([k, v]) => `${k}=${v}`).join("&"), h["x-timestamp"], h["x-nonce"], createHash("sha256").update(rawBody).digest("hex"), h["x-api-key"]].join("\n");
    return createHmac("sha256", secret).update(canonical).digest("base64") === h["x-signature"];
  }

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, rawQuery: u.search.slice(1), headers, ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return problem(404, "Not Found", "Not this API.");
    if (headers["api-key"]) return problem(401, "Unauthorized", "Authentication required");
    if (!signedBy(call, init.body ?? "")) return problem(401, "Unauthorized", "Authentication required");
    const p = u.pathname;

    if (p === "/api/me" && init.method === "GET") return ok({ id: USER_ID, firstName: "Marta", lastName: "Azul", email: "marta@casa-azul.example" });
    if (p === "/api/apartments" && init.method === "GET") return ok({ apartments: APARTMENTS.map(({ id, name }) => ({ id, name })) });
    const one = /^\/api\/apartments\/(\d+)$/.exec(p);
    if (one && init.method === "GET") {
      const a = APARTMENTS.find((x) => x.id === Number(one[1]));
      if (!a) return problem(500, "Internal Server Error", "Apartment not found for this user");
      return ok({
        location: { street: "Rua do Mar 1", zip: "8600", city: "Lagos", country: "Portugal" },
        timeZone: "Europe/Lisbon",
        rooms: { maxOccupancy: a.maxOccupancy, bedrooms: a.bedrooms, bathrooms: 1, doubleBeds: 1, singleBeds: 0, sofaBeds: null, couches: null, childBeds: null, queenSizeBeds: null, kingSizeBeds: null },
        equipments: ["Wifi"],
        currency: currencyOf(a.id),
        price: { minimal: (a.nightly / 100).toFixed(2), maximal: ((a.nightly * 1.2) / 100).toFixed(2) },
        type: { id: 2, name: "Holiday rental" },
      });
    }

    if (p === "/api/rates" && init.method === "GET") {
      const ids = u.searchParams.getAll("apartments[]").map(Number);
      const from = dayNumber(u.searchParams.get("start_date"));
      const to = dayNumber(u.searchParams.get("end_date"));
      if (!ids.length || Number.isNaN(from) || Number.isNaN(to)) return ok({ status: 400, title: "Bad Request", detail: "Failed validation", validation_messages: {} }, 400);
      const data: Record<string, Record<string, unknown>> = {};
      for (const id of ids) {
        const a = APARTMENTS.find((x) => x.id === id);
        if (!a) continue;
        data[String(id)] = {};
        for (let d = from; d <= to; d++) data[String(id)][isoDay(d)] = { price: rate(a, d) / 100, min_length_of_stay: a.min, available: taken(id, d) ? 0 : 1 };
      }
      return ok({ data });
    }

    if (p === "/booking/checkApartmentAvailability" && init.method === "POST") {
      const b = call.body ?? {};
      if (b.customerId !== USER_ID) return ok({ title: "Error occurred", detail: "verification error" }, 400);
      const from = dayNumber(b.arrivalDate);
      const to = dayNumber(b.departureDate);
      if (Number.isNaN(from) || Number.isNaN(to) || !Array.isArray(b.apartments)) return ok({ status: 400, title: "Bad Request", detail: "Failed validation", validation_messages: {} }, 400);
      const out = { availableApartments: [] as number[], prices: {} as Record<string, unknown>, errorMessages: {} as Record<string, unknown> };
      for (const id of b.apartments as number[]) {
        const a = APARTMENTS.find((x) => x.id === id);
        if (!a) continue;
        if (typeof b.guests === "number" && b.guests > a.maxOccupancy) out.errorMessages[String(id)] = { errorCode: 400, message: "The number of guests exceeds the limit of the apartment.", numberOfGuest: a.maxOccupancy };
        else if (to - from < a.min) out.errorMessages[String(id)] = { errorCode: 401, message: "The duration of the booking is too short.", minimumLengthOfStay: a.min };
        else {
          let cents = a.cleaning;
          let free = true;
          for (let d = from; d < to; d++) {
            cents += rate(a, d);
            if (taken(id, d)) free = false;
          }
          if (free) {
            out.availableApartments.push(id);
            out.prices[String(id)] = { price: cents / 100, currency: currencyOf(id) };
          }
        }
      }
      return ok(out);
    }

    if (p === "/api/reservations" && init.method === "POST") {
      const b = call.body ?? {};
      const a = APARTMENTS.find((x) => x.id === b.apartmentId);
      if (!a || Number.isNaN(dayNumber(b.arrivalDate)) || Number.isNaN(dayNumber(b.departureDate)))
        return ok({ status: 400, title: "Bad Request", detail: "Failed validation", validation_messages: { apartmentId: ["required"] } }, 400);
      const booking: Booking = { id: next++, apartment: a.id, arrival: b.arrivalDate as string, departure: b.departureDate as string, type: "reservation", body: b };
      bookings.set(booking.id, booking);
      return ok({ id: booking.id });
    }
    const res = /^\/api\/reservations\/(\d+)$/.exec(p);
    if (res) {
      const b = bookings.get(Number(res[1]));
      if (!b) return problem(404, "Not Found", "Reservation not found");
      if (init.method === "GET") {
        const a = APARTMENTS.find((x) => x.id === b.apartment)!;
        return ok({
          id: b.id,
          "reference-id": null,
          type: b.type,
          arrival: b.arrival,
          departure: b.departure,
          apartment: { id: a.id, name: a.name },
          channel: { id: 70, name: "Website" },
          "guest-name": `${b.body?.firstName ?? ""} ${b.body?.lastName ?? ""}`.trim(),
          email: b.body?.email ?? null,
          adults: b.body?.adults ?? 0,
          children: b.body?.children ?? 0,
          price: b.body?.price ?? 0,
          "price-paid": "No",
          "is-blocked-booking": false,
        });
      }
      if (init.method === "DELETE") {
        b.type = "cancellation";
        return ok({ success: true });
      }
    }
    return problem(404, "Not Found", "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  /** The host cancels a booking in Smoobu. */
  const cancel = (id: number) => void (bookings.get(id)!.type = "cancellation");
  return { fetch, calls, to, bookings, cancel, revoke: (key: string) => keys.delete(key) };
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
export function makeApp(opts: { env?: Env; store?: Kv; smoobu?: ReturnType<typeof fakeSmoobu>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const smoobu = opts.smoobu ?? fakeSmoobu({ now: time.now });
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "smoobu", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: smoobu.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { api_key: KEY, api_secret: SECRET, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, smoobu, store, memory, time, bizplug, connect };
}
