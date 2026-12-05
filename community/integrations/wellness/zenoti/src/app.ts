/**
 * The appt/1 adapter for Zenoti (DRAFT contract: ../../kit/contracts/appt-1.md).
 *
 *   location      GET /v1/centers?expand=working_hours: the connected center (name, Windows time zone, currency, hours)
 *   services      GET /v1/Centers/{center_id}/services?expand=catalog_info: shown in the online catalog, not add-ons
 *   staff         GET /v1/centers/{center_id}/therapists?date=: therapists enabled for the online catalog
 *   availability  per local day: POST /v1/bookings (a booking request for that date, the service and an optional
 *                 therapist, no guest yet) then GET /v1/bookings/{id}/slots; local slot times read as UTC instants
 *   quote         the same slots for the day of the time asked and the next: a signed offer when it is one of them
 *   appointment   instant: the guest found by email or made (GET /v1/guests/search, POST /v1/guests), a booking with
 *                 the guest, POST .../slots/reserve at the offered time, POST .../slots/confirm: an appointment on an
 *                 invoice
 *   state         GET /v1/appointments/{id}; cancel PUT /v1/invoices/{invoice_id}/cancel; reschedule a booking with
 *                 the invoice and invoice item, then reserve and confirm
 *
 * Nothing is stored but what the kit stores: the connection is in its token, an offer in its signature, an
 * appointment in its id (Zenoti's appointment, invoice and invoice item ids, tagged for this connection).
 */
import { AdapterError, addDays, bad, cap, contractOffers, createApptApp, createKit, hhmm, isoSeconds, json, localDay, localParts, placeOnce, plain, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, readNote, unknownAppointment, zonedToUtc, type AdapterModule, type ApptRequest, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { connectCenter, type Connection } from "./connection.ts";
import { addressOf, bookable, centerName, choosable, currencyOf, hoursOf, isGuid, labelOf, offered, packGuid, priceOf, sameGuid, serviceOf, therapistName, unpackGuid } from "./services.ts";
import { ZenotiClient, ZenotiError, type ZAppointment, type ZCenter, type ZConfirmed, type ZService, type ZTherapist } from "./zenoti.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const CATALOG_TTL_MS = 60_000;
const SLOTS_TTL_MS = 60_000;
const MAX_CACHED = 2_000;
const MAX_SLOTS = 500;
/** Days of open times read at the same time: each is two Zenoti calls, and BizPlug waits 8 seconds. */
const PARALLEL_DAYS = 7;
/** Marks a time an offer was sent to Zenoti, so a retry looks for what it may have made first. */
const TRIED_MS = 24 * 3600_000;
/** Where an appointment Zenoti gave a new id when it was moved went: as long as an appointment id is asked about. */
const MOVED_MS = 400 * 24 * 3600_000;
const CANCEL_COMMENT = "Cancelled by the customer through BizPlug.";
/** Not a GUID: the invoice item of an appointment found again after a lost answer, which Zenoti's list does not give. */
const NO_ITEM = "-";

const iso = (ms: number) => isoSeconds(ms);
/** Zenoti's `*_utc` date-times carry no zone letter ("2019-09-15T09:00:00"): they are UTC. */
const utc = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(v) ? Date.parse(`${v}Z`) : typeof v === "string" ? Date.parse(v) : NaN);
/** The local "YYYY-MM-DDTHH:MM:00" of an instant, as Zenoti's `slot_time` takes it. */
const localStamp = (ms: number, zone: string) => {
  const p = localParts(ms, zone);
  return `${p.date}T${hhmm(p.minutes)}:00`;
};

/** Runs `work` over `items`, at most `limit` at a time, in order. */
async function mapLimit<A, B>(items: A[], limit: number, work: (a: A) => Promise<B>): Promise<B[]> {
  const out: B[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await work(items[i]);
      }
    }),
  );
  return out;
}

