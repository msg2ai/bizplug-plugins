/**
 * The appt/1 adapter for Open Dental (DRAFT contract: ../../../kit/contracts/appt-1.md). README: How Open Dental maps
 * to appt/1.
 *
 *   services      GET /appointmenttypes: the practice's appointment types that are not hidden; the length is the
 *                 type's Pattern (one character per 5 minutes)
 *   staff         GET /providers: active, visible providers who are people
 *   availability  GET /appointments/Slots?dateStart=..&dateEnd=..&lengthMinutes=..[&ProvNum=..]: the open periods of a
 *                 provider (the practice's default one when none is chosen), cut into start times one appointment
 *                 long; local times read in the practice's time zone, which the business gives when it connects
 *   quote         the same slots, for the day of the time asked: a signed offer when it is one of them
 *   appointment   the patient found by exact name and email (GET /patients) or added (POST /patients), the slot read
 *                 again, then POST /appointments (Scheduled, in the slot's operatory, for its provider, the note
 *                 carrying the offer's key). host_confirms (default) or instant, by the business's choice
 *   state         GET /appointments/{AptNum}; cancel PUT /appointments/{AptNum}/Break; reschedule PUT /appointments/{AptNum}
 *
 * Nothing is stored but what the kit stores: the connection is in its token, an offer in its signature, an
 * appointment in its id (the AptNum, tagged for this connection).
 */
import { createHash } from "node:crypto";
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
  zonedToUtc,
  type AdapterModule,
  type ApptMethod,
  type ApptRequest,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { LOCAL, OdRefused, OpenDentalClient, type OdAppointment, type OdAppointmentType, type OdPatient, type OdProvider } from "./opendental.ts";

