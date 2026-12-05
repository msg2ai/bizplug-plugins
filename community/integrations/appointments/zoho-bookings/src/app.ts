/**
 * The appt/1 adapter for Zoho Bookings (DRAFT contract: ../../kit/contracts/appt-1.md).
 *
 *   services      GET services?workspace_id=: the workspace's one-to-one APPOINTMENT services (README: the mapping)
 *   staff         GET staffs?workspace_id=: the staff assigned to those services (capability `staff`)
 *   location      GET workspaces: the workspace's name and booking page; the time zone Zoho gives its times in
 *   availability  GET availableslots?service_id=&staff_id=&selected_date=: ONE date and ONE staff member per call, so a
 *                 range is asked day by day for each staff member, several at once, within BizPlug's 8 seconds
 *   quote         the same times, for the day of the time asked and the next: a signed offer when it is one of them;
 *                 the staff member who will give it is sealed in the offer
 *   appointment   instant: POST appointment (form-data) with `notes` carrying the offer's mark
 *   state         GET getappointment; cancel POST updateappointment action=cancel; reschedule POST rescheduleappointment
 *
 * Nothing is stored but what the kit stores: the connection is in its token, an offer in its signature, an
 * appointment in its id (the Zoho booking id, tagged for this connection), and the hour-long access token (sealed).
 */
import { AdapterError, bad, cap, contractOffers, createApptApp, createKit, hhmm, isoSeconds, json, localDay, localParts, placeOnce, plain, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, readNote, unknownAppointment, validZone, zonedToUtc, addDays, type AdapterModule, type ApptRequest, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { readFields, refreshTokenOf, type Connection } from "./connection.ts";
import { httpsUrl, minutesOf, notOnline, offered, priceOf, serviceOf, slotMinutes, staffEntry, staffOf, stateOf, timesOf, zohoDate, zohoDateTime } from "./services.ts";
import { token, ZohoClient, ZohoError, type DataCentre, type TokenSource, type ZohoAppointment, type ZohoService, type ZohoStaff } from "./zoho.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };
type Credentials = { dc: DataCentre; clientId: string; clientSecret: string; refreshToken: string };

const CACHE_TTL_MS = 60_000;
const MAX_CACHED = 2_000;
const MAX_SLOTS = 500;
/** Zoho answers one date for one staff member per call: at most this many calls for one availability answer... */
export const MAX_SLOT_CALLS = 28;
/** ...this many at once, each given this long, so the answer is in well before BizPlug's 8 seconds. */
const PARALLEL = 7;
const SLOT_TIMEOUT_MS = 2_500;
/** Without a staff member asked for, the first this many who give the service are asked. */
const MAX_STAFF = 7;
/** An access token is used until this long before Zoho says it ends (an hour). */
const ACCESS_MARGIN_MS = 5 * 60_000;
/** Marks a time an offer was sent to Zoho, so a retry looks for what it may have made first. */
const TRIED_MS = 24 * 3600_000;
const markOf = (key: string) => `BizPlug offer ${key}`;

type Slot = { start: string; end: string; date: string; local_time: string; staff_ids: string[]; methods: ["instant"] };
type Account = { at: number; services: ZohoService[]; staffs: ZohoStaff[] };

async function pool<T, R>(items: T[], n: number, f: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) {
      const k = next++;
      out[k] = await f(items[k]);
    }
  }));
  return out;
}

