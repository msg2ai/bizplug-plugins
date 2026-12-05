/**
 * The table/1 adapter for Tilby (DRAFT contract: ../../kit/contracts/table-1.md).
 *
 *   availability  GET /booking_shifts (the shifts that apply to the day: period, weekdays, start and end time) and
 *                 GET /bookings of the day; a shift with `online_seats_limit` is full when its bookings' people and
 *                 the party pass it. A shift without a limit takes requests the restaurant confirms by hand.
 *   reservation   host_confirms: POST /tilby_bookings with `status: "provisional"`, `external_id` the offer's mark
 *                 and `booking_customer` with a uuid made from the shop and the email (the same person is one Tilby
 *                 customer). The restaurant confirms it in Tilby.
 *   state         GET /bookings/{id}; cancel: PUT /bookings/{id} with `status: "cancelled"`.
 *
 * Tilby has no endpoint for free time slots (README: what is derived here, and what to verify).
 */
import { createHash } from "node:crypto";
import { AdapterError, bad, cap, contractOffers, createKit, createTableApp, json, placeOnce, readAvailability, readCustomer, readNote, readTableRequest, type AdapterModule, type Conn, type Env, type FetchLike, type Kv, type TableRequest } from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { connectShop, type Connection } from "./connection.ts";
import { TilbyClient, TilbyError, type TilbyBooking, type TilbyShift } from "./tilby.ts";
import { hhmm, local, toUtc, weekday } from "./time.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const METHODS = ["host_confirms"];
const SLOT_MINUTES = 30;
const DEFAULT_DURATION = 90;
const DEFAULT_LEAD_MINUTES = 60;
const SHIFTS_TTL_MS = 5 * 60_000;
const MAX_CACHED = 2_000;
/** Bookings that hold no seats. */
const FREE = new Set(["cancelled", "noshow"]);
const WEEKDAYS: Record<string, string> = { Mo: "mon", Tu: "tue", We: "wed", Th: "thu", Fr: "fri", Sa: "sat", Su: "sun" };

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A shift time as minutes since midnight: "19:00:00" (the schema) or 68400 seconds (the docs' example). */
export function shiftMinutes(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 86_400) return Math.round(v / 60);
  const m = typeof v === "string" ? /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(v) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** The weekdays of a shift: ["Mo", "Tu"] (the schema) or ["Mo, Tu, We"] (the docs' example). */
export const shiftDays = (v: unknown): Set<string> => new Set((Array.isArray(v) ? v : []).flatMap((x) => String(x).split(/[\s,]+/)).map((d) => WEEKDAYS[d]).filter(Boolean));

/** True when the shift applies to the date: within its period (a date or a date-time; either end may be absent) and on its weekdays. */
export function shiftOn(s: TilbyShift, date: string): boolean {
  const day = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
  const from = day(s.start_period);
  const to = day(s.end_period);
  if ((from && date < from) || (to && date > to)) return false;
  const days = shiftDays(s.weekdays_period);
  return days.size === 0 || days.has(weekday(date));
}

type Slot = { slot: string; local_time: string; shift: { id: string; name: string }; available: boolean; reason?: string; methods?: string[]; duration: number; shiftId: number };

export function createTilbyTables(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "tilby-tables", tokenPrefix: "tlt" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "table_offer");
  const { now } = kit;
  const shiftsCache = new Map<string, { at: number; shifts: TilbyShift[] }>();
  const client = (conn: Connected) => new TilbyClient(cfg.tilbyApi, conn.token, kit.fetch);
  const upstream = (e: unknown) => (e instanceof TilbyError ? new AdapterError("upstream_unavailable", `Tilby refused the request (${e.status}).`) : e);

  async function shiftsOf(conn: Connected): Promise<TilbyShift[]> {
    const hit = shiftsCache.get(conn.id);
    if (hit && now() - hit.at < SHIFTS_TTL_MS && now() >= hit.at) return hit.shifts;
    const shifts = await client(conn).shifts().catch((e) => Promise.reject(upstream(e)));
    shiftsCache.delete(conn.id);
    if (shiftsCache.size >= MAX_CACHED) shiftsCache.delete(shiftsCache.keys().next().value!);
    shiftsCache.set(conn.id, { at: now(), shifts });
    return shifts;
  }

  /** Every time a party can ask for on a day, with what the adapter can tell about each. */
  async function slotsOf(conn: Connected, date: string, party: number): Promise<Slot[]> {
    const shifts = (await shiftsOf(conn)).filter((s) => typeof s.id === "number" && shiftOn(s, date));
    if (!shifts.length) return [];
    const dayStart = toUtc(date, 0, conn.timeZone);
    const dayEnd = toUtc(date, 1440, conn.timeZone);
    const bookings = (await client(conn).bookings(iso(dayStart), iso(dayEnd - 1000)).catch((e) => Promise.reject(upstream(e)))).filter((b) => !b.deleted_at && !FREE.has(String(b.status)));
    const earliest = now() + conn.leadMinutes * 60_000;
    const out: Slot[] = [];
    for (const s of shifts) {
      const start = shiftMinutes(s.start_time);
      let end = shiftMinutes(s.end_time);
      if (start === null || end === null) continue;
      if (end <= start) end += 1440;
      const sStart = toUtc(date, start, conn.timeZone);
      const sEnd = toUtc(date, end, conn.timeZone);
      // Seats taken in this shift: its own bookings, and bookings with no shift that fall inside its hours.
      const taken = bookings.filter((b) => b.shift_id === s.id || (b.shift_id == null && Date.parse(String(b.booked_for)) >= sStart && Date.parse(String(b.booked_for)) < sEnd)).reduce((n, b) => n + (Number(b.people) || 0), 0);
      const limit = typeof s.online_seats_limit === "number" && s.online_seats_limit > 0 ? s.online_seats_limit : null;
      const duration = typeof s.default_duration === "number" && s.default_duration > 0 ? s.default_duration : DEFAULT_DURATION;
      for (let m = start; m + SLOT_MINUTES <= end; m += SLOT_MINUTES) {
        const at = toUtc(date, m % 1440, conn.timeZone) + (m >= 1440 ? 86_400_000 : 0);
        const reason = limit !== null && party > limit ? "party_too_large" : at < earliest ? "too_soon" : limit !== null && taken + party > limit ? "full" : null;
        out.push({ slot: iso(at), local_time: hhmm(m), shift: { id: String(s.id), name: cap(s.name ?? "", 60) }, available: !reason, ...(reason ? { reason } : { methods: METHODS }), duration, shiftId: s.id });
      }
    }
    return out.sort((a, b) => (a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0)).filter((x, i, all) => i === 0 || x.slot !== all[i - 1].slot || x.available);
  }

  const publicSlot = ({ duration: _d, shiftId: _s, ...x }: Slot) => x;

  async function status(conn: Connected) {
    const session = await client(conn).session().catch((e) => Promise.reject(upstream(e)));
    const shifts = await shiftsOf(conn);
    return json(200, { ok: true, label: cap(`Tilby: ${session.shop.name ?? conn.shopName} (${shifts.length} booking shifts)`, 120), billing: { state: "free" } });
  }

  const location = async (conn: Connected) => json(200, { id: String(conn.shopId), name: conn.shopName, currency: cfg.currency, timezone: conn.timeZone, fulfilment: [], methods: METHODS, lead_minutes: conn.leadMinutes });

  async function availability(conn: Connected, url: URL) {
    const { date, party } = readAvailability(url, now());
    const slots = await slotsOf(conn, date, party);
    return json(200, { date, party, timezone: conn.timeZone, slots: slots.map(publicSlot) });
  }

  /** The slot asked for, as availability shows it now, and up to three others of the day that are open. */
  async function find(conn: Connected, r: TableRequest) {
    if (r.area) throw bad("This adapter does not offer areas: leave area out.");
    const date = local(Date.parse(r.slot), conn.timeZone).date;
    const slots = await slotsOf(conn, date, r.party);
    const hit = slots.find((s) => s.slot === r.slot && s.available) ?? slots.find((s) => s.slot === r.slot);
    const alternatives = slots.filter((s) => s.available && s.slot !== r.slot).sort((a, b) => Math.abs(Date.parse(a.slot) - Date.parse(r.slot)) - Math.abs(Date.parse(b.slot) - Date.parse(r.slot))).slice(0, 3).map((s) => ({ slot: s.slot }));
    return { hit, alternatives };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readTableRequest(body, now());
    const { hit, alternatives } = await find(conn, r);
    if (!hit) return json(200, { state: "unavailable", reason: "closed", alternatives });
    if (!hit.available) return json(200, { state: "unavailable", reason: hit.reason, alternatives });
    const offer = {
      ...offers.draft(conn, r, { keep: { shift: hit.shiftId, duration: hit.duration } }),
      availability: { available: true },
      reservation: { local_time: hit.local_time, timezone: conn.timeZone, duration_minutes: hit.duration, shift: hit.shift, methods: METHODS },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  /** The same person is one Tilby customer: a uuid made from the shop and the email, in UUID form. */
  const customerUuid = (conn: Connected, email: string) => {
    const h = createHash("sha256").update(`bizplug:${conn.shopId}:${email.toLowerCase()}`).digest("hex");
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
  };

  async function reserve(conn: Connected, body: Record<string, unknown>) {
    if (body.method !== "host_confirms") throw bad(`This adapter takes reservations by host_confirms only.`);
    const { offer, kept, key } = offers.read<{ shift: number; duration: number }>(conn, body.offer);
    const r = readTableRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The time or party is not the one offered.");
    const customer = readCustomer(body);
    const note = readNote(body.note, 500);
    const externalId = `bizplug-${key}`;
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method: "host_confirms",
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // Tilby's upsert makes two bookings for two requests at once with one external_id (its own warning): the
        // claim above makes this the only one, and a booking an earlier attempt made is found by its mark.
        const earlier = (await c.bookingsByExternalId(externalId).catch((e) => Promise.reject(upstream(e)))).find((b) => !b.deleted_at);
        if (earlier) return { state: "requested", id: kit.refs.mint(conn, "table", [earlier.id]) };
        const { hit } = await find(conn, r);
        if (!hit?.available) throw new AdapterError("unavailable", "This time filled up since the offer; ask for another.");
        const [first, ...rest] = customer.name.split(" ");
        let booking: TilbyBooking;
        try {
          booking = await c.upsertBooking({
            external_id: externalId,
            booked_for: r.slot,
            duration: kept.duration,
            people: r.party,
            shift_id: kept.shift,
            status: "provisional",
            source: "BizPlug",
            notes: cap([note, customer.phone ? `Tel. ${customer.phone}` : "", customer.email].filter(Boolean).join(" - "), 500),
            booking_customer: { uuid: customerUuid(conn, customer.email), first_name: first, last_name: rest.join(" ") || first, email: customer.email, ...(customer.phone ? { mobile: customer.phone } : {}) },
          });
        } catch (e) {
          if (e instanceof TilbyError && e.status === 422) throw bad("Tilby refused the reservation (422).");
          throw upstream(e);
        }
        if (!booking || typeof booking.id !== "number") throw new AdapterError("upstream_unavailable", "Tilby's answer to the reservation had no booking id.");
        return { state: "requested", id: kit.refs.mint(conn, "table", [booking.id]) };
      },
    });
    shiftsCache.delete(conn.id);
    return json(200, answer);
  }

  async function bookingOf(conn: Connected, id: string): Promise<TilbyBooking> {
    const parts = kit.refs.open(conn, "table", id);
    if (!parts) throw new AdapterError("not_found", "No such reservation on this connection.");
    try {
      return await client(conn).booking(Number(parts[0]));
    } catch (e) {
      if (e instanceof TilbyError && e.status === 404) return { id: Number(parts[0]), deleted_at: "gone" };
      throw upstream(e);
    }
  }

  /** Tilby's booking status in table/1's states. */
  const STATES: Record<string, string> = { provisional: "requested", confirmed: "confirmed", arrived: "seated", seated: "seated", departed: "completed", noshow: "no_show", cancelled: "cancelled" };
  const stateOf = (b: TilbyBooking) => (b.deleted_at ? "cancelled" : (STATES[String(b.status)] ?? "requested"));

  async function reservationState(conn: Connected, id: string) {
    const b = await bookingOf(conn, id);
    return json(200, { id, state: stateOf(b), ...(b.booked_for && !Number.isNaN(Date.parse(b.booked_for)) ? { slot: iso(Date.parse(b.booked_for)) } : {}), ...(Number(b.people) > 0 ? { party: Number(b.people) } : {}) });
  }

  async function cancel(conn: Connected, id: string) {
    const b = await bookingOf(conn, id);
    const state = stateOf(b);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state === "seated" || state === "completed" || state === "no_show") throw new AdapterError("unavailable", "This reservation can no longer be cancelled here; call the restaurant.");
    try {
      // PUT takes the whole booking (booked_for, duration and status are required): what Tilby gave, with the status changed.
      await client(conn).putBooking(b.id, { ...b, status: "cancelled" });
    } catch (e) {
      throw upstream(e);
    }
    shiftsCache.delete(conn.id);
    return json(200, { state: "cancelled" });
  }

  const handle = createTableApp<Connection>(kit, {
    async connect(body) {
      const shop = await connectShop(body, cfg.tilbyApi, kit.fetch, { leadMinutes: DEFAULT_LEAD_MINUTES });
      const conn = { id: kit.tokens.newId(), ...shop };
      const shifts = await shiftsOf(conn);
      if (!shifts.length) throw bad("This Tilby shop has no booking shift: set the shifts in Tilby first.");
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Tilby: ${shop.shopName} (${shifts.length} booking shifts)`, 120) });
    },
    disconnected: (conn) => void shiftsCache.delete(conn.id),
    status,
    location,
    availability,
    quote,
    reserve,
    reservationState,
    cancel,
  });
  return { handle, cfg, kit, contract: "table/1" };
}

/** The table/1 adapter as a server runs it. */
export const tilbyTables: AdapterModule = { id: "tilby-tables", create: (env, deps) => createTilbyTables(env, deps) };
