/**
 * The appt/1 adapter for Boulevard (DRAFT contract: ../../kit/contracts/appt-1.md), on Boulevard's 2026-06 GraphQL
 * APIs (README: How Boulevard maps to appt/1).
 *
 *   location      Client API `business` and its location: name, time zone, address, hours, online booking
 *   services      a cart's menu (`createCart` ... `availableCategories`): bookable items, their lengths, list prices
 *                 and staff variants
 *   staff         the staff variants' staff
 *   availability  a cart holding the service (`addCartSelectedBookableItem`), then `cartBookableDates` and, one date
 *                 after the other as Boulevard asks, `cartBookableTimes`
 *   quote         the same times for the day asked: a signed offer when the start is one of them
 *   appointment   instant: a new cart with the customer (`clientInformation`), the item, the time reserved
 *                 (`reserveCartBookableItems`) and `checkoutCart`; partner_link: the business's own booking page
 *   state         Admin API `appointment`; cancel `cancelAppointment`; reschedule `appointmentRescheduleAvailableTimes`
 *                 and `appointmentReschedule`
 *
 * Nothing is stored but what the kit stores: the connection is in its token, an offer in its signature, an
 * appointment in its id (Boulevard's appointment id, tagged for this connection).
 */
import { AdapterError, addDays, bad, cap, contractOffers, createApptApp, createKit, hhmm, isoSeconds, json, localParts, placeOnce, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, readNote, unknownAppointment, validZone, type AdapterModule, type ApptMethod, type ApptRequest, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { BlvdError, BoulevardClient, type Tokens, type BlvdAppointment, type BlvdBusiness, type BlvdCart, type BlvdLocation, type BlvdTime, type BlvdVariant } from "./boulevard.ts";
import { loadConfig } from "./config.ts";
import { connectBusiness, type Connection } from "./connection.ts";
import { addressOf, hoursOf, https, itemsOf, listPrice, methodsOf, serviceOf, staffList, variantFor, type Item, type Terms } from "./services.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** The business and the menu are read again when older than a minute. */
const READ_TTL_MS = 60_000;
/** A cart holding one service (and staff variant) is used for its times for ten minutes; it reserves nothing. */
const CART_TTL_MS = 10 * 60_000;
const MAX_CACHED = 2_000;
const MAX_SLOTS = 500;
/** Availability stops asking Boulevard for more dates after this long, and says `more` (BizPlug waits 8 seconds). */
const AVAILABILITY_BUDGET_MS = 5_500;
/** A partner_link stays open this long: the customer finishes on the business's page. */
const LINK_MS = 60 * 60_000;
/** Marks the cart an offer was checked out with, so a retry looks there first. */
const TRIED_MS = 24 * 3600_000;
const CANCEL_NOTE = "Cancelled by the customer through BizPlug.";

const iso = (ms: number) => isoSeconds(ms);

type Slot = { start: string; end: string; date: string; local_time: string; methods: ApptMethod[]; timeId: string };

/** A little cache with a lifetime and a size. */
function cacheOf<V>(ttl: number) {
  const m = new Map<string, { at: number; v: V }>();
  return {
    get(k: string, now: number) {
      const hit = m.get(k);
      return hit && now - hit.at < ttl && now >= hit.at ? hit.v : undefined;
    },
    set(k: string, v: V, now: number) {
      m.delete(k);
      if (m.size >= MAX_CACHED) m.delete(m.keys().next().value!);
      m.set(k, { at: now, v });
    },
    drop(prefix: string) {
      for (const k of m.keys()) if (k === prefix || k.startsWith(`${prefix} `)) m.delete(k);
    },
  };
}

/** "Ana Maria Silva" as Boulevard's first and last name: the last word is the last name. */
function names(full: string): { firstName: string; lastName?: string } {
  const words = full.trim().split(/\s+/);
  return words.length > 1 ? { firstName: words.slice(0, -1).join(" "), lastName: words.at(-1)! } : { firstName: words[0] };
}
/** A phone number as Boulevard's `PhoneNumber` takes it (E.164), or nothing: a number it cannot read fails the whole mutation. */
const e164 = (p?: string) => {
  const n = (p ?? "").replace(/[\s().-]/g, "");
  return /^\+[1-9]\d{7,14}$/.test(n) ? n : undefined;
};

export function createBoulevard(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "boulevard", tokenPrefix: "bou" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const businesses = cacheOf<BlvdBusiness>(READ_TTL_MS);
  const menus = cacheOf<BlvdCart>(READ_TTL_MS);
  const carts = cacheOf<BlvdCart>(CART_TTL_MS);
  const tokens: Tokens = new Map();
  const client = (conn: Connected) => new BoulevardClient(cfg.host, conn, kit.fetch, now, tokens);

  async function businessOf(conn: Connected): Promise<{ business: BlvdBusiness; location: BlvdLocation }> {
    let business = businesses.get(conn.id, now());
    if (!business) {
      business = await client(conn).business();
      businesses.set(conn.id, business, now());
    }
    const location = (business.locations?.edges ?? []).map((e) => e?.node).find((l) => l?.id === conn.locationId);
    if (!location) throw new AdapterError("unauthorized", "This Boulevard location is gone from the business; connect again.");
    return { business, location };
  }

  /** The menu at the location: a cart Boulevard makes for reading it. */
  async function menuOf(conn: Connected): Promise<BlvdCart> {
    const hit = menus.get(conn.id, now());
    if (hit) return hit;
    const menu = await client(conn).createCart({ locationId: conn.locationId }, true);
    menus.set(conn.id, menu, now());
    return menu;
  }

  async function termsOf(conn: Connected): Promise<{ terms: Terms; items: Item[]; location: BlvdLocation; business: BlvdBusiness }> {
    const { business, location } = await businessOf(conn);
    const menu = await menuOf(conn);
    const terms: Terms = { online: location.allowOnlineBooking === true, cardRequired: menu.features?.paymentInfoRequired === true, ...(conn.bookingUrl ? { bookingUrl: conn.bookingUrl } : {}), ...(conn.currency ? { currency: conn.currency } : {}) };
    return { terms, items: itemsOf(menu).slice(0, 200), location, business };
  }

  /** The service behind an id: 404 when it is not on this location's menu. */
  async function itemOf(conn: Connected, service: string) {
    const t = await termsOf(conn);
    const item = t.items.find((i) => i.id === service);
    if (!item) throw new AdapterError("not_found", "No such service on this connection.");
    return { ...t, item };
  }

  /** A cart holding the service (with one staff member's variant), for its open times. */
  async function cartFor(conn: Connected, item: Item, variant?: BlvdVariant): Promise<BlvdCart> {
    const key = `${conn.id} ${item.id} ${variant?.id ?? ""}`;
    const hit = carts.get(key, now());
    if (hit) return hit;
    const c = client(conn);
    const fresh = await c.createCart({ locationId: conn.locationId }, false);
    const cart = await c.addItem(fresh.id, item.id, variant?.id);
    carts.set(key, cart, now());
    return cart;
  }

  /** The length of an appointment: the staff member's, the service's when it is one for everyone, else the longest. */
  const lengthOf = (item: Item, variant?: BlvdVariant) => variant?.duration ?? (item.listDurationRange!.variable ? item.listDurationRange!.max : item.listDurationRange!.min);

  /** The staff variant asked for: undefined without staff, null when that person does not give the service. */
  const variantOf = (item: Item, staff?: string) => (staff ? (variantFor(item, staff) ?? null) : undefined);

  /** The offered length matches: none asked, or the one this service and person take. */
  const durationOk = (item: Item, variant: BlvdVariant | undefined, d?: number) => d === undefined || d === (variant?.duration ?? item.listDurationRange!.min) || (!variant && !item.listDurationRange!.variable && d === item.listDurationRange!.min);

  /** Open times of one local date, read in `tz`, as instants on that date. */
  function timesToSlots(times: BlvdTime[], tz: string, days: Set<string>, length: number, methods: ApptMethod[], seen: Set<number>): Slot[] {
    const out: Slot[] = [];
    for (const t of times) {
      const at = Date.parse(t.startTime);
      if (Number.isNaN(at) || seen.has(at)) continue;
      const p = localParts(at, tz);
      if (!days.has(p.date)) continue;
      seen.add(at);
      out.push({ start: iso(at), end: iso(at + length * 60_000), date: p.date, local_time: hhmm(p.minutes), methods, timeId: t.id });
    }
    return out;
  }

  /** The open times from local day `from` to `to` in `tz`: the dates with times first, then each date's times in turn. */
  async function slotsOf(conn: Connected, cart: BlvdCart, from: string, to: string, tz: string, length: number, methods: ApptMethod[], budget = Infinity) {
    const c = client(conn);
    const started = now();
    const days = new Set<string>();
    for (let d = from; d <= to; d = addDays(d, 1)) days.add(d);
    const dates = [...new Set(await c.bookableDates(cart.id, from, to, tz))].filter((d) => days.has(d)).sort();
    const seen = new Set<number>();
    const out: Slot[] = [];
    let more = false;
    for (const date of dates) {
      // Boulevard asks for one query after the other, never in parallel ("Query sequentially").
      if (Date.now() - started > budget || out.length > MAX_SLOTS) {
        more = true;
        break;
      }
      out.push(...timesToSlots(await c.bookableTimes(cart.id, date, tz), tz, days, length, methods, seen));
    }
    out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    return { slots: out, more: more || out.length > MAX_SLOTS };
  }

  async function status(conn: Connected) {
    const { items, location } = await termsOf(conn);
    return json(200, { ok: true, label: cap(`Boulevard: ${location.name || conn.name} (${items.length} services)`, 120), services: items.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const { terms, location: l, business } = await termsOf(conn);
    const hours = l.tz === conn.timeZone ? hoursOf(l) : [];
    const address = addressOf(l);
    const website = https(l.website) ?? https(business.website);
    const phone = typeof l.phoneNumber === "string" && l.phoneNumber.trim() ? l.phoneNumber.trim().slice(0, 40) : business.phoneNumber?.trim() ? business.phoneNumber.trim().slice(0, 40) : "";
    return json(200, {
      id: l.id,
      name: cap(l.name || conn.name, 120),
      timezone: conn.timeZone,
      ...(terms.currency ? { currency: terms.currency } : {}),
      ...(address ? { address } : {}),
      ...(phone ? { phone } : {}),
      ...(website ? { website } : {}),
      ...(terms.bookingUrl ? { booking_url: terms.bookingUrl } : {}),
      ...(hours.length ? { hours } : {}),
      methods: methodsOf(terms),
    });
  }

  async function services(conn: Connected) {
    const { terms, items } = await termsOf(conn);
    return json(200, { services: items.map((i) => serviceOf(i, terms)) });
  }

  async function staff(conn: Connected) {
    const { items } = await termsOf(conn);
    return json(200, { staff: staffList(items) });
  }

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const { item, terms } = await itemOf(conn, a.service);
    const methods = methodsOf(terms);
    if (!methods.length) throw bad("This service is not booked online; the customer contacts the business.");
    const variant = variantOf(item, a.staff);
    if (variant === null) throw bad("staff does not give this service.");
    if (!durationOk(item, variant, a.duration)) throw bad("duration is not one of the service's durations.");
    const tz = a.timezone ?? conn.timeZone;
    const length = lengthOf(item, variant);
    const cart = await cartFor(conn, item, variant);
    const { slots, more } = await slotsOf(conn, cart, a.from, a.to, tz, length, methods, AVAILABILITY_BUDGET_MS);
    return json(200, {
      service: a.service,
      from: a.from,
      to: a.to,
      timezone: tz,
      duration_minutes: length,
      slots: slots.slice(0, MAX_SLOTS).map(({ timeId: _, ...s }) => ({ ...s, ...(variant ? { staff_ids: [a.staff!] } : {}) })),
      more,
    });
  }

  /** The time asked for, if it is open now, and up to three open times of the same service nearest to it. */
  async function find(conn: Connected, cart: BlvdCart, r: ApptRequest, length: number, methods: ApptMethod[]) {
    const day = localParts(Date.parse(r.start), conn.timeZone).date;
    const first = await slotsOf(conn, cart, day, day, conn.timeZone, length, methods);
    const hit = first.slots.find((s) => s.start === r.start);
    if (hit) return { hit, alternatives: [] };
    const later = await slotsOf(conn, cart, addDays(day, 1), addDays(day, 2), conn.timeZone, length, methods);
    const target = Date.parse(r.start);
    const alternatives = [...first.slots, ...later.slots]
      .sort((x, y) => Math.abs(Date.parse(x.start) - target) - Math.abs(Date.parse(y.start) - target))
      .slice(0, 3)
      .map((s) => ({ start: s.start, date: s.date, local_time: s.local_time }));
    return { hit: undefined, alternatives };
  }

  /** How a service is booked once it is in a cart: a required booking question sends it to the business's page. */
  function cartMethods(terms: Terms, cart: BlvdCart): ApptMethod[] {
    const asks = cart.features?.bookingQuestionsEnabled === true && (cart.bookingQuestions ?? []).some((q) => q?.required === true);
    const card = terms.cardRequired || cart.features?.paymentInfoRequired === true;
    return methodsOf({ ...terms, cardRequired: card || asks });
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readApptRequest(body, now());
    const { item, terms } = await itemOf(conn, r.service);
    if (!methodsOf(terms).length) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    const variant = variantOf(item, r.staff);
    if (variant === null) return json(200, { state: "unavailable", reason: "unknown_staff" });
    if (!durationOk(item, variant, r.duration)) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const cart = await cartFor(conn, item, variant);
    const methods = cartMethods(terms, cart);
    if (!methods.length) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    const { hit, alternatives } = await find(conn, cart, r, lengthOf(item, variant), methods);
    if (!hit) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    // Without a staff member, a service whose length differs by person takes the length of who is free then, when they agree.
    let length = lengthOf(item, variant);
    if (!variant && item.listDurationRange!.variable) {
      const lengths = [...new Set((await client(conn).staffVariantsAt(cart.id, item.id, hit.timeId)).map((v) => v.duration))];
      if (lengths.length === 1) length = lengths[0];
    }
    // The cart's line total: after discounts and taxes, the price as the customer pays it; only for one price for everyone or a chosen person.
    const line = cart.selectedItems?.[0]?.lineTotal;
    const exact = conn.currency && Number.isInteger(line) && (line as number) >= 0 && (variant || listPrice(item, terms) !== null) ? (line as number) : null;
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: {
        service: { id: item.id, name: serviceOf(item, terms).name },
        ...(variant?.staff ? { staff: { id: variant.staff.id, name: cap(variant.staff.displayName ?? "", 120) } } : {}),
        start: hit.start,
        end: iso(Date.parse(hit.start) + length * 60_000),
        date: hit.date,
        local_time: hit.local_time,
        timezone: conn.timeZone,
        duration_minutes: length,
      },
      price: exact !== null ? { currency: conn.currency, minor_unit: true, exact: true, total: exact } : null,
      booking: { methods, payment: methods.includes("partner_link") ? "on_booking_page" : "at_business" },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  const answerOf = (conn: Connected, a: BlvdAppointment) => ({ state: "confirmed", id: kit.refs.mint(conn, "appt", [a.id]), start: iso(Date.parse(a.startAt)), end: iso(Date.parse(a.endAt)) });
  const timeTaken = (e: unknown) => e instanceof BlvdError && (e.code === "CART_TIME_NOT_AVAILABLE" || e.code === "CART_MISSING_ITEM_TIME");

  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const { item } = await itemOf(conn, r.service);
    if (method === "partner_link") {
      const answer = await placeOnce(kit.store, {
        key,
        method,
        expired: offers.expired(offer),
        name: cfg.name,
        work: async () => {
          if (!conn.bookingUrl) throw new AdapterError("unavailable", "This business has no booking page any more.");
          return { state: "redirect", url: kit.links.mint(conn, conn.bookingUrl, now() + LINK_MS) };
        },
      });
      return json(200, answer);
    }
    const variant = variantOf(item, r.staff);
    if (variant === null) throw bad("staff does not give this service.");
    const customer = readApptCustomer(body);
    const note = readNote(body.note, 500);
    const c = client(conn);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const tried = `tried:${key}`;
        // An earlier attempt checked this offer out and lost Boulevard's answer: its cart names what it booked.
        const before = await kit.store.get(tried);
        if (before) {
          const done = await c.cart(before);
          const mine = done?.completedAt ? done.appointments.find((a) => a && typeof a.id === "string") : undefined;
          if (mine) return answerOf(conn, mine);
        }
        const phone = e164(customer.phone);
        const cart = await c.createCart({ locationId: conn.locationId, clientInformation: { ...names(customer.name), email: customer.email, ...(phone ? { phoneNumber: phone } : {}) }, ...(note ? { clientMessage: note } : {}) }, false);
        await kit.store.set(tried, cart.id, TRIED_MS);
        await c.addItem(cart.id, item.id, variant?.id);
        const day = localParts(Date.parse(r.start), conn.timeZone).date;
        const time = (await c.bookableTimes(cart.id, day, conn.timeZone)).find((t) => Date.parse(t.startTime) === Date.parse(r.start));
        if (!time) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
        let booked: { appointments: { appointmentId: string; forCartOwner: boolean }[] };
        try {
          await c.reserve(cart.id, time.id);
        } catch (e) {
          if (timeTaken(e)) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
          if (e instanceof BlvdError) throw bad(`Boulevard refused the booking (${e.code}).`);
          throw e;
        }
        try {
          booked = await c.checkout(cart.id);
        } catch (e) {
          // Boulevard said no: the reservation would hold the time for 30 minutes more; it is given back.
          if (e instanceof BlvdError) await c.clearReservation(cart.id).catch(() => undefined);
          if (timeTaken(e)) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
          if (e instanceof BlvdError) throw bad(`Boulevard refused the booking (${e.code}).`);
          throw e;
        }
        const id = (booked.appointments.find((a) => a?.forCartOwner) ?? booked.appointments[0])?.appointmentId;
        if (typeof id !== "string") throw new AdapterError("upstream_unavailable", "Boulevard's checkout named no appointment.");
        const made = await c.appointment(id).catch(() => null);
        if (made && typeof made.startAt === "string") return answerOf(conn, made);
        return { state: "confirmed", id: kit.refs.mint(conn, "appt", [id]), start: r.start, end: iso(Date.parse(r.start) + lengthOf(item, variant) * 60_000) };
      },
    });
    return json(200, answer);
  }

  /** Boulevard's appointment behind an id; one Boulevard no longer has reads as cancelled. */
  async function appointmentOf(conn: Connected, id: string): Promise<{ boulevardId: string; a: BlvdAppointment | null }> {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    return { boulevardId: parts[0], a: await client(conn).appointment(parts[0]) };
  }

  /** Boulevard's appointment state as appt/1's (README: states). */
  function stateOf(a: BlvdAppointment | null): string {
    if (!a) return "cancelled";
    if (a.cancelled || a.state === "CANCELLED") return a.cancellation?.reason === "NO_SHOW" ? "no_show" : "cancelled";
    if (a.state === "FINAL") return "completed";
    return "confirmed";
  }

  async function appointmentState(conn: Connected, id: string) {
    const { a } = await appointmentOf(conn, id);
    const state = stateOf(a);
    if (!a) return json(200, { id, state });
    const at = Date.parse(a.startAt);
    const p = localParts(at, conn.timeZone);
    const service = a.appointmentServices?.[0]?.serviceId;
    return json(200, {
      id,
      state,
      ...(typeof service === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(service) ? { service } : {}),
      start: iso(at),
      end: iso(Date.parse(a.endAt)),
      date: p.date,
      local_time: hhmm(p.minutes),
      timezone: conn.timeZone,
    });
  }

  async function cancel(conn: Connected, id: string) {
    const { boulevardId, a } = await appointmentOf(conn, id);
    const state = stateOf(a);
    if (state === "no_show") throw new AdapterError("unavailable", "This appointment was marked a no-show; contact the business.");
    if (!a || state === "cancelled") return json(200, { state: "cancelled" });
    if (state === "completed" || a.state === "ARRIVED" || a.state === "ACTIVE" || Date.parse(a.startAt) <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
    try {
      await client(conn).cancel(boulevardId, CANCEL_NOTE);
    } catch (e) {
      if (e instanceof BlvdError) throw new AdapterError("unavailable", `Boulevard did not cancel it (${e.code}); contact the business.`);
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
    if (!methods.includes("instant")) throw bad("This offer is booked on the business's page; it cannot move an appointment.");
    const { item, location: l } = await itemOf(conn, r.service);
    const answer = await placeOnce(kit.store, {
      key,
      method: `reschedule:${parts[0]}`,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const c = client(conn);
        const current = await c.appointment(parts[0]);
        // An earlier attempt with this offer moved it and lost the answer: it is at the new time already.
        if (current && (await kit.store.get(`tried:${key}`)) && Date.parse(current.startAt) === Date.parse(r.start) && stateOf(current) === "confirmed") return { ...answerOf(conn, current), previous_id: id };
        if (!current || stateOf(current) !== "confirmed" || (current.state !== "BOOKED" && current.state !== "CONFIRMED")) throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        if (current.appointmentServices?.[0]?.serviceId !== item.id) throw bad("The offer is for another service than this appointment's.");
        if (r.staff && current.appointmentServices?.[0]?.staffId !== r.staff) throw bad("Moving keeps the appointment's staff member; ask for an offer with that person or none.");
        if (Date.parse(current.startAt) <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
        if (!l.allowOnlineRescheduling) throw new AdapterError("unavailable", "This business does not let appointments be moved online; contact the business.");
        const day = localParts(Date.parse(r.start), conn.timeZone).date;
        const time = (await c.rescheduleTimes(parts[0], day, conn.timeZone)).find((t) => Date.parse(t.startTime) === Date.parse(r.start));
        if (!time) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
        await kit.store.set(`tried:${key}`, "1", TRIED_MS);
        let moved: BlvdAppointment;
        try {
          moved = await c.reschedule(parts[0], time.bookableTimeId);
        } catch (e) {
          if (e instanceof BlvdError) throw new AdapterError("unavailable", `Boulevard did not move it (${e.code}); ask for another time.`);
          throw e;
        }
        return { ...answerOf(conn, moved), previous_id: id };
      },
    });
    return json(200, answer);
  }

  const forget = (conn: Connected) => {
    businesses.drop(conn.id);
    menus.drop(conn.id);
    carts.drop(conn.id);
  };

  const handle = createApptApp<Connection>(kit, {
    async connect(body) {
      const { conn: base, business, location: l } = await connectBusiness(body, cfg.host, kit.fetch, now, tokens);
      if (!validZone(base.timeZone)) throw bad("This Boulevard location has a time zone this adapter does not know.");
      const conn: Connected = { id: kit.tokens.newId(), ...base };
      businesses.set(conn.id, business, now());
      const { terms, items } = await termsOf(conn);
      if (!l.allowOnlineBooking) throw bad("This Boulevard location does not take appointments online: turn on online booking for it first.");
      if (!items.length) throw bad("This Boulevard location has no service that can be booked online.");
      if (!methodsOf(terms).length) throw bad("This business asks for a card at booking, which BizPlug cannot give: add booking_url, your own booking page, and services are booked there.");
      return json(200, { connection_token: kit.tokens.issue(conn), label: cap(`Boulevard: ${conn.name} (${items.length} services)`, 120) });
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
export const boulevard: AdapterModule = { id: "boulevard", create: (env, deps) => createBoulevard(env, deps) };

