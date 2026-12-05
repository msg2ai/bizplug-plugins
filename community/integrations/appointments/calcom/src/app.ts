/**
 * The appt/1 adapter for Cal.com (DRAFT contract: ../../kit/contracts/appt-1.md).
 *
 *   services      GET /v2/event-types: the account's own event types that are not hidden (README: the mapping)
 *   location      GET /v2/me (name, time zone) and GET /v2/schedules/default (weekly hours)
 *   availability  GET /v2/slots?eventTypeId=..&start=..&end=..&timeZone=..&format=range: the local days asked for,
 *                 as UTC instants (a day across a clock change is 23 or 25 hours)
 *   quote         the same slots, for the day of the time asked: a signed offer when it is one of them
 *   appointment   instant / host_confirms: POST /v2/bookings with `metadata.bizplug_offer`; Cal.com decides whether it
 *                 is accepted or pending by the event type's confirmation policy. partner_link: the event type's page.
 *   state         GET /v2/bookings/{uid}; cancel POST /v2/bookings/{uid}/cancel; reschedule POST .../reschedule
 *
 * Nothing is stored but what the kit stores: the connection is in its token, an offer in its signature, an
 * appointment in its id (the Cal.com booking uid, tagged for this connection).
 */
import { AdapterError, bad, cap, contractOffers, createApptApp, createKit, isoSeconds, json, localDay, localParts, hhmm, placeOnce, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, readNote, unknownAppointment, addDays, type AdapterModule, type ApptMethod, type ApptRequest, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { CalcomClient, CalcomError, type CalBooking, type CalEventType } from "./calcom.ts";
import { loadConfig } from "./config.ts";
import { connectAccount, type Connection } from "./connection.ts";
import { bookingPage, hoursOf, methodsAt, notOnline, offered, pageAt, paidPrice, phoneRequired, serviceOf } from "./services.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const TYPES_TTL_MS = 60_000;
const MAX_CACHED = 2_000;
const MAX_SLOTS = 500;
/** A partner_link stays open this long: the customer finishes on the business's page. */
const LINK_MS = 60 * 60_000;
/** Marks a time an offer was sent to Cal.com, so a retry looks for what it may have made first. */
const TRIED_MS = 24 * 3600_000;
const CANCEL_REASON = "Cancelled by the customer through BizPlug.";
const RESCHEDULE_REASON = "Moved by the customer through BizPlug.";
/** The attendee languages Cal.com's booking input accepts (CreateBookingAttendee.language). */
const LANGUAGES = new Set("ar ca de es eu he id ja lv pl ro sr th vi az cs el es-419 fi hr it km nl pt ru sv tr zh-CN bg da en et fr hu iw ko no pt-BR sk sl ta uk zh-TW bn".split(" "));

const iso = (ms: number) => isoSeconds(ms);
const calLanguage = (l?: string) => (!l ? undefined : LANGUAGES.has(l) ? l : LANGUAGES.has(l.slice(0, 2)) ? l.slice(0, 2) : undefined);

type Slot = { start: string; end: string; date: string; local_time: string; methods: ApptMethod[] };

export function createCalcom(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "calcom", tokenPrefix: "bpc" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const cache = new Map<string, { at: number; types: CalEventType[] }>();
  const client = (conn: Connected) => new CalcomClient(cfg.calApi, conn.key, kit.fetch);

  /** The account's event types, read again when older than a minute. */
  async function typesOf(conn: Connected): Promise<CalEventType[]> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < TYPES_TTL_MS && now() >= hit.at) return hit.types;
    const types = await client(conn).eventTypes();
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), types });
    return types;
  }
  const servicesOf = async (conn: Connected) => offered(await typesOf(conn), conn.only);

  /** The event type behind a service id: 404 when it is not one this connection offers. */
  async function eventType(conn: Connected, service: string): Promise<CalEventType> {
    const e = (await servicesOf(conn)).find((x) => String(x.id) === service);
    if (!e) throw new AdapterError("not_found", "No such service on this connection.");
    return e;
  }

  const durationOk = (e: CalEventType, d?: number) => d === undefined || d === e.lengthInMinutes || (e.lengthInMinutesOptions ?? []).includes(d);

  /**
   * The open times of an event type from the start of local day `from` to the end of local day `to`, read in
   * `timeZone`. Cal.com is asked for exactly those UTC instants; its date keys are not trusted, each time is read again.
   */
  async function slotsOf(conn: Connected, e: CalEventType, from: string, to: string, timeZone: string, duration?: number): Promise<Slot[]> {
    const start = localDay(from, timeZone).start;
    const end = localDay(to, timeZone).end;
    const length = (duration ?? e.lengthInMinutes) * 60_000;
    const days = await client(conn).slots(e.id, iso(start), iso(end - 1000), timeZone, duration);
    const seen = new Set<number>();
    const out: Slot[] = [];
    for (const list of Object.values(days)) {
      for (const s of Array.isArray(list) ? list : []) {
        const at = Date.parse(String(s?.start));
        if (Number.isNaN(at) || at < start || at >= end || seen.has(at)) continue;
        seen.add(at);
        const until = Date.parse(String(s.end));
        const p = localParts(at, timeZone);
        out.push({ start: iso(at), end: iso(Number.isNaN(until) || until <= at ? at + length : until), date: p.date, local_time: hhmm(p.minutes), methods: methodsAt(e, at, now()) });
      }
    }
    return out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  }

  async function status(conn: Connected) {
    const me = await client(conn).me();
    const services = await servicesOf(conn);
    return json(200, { ok: true, label: cap(`Cal.com: ${me.name || conn.name} (${services.length} event types)`, 120), services: services.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const c = client(conn);
    const [types, schedule] = await Promise.all([servicesOf(conn), c.defaultSchedule().catch((e) => (e instanceof CalcomError ? null : Promise.reject(e)))]);
    const services = types.map(serviceOf);
    const methods = [...new Set(services.flatMap((s) => s.methods ?? []))];
    const currency = types.map(paidPrice).find(Boolean)?.currency;
    const notices = [...new Set(types.map((e) => (typeof e.minimumBookingNotice === "number" ? e.minimumBookingNotice : 0)))];
    // Hours in another zone than the business's would read wrong next to its times: left out.
    const hours = schedule && schedule.timeZone === conn.timeZone ? hoursOf(schedule) : [];
    const page = bookingPage(types);
    return json(200, {
      id: String(conn.userId),
      name: conn.name,
      timezone: conn.timeZone,
      ...(currency ? { currency } : {}),
      ...(page ? { booking_url: page } : {}),
      ...(hours.length ? { hours } : {}),
      methods,
      ...(notices.length === 1 ? { lead_minutes: notices[0] } : {}),
    });
  }

  const services = async (conn: Connected) => json(200, { services: (await servicesOf(conn)).slice(0, 200).map(serviceOf) });

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const e = await eventType(conn, a.service);
    if (a.staff) throw bad("This adapter has no staff to choose: leave staff out.");
    if (notOnline(e) || !serviceOf(e).bookable_online) throw bad("This service is not booked online; the customer contacts the business.");
    if (!durationOk(e, a.duration)) throw bad("duration is not one of the service's durations.");
    const timeZone = a.timezone ?? conn.timeZone;
    const slots = await slotsOf(conn, e, a.from, a.to, timeZone, a.duration);
    return json(200, { service: a.service, from: a.from, to: a.to, timezone: timeZone, duration_minutes: a.duration ?? e.lengthInMinutes, slots: slots.slice(0, MAX_SLOTS), more: slots.length > MAX_SLOTS });
  }

  /** The time asked for, if it is open now, and up to three open times of the same service nearest to it. */
  async function find(conn: Connected, e: CalEventType, r: ApptRequest) {
    const day = localParts(Date.parse(r.start), conn.timeZone).date;
    const slots = await slotsOf(conn, e, day, addDays(day, 2), conn.timeZone, r.duration);
    const hit = slots.find((s) => s.start === r.start);
    const target = Date.parse(r.start);
    const alternatives = slots
      .filter((s) => s.start !== r.start)
      .sort((x, y) => Math.abs(Date.parse(x.start) - target) - Math.abs(Date.parse(y.start) - target))
      .slice(0, 3)
      .map((s) => ({ start: s.start, date: s.date, local_time: s.local_time }));
    return { hit, alternatives };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readApptRequest(body, now());
    const e = await eventType(conn, r.service);
    if (notOnline(e) || !serviceOf(e).bookable_online) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    if (r.staff) return json(200, { state: "unavailable", reason: "unknown_staff" });
    if (!durationOk(e, r.duration)) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const { hit, alternatives } = await find(conn, e, r);
    if (!hit || !hit.methods.length) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    // Cal.com can price each length on its own; the event type's `price` is the default length's.
    const price = !r.duration || r.duration === e.lengthInMinutes ? paidPrice(e) : null;
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: { service: { id: String(e.id), name: serviceOf(e).name }, start: hit.start, end: hit.end, date: hit.date, local_time: hit.local_time, timezone: conn.timeZone, duration_minutes: r.duration ?? e.lengthInMinutes },
      price: price ? { currency: price.currency, minor_unit: true, exact: true, total: price.total } : null,
      booking: { methods: hit.methods, ...((e.price ?? 0) > 0 ? { payment: "on_booking_page" } : {}) },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  const answerOf = (conn: Connected, b: CalBooking) => ({ state: b.status === "pending" ? "requested" : "confirmed", id: kit.refs.mint(conn, "appt", [b.uid]), start: iso(Date.parse(b.start)), end: iso(Date.parse(b.end)) });

  /** A Cal.com refusal of a booking: 409 when the time is no longer open (nothing was made), else 400. */
  async function refused(conn: Connected, e: CalEventType, r: ApptRequest, err: CalcomError): Promise<never> {
    const { hit } = await find(conn, e, r).catch(() => ({ hit: undefined }));
    if (!hit) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
    throw bad(`Cal.com refused the booking (${err.status} ${err.code}).`);
  }

  /** The bookings an earlier attempt with this offer made, found by the mark it carries. */
  async function madeBefore(conn: Connected, e: CalEventType, r: ApptRequest, email: string, key: string): Promise<CalBooking | undefined> {
    const start = Date.parse(r.start);
    const list = await client(conn).bookings({ eventTypeId: String(e.id), attendeeEmail: email, afterStart: iso(start - 60_000), beforeEnd: iso(start + (r.duration ?? e.lengthInMinutes) * 60_000 + 60_000) });
    return (Array.isArray(list) ? list : []).find((b) => b?.metadata?.bizplug_offer === key && typeof b.uid === "string");
  }

  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const e = await eventType(conn, r.service);
    if (method === "partner_link") {
      const date = (offer.appointment as { date?: string } | undefined)?.date ?? r.start.slice(0, 10);
      const answer = await placeOnce(kit.store, {
        key,
        method,
        expired: offers.expired(offer),
        name: cfg.name,
        work: async () => {
          const target = pageAt(e, date, r.start, r.duration);
          if (!target) throw new AdapterError("unavailable", "This service has no booking page any more.");
          return { state: "redirect", url: kit.links.mint(conn, target, now() + LINK_MS) };
        },
      });
      return json(200, answer);
    }
    const customer = readApptCustomer(body, { phoneRequired: phoneRequired(e) });
    const note = readNote(body.note, 500);
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const tried = `tried:${key}`;
        // An earlier attempt sent this offer and lost Cal.com's answer: what it made carries the offer's mark.
        if (await kit.store.get(tried)) {
          const earlier = await madeBefore(conn, e, r, customer.email, key);
          if (earlier) return answerOf(conn, earlier);
        }
        await kit.store.set(tried, "1", TRIED_MS);
        const language = calLanguage(customer.language);
        let made: CalBooking;
        try {
          made = await c.createBooking({
            start: r.start,
            eventTypeId: e.id,
            ...(r.duration && r.duration !== e.lengthInMinutes ? { lengthInMinutes: r.duration } : {}),
            attendee: { name: customer.name, email: customer.email, timeZone: customer.timezone ?? conn.timeZone, ...(customer.phone ? { phoneNumber: customer.phone } : {}), ...(language ? { language } : {}) },
            ...(note ? { bookingFieldsResponses: { notes: note } } : {}),
            metadata: { bizplug_offer: key },
          });
        } catch (err) {
          if (err instanceof CalcomError) return refused(conn, e, r, err);
          throw err;
        }
        if (!made || typeof made.uid !== "string" || Number.isNaN(Date.parse(made.start))) throw new AdapterError("upstream_unavailable", "Cal.com's answer to the booking had no booking uid.");
        return answerOf(conn, made);
      },
    });
    return json(200, answer);
  }

  /** The Cal.com booking behind an appointment id; a booking Cal.com no longer has reads as cancelled. */
  async function bookingOf(conn: Connected, id: string): Promise<CalBooking | null> {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    try {
      const b = await client(conn).booking(parts[0]);
      return Array.isArray(b) ? (b[0] ?? null) : b;
    } catch (e) {
      if (e instanceof CalcomError && e.status === 404) return null;
      throw e;
    }
  }

  /** Cal.com's booking status as appt/1's state (README: states). */
  function stateOf(b: CalBooking | null): string {
    if (!b) return "cancelled";
    if (b.status === "pending") return "requested";
    if (b.status === "rejected") return "declined";
    if (b.status === "cancelled") return b.rescheduledToUid ? "rescheduled" : "cancelled";
    const ended = Date.parse(b.end) <= now();
    if (ended && (b.attendees ?? []).length > 0 && (b.attendees ?? []).every((a) => a.absent === true)) return "no_show";
    return ended ? "completed" : "confirmed";
  }

  async function appointmentState(conn: Connected, id: string) {
    const b = await bookingOf(conn, id);
    const state = stateOf(b);
    if (!b) return json(200, { id, state });
    const at = Date.parse(b.start);
    const p = localParts(at, conn.timeZone);
    return json(200, {
      id,
      state,
      ...(b.eventType?.id ?? b.eventTypeId ? { service: String(b.eventType?.id ?? b.eventTypeId) } : {}),
      start: iso(at),
      end: iso(Date.parse(b.end)),
      date: p.date,
      local_time: hhmm(p.minutes),
      timezone: conn.timeZone,
      ...(state === "rescheduled" && b.rescheduledToUid ? { rescheduled_to: kit.refs.mint(conn, "appt", [b.rescheduledToUid]) } : {}),
      ...(b.updatedAt && !Number.isNaN(Date.parse(b.updatedAt)) ? { updated_at: iso(Date.parse(b.updatedAt)) } : {}),
    });
  }

  async function cancel(conn: Connected, id: string) {
    const b = await bookingOf(conn, id);
    const state = stateOf(b);
    if (!b || state === "cancelled" || state === "declined") return json(200, { state: "cancelled" });
    if (state === "rescheduled") throw new AdapterError("unavailable", "This appointment was moved; cancel the new one.");
    if (Date.parse(b.start) <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
    try {
      await client(conn).cancel(b.uid, CANCEL_REASON);
    } catch (e) {
      // The event type may not let attendees cancel (disableCancelling): the business decides.
      if (e instanceof CalcomError) throw new AdapterError("unavailable", `Cal.com did not cancel it (${e.status}); contact the business.`);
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
    if (!methods.some((m) => m === "instant" || m === "host_confirms")) throw bad("This offer is booked on the business's page; it cannot move an appointment.");
    const e = await eventType(conn, r.service);
    const answer = await placeOnce(kit.store, {
      key,
      method: `reschedule:${parts[0]}`,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const c = client(conn);
        const current = await bookingOf(conn, id);
        // An earlier attempt with this offer moved it and lost the answer: the old booking names the new one.
        if (current?.rescheduledToUid && (await kit.store.get(`tried:${key}`))) {
          const moved = await c.booking(current.rescheduledToUid);
          if (moved && Date.parse(moved.start) === Date.parse(r.start)) return { ...answerOf(conn, moved), previous_id: id };
        }
        const state = stateOf(current);
        if (!current || (state !== "confirmed" && state !== "requested")) throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        if (String(current.eventType?.id ?? current.eventTypeId) !== String(e.id)) throw bad("The offer is for another service than this appointment's.");
        if (Date.parse(current.start) <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
        await kit.store.set(`tried:${key}`, "1", TRIED_MS);
        let moved: CalBooking;
        try {
          moved = await c.reschedule(current.uid, { start: r.start, ...(r.duration && r.duration !== e.lengthInMinutes ? { lengthInMinutes: r.duration } : {}), reschedulingReason: RESCHEDULE_REASON });
        } catch (err) {
          if (err instanceof CalcomError) return refused(conn, e, r, err);
          throw err;
        }
        if (!moved || typeof moved.uid !== "string") throw new AdapterError("upstream_unavailable", "Cal.com's answer to the move had no booking uid.");
        return { ...answerOf(conn, moved), previous_id: id };
      },
    });
    return json(200, answer);
  }

  const handle = createApptApp<Connection>(kit, {
    async connect(body) {
      const { conn: base, wanted } = await connectAccount(body, cfg.calApi, kit.fetch);
      const conn: Connected = { id: kit.tokens.newId(), ...base };
      const types = await typesOf(conn);
      let only: number[] | undefined;
      if (wanted.length) {
        only = wanted.map((w) => types.find((t) => String(t.id) === w || t.slug === w)?.id).filter((x): x is number => typeof x === "number");
        if (only.length !== wanted.length) throw bad("event_types names an event type this Cal.com account does not have.");
      }
      const offeredNow = offered(types, only).map(serviceOf);
      if (!offeredNow.some((s) => s.bookable_online)) throw bad("This Cal.com account has no event type that can be booked online here: add one, or make one visible.");
      const final: Connected = { ...conn, ...(only ? { only } : {}) };
      cache.delete(conn.id);
      return json(200, { connection_token: kit.tokens.issue(final), label: cap(`Cal.com: ${final.name} (${offeredNow.length} event types)`, 120) });
    },
    disconnected: (conn) => void cache.delete(conn.id),
    status,
    location,
    services,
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
export const calcom: AdapterModule = { id: "calcom", create: (env, deps) => createCalcom(env, deps) };
