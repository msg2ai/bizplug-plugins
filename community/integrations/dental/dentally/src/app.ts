/**
 * The appt/1 adapter for Dentally (DRAFT contract: ../../kit/contracts/appt-1.md), on Dentally's NexGen API.
 *
 *   services      the appointment reasons the practice chose when it connected, each with the length it gave
 *                 (GET /appointment_reasons: a reason has a name and no length)
 *   staff         GET /practitioners?is_active=true (the chosen ones, of the chosen site)
 *   location      GET /practice (name, time zone) and GET /sites (address, opening hours)
 *   availability  GET /practitioners/availabilities: each practitioner's free slots, cut into starts of the service's
 *                 length; the local days asked for, read as UTC instants
 *   quote         the same, for the day asked: a signed offer when it is one of them, with the practitioner it is for
 *   appointment   host_confirms: the patient found by email (GET /patients/search), then POST /appointments, which
 *                 Dentally makes `Pending` for the practice to confirm. partner_link: the practice's own booking page.
 *   state         GET /appointments/{id}; cancel POST /appointments/{id}/cancel; reschedule PATCH /appointments/{id}
 *
 * Nothing is stored but what the kit stores: the connection in its token, an offer in its signature, an appointment
 * in its id (Dentally's appointment id, tagged for this connection), and Dentally's access tokens, sealed.
 */
import { AdapterError, addDays, bad, cap, contractOffers, createApptApp, createKit, hhmm, isoSeconds, json, localDay, localParts, MAX_TOKEN, placeOnce, plain, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, readNote, unknownAppointment, type AdapterModule, type ApptMethod, type ApptRequest, type Conn, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { chooseReasons, choosePractitioners, chooseSite, readFields, zoneOk, type Connection } from "./connection.ts";
import { DentallyClient, DentallyError, requestToken, type Address, type Appointment, type Credentials, type Patient, type Practitioner, type Site } from "./dentally.ts";

type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };
export type { Connection };

const MAX_SLOTS = 500;
/** A partner_link stays open this long: the patient finishes on the practice's page. */
const LINK_MS = 60 * 60_000;
/** Marks an offer sent to Dentally, so a retry looks for what it may have made first. */
const TRIED_MS = 24 * 3600_000;
const CACHE_MS = 60_000;
/** Dentally's availability range: at most one week (both dates counted, seven days). */
const WEEK = 6;
/** The mark an appointment made here carries in its notes, so a retry after a lost answer finds it. */
const mark = (key: string) => `[BizPlug ${key}]`;
const DAYS: Record<string, string> = { Monday: "mon", Tuesday: "tue", Wednesday: "wed", Thursday: "thu", Friday: "fri", Saturday: "sat", Sunday: "sun" };
const ORDER = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

type Slot = { start: string; end: string; date: string; local_time: string; staff_ids: string[]; methods: ApptMethod[] };

/** Dentally's appointment state as appt/1's (README: states). */
function stateOf(a: Appointment): string {
  switch (a.state) {
    case "Pending":
      return "requested";
    case "Cancelled":
      return "cancelled";
    case "Did not attend":
      return "no_show";
    case "Completed":
      return "completed";
    default:
      // Confirmed, Arrived, In surgery: the practice has it. Dentally says when it is completed; nothing is derived.
      return "confirmed";
  }
}

const addressOf = (a: Address | null, country: string | null) => {
  if (!a) return null;
  const line1 = plain(a.address_line_1, 120);
  const out = {
    ...(line1 ? { line1 } : {}),
    ...(plain(a.address_line_2, 120) ? { line2: plain(a.address_line_2, 120) } : {}),
    ...(plain(a.locality, 80) ? { city: plain(a.locality, 80) } : {}),
    ...(plain(a.postal_code, 20) ? { postal_code: plain(a.postal_code, 20) } : {}),
    ...(country && /^[A-Z]{2}$/.test(country) ? { country } : {}),
  };
  return line1 ? out : null;
};