export function createZenoti(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const client = (conn: Connected) => new ZenotiClient(cfg.api, conn.key, kit.fetch);

  /** A small cache that forgets the oldest entry when full. */
  function cache<V>() {
    const m = new Map<string, { at: number; v: V }>();
    return {
      async get(key: string, ttl: number, load: () => Promise<V>): Promise<V> {
        const hit = m.get(key);
        if (hit && now() - hit.at < ttl && now() >= hit.at) return hit.v;
        const v = await load();
        m.delete(key);
        if (m.size >= MAX_CACHED) m.delete(m.keys().next().value!);
        m.set(key, { at: now(), v });
        return v;
      },
      drop: (prefix: string) => {
        for (const k of [...m.keys()]) if (k.startsWith(prefix)) m.delete(k);
      },
    };
  }
  const centers = cache<ZCenter>();
  const catalogs = cache<ZService[]>();
  const teams = cache<ZTherapist[]>();
  const days = cache<number[]>();

  async function centerOf(conn: Connected): Promise<ZCenter> {
    return centers.get(conn.id, CATALOG_TTL_MS, async () => {
      const c = (await client(conn).centers()).find((x) => sameGuid(x.id, conn.centerId));
      if (!c) throw new AdapterError("unauthorized", "This API key no longer sees the connected center; connect again.");
      return c;
    });
  }
  const servicesOf = async (conn: Connected) => offered(await catalogs.get(conn.id, CATALOG_TTL_MS, () => client(conn).services(conn.centerId)));
  const today = (conn: Connected) => localParts(now(), conn.timeZone).date;
  const therapistsOf = async (conn: Connected) => choosable(await teams.get(`${conn.id}|${today(conn)}`, CATALOG_TTL_MS, () => client(conn).therapists(conn.centerId, today(conn))));

  /** The service behind a service id: 404 when it is not one this connection offers. */
  async function serviceAt(conn: Connected, id: string): Promise<ZService> {
    const s = (await servicesOf(conn)).find((x) => sameGuid(x.id, id));
    if (!s) throw new AdapterError("not_found", "No such service on this connection.");
    return s;
  }
  async function therapistAt(conn: Connected, id: string): Promise<ZTherapist | undefined> {
    return (await therapistsOf(conn)).find((t) => sameGuid(t.id, id));
  }

  /**
   * The open start times (UTC ms) of a service on one local day of the center, with one therapist or any. Zenoti
   * answers slots for one booking request's date, in the center's local time; a time the clocks skip is no time.
   */
  async function dayTimes(conn: Connected, s: ZService, day: string, staff?: string, fresh = false): Promise<number[]> {
    const key = `${conn.id}|${s.id}|${staff ?? ""}|${day}`;
    if (fresh) days.drop(key);
    return days.get(key, SLOTS_TTL_MS, async () => {
      const c = client(conn);
      const booking = await c.createBooking({ center_id: conn.centerId, date: day, is_only_catalog_employees: true, guests: [{ items: [{ item: { id: s.id }, ...(staff ? { therapist: { id: staff, gender: "3" } } : {}) }] }] });
      const out: number[] = [];
      for (const slot of await c.slots(booking)) {
        if (slot.Available !== true) continue;
        const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(slot.Time);
        // Zenoti may answer the next day with open times when this one has none: only this day's are this day's.
        if (!m || m[1] !== day) continue;
        const minutes = Number(m[2]) * 60 + Number(m[3]);
        const at = zonedToUtc(day, minutes, conn.timeZone);
        if (localParts(at, conn.timeZone).minutes !== minutes || localParts(at, conn.timeZone).date !== day) continue;
        out.push(at);
      }
      return [...new Set(out)].sort((a, b) => a - b);
    });
  }

  /** The open times of a service from the start of local day `from` to the end of `to`, read in `zone`. */
  async function times(conn: Connected, s: ZService, from: string, to: string, zone: string, staff?: string): Promise<number[]> {
    const start = localDay(from, zone).start;
    const end = localDay(to, zone).end;
    const wanted: string[] = [];
    for (let d = localParts(start, conn.timeZone).date; d <= localParts(end - 1, conn.timeZone).date; d = addDays(d, 1)) wanted.push(d);
    const lists = await mapLimit(wanted, PARALLEL_DAYS, (d) => dayTimes(conn, s, d, staff));
    return lists.flat().filter((t) => t >= start && t < end && t > now()).sort((a, b) => a - b);
  }

  const slotOf = (t: number, s: ZService, zone: string, staff?: string) => {
    const p = localParts(t, zone);
    return { start: iso(t), end: iso(t + (s.duration as number) * 60_000), date: p.date, local_time: hhmm(p.minutes), ...(staff ? { staff_ids: [staff] } : {}), methods: ["instant"] };
  };

  async function status(conn: Connected) {
    const [c, services] = await Promise.all([centerOf(conn), servicesOf(conn)]);
    return json(200, { ok: true, label: labelOf(c, services.length), services: services.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const c = await centerOf(conn);
    const currency = currencyOf(c);
    const address = addressOf(c);
    const phone = plain(c.contact_info?.phone_1, 40);
    const hours = hoursOf(c);
    return json(200, {
      id: conn.centerId,
      name: centerName(c),
      timezone: conn.timeZone,
      ...(currency ? { currency } : {}),
      ...(address ? { address } : {}),
      ...(phone && /\d{4}/.test(phone) && !/^0+$/.test(phone) ? { phone } : {}),
      ...(hours.length ? { hours } : {}),
      methods: ["instant"],
    });
  }

  async function services(conn: Connected) {
    const [c, list] = await Promise.all([centerOf(conn), servicesOf(conn)]);
    return json(200, { services: list.slice(0, 200).map((s) => serviceOf(s, c)) });
  }

  async function staff(conn: Connected) {
    const list = (await therapistsOf(conn)).slice(0, 100);
    return json(200, { staff: list.map((t) => ({ id: t.id, name: therapistName(t), ...(plain(t.job_info?.name, 60) ? { role: plain(t.job_info?.name, 60) } : {}) })) });
  }

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const s = await serviceAt(conn, a.service);
    if (!bookable(s)) throw bad("This service is not booked online; the customer contacts the business.");
    if (a.duration !== undefined && a.duration !== s.duration) throw bad("duration is not one of the service's durations.");
    if (a.staff && !(await therapistAt(conn, a.staff))) throw bad("staff is not one of /v1/staff.");
    const zone = a.timezone ?? conn.timeZone;
    let list: number[];
    try {
      list = await times(conn, s, a.from, a.to, zone, a.staff?.toLowerCase());
    } catch (e) {
      // Zenoti refused the booking request or its slots (an organization that requires a guest first, among others).
      if (e instanceof ZenotiError) throw new AdapterError("upstream_unavailable", `Zenoti did not give open times for this service (${e.status}${e.code === null ? "" : `, code ${e.code}`}).`);
      throw e;
    }
    return json(200, { service: a.service, from: a.from, to: a.to, timezone: zone, duration_minutes: s.duration, slots: list.slice(0, MAX_SLOTS).map((t) => slotOf(t, s, zone, a.staff)), more: list.length > MAX_SLOTS });
  }

  /** The time asked for, if it is open now, and up to three open times of the same service nearest to it. */
  async function find(conn: Connected, s: ZService, r: ApptRequest, fresh = false) {
    const target = Date.parse(r.start);
    const day = localParts(target, conn.timeZone).date;
    const staffId = r.staff?.toLowerCase();
    const [first, second] = await Promise.all([dayTimes(conn, s, day, staffId, fresh), dayTimes(conn, s, addDays(day, 1), staffId, fresh)]);
    const all = [...first, ...second].filter((t) => t > now());
    const hit = all.includes(target);
    const alternatives = all
      .filter((t) => t !== target)
      .sort((x, y) => Math.abs(x - target) - Math.abs(y - target))
      .slice(0, 3)
      .sort((x, y) => x - y)
      .map((t) => {
        const p = localParts(t, conn.timeZone);
        return { start: iso(t), date: p.date, local_time: hhmm(p.minutes) };
      });
    return { hit, alternatives };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readApptRequest(body, now());
    const s = await serviceAt(conn, r.service);
    if (!bookable(s)) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    if (r.duration !== undefined && r.duration !== s.duration) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const therapist = r.staff ? await therapistAt(conn, r.staff) : undefined;
    if (r.staff && !therapist) return json(200, { state: "unavailable", reason: "unknown_staff" });
    let found: { hit: boolean; alternatives: { start: string; date: string; local_time: string }[] };
    try {
      found = await find(conn, s, r);
    } catch (e) {
      if (e instanceof ZenotiError) return json(200, { state: "unknown", reason: cap(`Zenoti did not give open times for this service (${e.status}${e.code === null ? "" : `, code ${e.code}`}).`, 200) });
      throw e;
    }
    if (!found.hit) return json(200, { state: "unavailable", reason: "not_open", alternatives: found.alternatives });
    const c = await centerOf(conn);
    const at = Date.parse(r.start);
    const p = localParts(at, conn.timeZone);
    const price = priceOf(s, c);
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: {
        service: { id: r.service, name: serviceOf(s, c).name },
        ...(therapist ? { staff: { id: r.staff, name: therapistName(therapist) } } : {}),
        start: r.start,
        end: iso(at + (s.duration as number) * 60_000),
        date: p.date,
        local_time: hhmm(p.minutes),
        timezone: conn.timeZone,
        duration_minutes: s.duration,
      },
      price: price ? { currency: price.currency, minor_unit: true, exact: true, total: price.total } : null,
      booking: { methods: ["instant"] },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  const mintId = (conn: Connected, appointment: string, invoice: string, item: string | null) => kit.refs.mint(conn, "appt", [packGuid(appointment), packGuid(invoice), item && isGuid(item) ? packGuid(item) : NO_ITEM]);
  function openId(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts || parts.length !== 3) throw unknownAppointment();
    const appointment = unpackGuid(parts[0]);
    const invoice = unpackGuid(parts[1]);
    if (!appointment || !invoice) throw unknownAppointment();
    return { appointment, invoice, item: parts[2] === NO_ITEM ? null : unpackGuid(parts[2]) };
  }

  /** The appointment and invoice a confirmation made for this service. */
  function madeBy(confirmed: ZConfirmed, serviceId: string) {
    const items = confirmed.invoice?.items ?? [];
    const item = items.find((i) => sameGuid(i.item?.id, serviceId)) ?? items[0];
    if (!item || !isGuid(item.appointment_id) || !isGuid(confirmed.invoice?.invoice_id)) throw new AdapterError("upstream_unavailable", "Zenoti's confirmation named no appointment.");
    return { appointment: item.appointment_id.toLowerCase(), invoice: confirmed.invoice!.invoice_id!.toLowerCase(), item: isGuid(item.invoice_item_id) ? item.invoice_item_id.toLowerCase() : null };
  }

  /** A Zenoti refusal to reserve or confirm: 409 when the time is no longer open (nothing was made), else 400. */
  async function refused(conn: Connected, s: ZService, r: ApptRequest, err: ZenotiError): Promise<never> {
    const { hit } = await find(conn, s, r, true).catch(() => ({ hit: false }));
    if (!hit) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
    throw bad(`Zenoti refused the booking (${err.status}${err.code === null ? "" : `, code ${err.code}`}).`);
  }

  /** The guest with this email at the center, or a new one. */
  async function guestFor(conn: Connected, customer: { name: string; email: string }): Promise<string> {
    const c = client(conn);
    const known = (await c.guestsByEmail(conn.centerId, customer.email)).find((g) => String(g.personal_info?.email ?? "").toLowerCase() === customer.email.toLowerCase());
    if (known) return known.id;
    const [first, ...rest] = customer.name.trim().split(/\s+/);
    const made = await c.createGuest({
      center_id: conn.centerId,
      personal_info: { first_name: first.slice(0, 50), last_name: rest.join(" ").slice(0, 50), email: customer.email },
      // The customer gave an email to be booked: Zenoti's confirmation is a transactional email. Nothing for marketing.
      preferences: { receive_transactional_email: true, receive_marketing_email: false, receive_transactional_sms: false, receive_marketing_sms: false },
    });
    return made.id;
  }

  /** An appointment an earlier attempt made for this guest, service and time, when its answer was lost. */
  async function madeBefore(conn: Connected, s: ZService, r: ApptRequest, email: string): Promise<ZAppointment | undefined> {
    const c = client(conn);
    const guests = (await c.guestsByEmail(conn.centerId, email)).filter((g) => String(g.personal_info?.email ?? "").toLowerCase() === email.toLowerCase());
    if (!guests.length) return undefined;
    const day = localParts(Date.parse(r.start), conn.timeZone).date;
    const list = await c.appointments(conn.centerId, day, day);
    return list.find((a) => a.status !== -1 && guests.some((g) => sameGuid(g.id, a.guest?.id)) && sameGuid(a.service?.id, s.id) && utc(a.start_time_utc) === Date.parse(r.start) && isGuid(a.appointment_id ?? a.id) && isGuid(a.invoice_id));
  }

  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const s = await serviceAt(conn, r.service);
    const customer = readApptCustomer(body);
    const note = readNote(body.note, 500);
    const at = Date.parse(r.start);
    const end = iso(at + (s.duration as number) * 60_000);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const tried = `tried:${key}`;
        // An earlier attempt sent this offer and lost Zenoti's answer: the guest's appointment at that time is it.
        if (await kit.store.get(tried)) {
          const earlier = await madeBefore(conn, s, r, customer.email);
          if (earlier) return { state: "confirmed", id: mintId(conn, (earlier.appointment_id ?? earlier.id)!.toLowerCase(), earlier.invoice_id!.toLowerCase(), null), start: r.start, end };
        }
        await kit.store.set(tried, "1", TRIED_MS);
        const c = client(conn);
        const guest = await guestFor(conn, customer);
        const booking = await c.createBooking({ center_id: conn.centerId, date: localParts(at, conn.timeZone).date, is_only_catalog_employees: true, guests: [{ id: guest, items: [{ item: { id: s.id }, ...(r.staff ? { therapist: { id: r.staff.toLowerCase(), gender: "3" } } : {}) }] }] });
        const notes = [note, customer.phone ? `Phone: ${customer.phone}` : "", "Booked through BizPlug."].filter(Boolean).join(" | ");
        let confirmed: ZConfirmed;
        try {
          await c.reserve(booking, localStamp(at, conn.timeZone));
          confirmed = await c.confirm(booking, notes);
        } catch (err) {
          if (err instanceof ZenotiError) return refused(conn, s, r, err);
          throw err;
        }
        days.drop(`${conn.id}|${s.id}|`);
        const made = madeBy(confirmed, s.id);
        return { state: "confirmed", id: mintId(conn, made.appointment, made.invoice, made.item), start: r.start, end };
      },
    });
    return json(200, answer);
  }

  /** Zenoti's appointment behind an id; one Zenoti no longer has reads as gone (null). */
  async function appointmentOf(conn: Connected, appointment: string): Promise<ZAppointment | null> {
    try {
      return await client(conn).appointment(appointment);
    } catch (e) {
      if (e instanceof ZenotiError && e.status === 404) return null;
      throw e;
    }
  }

  const movedKey = (conn: Connected, appointment: string) => `moved:${conn.id}:${appointment}`;

  /** Zenoti's appointment status as appt/1's state (README: states). */
  async function stateOf(conn: Connected, appointment: string, a: ZAppointment | null): Promise<{ state: string; to?: string }> {
    const to = await kit.store.get(movedKey(conn, appointment));
    if (to) return { state: "rescheduled", to };
    if (!a || a.status === -1) return { state: "cancelled" };
    if (a.status === -2) return { state: "no_show" };
    if (a.status === 1 || a.actual_completed_time) return { state: "completed" };
    const ended = utc(a.end_time_utc) <= now();
    return { state: ended ? "completed" : "confirmed" };
  }

  async function appointmentState(conn: Connected, id: string) {
    const ref = openId(conn, id);
    const a = await appointmentOf(conn, ref.appointment);
    const { state, to } = await stateOf(conn, ref.appointment, a);
    const at = utc(a?.start_time_utc);
    if (!a || Number.isNaN(at)) return json(200, { id, state, ...(to ? { rescheduled_to: to } : {}) });
    const until = utc(a.end_time_utc);
    const p = localParts(at, conn.timeZone);
    return json(200, {
      id,
      state,
      ...(isGuid(a.service?.id) ? { service: a.service!.id!.toLowerCase() } : {}),
      start: iso(at),
      end: iso(Number.isNaN(until) || until <= at ? at : until),
      date: p.date,
      local_time: hhmm(p.minutes),
      timezone: conn.timeZone,
      ...(to ? { rescheduled_to: to } : {}),
    });
  }

  /** Inside the center's cancellation-fee window, cancelling may charge the guest: that is the business's to decide. */
  async function feeWindow(conn: Connected, start: number): Promise<boolean> {
    const hours = Number((await centerOf(conn)).additional_info?.cancellation_fee_duration);
    return Number.isFinite(hours) && hours > 0 && start - now() < hours * 3_600_000;
  }

  async function cancel(conn: Connected, id: string) {
    const ref = openId(conn, id);
    const a = await appointmentOf(conn, ref.appointment);
    const { state } = await stateOf(conn, ref.appointment, a);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state === "rescheduled") throw new AdapterError("unavailable", "This appointment was moved; cancel the new one.");
    const start = utc(a?.start_time_utc);
    if (state !== "confirmed" || Number.isNaN(start) || start <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
    if (await feeWindow(conn, start)) throw new AdapterError("unavailable", "This appointment is within the business's cancellation-fee window; contact the business.");
    try {
      await client(conn).cancelInvoice(ref.invoice, CANCEL_COMMENT);
    } catch (e) {
      // Zenoti refuses an invoice with payments on it, among others: the business decides.
      if (e instanceof ZenotiError) throw new AdapterError("unavailable", `Zenoti did not cancel it (${e.status}${e.code === null ? "" : `, code ${e.code}`}); contact the business.`);
      throw e;
    }
    days.drop(`${conn.id}|`);
    return json(200, { state: "cancelled" });
  }

  async function reschedule(conn: Connected, id: string, body: Record<string, unknown>) {
    const ref = openId(conn, id);
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const methods = ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[];
    if (!methods.includes("instant")) throw bad("This offer cannot move an appointment.");
    const s = await serviceAt(conn, r.service);
    const at = Date.parse(r.start);
    const end = iso(at + (s.duration as number) * 60_000);
    const answer = await placeOnce(kit.store, {
      key,
      method: `reschedule:${ref.appointment}`,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const c = client(conn);
        const current = await appointmentOf(conn, ref.appointment);
        const tried = `tried:${key}`;
        // An earlier attempt with this offer moved it and lost the answer: the appointment is at the new time already.
        if ((await kit.store.get(tried)) && current && utc(current.start_time_utc) === at) return { state: "confirmed", id, start: r.start, end, previous_id: id };
        const { state } = await stateOf(conn, ref.appointment, current);
        if (!current || state !== "confirmed") throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        if (!sameGuid(current.service?.id, s.id)) throw bad("The offer is for another service than this appointment's.");
        if (utc(current.start_time_utc) <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
        if (!ref.item || !isGuid(current.guest?.id)) throw new AdapterError("unavailable", "This appointment cannot be moved online; contact the business.");
        await kit.store.set(tried, "1", TRIED_MS);
        const booking = await c.createBooking({
          center_id: conn.centerId,
          date: localParts(at, conn.timeZone).date,
          is_only_catalog_employees: true,
          guests: [{ id: current.guest!.id!, invoice_id: ref.invoice, items: [{ item: { id: s.id }, ...(r.staff ? { therapist: { id: r.staff.toLowerCase(), gender: "3" } } : {}), invoice_item_id: ref.item }] }],
        });
        let confirmed: ZConfirmed;
        try {
          await c.reserve(booking, localStamp(at, conn.timeZone));
          confirmed = await c.confirm(booking);
        } catch (err) {
          if (err instanceof ZenotiError) return refused(conn, s, r, err);
          throw err;
        }
        days.drop(`${conn.id}|`);
        const made = madeBy(confirmed, s.id);
        if (made.appointment === ref.appointment) return { state: "confirmed", id, start: r.start, end, previous_id: id };
        // Zenoti gave the moved appointment a new id: the old id answers where it went.
        const next = mintId(conn, made.appointment, made.invoice, made.item ?? ref.item);
        await kit.store.set(movedKey(conn, ref.appointment), next, MOVED_MS);
        return { state: "confirmed", id: next, start: r.start, end, previous_id: id };
      },
    });
    return json(200, answer);
  }

  const forget = (conn: Connected) => {
    centers.drop(conn.id);
    catalogs.drop(conn.id);
    teams.drop(`${conn.id}|`);
    days.drop(`${conn.id}|`);
  };

  const handle = createApptApp<Connection>(kit, {
    async connect(body) {
      const { conn: base, center } = await connectCenter(body, cfg.api, kit.fetch);
      const conn: Connected = { id: kit.tokens.newId(), ...base };
      const list = offered(await client(conn).services(conn.centerId));
      if (!list.some(bookable)) throw bad("This Zenoti center has no service guests can book online: enable one for the online catalog.");
      return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(center, list.length) });
    },
    disconnected: forget,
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
export const zenoti: AdapterModule = { id: "zenoti", create: (env, deps) => createZenoti(env, deps) };
/** The name the kit's generator and server.mts expect. */
export const adapter = zenoti;
