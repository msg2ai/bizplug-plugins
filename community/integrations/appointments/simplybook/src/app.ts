/**
 * The appt/1 adapter for SimplyBook.me (DRAFT contract: the kit's contracts/appt-1.md), on SimplyBook.me's JSON-RPC
 * API (src/system.ts).
 *
 *   location      getCompanyInfo: name, address, phone, time zone; the booking site <login>.simplybook.me
 *   services      getEventList: the visible, active services that are not classes (README: the mapping)
 *   staff         getUnitList, and each service's unit_map
 *   availability  getStartTimeMatrix for the company dates that cover the local days asked, read in the company's zone
 *   quote         the same open times, for the day of the time asked: a signed offer when it is one of them
 *   appointment   instant / host_confirms: book (getAvailableUnits picks a performer when none was chosen);
 *                 partner_link: the service on the company's own booking site (paid services, or required questions)
 *   state         getBookingDetails(id, md5(id . hash . secret)); reschedule rescheduleBook (same signature);
 *                 cancel: the admin service's cancelBooking, only when the business gave a user's API User Key
 *
 * Nothing is stored but what the kit stores: the connection is in its token, an offer in its signature, an
 * appointment in its id (SimplyBook.me's booking id and its hash, the service and the performer, tagged for this
 * connection).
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
  toMinor,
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
import { NOT_FOUND, RpcError, SIGNATURE_ERROR, SimplyBookClient, TokenCache, signOf, type SbCompany, type SbDetails, type SbEvent } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds and kept nowhere else. */
export type Connection = {
  /** Company login (<login>.simplybook.me). */
  login: string;
  /** The API plugin's API key and secret key. */
  key: string;
  secret: string;
  /** A user's login and API User Key, when the business gave one: it lets customers cancel. */
  user?: { login: string; key: string };
  /** The company's IANA time zone. */
  timezone: string;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** The Custom Features (plugins) that change how a service is booked. */
const PLUGINS = ["approve_booking", "paid_events", "event_field"];
const CTX_TTL_MS = 60_000;
const MAX_CACHED = 2_000;
const MAX_SLOTS = 500;
/** A link to the company's booking site forwards for this long. */
const LINK_MS = 60 * 60_000;
/** Marks an offer that was sent to SimplyBook.me, so a retry after a lost answer checks the time first. */
const TRIED_MS = 24 * 3600_000;

type Ctx = { company: SbCompany; events: SbEvent[]; plugins: Record<string, boolean> };
type Slot = { start: string; end: string; date: string; local_time: string; methods: ApptMethod[] };

/** A company's time zone as getCompanyInfo writes it ("Europe London" in the documented example) as an IANA name. */
export function zoneOf(raw: string): string | null {
  const t = raw.trim();
  if (validZone(t)) return t;
  const z = t.replace(/\s+/, "/").replace(/\s+/g, "_");
  return validZone(z) ? z : null;
}

const flag = (v: unknown) => v === true || v === 1 || v === "1";
const off = (v: unknown) => v === false || v === 0 || v === "0";
const minutesOf = (e: SbEvent) => {
  const n = Number(e.duration);
  return Number.isInteger(n) && n >= 5 && n <= 720 ? n : null;
};
/** The performers that give a service (unit_map: a list of ids, or ids as keys), or null for any. */
export function unitsOf(e: SbEvent): string[] | null {
  const m = e.unit_map;
  const ids = Array.isArray(m) ? m.map(String) : m && typeof m === "object" ? Object.keys(m) : [];
  const ok = ids.filter((x) => /^\d{1,12}$/.test(x));
  return ok.length ? ok : null;
}
/** A price SimplyBook.me states exactly ("300.0000" UAH), in minor units. No price, or 0, is "not stated". */
function priceOf(e: SbEvent): { total: number; currency: string } | null {
  if (e.price === null || e.price === undefined || !(Number(e.price) > 0)) return null;
  const currency = String(e.currency ?? "").toUpperCase();
  const total = toMinor(typeof e.price === "number" ? e.price : String(e.price), currency);
  return total === null ? null : { total, currency };
}
const paid = (e: SbEvent, ctx: Ctx) => ctx.plugins.paid_events && Number(e.price) > 0;
/** Recurring services book a series, which appt/1 cannot describe. */
const online = (e: SbEvent) => !flag(e.is_recurring) && minutesOf(e) !== null;
/** How a service is booked, as far as can be told before a time is chosen (README: the mapping). */
const methodsOf = (e: SbEvent, ctx: Ctx): ApptMethod[] => (!online(e) ? [] : paid(e, ctx) ? ["partner_link"] : ctx.plugins.approve_booking ? ["host_confirms"] : ["instant"]);
/** The services a connection offers: active and public, with a usable length. */
const offered = (events: SbEvent[]) => events.filter((e) => !off(e.is_active) && !off(e.is_public) && minutesOf(e) !== null);

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const tokens = new TokenCache(now);
  const cache = new Map<string, { at: number; ctx: Ctx }>();
  const client = (c: { login: string; key: string; user?: { login: string; key: string } }) => new SimplyBookClient(cfg.api, kit.fetch, { login: c.login, key: c.key, ...(c.user ? { user: c.user } : {}) }, tokens);
  const site = (login: string) => `https://${login}.${cfg.site}`;
  const pageOf = (login: string, e: SbEvent) => `${site(login)}/v2/#book/service/${encodeURIComponent(e.id)}/count/1/`;

  async function ctxOf(conn: { id: string; login: string; key: string; user?: { login: string; key: string } }): Promise<Ctx> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < CTX_TTL_MS && now() >= hit.at) return hit.ctx;
    const c = client(conn);
    const [company, events, plugins] = await Promise.all([c.company(), c.events(), c.plugins(PLUGINS)]);
    const ctx = { company, events: offered(events), plugins };
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), ctx });
    return ctx;
  }

  /** A service as appt/1 §5 lists it. */
  function serviceOf(e: SbEvent, ctx: Ctx) {
    const price = priceOf(e);
    const methods = methodsOf(e, ctx);
    const units = unitsOf(e);
    return {
      id: e.id,
      name: plain(e.name, 120) || `Service ${e.id}`,
      ...(plain(e.description, 1000) ? { description: plain(e.description, 1000) } : {}),
      duration_minutes: minutesOf(e)!,
      price: price ? price.total : null,
      ...(price ? { currency: price.currency } : {}),
      bookable_online: methods.length > 0,
      ...(methods.length ? { methods } : {}),
      ...(paid(e, ctx) ? { payment: "on_booking_page" } : {}),
      ...(units ? { staff_ids: units } : {}),
    };
  }

  /** The service behind an id: 404 when the connection does not offer it. */
  async function serviceAt(conn: Connected, id: string): Promise<{ ctx: Ctx; e: SbEvent }> {
    const ctx = await ctxOf(conn);
    const e = ctx.events.find((x) => x.id === id);
    if (!e) throw new AdapterError("not_found", "No such service on this connection.");
    return { ctx, e };
  }

  /** An instant as the company's own date and time ("Y-m-d", "H:i:s"), as SimplyBook.me reads them. */
  const companyTime = (ms: number, zone: string) => {
    const p = localParts(ms, zone);
    return { date: p.date, time: `${hhmm(p.minutes)}:${String(p.seconds).padStart(2, "0")}` };
  };
  /** A company date and time as an instant; NaN for one that does not exist there (a spring-forward gap) or is not a time. */
  function fromCompany(date: string, time: string, zone: string): number {
    const m = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(time);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !m) return Number.NaN;
    const minutes = Number(m[1]) * 60 + Number(m[2]);
    const at = zonedToUtc(date, minutes, zone) + Number(m[3] ?? 0) * 1000;
    const p = localParts(at, zone);
    return p.date === date && p.minutes === minutes ? at : Number.NaN;
  }
  const fromCompanyDateTime = (v: unknown, zone: string) => (typeof v === "string" && v.length >= 16 ? fromCompany(v.slice(0, 10), v.slice(11), zone) : Number.NaN);

  /** The open times of a service from local day `from` to local day `to`, read in `timezone`, for one performer or any. */
  async function slotsOf(conn: Connected, ctx: Ctx, e: SbEvent, from: string, to: string, timezone: string, staff?: string): Promise<Slot[]> {
    const start = localDay(from, timezone).start;
    const end = localDay(to, timezone).end;
    const zone = conn.timezone;
    const matrix = await client(conn).matrix(localParts(start, zone).date, localParts(end - 1, zone).date, e.id, staff ?? null);
    const length = minutesOf(e)! * 60_000;
    const methods = methodsOf(e, ctx);
    const seen = new Set<number>();
    const out: Slot[] = [];
    for (const [date, times] of Object.entries(matrix)) {
      for (const t of times) {
        const at = fromCompany(date, t, zone);
        if (Number.isNaN(at) || at < start || at >= end || seen.has(at)) continue;
        seen.add(at);
        const p = localParts(at, timezone);
        out.push({ start: isoSeconds(at), end: isoSeconds(at + length), date: p.date, local_time: hhmm(p.minutes), methods });
      }
    }
    return out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  }

  /** True when a staff id is one of this service's performers. */
  async function staffOk(conn: Connected, e: SbEvent, staff: string): Promise<boolean> {
    const units = unitsOf(e);
    if (units) return units.includes(staff);
    return (await client(conn).units()).some((u) => u.id === staff && !off(u.is_active));
  }

  // ---------- connecting ----------

  const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
  const printable = (v: string) => /^[\x21-\x7e]{8,512}$/.test(v);

  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : {};
    const login = text(f, "company_login").toLowerCase();
    const key = text(f, "api_key");
    const secret = text(f, "secret_key");
    const userLogin = text(f, "user_login");
    const userKey = text(f, "user_api_key");
    const zone = text(f, "time_zone");
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(login)) throw bad("company_login is required: the first part of your SimplyBook.me address (<login>.simplybook.me).");
    if (!printable(key)) throw bad("api_key is required: SimplyBook.me admin > Plugins > API > Settings.");
    if (!printable(secret)) throw bad("secret_key is required: SimplyBook.me admin > Plugins > API > Settings.");
    if (Boolean(userLogin) !== Boolean(userKey)) throw bad("user_login and user_api_key go together: give both, or neither.");
    if (userLogin && (userLogin.length > 200 || /[\u0000-\u001f]/.test(userLogin))) throw bad("user_login is not a SimplyBook.me user login.");
    if (userKey && !/^api_user_key_[\x21-\x7e]{4,500}$/.test(userKey)) throw bad("user_api_key must be an API User Key (it starts with api_user_key_; Settings > API User Keys).");
    if (zone && !validZone(zone)) throw bad("time_zone must be a time zone such as Europe/Brussels.");
    const user = userLogin ? { login: userLogin, key: userKey } : undefined;
    const id = kit.tokens.newId();
    let ctx: Ctx;
    try {
      await client({ login, key, ...(user ? { user } : {}) }).check();
      ctx = await ctxOf({ id, login, key, ...(user ? { user } : {}) });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("SimplyBook.me refused these credentials: check the company login, the API key and, if given, the user login and API User Key.");
      if (e instanceof RpcError) throw bad(`SimplyBook.me did not accept these credentials (${e.code}). Is the API plugin enabled?`);
      throw e;
    }
    const timezone = zone || zoneOf(ctx.company.timezone);
    if (!timezone) throw bad("This SimplyBook.me company's time zone is not one this adapter knows: give time_zone.");
    if (!ctx.events.some((e) => methodsOf(e, ctx).length)) throw bad("This SimplyBook.me company has no service that can be booked online here.");
    const conn: Connected = { id, login, key, secret, timezone, ...(user ? { user } : {}) };
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(ctx) });
  }

  const labelOf = (ctx: Ctx) => cap(`SimplyBook.me: ${plain(ctx.company.name, 60) || "company"} (${ctx.events.length} service${ctx.events.length === 1 ? "" : "s"})`, 120);

  // ---------- reading ----------

  /** The Test button. It asks SimplyBook.me, so credentials that stopped working show here (401). */
  async function status(conn: Connected) {
    cache.delete(conn.id);
    const ctx = await ctxOf(conn);
    return json(200, { ok: true, label: labelOf(ctx), services: ctx.events.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const ctx = await ctxOf(conn);
    const c = ctx.company;
    const line1 = [c.address1, c.address2].map((x) => plain(x, 200).replace(/[,\s]+$/, "")).filter(Boolean).join(", ");
    const country = /^[A-Z]{2}$/.test(c.country_id ?? "") ? c.country_id : undefined;
    const address = { ...(line1 ? { line1 } : {}), ...(plain(c.city, 100) ? { city: plain(c.city, 100) } : {}), ...(country ? { country } : {}) };
    const web = (() => {
      try {
        const u = new URL(String(c.web ?? ""));
        return u.protocol === "https:" && !u.username && !u.password ? u.toString() : undefined;
      } catch {
        return undefined;
      }
    })();
    const currency = ctx.events.map(priceOf).find(Boolean)?.currency;
    const methods = [...new Set(ctx.events.flatMap((e) => methodsOf(e, ctx)))];
    return json(200, {
      id: conn.login,
      name: plain(c.name, 120) || conn.login,
      timezone: conn.timezone,
      ...(currency ? { currency } : {}),
      ...(Object.keys(address).length ? { address } : {}),
      ...(plain(c.phone, 40) ? { phone: plain(c.phone, 40) } : {}),
      ...(web ? { website: web } : {}),
      booking_url: site(conn.login),
      methods,
    });
  }

  async function services(conn: Connected) {
    const ctx = await ctxOf(conn);
    return json(200, { services: ctx.events.slice(0, 200).map((e) => serviceOf(e, ctx)) });
  }

  async function staff(conn: Connected) {
    const [ctx, units] = await Promise.all([ctxOf(conn), client(conn).units()]);
    const list = units
      .filter((u) => !off(u.is_active) && !off(u.is_visible))
      .slice(0, 100)
      .map((u) => ({ id: u.id, name: plain(u.name, 120) || `Performer ${u.id}`, service_ids: ctx.events.filter((e) => !unitsOf(e) || unitsOf(e)!.includes(u.id)).map((e) => e.id) }));
    return json(200, { staff: list });
  }

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const { ctx, e } = await serviceAt(conn, a.service);
    if (!methodsOf(e, ctx).length) throw bad("This service is not booked online; the customer contacts the business.");
    if (a.duration && a.duration !== minutesOf(e)) throw bad("duration is not one of the service's durations.");
    if (a.staff && !(await staffOk(conn, e, a.staff))) throw bad("staff is not one who gives this service.");
    const timezone = a.timezone ?? conn.timezone;
    const slots = await slotsOf(conn, ctx, e, a.from, a.to, timezone, a.staff);
    return json(200, { service: a.service, from: a.from, to: a.to, timezone, duration_minutes: minutesOf(e), slots: slots.slice(0, MAX_SLOTS), more: slots.length > MAX_SLOTS });
  }

  // ---------- the offer and the appointment ----------

  /** The time asked for if it is open now, and up to three open times of the same service nearest to it. */
  async function find(conn: Connected, ctx: Ctx, e: SbEvent, r: ApptRequest) {
    const day = localParts(Date.parse(r.start), conn.timezone).date;
    const slots = await slotsOf(conn, ctx, e, day, addDays(day, 1), conn.timezone, r.staff);
    const target = Date.parse(r.start);
    const alternatives = slots
      .filter((x) => x.start !== r.start)
      .sort((x, y) => Math.abs(Date.parse(x.start) - target) - Math.abs(Date.parse(y.start) - target))
      .slice(0, 3)
      .map(({ start, date, local_time }) => ({ start, date, local_time }));
    return { hit: slots.find((x) => x.start === r.start), alternatives };
  }

  /** A question the business added and made required (Additional fields plugin): BizPlug cannot answer it. */
  async function asksMore(conn: Connected, ctx: Ctx, e: SbEvent): Promise<boolean> {
    if (!ctx.plugins.event_field) return false;
    const fields = await client(conn).fields(e.id);
    return fields.some((f) => off(f.is_null) && (f.default === null || f.default === undefined || f.default === ""));
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readApptRequest(body, now());
    const { ctx, e } = await serviceAt(conn, r.service);
    let methods = methodsOf(e, ctx);
    if (!methods.length) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    if (r.duration && r.duration !== minutesOf(e)) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    let who: { id: string; name: string } | undefined;
    if (r.staff) {
      const unit = (await client(conn).units()).find((u) => u.id === r.staff && !off(u.is_active));
      if (!unit || !(await staffOk(conn, e, r.staff))) return json(200, { state: "unavailable", reason: "unknown_staff" });
      who = { id: unit.id, name: plain(unit.name, 120) };
    }
    const [{ hit, alternatives }, more] = await Promise.all([find(conn, ctx, e, r), methods[0] === "partner_link" ? false : asksMore(conn, ctx, e)]);
    if (!hit) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    if (more) methods = ["partner_link"];
    const price = priceOf(e);
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: { service: { id: e.id, name: plain(e.name, 120) || `Service ${e.id}` }, ...(who ? { staff: who } : {}), start: hit.start, end: hit.end, date: hit.date, local_time: hit.local_time, timezone: conn.timezone, duration_minutes: minutesOf(e) },
      price: price ? { currency: price.currency, minor_unit: true, exact: true, total: price.total } : null,
      booking: { methods, ...(methods[0] === "partner_link" && paid(e, ctx) ? { payment: "on_booking_page" } : {}) },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  /** A refusal of SimplyBook.me's: 409 when the time is no longer open (nothing was made), else 400. */
  async function refused(conn: Connected, ctx: Ctx, e: SbEvent, r: ApptRequest, err: RpcError): Promise<never> {
    const { hit } = await find(conn, ctx, e, r).catch(() => ({ hit: undefined }));
    if (!hit) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
    throw bad(`SimplyBook.me refused the booking (${err.code}).`);
  }

  async function book(conn: Connected, body: Record<string, unknown>) {
    // Throws unless the offer carries this adapter's signature, was made for this very connection and says "available".
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const { ctx, e } = await serviceAt(conn, r.service);
    if (method === "partner_link") {
      const answer = await placeOnce(kit.store, {
        key,
        method,
        expired: offers.expired(offer),
        name: cfg.name,
        work: async () => ({ state: "redirect", url: kit.links.mint(conn, pageOf(conn.login, e), now() + LINK_MS) }),
      });
      return json(200, answer);
    }
    const c = client(conn);
    const required = String((await c.param("require_fields")) ?? "");
    const customer = readApptCustomer(body, { phoneRequired: required === "phone" || required === "email_phone" });
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const tried = `tried:${key}`;
        // An earlier attempt sent this offer and lost the answer. SimplyBook.me's public API cannot search bookings,
        // so the time is checked instead: still open means that attempt made nothing.
        if (await kit.store.get(tried)) {
          const { hit } = await find(conn, ctx, e, r);
          if (!hit) throw new AdapterError("upstream_unavailable", "An earlier attempt with this offer may have made the appointment; the business can tell.", 60);
        }
        const at = companyTime(Date.parse(r.start), conn.timezone);
        const units = unitsOf(e);
        const unit = r.staff ?? (await c.availableUnits(e.id, `${at.date} ${at.time}`)).find((u) => !units || units.includes(u));
        if (!unit) throw new AdapterError("unavailable", "Nobody is free at this time any more; ask for another.");
        await kit.store.set(tried, "1", TRIED_MS);
        let made;
        try {
          made = await c.book(e.id, unit, at.date, at.time, { name: customer.name, email: customer.email, ...(customer.phone ? { phone: customer.phone } : {}) });
        } catch (err) {
          if (err instanceof RpcError) return refused(conn, ctx, e, r, err);
          throw err;
        }
        const b = made.bookings[0];
        const start = fromCompanyDateTime(b.start_date_time, conn.timezone);
        const end = fromCompanyDateTime(b.end_date_time, conn.timezone);
        const requested = ctx.plugins.approve_booking || made.require_confirm === true;
        return {
          state: requested ? "requested" : "confirmed",
          id: kit.refs.mint(conn, "appt", [b.id, b.hash, e.id, unit]),
          start: Number.isNaN(start) ? r.start : isoSeconds(start),
          end: Number.isNaN(end) ? isoSeconds(Date.parse(r.start) + minutesOf(e)! * 60_000) : isoSeconds(end),
        };
      },
    });
    return json(200, answer);
  }

  /** The appointment id's parts, or 404 for anyone else's id. */
  function partsOf(conn: Connected, id: string) {
    const p = kit.refs.open(conn, "appt", id);
    if (!p || p.length !== 4) throw unknownAppointment();
    return { booking: p[0], hash: p[1], service: p[2], unit: p[3] };
  }

  /** SimplyBook.me's booking details; null when it no longer has the booking. */
  async function detailsOf(conn: Connected, booking: string, hash: string): Promise<SbDetails | null> {
    try {
      return await client(conn).details(booking, signOf(booking, hash, conn.secret));
    } catch (e) {
      if (e instanceof RpcError && e.code === NOT_FOUND) return null;
      if (e instanceof RpcError && e.code === SIGNATURE_ERROR) throw new AdapterError("unauthorized", "SimplyBook.me refused the saved secret key; connect the account again.");
      if (e instanceof RpcError) throw new AdapterError("upstream_unavailable", `SimplyBook.me did not give the booking (${e.code}).`);
      throw e;
    }
  }

  /** SimplyBook.me's booking as appt/1's state (README: states). */
  function stateOf(d: SbDetails | null, end: number): string {
    if (!d) return "cancelled";
    const approve = String(d.approve_status ?? "").toLowerCase();
    if (off(d.is_confirmed ?? d.is_confirm) || approve === "cancelled") return "cancelled";
    if (approve === "new") return "requested";
    return !Number.isNaN(end) && end <= now() ? "completed" : "confirmed";
  }

  async function appointmentState(conn: Connected, id: string) {
    const p = partsOf(conn, id);
    const d = await detailsOf(conn, p.booking, p.hash);
    const start = fromCompanyDateTime(d?.start_date_time, conn.timezone);
    const end = fromCompanyDateTime(d?.end_date_time, conn.timezone);
    const state = stateOf(d, end);
    if (Number.isNaN(start) || Number.isNaN(end)) return json(200, { id, state, service: p.service });
    const l = localParts(start, conn.timezone);
    return json(200, { id, state, service: p.service, start: isoSeconds(start), end: isoSeconds(end), date: l.date, local_time: hhmm(l.minutes), timezone: conn.timezone });
  }

  async function cancel(conn: Connected, id: string) {
    const p = partsOf(conn, id);
    const d = await detailsOf(conn, p.booking, p.hash);
    const start = fromCompanyDateTime(d?.start_date_time, conn.timezone);
    const end = fromCompanyDateTime(d?.end_date_time, conn.timezone);
    if (stateOf(d, end) === "cancelled") return json(200, { state: "cancelled" });
    if (!Number.isNaN(start) && start <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
    // SimplyBook.me's public service cannot cancel; its admin service can, with a user's API User Key.
    if (!conn.user) throw new AdapterError("unavailable", "This business does not let customers cancel here; contact the business.");
    let done: boolean;
    try {
      done = await client(conn).cancel(p.booking);
    } catch (e) {
      if (e instanceof RpcError && e.code === NOT_FOUND) return json(200, { state: "cancelled" });
      if (e instanceof RpcError) throw new AdapterError("unavailable", `SimplyBook.me did not cancel it (${e.code}); contact the business.`);
      throw e;
    }
    if (!done) throw new AdapterError("unavailable", "SimplyBook.me did not cancel it; contact the business.");
    return json(200, { state: "cancelled" });
  }

  /** Capability `reschedule`: the same booking at the time of a new offer (rescheduleBook). Its id stays the same. */
  async function reschedule(conn: Connected, id: string, body: Record<string, unknown>) {
    const p = partsOf(conn, id);
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const methods = ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[];
    if (!methods.some((m) => m === "instant" || m === "host_confirms")) throw bad("This offer is booked on the business's page; it cannot move an appointment.");
    if (r.service !== p.service) throw bad("The offer is for another service than this appointment's.");
    if (r.staff && r.staff !== p.unit) throw bad("A moved appointment keeps its performer: ask for an offer without staff, or with this appointment's.");
    const { ctx, e } = await serviceAt(conn, r.service);
    const answer = await placeOnce(kit.store, {
      key,
      method: `reschedule:${p.booking}`,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const d = await detailsOf(conn, p.booking, p.hash);
        const start = fromCompanyDateTime(d?.start_date_time, conn.timezone);
        const end = fromCompanyDateTime(d?.end_date_time, conn.timezone);
        const state = stateOf(d, end);
        if (state !== "confirmed" && state !== "requested") throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        if (!Number.isNaN(start) && start <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
        const from = Date.parse(r.start);
        const until = from + minutesOf(e)! * 60_000;
        let moved: unknown;
        try {
          moved = await client(conn).reschedule(p.booking, signOf(p.booking, p.hash, conn.secret), companyTime(from, conn.timezone), companyTime(until, conn.timezone));
        } catch (err) {
          if (err instanceof RpcError) return refused(conn, ctx, e, r, err);
          throw err;
        }
        // "Returns null if parameters not valid": nothing was moved.
        if (moved === null || moved === false) throw new AdapterError("unavailable", "SimplyBook.me did not move it to this time; ask for another.");
        return { state: ctx.plugins.approve_booking ? "requested" : "confirmed", id, start: r.start, end: isoSeconds(until), previous_id: id };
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

/** The adapter as a server runs it. */
export const simplybook: AdapterModule = { id: "simplybook", create: (env, deps) => createAdapter(env, deps) };
export const adapter = simplybook;
