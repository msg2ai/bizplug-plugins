/**
 * The appt/1 adapter for Acuity Scheduling (DRAFT contract: ../../kit/contracts/appt-1.md).
 *
 *   services      GET /appointment-types and GET /forms: types that are not deleted, not private (or chosen), with
 *                 classes and series described but not booked, and required intake questions sent to the page
 *   staff         GET /calendars: the calendars the offered types are on
 *   location      GET /me (name, time zone, currency, scheduling page)
 *   availability  GET /availability/dates per month, then GET /availability/times for each open date: the local days
 *                 asked for, read again as instants from the offsets Acuity writes
 *   quote         the same times, for the day of the time asked and the next two: a signed offer when it is one of them
 *   appointment   instant: POST /appointments as a client (Acuity checks the time again). partner_link: the business's
 *                 scheduling page at the type, for priced types and required intake questions
 *   state         GET /appointments/{id}; cancel PUT .../cancel; reschedule PUT .../reschedule (the same id)
 *
 * Nothing is stored but what the kit stores: the connection is in its token, an offer in its signature, an
 * appointment in its id (the Acuity appointment id, tagged for this connection).
 */
import { AdapterError, addDays, bad, cap, contractOffers, createApptApp, createKit, hhmm, isoSeconds, json, localDay, localParts, placeOnce, plain, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, unknownAppointment, type AdapterModule, type ApptMethod, type ApptRequest, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { AcuityClient, AcuityError, acuityFormat, acuityTime, type AcuityAppointment, type AcuityCalendar, type AcuityForm, type AcuityType } from "./acuity.ts";
import { loadConfig } from "./config.ts";
import { connectAccount, type Connection } from "./connection.ts";
import { methodsOf, offered, pageAt, paymentOf, priceOf, serviceOf } from "./services.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };
type Catalog = { types: AcuityType[]; forms: AcuityForm[]; calendars: AcuityCalendar[] };
type Slot = { start: string; end: string; date: string; local_time: string; staff_ids?: string[]; methods: ApptMethod[] };

const CATALOG_TTL_MS = 60_000;
const MAX_CACHED = 2_000;
const MAX_SLOTS = 500;
/** A partner_link stays open this long: the customer finishes on the business's page. */
const LINK_MS = 60 * 60_000;
/** Marks a time an offer was sent to Acuity, so a retry looks for what it may have made first. */
const TRIED_MS = 24 * 3600_000;
const CANCEL_NOTE = "Cancelled by the customer through BizPlug.";

const iso = (ms: number) => isoSeconds(ms);
/** Acuity's refusals that mean the time is not open (any more): nothing was made. */
const notOpen = (code: string) => code.startsWith("not_available") || code === "no_available_calendar";

/** "Ana Silva" as Acuity's firstName and lastName, both required: the last word is the last name. */
function nameOf(full: string): { firstName: string; lastName: string } {
  const parts = full.trim().split(/\s+/);
  if (parts.length < 2) throw bad("Acuity Scheduling needs a first and a last name: customer.name has one word.");
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
}

export function createAcuity(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "acuity", tokenPrefix: "acu" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const cache = new Map<string, { at: number; catalog: Catalog }>();
  const client = (conn: Connection) => new AcuityClient(cfg.acuityApi, conn.user, conn.key, kit.fetch);

  /** The account's types, forms and calendars, read again when older than a minute. */
  async function catalogOf(conn: Connected): Promise<Catalog> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < CATALOG_TTL_MS && now() >= hit.at) return hit.catalog;
    const c = client(conn);
    const [types, forms, calendars] = await Promise.all([c.appointmentTypes(), c.forms(), c.calendars()]);
    const catalog = { types: offered(types, conn.only), forms, calendars };
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), catalog });
    return catalog;
  }
  const calendarIds = (k: Catalog) => new Set(k.calendars.map((c) => c.id));
  const servicesOf = (conn: Connected, k: Catalog) => k.types.slice(0, 200).map((t) => serviceOf(t, k.forms, conn, calendarIds(k)));

  /** The type behind a service id: 404 when it is not one this connection offers. */
  async function typeOf(conn: Connected, service: string): Promise<{ t: AcuityType; k: Catalog }> {
    const k = await catalogOf(conn);
    const t = k.types.find((x) => String(x.id) === service);
    if (!t) throw new AdapterError("not_found", "No such service on this connection.");
    return { t, k };
  }

  /** The calendar a staff id names, if the type is offered on it. */
  const staffOf = (t: AcuityType, k: Catalog, staff?: string) => (staff ? k.calendars.find((c) => String(c.id) === staff && (t.calendarIDs ?? []).includes(c.id)) : undefined);

  /**
   * The open times of a type from the start of local day `from` to the end of local day `to`, read in `timeZone`.
   * Acuity is asked for the business's own dates that cover those instants (its open dates first, then the times of
   * each), and every time is read again as an instant from the offset Acuity writes.
   */
  async function slotsOf(conn: Connected, t: AcuityType, k: Catalog, from: string, to: string, timeZone: string, staff?: string): Promise<Slot[]> {
    const start = localDay(from, timeZone).start;
    const end = localDay(to, timeZone).end;
    const first = localParts(start, conn.timeZone).date;
    const last = localParts(end - 1, conn.timeZone).date;
    const calendar = staff ? Number(staff) : undefined;
    const c = client(conn);
    const months = [...new Set([first.slice(0, 7), last.slice(0, 7)])];
    const open = (await Promise.all(months.map((m) => c.dates(t.id, m, conn.timeZone, calendar)))).flat().filter((d) => d >= first && d <= last);
    const times = (await Promise.all([...new Set(open)].map((d) => c.times(t.id, d, conn.timeZone, calendar)))).flat();
    const methods = methodsOf(t, k.forms, conn);
    const seen = new Set<number>();
    const out: Slot[] = [];
    for (const at of times.sort((a, b) => a - b)) {
      if (at < start || at >= end || seen.has(at)) continue;
      seen.add(at);
      const p = localParts(at, timeZone);
      out.push({ start: iso(at), end: iso(at + t.duration * 60_000), date: p.date, local_time: hhmm(p.minutes), ...(staff ? { staff_ids: [staff] } : {}), methods });
    }
    return out;
  }

  async function status(conn: Connected) {
    const k = await catalogOf(conn);
    return json(200, { ok: true, label: cap(`Acuity Scheduling: ${conn.name} (${k.types.length} appointment types)`, 120), services: k.types.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const me = await client(conn).me();
    const k = await catalogOf(conn);
    const services = servicesOf(conn, k);
    const methods = [...new Set(services.flatMap((s) => s.methods ?? []))];
    return json(200, {
      id: String(me.id),
      name: plain(me.name, 120) || conn.name,
      timezone: conn.timeZone,
      ...(services.some((s) => s.price !== null) ? { currency: conn.currency } : {}),
      ...(conn.page ? { booking_url: conn.page } : {}),
      methods,
    });
  }

  const services = async (conn: Connected) => json(200, { services: servicesOf(conn, await catalogOf(conn)) });

  async function staff(conn: Connected) {
    const k = await catalogOf(conn);
    const used = k.calendars.filter((c) => k.types.some((t) => (t.calendarIDs ?? []).includes(c.id)));
    return json(200, {
      staff: used.slice(0, 100).map((c) => ({ id: String(c.id), name: plain(c.name, 120) || `Calendar ${c.id}`, service_ids: k.types.filter((t) => (t.calendarIDs ?? []).includes(c.id)).map((t) => String(t.id)) })),
    });
  }

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const { t, k } = await typeOf(conn, a.service);
    if (!methodsOf(t, k.forms, conn).length) throw bad("This service is not booked online; the customer contacts the business.");
    if (a.staff && !staffOf(t, k, a.staff)) throw bad("staff is not one who gives this service.");
    if (a.duration && a.duration !== t.duration) throw bad("duration is not one of the service's durations.");
    const timeZone = a.timezone ?? conn.timeZone;
    const slots = await slotsOf(conn, t, k, a.from, a.to, timeZone, a.staff);
    return json(200, { service: a.service, from: a.from, to: a.to, timezone: timeZone, duration_minutes: t.duration, slots: slots.slice(0, MAX_SLOTS), more: slots.length > MAX_SLOTS });
  }

  /** The time asked for, if it is open now, and up to three open times of the same service nearest to it. */
  async function find(conn: Connected, t: AcuityType, k: Catalog, r: ApptRequest) {
    const day = localParts(Date.parse(r.start), conn.timeZone).date;
    const slots = await slotsOf(conn, t, k, day, addDays(day, 2), conn.timeZone, r.staff);
    const target = Date.parse(r.start);
    const alternatives = slots
      .filter((s) => s.start !== r.start)
      .sort((x, y) => Math.abs(Date.parse(x.start) - target) - Math.abs(Date.parse(y.start) - target))
      .slice(0, 3)
      .map((s) => ({ start: s.start, date: s.date, local_time: s.local_time }));
    return { hit: slots.find((s) => s.start === r.start), alternatives };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readApptRequest(body, now());
    const { t, k } = await typeOf(conn, r.service);
    if (!methodsOf(t, k.forms, conn).length) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    const person = staffOf(t, k, r.staff);
    if (r.staff && !person) return json(200, { state: "unavailable", reason: "unknown_staff" });
    if (r.duration && r.duration !== t.duration) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const { hit, alternatives } = await find(conn, t, k, r);
    if (!hit) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    const total = priceOf(t, conn.currency);
    const payment = paymentOf(t, conn);
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: {
        service: { id: String(t.id), name: plain(t.name, 120) || `Appointment type ${t.id}` },
        ...(person ? { staff: { id: String(person.id), name: plain(person.name, 120) } } : {}),
        start: hit.start,
        end: hit.end,
        date: hit.date,
        local_time: hit.local_time,
        timezone: conn.timeZone,
        duration_minutes: t.duration,
      },
      price: total === null ? null : { currency: conn.currency, minor_unit: true, exact: true, total },
      booking: { methods: hit.methods, ...(payment ? { payment } : {}) },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  const endOf = (a: AcuityAppointment, fallback: number) => {
    const d = Number(a.duration);
    return acuityTime(a.datetime) + (Number.isInteger(d) && d > 0 ? d : fallback) * 60_000;
  };
  const answerOf = (conn: Connected, a: AcuityAppointment, t: AcuityType) => ({ state: "confirmed", id: kit.refs.mint(conn, "appt", [String(a.id)]), start: iso(acuityTime(a.datetime)), end: iso(endOf(a, t.duration)) });

  /** An Acuity refusal of a booking or a move: 409 when the time is no longer open (nothing was made), else 400. */
  function refused(err: AcuityError): never {
    if (notOpen(err.code)) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
    if (err.code.startsWith("reschedule_")) throw new AdapterError("unavailable", "Acuity Scheduling does not let customers move this appointment now; contact the business.");
    throw bad(`Acuity Scheduling refused the booking (${err.status} ${err.code}).`);
  }

  /** The appointment an earlier attempt with this offer made: this type, this customer, this very time. */
  async function madeBefore(conn: Connected, t: AcuityType, r: ApptRequest, email: string): Promise<AcuityAppointment | undefined> {
    const start = Date.parse(r.start);
    const day = localParts(start, conn.timeZone).date;
    const list = await client(conn).appointments({ email, appointmentTypeID: String(t.id), minDate: addDays(day, -1), maxDate: addDays(day, 1) });
    return list.find((a) => acuityTime(a.datetime) === start && a.canceled !== true && typeof a.noShow !== "boolean");
  }

  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const { t } = await typeOf(conn, r.service);
    if (method === "partner_link") {
      const answer = await placeOnce(kit.store, {
        key,
        method,
        expired: offers.expired(offer),
        name: cfg.name,
        work: async () => {
          const target = pageAt(conn, t.id, r.staff);
          if (!target) throw new AdapterError("unavailable", "This account has no scheduling page.");
          return { state: "redirect", url: kit.links.mint(conn, target, now() + LINK_MS) };
        },
      });
      return json(200, answer);
    }
    const customer = readApptCustomer(body);
    const names = nameOf(customer.name);
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const tried = `tried:${key}`;
        // An earlier attempt sent this offer and lost Acuity's answer: what it made is at this time, for this customer.
        if (await kit.store.get(tried)) {
          const earlier = await madeBefore(conn, t, r, customer.email);
          if (earlier) return answerOf(conn, earlier, t);
        }
        await kit.store.set(tried, "1", TRIED_MS);
        let made: AcuityAppointment;
        try {
          made = await c.createAppointment({
            datetime: acuityFormat(Date.parse(r.start), conn.timeZone),
            appointmentTypeID: t.id,
            ...(r.staff ? { calendarID: Number(r.staff) } : {}),
            ...names,
            email: customer.email,
            ...(customer.phone ? { phone: customer.phone } : {}),
            timezone: customer.timezone ?? conn.timeZone,
          });
        } catch (err) {
          if (err instanceof AcuityError) return refused(err);
          throw err;
        }
        return answerOf(conn, made, t);
      },
    });
    return json(200, answer);
  }

  /** The Acuity appointment behind an id; one Acuity no longer has reads as cancelled. */
  async function appointmentOf(conn: Connected, id: string): Promise<AcuityAppointment | null> {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    try {
      return await client(conn).appointment(parts[0]);
    } catch (e) {
      if (e instanceof AcuityError && e.status === 404) return null;
      throw e;
    }
  }

  /** Acuity's appointment as appt/1's state (README: states). */
  function stateOf(a: AcuityAppointment | null): string {
    if (!a) return "cancelled";
    if (a.noShow === true) return "no_show";
    if (a.canceled === true || typeof a.noShow === "boolean") return "cancelled";
    return endOf(a, 0) <= now() && acuityTime(a.datetime) < now() ? "completed" : "confirmed";
  }

  async function appointmentState(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    const state = stateOf(a);
    if (!a) return json(200, { id, state });
    const at = acuityTime(a.datetime);
    const p = localParts(at, conn.timeZone);
    return json(200, {
      id,
      state,
      ...(a.appointmentTypeID ? { service: String(a.appointmentTypeID) } : {}),
      start: iso(at),
      end: iso(endOf(a, 0) > at ? endOf(a, 0) : at),
      date: p.date,
      local_time: hhmm(p.minutes),
      timezone: conn.timeZone,
    });
  }

  async function cancel(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    const state = stateOf(a);
    if (!a || state === "cancelled") return json(200, { state: "cancelled" });
    if (state !== "confirmed" || acuityTime(a.datetime) <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
    if (a.canClientCancel === false) throw new AdapterError("unavailable", "The business does not let customers cancel this appointment online; contact the business.");
    try {
      await client(conn).cancel(String(a.id), CANCEL_NOTE);
    } catch (e) {
      // cancel_not_allowed, cancel_too_close: the business's rules.
      if (e instanceof AcuityError) throw new AdapterError("unavailable", `Acuity Scheduling did not cancel it (${e.code}); contact the business.`);
      throw e;
    }
    return json(200, { state: "cancelled" });
  }

  async function reschedule(conn: Connected, id: string, body: Record<string, unknown>) {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const methods = ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[];
    if (!methods.includes("instant")) throw bad("This offer is booked on the business's page; it cannot move an appointment.");
    const { t } = await typeOf(conn, r.service);
    const answer = await placeOnce(kit.store, {
      key,
      method: `reschedule:${parts[0]}`,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const current = await appointmentOf(conn, id);
        const tried = `tried:${key}`;
        // An earlier attempt with this offer moved it and lost the answer: it is already at the new time.
        if (current && (await kit.store.get(tried)) && acuityTime(current.datetime) === Date.parse(r.start) && stateOf(current) === "confirmed") return { ...answerOf(conn, current, t), previous_id: id };
        if (!current || stateOf(current) !== "confirmed" || acuityTime(current.datetime) <= now()) throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        if (String(current.appointmentTypeID) !== String(t.id)) throw bad("The offer is for another service than this appointment's.");
        if (current.canClientReschedule === false) throw new AdapterError("unavailable", "The business does not let customers move this appointment online; contact the business.");
        await kit.store.set(tried, "1", TRIED_MS);
        let moved: AcuityAppointment;
        try {
          // calendarID null: Acuity finds a free calendar, as the offer was made across all of them.
          moved = await client(conn).reschedule(String(current.id), { datetime: acuityFormat(Date.parse(r.start), conn.timeZone), calendarID: r.staff ? Number(r.staff) : null });
        } catch (err) {
          if (err instanceof AcuityError) return refused(err);
          throw err;
        }
        return { ...answerOf(conn, moved, t), previous_id: id };
      },
    });
    return json(200, answer);
  }

  const handle = createApptApp<Connection>(kit, {
    async connect(body) {
      const { conn: base } = await connectAccount(body, cfg.acuityApi, kit.fetch);
      const conn: Connected = { id: kit.tokens.newId(), ...base };
      const k = await catalogOf(conn);
      if (base.only && k.types.length !== new Set(base.only).size) throw bad("appointment_types names a type this Acuity Scheduling account does not have.");
      const list = servicesOf(conn, k);
      if (!list.some((s) => s.bookable_online)) throw bad("This Acuity Scheduling account has no appointment type that can be booked online here.");
      cache.delete(conn.id);
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Acuity Scheduling: ${conn.name} (${list.length} appointment types)`, 120) });
    },
    disconnected: (conn) => void cache.delete(conn.id),
    status,
    location,
    services,
    staff,
    availability,
    quote,
    book,
    appointmentState,
    cancel,
    reschedule,
  });
  return { handle, cfg, kit, contract: "appt/1" };
}

/** The appt/1 adapter as a server runs it. */
export const acuity: AdapterModule = { id: "acuity", create: (env, deps) => createAcuity(env, deps) };
