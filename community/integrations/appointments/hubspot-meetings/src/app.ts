/**
 * The appt/1 adapter for HubSpot Meetings, the scheduling pages of HubSpot (DRAFT contract: ../../kit/contracts/appt-1.md).
 *
 *   services      GET /scheduler/2026-09/meetings/meeting-links, and each page's GET .../book/{slug} (durations, form,
 *                 consent, offline): one service per scheduling page (README: the mapping)
 *   location      GET /account-info/2026-09/details (account, time zone) and the pages' branding (name, address)
 *   availability  GET .../book/availability-page/{slug}?timezone=..&monthOffset=..: the months that hold the local days
 *                 asked for, the times of the length asked, read again as UTC instants
 *   quote         the same times, for the day asked and the next two: a signed offer when the time is one of them
 *   appointment   instant / host_confirms: POST /scheduler/2026-09/meetings/meeting-links/book. partner_link: the page.
 *   state         POST /crm/objects/2026-09/meetings/search: the CRM meeting the booking logged on the contact, and
 *                 its outcome
 *   cancel        HubSpot's meetings API cannot cancel a booking: 409, the customer contacts the business
 *
 * No reschedule: HubSpot's documentation says rescheduling is not supported through this API.
 */
import { AdapterError, bad, cap, contractOffers, createApptApp, createKit, isoSeconds, json, localDay, localParts, hhmm, placeOnce, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, unknownAppointment, addDays, type AdapterModule, type ApptMethod, type ApptRequest, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { HubspotClient, HubspotError, type HsBooked, type HsLink } from "./hubspot.ts";
import { loadConfig } from "./config.ts";
import { connectAccount, type Connection } from "./connection.ts";
import { brandOf, lengthsOf, methodsOf, needsConsent, pageAt, phoneField, phoneRequired, serviceOf, type Page } from "./links.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const PAGES_TTL_MS = 60_000;
const MAX_CACHED = 2_000;
/** At most this many scheduling pages are read for one connection (each is one call to HubSpot). */
const MAX_PAGES = 25;
const MAX_SLOTS = 500;
/** A partner_link stays open this long: the customer finishes on the business's page. */
const LINK_MS = 60 * 60_000;
/** Marks an offer that was sent to HubSpot, so a retry looks for what it may have made first. */
const TRIED_MS = 24 * 3600_000;

const iso = (ms: number) => isoSeconds(ms);
const monthIndex = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;

type Slot = { start: string; end: string; date: string; local_time: string; methods: ApptMethod[] };

/** "Ana Maria Silva": first name "Ana Maria", last name "Silva"; one word is a first name alone. */
export function splitName(name: string): { firstName: string; lastName: string } {
  const n = name.trim().replace(/\s+/g, " ");
  const at = n.lastIndexOf(" ");
  return at > 0 ? { firstName: n.slice(0, at), lastName: n.slice(at + 1) } : { firstName: n, lastName: "" };
}

export function createHubspotMeetings(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env, { id: "hubspot-meetings", tokenPrefix: "bph" });
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;
  const cache = new Map<string, { at: number; pages: Page[] }>();
  const client = (conn: Connected) => new HubspotClient(cfg.hubspotApi, conn.key, kit.fetch);

  /** The scheduling pages offered and what HubSpot says about each, read again when older than a minute. */
  async function pagesOf(conn: Connected, links?: HsLink[]): Promise<Page[]> {
    const hit = cache.get(conn.id);
    if (!links && hit && now() - hit.at < PAGES_TTL_MS && now() >= hit.at) return hit.pages;
    const c = client(conn);
    const all = links ?? (await c.meetingLinks());
    const chosen = all.filter((l) => !conn.only || conn.only.includes(l.id)).slice(0, MAX_PAGES);
    const pages = await Promise.all(chosen.map(async (link) => ({ link, info: await c.bookingInfo(link.slug, conn.timeZone) })));
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), pages });
    return pages;
  }

  /** The page behind a service id: 404 when it is not one this connection offers. */
  async function pageOf(conn: Connected, service: string): Promise<Page> {
    const p = (await pagesOf(conn)).find((x) => x.link.id === service);
    if (!p) throw new AdapterError("not_found", "No such service on this connection.");
    return p;
  }

  const durationOk = (p: Page, d?: number) => d === undefined || lengthsOf(p.info).includes(d);
  const lengthOf = (p: Page, d?: number) => d ?? lengthsOf(p.info)[0];

  /**
   * The open times of a page from the start of local day `from` to the end of local day `to`, read in `timeZone`.
   * HubSpot answers a month at a time (the current month in the time zone asked, or `monthOffset` later); each time is
   * read again as an instant, and only those inside the days asked for are kept.
   */
  async function slotsOf(conn: Connected, p: Page, from: string, to: string, timeZone: string, duration?: number): Promise<Slot[]> {
    const start = localDay(from, timeZone).start;
    const end = localDay(to, timeZone).end;
    const lengthMs = lengthOf(p, duration) * 60_000;
    const thisMonth = monthIndex(localParts(now(), timeZone).date);
    const offsets: number[] = [];
    for (let m = Math.max(monthIndex(from), thisMonth); m <= monthIndex(to); m++) offsets.push(m - thisMonth);
    const months = await Promise.all(offsets.map((o) => client(conn).availability(p.link.slug, timeZone, o)));
    const methods = methodsOf(p);
    const seen = new Set<number>();
    const out: Slot[] = [];
    for (const month of months) {
      const list = month.linkAvailabilityByDuration[String(lengthMs)]?.availabilities;
      for (const s of Array.isArray(list) ? list : []) {
        const at = Number(s?.startMillisUtc);
        if (!Number.isInteger(at) || at < start || at >= end || at < now() || seen.has(at)) continue;
        seen.add(at);
        const until = Number(s.endMillisUtc);
        const q = localParts(at, timeZone);
        out.push({ start: iso(at), end: iso(Number.isInteger(until) && until > at ? until : at + lengthMs), date: q.date, local_time: hhmm(q.minutes), methods });
      }
    }
    return out.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  }

  async function status(conn: Connected) {
    const services = (await pagesOf(conn)).map(serviceOf);
    return json(200, { ok: true, label: cap(`HubSpot Meetings: ${conn.name} (${services.length} scheduling pages)`, 120), services: services.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const pages = await pagesOf(conn);
    const services = pages.map(serviceOf);
    const methods = [...new Set(services.flatMap((s) => s.methods ?? []))];
    const brand = brandOf(pages[0]?.info);
    return json(200, {
      id: String(conn.portalId),
      name: brand.name || conn.name,
      timezone: conn.timeZone,
      ...(brand.address ? { address: brand.address } : {}),
      ...(brand.website ? { website: brand.website } : {}),
      methods,
    });
  }

  const services = async (conn: Connected) => json(200, { services: (await pagesOf(conn)).slice(0, 200).map(serviceOf) });

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const p = await pageOf(conn, a.service);
    if (a.staff) throw bad("This adapter has no staff to choose: leave staff out.");
    if (!serviceOf(p).bookable_online) throw bad("This service is not booked online; the customer contacts the business.");
    if (!durationOk(p, a.duration)) throw bad("duration is not one of the service's durations.");
    const timeZone = a.timezone ?? conn.timeZone;
    const slots = await slotsOf(conn, p, a.from, a.to, timeZone, a.duration);
    return json(200, { service: a.service, from: a.from, to: a.to, timezone: timeZone, duration_minutes: lengthOf(p, a.duration), slots: slots.slice(0, MAX_SLOTS), more: slots.length > MAX_SLOTS });
  }

  /** The time asked for, if it is open now, and up to three open times of the same service nearest to it. */
  async function find(conn: Connected, p: Page, r: ApptRequest) {
    const day = localParts(Date.parse(r.start), conn.timeZone).date;
    const slots = await slotsOf(conn, p, day, addDays(day, 2), conn.timeZone, r.duration);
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
    const p = await pageOf(conn, r.service);
    const s = serviceOf(p);
    if (!s.bookable_online) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    if (r.staff) return json(200, { state: "unavailable", reason: "unknown_staff" });
    if (!durationOk(p, r.duration)) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    const { hit, alternatives } = await find(conn, p, r);
    if (!hit || !hit.methods.length) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: { service: { id: s.id, name: s.name }, start: hit.start, end: hit.end, date: hit.date, local_time: hit.local_time, timezone: conn.timeZone, duration_minutes: lengthOf(p, r.duration) },
      price: null,
      booking: { methods: hit.methods, ...(s.payment ? { payment: s.payment } : {}) },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  /** The appointment id: the page, the contact and the time, tagged for this connection; `o` for an offline booking. */
  const idOf = (conn: Connected, linkId: string, contactId: string, start: number, end: number, offline: boolean) => kit.refs.mint(conn, "appt", [linkId, contactId, Math.floor(start / 1000), Math.floor(end / 1000), offline ? "o" : "c"]);

  function answerOf(conn: Connected, p: Page, made: HsBooked) {
    const start = Date.parse(made.start);
    const end = Date.parse(made.end);
    const offline = made.isOffline === true;
    return { state: offline ? "requested" : "confirmed", id: idOf(conn, p.link.id, typeof made.contactId === "string" ? made.contactId : "", start, end, offline), start: iso(start), end: iso(end) };
  }

  /** A HubSpot refusal of a booking: 409 when the time is no longer open (nothing was made), else 400. */
  async function refused(conn: Connected, p: Page, r: ApptRequest, err: HubspotError): Promise<never> {
    const { hit } = await find(conn, p, r).catch(() => ({ hit: undefined }));
    if (!hit) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
    throw bad(`HubSpot refused the booking (${err.status} ${err.category}).`);
  }

  /** The meeting an earlier attempt made and whose answer was lost: the contact with this email, with a CRM meeting at this time. */
  async function madeBefore(conn: Connected, p: Page, r: ApptRequest, email: string) {
    const c = client(conn);
    const contactId = await c.contactByEmail(email).catch(() => null);
    if (!contactId) return null;
    const start = Date.parse(r.start);
    const m = await c.meetingAt(contactId, start).catch(() => null);
    if (!m) return null;
    const end = start + lengthOf(p, r.duration) * 60_000;
    return { state: "confirmed", id: idOf(conn, p.link.id, contactId, start, end, false), start: iso(start), end: iso(end) };
  }

  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const p = await pageOf(conn, r.service);
    if (method === "partner_link") {
      const answer = await placeOnce(kit.store, {
        key,
        method,
        expired: offers.expired(offer),
        name: cfg.name,
        work: async () => {
          const target = pageAt(p);
          if (!target) throw new AdapterError("unavailable", "This service has no booking page any more.");
          return { state: "redirect", url: kit.links.mint(conn, target, now() + LINK_MS) };
        },
      });
      return json(200, answer);
    }
    const customer = readApptCustomer(body, { phoneRequired: phoneRequired(p.info) });
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const tried = `tried:${key}`;
        // An earlier attempt sent this offer and lost HubSpot's answer: what it made is a CRM meeting on the contact.
        if (await kit.store.get(tried)) {
          const earlier = await madeBefore(conn, p, r, customer.email);
          if (earlier) return earlier;
        }
        await kit.store.set(tried, "1", TRIED_MS);
        const phone = phoneField(p.info);
        const checkboxes = p.info.customParams.legalConsentEnabled && !needsConsent(p.info) ? (p.info.customParams.legalConsentOptions?.communicationConsentCheckboxes ?? []) : [];
        let made: HsBooked;
        try {
          made = await client(conn).book({
            slug: p.link.slug,
            ...splitName(customer.name),
            email: customer.email,
            startTime: Date.parse(r.start),
            duration: lengthOf(p, r.duration) * 60_000,
            guestEmails: [],
            timezone: customer.timezone ?? conn.timeZone,
            ...(customer.language ? { locale: customer.language.toLowerCase() } : {}),
            likelyAvailableUserIds: [],
            formFields: phone && customer.phone ? [{ name: phone, value: customer.phone }] : [],
            // Optional communication checkboxes the customer was never shown: not consented.
            legalConsentResponses: checkboxes.filter((c) => typeof c?.communicationTypeId === "string").map((c) => ({ communicationTypeId: String(c.communicationTypeId), consented: false })),
          });
        } catch (err) {
          if (err instanceof HubspotError) return refused(conn, p, r, err);
          throw err;
        }
        if (!made || Number.isNaN(Date.parse(made.start)) || Number.isNaN(Date.parse(made.end))) throw new AdapterError("upstream_unavailable", "HubSpot's answer to the booking had no start and end.");
        return answerOf(conn, p, made);
      },
    });
    return json(200, answer);
  }

  /** HubSpot's meeting outcome as appt/1's state (README: states). */
  function stateOf(outcome: string | null | undefined, offline: boolean): string {
    switch (String(outcome ?? "").toUpperCase()) {
      case "COMPLETED":
        return "completed";
      case "NO_SHOW":
        return "no_show";
      case "CANCELED":
      case "CANCELLED":
      // Moved by the business in HubSpot: this time no longer holds, and HubSpot does not say where it went.
      case "RESCHEDULED":
        return "cancelled";
      default:
        return offline ? "requested" : "confirmed";
    }
  }

  async function appointment(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts || parts.length !== 5) throw unknownAppointment();
    const [linkId, contactId, startS, endS, flag] = parts;
    const start = Number(startS) * 1000;
    const end = Number(endS) * 1000;
    const m = contactId ? await client(conn).meetingAt(contactId, start) : null;
    return { linkId, start, end, state: stateOf(m?.properties?.hs_meeting_outcome, flag === "o"), updated: m?.properties?.hs_lastmodifieddate };
  }

  async function appointmentState(conn: Connected, id: string) {
    const a = await appointment(conn, id);
    const p = localParts(a.start, conn.timeZone);
    const updated = a.updated ? Date.parse(a.updated) : NaN;
    return json(200, { id, state: a.state, service: a.linkId, start: iso(a.start), end: iso(a.end), date: p.date, local_time: hhmm(p.minutes), timezone: conn.timeZone, ...(Number.isNaN(updated) ? {} : { updated_at: iso(updated) }) });
  }

  async function cancel(conn: Connected, id: string) {
    const a = await appointment(conn, id);
    if (a.state === "cancelled") return json(200, { state: "cancelled" });
    if (a.start <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the business.");
    throw new AdapterError("unavailable", "HubSpot's meetings API cannot cancel a booking; contact the business.");
  }

  const handle = createApptApp<Connection>(kit, {
    async connect(body) {
      const { conn: base, wanted } = await connectAccount(body, cfg.hubspotApi, kit.fetch);
      const conn: Connected = { id: kit.tokens.newId(), ...base };
      const links = await client(conn).meetingLinks();
      let only: string[] | undefined;
      if (wanted.length) {
        only = wanted.map((w) => links.find((l) => l.id === w || l.slug === w)?.id).filter((x): x is string => typeof x === "string");
        if (only.length !== wanted.length) throw bad("meeting_links names a scheduling page this HubSpot account does not have.");
      }
      const final: Connected = { ...conn, ...(only ? { only } : {}) };
      const offeredNow = (await pagesOf(final, links)).map(serviceOf);
      if (!offeredNow.some((s) => s.bookable_online)) throw bad("This HubSpot account has no scheduling page that can be booked here: add one, or choose another.");
      cache.delete(final.id);
      return json(200, { connection_token: kit.tokens.issue(final), label: cap(`HubSpot Meetings: ${final.name} (${offeredNow.length} scheduling pages)`, 120) });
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
export const hubspotMeetings: AdapterModule = { id: "hubspot-meetings", create: (env, deps) => createHubspotMeetings(env, deps) };
