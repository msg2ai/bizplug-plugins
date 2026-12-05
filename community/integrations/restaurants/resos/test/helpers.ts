/**
 * A stand-in for resOS's REST API v1, answering as its published OpenAPI (https://resos.com/openapi.json, "Resos REST
 * API" 1.2) documents it: HTTP Basic with the API key as the username and an empty password; `_id` strings; opening
 * hours in minutes from midnight (day 1 = Monday, `special` hours by date); seating areas with tables and
 * combinations; bookings with a UTC `dateTime`, the local `date` and `time`, `people`, `status`, `guest`, `metadata`
 * and the embedded `restaurant` summary; errors as plain text (today's backend). It refuses (400 / 422) what the
 * documentation marks required or invalid. Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, localParts, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

/** A Monday, 13:00 in Copenhagen. */
export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://resos.adapter.example";
export const API = "https://api.resos.com/v1";
export const KEY = "resos-key-good";
/** A key whose restaurant has no active REST API add-on (403). */
export const NO_ADDON = "resos-key-no-addon";
export const ZONE = "Europe/Copenhagen";
export const RESTAURANT = "Jf8kuy3gjy5EmAjC4";
/** The connect fields the demo and a conformance run use. */
export const FIELDS = { api_key: KEY, time_zone: ZONE, currency: "DKK" };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+45 20 12 34 56" };

