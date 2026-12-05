/**
 * The appt/1 adapter for Calendly (DRAFT contract: ../../kit/contracts/appt-1.md).
 *
 *   services      GET /event_types?user=..&active=true: the user's own event types that can be booked by a time, paid
 *                 ones left out (Calendly's API cannot book them) (README: the mapping)
 *   location      GET /users/me (name, time zone, scheduling page), read at connect and sealed in the token
 *   availability  GET /event_type_available_times?event_type=..&start_time=..&end_time=..: the local days asked for,
 *                 as UTC instants (a day across a clock change is 23 or 25 hours), never before now
 *   quote         the same times, for the day of the time asked and the next two: a signed offer when it is one of them
 *   appointment   instant: POST /invitees with `tracking.utm_content` set to the offer's key; partner_link (an event
 *                 type that asks what BizPlug cannot answer): the event type's own page
 *   state         GET /scheduled_events/{uuid} and its invitee; cancel POST /scheduled_events/{uuid}/cancellation
 *
 * Calendly's API cannot move a booking (the invitee's reschedule_url is a page), so there is no `reschedule`.
 * Nothing is stored but what the kit stores: the connection is in its token, an offer in its signature, an appointment
 * in its id (the Calendly event and invitee uuids, tagged for this connection).
 */
import { AdapterError, bad, cap, contractOffers, createApptApp, createKit, isoSeconds, json, localDay, localParts, hhmm, placeOnce, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, readNote, unknownAppointment, addDays, type AdapterModule, type ApptMethod, type ApptRequest, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { CalendlyClient, CalendlyError, uuidOf, type CalEvent, type CalEventType, type CalInvitee } from "./calendly.ts";
import { loadConfig } from "./config.ts";
import { connectAccount, type Connection } from "./connection.ts";
import { methodsOf, notOnline, offered, pageAt, planOf, serviceOf } from "./services.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const TYPES_TTL_MS = 60_000;
const MAX_CACHED = 2_000;
const MAX_SLOTS = 500;
/** Calendly refuses a `start_time` in the past: the times asked for start this long after now at the earliest. */
const AHEAD_MS = 60_000;
/** A partner_link stays open this long: the customer finishes on the business's page. */
const LINK_MS = 60 * 60_000;
/** Marks a time an offer was sent to Calendly, so a retry looks for what it may have made first. */
const TRIED_MS = 24 * 3600_000;
const CANCEL_REASON = "Cancelled by the customer through BizPlug.";
/** `tracking.utm_source` of every booking this adapter makes; `utm_content` carries the offer's key. */
export const SOURCE = "bizplug";

const iso = (ms: number) => isoSeconds(ms);
/** `https://api.calendly.com/scheduled_events/<event>/invitees/<invitee>`: both uuids. */
const inviteeParts = (uri: unknown): [string, string] | null => {
  const m = typeof uri === "string" ? /\/scheduled_events\/([^/]+)\/invitees\/([^/?#]+)\/?$/.exec(uri) : null;
  return m ? [m[1], m[2]] : null;
};

type Slot = { start: string; end: string; date: string; local_time: string; methods: ApptMethod[] };

export function createCalendly(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const cache = new Map<string, { at: number; types: CalEventType[] }>();
  const client = (conn: Connected) => new CalendlyClient(cfg.api, conn.key, kit.fetch);

  /** The user's event types, read again when older than a minute. */
  async function typesOf(conn: Connected): Promise<CalEventType[]> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < TYPES_TTL_MS && now() >= hit.at) return hit.types;
    const types = await client(conn).eventTypes(conn.user);
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), types });
    return types;
  }
  const servicesOf = async (conn: Connected) => offered(await typesOf(conn), conn.only);

  /** The event type behind a service id: 404 when it is not one this connection offers. */
  async function eventType(conn: Connected, service: string): Promise<CalEventType> {
    const e = (await servicesOf(conn)).find((x) => uuidOf(x.uri) === service);
    if (!e) throw new AdapterError("not_found", "No such service on this connection.");
    return e;
  }

  /**
   * The open times of an event type from the start of local day `from` to the end of local day `to`, read in
   * `timeZone`, never before now (Calendly refuses a start in the past). Each time is read again as an instant.
   */
  async function slotsOf(conn: Connected, e: CalEventType, from: string, to: string, timeZone: string): Promise<Slot[]> {
    const start = Math.max(localDay(from, timeZone).start, Math.ceil((now() + AHEAD_MS) / 1000) * 1000);
    const end = localDay(to, timeZone).end;
    if (end <= start) return [];
    const times = await client(conn).availableTimes(e.uri, iso(start), iso(end));
    const length = e.duration * 60_000;
    const methods = methodsOf(e);
    const seen = new Set<number>();
    const out: Slot[] = [];
    for (const t of times) {
      if (t.status !== undefined && t.status !== "available") continue;
      const at = Date.parse(t.start_time);
      if (Number.isNaN(at) || at < start || at >= end || at % 1000 !== 0 || seen.has(at)) continue;
      seen.add(at);
      const p = localParts(at, timeZone);
      out.push({ start: iso(at), end: iso(at + length), date: p.date, local_time: hhmm(p.minutes), methods });
    }
    return out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  }

  async function status(conn: Connected) {
    await client(conn).me();
    const services = await servicesOf(conn);
    return json(200, { ok: true, label: cap(`Calendly: ${conn.name} (${services.length} event types)`, 120), services: services.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const services = (await servicesOf(conn)).map(serviceOf);
    const methods = [...new Set(services.flatMap((s) => s.methods ?? []))];
    return json(200, {
      id: uuidOf(conn.user) || "calendly",
      name: conn.name,
      timezone: conn.timeZone,
      ...(conn.page ? { booking_url: conn.page } : {}),
      methods,
    });
  }

  const services = async (conn: Connected) => json(200, { services: (await servicesOf(conn)).slice(0, 200).map(serviceOf) });

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const e = await eventType(conn, a.service);
    if (a.staff) throw bad("This adapter has no staff to choose: leave staff out.");
    if (notOnline(e) || !serviceOf(e).bookable_online) throw bad("This service is not booked online; the customer contacts the business.");
    if (a.duration !== undefined && a.duration !== e.duration) throw bad("duration is not one of the service's durations.");
    const timeZone = a.timezone ?? conn.timeZone;
    const slots = await slotsOf(conn, e, a.from, a.to, timeZone);
    return json(200, { service: a.service, from: a.from, to: a.to, timezone: timeZone, duration_minutes: e.duration, slots: slots.slice(0, MAX_SLOTS), more: slots.length > MAX_SLOTS });
  }

  /** The time asked for, if it is open now, and up to three open times of the same service nearest to it. */
  async function find(conn: Connected, e: CalEventType, r: ApptRequest) {
    const day = localParts(Date.parse(r.start), conn.timeZone).date;
    const slots = await slotsOf(conn, e, day, addDays(day, 2), conn.timeZone);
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
    if (r.duration !== undefined && r.duration !== e.duration) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const { hit, alternatives } = await find(conn, e, r);
    if (!hit || !hit.methods.length) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: { service: { id: uuidOf(e.uri), name: serviceOf(e).name }, start: hit.start, end: hit.end, date: hit.date, local_time: hit.local_time, timezone: conn.timeZone, duration_minutes: e.duration },
      // Calendly states no price for an event type that is not paid; paid ones are never offered.
      price: null,
      booking: { methods: hit.methods },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  const answerOf = (conn: Connected, invitee: CalInvitee, r: ApptRequest, e: CalEventType) => {
    const parts = inviteeParts(invitee.uri);
    if (!parts) throw new AdapterError("upstream_unavailable", "Calendly's answer to the booking had no invitee URI.");
    const start = Date.parse(r.start);
    return { state: "confirmed", id: kit.refs.mint(conn, "appt", parts), start: iso(start), end: iso(start + e.duration * 60_000) };
  };

  /** A Calendly refusal of a booking: 409 when the time is no longer open (nothing was made), else 400. */
  async function refused(conn: Connected, e: CalEventType, r: ApptRequest, err: CalendlyError): Promise<never> {
    if (err.status === 403) throw bad("Calendly did not allow this booking (403): the account's plan or the token's permissions.");
    const { hit } = await find(conn, e, r).catch(() => ({ hit: undefined }));
    if (!hit) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
    throw bad(`Calendly refused the booking (${err.status}${err.detail ? `: ${err.detail}` : ""}).`);
  }

  /** The invitee an earlier attempt with this offer made, found by the offer's key in its tracking. */
  async function madeBefore(conn: Connected, e: CalEventType, r: ApptRequest, email: string, key: string): Promise<CalInvitee | undefined> {
    const start = Date.parse(r.start);
    const c = client(conn);
    const events = await c.events({ user: conn.user, invitee_email: email, min_start_time: iso(start - 60_000), max_start_time: iso(start + 60_000) });
    for (const ev of events) {
      if (ev.event_type && uuidOf(ev.event_type) !== uuidOf(e.uri)) continue;
      const found = (await c.invitees(uuidOf(ev.uri), email)).find((i) => i.tracking?.utm_source === SOURCE && i.tracking?.utm_content === key);
      if (found) return found;
    }
    return undefined;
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
          const target = pageAt(e, date);
          if (!target) throw new AdapterError("unavailable", "This service has no booking page any more.");
          return { state: "redirect", url: kit.links.mint(conn, target, now() + LINK_MS) };
        },
      });
      return json(200, answer);
    }
    const plan = planOf(e);
    if (!plan) throw new AdapterError("unavailable", "This service is now booked on the business's own page; ask for a new offer.");
    const customer = readApptCustomer(body, { phoneRequired: plan.phone });
    const note = readNote(body.note, 500);
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const tried = `tried:${key}`;
        // An earlier attempt sent this offer and lost Calendly's answer: what it made carries the offer's key.
        if (await kit.store.get(tried)) {
          const earlier = await madeBefore(conn, e, r, customer.email, key);
          if (earlier) return answerOf(conn, earlier, r, e);
        }
        await kit.store.set(tried, "1", TRIED_MS);
        const answers = [
          ...(plan.phoneQuestion && customer.phone ? [{ question: plan.phoneQuestion.question, answer: customer.phone, position: plan.phoneQuestion.position }] : []),
          ...(plan.noteQuestion && note ? [{ question: plan.noteQuestion.question, answer: note, position: plan.noteQuestion.position }] : []),
        ];
        const location = plan.location?.kind === "outbound_call" ? { kind: "outbound_call", location: customer.phone } : plan.location;
        let made: CalInvitee;
        try {
          made = await c.book({
            event_type: e.uri,
            start_time: r.start,
            invitee: { name: customer.name, email: customer.email, timezone: customer.timezone ?? conn.timeZone },
            ...(location ? { location } : {}),
            ...(answers.length ? { questions_and_answers: answers } : {}),
            tracking: { utm_campaign: null, utm_source: SOURCE, utm_medium: null, utm_content: key, utm_term: null, salesforce_uuid: null },
          });
        } catch (err) {
          if (err instanceof CalendlyError) return refused(conn, e, r, err);
          throw err;
        }
        return answerOf(conn, made, r, e);
      },
    });
    return json(200, answer);
  }

  /** The Calendly event and invitee behind an appointment id; one Calendly no longer has reads as null. */
  async function bookingOf(conn: Connected, id: string): Promise<{ event: CalEvent | null; invitee: CalInvitee | null; parts: string[] }> {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts || parts.length !== 2) throw unknownAppointment();
    const gone = (e: unknown) => (e instanceof CalendlyError && e.status === 404 ? null : Promise.reject(e));
    const c = client(conn);
    const [event, invitee] = await Promise.all([c.event(parts[0]).catch(gone), c.invitee(parts[0], parts[1]).catch(gone)]);
    return { event, invitee, parts };
  }

  /** Calendly's event and invitee as appt/1's state (README: states). */
  function stateOf(ev: CalEvent | null, inv: CalInvitee | null): string {
    if (!ev) return "cancelled";
    if (inv?.status === "canceled" && inv.rescheduled === true && inviteeParts(inv.new_invitee)) return "rescheduled";
    if (ev.status === "canceled" || inv?.status === "canceled") return "cancelled";
    const ended = Date.parse(ev.end_time) <= now();
    if (inv?.no_show) return "no_show";
    return ended ? "completed" : "confirmed";
  }

  async function appointmentState(conn: Connected, id: string) {
    const { event, invitee } = await bookingOf(conn, id);
    const state = stateOf(event, invitee);
    if (!event) return json(200, { id, state });
    const at = Date.parse(event.start_time);
    const p = localParts(at, conn.timeZone);
    const moved = state === "rescheduled" ? inviteeParts(invitee?.new_invitee) : null;
    const updated = invitee?.updated_at ?? event.updated_at;
    return json(200, {
      id,
      state,
      ...(event.event_type ? { service: uuidOf(event.event_type) } : {}),
      start: iso(at),
      end: iso(Date.parse(event.end_time)),
      date: p.date,
      local_time: hhmm(p.minutes),
      timezone: conn.timeZone,
      ...(moved ? { rescheduled_to: kit.refs.mint(conn, "appt", moved) } : {}),
      ...(updated && !Number.isNaN(Date.parse(updated)) ? { updated_at: iso(Date.parse(updated)) } : {}),
    });
  }

  async function cancel(conn: Connected, id: string) {
    const { event, invitee, parts } = await bookingOf(conn, id);
    const state = stateOf(event, invitee);
    if (!event || state === "cancelled") return json(200, { state: "cancelled" });
    if (state === "rescheduled") throw new AdapterError("unavailable", "This appointment was moved; cancel the new one.");
    if (Date.parse(event.start_time) <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
    try {
      await client(conn).cancel(parts[0], CANCEL_REASON);
    } catch (e) {
      if (e instanceof CalendlyError && e.detail === "Event is already canceled") return json(200, { state: "cancelled" });
      // "Event in the past", "You are not allowed to cancel this event": the business decides.
      if (e instanceof CalendlyError) throw new AdapterError("unavailable", `Calendly did not cancel it (${e.status}); contact the business.`);
      throw e;
    }
    return json(200, { state: "cancelled" });
  }

  const handle = createApptApp<Connection>(kit, {
    async connect(body) {
      const { conn: base, wanted } = await connectAccount(body, cfg.api, kit.fetch);
      const conn: Connected = { id: kit.tokens.newId(), ...base };
      const types = await typesOf(conn);
      let only: string[] | undefined;
      if (wanted.length) {
        only = wanted.map((w) => types.find((t) => uuidOf(t.uri) === w || t.slug === w)).map((t) => (t ? uuidOf(t.uri) : "")).filter(Boolean);
        if (only.length !== wanted.length) throw bad("event_types names an event type this Calendly user does not have.");
      }
      const offeredNow = offered(types, only).map(serviceOf);
      if (!offeredNow.some((s) => s.bookable_online)) throw bad("This Calendly user has no event type that can be booked here: an active one-on-one event type that does not require payment.");
      const final: Connected = { ...conn, ...(only ? { only } : {}) };
      cache.delete(conn.id);
      return json(200, { connection_token: kit.tokens.issue(final), label: cap(`Calendly: ${final.name} (${offeredNow.length} event types)`, 120) });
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
  });
  return { handle, cfg, kit, contract: "appt/1" };
}

/** The appt/1 adapter as a server runs it. */
export const calendly: AdapterModule = { id: "calendly", create: (env, deps) => createCalendly(env, deps) };