/** A connection: sealed inside the token BizPlug holds and kept nowhere else. */
export type Connection = {
  /** The practice's customer key (the developer generated it for this practice in Open Dental's Developer Portal). */
  customerKey: string;
  /** The practice's IANA time zone: Open Dental's date-times carry none. */
  timeZone: string;
  /** PracticeTitle, read when it connected. */
  name: string;
  /** How appointments are made: on the schedule for the practice to confirm (default), or confirmed at once. */
  method: "host_confirms" | "instant";
  /** The Confirmed status (Definitions, category 2) that means the practice confirmed, when the business named one. */
  confirmedDef?: number;
  /** Only these appointment types are offered, when the business chose some. */
  types?: number[];
  /** Only these providers are offered, when the business chose some. */
  providers?: number[];
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** Open Dental allows about one request a second per practice: what changes rarely is read again after 10 minutes. */
const CACHE_MS = 10 * 60_000;
const MAX_CACHED = 2_000;
const MAX_SLOTS = 500;
/** Marks an offer sent to Open Dental, so a retry looks first for what it may have made. */
const TRIED_MS = 24 * 3600_000;
const NOTE_LEAD = "Booked online through BizPlug";
const CUSTOMER_KEY = /^[A-Za-z0-9]{8,64}$/;

type Slot = { at: number; end: number; date: string; local_time: string; provs: number[]; ops: Map<number, number> };

/** A Pattern's length: one character per 5 minutes ("/XX/" is 20 minutes); null when it is not one. */
export function patternMinutes(p: string): number | null {
  if (!/^[X/]{1,144}$/i.test(p)) return null;
  const m = p.length * 5;
  return m >= 5 && m <= 720 ? m : null;
}

const two = (n: number) => String(n).padStart(2, "0");
/** An instant as Open Dental writes a local date-time. */
const odTime = (ms: number, tz: string) => {
  const p = localParts(ms, tz);
  return `${p.date} ${two(Math.floor(p.minutes / 60))}:${two(p.minutes % 60)}:00`;
};
/** A local Open Dental date-time as an instant; NaN for a time the clocks skipped. */
export function instantOf(local: string, tz: string): number {
  const m = LOCAL.exec(local);
  if (!m) return NaN;
  const minutes = Number(m[2]) * 60 + Number(m[3]);
  const at = zonedToUtc(m[1], minutes, tz);
  const back = localParts(at, tz);
  return back.date === m[1] && back.minutes === minutes ? at : NaN;
}

/** "Ana Maria Silva": first names "Ana Maria", last name "Silva". One word is both. */
export function splitName(name: string): { FName: string; LName: string } {
  const words = name.trim().split(/\s+/);
  const LName = words.pop() as string;
  return { FName: words.length ? words.join(" ") : LName, LName };
}

const providerName = (p: OdProvider) => plain(p.PreferredName || [p.FName, p.LName].filter(Boolean).join(" ") || p.Abbr, 80) || `Provider ${p.ProvNum}`;

export function createOpenDental(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const client = (key: string) => new OpenDentalClient(cfg.api, cfg.developerKey, key, kit.fetch);
  const cache = new Map<string, { at: number; types?: OdAppointmentType[]; providers?: OdProvider[] }>();

  function cached<K extends "types" | "providers">(conn: Connected, k: K, load: () => Promise<NonNullable<{ types: OdAppointmentType[]; providers: OdProvider[] }[K]>>) {
    return async () => {
      let hit = cache.get(conn.id);
      if (hit && (now() - hit.at >= CACHE_MS || now() < hit.at)) (cache.delete(conn.id), (hit = undefined));
      if (hit?.[k]) return hit[k]!;
      const value = await load();
      if (!hit) {
        if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
        hit = { at: now() };
        cache.set(conn.id, hit);
      }
      hit[k] = value as never;
      return value;
    };
  }

  /** The appointment types a connection offers: not hidden, a length in their Pattern, among the chosen ones. */
  const typesOf = async (conn: Connected) =>
    (await cached(conn, "types", () => client(conn.customerKey).appointmentTypes())()).filter((t) => !t.IsHidden && patternMinutes(t.Pattern) !== null && (!conn.types || conn.types.includes(t.AppointmentTypeNum)));
  /** The providers a connection offers: active, visible people, among the chosen ones. */
  const staffOf = async (conn: Connected) =>
    (await cached(conn, "providers", () => client(conn.customerKey).providers())()).filter((p) => !p.IsHidden && !p.IsNotPerson && (p.ProvStatus === "" || p.ProvStatus === "Active") && (!conn.providers || conn.providers.includes(p.ProvNum)));

  async function typeOf(conn: Connected, service: string): Promise<OdAppointmentType & { minutes: number }> {
    const t = (await typesOf(conn)).find((x) => String(x.AppointmentTypeNum) === service);
    if (!t) throw new AdapterError("not_found", "No such service on this connection.");
    return { ...t, minutes: patternMinutes(t.Pattern)! };
  }

  /** A staff id the connection offers, as a ProvNum; null when it is not one. */
  async function providerOf(conn: Connected, staff?: string): Promise<OdProvider | null | undefined> {
    if (!staff) return undefined;
    return (await staffOf(conn)).find((p) => String(p.ProvNum) === staff) ?? null;
  }

  const serviceOf = (conn: Connected, t: OdAppointmentType) => ({
    id: String(t.AppointmentTypeNum),
    name: plain(t.AppointmentTypeName, 120) || `Appointment type ${t.AppointmentTypeNum}`,
    duration_minutes: patternMinutes(t.Pattern)!,
    // Open Dental prices procedures by fee schedule and insurance, not appointment types: no exact price to state.
    price: null,
    bookable_online: true,
    methods: [conn.method],
  });

  /**
   * The open start times from the start of local day `from` to the end of local day `to`, read in `tz`: Open Dental's
   * open periods (local to the practice) cut into times `minutes` long. Each start is read again as an instant.
   */
  async function slotsOf(conn: Connected, minutes: number, from: string, to: string, tz: string, prov?: OdProvider): Promise<Slot[]> {
    const start = localDay(from, tz).start;
    const end = localDay(to, tz).end;
    const office = conn.timeZone;
    const periods = await client(conn.customerKey).slots({ dateStart: localParts(start, office).date, dateEnd: localParts(end - 1, office).date, lengthMinutes: minutes, ...(prov ? { ProvNum: prov.ProvNum } : {}) });
    const allowed = new Set((await staffOf(conn)).map((p) => p.ProvNum));
    const byStart = new Map<number, Slot>();
    const length = minutes * 60_000;
    for (const s of periods) {
      if (prov ? s.ProvNum !== prov.ProvNum : conn.providers && !allowed.has(s.ProvNum)) continue;
      const open = instantOf(s.DateTimeStart, office);
      const close = instantOf(s.DateTimeEnd, office);
      if (Number.isNaN(open) || Number.isNaN(close)) continue;
      for (let at = open; at + length <= close; at += length) {
        if (at < start || at >= end || at < now()) continue;
        const p = localParts(at, tz);
        const slot = byStart.get(at) ?? { at, end: at + length, date: p.date, local_time: hhmm(p.minutes), provs: [], ops: new Map() };
        if (!slot.ops.has(s.ProvNum)) (slot.provs.push(s.ProvNum), slot.ops.set(s.ProvNum, s.OpNum));
        byStart.set(at, slot);
      }
    }
    return [...byStart.values()].sort((a, b) => a.at - b.at);
  }

  async function status(conn: Connected) {
    await client(conn.customerKey).preference("PracticeTitle");
    const types = await typesOf(conn);
    return json(200, { ok: true, label: cap(`Open Dental: ${conn.name} (${types.length} appointment types)`, 120), services: types.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    return json(200, { id: `od-${createHash("sha256").update(conn.customerKey).digest("hex").slice(0, 16)}`, name: conn.name, timezone: conn.timeZone, methods: [conn.method] });
  }

  const services = async (conn: Connected) => json(200, { services: (await typesOf(conn)).slice(0, 200).map((t) => serviceOf(conn, t)) });

  const staff = async (conn: Connected) => json(200, { staff: (await staffOf(conn)).slice(0, 100).map((p) => ({ id: String(p.ProvNum), name: providerName(p) })) });

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const t = await typeOf(conn, a.service);
    const prov = await providerOf(conn, a.staff);
    if (prov === null) throw bad("staff is not one of /v1/staff.");
    if (a.duration && a.duration !== t.minutes) throw bad("duration is not one of the service's durations.");
    const tz = a.timezone ?? conn.timeZone;
    const slots = await slotsOf(conn, t.minutes, a.from, a.to, tz, prov);
    return json(200, {
      service: a.service,
      from: a.from,
      to: a.to,
      timezone: tz,
      duration_minutes: t.minutes,
      slots: slots.slice(0, MAX_SLOTS).map((s) => ({ start: isoSeconds(s.at), end: isoSeconds(s.end), date: s.date, local_time: s.local_time, staff_ids: s.provs.map(String), methods: [conn.method] })),
      more: slots.length > MAX_SLOTS,
    });
  }

  /** The time asked for, if it is open now, and up to three open times of the same service nearest to it. */
  async function find(conn: Connected, minutes: number, r: ApptRequest, prov?: OdProvider) {
    const day = localParts(Date.parse(r.start), conn.timeZone).date;
    const slots = await slotsOf(conn, minutes, day, addDays(day, 1), conn.timeZone, prov);
    const target = Date.parse(r.start);
    const alternatives = slots
      .filter((s) => s.at !== target)
      .sort((x, y) => Math.abs(x.at - target) - Math.abs(y.at - target))
      .slice(0, 3)
      .map((s) => ({ start: isoSeconds(s.at), date: s.date, local_time: s.local_time }));
    return { hit: slots.find((s) => s.at === target), alternatives };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readApptRequest(body, now());
    const t = await typeOf(conn, r.service);
    const prov = await providerOf(conn, r.staff);
    if (prov === null) return json(200, { state: "unavailable", reason: "unknown_staff" });
    if (r.duration && r.duration !== t.minutes) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const { hit, alternatives } = await find(conn, t.minutes, r, prov);
    if (!hit) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: {
        service: { id: String(t.AppointmentTypeNum), name: plain(t.AppointmentTypeName, 120) || `Appointment type ${t.AppointmentTypeNum}` },
        ...(prov ? { staff: { id: String(prov.ProvNum), name: providerName(prov) } } : {}),
        start: isoSeconds(hit.at),
        end: isoSeconds(hit.end),
        date: hit.date,
        local_time: hit.local_time,
        timezone: conn.timeZone,
        duration_minutes: t.minutes,
      },
      price: null,
      booking: { methods: [conn.method] },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  const lengthOf = (a: OdAppointment, fallback = 20) => (patternMinutes(a.Pattern) ?? fallback) * 60_000;
  const answerOf = (conn: Connected, a: OdAppointment) => {
    const at = instantOf(a.AptDateTime, conn.timeZone);
    if (Number.isNaN(at)) throw new AdapterError("upstream_unavailable", "Open Dental's appointment time could not be read.");
    return { state: stateOf(conn, a), id: kit.refs.mint(conn, "appt", [String(a.AptNum)]), start: isoSeconds(at), end: isoSeconds(at + lengthOf(a)) };
  };

  /** The patient the appointment is for: one with exactly this name and email, or a new one. */
  async function patientFor(conn: Connected, customer: { name: string; email: string; phone?: string }): Promise<{ PatNum: number; isNew: boolean }> {
    const c = client(conn.customerKey);
    const { FName, LName } = splitName(customer.name);
    const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    const found = (await c.findPatients(LName, FName, customer.email)).filter((p: OdPatient) => same(p.LName, LName) && same(p.FName, FName) && same(p.Email, customer.email));
    if (found.length === 1) return { PatNum: found[0].PatNum, isNew: false };
    const PatNum = await c.createPatient({ LName, FName, Email: customer.email, ...(customer.phone ? { WirelessPhone: customer.phone } : {}) });
    return { PatNum, isNew: true };
  }

  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const t = await typeOf(conn, r.service);
    const prov = await providerOf(conn, r.staff);
    if (prov === null) throw bad("staff is not one of /v1/staff.");
    const customer = readApptCustomer(body);
    const note = readNote(body.note, 500);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const c = client(conn.customerKey);
        const tried = `tried:${key}`;
        let patient: { PatNum: number; isNew: boolean } | undefined;
        // An earlier attempt sent this offer and lost the answer: what it made carries the offer's key in its note.
        if (await kit.store.get(tried)) {
          patient = await patientFor(conn, customer);
          const date = localParts(Date.parse(r.start), conn.timeZone).date;
          const earlier = (await c.appointmentsOf(patient.PatNum, date)).find((a) => a.Note.includes(`(ref ${key})`));
          if (earlier) return answerOf(conn, earlier);
        }
        // Open Dental does not refuse an appointment over another one: the time is read again first.
        const { hit } = await find(conn, t.minutes, r, prov);
        if (!hit) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
        patient ??= await patientFor(conn, customer);
        const ProvNum = prov ? prov.ProvNum : hit.provs[0];
        await kit.store.set(tried, "1", TRIED_MS);
        let made: OdAppointment;
        try {
          made = await c.createAppointment({
            PatNum: patient.PatNum,
            Op: hit.ops.get(ProvNum),
            AptDateTime: odTime(hit.at, conn.timeZone),
            ProvNum,
            AppointmentTypeNum: t.AppointmentTypeNum,
            IsNewPatient: patient.isNew ? "true" : "false",
            Note: cap([`${NOTE_LEAD} (ref ${key}).`, customer.phone && !patient.isNew ? `Phone: ${customer.phone}.` : "", note ? `Customer's note: ${note}` : ""].filter(Boolean).join(" "), 1000),
          });
        } catch (e) {
          if (e instanceof OdRefused) throw bad(`Open Dental refused the appointment (${e.status}).`);
          throw e;
        }
        return answerOf(conn, made);
      },
    });
    return json(200, answer);
  }

  /** Open Dental's appointment as appt/1's state (README: states). */
  function stateOf(conn: Connected, a: OdAppointment): string {
    if (a.AptStatus === "Scheduled") return conn.method === "instant" || (conn.confirmedDef !== undefined && a.Confirmed === conn.confirmedDef) ? "confirmed" : "requested";
    if (a.AptStatus === "Complete") return "completed";
    // Broken, on the Unscheduled List, turned into a note or a plan: no longer on the schedule.
    return "cancelled";
  }

  async function appointmentOf(conn: Connected, id: string): Promise<OdAppointment | null> {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    try {
      return await client(conn.customerKey).appointment(Number(parts[0]));
    } catch (e) {
      if (e instanceof OdRefused && e.status === 404) return null;
      throw e;
    }
  }

  async function appointmentState(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    if (!a) return json(200, { id, state: "cancelled" });
    const at = instantOf(a.AptDateTime, conn.timeZone);
    if (Number.isNaN(at)) return json(200, { id, state: stateOf(conn, a) });
    const p = localParts(at, conn.timeZone);
    return json(200, {
      id,
      state: stateOf(conn, a),
      ...(a.AppointmentTypeNum > 0 ? { service: String(a.AppointmentTypeNum) } : {}),
      start: isoSeconds(at),
      end: isoSeconds(at + lengthOf(a)),
      date: p.date,
      local_time: hhmm(p.minutes),
      timezone: conn.timeZone,
    });
  }

  async function cancel(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    if (!a || stateOf(conn, a) === "cancelled") return json(200, { state: "cancelled" });
    if (a.AptStatus !== "Scheduled" || instantOf(a.AptDateTime, conn.timeZone) <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the practice.");
    try {
      await client(conn.customerKey).breakAppointment(a.AptNum);
    } catch (e) {
      if (e instanceof OdRefused) throw new AdapterError("unavailable", `Open Dental did not cancel it (${e.status}); contact the practice.`);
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
    if (!methods.some((m) => m === "instant" || m === "host_confirms")) throw bad("This offer cannot move an appointment.");
    const t = await typeOf(conn, r.service);
    const prov = await providerOf(conn, r.staff);
    if (prov === null) throw bad("staff is not one of /v1/staff.");
    const answer = await placeOnce(kit.store, {
      key,
      method: `reschedule:${parts[0]}`,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const c = client(conn.customerKey);
        const current = await appointmentOf(conn, id);
        const target = odTime(Date.parse(r.start), conn.timeZone);
        // An earlier attempt with this offer moved it and lost the answer: it is already there.
        if (current && current.AptStatus === "Scheduled" && current.AptDateTime === target && (await kit.store.get(`tried:${key}`))) return { ...answerOf(conn, current), previous_id: id };
        if (!current || current.AptStatus !== "Scheduled" || instantOf(current.AptDateTime, conn.timeZone) <= now()) throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        if (String(current.AppointmentTypeNum) !== String(t.AppointmentTypeNum)) throw bad("The offer is for another service than this appointment's.");
        const { hit } = await find(conn, t.minutes, r, prov);
        if (!hit) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
        const ProvNum = prov ? prov.ProvNum : hit.provs[0];
        await kit.store.set(`tried:${key}`, "1", TRIED_MS);
        try {
          await c.update(current.AptNum, { AptDateTime: target, Op: hit.ops.get(ProvNum), ProvNum });
        } catch (e) {
          if (e instanceof OdRefused) throw new AdapterError("unavailable", `Open Dental did not move it (${e.status}); ask for another time.`);
          throw e;
        }
        return { ...answerOf(conn, await c.appointment(current.AptNum)), previous_id: id };
      },
    });
    return json(200, answer);
  }

  const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
  const numbers = (v: string, field: string) => {
    const list = v.split(/[\s,]+/).filter(Boolean);
    if (list.length > 50 || list.some((x) => !/^\d{1,9}$/.test(x))) throw bad(`${field} must be numbers, separated by commas.`);
    return list.length ? list.map(Number) : undefined;
  };

  async function connect(body: Record<string, unknown>) {
    const f = body.fields as Record<string, unknown> | undefined;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
    const customerKey = text(f, "customer_key");
    if (!CUSTOMER_KEY.test(customerKey)) throw bad("An Open Dental customer key is required: letters and digits, as your developer gave it.");
    const timeZone = text(f, "time_zone");
    if (!validZone(timeZone)) throw bad("time_zone is required: the practice's time zone, such as America/Chicago.");
    const booking = text(f, "booking") || "request";
    if (booking !== "request" && booking !== "instant") throw bad("booking must be request or instant.");
    const confirmed = text(f, "confirmed_status");
    if (confirmed.length > 60) throw bad("confirmed_status is at most 60 characters.");
    const types = numbers(text(f, "appointment_types"), "appointment_types");
    const providers = numbers(text(f, "providers"), "providers");
    const c = client(customerKey);
    let title: string | null;
    try {
      title = await c.preference("PracticeTitle");
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Open Dental refused this customer key, or the API is not enabled in Open Dental (Setup > Advanced Setup > API).");
      if (e instanceof OdRefused) throw bad(`Open Dental did not answer for this practice (${e.status}): is its eConnector running?`);
      throw e;
    }
    let confirmedDef: number | undefined;
    if (confirmed) {
      const d = (await c.confirmationStatuses()).find((x) => !x.IsHidden && x.ItemName.trim().toLowerCase() === confirmed.toLowerCase());
      if (!d) throw bad("confirmed_status is not one of the practice's appointment confirmation statuses.");
      confirmedDef = d.DefNum;
    }
    const conn: Connected = {
      id: kit.tokens.newId(),
      customerKey,
      timeZone,
      name: plain(title ?? "", 80) || "Open Dental practice",
      method: booking === "instant" ? "instant" : "host_confirms",
      ...(confirmedDef !== undefined ? { confirmedDef } : {}),
      ...(types ? { types } : {}),
      ...(providers ? { providers } : {}),
    };
    const all = await typesOf(conn);
    if (types && all.length !== types.length) throw bad("appointment_types names an appointment type this practice does not have, or a hidden one, or one without a length.");
    if (!all.length) throw bad("This practice has no appointment type that can be booked: add appointment types in Open Dental (with a time pattern), or make one visible.");
    if (providers && (await staffOf(conn)).length !== providers.length) throw bad("providers names a provider this practice does not have, or a hidden or inactive one.");
    cache.delete(conn.id);
    return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Open Dental: ${conn.name} (${all.length} appointment types)`, 120) });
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
    reschedule,
  });
  return { handle, cfg, kit, contract: "appt/1" };
}

/** The adapter as a server runs it. */
export const opendental: AdapterModule = { id: "opendental", create: (env, deps) => createOpenDental(env, deps), needs: { env: ["OPENDENTAL_DEVELOPER_KEY"] } };
