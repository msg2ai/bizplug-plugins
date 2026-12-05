/**
 * A stand-in for Beds24's API V2 that answers `fetch` the way its documentation says (https://beds24.com/api/v2,
 * apiV2.yaml; src/beds24.ts lists the calls), and the adapter wired to it, with BizPlug's side played by the kit's
 * caller. No network and no account: `npm test` and `npm run demo` run on this. Where the documentation shows no
 * example (the id of a new booking, the body of a 401), the stand-in answers what src/beds24.ts reads, and the
 * README says so.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://beds24.adapter.example";
export const API = "https://beds24.com/api/v2";
/** An invite code the stand-in takes once, as Beds24 does. */
export const CODE = "invite-code-good";
/** The villa (room 501), Monday to Thursday: three nights at 240.00, Beds24's offer adds cleaning 60.00 and tax 9.00. */
export const STAY = { unit: "501", check_in: "2027-04-12", check_out: "2027-04-15", adults: 2, children: 1 };
export const STAY_TOTAL = 78900;
export const ALL_SCOPES = ["read:properties", "read:inventory", "read:bookings", "write:bookings"];

export type Call = { method: string; path: string; query: URLSearchParams; headers: Record<string, string>; body?: unknown };
type Booking = { id: number; roomId: number; arrival: string; departure: string; status: string; price?: number; numAdult?: number; numChild?: number; firstName?: string; lastName?: string; email?: string; phone?: string; notes?: string };

const PROPERTIES = [
  {
    id: 301,
    name: "Casa Azul",
    currency: "EUR",
    checkInStart: "15:00",
    checkOutEnd: "11:00",
    rooms: [
      // Amounts in cents here; Beds24 answers numbers in the major unit (240, 95.5).
      { id: 501, name: "Villa Azul", qty: 1, maxPeople: 6, nightly: 24000, cleaning: 6000, minStay: 2 },
      { id: 502, name: "Garden studio", qty: 1, maxPeople: 2, nightly: 9550, cleaning: 2500, minStay: 1 },
    ],
  },
];
const TAX_A_NIGHT = 150;

