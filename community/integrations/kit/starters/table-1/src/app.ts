/**
 * The table/1 adapter for Starter Tables (DRAFT contract: the kit's contracts/table-1.md).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format, the signed offers). Nothing here needs a database: a connection travels sealed in its own token, an
 * offered time in its signed offer, a reservation in its id. The one thing remembered is that an offer already became
 * a reservation (placeOnce), so that one offer makes one.
 */
import {
  AdapterError,
  bad,
  cap,
  contractOffers,
  createKit,
  createTableApp,
  isoSeconds,
  json,
  localParts,
  placeOnce,
  plain,
  readAvailability,
  readCustomer,
  readNote,
  readTableRequest,
  zonedTime,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../src/index.ts";
import { loadConfig } from "./config.ts";
import { Refused, SystemClient, type Booking, type Restaurant } from "./system.ts";

/** A connection: the restaurant's API key, sealed inside the connection token BizPlug holds and kept nowhere else. */
export type Connection = { apiKey: string };
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** The shortest notice for a table when the restaurant sets none. */
const DEFAULT_NOTICE_MINUTES = 60;
/** Why a time is closed, in table/1's words; anything else Starter Tables says is "full". */
const REASONS = new Set(["full", "closed", "party_too_large", "too_soon"]);
/** Starter Tables's booking status in table/1's states. */
const STATES: Record<Booking["status"], string> = { pending: "requested", confirmed: "confirmed", declined: "declined", cancelled: "cancelled", seated: "seated", completed: "completed", no_show: "no_show" };

type Slot = { slot: string; local_time: string; shift?: { id: string; name: string }; available: boolean; reason?: string; methods?: string[]; duration: number };

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "table_offer");
  const client = (conn: { apiKey: string }) => new SystemClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);

  /** How a reservation is made at this restaurant: it confirms by hand, or its system confirms at once. */
  const methodsOf = (r: Restaurant) => (r.confirms === "instantly" ? ["instant"] : ["host_confirms"]);
  const labelOf = (r: Restaurant) => cap(`Starter Tables: ${plain(r.name, 80) || "restaurant"}`, 120);

  /** Every time a party can ask for on a local day, in UTC and local time, with what the adapter can tell of each. */
  async function slotsOf(conn: Connected, r: Restaurant, date: string, party: number): Promise<Slot[]> {
    const times = await client(conn).times(date, party);
    const earliest = kit.now() + (r.notice_minutes ?? DEFAULT_NOTICE_MINUTES) * 60_000;
    return times.flatMap((t) => {
      const at = zonedTime(date, t.time, r.timezone);
      if (Number.isNaN(at)) return [];
      const reason = !t.open ? (t.why && REASONS.has(t.why) ? t.why : "full") : at < earliest ? "too_soon" : null;
      const shift = t.shift.id ? { shift: { id: cap(t.shift.id, 64), name: plain(t.shift.name, 60) } } : {};
      return [{ slot: isoSeconds(at), local_time: t.time, ...shift, available: !reason, ...(reason ? { reason } : { methods: methodsOf(r) }), duration: t.duration }];
    });
  }
  const shown = ({ duration: _d, ...slot }: Slot) => slot;

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the restaurant's API key, checked with Starter Tables before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Starter Tables API key is required.");
    let r: Restaurant;
    try {
      r = await client({ apiKey }).restaurant();
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Starter Tables does not know this API key.");
      throw e;
    }
    if (!/^[A-Z]{3}$/.test(r.currency)) throw bad("This restaurant has no currency set in Starter Tables.");
    return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), apiKey }), label: labelOf(r) });
  }

  // ---------- reading ----------

  /** The Test button. It asks Starter Tables, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const r = await client(conn).restaurant();
    return json(200, { ok: true, label: labelOf(r), billing: { state: "free" } });
  }

  /** table/1 §1: as order/1's location; there is no pickup or delivery here. */
  async function location(conn: Connected) {
    const r = await client(conn).restaurant();
    return json(200, { id: cap(r.id, 64), name: plain(r.name, 120), currency: r.currency, timezone: r.timezone, fulfilment: [], methods: methodsOf(r), lead_minutes: r.notice_minutes ?? DEFAULT_NOTICE_MINUTES });
  }

  /** table/1 §2: one entry per time of the day, in order. Indicative: only the quote and the restaurant count. */
  async function availability(conn: Connected, url: URL) {
    const { date, party } = readAvailability(url, kit.now());
    const r = await client(conn).restaurant();
    const slots = await slotsOf(conn, r, date, party);
    return json(200, { date, party, timezone: r.timezone, slots: slots.map(shown) });
  }

  /** table/1 §3: a signed offer for one time, or why not and up to three open times nearby. Nothing is written. */
  async function quote(conn: Connected, body: Record<string, unknown>) {
    const req = readTableRequest(body, kit.now());
    if (req.area) throw bad("Starter Tables has no areas to choose from: leave area out.");
    const r = await client(conn).restaurant();
    const date = localParts(Date.parse(req.slot), r.timezone).date;
    const slots = await slotsOf(conn, r, date, req.party);
    const hit = slots.find((s) => s.slot === req.slot);
    const distance = (s: Slot) => Math.abs(Date.parse(s.slot) - Date.parse(req.slot));
    const alternatives = slots.filter((s) => s.available && s !== hit).sort((a, b) => distance(a) - distance(b)).slice(0, 3).map((s) => ({ slot: s.slot }));
    if (!hit || !hit.available) return json(200, { state: "unavailable", reason: hit?.reason ?? "closed", alternatives });
    // `keep` travels sealed in the offer: the local date and time the reservation will be made for.
    const offer = {
      ...offers.draft(conn, req, { keep: { date, time: hit.local_time } }),
      availability: { available: true },
      reservation: { local_time: hit.local_time, timezone: r.timezone, duration_minutes: hit.duration, ...(hit.shift ? { shift: hit.shift } : {}), methods: hit.methods },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  // ---------- reserving ----------

  /** table/1 §4: a reservation from a signed offer, made once however often the call is repeated. */
  async function reserve(conn: Connected, body: Record<string, unknown>) {
    const req = readTableRequest(body, kit.now());
    // Throws unless the offer carries this adapter's signature and was made for this very connection.
    const { offer, kept, key } = offers.read<{ date: string; time: string }>(conn, body.offer);
    if (!offers.same(offer, req)) throw bad("The time, party or area is not the one offered.");
    const method = body.method;
    if (typeof method !== "string" || !(offer.reservation as { methods: string[] }).methods.includes(method)) throw bad("This offer does not allow that method.");
    const customer = readCustomer(body);
    const note = readNote(body.note, 500);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        let b: Booking;
        try {
          // `reference` names the offer in Starter Tables: where your system can look a booking up by it, look first.
          b = await client(conn).book({ date: kept.date, time: kept.time, party: req.party, ...customer, ...(note ? { note } : {}), reference: `bizplug-${key}` });
        } catch (e) {
          // Certainly nothing was made: placeOnce gives the offer back for these two.
          if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "This time filled up since the offer; ask for another.");
          if (e instanceof Refused) throw bad(`Starter Tables refused the reservation (${e.answered}).`);
          throw e;
        }
        return { state: b.status === "confirmed" ? "confirmed" : "requested", id: kit.refs.mint(conn, "table", [b.id]) };
      },
    });
    return json(200, answer);
  }

  /** Starter Tables's booking id inside a reservation id. Only an id this adapter made for this connection opens. */
  function bookingId(conn: Connected, id: string): string {
    const parts = kit.refs.open(conn, "table", id);
    if (!parts) throw new AdapterError("not_found", "No such reservation on this connection.");
    return parts[0];
  }
  const notFound = (e: unknown) => (e instanceof Refused && e.answered === 404 ? new AdapterError("not_found", "No such reservation on this connection.") : e);

  /** table/1 §5, GET: where the reservation stands, as Starter Tables says it. */
  async function reservationState(conn: Connected, id: string) {
    const sys = client(conn);
    const [r, b] = await Promise.all([sys.restaurant(), sys.booking(bookingId(conn, id))]).catch((e) => Promise.reject(notFound(e)));
    const at = zonedTime(b.date, b.time, r.timezone);
    return json(200, { id, state: STATES[b.status], ...(Number.isNaN(at) ? {} : { slot: isoSeconds(at) }), ...(Number.isInteger(b.party) && b.party > 0 ? { party: b.party } : {}) });
  }

  /** table/1 §5, DELETE: the customer cancels. Again is the same answer; a seated table is the restaurant's. */
  async function cancel(conn: Connected, id: string) {
    try {
      await client(conn).cancel(bookingId(conn, id));
    } catch (e) {
      if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "This reservation can no longer be cancelled here; call the restaurant.");
      throw notFound(e);
    }
    return json(200, { state: "cancelled" });
  }

  const handle = createTableApp<Connection>(kit, { connect, status, location, availability, quote, reserve, reservationState, cancel });
  return { handle, cfg, kit, contract: "table/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "starter", create: (env, deps) => createAdapter(env, deps) };
