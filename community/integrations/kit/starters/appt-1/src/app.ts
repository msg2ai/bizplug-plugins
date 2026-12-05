/**
 * The appt/1 adapter for Starter Calendar (DRAFT contract: the kit's contracts/appt-1.md).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format). Nothing here needs a database: a connection travels sealed in its own token, a quote in its signed
 * offer, an appointment in its id. The one thing remembered is that an offer already became an appointment, so that
 * one offer makes one.
 */
import {
  AdapterError,
  addDays,
  bad,
  cap,
  contractOffers,
  createApptApp,
  createKit,
  hhmm,
  isoSeconds,
  json,
  localDay,
  localParts,
  placeOnce,
  plain,
  readApptAvailability,
  readApptCustomer,
  readApptMethod,
  readApptRequest,
  readNote,
  toMinor,
  unknownAppointment,
  validZone,
  type AdapterModule,
  type ApptMethod,
  type ApptRequest,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../src/index.ts";
import { loadConfig } from "./config.ts";
import { Refused, SystemClient, type Appointment, type Business, type Service } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds and kept nowhere else. */
export type Connection = {
  /** The business's Starter Calendar API key. */
  apiKey: string;
  /** Its IANA time zone, read when it connected. */
  timezone: string;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** A link to the business's own booking page forwards for this long. */
const LINK_MS = 60 * 60_000;
const MAX_SLOTS = 500;
type Slot = { start: string; end: string; date: string; local_time: string; methods: ApptMethod[] };

/**
 * How a service is booked (appt/1 §9). Change this to what your system can tell: paid in advance on the business's
 * own page (partner_link), accepted by the business one by one (host_confirms), or made at once (instant).
 */
const methodsOf = (s: Service): ApptMethod[] => (s.page ? ["partner_link"] : s.confirm ? ["host_confirms"] : ["instant"]);
const paymentOf = (s: Service, total: number | null) => (s.page ? "on_booking_page" : total === 0 ? "none" : total ? "at_business" : undefined);
/** The system's status as appt/1's state (README: the mapping). */
const STATE: Record<Appointment["status"], string> = { pending: "requested", confirmed: "confirmed", declined: "declined", cancelled: "cancelled", done: "completed", missed: "no_show" };

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const client = (conn: { apiKey: string }) => new SystemClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);

  const labelOf = (b: Business, services: Service[]) => cap(`Starter Calendar: ${plain(b.name, 60) || "account"} (${services.length} service${services.length === 1 ? "" : "s"})`, 120);
  const priceOf = (b: Business, s: Service) => (s.price === null ? null : toMinor(s.price, b.currency));

  /** A service as appt/1 §5 lists it. */
  const serviceOf = (b: Business, s: Service) => {
    const price = priceOf(b, s);
    const payment = paymentOf(s, price);
    return {
      id: s.id,
      name: plain(s.name, 120),
      ...(s.description && plain(s.description, 1000) ? { description: plain(s.description, 1000) } : {}),
      duration_minutes: s.minutes,
      price,
      ...(price !== null ? { currency: b.currency } : {}),
      bookable_online: s.online,
      ...(s.online ? { methods: methodsOf(s) } : {}),
      ...(payment ? { payment } : {}),
    };
  };

  /** The service behind an id: 404 when the account has none. */
  async function serviceAt(conn: Connected, id: string): Promise<{ business: Business; service: Service }> {
    const c = client(conn);
    const [business, services] = await Promise.all([c.business(), c.services()]);
    const service = services.find((s) => s.id === id);
    if (!service) throw new AdapterError("not_found", "No such service on this connection.");
    return { business, service };
  }

  /** The open times of a service from local day `from` to local day `to`, read in `timezone`. */
  async function slotsOf(conn: Connected, s: Service, from: string, to: string, timezone: string): Promise<Slot[]> {
    const start = localDay(from, timezone).start;
    const end = localDay(to, timezone).end;
    const times = await client(conn).times(s.id, start, end);
    return times
      .filter((t, i) => t >= start && t < end && t !== times[i - 1])
      .map((t) => {
        const p = localParts(t, timezone);
        return { start: isoSeconds(t), end: isoSeconds(t + s.minutes * 60_000), date: p.date, local_time: hhmm(p.minutes), methods: methodsOf(s) };
      });
  }

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the business's API key, checked with the system before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Starter Calendar API key is required.");
    let business: Business, services: Service[];
    try {
      [business, services] = await Promise.all([client({ apiKey }).business(), client({ apiKey }).services()]);
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Starter Calendar does not know this API key.");
      throw e;
    }
    // A connection that could never make an appointment is refused now, with the reason, rather than in a chat.
    if (!validZone(business.timezone)) throw bad("This Starter Calendar account has no time zone this adapter knows.");
    if (!services.some((s) => s.online)) throw bad("This Starter Calendar account has no service that is booked online.");
    const conn: Connected = { id: kit.tokens.newId(), apiKey, timezone: business.timezone };
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(business, services) });
  }

  // ---------- reading ----------

  /** The Test button. It asks the system, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const c = client(conn);
    const [business, services] = await Promise.all([c.business(), c.services()]);
    return json(200, { ok: true, label: labelOf(business, services), services: services.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const c = client(conn);
    const [b, services] = await Promise.all([c.business(), c.services()]);
    const hours = b.hours.filter((h) => /^(mon|tue|wed|thu|fri|sat|sun)$/.test(h.day) && /^\d{2}:\d{2}$/.test(h.open) && /^\d{2}:\d{2}$/.test(h.close));
    const priced = services.some((s) => priceOf(b, s) !== null);
    const methods = [...new Set(services.filter((s) => s.online).flatMap(methodsOf))];
    return json(200, { id: plain(b.id, 64), name: plain(b.name, 120), timezone: conn.timezone, ...(priced ? { currency: b.currency } : {}), ...(hours.length ? { hours } : {}), methods });
  }

  async function services(conn: Connected) {
    const c = client(conn);
    const [b, list] = await Promise.all([c.business(), c.services()]);
    return json(200, { services: list.slice(0, 200).map((s) => serviceOf(b, s)) });
  }

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const { service } = await serviceAt(conn, a.service);
    if (a.staff) throw bad("This adapter has no staff to choose: leave staff out.");
    if (!service.online) throw bad("This service is not booked online; the customer contacts the business.");
    if (a.duration && a.duration !== service.minutes) throw bad("duration is not one of the service's durations.");
    const timezone = a.timezone ?? conn.timezone;
    const slots = await slotsOf(conn, service, a.from, a.to, timezone);
    return json(200, { service: a.service, from: a.from, to: a.to, timezone, duration_minutes: service.minutes, slots: slots.slice(0, MAX_SLOTS), more: slots.length > MAX_SLOTS });
  }

  // ---------- the offer and the appointment ----------

  /** The time asked for if it is open now, and up to three open times of the same service nearest to it. */
  async function find(conn: Connected, s: Service, r: ApptRequest) {
    const day = localParts(Date.parse(r.start), conn.timezone).date;
    const slots = await slotsOf(conn, s, day, addDays(day, 1), conn.timezone);
    const target = Date.parse(r.start);
    const alternatives = slots
      .filter((x) => x.start !== r.start)
      .sort((x, y) => Math.abs(Date.parse(x.start) - target) - Math.abs(Date.parse(y.start) - target))
      .slice(0, 3)
      .map(({ start, date, local_time }) => ({ start, date, local_time }));
    return { hit: slots.find((x) => x.start === r.start), alternatives };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readApptRequest(body, now());
    const { business, service } = await serviceAt(conn, r.service);
    if (!service.online) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    if (r.staff) return json(200, { state: "unavailable", reason: "unknown_staff" });
    if (r.duration && r.duration !== service.minutes) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const { hit, alternatives } = await find(conn, service, r);
    if (!hit) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    const total = priceOf(business, service);
    const payment = paymentOf(service, total);
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: { service: { id: service.id, name: plain(service.name, 120) }, start: hit.start, end: hit.end, date: hit.date, local_time: hit.local_time, timezone: conn.timezone, duration_minutes: service.minutes },
      price: total === null ? null : { currency: business.currency, minor_unit: true, exact: true, total },
      booking: { methods: hit.methods, ...(payment ? { payment } : {}) },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  const answerOf = (conn: Connected, a: Appointment) => ({ state: a.status === "pending" ? "requested" : "confirmed", id: kit.refs.mint(conn, "appt", [a.id]), start: isoSeconds(a.start), end: isoSeconds(a.end) });
  /** A 409 from the system: the time is taken, and nothing was made. */
  const taken = (e: unknown) => (e instanceof Refused && e.answered === 409 ? new AdapterError("unavailable", "This time was taken since the offer; ask for another.") : e);

  async function book(conn: Connected, body: Record<string, unknown>) {
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, (offer.booking as { methods: string[] }).methods);
    const { service } = await serviceAt(conn, r.service);
    const customer = method === "partner_link" ? null : readApptCustomer(body);
    const note = readNote(body.note, 500);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      async work() {
        if (!customer) {
          if (!service.page) throw new AdapterError("unavailable", "This service has no booking page any more.");
          const page = new URL(service.page);
          page.searchParams.set("date", (offer.appointment as { date: string }).date);
          return { state: "redirect", url: kit.links.mint(conn, page.toString(), now() + LINK_MS) };
        }
        // `ref` marks the appointment with the offer: a retry after a lost answer finds the one it made.
        const made = await client(conn)
          .create({ service: service.id, start: r.start, name: customer.name, email: customer.email, ...(customer.phone ? { phone: customer.phone } : {}), ...(note ? { note } : {}), ref: key })
          .catch((e) => Promise.reject(taken(e)));
        return answerOf(conn, made);
      },
    });
    return json(200, answer);
  }

  /** The system's appointment behind an id. Only an id this adapter made for this connection opens. */
  async function appointmentOf(conn: Connected, id: string): Promise<Appointment | null> {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    // One the system no longer has was taken out there: it reads as cancelled.
    return client(conn).appointment(parts[0]).catch((e) => (e instanceof Refused && e.answered === 404 ? null : Promise.reject(e)));
  }

  async function appointmentState(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    if (!a) return json(200, { id, state: "cancelled" });
    const p = localParts(a.start, conn.timezone);
    return json(200, { id, state: STATE[a.status], service: a.service, start: isoSeconds(a.start), end: isoSeconds(a.end), date: p.date, local_time: hhmm(p.minutes), timezone: conn.timezone });
  }

  async function cancel(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    if (!a || a.status === "cancelled" || a.status === "declined") return json(200, { state: "cancelled" });
    if (a.start <= now() || a.status === "done" || a.status === "missed") throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
    await client(conn)
      .cancel(a.id)
      .catch((e) => Promise.reject(e instanceof Refused ? new AdapterError("unavailable", "Starter Calendar did not cancel it; contact the business.") : e));
    return json(200, { state: "cancelled" });
  }

  /** Capability `reschedule`: the same appointment at the time of a new offer. Its id stays the same. */
  async function reschedule(conn: Connected, id: string, body: Record<string, unknown>) {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    if ((offer.booking as { methods: string[] }).methods.includes("partner_link")) throw bad("This offer is booked on the business's page; it cannot move an appointment.");
    const answer = await placeOnce(kit.store, {
      key,
      method: `reschedule:${parts[0]}`,
      expired: offers.expired(offer),
      name: cfg.name,
      async work() {
        const current = await appointmentOf(conn, id);
        if (!current || (current.status !== "pending" && current.status !== "confirmed") || current.start <= now()) throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        if (current.service !== r.service) throw bad("The offer is for another service than this appointment's.");
        const moved = await client(conn)
          .move(current.id, r.start)
          .catch((e) => Promise.reject(taken(e)));
        return { ...answerOf(conn, moved), previous_id: id };
      },
    });
    return json(200, answer);
  }

  const handle = createApptApp<Connection>(kit, { connect, status, location, services, availability, quote, book, appointmentState, cancel, reschedule });
  return { handle, cfg, kit, contract: "appt/1" };
}

/** The adapter as a server runs it. */
export const adapter: AdapterModule = { id: "starter", create: (env, deps) => createAdapter(env, deps) };