/** `on` may answer any call itself (an error, a slow answer, another shape). */
export function fakeBeds24(opts: { now?: () => number; currency?: string; scopes?: string[]; on?: (c: Call) => Response | undefined | Promise<Response | undefined>; tokenSeconds?: number } = {}) {
  const now = opts.now ?? Date.now;
  const calls: Call[] = [];
  const codes = new Set([CODE, "invite-code-2", "invite-code-3", "invite-code-4"]);
  /** refresh token -> live */
  const refreshTokens = new Map<string, { scopes: string[] }>();
  /** access token -> its refresh token and end */
  const tokens = new Map<string, { refresh: string; until: number }>();
  const bookings = new Map<number, Booking>();
  /** Day overrides the tests set: `${roomId}:${date}` -> override */
  const overrides = new Map<string, string>();
  let next = 7001;
  let n = 0;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, error: string) => ok({ success: false, type: "error", code: status, error }, status);
  const list = (type: string, data: unknown[]) => ok({ success: true, type, count: data.length, pages: { nextPageExists: false, nextPageLink: null }, data });
  const live = (b: Booking) => b.status !== "cancelled" && b.status !== "black";
  const taken = (roomId: number, day: number) => [...bookings.values()].some((b) => live(b) && b.roomId === roomId && day >= dayNumber(b.arrival) && day < dayNumber(b.departure));
  const rooms = () => PROPERTIES.flatMap((p) => p.rooms.map((r) => ({ ...r, propertyId: p.id })));
  /** Saturdays cost a fifth more. */
  const rate = (r: { nightly: number }, day: number) => (new Date(day * DAY_MS).getUTCDay() === 6 ? Math.round(r.nightly * 1.2) : r.nightly);
  const issue = (refresh: string) => {
    const token = `tok-${++n}-${randomBytes(4).toString("hex")}`;
    const seconds = opts.tokenSeconds ?? 86400;
    tokens.set(token, { refresh, until: now() + seconds * 1000 });
    return { token, expiresIn: seconds };
  };

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/api\/v2/, "");
    const call: Call = { method: init.method, path, query: u.searchParams, headers: init.headers, ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin + "/api/v2" !== API) return no(404, "Not this API.");

    // ---- authentication ----
    if (path === "/authentication/setup") {
      const code = init.headers.code ?? "";
      if (!codes.delete(code)) return no(400, "Invite code not valid");
      const refreshToken = `refresh-${randomBytes(12).toString("hex")}`;
      refreshTokens.set(refreshToken, { scopes: opts.scopes ?? ALL_SCOPES });
      return ok({ ...issue(refreshToken), refreshToken });
    }
    if (path === "/authentication/token") {
      const r = init.headers.refreshtoken ?? init.headers.refreshToken ?? "";
      if (!refreshTokens.has(r)) return no(400, "Refresh token not valid");
      if (init.method === "DELETE") {
        refreshTokens.delete(r);
        return ok({ success: true });
      }
      return ok(issue(r));
    }
    const t = tokens.get(init.headers.token ?? "");
    if (!t || t.until <= now() || !refreshTokens.has(t.refresh)) return no(401, "Token not valid");
    const scopes = refreshTokens.get(t.refresh)!.scopes;
    const may = (what: string, how: string) => scopes.includes(`${how}:${what}`) || scopes.includes(`all:${what}`);
    if (path === "/authentication/details") return ok({ validToken: true, token: { ownerId: 99, expiresIn: Math.round((t.until - now()) / 1000), scopes, deviceName: "BizPlug", onlyPropertyId: null }, diagnostics: { requestIp: "203.0.113.9" } });

    // ---- properties ----
    if (path === "/properties") {
      if (!may("properties", "read")) return no(403, "Forbidden");
      return list(
        "property",
        PROPERTIES.map((p) => ({
          id: p.id,
          name: p.name,
          currency: opts.currency ?? p.currency,
          checkInStart: p.checkInStart,
          checkOutEnd: p.checkOutEnd,
          roomTypes: u.searchParams.get("includeAllRooms") === "true" ? p.rooms.map((r) => ({ id: r.id, propertyId: p.id, name: r.name, roomType: "apartment", qty: r.qty, maxPeople: r.maxPeople, maxAdult: null, maxChildren: null, minPrice: r.nightly / 100, minStay: r.minStay, maxStay: null, cleaningFee: r.cleaning / 100 })) : [],
        })),
      );
    }

    // ---- inventory ----
    if (path === "/inventory/rooms/calendar" || path === "/inventory/rooms/offers") {
      if (!may("inventory", "read")) return no(403, "Forbidden");
      const room = rooms().find((r) => String(r.id) === u.searchParams.get("roomId"));
      if (!room) return list(path.endsWith("calendar") ? "calendar" : "offer", []);
      if (path.endsWith("calendar")) {
        const from = dayNumber(u.searchParams.get("startDate"));
        const to = dayNumber(u.searchParams.get("endDate"));
        if (Number.isNaN(from) || Number.isNaN(to)) return no(400, "startDate and endDate are required");
        // One entry per day here; Beds24 joins days with equal values into one from-to run, which the adapter reads too.
        const calendar = [];
        for (let d = from; d <= to; d++) {
          const o = overrides.get(`${room.id}:${isoDay(d)}`) ?? "none";
          calendar.push({ from: isoDay(d), to: isoDay(d), numAvail: taken(room.id, d) ? 0 : room.qty, minStay: room.minStay, override: o, price1: rate(room, d) / 100 });
        }
        return list("calendar", [{ roomId: room.id, propertyId: room.propertyId, calendar }]);
      }
      const arrival = dayNumber(u.searchParams.get("arrival"));
      const departure = dayNumber(u.searchParams.get("departure"));
      const adults = Number(u.searchParams.get("numAdults"));
      if (Number.isNaN(arrival) || Number.isNaN(departure) || !Number.isInteger(adults)) return no(400, "Error 2002 Occupancy not defined");
      const free = ![...Array(departure - arrival).keys()].some((i) => taken(room.id, arrival + i));
      const nights = departure - arrival;
      if (!free || nights < room.minStay || adults + Number(u.searchParams.get("numChildren") ?? 0) > room.maxPeople) return list("offer", [{ roomId: room.id, propertyId: room.propertyId, offers: [] }]);
      let cents = room.cleaning + TAX_A_NIGHT * adults * nights;
      for (let d = arrival; d < departure; d++) cents += rate(room, d);
      return list("offer", [{ roomId: room.id, propertyId: room.propertyId, offers: [{ offerId: 1, offerName: "Standard", price: cents / 100, unitsAvailable: room.qty }] }]);
    }

    // ---- bookings ----
    if (path === "/bookings" && init.method === "POST") {
      if (!may("bookings", "write")) return no(403, "Forbidden");
      const out = [];
      for (const b of (call.body as Record<string, unknown>[]) ?? []) {
        const room = rooms().find((r) => r.id === b.roomId);
        if (!room || Number.isNaN(dayNumber(b.arrival)) || Number.isNaN(dayNumber(b.departure))) {
          out.push({ success: false, errors: [{ action: "new", field: "roomId", message: "roomId, arrival and departure are required" }] });
          continue;
        }
        const check = (b.actions as { checkAvailability?: boolean } | undefined)?.checkAvailability;
        let full = false;
        for (let d = dayNumber(b.arrival); d < dayNumber(b.departure); d++) if (taken(room.id, d)) full = true;
        if (check && full) {
          out.push({ success: false, errors: [{ action: "new", field: "arrival", message: "Room not available" }] });
          continue;
        }
        const id = next++;
        bookings.set(id, { ...(b as object), id, roomId: room.id, arrival: b.arrival as string, departure: b.departure as string, status: (b.status as string) ?? "new" });
        out.push({ success: true, new: { id }, info: [] });
      }
      return ok(out, 201);
    }
    if (path === "/bookings" && init.method === "GET") {
      if (!may("bookings", "read")) return no(403, "Forbidden");
      const ids = u.searchParams.getAll("id").map(Number);
      const statuses = u.searchParams.getAll("status");
      const shown = [...bookings.values()].filter((b) => ids.includes(b.id) && (statuses.length ? statuses.includes(b.status) : b.status !== "cancelled"));
      return list("booking", shown.map((b) => ({ id: b.id, roomId: b.roomId, arrival: b.arrival, departure: b.departure, status: b.status })));
    }
    return no(404, "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return {
    fetch,
    calls,
    to,
    bookings,
    overrides,
    tokens,
    refreshTokens,
    /** Beds24 ends every access token (they ran out, or another device took over). */
    expireTokens: () => tokens.forEach((t) => (t.until = 0)),
    /** Beds24 forgets a refresh token (unused for 30 days, or deleted in its control panel). */
    forget: () => refreshTokens.clear(),
  };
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
export function makeApp(opts: { env?: Env; store?: Kv; pms?: ReturnType<typeof fakeBeds24>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const pms = opts.pms ?? fakeBeds24({ now: time.now });
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "beds24", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: pms.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const codes = [CODE, "invite-code-2", "invite-code-3", "invite-code-4"];
  /** Connects a business with the next unused invite code and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { invite_code: codes.shift() ?? "none-left", ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, pms, store, memory, time, bizplug, connect };
}
