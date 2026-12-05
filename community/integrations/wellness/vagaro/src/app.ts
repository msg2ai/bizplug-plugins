/**
 * The appt/1 adapter for Vagaro (DRAFT contract: ../../kit/contracts/appt-1.md). Read-only: Vagaro's public API can
 * read a business's services, staff and open times, but cannot make an appointment, so every time is booked on the
 * business's own Vagaro booking page (`partner_link`).
 *
 *   location      retrieve-locations (name, address, phone, Vagaro page); the time zone is the one the business gave
 *                 at connect: Vagaro's API does not state one, nor opening hours
 *   services      retrieve-services: services (not add-ons) someone performs, length and price from its performers
 *   staff         retrieve-employee for each performer of an offered service: the name, active and booked online only
 *   availability  search-availability, one call per local day (Vagaro searches one appointmentDate at a time)
 *   quote         the same search for the day of the time asked: a signed offer when it is one of the open times
 *   appointment   partner_link: a link (through this adapter's /go/) to the business's Vagaro booking page
 *   state, cancel nothing is ever made through this adapter, so every appointment id is unknown (404)
 *
 * Nothing is stored but what the kit stores: the connection is in its token, an offer in its signature.
 */
import { createHash } from "node:crypto";
import {
  AdapterError,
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
  publicHttps,
  readApptAvailability,
  readApptMethod,
  readApptRequest,
  toMinor,
  unknownAppointment,
  validZone,
  zonedTime,
  type AdapterModule,
  type ApptMethod,
  type ApptRequest,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { VagaroClient, VagaroRefused, type Credentials, type Tokens, type VagaroEmployee, type VagaroLocation, type VagaroPerformer, type VagaroService } from "./vagaro.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds and kept nowhere else. */
export type Connection = Credentials & {
  /** The Vagaro business location (businessId) this connection serves. */
  businessId: string;
  /** Its name, read at connect. */
  name: string;
  /** Its IANA time zone, as the business gave it: Vagaro's API answers local times without a zone. */
  timeZone: string;
  /** The business's own booking page: the one it gave, else its Vagaro listing (`vagaroListingUrl`). */
  bookingUrl: string;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const METHODS: ApptMethod[] = ["partner_link"];
const SERVICES_TTL_MS = 60_000;
const STAFF_TTL_MS = 10 * 60_000;
const MAX_CACHED = 2_000;
const MAX_SERVICES = 200;
const MAX_STAFF = 100;
const MAX_SLOTS = 500;
/** Vagaro calls made at once: one per local day for availability, one per person for staff. */
const PARALLEL = 5;
/** A link to the business's booking page forwards for this long. */
const LINK_MS = 60 * 60_000;
const ID = /^[A-Za-z0-9._:-]{1,64}$/;
/** Vagaro's region: the subdomain of its login (us04), https://docs.vagaro.com/public/reference/basics. */
const REGION = /^[a-z]{2,3}\d{1,3}$/;
const CREDENTIAL = /^[\x21-\x7e]{4,512}$/;

/**
 * appt/1 ids allow `[A-Za-z0-9._:-]`; Vagaro's are Base64-like (`GHvXsVLGaU~pX~fB~7w==`). One that fits is used as
 * it is, another as `h.` and a hash of it. Ids are only ever matched against what Vagaro answers, never decoded.
 */
export const idOf = (raw: string) => (ID.test(raw) && !raw.startsWith("h.") ? raw : `h.${createHash("sha256").update(raw).digest("base64url").slice(0, 24)}`);

/** A Vagaro service as this adapter offers it. */
type Offered = { id: string; raw: VagaroService; name: string; category?: string; duration: number; performers: VagaroPerformer[] };
type Slot = { start: string; end: string; date: string; local_time: string; staff_ids: string[]; methods: ApptMethod[] };

const okLength = (m: unknown): m is number => Number.isInteger(m) && (m as number) >= 5 && (m as number) <= 720;
/** The length most of its performers give it (the shortest of equals): appt/1 has one default length per service. */
function usualLength(performers: VagaroPerformer[]): number | null {
  const counts = new Map<number, number>();
  for (const p of performers) if (okLength(p.durationMinutes)) counts.set(p.durationMinutes, (counts.get(p.durationMinutes) ?? 0) + 1);
  let best: number | null = null;
  for (const [m, n] of counts) if (best === null || n > counts.get(best)! || (n === counts.get(best)! && m < best)) best = m;
  return best;
}

/** What Vagaro lets the business show of a price: only `...AndPrice`, and never a "from" price. */
const priceShown = (s: VagaroService) => /price/i.test(s.showOnlineStatus ?? "") && s.showPriceAsStartingPoint !== true;
/** A performer's price as the customer pays it (`priceWithTax`, else `price`), in minor units; null when not exact. */
const performerPrice = (s: VagaroService, p: VagaroPerformer): { total: number; currency: string } | null => {
  const currency = p.currency ?? s.currency;
  const amount = p.priceWithTax ?? p.price;
  const total = priceShown(s) && currency ? toMinor(amount, currency) : null;
  return total === null || !currency ? null : { total, currency };
};
/** The service's price: the same for every performer, else none (BizPlug never names one). */
function servicePrice(o: Offered): { total: number; currency: string } | null {
  const prices = o.performers.map((p) => performerPrice(o.raw, p));
  const first = prices[0];
  return first && prices.every((p) => p && p.total === first.total && p.currency === first.currency) ? first : null;
}

/** Services, not add-ons, that someone performs at a length appt/1 allows. */
export function offeredOf(list: VagaroService[]): Offered[] {
  const out: Offered[] = [];
  const seen = new Set<string>();
  for (const s of list) {
    if (s.type !== undefined && s.type !== "Service") continue;
    const performers = s.servicePerformedBy.filter((p) => okLength(p.durationMinutes));
    const duration = usualLength(performers);
    const id = idOf(s.serviceId);
    if (duration === null || seen.has(id)) continue;
    seen.add(id);
    const name = plain(s.serviceTitle, 120);
    const category = s.parentServiceTitle && s.parentServiceTitle !== s.serviceTitle ? plain(s.parentServiceTitle, 60) : "";
    if (!name) continue;
    out.push({ id, raw: s, name, ...(category ? { category } : {}), duration, performers });
  }
  return out;
}

/** Runs `work` over `items`, at most PARALLEL at once, answers in order. */
async function inTurn<T, R>(items: T[], work: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await work(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, lane));
  return out;
}

export function createVagaro(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const tokens: Tokens = new Map();
  const client = (c: Credentials) => new VagaroClient(cfg.api, c, kit.fetch, now, tokens);
  const serviceCache = new Map<string, { at: number; services: VagaroService[] }>();
  const staffCache = new Map<string, { at: number; staff: VagaroEmployee[] }>();

  const remember = <V>(m: Map<string, V>, key: string, v: V) => {
    m.delete(key);
    if (m.size >= MAX_CACHED) m.delete(m.keys().next().value!);
    m.set(key, v);
  };

  /** The location's services, read again when older than a minute. */
  async function rawServices(conn: Connected): Promise<VagaroService[]> {
    const hit = serviceCache.get(conn.id);
    if (hit && now() - hit.at < SERVICES_TTL_MS && now() >= hit.at) return hit.services;
    const services = await client(conn).services(conn.businessId);
    remember(serviceCache, conn.id, { at: now(), services });
    return services;
  }
  const offered = async (conn: Connected) => offeredOf(await rawServices(conn)).slice(0, MAX_SERVICES);

  async function serviceAt(conn: Connected, id: string): Promise<Offered> {
    const s = (await offered(conn)).find((x) => x.id === id);
    if (!s) throw new AdapterError("not_found", "No such service on this connection.");
    return s;
  }

  const labelOf = (name: string, count: number) => cap(`Vagaro: ${plain(name, 60) || "business"} (${count} service${count === 1 ? "" : "s"})`, 120);

  /** A service as appt/1 §5 lists it. */
  function serviceOf(o: Offered) {
    const price = servicePrice(o);
    return {
      id: o.id,
      name: o.name,
      ...(o.category ? { category: o.category } : {}),
      duration_minutes: o.duration,
      price: price ? price.total : null,
      ...(price ? { currency: price.currency } : {}),
      bookable_online: true,
      methods: METHODS,
      staff_ids: [...new Set(o.performers.map((p) => idOf(p.serviceProviderId)))],
    };
  }

  // ---------- connecting ----------

  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" && !Array.isArray(body.fields) ? (body.fields as Record<string, unknown>) : null;
    if (!f) throw bad("fields is required.");
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const region = text("region").toLowerCase();
    if (!REGION.test(region)) throw bad("region is the subdomain of your Vagaro login, such as us04.");
    const clientId = text("client_id");
    const clientSecret = text("client_secret");
    if (!CREDENTIAL.test(clientId) || !CREDENTIAL.test(clientSecret)) throw bad("client_id and client_secret are the ones in your Vagaro Developer Settings (APIs & Webhooks).");
    const timeZone = text("timezone");
    if (!validZone(timeZone)) throw bad("timezone must be your location's IANA time zone, such as America/New_York.");
    const wanted = text("business_id");
    if (wanted.length > 200 || /[^\x21-\x7e]/.test(wanted)) throw bad("business_id must be a Vagaro business ID.");
    const given = text("booking_url");
    if (given && !publicHttps(given)) throw bad("booking_url must be an https address.");

    const creds: Credentials = { region, clientId, clientSecret };
    const c = client(creds);
    let locations: VagaroLocation[];
    try {
      locations = await c.locations(wanted || undefined);
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Vagaro refused this client ID and secret for this region.");
      if (e instanceof VagaroRefused && wanted) throw bad("business_id is not a location these credentials open.");
      throw e;
    }
    const location = wanted ? locations.find((l) => l.businessId === wanted) : locations.length === 1 ? locations[0] : undefined;
    if (!location) {
      if (wanted) throw bad("business_id is not a location these credentials open.");
      throw bad(locations.length ? `These credentials open ${locations.length} locations: give business_id, one connection per location.` : "These credentials open no Vagaro location.");
    }
    const bookingUrl = publicHttps(given)?.toString() ?? publicHttps(location.vagaroListingUrl)?.toString();
    if (!bookingUrl) throw bad("This location has no Vagaro booking page: give booking_url.");
    const services = offeredOf(await c.services(location.businessId));
    if (!services.length) throw bad("This Vagaro location has no service with a provider and a length that can be booked.");
    const name = plain(location.businessName ?? "", 80) || "Vagaro";
    const conn: Connected = { id: kit.tokens.newId(), ...creds, businessId: location.businessId, name, timeZone, bookingUrl };
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(name, services.length) });
  }

  // ---------- reading ----------

  async function status(conn: Connected) {
    const services = await offered(conn);
    return json(200, { ok: true, label: labelOf(conn.name, services.length), services: services.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const [loc] = await client(conn).locations(conn.businessId);
    const services = await offered(conn);
    const currency = services.map(servicePrice).find(Boolean)?.currency;
    const address = loc
      ? Object.fromEntries(
          [
            ["line1", loc.streetAddress],
            ["city", loc.city],
            ["postal_code", loc.postalCode],
            ["country", /^[A-Z]{2}$/.test(loc.countryCode ?? "") ? loc.countryCode : ""],
          ]
            .map(([k, v]) => [k, plain(v ?? "", 120)])
            .filter(([, v]) => v),
        )
      : {};
    const website = publicHttps(loc?.businessWebsite);
    return json(200, {
      id: idOf(conn.businessId),
      name: plain(loc?.businessName ?? "", 120) || conn.name,
      timezone: conn.timeZone,
      ...(currency ? { currency } : {}),
      ...(Object.keys(address).length ? { address } : {}),
      ...(loc?.businessPhone && plain(loc.businessPhone, 40) ? { phone: plain(loc.businessPhone, 40) } : {}),
      ...(website ? { website: website.toString() } : {}),
      booking_url: conn.bookingUrl,
      methods: METHODS,
    });
  }

  const services = async (conn: Connected) => json(200, { services: (await offered(conn)).map(serviceOf) });

  /** The people who perform an offered service, active and booked online, read again every ten minutes. */
  async function staffOf(conn: Connected): Promise<VagaroEmployee[]> {
    const hit = staffCache.get(conn.id);
    if (hit && now() - hit.at < STAFF_TTL_MS && now() >= hit.at) return hit.staff;
    const ids = [...new Set((await offered(conn)).flatMap((o) => o.performers.map((p) => p.serviceProviderId)))].slice(0, MAX_STAFF);
    const c = client(conn);
    const staff = (await inTurn(ids, (id) => c.employee(conn.businessId, id))).filter((e): e is VagaroEmployee => Boolean(e && e.active && e.bookable));
    remember(staffCache, conn.id, { at: now(), staff });
    return staff;
  }

  async function staff(conn: Connected) {
    const list = await offered(conn);
    const people = (await staffOf(conn))
      .map((e) => ({
        id: idOf(e.serviceProviderId),
        name: plain(`${e.firstName} ${e.lastName}`, 120),
        service_ids: list.filter((o) => o.performers.some((p) => p.serviceProviderId === e.serviceProviderId)).map((o) => o.id),
      }))
      .filter((p) => p.name);
    return json(200, { staff: people });
  }

  /** The performer of `o` behind a staff id, or undefined. */
  const performerOf = (o: Offered, staffId: string) => o.performers.find((p) => idOf(p.serviceProviderId) === staffId);

  /**
   * The open times of a service from instant `from` to `to`, never before now. Vagaro searches one local day at a
   * time and answers "HH:MM" in the business's own time: each is read in the business's zone (a time that does not
   * exist there, on the night clocks go forward, is left out) and shown in `timeZone`.
   */
  async function slotsOf(conn: Connected, o: Offered, from: number, to: number, timeZone: string, performer?: VagaroPerformer) {
    const start = Math.max(from, Math.ceil(now() / 60_000) * 60_000);
    if (to <= start) return { slots: [] as Slot[], names: new Map<string, string>() };
    const zone = conn.timeZone;
    const days: string[] = [];
    for (let d = localParts(start, zone).date, last = localParts(to - 1, zone).date; d <= last && days.length < 16; d = localParts(localDay(d, zone).end, zone).date) days.push(d);
    const c = client(conn);
    const answers = await inTurn(days, (d) => c.availability(conn.businessId, o.raw.serviceId, d, performer ? [performer.serviceProviderId] : []));
    const length = (performer && okLength(performer.durationMinutes) ? performer.durationMinutes : o.duration) * 60_000;
    const byStart = new Map<number, Set<string>>();
    const names = new Map<string, string>();
    answers.forEach((list, i) => {
      for (const day of list) {
        const date = day.appointmentDate || days[i];
        if (date !== days[i]) continue;
        const items = day.items.filter((it) => (!it.serviceId || it.serviceId === o.raw.serviceId) && (!performer || it.serviceProviderId === performer.serviceProviderId));
        if (performer && !items.length && day.items.length) continue;
        for (const it of items) if (it.serviceProvider) names.set(it.serviceProviderId, it.serviceProvider);
        for (const t of day.timeSlot) {
          if (!/^\d{2}:\d{2}$/.test(t)) continue;
          const at = zonedTime(date, t, zone);
          if (Number.isNaN(at)) continue;
          const p = localParts(at, zone);
          if (p.date !== date || hhmm(p.minutes) !== t) continue;
          if (at < start || at >= to) continue;
          const set = byStart.get(at) ?? new Set<string>();
          for (const it of items) set.add(idOf(it.serviceProviderId));
          byStart.set(at, set);
        }
      }
    });
    const slots = [...byStart.entries()]
      .sort(([a], [b]) => a - b)
      .map(([at, who]) => {
        const p = localParts(at, timeZone);
        return { start: isoSeconds(at), end: isoSeconds(at + length), date: p.date, local_time: hhmm(p.minutes), staff_ids: [...who], methods: METHODS };
      });
    return { slots, names };
  }
  const shown = (s: Slot) => ({ start: s.start, end: s.end, date: s.date, local_time: s.local_time, ...(s.staff_ids.length ? { staff_ids: s.staff_ids } : {}), methods: s.methods });

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const o = await serviceAt(conn, a.service);
    const performer = a.staff ? performerOf(o, a.staff) : undefined;
    if (a.staff && !performer) throw bad("staff is not someone who performs this service (see /v1/staff).");
    const length = performer && okLength(performer.durationMinutes) ? performer.durationMinutes : o.duration;
    if (a.duration !== undefined && a.duration !== length) throw bad("duration is not one of the service's durations.");
    const timeZone = a.timezone ?? conn.timeZone;
    const { slots } = await slotsOf(conn, o, localDay(a.from, timeZone).start, localDay(a.to, timeZone).end, timeZone, performer);
    return json(200, { service: a.service, from: a.from, to: a.to, timezone: timeZone, duration_minutes: length, slots: slots.slice(0, MAX_SLOTS).map(shown), more: slots.length > MAX_SLOTS });
  }

  // ---------- the offer and the hand-off ----------

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r: ApptRequest = readApptRequest(body, now());
    const o = await serviceAt(conn, r.service);
    const performer = r.staff ? performerOf(o, r.staff) : undefined;
    if (r.staff && !performer) return json(200, { state: "unavailable", reason: "unknown_staff" });
    const length = performer && okLength(performer.durationMinutes) ? performer.durationMinutes : o.duration;
    if (r.duration !== undefined && r.duration !== length) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const day = localDay(localParts(Date.parse(r.start), conn.timeZone).date, conn.timeZone);
    const { slots, names } = await slotsOf(conn, o, day.start, day.end, conn.timeZone, performer);
    const hit = slots.find((s) => s.start === r.start);
    if (!hit) {
      const target = Date.parse(r.start);
      const alternatives = slots
        .sort((x, y) => Math.abs(Date.parse(x.start) - target) - Math.abs(Date.parse(y.start) - target))
        .slice(0, 3)
        .map(({ start, date, local_time }) => ({ start, date, local_time }));
      return json(200, { state: "unavailable", reason: "not_open", alternatives });
    }
    const price = performer ? performerPrice(o.raw, performer) : servicePrice(o);
    const staffName = performer ? plain(names.get(performer.serviceProviderId) ?? "", 120) : "";
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: {
        service: { id: o.id, name: o.name },
        ...(performer && staffName ? { staff: { id: r.staff, name: staffName } } : {}),
        start: hit.start,
        end: hit.end,
        date: hit.date,
        local_time: hit.local_time,
        timezone: conn.timeZone,
        duration_minutes: length,
      },
      price: price ? { currency: price.currency, minor_unit: true, exact: true, total: price.total } : null,
      booking: { methods: METHODS },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  /** partner_link only: the customer books, and pays when the business asks, on its own Vagaro booking page. */
  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => ({ state: "redirect", url: kit.links.mint(conn, conn.bookingUrl, now() + LINK_MS) }),
    });
    return json(200, answer);
  }

  // Nothing is made through this adapter: no appointment id is ever handed out, so none opens.
  const appointmentState = async (_conn: Connected, _id: string): Promise<Response> => {
    throw unknownAppointment();
  };
  const cancel = async (_conn: Connected, _id: string): Promise<Response> => {
    throw unknownAppointment();
  };

  const handle = createApptApp<Connection>(kit, {
    connect,
    disconnected: (conn) => {
      serviceCache.delete(conn.id);
      staffCache.delete(conn.id);
    },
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

/** The appt/1 adapter as a server runs it. Every business brings its own client ID and secret: nothing of the operator's is needed. */
export const vagaro: AdapterModule = { id: "vagaro", create: (env, deps) => createVagaro(env, deps) };
