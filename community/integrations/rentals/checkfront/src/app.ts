/**
 * The rental/1 adapter for Checkfront (DRAFT contract: ../../../kit/contracts/rental-1.md), over Checkfront's API 3.0
 * (src/system.ts says which page of the documentation each call follows).
 *
 *   connect       the company's Checkfront address and a token pair (API key and secret, Manage > Developer), checked
 *                 with GET /company, GET /item and GET /booking/form, sealed into the connection token. Nothing stored.
 *   locations     one: the company (GET /company), its time zone and currency. API 3.0 has no branches.
 *   resources     GET /item: enabled items rented by the day (`unit: "D"`) or by the hour (`unit: "H"`).
 *   availability  GET /item, rated, for the window: `rate.status` and `rate.available` per item.
 *   quote         GET /item/{id}, rated (the SLIP), then POST /booking/session with the SLIP: Checkfront's own
 *                 sub-total, taxes and total, signed. The session is closed again at once.
 *   book          rated again, a new session whose total must be the one signed, POST /booking/create with the
 *                 customer. A booking whose answer was lost is found with GET /booking/index first.
 *   state         GET /booking/{code}; cancel: POST /booking/{code}/update with status STOP.
 *
 * Day items are rented in 24-hour periods: [start, end) is ceil(hours / 24) days from the start's local date, as
 * Checkfront counts them (its dates are inclusive: one day is start_date = end_date). Hour items send the local
 * start and end times.
 */