/** A site's weekly opening hours (Sunday to Saturday, local HH:MM, null when closed) as location hours. */
function hoursOf(s: Site | null): { day: string; open: string; close: string }[] {
  const out: { day: string; open: string; close: string }[] = [];
  for (const h of s?.opening_hours ?? []) {
    const day = DAYS[String(h.weekday)];
    const open = String(h.open_at ?? "").slice(0, 5);
    const close = String(h.close_at ?? "").slice(0, 5);
    if (day && /^\d{2}:\d{2}$/.test(open) && /^\d{2}:\d{2}$/.test(close) && open < close) out.push({ day, open, close });
  }
  return out.sort((a, b) => ORDER.indexOf(a.day) - ORDER.indexOf(b.day));
}

export function createDentally(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = contractOffers(kit, "appt_offer");
  const { now } = kit;

  // ---------- Dentally's access tokens: one per client id and secret, kept sealed in the store ----------

  const held = new Map<string, { token: string; until: number }>();
  const nameOf = (c: Credentials) => kit.secrets.name(cfg.audience, c.clientId, c.clientSecret);
  /** One request for a token at a time per credentials in this process: calls made together share it. */
  const asking = new Map<string, Promise<string>>();
  function tokenFor(c: Credentials, renew: boolean): Promise<string> {
    const name = `${nameOf(c)}${renew ? ":renew" : ""}`;
    const pending = asking.get(name);
    if (pending) return pending;
    const p = tokenOf(c, renew).finally(() => asking.delete(name));
    asking.set(name, p);
    return p;
  }
  async function tokenOf(c: Credentials, renew: boolean): Promise<string> {
    const name = nameOf(c);
    if (!renew) {
      const h = held.get(name);
      if (h && h.until > now()) return h.token;
      const kept = await kit.secrets.get(`token:${name}`).catch(() => null);
      if (kept) {
        const k = JSON.parse(kept) as { token: string; until: number };
        if (typeof k.token === "string" && k.until > now()) {
          held.set(name, k);
          return k.token;
        }
      }
    }
    const fresh = await requestToken(cfg.api, cfg.audience, c, kit.fetch);
    const entry = { token: fresh.token, until: now() + fresh.ttlMs };
    if (held.size >= 2000) held.delete(held.keys().next().value!);
    held.set(name, entry);
    await kit.secrets.set(`token:${name}`, JSON.stringify(entry), fresh.ttlMs).catch(() => console.error(`${cfg.name}: Dentally's access token could not be written to the store`));
    return entry.token;
  }
  const credentialsOf = (c: { ci?: string; cs?: string }): Credentials => (c.ci && c.cs ? { clientId: c.ci, clientSecret: c.cs } : cfg.partner!);
  const client = (c: { p: string; ci?: string; cs?: string }) => {
    const creds = credentialsOf(c);
    return new DentallyClient({ api: cfg.api, fetch: kit.fetch }, c.p, (renew) => tokenFor(creds, renew));
  };

  // ---------- what the practice offers, read again when older than a minute ----------

  const cache = new Map<string, { at: number; reasons: Map<string, string>; practitioners: Practitioner[] }>();
  async function offerOf(conn: Connected) {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < CACHE_MS && now() >= hit.at) return hit;
    const c = client(conn);
    const [reasons, practitioners] = await Promise.all([c.reasons(), c.practitioners(conn.site)]);
    const named = practitioners.filter((p) => p.name && (!conn.pr || conn.pr.includes(p.id)));
    const entry = { at: now(), reasons: new Map(reasons.map((r) => [r.id, r.name])), practitioners: named };
    cache.delete(conn.id);
    if (cache.size >= 2000) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, entry);
    return entry;
  }

  /** The services still offered: the chosen reasons that are still active. */
  async function servicesOf(conn: Connected) {
    const o = await offerOf(conn);
    const methods: ApptMethod[] = ["host_confirms", ...(conn.page ? (["partner_link"] as const) : [])];
    return conn.sv
      .filter(([id]) => o.reasons.has(id))
      .map(([id, minutes]) => ({ id, name: plain(o.reasons.get(id), 120) || "Appointment", duration_minutes: minutes, price: null, bookable_online: o.practitioners.length > 0, ...(o.practitioners.length ? { methods } : {}), staff_ids: o.practitioners.map((p) => p.id) }));
  }

  async function serviceAt(conn: Connected, id: string) {
    const s = (await servicesOf(conn)).find((x) => x.id === id);
    if (!s) throw new AdapterError("not_found", "No such service on this connection.");
    return s;
  }

  /**
   * The open starts of a service from local day `from` to local day `to`, read in `timeZone`: Dentally's free slots
   * of each practitioner (asked a week at a time, by the practice's own dates), cut into starts of the service's
   * length, kept when the whole appointment fits.
   */
  async function slotsOf(conn: Connected, minutes: number, practitioners: string[], from: string, to: string, timeZone: string, methods: ApptMethod[]): Promise<Slot[]> {
    const start = Math.max(localDay(from, timeZone).start, now());
    const end = localDay(to, timeZone).end;
    if (start >= end || !practitioners.length) return [];
    const today = localParts(now(), conn.tz).date;
    const first = localParts(start, conn.tz).date;
    let day = first < today ? today : first;
    const last = localParts(end - 1, conn.tz).date;
    const c = client(conn);
    const length = minutes * 60_000;
    const free = new Map<number, Set<string>>();
    while (day <= last) {
      const until = addDays(day, WEEK) < last ? addDays(day, WEEK) : last;
      for (const a of await c.availabilities(practitioners, day, until)) {
        if (!practitioners.includes(a.practitioner_id)) continue;
        for (let t = a.start; t + length <= a.finish; t += length) {
          if (t < start || t >= end) continue;
          (free.get(t) ?? free.set(t, new Set()).get(t)!).add(a.practitioner_id);
        }
      }
      day = addDays(until, 1);
    }
    return [...free.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([t, who]) => {
        const p = localParts(t, timeZone);
        return { start: isoSeconds(t), end: isoSeconds(t + length), date: p.date, local_time: hhmm(p.minutes), staff_ids: practitioners.filter((id) => who.has(id)), methods };
      });
  }

  // ---------- the calls ----------

  const labelOf = (name: string, n: number) => cap(`Dentally: ${plain(name, 80) || "practice"} (${n} service${n === 1 ? "" : "s"})`, 120);

  async function connect(body: Record<string, unknown>) {
    const f = readFields(body, Boolean(cfg.partner));
    const base = { p: f.practiceId, ...(f.clientId ? { ci: f.clientId, cs: f.clientSecret } : {}) };
    const c = client(base);
    let practice, reasons, sites;
    try {
      [practice, reasons, sites] = await Promise.all([c.practice(), c.reasons(), f.site ? c.sites() : Promise.resolve([] as Site[])]);
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Dentally refused these credentials for this practice: check the practice id, and that Dentally has granted this integration access to the practice.");
      if (e instanceof DentallyError) throw bad(`Dentally did not accept this practice id (${e.status}).`);
      throw e;
    }
    if (!zoneOk(practice.time_zone)) throw bad("The practice has no time zone this adapter knows.");
    const sv = chooseReasons(f.services, reasons);
    const site = f.site ? chooseSite(f.site, sites) : undefined;
    const all = await c.practitioners(site?.id);
    const pr = f.practitioners.length ? choosePractitioners(f.practitioners, all) : undefined;
    if (!all.some((p) => p.name && (!pr || pr.includes(p.id)))) throw bad("No active practitioner to book with: check the site and practitioners.");
    const conn: Connected = { id: kit.tokens.newId(), ...base, tz: practice.time_zone, name: plain(practice.name, 80), ...(site ? { site: site.id } : {}), sv, ...(pr ? { pr } : {}), ...(f.page ? { page: f.page } : {}) };
    const token = kit.tokens.issue(conn);
    if (token.length > MAX_TOKEN) throw bad("Too many services or practitioners for one connection: name fewer.");
    return json(200, { connection_token: token, label: labelOf(practice.name, sv.length) });
  }

  async function status(conn: Connected) {
    const [practice, services] = await Promise.all([client(conn).practice(), servicesOf(conn)]);
    return json(200, { ok: true, label: labelOf(practice.name, services.length), services: services.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    const c = client(conn);
    const [practice, sites] = await Promise.all([c.practice(), c.sites()]);
    // The chosen site, or the only one: a practice with several and none chosen has no one address or hours.
    const site = conn.site ? (sites.find((s) => s.id === conn.site) ?? null) : sites.length === 1 ? sites[0] : null;
    const address = addressOf(site ? site.address : practice.address, practice.country_code);
    const contact = (site ? site.contact_details : null) ?? practice.contact_details;
    const phone = plain(contact?.phone_number, 40);
    const website = contact?.website_url && /^https:\/\//.test(contact.website_url) ? cap(contact.website_url, 500) : "";
    const hours = hoursOf(site);
    return json(200, {
      id: practice.id,
      name: plain(site && sites.length > 1 ? `${practice.name}, ${site.name}` : practice.name, 120),
      timezone: conn.tz,
      ...(address ? { address } : {}),
      ...(phone ? { phone } : {}),
      ...(website ? { website } : {}),
      ...(conn.page ? { booking_url: conn.page } : {}),
      ...(hours.length ? { hours } : {}),
      methods: ["host_confirms", ...(conn.page ? ["partner_link"] : [])],
    });
  }

  const services = async (conn: Connected) => json(200, { services: await servicesOf(conn) });

  async function staff(conn: Connected) {
    const [o, list] = await Promise.all([offerOf(conn), servicesOf(conn)]);
    const ids = list.map((s) => s.id);
    return json(200, { staff: o.practitioners.slice(0, 100).map((p) => ({ id: p.id, name: plain(p.name, 120), ...(plain(p.role, 60) ? { role: plain(p.role, 60) } : {}), service_ids: ids })) });
  }

  async function availability(conn: Connected, url: URL) {
    const a = readApptAvailability(url, now());
    const s = await serviceAt(conn, a.service);
    if (!s.bookable_online) throw bad("This service is not booked online; the patient contacts the practice.");
    if (a.duration && a.duration !== s.duration_minutes) throw bad("duration is not one of the service's durations.");
    if (a.staff && !s.staff_ids.includes(a.staff)) throw new AdapterError("not_found", "No such practitioner on this connection.");
    const timezone = a.timezone ?? conn.tz;
    const slots = await slotsOf(conn, s.duration_minutes, a.staff ? [a.staff] : s.staff_ids, a.from, a.to, timezone, s.methods!);
    return json(200, { service: a.service, from: a.from, to: a.to, timezone, duration_minutes: s.duration_minutes, slots: slots.slice(0, MAX_SLOTS), more: slots.length > MAX_SLOTS });
  }

  /** The time asked for, if it is open now (for the practitioner asked, or anyone), and up to three nearest others. */
  async function find(conn: Connected, s: Awaited<ReturnType<typeof serviceAt>>, r: ApptRequest, who: string[]) {
    const day = localParts(Date.parse(r.start), conn.tz).date;
    const slots = await slotsOf(conn, s.duration_minutes, who, day, addDays(day, 1), conn.tz, s.methods ?? []);
    const target = Date.parse(r.start);
    const alternatives = slots
      .filter((x) => x.start !== r.start)
      .sort((x, y) => Math.abs(Date.parse(x.start) - target) - Math.abs(Date.parse(y.start) - target))
      .slice(0, 3)
      .map((x) => ({ start: x.start, date: x.date, local_time: x.local_time }));
    return { hit: slots.find((x) => x.start === r.start), alternatives };
  }

  async function quote(conn: Connected, body: Record<string, unknown>) {
    const r = readApptRequest(body, now());
    const s = await serviceAt(conn, r.service);
    if (!s.bookable_online) return json(200, { state: "unavailable", reason: "not_bookable_online" });
    if (r.duration && r.duration !== s.duration_minutes) return json(200, { state: "unavailable", reason: "duration_not_offered" });
    if (r.staff && !s.staff_ids.includes(r.staff)) return json(200, { state: "unavailable", reason: "unknown_staff" });
    const { hit, alternatives } = await find(conn, s, r, r.staff ? [r.staff] : s.staff_ids);
    if (!hit) return json(200, { state: "unavailable", reason: "not_open", alternatives });
    const who = (await offerOf(conn)).practitioners.find((p) => p.id === hit.staff_ids[0])!;
    const offer = {
      ...offers.draft(conn, r),
      availability: { available: true },
      appointment: { service: { id: s.id, name: s.name }, staff: { id: who.id, name: plain(who.name, 120) }, start: hit.start, end: hit.end, date: hit.date, local_time: hit.local_time, timezone: conn.tz, duration_minutes: s.duration_minutes },
      price: null,
      booking: { methods: hit.methods },
    };
    return json(200, { state: "available", offer: offers.sign(offer) });
  }

  const answerOf = (conn: Connected, a: Appointment) => ({ state: a.state === "Pending" ? "requested" : "confirmed", id: kit.refs.mint(conn, "appt", [a.id]), start: isoSeconds(a.start), end: isoSeconds(a.finish) });

  /**
   * The patient an appointment is for: Dentally's search by email is a prefix match, so the email must be the same,
   * the record active and not blocked from booking; when a family shares the email, the first name decides.
   * Dentally's POST /patients needs a date of birth, a title and an ethnicity code BizPlug does not have: a patient
   * the practice does not know yet books on its own page, or calls.
   */
  async function patientOf(conn: Connected, name: string, email: string): Promise<Patient> {
    const found = (await client(conn).patientsByEmail(email)).filter((p) => (p.email_address ?? "").trim().toLowerCase() === email.toLowerCase() && p.is_active !== false);
    const first = name.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    const one = found.length === 1 ? found : found.filter((p) => [p.first_name, p.preferred_name].some((n) => (n ?? "").trim().toLowerCase() === first));
    const newHere = conn.page ? " Book on the practice's own page, or call the practice." : " Call the practice to book.";
    if (one.length !== 1) throw bad(found.length ? `More than one patient of this practice has this email; the practice could not tell which.${newHere}` : `This email is not a patient of this practice in Dentally.${newHere}`);
    if (one[0].is_appointment_booking_prevented === true) throw bad("The practice books this patient's appointments itself; call the practice.");
    return one[0];
  }

  /** Dentally refused an appointment or a move (422 and the like): 409 when the time is no longer open, else 400. */
  async function refused(conn: Connected, s: Awaited<ReturnType<typeof serviceAt>>, r: ApptRequest, practitioner: string, err: DentallyError): Promise<never> {
    const { hit } = await find(conn, s, r, [practitioner]).catch(() => ({ hit: undefined }));
    if (!hit) throw new AdapterError("unavailable", "This time was taken since the offer; ask for another.");
    throw bad(`Dentally refused the appointment (${err.status}).`);
  }

  async function book(conn: Connected, body: Record<string, unknown>) {
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const method = readApptMethod(body, ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[]);
    const s = await serviceAt(conn, r.service);
    const appt = offer.appointment as { staff: { id: string }; date: string };
    if (method === "partner_link") {
      const answer = await placeOnce(kit.store, {
        key,
        method,
        expired: offers.expired(offer),
        name: cfg.name,
        work: async () => {
          if (!conn.page) throw new AdapterError("unavailable", "This practice has no booking page.");
          return { state: "redirect", url: kit.links.mint(conn, conn.page, now() + LINK_MS) };
        },
      });
      return json(200, answer);
    }
    const customer = readApptCustomer(body);
    const note = readNote(body.note, 500);
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const patient = await patientOf(conn, customer.name, customer.email);
        const c = client(conn);
        const tried = `tried:${key}`;
        const at = Date.parse(r.start);
        // An earlier attempt sent this offer and lost Dentally's answer: what it made carries the offer's mark.
        if (await kit.store.get(tried)) {
          const list = await c.appointments({ patient_id: patient.id, start_time_from: isoSeconds(at - 60_000), start_time_to: isoSeconds(at + 60_000) });
          const earlier = list.find((a) => (a.notes ?? "").includes(mark(key)) && a.state !== "Cancelled");
          if (earlier) return answerOf(conn, earlier);
        }
        await kit.store.set(tried, "1", TRIED_MS);
        const notes = [note, `${mark(key)} Requested online through BizPlug${customer.phone ? `; phone given: ${customer.phone}` : ""}.`].filter(Boolean).join("\n");
        let made: Appointment;
        try {
          made = await c.createAppointment({ patient_id: patient.id, practitioner_id: appt.staff.id, start_time: r.start, duration_minutes: s.duration_minutes, reason_id: s.id, notes });
        } catch (e) {
          if (e instanceof DentallyError) return refused(conn, s, r, appt.staff.id, e);
          throw e;
        }
        return answerOf(conn, made);
      },
    });
    return json(200, answer);
  }

  /** Dentally's appointment behind an id; one it no longer shows (404) reads as cancelled. */
  async function appointmentAt(conn: Connected, id: string): Promise<Appointment | null> {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    try {
      return await client(conn).appointment(parts[0]);
    } catch (e) {
      if (e instanceof DentallyError && e.status === 404) return null;
      throw e;
    }
  }

  async function appointmentState(conn: Connected, id: string) {
    const a = await appointmentAt(conn, id);
    if (!a) return json(200, { id, state: "cancelled" });
    const p = localParts(a.start, conn.tz);
    return json(200, {
      id,
      state: stateOf(a),
      ...(a.reason_id && conn.sv.some(([s]) => s === a.reason_id) ? { service: a.reason_id } : {}),
      start: isoSeconds(a.start),
      end: isoSeconds(a.finish),
      date: p.date,
      local_time: hhmm(p.minutes),
      timezone: conn.tz,
      ...(a.updated_at && !Number.isNaN(Date.parse(a.updated_at)) ? { updated_at: isoSeconds(Date.parse(a.updated_at)) } : {}),
    });
  }

  /** The cancellation reason the adapter gives: an active one of type `cancelled`, one about the patient first. */
  async function cancelReason(conn: Connected): Promise<string | null> {
    const list = (await client(conn).cancellationReasons()).filter((r) => r.type === "cancelled");
    return (list.find((r) => /patient/i.test(r.name)) ?? list[0])?.id ?? null;
  }

  async function cancel(conn: Connected, id: string) {
    const a = await appointmentAt(conn, id);
    if (!a || a.state === "Cancelled") return json(200, { state: "cancelled" });
    if ((a.state !== "Pending" && a.state !== "Confirmed") || a.start <= now()) throw new AdapterError("unavailable", "This appointment has started or passed; contact the practice.");
    const reason = await cancelReason(conn);
    if (!reason) throw new AdapterError("unavailable", "The practice has no cancellation reason set up in Dentally; contact the practice.");
    try {
      await client(conn).cancel(a.id, reason);
    } catch (e) {
      if (!(e instanceof DentallyError)) throw e;
      // Cancelled meanwhile answers 422: read it again.
      const again = await appointmentAt(conn, id);
      if (!again || again.state === "Cancelled") return json(200, { state: "cancelled" });
      throw new AdapterError("unavailable", `Dentally did not cancel it (${e.status}); contact the practice.`);
    }
    return json(200, { state: "cancelled" });
  }

  /** Capability `reschedule`: the same appointment (the same id) at the new offer's time, with its own practitioner. */
  async function reschedule(conn: Connected, id: string, body: Record<string, unknown>) {
    const parts = kit.refs.open(conn, "appt", id);
    if (!parts) throw unknownAppointment();
    const { offer, key } = offers.read(conn, body.offer);
    const r = readApptRequest(body, now());
    if (!offers.same(offer, r)) throw bad("The service or time is not the one offered.");
    const methods = ((offer.booking as { methods?: string[] } | undefined)?.methods ?? []) as string[];
    if (!methods.includes("host_confirms")) throw bad("This offer is booked on the practice's page; it cannot move an appointment.");
    const s = await serviceAt(conn, r.service);
    const answer = await placeOnce(kit.store, {
      key,
      method: `reschedule:${parts[0]}`,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const current = await appointmentAt(conn, id);
        // An earlier attempt with this offer moved it and lost the answer: it is already there.
        if (current && current.start === Date.parse(r.start) && (current.state === "Pending" || current.state === "Confirmed")) return { ...answerOf(conn, current), previous_id: id };
        if (!current || (current.state !== "Pending" && current.state !== "Confirmed") || current.start <= now()) throw new AdapterError("unavailable", "This appointment can no longer be moved; ask for a new one.");
        if (current.reason_id !== s.id) throw bad("The offer is for another service than this appointment's.");
        // Dentally moves an appointment in time, not to another practitioner: the new time must be free for its own.
        const who = current.practitioner_id;
        if (!who || (r.staff && r.staff !== who)) throw bad("An appointment moves with its own practitioner; ask for a time with them.");
        const { hit } = await find(conn, s, r, [who]);
        if (!hit) throw new AdapterError("unavailable", "This time is not open with the appointment's practitioner; ask for another.");
        let moved: Appointment;
        try {
          moved = await client(conn).move(current.id, r.start);
        } catch (e) {
          if (e instanceof DentallyError) return refused(conn, s, r, who, e);
          throw e;
        }
        return { ...answerOf(conn, moved), previous_id: id };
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
export const dentally: AdapterModule = { id: "dentally", create: (env, deps) => createDentally(env, deps) };