export type Call = { method: string; path: string; query: URLSearchParams; body?: any; key: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** The restaurant's opening hours, as GET /openingHours answers them. */
export function openingHours(): any[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  const lunch = [1, 2, 3, 4, 5].map((day) => ({ _id: `lunch${day}`, restaurantId: RESTAURANT, day, name: "Frokost", isOpen: true, open: 690, close: 840, mode: "restaurant", special: false, maxGuests: 20, seating: { active: true, interval: 30, duration: 90 }, deleted: false }));
  const dinner = [1, 2, 3, 4, 5, 6, 7].map((day) => ({
    _id: `dinner${day}`, restaurantId: RESTAURANT, day, name: "Aften", isOpen: true, open: 1020, close: 1380, mode: "restaurant", special: false, maxGuestsInterval: 10,
    seating: { active: true, interval: 30, duration: 120 }, useDurationByPeople: true, durationByPeople: [{ _id: "d1", min: 1, max: 4, duration: 120 }, { _id: "d2", min: 5, max: 12, duration: 150 }], deleted: false,
  }));
  return [
    ...lunch,
    ...dinner,
    // Saturday's late seating runs past midnight (close above 1440), every hour.
    { _id: "late6", restaurantId: RESTAURANT, day: 6, name: "Sen aften", isOpen: true, open: 1380, close: 1560, mode: "restaurant", special: false, seating: { active: true, interval: 60, duration: 90 }, deleted: false },
    // A webshop's hours are not the restaurant's.
    { _id: "shop1", restaurantId: RESTAURANT, day: 1, name: "Webshop", isOpen: true, open: 600, close: 1080, mode: "shop", special: false, deleted: false },
    // A closed Wednesday (a private event), and a deleted rule.
    { _id: "event", restaurantId: RESTAURANT, day: null, date: "2027-03-03", name: "Lukket selskab", isOpen: false, special: true, range: "single", mode: "restaurant", deleted: false },
    { _id: "gone", restaurantId: RESTAURANT, day: 2, name: "Old brunch", isOpen: true, open: 540, close: 660, mode: "restaurant", special: false, deleted: true },
    // Christmas: only one late lunch on the 24th, 25th and 26th.
    { _id: "xmas", restaurantId: RESTAURANT, day: null, date: "2027-12-24", endDate: "2027-12-26", name: "Jul", isOpen: true, open: 720, close: 900, special: true, range: "period", mode: "restaurant", seating: { active: true, interval: 60, duration: 120 }, deleted: false },
  ];
}

/** GET /tables: areas with their tables and combinations. */
export function areas(): any[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  return [
    { _id: "terrace", restaurantId: RESTAURANT, name: "Terrasse", bookable: true, bookableOnline: true, bookingPriority: 1, tables: [{ _id: "t1", name: "Bord 1", seatsMin: 1, seatsMax: 4 }, { _id: "t2", name: "Bord 2", seatsMin: 2, seatsMax: 6 }], combinations: [{ _id: "c1", name: "Bord 1+2", tableIds: ["t1", "t2"], seatsMin: 6, seatsMax: 10 }] },
    { _id: "hall", restaurantId: RESTAURANT, name: "Salen", bookable: true, bookableOnline: true, bookingPriority: 2, tables: [{ _id: "t3", name: "Bord 3", seatsMin: 1, seatsMax: 2 }], combinations: [] },
    { _id: "private", restaurantId: RESTAURANT, name: "Selskabslokale", bookable: true, bookableOnline: false, tables: [{ _id: "t9", name: "Langbord", seatsMin: 10, seatsMax: 24 }], combinations: [] },
  ];
}

const STATUSES = ["request", "declined", "approved", "arrived", "seated", "left", "no_show", "canceled", "deleted", "waitlist", "confirm", "closed"];
const SOURCES = ["website", "phone", "walkin", "email", "message", "other", "google", "facebook", "instagram", "api", "import"];
const SUMMARY = { name: "Havnekøkkenet", address: "Havnegade 12, 1058 København K", slug: "havnekokkenet", email: "bord@havnekokkenet.example", phone: "+4533000000", languageCode: "da" };

/** `on` may answer any call itself (an error, another shape); `keys` are the API keys it knows. */
export function fakeResos(opts: { now?: () => number; keys?: string[]; on?: (c: Call) => Response | undefined } = {}) {
  const now = opts.now ?? Date.now;
  const keys = new Set(opts.keys ?? [KEY]);
  const hours = openingHours();
  const seating = areas();
  const calls: Call[] = [];
  let next = 1;
  const local = (ms: number) => {
    const p = localParts(ms, ZONE);
    return { date: p.date, time: `${String(Math.floor(p.minutes / 60)).padStart(2, "0")}:${String(p.minutes % 60).padStart(2, "0")}` };
  };
  const booking = (id: string, at: string, people: number, status: string, more: Record<string, unknown> = {}) => ({ _id: id, restaurantId: RESTAURANT, dateTime: at, ...local(Date.parse(at)), people, status, source: "website", duration: 90, guest: { name: "Guest" }, restaurant: SUMMARY, createdAt: "2027-02-20T10:00:00.000Z", ...more });
  const bookings = new Map<string, any>([ // eslint-disable-line @typescript-eslint/no-explicit-any
    // Tuesday lunch: 18 of 20 guests.
    ["b1", booking("b1", "2027-03-02T11:00:00.000Z", 18, "approved", { openingHourId: "lunch2", source: "phone" })],
    ["b2", booking("b2", "2027-03-02T11:30:00.000Z", 10, "canceled", { openingHourId: "lunch2" })],
    // Tuesday 19:00: 8 guests in that seating, 10 allowed.
    ["b3", booking("b3", "2027-03-02T18:00:00.000Z", 8, "approved")],
  ]);
  const text = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "text/plain" } });
  const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  /** The flexible filter, as far as this adapter uses it: `field:value` (equals), dotted fields. */
  const matches = (b: any, customQuery: string | null) => // eslint-disable-line @typescript-eslint/no-explicit-any
    !customQuery || customQuery.split(",").every((expr) => {
      const m = /^([A-Za-z0-9_.]+):(.*)$/.exec(expr);
      if (!m) return false;
      const value = m[1].split(".").reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), b);
      return String(value) === m[2];
    });

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const auth = /^Basic (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    const decoded = auth ? Buffer.from(auth, "base64").toString("utf8") : "";
    const call: Call = { method: init.method, path: u.pathname.replace(/^\/v1/, ""), query: u.searchParams, key: decoded.endsWith(":") ? decoded.slice(0, -1) : "", ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = opts.on?.(call);
    if (custom) return custom;
    if (`${u.origin}/v1` !== API || !u.pathname.startsWith("/v1/")) return text(404, "Not Found");
    if (call.key === NO_ADDON) return text(403, "Forbidden: the REST API add-on is not active on this restaurant");
    if (!keys.has(call.key)) return text(401, "Unauthorized: API key could not be validated");
    const p = call.path;
    const q = u.searchParams;
    if (p === "/healthcheck" && init.method === "GET") return ok({ status: "Now we're cooking!", restaurantId: RESTAURANT });
    if (p === "/openingHours" && init.method === "GET") return ok(hours.filter((h) => q.get("showDeleted") === "true" || !h.deleted));
    if (p === "/tables" && init.method === "GET") return ok(seating);
    if (p === "/bookings" && init.method === "GET") {
      const limit = Number(q.get("limit") ?? 100);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return text(400, "Bad request: Field 'limit' is limited to max 100.");
      const from = q.get("fromDateTime");
      const to = q.get("toDateTime");
      let rows = [...bookings.values()].filter((b) => (!from || Date.parse(b.dateTime) >= Date.parse(from)) && (!to || Date.parse(b.dateTime) <= Date.parse(to)) && matches(b, q.get("customQuery")));
      if (q.get("sort") === "createdAt:-1") rows = rows.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      const skip = Number(q.get("skip") ?? 0);
      return ok(rows.slice(skip, skip + limit));
    }
    if (p === "/bookings" && init.method === "POST") {
      const b = call.body ?? {};
      if (!Number.isInteger(b.people) || b.people < 1) return text(422, "Match error: Expected number, got undefined");
      if (!b.guest || typeof b.guest.name !== "string" || !b.guest.name) return text(422, "Match error: guest.name is required");
      if (b.status !== undefined && !STATUSES.includes(b.status)) return text(422, "Match error: unknown status");
      if (b.source !== undefined && !SOURCES.includes(b.source)) return text(422, "Match error: unknown source");
      const at = typeof b.dateTime === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(b.dateTime) ? Date.parse(`${b.dateTime.replace(" ", "T")}:00Z`) : NaN;
      if (Number.isNaN(at)) return text(422, "Match error: dateTime must be YYYY-MM-DD HH:mm");
      if (b.openingHourId && !hours.some((h) => h._id === b.openingHourId)) return text(422, "openingHourId does not match an opening hour of this restaurant");
      // Table auto-assignment: no free table seats more than 10 online.
      if (!b.forceInsert && b.people > 10) return text(422, "No available tables [bookings.insert: no table]");
      const id = `bk${String(next++).padStart(15, "0")}`;
      const made = { ...booking(id, new Date(at).toISOString(), b.people, b.status ?? "request", { source: b.source ?? "other", guest: b.guest, metadata: b.metadata ?? {}, ...(b.comment ? { comment: b.comment } : {}), ...(b.areaId ? { areaId: b.areaId } : {}), ...(b.openingHourId ? { openingHourId: b.openingHourId } : {}), duration: b.duration ?? 120, createdAt: new Date(now()).toISOString() }) };
      bookings.set(id, made);
      return ok(made);
    }
    const one = /^\/bookings\/([^/]+)(\/cancel)?$/.exec(p);
    if (one) {
      const b = bookings.get(decodeURIComponent(one[1]));
      if (!b) return text(404, "Not Found");
      if (!one[2] && init.method === "GET") return ok(b);
      if (one[2] && init.method === "PUT") {
        Object.assign(b, { status: "canceled", canceledAt: new Date(now()).toISOString(), updatedAt: new Date(now()).toISOString() });
        return ok(b);
      }
    }
    return text(404, "Not Found");
  };

  /** The calls made so far to `path`, with `method` when given. */
  const to = (path: string, method?: string) => calls.filter((c) => c.path === path && (!method || c.method === method));
  return { fetch, calls, to, bookings, hours, seating, revoke: (key: string) => keys.delete(key) };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; resos?: ReturnType<typeof fakeResos>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const resos = opts.resos ?? fakeResos({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "resos", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = {
    ADAPTER_BASE_URL: BASE,
    ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
    BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks),
    ...opts.env,
  };
  const made = createAdapter(env, { store, fetch: resos.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a restaurant and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, resos, store, time, bizplug, connect };
}