import {
  AdapterError,
  RESOURCE_ID,
  addDays,
  bad,
  cap,
  createKit,
  createRentalApp,
  json,
  localDateTime,
  localTime,
  placeOnce,
  plain,
  priceable,
  publicHttps,
  readCustomer,
  readNote,
  readRentalAvailability,
  readRentalMethod,
  readRentalRequest,
  rentalOffers,
  rentalRequest,
  toMinor,
  validTimeZone,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { hostOf, loadConfig } from "./config.ts";
import { CheckfrontClient, Refused, type CfBooking, type CfCompany, type CfItem, type CfSession, type Rated } from "./system.ts";

/** The resource types of rental/1 §5 a business may say its items are. */
export const TYPES = ["desk", "office", "meeting_room", "day_pass", "vehicle", "equipment", "venue", "court", "other"] as const;

export type Connection = {
  /** The company's Checkfront host: `<company>.checkfront.com` (or a bookingplatform.app host it moved to). */
  host: string;
  apiKey: string;
  apiSecret: string;
  companyName: string;
  /** What the business rents out (rental/1 §5 `type`). */
  resourceType: (typeof TYPES)[number];
  /** The booking parameter that counts how many are rented (Manage > Settings > Configure); `qty` by default. */
  qtyParam: string;
  /** Shortest time from now a rental can start (minutes). */
  leadMinutes: number;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** Only host_confirms: Checkfront makes the booking with the status the account gives new bookings; the business confirms it there. */
const METHODS = ["host_confirms"] as const;
const PROFILE_MS = 60_000;
const MAX_REMEMBERED = 2_000;
const LOCATION = "main";
/** Units this adapter rents by: D (daily) and H (hourly). Others (nightly, timeslots...) are left out. */
const UNITS = new Set(["D", "H"]);
/** Form fields this adapter fills in at booking/create. Any other field staff must fill in stops the connection. */
const FILLED = new Set(["customer_name", "customer_email", "customer_phone", "note"]);
/** Checkfront's default statuses (booking/[booking_id]/update) in rental/1's states; a custom status is `requested`. */
const STATES: Record<string, string> = { PEND: "requested", WAIT: "requested", HOLD: "confirmed", PART: "confirmed", PAID: "confirmed", STOP: "cancelled", VOID: "cancelled" };
const DAY_MS = 86_400_000;

type Profile = { company: CfCompany; items: CfItem[] };

const ymd = (date: string) => date.replace(/-/g, "");
const field = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");

/** The rated query for an item over [start, end): its dates (and times, hourly), and the days or hours billed. */
export function ratedFor(unit: string, startMs: number, endMs: number, timeZone: string): Rated & { units: number; per: "day" | "hour" } {
  const s = localTime(startMs, timeZone);
  if (unit === "H") {
    const e = localTime(endMs, timeZone);
    return { start_date: ymd(s.date), end_date: ymd(e.date), start_time: s.time, end_time: e.time, units: Math.ceil((endMs - startMs) / 3_600_000), per: "hour" };
  }
  const days = Math.max(1, Math.ceil((endMs - startMs) / DAY_MS));
  return { start_date: ymd(s.date), end_date: ymd(addDays(s.date, days - 1)), units: days, per: "day" };
}

export function createCheckfront(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = rentalOffers(kit);
  const client = (c: { host: string; apiKey: string; apiSecret: string }) => new CheckfrontClient(c.host, c.apiKey, c.apiSecret, kit.fetch);

  /** The items this adapter can rent out: enabled (`status: "A"`), by the day or the hour, with an id and a name. */
  const rentable = (items: CfItem[]) => items.filter((x) => (x.status ?? "A") === "A" && UNITS.has(x.unit) && RESOURCE_ID.test(x.item_id) && plain(x.name, 120) && (x.unlimited || x.stock >= 1)).slice(0, 500);

  async function readProfile(conn: Connection): Promise<Profile> {
    const c = client(conn);
    const [company, items] = await Promise.all([c.company(), c.items()]);
    return { company, items: rentable(items) };
  }

  const profiles = new Map<string, { at: number; p: Profile }>();
  async function profile(conn: Connected, fresh = false): Promise<Profile> {
    const hit = profiles.get(conn.id);
    if (!fresh && hit && kit.now() - hit.at < PROFILE_MS && kit.now() >= hit.at) return hit.p;
    const p = await readProfile(conn);
    profiles.delete(conn.id);
    if (profiles.size >= MAX_REMEMBERED) profiles.delete(profiles.keys().next().value!);
    profiles.set(conn.id, { at: kit.now(), p });
    return p;
  }

  const labelOf = (p: Profile, conn: Connection) => cap(`Checkfront: ${plain(p.company.name, 60) || conn.companyName} (${p.items.length} to rent)`, 120);
  const nameOf = (x: CfItem) => cap(plain(x.name, 120), 120);
  const tooSoon = (conn: Connection, startMs: number) => startMs < kit.now() + conn.leadMinutes * 60_000;
  const locationOk = (id: string | undefined) => !id || id === LOCATION;

  // ---------- connecting ----------

  async function connect(body: Record<string, unknown>) {
    const f = body.fields as Record<string, unknown> | undefined;
    if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
    const host = hostOf(field(f, "host"), cfg.domains);
    if (!host) throw bad(`host must be your Checkfront address: <your-company>.${cfg.domains[0]}.`);
    const apiKey = field(f, "api_key");
    const apiSecret = field(f, "api_secret");
    // Printable characters only: they go into a request header.
    for (const [k, v] of [["API key", apiKey], ["API secret", apiSecret]]) if (!v || v.length > 256 || /[^\x21-\x7e]/.test(v)) throw bad(`A Checkfront ${k} is required.`);
    const type = (field(f, "resource_type") || "equipment").toLowerCase().replace(/[\s-]+/g, "_");
    if (!(TYPES as readonly string[]).includes(type)) throw bad(`resource_type must be one of ${TYPES.join(", ")}.`);
    const qtyParam = field(f, "quantity_param") || "qty";
    if (!/^[a-z0-9_]{1,40}$/i.test(qtyParam)) throw bad("quantity_param must be the id of a Checkfront booking parameter, such as qty.");
    const leadText = field(f, "lead_minutes");
    const leadMinutes = leadText ? Number(leadText) : 60;
    if (!Number.isInteger(leadMinutes) || leadMinutes < 0 || leadMinutes > 30 * 24 * 60) throw bad("lead_minutes must be a whole number of minutes, at most 43200.");
    const c = client({ host, apiKey, apiSecret });
    let company: CfCompany, items: CfItem[], form;
    try {
      [company, items, form] = await Promise.all([c.company(), c.items(), c.form()]);
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Checkfront refused this API key and secret.");
      if (e instanceof Refused) throw bad(e.answered === 404 ? `No Checkfront account answers at ${host}.` : `Checkfront did not open this account (${e.answered}).`);
      throw e;
    }
    if (!priceable(company.currency)) throw bad(`This account's prices are in ${plain(company.currency, 10) || "no currency"}, which cannot be passed on exactly.`);
    if (!validTimeZone(company.timezone)) throw bad("This Checkfront account has no time zone this adapter knows.");
    const usable = rentable(items);
    if (!usable.length) throw bad("This Checkfront account has no enabled item rented by the day or by the hour.");
    // A booking/create would fail on every booking: say which fields, now, rather than in a chat.
    const missing = form.filter((x) => x.staffRequired && !FILLED.has(x.id)).map((x) => plain(x.label, 60) || x.id);
    if (missing.length) throw bad(`Your Checkfront booking form requires ${missing.slice(0, 5).join(", ")} from staff; make them optional for staff (Manage > Layout > Booking Form), then connect again.`);
    const conn: Connected = { id: kit.tokens.newId(), host, apiKey, apiSecret, companyName: cap(plain(company.name, 80) || host, 80), resourceType: type as Connection["resourceType"], qtyParam, leadMinutes };
    const p = { company, items: usable };
    profiles.set(conn.id, { at: kit.now(), p });
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(p, conn) });
  }

  // ---------- reading ----------

  async function status(conn: Connected) {
    const p = await profile(conn, true);
    return json(200, { ok: p.items.length > 0, label: labelOf(p, conn), resources: p.items.length, billing: { state: "free" } });
  }

  async function locations(conn: Connected) {
    const { company: c } = await profile(conn);
    const country = typeof c.country_id === "string" && /^[A-Za-z]{2}$/.test(c.country_id) ? { country: c.country_id.toUpperCase() } : {};
    const address = { ...(plain(c.address, 200) ? { line1: plain(c.address, 200) } : {}), ...(plain(c.city, 100) ? { city: plain(c.city, 100) } : {}), ...(plain(c.postal_zip, 20) ? { postal_code: plain(c.postal_zip, 20) } : {}), ...country };
    const phone = plain(c.phone, 40);
    return json(200, {
      locations: [{ id: LOCATION, name: cap(plain(c.name, 120) || conn.companyName, 120), timezone: c.timezone, currency: c.currency, ...(Object.keys(address).length ? { address } : {}), ...(phone ? { phone } : {}), pickup: true, return: true }],
      methods: METHODS,
      lead_minutes: conn.leadMinutes,
    });
  }

  async function resources(conn: Connected, url: URL) {
    const p = await profile(conn);
    if (!locationOk(url.searchParams.get("location") ?? undefined)) throw bad("location must be an id from /v1/locations.");
    return json(200, {
      currency: p.company.currency,
      minor_unit: true,
      // Unrated items carry no price: `rates` is empty and the quote is Checkfront's own price, taxes shown in it.
      prices_include_tax: false,
      resources: p.items.map((x) => {
        const description = plain(x.summary, 1000);
        const images = x.image.map((i) => publicHttps(i.url || i.url_medium)).filter((u): u is URL => u !== null).map((u) => u.toString()).slice(0, 5);
        const hourly = x.unit === "H";
        return {
          id: x.item_id,
          kind: !x.unlimited && x.stock === 1 ? "resource" : "category",
          type: conn.resourceType,
          name: nameOf(x),
          ...(description ? { description } : {}),
          ...(images.length ? { image_urls: images } : {}),
          locations: [LOCATION],
          ...(x.unlimited ? {} : { quantity: x.stock }),
          spans: hourly ? ["hours"] : ["days"],
          min_minutes: hourly ? 60 : 1440,
          step_minutes: hourly ? 60 : 1440,
          rates: [],
          deposit: null,
          extras: [],
          available: true,
        };
      }),
    });
  }

  async function availability(conn: Connected, url: URL) {
    const a = readRentalAvailability(url, kit.now());
    const p = await profile(conn);
    if (!locationOk(a.location)) throw bad("location must be an id from /v1/locations.");
    const asked = a.resource ? p.items.filter((x) => x.item_id === a.resource) : p.items;
    if (a.resource && !asked.length) throw new AdapterError("not_found", "No such resource on this connection.");
    const tz = p.company.timezone;
    const soon = tooSoon(conn, a.startMs);
    const rates = new Map<string, { status: string; available: number | null }>();
    if (!soon) {
      // One rated call per unit: day items and hour items are asked differently.
      for (const unit of UNITS) {
        const ids = asked.filter((x) => x.unit === unit).map((x) => x.item_id);
        for (let i = 0; i < ids.length; i += 50) {
          const got = await client(conn).rates(ids.slice(i, i + 50), ratedFor(unit, a.startMs, a.endMs, tz), { [conn.qtyParam]: a.quantity });
          for (const [id, r] of got) rates.set(id, r);
        }
      }
    }
    const results = asked.map((x) => {
      const r = rates.get(x.item_id);
      const free = r?.status === "AVAILABLE" && (r.available === null || r.available >= a.quantity);
      const reason = soon ? "too_soon" : free ? null : "booked";
      const count = !x.unlimited && r && r.available !== null ? { quantity_available: Math.max(0, r.available) } : {};
      return { resource: x.item_id, location: LOCATION, timezone: tz, available: !reason, ...(reason ? { reason } : {}), ...count };
    });
    return json(200, { start: a.start, end: a.end, quantity: a.quantity, results });
  }

  // ---------- quote ----------

  type Price = { total: number; subtotal: number; lineTotal: number; taxes: { label: string; amount: number; included: boolean }[] };

  /** Checkfront's totals for a session holding exactly this item, exact; null when they cannot be passed on as they are. */
  function priceOf(s: CfSession, itemId: string, currency: string): Price | null {
    const m = (v: unknown) => (v === undefined || v === null || v === "" ? 0 : toMinor(v, currency));
    const main = s.lines.find((l) => l.item_id === itemId);
    const lineTotal = main ? m(main.item_total) : null;
    // A package or add-on Checkfront put in with its own price: not something BizPlug asked for, so no quote.
    if (s.lines.some((l) => l !== main && (m(l.item_total) ?? 1) !== 0)) return null;
    const [subtotal, tax, taxIncluded, discount, total] = [m(s.sub_total), m(s.tax_total), m(s.tax_inc_total), m(s.discount), m(s.total)];
    if (lineTotal === null || subtotal === null || tax === null || taxIncluded === null || discount === null || total === null) return null;
    if (lineTotal !== subtotal || discount !== 0 || tax < 0 || taxIncluded < 0 || total !== subtotal + tax || total <= 0) return null;
    return { total, subtotal, lineTotal, taxes: [...(tax > 0 ? [{ label: "Tax", amount: tax, included: false }] : []), ...(taxIncluded > 0 ? [{ label: "Tax included", amount: taxIncluded, included: true }] : [])] };
  }

  type Priced = { item: CfItem; when: ReturnType<typeof ratedFor>; session: CfSession; price: Price };
  type Refusal = { state: "unavailable" | "unknown"; reason: string };

  /** The rental rated by Checkfront and put in a session for its totals. The caller ends the session. */
  async function rateAndPrice(conn: Connected, p: Profile, item: CfItem, startMs: number, endMs: number, quantity: number): Promise<Priced | Refusal> {
    const when = ratedFor(item.unit, startMs, endMs, p.company.timezone);
    const c = client(conn);
    const rate = await c.rate(item.item_id, when, { [conn.qtyParam]: quantity });
    if (!rate) return { state: "unknown", reason: "Checkfront gave no rate for this item." };
    if (rate.available !== null && rate.available < quantity && !item.unlimited) return { state: "unavailable", reason: "booked" };
    if (rate.status !== "AVAILABLE" || !rate.slip) return { state: "unknown", reason: cap(`Checkfront did not offer this item for that time (${plain(rate.status, 40) || "no status"}).`, 200) };
    const session = await c.session(rate.slip);
    const price = priceOf(session, item.item_id, p.company.currency);
    if (!price) {
      await c.endSession(session.id);
      return { state: "unknown", reason: "Checkfront gave a price that cannot be passed on exactly." };
    }
    return { item, when, session, price };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readRentalRequest(body, kit.now());
    const p = await profile(conn);
    const no = (reason: string) => json(200, { state: "unavailable", reason });
    const item = p.items.find((x) => x.item_id === r.resource);
    if (!item) return no("unknown_resource");
    if (r.extras.length) return no("unknown_extra");
    if (!locationOk(r.location)) throw bad("location must be an id from /v1/locations.");
    if (!locationOk(r.return_location)) return no("one_way_not_offered");
    if (tooSoon(conn, r.startMs)) return no("too_soon");
    if (item.unit === "H" && r.minutes % 60) return no("too_short");
    const got = await rateAndPrice(conn, p, item, r.startMs, r.endMs, r.quantity);
    if ("state" in got) return json(200, got);
    await client(conn).endSession(got.session.id);
    const { price, when } = got;
    const cur = p.company.currency;
    const tz = p.company.timezone;
    const where = { id: LOCATION, name: cap(plain(p.company.name, 120) || conn.companyName, 120) };
    const offer = {
      ...offers.draft(conn, rentalRequest(r), { keep: { t: price.total } }),
      availability: { available: true },
      rental: { resource: { id: item.item_id, name: nameOf(item), type: conn.resourceType }, timezone: tz, local_start: localDateTime(r.startMs, tz), local_end: localDateTime(r.endMs, tz), location: where, return_location: where },
      // Checkfront prices by its own rules (seasons, tiers per quantity): the line is its total, not a unit price.
      lines: [{ kind: "rental", id: item.item_id, label: cap(`${nameOf(item)}, ${when.units} ${when.per}${when.units === 1 ? "" : "s"}`, 200), quantity: r.quantity, total: price.lineTotal }],
      price: { currency: cur, minor_unit: true, exact: true, tax_included: true, subtotal: price.subtotal, charges: [], discounts: [], taxes: price.taxes, total: price.total },
      booking: { methods: METHODS, payment: "with_business" },
    };
    return json(200, { state: "quoteable", offer: offers.sign(offer) });
  }

  // ---------- booking ----------

  const stateOf = (b: CfBooking) => STATES[b.status_id] ?? "requested";

  async function book(conn: Connected, body: Record<string, unknown>) {
    const method = readRentalMethod(body, METHODS);
    const { offer, kept, key } = offers.read<{ t: number }>(conn, body.offer);
    const r = readRentalRequest(body, kit.now());
    if (!offers.same(offer, rentalRequest(r))) throw bad("The rental is not the one quoted.");
    const customer = readCustomer(body);
    const note = readNote(body.note, 500);
    const c = client(conn);
    const since = Math.floor(Date.parse(String(offer.generated_at)) / 1000) - 60;
    const made = (code: string) => ({ state: "requested", id: kit.refs.mint(conn, "rental", [code]) });
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // A booking an earlier attempt made (its answer lost) is found: same customer, same item, made since the quote.
        const earlier = (await c.find({ email: customer.email, itemId: r.resource, since })).find((b) => b.status_id !== "STOP" && b.status_id !== "VOID");
        if (earlier) return made(earlier.code);
        const p = await profile(conn, true);
        const item = p.items.find((x) => x.item_id === r.resource);
        if (!item) throw new AdapterError("unavailable", "This item is no longer rented out; ask for another.");
        const got = await rateAndPrice(conn, p, item, r.startMs, r.endMs, r.quantity);
        if ("state" in got) throw new AdapterError("unavailable", "This is no longer free for that time; ask for another.");
        if (got.price.total !== kept.t) {
          await c.endSession(got.session.id);
          throw new AdapterError("unavailable", "Checkfront's price changed since the quote; ask for a new one.");
        }
        const form: Record<string, string> = {
          customer_name: customer.name,
          customer_email: customer.email,
          ...(customer.phone ? { customer_phone: customer.phone } : {}),
          note: cap([note, "Booked through BizPlug."].filter(Boolean).join("\n"), 1000),
        };
        let code: string;
        try {
          code = await c.create(got.session.id, form);
        } catch (e) {
          await c.endSession(got.session.id);
          // Checkfront said no: nothing was made, so the offer may be tried again.
          if (e instanceof Refused) throw new AdapterError("unavailable", cap(`Checkfront did not take the booking${e.details ? `: ${plain(e.details, 120)}` : ""}.`, 200));
          throw e;
        }
        return made(code);
      },
    });
    profiles.delete(conn.id);
    return json(200, answer);
  }

  async function bookingOf(conn: Connected, id: string): Promise<CfBooking> {
    const parts = kit.refs.open(conn, "rental", id);
    if (!parts) throw new AdapterError("not_found", "No such booking on this connection.");
    const b = await client(conn).booking(parts[0]);
    if (!b) throw new AdapterError("not_found", "Checkfront knows no such booking.");
    return b;
  }

  async function bookingState(conn: Connected, id: string) {
    const b = await bookingOf(conn, id);
    // Checkfront's start and end are its booking dates, not the times rented: left out rather than half true.
    return json(200, { id, state: stateOf(b) });
  }

  async function cancel(conn: Connected, id: string) {
    const b = await bookingOf(conn, id);
    const state = stateOf(b);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (b.start_date !== undefined && b.start_date * 1000 <= kit.now()) throw new AdapterError("unavailable", "This rental has started; contact the business.");
    try {
      await client(conn).setStatus(b.code, "STOP");
    } catch (e) {
      if (e instanceof Refused) throw new AdapterError("unavailable", "Checkfront did not cancel this booking; contact the business.");
      throw e;
    }
    profiles.delete(conn.id);
    return json(200, { state: "cancelled" });
  }

  const handle = createRentalApp<Connection>(kit, {
    connect,
    disconnected: (conn) => void profiles.delete(conn.id),
    status,
    locations,
    resources,
    availability,
    quote,
    book,
    bookingState,
    cancel,
  });
  return { handle, cfg, kit, contract: "rental/1" };
}

/** The adapter as a server runs it. */
export const checkfront: AdapterModule = { id: "checkfront", create: (env, deps) => createCheckfront(env, deps) };