export function createZohoBookings(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const cache = new Map<string, Account>();
  const renewing = new Map<string, Promise<string>>();

  // ---------- access tokens ----------

  /** Where the access token of one Zoho client and refresh token is kept: a name only this adapter can make. */
  const accessName = (c: Credentials) => `access:${kit.secrets.name(c.dc, c.clientId, c.clientSecret, c.refreshToken)}`;
  const keepAccess = (c: Credentials, access: string, expiresIn: number) => kit.secrets.set(accessName(c), access, Math.max(60_000, expiresIn * 1000 - ACCESS_MARGIN_MS));

  /** The access token: the kept one, or a new one (one renewal at a time per refresh token: Zoho allows 10 in 10 minutes). */
  function tokensFor(c: Credentials): TokenSource {
    const name = accessName(c);
    return {
      async get(fresh = false) {
        if (!fresh) {
          const kept = await kit.secrets.get(name);
          if (kept) return kept;
        }
        const running = renewing.get(name);
        if (running) return running;
        const p = (async () => {
          const t = await token(kit.fetch, c.dc, { grant_type: "refresh_token", client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken });
          await keepAccess(c, t.access_token, t.expires_in);
          return t.access_token;
        })().finally(() => renewing.delete(name));
        renewing.set(name, p);
        return p;
      },
    };
  }
  const client = (c: Credentials) => new ZohoClient(c.dc, tokensFor(c), kit.fetch);

  // ---------- the account ----------

  /** The workspace's services and staff, read again when older than a minute. */
  async function accountOf(conn: Connected): Promise<Account> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < CACHE_TTL_MS && now() >= hit.at) return hit;
    const c = client(conn);
    const [services, staffs] = await Promise.all([c.services(conn.workspaceId), c.staffs(conn.workspaceId)]);
    const account = { at: now(), services, staffs };
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, account);
    return account;
  }
  const servicesOf = async (conn: Connected) => offered((await accountOf(conn)).services, conn.only);

  async function serviceAt(conn: Connected, id: string): Promise<{ service: ZohoService; staffs: ZohoStaff[] }> {
    const a = await accountOf(conn);
    const service = offered(a.services, conn.only).find((s) => s.id === id);
    if (!service) throw new AdapterError("not_found", "No such service on this connection.");
    return { service, staffs: a.staffs };
  }
  const lengthOf = (s: ZohoService) => minutesOf(s.duration) ?? 0;

  /**
   * The open times of a service from the start of local day `from` to the end of local day `to`, read in `timeZone`,
   * for these staff members. Zoho is asked for each business day those instants touch and each staff member; each time
   * is read in the time zone Zoho names in its answer. `more` when the calls allowed did not reach the last day.
   */
  async function slotsOf(conn: Connected, s: ZohoService, from: string, to: string, timeZone: string, staff: string[]): Promise<{ slots: Slot[]; more: boolean }> {
    const start = localDay(from, timeZone).start;
    let end = localDay(to, timeZone).end;
    const dates: string[] = [];
    for (let d = localParts(start, conn.timeZone).date, last = localParts(end - 1, conn.timeZone).date; d <= last; d = addDays(d, 1)) dates.push(d);
    const allowed = Math.max(1, Math.floor(MAX_SLOT_CALLS / Math.max(1, staff.length)));
    const more = dates.length > allowed;
    if (more) {
      dates.length = allowed;
      end = Math.min(end, localDay(dates[dates.length - 1], conn.timeZone).end);
    }
    const c = client(conn);
    const asks = dates.flatMap((date) => staff.map((id) => ({ date, id })));
    const answers = await pool(asks, PARALLEL, async (q) => {
      try {
        return { ...q, ...(await c.slots(s.id, q.id, zohoDate(q.date), SLOT_TIMEOUT_MS)) };
      } catch (e) {
        // Zoho refusing one staff member's day (not assigned any more, on leave) is a day without times for them.
        if (e instanceof ZohoError) return { ...q, times: [] as string[], timeZone: null };
        throw e;
      }
    });
    const length = lengthOf(s) * 60_000;
    const found = new Map<number, Set<string>>();
    for (const a of answers) {
      const zone = validZone(a.timeZone) ? a.timeZone : conn.timeZone;
      for (const t of a.times) {
        const m = slotMinutes(t);
        if (m === null) continue;
        const at = zonedToUtc(a.date, m, zone);
        // A local time the clocks skipped is not a time.
        const p = localParts(at, zone);
        if (p.date !== a.date || p.minutes !== m || at < start || at >= end) continue;
        (found.get(at) ?? found.set(at, new Set()).get(at)!).add(a.id);
      }
    }
    const slots = [...found.entries()]
      .sort((x, y) => x[0] - y[0])
      .map(([at, who]) => {
        const p = localParts(at, timeZone);
        return { start: isoSeconds(at), end: isoSeconds(at + length), date: p.date, local_time: hhmm(p.minutes), staff_ids: staff.filter((id) => who.has(id)), methods: ["instant"] as ["instant"] };
      });
    return { slots, more };
  }

  /** Who may give a service: the one asked for, or the first who give it. */
  const staffFor = (s: ZohoService, asked?: string) => (asked ? [asked] : staffOf(s).slice(0, MAX_STAFF));
  const nameOf = (staffs: ZohoStaff[], id: string) => plain(staffs.find((p) => p.id === id)?.name, 120) || `Staff ${id}`;
  const labelOf = (conn: { name: string }, n: number) => cap(`Zoho Bookings: ${conn.name} (${n} service${n === 1 ? "" : "s"})`, 120);

  // ---------- connecting ----------

  async function connect(body: Record<string, unknown>) {
    const f = readFields(body);
    const { refreshToken, access } = await refreshTokenOf(f, kit.fetch);
    const creds: Credentials = { dc: f.dc, clientId: f.clientId, clientSecret: f.clientSecret, refreshToken };
    if (access) await keepAccess(creds, access.token, access.expiresIn);
    const c = client(creds);
    try {
      const workspaces = await c.workspaces();
      const ws = f.workspace ? workspaces.find((w) => w.id === f.workspace) : workspaces.length === 1 ? workspaces[0] : undefined;
      if (!ws) throw bad(f.workspace ? "This Zoho Bookings account has no such workspace." : `This Zoho Bookings account has ${workspaces.length} workspaces: give workspace, the id of the one to book in.`);
      const services = await c.services(ws.id);
      if (f.services.some((id) => !services.some((s) => s.id === id))) throw bad("services names a service this workspace does not have.");
      const only = f.services.length ? f.services : undefined;
      const online = offered(services, only).filter((s) => !notOnline(s));
      if (!online.length) throw bad("This workspace has no one-to-one appointment service with staff assigned: add one in Zoho Bookings.");
      // The time zone Zoho gives its times in: from one day's open times; time_zone only where Zoho names none.
      const first = online[0];
      const today = new Date(now()).toISOString().slice(0, 10);
      const said = await c.slots(first.id, staffOf(first)[0], zohoDate(today)).then((r) => r.timeZone, (e) => (e instanceof ZohoError ? null : Promise.reject(e)));
      const timeZone = validZone(said) ? said : f.timeZone;
      if (!timeZone) throw bad("Zoho did not say the workspace's time zone: give time_zone.");
      const conn: Connected = { id: kit.tokens.newId(), ...creds, workspaceId: ws.id, name: plain(ws.name, 80) || "Zoho Bookings", timeZone, ...(only ? { only } : {}) };
      return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(conn, offered(services, only).length) });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Zoho refused this client or refresh token: check the data centre and the scope zohobookings.data.CREATE.");
      if (e instanceof ZohoError) throw bad(`Zoho Bookings refused the account's details (${e.status}).`);
      throw e;
    }
  }

  // ---------- reading ----------

  async function status(conn: Connected) {
    const list = await servicesOf(conn);
    return json(200, { ok: true, label: labelOf(conn, list.length), services: list.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const [list, workspaces] = await Promise.all([servicesOf(conn), client(conn).workspaces()]);
    const ws = workspaces.find((w) => w.id === conn.workspaceId);
    const online = list.filter((s) => !notOnline(s));
    const currency = online.map(priceOf).find(Boolean)?.currency;
    const page = ws ? httpsUrl(ws.embed_url) : null;
    return json(200, {
      id: conn.workspaceId,
      name: plain(ws?.name, 120) || conn.name,
      timezone: conn.timeZone,
      ...(currency ? { currency } : {}),
      ...(page ? { booking_url: cap(page, 500) } : {}),
      methods: online.length ? ["instant"] : [],
    });
  }

  async function services(conn: Connected) {
    const a = await accountOf(conn);
    const known = new Set(a.staffs.map((p) => p.id));
    return json(200, { services: offered(a.services, conn.only).slice(0, 200).map((s) => serviceOf(s, known)) });
  }

  async function staff(conn: Connected) {
    const a = await accountOf(conn);
    const list = offered(a.services, conn.only);
    return json(200, { staff: a.staffs.map((p) => staffEntry(p, list)).filter((p) => p.service_ids.length).slice(0, 100) });
  }

  async function availability(conn: Connected, url: URL) {
    const q = readApptAvailability(url, now());
    const { service: s } = await serviceAt(conn, q.service);
    if (notOnline(s)) throw bad("This service is not booked online; the customer contacts the business.");
    if (q.staff && !staffOf(s).includes(q.staff)) throw bad("staff does not give this service.");
    if (q.duration !== undefined && q.duration !== lengthOf(s)) throw bad("duration is not one of the service's durations.");
    const timeZone = q.timezone ?? conn.timeZone;
    const { slots, more } = await slotsOf(conn, s, q.from, q.to, timeZone, staffFor(s, q.staff));
    return json(200, { service: q.service, from: q.from, to: q.to, timezone: timeZone, duration_minutes: lengthOf(s), slots: slots.slice(0, MAX_SLOTS), more: more || slots.length > MAX_SLOTS });
  }

  // ---------- the offer and the appointment ----------

  /** The time asked for, if open now (with who is free then), and up to three open times nearest to it. */
  async function find(conn: Connected, s: ZohoService, r: ApptRequest, staffIds: string[]) {
    const day = localParts(Date.parse(r.start), conn.timeZone).date;
    const { slots } = await slotsOf(conn, s, day, addDays(day, 1), conn.timeZone, staffIds);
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
    const { service: s, staffs } = await serviceAt(conn, r.service);
    if (notOnline(s)) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    if (r.staff && !staffOf(s).includes(r.staff)) return json(200, { state: "unavailable", reason: "unknown_staff" });
    if (r.duration !== undefined && r.duration !== lengthOf(s)) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const { hit, alternatives } = await find(conn, s, r, staffFor(s, r.staff));
    if (!hit || !hit.staff_ids.length) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    const who = hit.staff_ids[0];
    const price = priceOf(s);
    const offer = {
      ...offers.draft(conn, r, { keep: { staff: who } }),
      availability: { available: true },
      appointment: {
        service: { id: s.id, name: serviceOf(s).name },
        ...(r.staff ? { staff: { id: r.staff, name: nameOf(staffs, r.staff) } } : {}),
        start: hit.start, end: hit.end, date: hit.date, local_time: hit.local_time, timezone: conn.timeZone, duration_minutes: lengthOf(s),
      },
      price: price ? { currency: price.currency, minor_unit: true, exact: true, total: price.total } : null,
      booking: { methods: ["instant"] },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  /** What an appointment call answers. Zoho's own start is read when it gives one; else the time that was offered. */
  function answerOf(conn: Connected, a: ZohoAppointment, start: number, minutes: number) {
    const t = timesOf(a, conn.timeZone) ?? { start, end: start + minutes * 60_000 };
    const pending = /^pending/i.test(a.status);
    return { state: pending ? "requested" : "confirmed", id: kit.refs.mint(conn, "appt", [a.booking_id]), start: isoSeconds(t.start), end: isoSeconds(t.end) };
  }

  /** A Zoho refusal of a booking or a move: 409 when the time is no longer open for that staff member (nothing was made), else 400. */
  async function refused(conn: Connected, s: ZohoService, r: ApptRequest, staffId: string, err: ZohoError): Promise<never> {
    const { hit } = await find(conn, s, r, [staffId]).catch(() => ({ hit: undefined }));
    if (!hit || !hit.staff_ids.length) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
    throw bad(`Zoho Bookings refused the booking (${err.status}).`);
  }

  /** The appointment an earlier attempt with this offer made, found by the mark in its notes. */
  async function madeBefore(conn: Connected, s: ZohoService, staffId: string, start: number, email: string, key: string): Promise<ZohoAppointment | undefined> {
    const list = await client(conn).find({
      service_id: s.id,
      staff_id: staffId,
      from_time: zohoDateTime(start - 60_000, conn.timeZone),
      to_time: zohoDateTime(start + lengthOf(s) * 60_000 + 60_000, conn.timeZone),
      customer_email: email,
    });
    return list.find((a) => typeof a.notes === "string" && a.notes.includes(markOf(key)));
  }

  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key, kept } = offers.read<{ staff?: string }>(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const { service: s } = await serviceAt(conn, r.service);
    const staffId = kept?.staff;
    if (typeof staffId !== "string") throw bad("The offer names no staff member.");
    const customer = readApptCustomer(body);
    const note = readNote(body.note, 500);
    const start = Date.parse(r.start);
    const answer = await placeOnce(kit.store, {
      key,
      method: "instant",
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const tried = `tried:${key}`;
        // An earlier attempt sent this offer and lost Zoho's answer: what it made carries the offer's mark.
        if (await kit.store.get(tried)) {
          const earlier = await madeBefore(conn, s, staffId, start, customer.email, key);
          if (earlier) return answerOf(conn, earlier, start, lengthOf(s));
        }
        await kit.store.set(tried, "1", TRIED_MS);
        let made: ZohoAppointment;
        try {
          made = await client(conn).book({
            service_id: s.id,
            staff_id: staffId,
            from_time: zohoDateTime(start, conn.timeZone),
            timezone: conn.timeZone,
            customer_details: JSON.stringify({ name: customer.name, email: customer.email, ...(customer.phone ? { phone_number: customer.phone } : {}) }),
            notes: `${note ? `${note}\n\n` : ""}${markOf(key)}`,
          });
        } catch (e) {
          if (e instanceof ZohoError) return refused(conn, s, r, staffId, e);
          throw e;
        }
        return answerOf(conn, made, start, lengthOf(s));
      },
    });
    return json(200, answer);
  }

  /** The Zoho appointment behind an id; one Zoho no longer has reads as cancelled (null). */
  async function appointmentOf(conn: Connected, id: string): Promise<ZohoAppointment | null> {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    return client(conn).appointment(parts[0]).catch((e) => (e instanceof ZohoError ? null : Promise.reject(e)));
  }

  function read(conn: Connected, a: ZohoAppointment) {
    const t = timesOf(a, conn.timeZone);
    const state = t ? stateOf(a, t.end, now()) : null;
    if (!t || !state) throw new AdapterError("upstream_unavailable", "Zoho Bookings' appointment was not in the documented form.");
    return { ...t, state };
  }

  async function appointmentState(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    if (!a) return json(200, { id, state: "cancelled" });
    const { start, end, state } = read(conn, a);
    const p = localParts(start, conn.timeZone);
    return json(200, { id, state, ...(a.service_id ? { service: String(a.service_id) } : {}), start: isoSeconds(start), end: isoSeconds(end), date: p.date, local_time: hhmm(p.minutes), timezone: conn.timeZone });
  }

  async function cancel(conn: Connected, id: string) {
    const a = await appointmentOf(conn, id);
    if (!a) return json(200, { state: "cancelled" });
    const { start, state } = read(conn, a);
    if (state === "cancelled" || state === "declined") return json(200, { state: "cancelled" });
    if (start <= now() || state === "completed" || state === "no_show") throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
    try {
      await client(conn).cancel(a.booking_id);
    } catch (e) {
      if (e instanceof ZohoError) throw new AdapterError("unavailable", `Zoho Bookings did not cancel it (${e.status}); contact the business.`);
      throw e;
    }
    return json(200, { state: "cancelled" });
  }

  async function reschedule(conn: Connected, id: string, body: Record<string, unknown>) {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    const { offer, key, kept } = offers.read<{ staff?: string }>(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const methods = ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[];
    if (!methods.includes("instant")) throw bad("This offer cannot move an appointment.");
    const { service: s } = await serviceAt(conn, r.service);
    const staffId = kept?.staff;
    if (typeof staffId !== "string") throw bad("The offer names no staff member.");
    const start = Date.parse(r.start);
    const answer = await placeOnce(kit.store, {
      key,
      method: `reschedule:${parts[0]}`,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const current = await appointmentOf(conn, id);
        if (!current) throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        const now_ = read(conn, current);
        // An earlier attempt with this offer moved it and lost the answer: it is at the new time already.
        if (now_.start === start && (await kit.store.get(`tried:${key}`))) return { ...answerOf(conn, current, start, lengthOf(s)), previous_id: id };
        if ((now_.state !== "confirmed" && now_.state !== "requested") || now_.start <= now()) throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        if (String(current.service_id) !== s.id) throw bad("The offer is for another service than this appointment's.");
        await kit.store.set(`tried:${key}`, "1", TRIED_MS);
        let moved: ZohoAppointment;
        try {
          moved = await client(conn).reschedule({ booking_id: current.booking_id, start_time: zohoDateTime(start, conn.timeZone), ...(current.staff_id !== staffId ? { staff_id: staffId } : {}) });
        } catch (e) {
          if (e instanceof ZohoError) return refused(conn, s, r, staffId, e);
          throw e;
        }
        return { ...answerOf(conn, moved, start, lengthOf(s)), previous_id: id };
      },
    });
    return json(200, answer);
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

/** The appt/1 adapter as a server runs it. */
export const zohoBookings: AdapterModule = { id: "zoho-bookings", create: (env, deps) => createZohoBookings(env, deps) };
