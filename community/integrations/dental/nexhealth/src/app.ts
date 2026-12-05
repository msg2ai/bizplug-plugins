/**
 * The appt/1 adapter for NexHealth's Synchronizer API (DRAFT contract: ../../kit/contracts/appt-1.md). NexHealth sits
 * between an app and a practice's own health record system (Dentrix, Eaglesoft, Open Dental and others: README); this
 * adapter reads and books one location of one practice through it.
 *
 *   location      GET /locations/{id}: name, address, phone, time zone
 *   services      GET /appointment_types for the location (README: the mapping)
 *   staff         GET /providers?requestable=true: the providers the practice lets patients book online
 *   availability  GET /available_slots for one appointment type, the practice's local days covering the days asked for
 *   quote         the same slots, for the day of the time asked: a signed offer when it is one of them
 *   appointment   host_confirms: the customer is matched to the practice's own patient record (GET /patients, by
 *                 email and name), then POST /appointments with the slot's provider and operatory. NexHealth accepts
 *                 it and writes it into the practice's system on its next sync; the office confirms it there.
 *                 partner_link: the practice's own online booking page, where a new patient gives what NexHealth
 *                 needs to make a patient record (a date of birth, which appt/1 does not carry).
 *   state         GET /appointments/{id}; cancel PATCH /appointments/{id} { appt: { cancelled: true } }
 *
 * Nothing is stored but what the kit stores: the connection is in its token, an offer in its signature, an
 * appointment in its id (the NexHealth appointment id, tagged for this connection). Bearer tokens stay in memory.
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
  unknownAppointment,
  validZone,
  type AdapterModule,
  type ApptMethod,
  type ApptRequest,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { NexClient, Refused, type NexAppointment, type NexLocation, type NexPatient, type NexProvider, type NexSlot, type NexType } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds and kept nowhere else. */
