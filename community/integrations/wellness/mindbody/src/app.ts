/**
 * The appt/1 adapter for Mindbody (DRAFT contract: ../../kit/contracts/appt-1.md).
 *
 *   services      GET site/sessiontypes?request.onlineOnly=true: the appointment session types clients book online
 *   staff         GET staff/staff?request.filters=AppointmentInstructor at the connection's location
 *   location      GET site/sites (name, time zone, country) and GET site/locations (the connection's location)
 *   availability  GET appointment/bookableitems (staff availabilities) and GET appointment/activesessiontimes (the start
 *                 times the business allows): every start inside a window where the whole session fits
 *   quote         the same, for the day of the time asked: a signed offer when it is open
 *   appointment   instant / host_confirms: the client found by email (GET client/clients) or added
 *                 (POST client/addclient), then POST appointment/addappointment with `PartnerExternalId` the offer's
 *                 key (and `IsRequest` when the business reviews requests)
 *   state         GET appointment/staffappointments?request.appointmentIds=..; cancel and reschedule
 *                 POST appointment/updateappointment
 *
 * Mindbody's date-times are the site's local times, without an offset: every one is read and written in the site's
 * time zone here. Nothing is stored but what the kit stores.
 */
import { AdapterError, addDays, bad, cap, contractOffers, createApptApp, createKit, hhmm, isoSeconds, json, localDay, localParts, placeOnce, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, readNote, unknownAppointment, type AdapterModule, type ApptRequest, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { connectSite, type Connection } from "./connection.ts";
import { MindbodyClient, MindbodyError, TokenCache, type MbAppointment, type MbClient, type MbSessionType, type MbStaff } from "./mindbody.ts";
import { addressOf, methodsOf, offered, openTimes, parseLocal, serviceOf, staffName, startMinutes, toLocal, type OpenTime } from "./services.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const TTL_MS = 60_000;
const MAX_CACHED = 2_000;
const MAX_SLOTS = 500;
/** Marks an offer sent to Mindbody, so a retry looks for what it may have made first. */
const TRIED_MS = 24 * 3600_000;
/** An appointment's state is looked for from the day before it was made to this many days after today. */
const STATE_DAYS = 200;

const iso = (ms: number) => isoSeconds(ms);

/** Mindbody's appointment Status as appt/1's state (README: states). */
export function stateOf(a: MbAppointment | null): string {
  if (!a) return "cancelled";
  switch (a.Status) {
    case "Requested":
      return "requested";
    case "Completed":
      return "completed";
    case "NoShow":
      return "no_show";
    case "Cancelled":
    case "LateCancelled":
      return "cancelled";
    default:
      // Booked, Confirmed, Arrived (and None): the appointment stands.
      return "confirmed";
  }
}

/** "Ana Maria Silva" as Mindbody's required FirstName and LastName; one word is not enough. */
function namesOf(name: string): { FirstName: string; LastName: string } {
  const words = name.trim().split(/\s+/);
  if (words.length < 2) throw bad("customer.name must be a first and a last name: Mindbody requires both for a new client.");
  return { FirstName: words.slice(0, -1).join(" ").slice(0, 100), LastName: words[words.length - 1].slice(0, 100) };
}

export function createMindbody(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const tokens = new TokenCache();
  const cache = new Map<string, { at: number; types: MbSessionType[]; staff?: MbStaff[]; starts?: Set<number> }>();
  const client = (conn: Connection) => new MindbodyClient({ api: cfg.api, apiKey: cfg.apiKey, siteId: conn.siteId, login: { username: conn.username, password: conn.password }, fetch: kit.fetch, tokens, now });

  function cached(conn: Connected) {
    const hit = cache.get(conn.id);
    return hit && now() - hit.at < TTL_MS && now() >= hit.at ? hit : null;
  }
  /** The site's session types, read again when older than a minute. */
  async function typesOf(conn: Connected): Promise<MbSessionType[]> {
    const hit = cached(conn);
    if (hit) return hit.types;
    const types = await client(conn).sessionTypes();
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), types });
    return types;
  }
  const servicesOf = async (conn: Connected) => offered(await typesOf(conn), conn.only);
  async function staffOf(conn: Connected): Promise<MbStaff[]> {
    await typesOf(conn);
    const hit = cache.get(conn.id)!;
    hit.staff ??= await client(conn).staff(conn.locationId);
    return hit.staff;
  }
  async function startsOf(conn: Connected, t: MbSessionType): Promise<Set<number>> {
    // Read for every session type the business offers at once would be many calls; one per type, cached with the types.
    const key = `${conn.id}:${t.Id}`;
    const hit = starts.get(key);
    if (hit && now() - hit.at < TTL_MS && now() >= hit.at) return hit.set;
    const set = startMinutes(await client(conn).activeSessionTimes(t.Id));
    if (starts.size >= MAX_CACHED) starts.delete(starts.keys().next().value!);
    starts.set(key, { at: now(), set });
    return set;
  }
  const starts = new Map<string, { at: number; set: Set<number> }>();

  async function sessionType(conn: Connected, service: string): Promise<MbSessionType> {
    const t = (await servicesOf(conn)).find((x) => String(x.Id) === service);
    if (!t) throw new AdapterError("not_found", "No such service on this connection.");
    return t;
  }

  /** The open times of a session type from the start of local day `from` to the end of local day `to`, read in `timeZone`. */
  async function timesOf(conn: Connected, t: MbSessionType, from: string, to: string, timeZone: string, staff?: string, except?: number): Promise<OpenTime[]> {
    const start = localDay(from, timeZone).start;
    const end = localDay(to, timeZone).end;
    const c = client(conn);
    const [items, allowed] = await Promise.all([
      c.bookableItems({ sessionTypeId: t.Id, locationId: conn.locationId, start: toLocal(start, conn.timeZone), end: toLocal(end - 1000, conn.timeZone), ...(staff ? { staffId: staff } : {}), ...(except ? { appointmentId: except } : {}) }),
      startsOf(conn, t),
    ]);
    return openTimes({ items: staff ? items.filter((a) => String(a.Staff?.Id) === staff) : items, type: t, location: conn.locationId, siteZone: conn.timeZone, timeZone, from: start, to: end, now: now(), starts: allowed, methods: methodsOf(conn.requests) });
  }

  async function knownStaff(conn: Connected, id: string) {
    return (await staffOf(conn)).find((s) => String(s.Id) === id);
  }

  async function status(conn: Connected) {
    const services = await servicesOf(conn);
    return json(200, { ok: true, label: cap(`Mindbody: ${conn.name} (${services.length} session types)`, 120), services: services.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const c = client(conn);
    const [site, locations] = await Promise.all([c.site(), c.locations()]);
    const l = locations.find((x) => x.Id === conn.locationId);
    if (!l) throw new AdapterError("unauthorized", "This Mindbody location is gone; connect again with another.");
    const address = addressOf(l, typeof site?.CountryCode === "string" ? site.CountryCode.toUpperCase() : undefined);
    const phone = typeof l.Phone === "string" && /^[+0-9 ().-]{5,30}$/.test(l.Phone.trim()) ? l.Phone.trim() : "";
    return json(200, {
      id: String(l.Id),
      name: cap(((l.Name && site?.Name && l.Name !== site.Name ? `${site.Name}, ${l.Name}` : l.Name || site?.Name) || conn.name).trim(), 120),
      timezone: conn.timeZone,
      ...(address ? { address } : {}),
      ...(phone ? { phone } : {}),
      methods: methodsOf(conn.requests),
    });
  }

  const services = async (conn: Connected) => json(200, { services: (await servicesOf(conn)).slice(0, 200).map((t) => serviceOf(t, conn.requests)) });

  const staff = async (conn: Connected) => json(200, { staff: (await staffOf(conn)).slice(0, 100).map((s) => ({ id: String(s.Id), name: staffName(s) })) });

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const t = await sessionType(conn, a.service);
    if (a.duration && a.duration !== t.DefaultTimeLength) throw bad("duration is not one of the service's durations.");
    if (a.staff && !(await knownStaff(conn, a.staff))) throw bad("staff is not one from /v1/staff.");
    const timeZone = a.timezone ?? conn.timeZone;
    const times = await timesOf(conn, t, a.from, a.to, timeZone, a.staff);
    return json(200, { service: a.service, from: a.from, to: a.to, timezone: timeZone, duration_minutes: t.DefaultTimeLength, slots: times.slice(0, MAX_SLOTS).map((x) => x.slot), more: times.length > MAX_SLOTS });
  }

  /** The time asked for, if it is open now, and up to three open times of the same service nearest to it. */
  async function find(conn: Connected, t: MbSessionType, r: ApptRequest, except?: number) {
    const day = localParts(Date.parse(r.start), conn.timeZone).date;
    const times = await timesOf(conn, t, day, addDays(day, 2), conn.timeZone, r.staff, except);
    const at = Date.parse(r.start);
    const hit = times.find((x) => x.at === at);
    const alternatives = times
      .filter((x) => x.at !== at)
      .sort((x, y) => Math.abs(x.at - at) - Math.abs(y.at - at))
      .filter((x, i, all) => all.findIndex((y) => y.at === x.at) === i)
      .slice(0, 3)
      .map((x) => ({ start: x.slot.start, date: x.slot.date, local_time: x.slot.local_time }));
    return { hit, alternatives };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readApptRequest(body, now());
    const t = await sessionType(conn, r.service);
    if (r.staff && !(await knownStaff(conn, r.staff))) return json(200, { state: "unavailable", reason: "unknown_staff" });
    if (r.duration && r.duration !== t.DefaultTimeLength) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const { hit, alternatives } = await find(conn, t, r);
    if (!hit) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    const who = r.staff ? hit.staff.find((s) => s.id === r.staff) : hit.staff.find((s) => s.name !== null);
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: {
        service: { id: String(t.Id), name: serviceOf(t, conn.requests).name },
        ...(who && who.name ? { staff: { id: who.id, name: who.name } } : {}),
        start: hit.slot.start,
        end: hit.slot.end,
        date: localParts(hit.at, conn.timeZone).date,
        local_time: hhmm(localParts(hit.at, conn.timeZone).minutes),
        timezone: conn.timeZone,
        duration_minutes: hit.length / 60_000,
      },
      price: null,
      booking: { methods: hit.slot.methods },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  /** The staff member to book with: the one asked for, else the one offered when still free, else anyone free then. */
  function staffFor(hit: OpenTime, r: ApptRequest, preferred?: string): string | null {
    if (r.staff) return hit.staff.some((s) => s.id === r.staff) ? r.staff : null;
    if (preferred && hit.staff.some((s) => s.id === preferred)) return preferred;
    return hit.staff[0]?.id ?? null;
  }

  const answerOf = (conn: Connected, a: MbAppointment, ref?: string) => {
    const start = parseLocal(a.StartDateTime, conn.timeZone);
    const end = parseLocal(a.EndDateTime, conn.timeZone);
    if (Number.isNaN(start) || Number.isNaN(end)) throw new AdapterError("upstream_unavailable", "Mindbody's appointment had no times in the documented form.");
    return { state: a.Status === "Requested" ? "requested" : "confirmed", id: ref ?? kit.refs.mint(conn, "appt", [String(a.Id), localParts(start, conn.timeZone).date]), start: iso(start), end: iso(end) };
  };

  /** The client with this email at the site, or a new one. */
  async function clientFor(conn: Connected, customer: { name: string; email: string; phone?: string }): Promise<string> {
    const c = client(conn);
    const email = customer.email.toLowerCase();
    const found = (await c.clients(customer.email)).find((x: MbClient) => typeof x?.Email === "string" && x.Email.toLowerCase() === email && typeof x.Id === "string" && x.Id);
    if (found) return found.Id as string;
    let made: MbClient | null;
    try {
      made = await c.addClient({ ...namesOf(customer.name), Email: customer.email, ...(customer.phone ? { MobilePhone: customer.phone } : {}) });
    } catch (e) {
      if (e instanceof MindbodyError) throw bad(`Mindbody did not accept the customer as a new client (${e.status} ${e.code}): the business may require more details; the customer contacts the business.`);
      throw e;
    }
    if (!made || typeof made.Id !== "string" || !made.Id) throw new AdapterError("upstream_unavailable", "Mindbody's new client had no id.");
    return made.Id;
  }

  /** The appointments an earlier attempt with this offer made, found by the PartnerExternalId it carries. */
  async function madeBefore(conn: Connected, clientId: string, r: ApptRequest, key: string): Promise<MbAppointment | undefined> {
    const day = localParts(Date.parse(r.start), conn.timeZone).date;
    const list = await client(conn).staffAppointments({ "request.clientId": clientId, "request.startDate": `${day}T00:00:00`, "request.endDate": `${day}T23:59:59` });
    return list.find((a) => a.PartnerExternalId === key);
  }

  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const customer = readApptCustomer(body);
    namesOf(customer.name);
    const note = readNote(body.note, 500);
    const t = await sessionType(conn, r.service);
    const offered = (offer.appointment as { staff?: { id?: string } } | undefined)?.staff?.id;
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const c = client(conn);
        const clientId = await clientFor(conn, customer);
        const tried = `tried:${key}`;
        // An earlier attempt sent this offer and lost Mindbody's answer: what it made carries the offer's key.
        if (await kit.store.get(tried)) {
          const earlier = await madeBefore(conn, clientId, r, key);
          if (earlier) return answerOf(conn, earlier);
        }
        // Booking with a staff login can double-book a staff member: the time is checked to be open first.
        const { hit } = await find(conn, t, r);
        const staffId = hit && staffFor(hit, r, offered);
        if (!hit || !staffId) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
        await kit.store.set(tried, "1", TRIED_MS);
        let made: MbAppointment | null;
        try {
          made = await c.addAppointment({
            ClientId: clientId,
            LocationId: conn.locationId,
            SessionTypeId: t.Id,
            StaffId: Number(staffId),
            StartDateTime: toLocal(hit.at, conn.timeZone),
            EndDateTime: toLocal(hit.at + hit.length, conn.timeZone),
            StaffRequested: !!r.staff,
            ApplyPayment: false,
            SendEmail: true,
            ...(note ? { Notes: note } : {}),
            ...(conn.requests ? { IsRequest: true } : {}),
            PartnerExternalId: key,
          });
        } catch (err) {
          if (err instanceof MindbodyError) {
            const again = await find(conn, t, r).catch(() => ({ hit: undefined }));
            if (!again.hit) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
            throw bad(`Mindbody refused the appointment (${err.status} ${err.code}).`);
          }
          throw err;
        }
        if (!made || typeof made.Id !== "number") throw new AdapterError("upstream_unavailable", "Mindbody's answer to the appointment had no id.");
        return answerOf(conn, made);
      },
    });
    return json(200, answer);
  }

  /** The Mindbody appointment behind an appointment id; one Mindbody no longer lists reads as cancelled. */
  async function appointmentOf(conn: Connected, id: string): Promise<MbAppointment | null> {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    const today = localParts(now(), conn.timeZone).date;
    const from = addDays(parts[1] < today ? parts[1] : today, -1);
    const list = await client(conn).staffAppointments({ "request.appointmentIds": parts[0], "request.startDate": `${from}T00:00:00`, "request.endDate": `${addDays(today, STATE_DAYS)}T23:59:59` });
    return list.find((a) => String(a.Id) === parts[0]) ?? null;
  }

  async function appointmentState(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    const state = stateOf(a);
    const start = a ? parseLocal(a.StartDateTime, conn.timeZone) : NaN;
    const end = a ? parseLocal(a.EndDateTime, conn.timeZone) : NaN;
    if (!a || Number.isNaN(start) || Number.isNaN(end)) return json(200, { id, state });
    const p = localParts(start, conn.timeZone);
    return json(200, { id, state, ...(typeof a.SessionTypeId === "number" ? { service: String(a.SessionTypeId) } : {}), start: iso(start), end: iso(end), date: p.date, local_time: hhmm(p.minutes), timezone: conn.timeZone });
  }

  async function cancel(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    const state = stateOf(a);
    if (!a || state === "cancelled") return json(200, { state: "cancelled" });
    if (state === "completed" || state === "no_show" || parseLocal(a.StartDateTime, conn.timeZone) <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
    try {
      await client(conn).updateAppointment({ AppointmentId: a.Id, Execute: "cancel", SendEmail: true });
    } catch (e) {
      if (e instanceof MindbodyError) throw new AdapterError("unavailable", `Mindbody did not cancel it (${e.status}); contact the business.`);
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
    const t = await sessionType(conn, r.service);
    const offeredStaff = (offer.appointment as { staff?: { id?: string } } | undefined)?.staff?.id;
    const answer = await placeOnce(kit.store, {
      key,
      method: `reschedule:${parts[0]}`,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const current = await appointmentOf(conn, id);
        // An earlier attempt with this offer moved it and lost the answer: it is already at the new time.
        if (current && (await kit.store.get(`tried:${key}`)) && parseLocal(current.StartDateTime, conn.timeZone) === Date.parse(r.start)) return { ...answerOf(conn, current, id), previous_id: id };
        const state = stateOf(current);
        if (!current || (state !== "confirmed" && state !== "requested")) throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        if (String(current.SessionTypeId) !== String(t.Id)) throw bad("The offer is for another service than this appointment's.");
        if (parseLocal(current.StartDateTime, conn.timeZone) <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
        // The appointment's own time does not count as taken (BookableItems' request.appointmentId).
        const { hit } = await find(conn, t, r, current.Id);
        const staffId = hit && staffFor(hit, r, offeredStaff ?? (typeof current.StaffId === "number" ? String(current.StaffId) : undefined));
        if (!hit || !staffId) throw new AdapterError("unavailable", "The new time was taken since the offer; ask for another.");
        await kit.store.set(`tried:${key}`, "1", TRIED_MS);
        let moved: MbAppointment | null;
        try {
          moved = await client(conn).updateAppointment({ AppointmentId: current.Id, StartDateTime: toLocal(hit.at, conn.timeZone), EndDateTime: toLocal(hit.at + hit.length, conn.timeZone), StaffId: Number(staffId), SessionTypeId: t.Id, SendEmail: true });
        } catch (err) {
          if (err instanceof MindbodyError) throw new AdapterError("unavailable", `Mindbody did not move it (${err.status} ${err.code}); ask for another time.`);
          throw err;
        }
        if (!moved || typeof moved.Id !== "number") throw new AdapterError("upstream_unavailable", "Mindbody's answer to the move had no appointment.");
        // Mindbody moves the appointment itself: its id stays, so does BizPlug's.
        return { ...answerOf(conn, moved, id), previous_id: id };
      },
    });
    return json(200, answer);
  }

  const handle = createApptApp<Connection>(kit, {
    async connect(body) {
      const { conn: base, wanted } = await connectSite(body, { api: cfg.api, apiKey: cfg.apiKey, fetch: kit.fetch, tokens, now });
      const conn: Connected = { id: kit.tokens.newId(), ...base };
      const types = offered(await typesOf(conn));
      if (wanted.length && !wanted.every((w) => types.some((x) => x.Id === w))) throw bad("session_types names a session type this site does not offer online for appointments.");
      const final: Connected = { ...conn, ...(wanted.length ? { only: wanted } : {}) };
      const count = offered(types, final.only).length;
      if (!count) throw bad("This Mindbody site has no appointment session type bookable online: make one bookable online in Mindbody.");
      cache.delete(conn.id);
      return json(200, { connection_token: kit.tokens.issue(final), label: cap(`Mindbody: ${final.name} (${count} session types)`, 120) });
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
export const mindbody: AdapterModule = {
  id: "mindbody",
  // Served with others (server.mts), it is skipped with a log line while this is missing instead of stopping them all.
  needs: { env: ["MINDBODY_API_KEY"] },
  create: (env, deps) => createMindbody(env, deps) };
