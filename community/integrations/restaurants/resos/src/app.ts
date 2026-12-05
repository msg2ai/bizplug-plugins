/**
 * The table/1 adapter for resOS (DRAFT contract: the kit's contracts/table-1.md).
 *
 *   availability  GET /openingHours (the regular hours of the weekday, or the special hours of that date when it has
 *                 any) and GET /bookings of those hours. A time every seating interval from opening while a seating
 *                 still fits before closing; full when the hours' maxGuests / maxBookings (per period, or per seating
 *                 interval) would be passed; party_too_large when no table or combination in an area bookable online
 *                 seats the party (GET /tables).
 *   reservation   POST /bookings with `dateTime` (UTC), `status: "request"` (the restaurant confirms it in resOS; the
 *                 default) or `"approved"` (instant, when the restaurant chose that when connecting), `source: "api"`,
 *                 and `metadata.externalId` the offer's mark, so a booking an earlier attempt made is found again.
 *   state         GET /bookings/{id}; cancel: PUT /bookings/{id}/cancel.
 *
 * resOS's own GET /bookingFlow/times answers "an array of objects" with no documented fields, so it is not read
 * (README: what is derived here, and what to verify). resOS still checks its tables when the booking is made.
 */
import {
  AdapterError,
  bad,
  cap,
  contractOffers,
  createKit,
  createTableApp,
  hhmm,
  isoSeconds,
  json,
  localParts,
  placeOnce,
  plain,
  readAvailability,
  readCustomer,
  readNote,
  readTableRequest,
  validZone,
  zonedToUtc,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
  type TableRequest,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { Refused, ResosClient, type Booking, type OpeningHour, type SeatingArea } from "./system.ts";

/** A connection: what the restaurant gave when it connected, sealed inside the token BizPlug holds, kept nowhere else. */
export type Connection = {
  apiKey: string;
  restaurantId: string;
  name: string;
  /** The restaurant's IANA time zone: resOS's API names none. */
  timeZone: string;
  /** resOS's API names no currency either; table/1's location needs one. */
  currency: string;
  /** The shortest notice for a table (minutes). */
  leadMinutes: number;
  /** `request`: the restaurant confirms each booking in resOS. `approved`: the booking is confirmed when made. */
  confirm: "request" | "approved";
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const DEFAULT_LEAD_MINUTES = 60;
/** The step between times when an opening hour sets no seating interval. */
const DEFAULT_INTERVAL = 30;
const CACHE_MS = 5 * 60_000;
const MAX_CACHED = 2_000;
const OFFER_MS = 10 * 60_000;
const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
/** Bookings that hold a place: everything but declined, cancelled, deleted, no-show and the waitlist. */
const HOLDING = new Set(["request", "approved", "confirm", "arrived", "seated", "left", "closed"]);
/** Sources counted when an opening hour counts only online bookings (resOS's own sources that come from outside). */
const ONLINE = new Set(["website", "google", "facebook", "instagram", "api"]);
/** resOS's booking status in table/1's states. */
const STATES: Record<string, string> = { request: "requested", confirm: "requested", waitlist: "requested", approved: "confirmed", arrived: "seated", seated: "seated", left: "completed", closed: "completed", no_show: "no_show", declined: "declined", canceled: "cancelled", deleted: "cancelled" };

type Period = { hour: OpeningHour; open: number; close: number; interval: number };
type Slot = { slot: string; local_time: string; shift: { id: string; name: string }; available: boolean; reason?: string; methods?: string[]; duration?: number; hourId: string };

/** A UTC time as resOS writes it ("2027-03-02T18:30:00.000Z", or "2027-03-02 18:30" in a request), in ms. */
export function utc(v: unknown): number {
  if (typeof v !== "string") return NaN;
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/.exec(v.trim());
  return m ? Date.parse(`${m[1]}T${m[2]}${m[3] ?? "Z"}`) : NaN;
}
/** "YYYY-MM-DD HH:mm", the UTC form POST /bookings takes as `dateTime`. */
const resosDateTime = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace("T", " ");
const minutes = (m: unknown, sec: unknown) => (typeof m === "number" && Number.isFinite(m) ? m : typeof sec === "number" && Number.isFinite(sec) ? sec / 60 : null);
const isoWeekday = (date: string) => ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
const day10 = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const positive = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

/** True when a special opening hour applies to the date: one date, a period, or certain weekdays within a period. */
export function specialOn(h: OpeningHour, date: string): boolean {
  const from = day10(h.date);
  if (!from) return false;
  if (h.range === "period" || h.range === "interval") {
    const to = day10(h.endDate);
    if (date < from || (to && date > to)) return false;
    return h.range === "period" || typeof h.day !== "number" || h.day === isoWeekday(date);
  }
  return date === from;
}

/** The opening periods of a date: its special hours when it has any (a closed one closes the day), else its weekday's. */
export function periodsOn(hours: OpeningHour[], date: string): Period[] {
  const usable = hours.filter((h) => !h.mode || h.mode === "restaurant");
  const special = usable.filter((h) => h.special === true && specialOn(h, date));
  const chosen = special.length ? special : usable.filter((h) => h.special !== true && h.day === isoWeekday(date));
  return chosen.flatMap((hour): Period[] => {
    if (hour.isOpen === false) return [];
    const open = minutes(hour.open, (hour as { open_sec?: unknown }).open_sec);
    const close = minutes(hour.close, (hour as { close_sec?: unknown }).close_sec);
    if (open === null || close === null || open < 0 || close <= open || close > 2880) return [];
    const interval = hour.seating?.interval && hour.seating.interval > 0 ? hour.seating.interval : DEFAULT_INTERVAL;
    return [{ hour, open: Math.round(open), close: Math.round(close), interval }];
  });
}

/** How long a table is kept for this party: by party size where the hours say so, else the seating's duration. */
function durationOf(h: OpeningHour, party: number): number | undefined {
  if (h.useDurationByPeople && Array.isArray(h.durationByPeople)) {
    const rule = h.durationByPeople.find((r) => (r.min ?? 1) <= party && party <= (r.max ?? Infinity));
    if (positive(rule?.duration)) return rule!.duration;
  }
  return positive(h.seating?.duration) ?? undefined;
}

/** The largest party one table or combination seats in these areas; null when resOS lists no seats. */
function largestParty(areas: SeatingArea[]): number | null {
  const seats = areas.flatMap((a) => [...(a.tables ?? []), ...(a.combinations ?? [])]).map((t) => positive(t.seatsMax)).filter((x): x is number => x !== null);
  return seats.length ? Math.max(...seats) : null;
}

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "table_offer");
  const client = (conn: { apiKey: string }) => new ResosClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);
  const cache = new Map<string, { at: number; hours: OpeningHour[]; areas: SeatingArea[] }>();

  /** Opening hours and seating areas change rarely, and resOS allows 60 calls a minute: kept for five minutes. */
  async function setupOf(conn: Connected, fresh = false) {
    const hit = cache.get(conn.id);
    if (!fresh && hit && kit.now() - hit.at < CACHE_MS && kit.now() >= hit.at) return hit;
    const c = client(conn);
    const [hours, areas] = await Promise.all([c.openingHours(), c.areas()]);
    const entry = { at: kit.now(), hours, areas };
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, entry);
    return entry;
  }
  /** Areas a guest can book online, as table/1 offers them. */
  const onlineAreas = (areas: SeatingArea[]) => areas.filter((a) => a.bookable !== false && a.bookableOnline === true && /^[A-Za-z0-9._:-]{1,64}$/.test(a._id));
  const methodsOf = (conn: Connected) => [conn.confirm === "approved" ? "instant" : "host_confirms"];

  /** Every time a party can ask for on a local date, with what the adapter can tell of each. */
  async function slotsOf(conn: Connected, date: string, party: number, area?: string): Promise<Slot[]> {
    const { hours, areas } = await setupOf(conn);
    const bookableAreas = onlineAreas(areas);
    if (area && !bookableAreas.some((a) => a._id === area)) throw bad("area must be an id from /v1/availability.");
    const periods = periodsOn(hours, date).filter((p) => !area || !p.hour.areas?.length || p.hour.areas.includes(area));
    if (!periods.length) return [];
    const at = (m: number) => zonedToUtc(date, m, conn.timeZone);
    const from = Math.min(...periods.map((p) => at(p.open)));
    const to = Math.max(...periods.map((p) => at(p.close)));
    const bookings = (await client(conn).bookings(isoSeconds(from), isoSeconds(to))).filter((b) => HOLDING.has(String(b.status)) && Number.isFinite(utc(b.dateTime)));
    const largest = largestParty(area ? bookableAreas.filter((a) => a._id === area) : bookableAreas);
    const earliest = kit.now() + conn.leadMinutes * 60_000;
    const out: Slot[] = [];
    for (const p of periods) {
      const h = p.hour;
      const start = at(p.open);
      const end = at(p.close);
      const counted = (b: Booking) => !h.onlyCountOnlineBookings || ONLINE.has(String(b.source));
      // A booking is this period's when resOS says so, or, naming no opening hour, when it falls in the period.
      const mine = bookings.filter((b) => counted(b) && (b.openingHourId ? b.openingHourId === h._id : utc(b.dateTime) >= start && utc(b.dateTime) < end));
      const guests = (list: Booking[]) => list.reduce((n, b) => n + (positive(b.people) ?? 0), 0);
      const over = (limit: unknown, used: number, adding: number) => positive(limit) !== null && used + adding > (limit as number);
      const periodFull = over(h.maxGuests, guests(mine), party) || over(h.maxBookings, mine.length, 1);
      const duration = durationOf(h, party);
      const name = plain(h.name, 60) || `${hhmm(p.open)}-${hhmm(p.close)}`;
      for (let m = p.open; m + p.interval <= p.close; m += p.interval) {
        const t = at(m);
        const inInterval = mine.filter((b) => utc(b.dateTime) >= t && utc(b.dateTime) < t + p.interval * 60_000);
        const full = periodFull || over(h.maxGuestsInterval, guests(inInterval), party) || over(h.maxBookingsInterval, inInterval.length, 1);
        const reason = largest !== null && party > largest ? "party_too_large" : t < earliest ? "too_soon" : full ? "full" : null;
        out.push({ slot: isoSeconds(t), local_time: hhmm(m), shift: { id: cap(h._id, 64), name }, available: !reason, ...(reason ? { reason } : { methods: methodsOf(conn) }), ...(duration ? { duration } : {}), hourId: h._id });
      }
    }
    // One entry per time: where two opening hours overlap, an open one wins.
    out.sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : Number(b.available) - Number(a.available)));
    return out.filter((x, i) => i === 0 || x.slot !== out[i - 1].slot);
  }
  const shown = ({ duration: _d, hourId: _h, ...slot }: Slot) => slot;

  // ---------- connecting ----------

  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : null;
    if (!f) throw bad("fields is required.");
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const apiKey = text("api_key");
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A resOS API key is required.");
    const timeZone = text("time_zone");
    if (!validZone(timeZone)) throw bad("time_zone must be the restaurant's time zone, such as Europe/Copenhagen.");
    const currency = (text("currency") || "EUR").toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) throw bad("currency must be a currency code such as DKK or EUR.");
    const lead = text("lead_minutes") ? Number(text("lead_minutes")) : DEFAULT_LEAD_MINUTES;
    if (!Number.isInteger(lead) || lead < 0 || lead > 7 * 24 * 60) throw bad("lead_minutes must be a whole number of minutes, at most a week.");
    const how = text("confirmation") || "request";
    if (how !== "request" && how !== "approved") throw bad("confirmation must be request or approved.");
    const c = client({ apiKey });
    let restaurantId: string;
    try {
      restaurantId = await c.restaurantId();
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad(`resOS refused this API key: ${e.message}`);
      throw e;
    }
    const hours = await c.openingHours();
    if (!hours.some((h) => h.special !== true && h.isOpen !== false)) throw bad("This resOS restaurant has no opening hours: set them in resOS first.");
    const named = text("restaurant_name") || plain((await c.latest())?.restaurant?.name, 80) || "resOS restaurant";
    const conn: Connected = { id: kit.tokens.newId(), apiKey, restaurantId: cap(restaurantId, 64), name: cap(plain(named, 80), 80), timeZone, currency, leadMinutes: lead, confirm: how };
    return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`resOS: ${conn.name}`, 120) });
  }

  // ---------- reading ----------

  /** The Test button. It asks resOS, so a key that stopped working (or an add-on that ended) shows here (401). */
  async function status(conn: Connected) {
    await client(conn).restaurantId();
    const { hours } = await setupOf(conn, true);
    return json(200, { ok: true, label: cap(`resOS: ${conn.name} (${hours.filter((h) => h.special !== true && (!h.mode || h.mode === "restaurant")).length} opening hours)`, 120), billing: { state: "free" } });
  }

  /** table/1 §1: as order/1's location. Hours are the regular weekly opening hours. */
  async function location(conn: Connected) {
    const { hours } = await setupOf(conn);
    const regular = hours.filter((h) => h.special !== true && h.isOpen !== false && (!h.mode || h.mode === "restaurant") && typeof h.day === "number" && h.day >= 1 && h.day <= 7);
    const out: { day: string; open: string; close: string }[] = [];
    for (const h of regular.sort((a, b) => (a.day as number) - (b.day as number) || (a.open ?? 0) - (b.open ?? 0))) {
      const [o, c] = [minutes(h.open, undefined), minutes(h.close, undefined)];
      if (o === null || c === null || c <= o || o < 0 || c > 2880) continue;
      const day = DAYS[(h.day as number) - 1];
      // Past midnight: to 24:00 that day, and on from 00:00 the next.
      out.push({ day, open: hhmm(o), close: c >= 1440 ? "24:00" : hhmm(c) });
      if (c > 1440) out.push({ day: DAYS[(h.day as number) % 7], open: "00:00", close: hhmm(c - 1440) });
    }
    return json(200, { id: conn.restaurantId, name: conn.name, currency: conn.currency, timezone: conn.timeZone, ...(out.length ? { hours: out } : {}), fulfilment: [], methods: methodsOf(conn), lead_minutes: conn.leadMinutes });
  }

  async function availability(conn: Connected, url: URL) {
    const { date, party } = readAvailability(url, kit.now());
    const slots = await slotsOf(conn, date, party);
    const areas = onlineAreas((await setupOf(conn)).areas).map((a) => ({ id: a._id, name: plain(a.name, 60) || "Area" }));
    return json(200, { date, party, timezone: conn.timeZone, slots: slots.map(shown), ...(areas.length ? { areas } : {}) });
  }

  /** The slot asked for, as availability shows it now, and up to three open ones of the same day nearby. */
  async function find(conn: Connected, r: TableRequest) {
    const at = Date.parse(r.slot);
    const date = localParts(at, conn.timeZone).date;
    // A time after midnight may belong to the previous day's opening hours.
    const before = new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const slots = [...(await slotsOf(conn, before, r.party, r.area)).filter((s) => localParts(Date.parse(s.slot), conn.timeZone).date === date), ...(await slotsOf(conn, date, r.party, r.area))];
    const hit = slots.find((s) => s.slot === r.slot && s.available) ?? slots.find((s) => s.slot === r.slot);
    const distance = (s: Slot) => Math.abs(Date.parse(s.slot) - at);
    const alternatives = slots.filter((s) => s.available && s.slot !== r.slot).sort((a, b) => distance(a) - distance(b)).slice(0, 3).map((s) => ({ slot: s.slot }));
    return { hit, alternatives };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readTableRequest(body, kit.now());
    const { hit, alternatives } = await find(conn, r);
    if (!hit) return json(200, { state: "unavailable", reason: "closed", alternatives });
    if (!hit.available) return json(200, { state: "unavailable", reason: hit.reason, alternatives });
    const offer = {
      ...offers.draft(conn, r, { validMs: OFFER_MS, keep: { hour: hit.hourId, ...(hit.duration ? { duration: hit.duration } : {}) } }),
      availability: { available: true },
      reservation: { local_time: hit.local_time, timezone: conn.timeZone, ...(hit.duration ? { duration_minutes: hit.duration } : {}), shift: hit.shift, methods: methodsOf(conn) },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  // ---------- reserving ----------

  async function reserve(conn: Connected, body: Record<string, unknown>) {
    const methods = methodsOf(conn);
    if (typeof body.method !== "string" || !methods.includes(body.method)) throw bad(`This restaurant takes reservations by ${methods[0]} only.`);
    const method = body.method;
    const { offer, kept, key } = offers.read<{ hour: string; duration?: number }>(conn, body.offer);
    const r = readTableRequest(body, kit.now());
    if (!offers.same(offer, r)) throw bad("The time, party or area is not the one offered.");
    const customer = readCustomer(body);
    const note = readNote(body.note, 500);
    const externalId = `bizplug-${key}`;
    const c = client(conn);
    const stateOf = (b: Booking) => (b.status === "approved" ? "confirmed" : "requested");
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // A booking an earlier attempt made (its answer lost on the way) is found by its mark, not made twice.
        const earlier = (await c.byExternalId(externalId)).find((b) => b.status !== "deleted");
        if (earlier) return { state: stateOf(earlier), id: kit.refs.mint(conn, "table", [earlier._id]) };
        const { hit } = await find(conn, r);
        if (!hit?.available) throw new AdapterError("unavailable", "This time filled up since the offer; ask for another.");
        let b: Booking;
        try {
          b = await c.create({
            people: r.party,
            dateTime: resosDateTime(Date.parse(r.slot)),
            guest: { name: cap(customer.name, 200), email: customer.email, ...(customer.phone ? { phone: cap(customer.phone, 30) } : {}), notificationEmail: true, notificationSms: false },
            status: conn.confirm,
            source: "api",
            ...(note ? { comment: note } : {}),
            ...(r.area ? { areaId: r.area } : {}),
            ...(kept.hour ? { openingHourId: kept.hour } : {}),
            ...(kept.duration ? { duration: kept.duration } : {}),
            metadata: { externalId, source: "BizPlug" },
          });
        } catch (e) {
          // 422: resOS refused the booking as asked (no table free, a blocked date, or the restaurant stopped
          // taking online bookings), and made nothing. 400: it refused the request itself.
          if (e instanceof Refused && e.answered === 422) throw new AdapterError("unavailable", "resOS did not take a booking for this time; ask for another.");
          if (e instanceof Refused) throw bad(`resOS refused the reservation (${e.answered}).`);
          throw e;
        }
        return { state: stateOf(b), id: kit.refs.mint(conn, "table", [b._id]) };
      },
    });
    return json(200, answer);
  }

  function bookingId(conn: Connected, id: string): string {
    const parts = kit.refs.open(conn, "table", id);
    if (!parts) throw new AdapterError("not_found", "No such reservation on this connection.");
    return parts[0];
  }
  const notFound = (e: unknown) => (e instanceof Refused && e.answered === 404 ? new AdapterError("not_found", "No such reservation on this connection.") : e);
  const read = (conn: Connected, id: string) => client(conn).booking(bookingId(conn, id)).catch((e) => Promise.reject(notFound(e)));

  async function reservationState(conn: Connected, id: string) {
    const b = await read(conn, id);
    const at = utc(b.dateTime);
    return json(200, { id, state: STATES[String(b.status)] ?? "requested", ...(Number.isNaN(at) ? {} : { slot: isoSeconds(at) }), ...(positive(b.people) ? { party: b.people } : {}) });
  }

  /** The customer cancels: again is the same answer; a table already seated, or declined, is the restaurant's. */
  async function cancel(conn: Connected, id: string) {
    const b = await read(conn, id);
    const state = STATES[String(b.status)] ?? "requested";
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state !== "requested" && state !== "confirmed") throw new AdapterError("unavailable", "This reservation can no longer be cancelled here; call the restaurant.");
    await client(conn).cancel(b._id).catch((e) => Promise.reject(notFound(e)));
    return json(200, { state: "cancelled" });
  }

  const handle = createTableApp<Connection>(kit, { connect, disconnected: (conn) => void cache.delete(conn.id), status, location, availability, quote, reserve, reservationState, cancel });
  return { handle, cfg, kit, contract: "table/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "resos", create: (env, deps) => createAdapter(env, deps) };