export type Connection = {
  /** The NexHealth API key (the developer account's, which reaches this practice). */
  key: string;
  /** The practice's institution subdomain, and the one location (office) this connection books. */
  subdomain: string;
  locationId: number;
  name: string;
  timezone: string;
  /** NexHealth writes the appointments it accepts into the practice's system (`insert_appt_client`). */
  writes: boolean;
  /** The practice's own online booking page, for new patients (partner_link). */
  page?: string;
  /** Only these appointment types, when the business chose some. */
  only?: number[];
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const CACHE_MS = 60_000;
const MAX_CACHED = 2_000;
const MAX_SLOTS = 500;
/** A partner_link forwards for an hour. */
const LINK_MS = 60 * 60_000;
/** Marks that an offer was sent to NexHealth, so a retry looks for what it may have made first. */
const TRIED_MS = 24 * 3600_000;
/** NexHealth writes `note` into the practice's system, at most 128 characters. */
const NOTE_MAX = 128;

type Slot = { start: string; end: string; date: string; local_time: string; staff_ids: string[]; methods: ApptMethod[]; at: NexSlot[] };
type Practice = { location: NexLocation; types: NexType[]; providers: NexProvider[] };

const fold = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function createNexHealth(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const client = (c: { key: string; subdomain: string }) => new NexClient({ api: cfg.api, fetch: kit.fetch, now }, c.key, c.subdomain);
  const cache = new Map<string, { at: number; practice: Practice }>();
  /** Where an appointment came from, as NexHealth's `referrer` keeps it: the adapter's address and the offer's key. */
  const referrer = (key: string) => `${cfg.baseUrl.origin}${cfg.baseUrl.pathname.replace(/\/+$/, "")}/?bizplug_offer=${key}`;

  /** The location, its appointment types and its providers, read again when older than a minute. */
  async function practiceOf(conn: Connected): Promise<Practice> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < CACHE_MS && now() >= hit.at) return hit.practice;
    const c = client(conn);
    const [location, types, providers] = await Promise.all([c.location(conn.locationId), c.appointmentTypes(conn.locationId), c.providers(conn.locationId)]);
    const practice = { location, types, providers };
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), practice });
    return practice;
  }

  const offered = (conn: Connection, types: NexType[]) => types.filter((t) => !conn.only || conn.only.includes(t.id));
  /** How an appointment of a type is made here (appt/1 §9). */
  const methodsOf = (conn: Connection, t: NexType): ApptMethod[] => (!t.bookable_online ? [] : [...(conn.writes ? (["host_confirms"] as const) : []), ...(conn.page ? (["partner_link"] as const) : [])]);
  /** The providers who take a type, as far as their working hours at this location say. */
  const takers = (p: Practice, t: NexType) => p.providers.filter((x) => x.typeIds.includes(t.id));

  function serviceOf(conn: Connection, p: Practice, t: NexType) {
    const methods = methodsOf(conn, t);
    const staff = takers(p, t).map((x) => String(x.id));
    return {
      id: String(t.id),
      name: plain(t.name, 120) || `Appointment type ${t.id}`,
      duration_minutes: t.minutes,
      // NexHealth's appointment types carry no price: what a visit costs is the practice's to say.
      price: null,
      bookable_online: methods.length > 0,
      ...(methods.length ? { methods } : {}),
      ...(staff.length ? { staff_ids: staff } : {}),
    };
  }

  /** The appointment type behind a service id: 404 when this connection does not offer it. */
  async function typeOf(conn: Connected, service: string): Promise<{ p: Practice; t: NexType }> {
    const p = await practiceOf(conn);
    const t = offered(conn, p.types).find((x) => String(x.id) === service);
    if (!t) throw new AdapterError("not_found", "No such service on this connection.");
    return { p, t };
  }

  /** The provider behind a staff id, when they take this type; null when not. */
  const providerOf = (p: Practice, t: NexType, staff?: string) => (staff === undefined ? undefined : (takers(p, t).find((x) => String(x.id) === staff) ?? null));

  /**
   * Open times of a type from the start of local day `from` to the end of local day `to`, read in `timezone`. NexHealth
   * is asked for the practice's own dates that cover those instants; each time is read again as an instant.
   */
  async function slotsOf(conn: Connected, t: NexType, from: string, to: string, timezone: string, provider?: NexProvider): Promise<Slot[]> {
    const start = localDay(from, timezone).start;
    const end = localDay(to, timezone).end;
    const first = localParts(start, conn.timezone).date;
    const last = localParts(end - 1, conn.timezone).date;
    let days = 1;
    while (addDays(first, days) <= last) days++;
    const raw = await client(conn).slots(conn.locationId, t.id, first, days, provider?.id);
    const methods = methodsOf(conn, t);
    const by = new Map<number, Slot>();
    for (const s of raw) {
      if (s.start < start || s.start >= end || s.start <= now()) continue;
      const known = by.get(s.start);
      if (known) {
        if (!known.staff_ids.includes(String(s.provider_id))) known.staff_ids.push(String(s.provider_id));
        known.at.push(s);
        continue;
      }
      const p = localParts(s.start, timezone);
      const until = Number.isNaN(s.end) ? s.start + t.minutes * 60_000 : s.end;
      by.set(s.start, { start: isoSeconds(s.start), end: isoSeconds(until), date: p.date, local_time: hhmm(p.minutes), staff_ids: [String(s.provider_id)], methods, at: [s] });
    }
    return [...by.values()].sort((a, b) => (a.start < b.start ? -1 : 1));
  }
  const shown = ({ start, end, date, local_time, staff_ids, methods }: Slot) => ({ start, end, date, local_time, staff_ids, methods });

  // ---------- connecting ----------

  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : null;
    if (!f) throw bad("fields is required.");
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const key = text("api_key");
    if (!key || key.length > 512 || /[^\x21-\x7e]/.test(key)) throw bad("A NexHealth API key is required (the Developer Portal's API Key page).");
    const subdomain = text("subdomain").toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) throw bad("subdomain must be the practice's NexHealth subdomain, as the Developer Portal shows it.");
    if (!/^\d{1,12}$/.test(text("location_id"))) throw bad("location_id must be the NexHealth id of the location (a number).");
    const locationId = Number(text("location_id"));
    let page: string | undefined;
    if (text("booking_url")) {
      try {
        const u = new URL(text("booking_url"));
        if (u.protocol !== "https:" || u.username || u.password || u.toString().length > 500) throw new Error();
        page = u.toString();
      } catch {
        throw bad("booking_url must be an https address: the practice's online booking page.");
      }
    }
    const wanted = text("appointment_types").split(/[\s,]+/).filter(Boolean);
    if (wanted.length > 100 || wanted.some((w) => !/^\d{1,12}$/.test(w))) throw bad("appointment_types must be NexHealth appointment type ids, separated by commas.");
    const c = client({ key, subdomain });
    let p: Practice;
    try {
      const [location, types, providers] = await Promise.all([c.location(locationId), c.appointmentTypes(locationId), c.providers(locationId)]);
      p = { location, types, providers };
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("NexHealth refused this API key.");
      if (e instanceof Refused) throw bad(`NexHealth did not let this key reach that subdomain and location (${e.status}).`);
      throw e;
    }
    if (p.location.inactive) throw bad("This NexHealth location is inactive.");
    if (!validZone(p.location.tz)) throw bad("This NexHealth location has no time zone this adapter knows.");
    const only = wanted.length ? wanted.map(Number) : undefined;
    if (only && only.some((id) => !p.types.some((t) => t.id === id))) throw bad("appointment_types names a type this location does not have.");
    const writes = p.location.insert_appt_client;
    if (!writes && !page) throw bad("NexHealth does not write appointments into this location's system yet (insert_appt_client is off), and no booking page was given: nothing could be booked.");
    const base: Connection = { key, subdomain, locationId, name: plain(p.location.name, 80) || `Location ${locationId}`, timezone: p.location.tz, writes, ...(page ? { page } : {}), ...(only ? { only } : {}) };
    const services = offered(base, p.types).map((t) => serviceOf(base, p, t));
    if (!services.some((s) => s.bookable_online)) throw bad("No appointment type of this location is bookable online in NexHealth.");
    const conn: Connected = { id: kit.tokens.newId(), ...base };
    return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`NexHealth: ${conn.name} (${services.length} appointment types)`, 120) });
  }

  // ---------- reading ----------

  async function status(conn: Connected) {
    cache.delete(conn.id);
    const p = await practiceOf(conn);
    const n = offered(conn, p.types).length;
    return json(200, { ok: true, label: cap(`NexHealth: ${plain(p.location.name, 80) || conn.name} (${n} appointment types)`, 120), services: n, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const p = await practiceOf(conn);
    const l = p.location;
    const methods = [...new Set(offered(conn, p.types).flatMap((t) => methodsOf(conn, t)))];
    const country = l.country_code && /^[A-Za-z]{2}$/.test(l.country_code) ? l.country_code.toUpperCase() : undefined;
    const address = {
      ...(l.street_address ? { line1: plain(l.street_address, 200) } : {}),
      ...(l.street_address_2 ? { line2: plain(l.street_address_2, 200) } : {}),
      ...(l.city ? { city: plain(l.city, 100) } : {}),
      ...(l.zip_code ? { postal_code: plain(l.zip_code, 20) } : {}),
      ...(country ? { country } : {}),
    };
    return json(200, {
      id: String(l.id),
      name: plain(l.name, 120) || conn.name,
      timezone: conn.timezone,
      ...(Object.keys(address).length ? { address } : {}),
      ...(l.phone_number ? { phone: plain(l.phone_number, 40) } : {}),
      ...(conn.page ? { booking_url: conn.page } : {}),
      methods,
    });
  }

  async function services(conn: Connected) {
    const p = await practiceOf(conn);
    return json(200, { services: offered(conn, p.types).slice(0, 200).map((t) => serviceOf(conn, p, t)) });
  }

  async function staff(conn: Connected) {
    const p = await practiceOf(conn);
    const types = offered(conn, p.types);
    return json(200, {
      staff: p.providers.slice(0, 100).map((x) => {
        const ids = types.filter((t) => x.typeIds.includes(t.id)).map((t) => String(t.id));
        return { id: String(x.id), name: plain(x.name, 120) || `Provider ${x.id}`, ...(ids.length ? { service_ids: ids } : {}) };
      }),
    });
  }

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const { p, t } = await typeOf(conn, a.service);
    if (!methodsOf(conn, t).length) throw bad("This service is not booked online; the customer contacts the practice.");
    if (a.duration && a.duration !== t.minutes) throw bad("duration is not one of the service's durations.");
    const provider = providerOf(p, t, a.staff);
    if (provider === null) throw bad("staff is not a provider who gives this service online.");
    const timezone = a.timezone ?? conn.timezone;
    const slots = await slotsOf(conn, t, a.from, a.to, timezone, provider);
    return json(200, { service: a.service, from: a.from, to: a.to, timezone, duration_minutes: t.minutes, slots: slots.slice(0, MAX_SLOTS).map(shown), more: slots.length > MAX_SLOTS });
  }

  // ---------- the offer and the appointment ----------

  /** The time asked for, if it is open now (with that provider when one was asked), and up to three open times nearest to it. */
  async function find(conn: Connected, t: NexType, r: ApptRequest, provider?: NexProvider) {
    const day = localParts(Date.parse(r.start), conn.timezone).date;
    const slots = await slotsOf(conn, t, day, addDays(day, 2), conn.timezone, provider);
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
    const { p, t } = await typeOf(conn, r.service);
    if (!methodsOf(conn, t).length) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    if (r.duration && r.duration !== t.minutes) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const provider = providerOf(p, t, r.staff);
    if (provider === null) return json(200, { state: "unavailable", reason: "unknown_staff" });
    const { hit, alternatives } = await find(conn, t, r, provider);
    if (!hit) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: {
        service: { id: String(t.id), name: plain(t.name, 120) || `Appointment type ${t.id}` },
        ...(provider ? { staff: { id: String(provider.id), name: plain(provider.name, 120) } } : {}),
        start: hit.start,
        end: hit.end,
        date: hit.date,
        local_time: hit.local_time,
        timezone: conn.timezone,
        duration_minutes: t.minutes,
      },
      price: null,
      booking: { methods: hit.methods },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  /** The practice's one patient record for this customer: the same email, and the same name. */
  function patientOf(list: NexPatient[], name: string, email: string): NexPatient | null {
    const wanted = fold(name);
    const matches = list.filter((x) => (x.email ?? "").trim().toLowerCase() === email.trim().toLowerCase() && (fold(x.name) === wanted || fold(`${x.first_name ?? ""} ${x.last_name ?? ""}`) === wanted));
    return matches.length === 1 ? matches[0] : null;
  }

  const answerOf = (conn: Connected, a: NexAppointment) => ({ state: "requested", id: kit.refs.mint(conn, "appt", [String(a.id)]), start: isoSeconds(a.start), end: isoSeconds(a.end) });

  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const { p, t } = await typeOf(conn, r.service);
    if (method === "partner_link") {
      const answer = await placeOnce(kit.store, {
        key,
        method,
        expired: offers.expired(offer),
        name: cfg.name,
        work: async () => {
          if (!conn.page) throw new AdapterError("unavailable", "This practice has no booking page here any more.");
          return { state: "redirect", url: kit.links.mint(conn, conn.page, now() + LINK_MS) };
        },
      });
      return json(200, answer);
    }
    const customer = readApptCustomer(body);
    const note = readNote(body.note, 500);
    const provider = providerOf(p, t, r.staff);
    if (provider === null) throw bad("The provider offered no longer gives this service online.");
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const patient = patientOf(await c.patients(conn.locationId, customer.email), customer.name, customer.email);
        if (!patient) throw bad("NexHealth books only patients this practice already has, found by the same name and email: a new patient books on the practice's own page, or calls the practice.");
        const start = Date.parse(r.start);
        const end = start + t.minutes * 60_000;
        const tried = `tried:${key}`;
        // An earlier attempt sent this offer and lost NexHealth's answer: what it made carries the offer's mark.
        if (await kit.store.get(tried)) {
          const earlier = (await c.appointmentsOf(conn.locationId, patient.id, start - 60_000, end + 60_000)).find((a) => !a.cancelled && a.referrer === referrer(key));
          if (earlier) return answerOf(conn, earlier);
        }
        const { hit } = await find(conn, t, r, provider);
        const slot = hit?.at[0];
        if (!slot) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
        await kit.store.set(tried, "1", TRIED_MS);
        const text = note ? cap(`BizPlug: ${note}`, NOTE_MAX) : "Booked through BizPlug.";
        let made: NexAppointment;
        try {
          made = await c.create(conn.locationId, {
            patient_id: patient.id,
            provider_id: slot.provider_id,
            ...(slot.operatory_id ? { operatory_id: slot.operatory_id } : {}),
            start_time: r.start,
            end_time: isoSeconds(Number.isNaN(slot.end) ? end : slot.end),
            appointment_type_id: t.id,
            note: text,
            referrer: referrer(key),
          });
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          // "this time is no longer available" is a 400 too: the slots say which it was. Nothing was made either way.
          const again = await find(conn, t, r, provider).catch(() => ({ hit: undefined }));
          if (!again.hit) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
          throw bad(`NexHealth refused the appointment (${e.status}).`);
        }
        return answerOf(conn, made);
      },
    });
    return json(200, answer);
  }

  /** The NexHealth appointment behind an id. Only an id this adapter made for this connection opens. */
  async function appointmentOf(conn: Connected, id: string): Promise<NexAppointment | null> {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts || !/^\d{1,15}$/.test(parts[0])) throw unknownAppointment();
    // One NexHealth no longer has was taken out of the practice's system: it reads as cancelled.
    return client(conn)
      .appointment(Number(parts[0]))
      .catch((e) => (e instanceof Refused && e.status === 404 ? null : Promise.reject(e)));
  }

  /** NexHealth's appointment flags as appt/1's state (README: states). */
  function stateOf(a: NexAppointment | null): string {
    if (!a || a.cancelled) return "cancelled";
    if (a.patient_missed) return "no_show";
    if (a.checked_out || a.end <= now()) return "completed";
    return a.confirmed ? "confirmed" : "requested";
  }

  async function appointmentState(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    const state = stateOf(a);
    if (!a) return json(200, { id, state });
    const p = localParts(a.start, conn.timezone);
    return json(200, {
      id,
      state,
      ...(a.appointment_type_id ? { service: String(a.appointment_type_id) } : {}),
      start: isoSeconds(a.start),
      end: isoSeconds(a.end),
      date: p.date,
      local_time: hhmm(p.minutes),
      timezone: conn.timezone,
    });
  }

  async function cancel(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    if (!a || a.cancelled) return json(200, { state: "cancelled" });
    if (a.start <= now() || a.patient_missed || a.checked_out) throw new AdapterError("unavailable", "This appointment has started or passed; contact the practice.");
    try {
      await client(conn).cancel(a.id);
    } catch (e) {
      if (e instanceof Refused) throw new AdapterError("unavailable", `NexHealth did not cancel it (${e.status}); contact the practice.`);
      throw e;
    }
    return json(200, { state: "cancelled" });
  }

  const handle = createApptApp<Connection>(kit, {
    connect,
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
  });
  return { handle, cfg, kit, contract: "appt/1" };
}

/** The adapter as a server runs it. */
export const nexhealth: AdapterModule = { id: "nexhealth", create: (env, deps) => createNexHealth(env, deps) };
