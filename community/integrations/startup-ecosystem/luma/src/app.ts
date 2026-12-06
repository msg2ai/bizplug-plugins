/**
 * The track/1 adapter for Luma (DRAFT contract: track-1.md in the kit's contracts).
 *
 * For hubs, accelerators and founder communities that run their events on a Luma calendar. One calendar per
 * connection, through its API key (Luma Plus). It publishes:
 *
 * - events: the calendar's upcoming public events (track/1 §7), with their own Luma links kept out of the answer
 *   (track/1 gives an event no link field; the plug-in names the event and the person registers on Luma);
 * - lookup: where a person's registration for one event stands, by the event (its id, link or slug) and the email
 *   they registered with (§5), status-level only;
 * - submit: "ask for a seat": the person is added to the event as pending approval, for the host to approve or
 *   decline in Luma (§6). Nothing is paid: a paid ticket is bought on Luma.
 *
 * No directory: a Luma calendar has no member directory. Nothing here needs a database: a connection travels sealed
 * in its token. What is remembered is how often an event was looked up, that a BizPlug request id already became a
 * seat request, and, sealed, which email a request was for, so its state can be read again (Luma knows a guest by
 * the event and the email).
 */
import {
  AdapterError,
  NOT_FOUND,
  bad,
  cap,
  createKit,
  createTrackApp,
  json,
  lookupLimits,
  placeOnce,
  plain,
  readLookup,
  readTrackRequest,
  requestKey,
  sameText,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { LumaClient, Refused, type Calendar, type GuestStatus, type LumaEvent } from "./system.ts";

/** A connection: what the organization gave when it connected, sealed inside the token BizPlug holds. */
export type Connection = {
  /** The Luma calendar's API key. */
  apiKey: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** The calendar and its events are read again once they are this old. */
const CACHE_MS = 60_000;
const MAX_CACHED = 500;
/** The one kind of request: a seat at one of the calendar's events, which the host approves or declines. */
const SEAT = "event_seat";
/** Events that ended up to this long ago can still be looked up; requests are remembered this long. */
const LOOKBACK_MS = 30 * 24 * 3600_000;
const REMEMBER_MS = 180 * 24 * 3600_000;
const MAX_EVENTS = 10;

/** Luma's guest states in track/1's words: a lookup answers the state, a request its review. */
const REGISTRATION: Record<GuestStatus, string> = {
  approved: "approved",
  session: "approved",
  pending_approval: "pending_approval",
  invited: "invited",
  declined: "declined",
  waitlist: "waitlist",
};
const REVIEW: Record<GuestStatus, string> = {
  approved: "approved",
  session: "approved",
  pending_approval: "received",
  invited: "under_review",
  declined: "declined",
  waitlist: "under_review",
};

const iso = (ms: number) => new Date(ms).toISOString();
const date = (v: string | undefined) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : undefined);
/** The last part of an event's link (`lu.ma/abc123` → `abc123`), lower case. */
const slugOf = (url: string | undefined) => (url ? (url.split(/[?#]/)[0].replace(/\/+$/, "").split("/").pop() ?? "").toLowerCase() : "");

/** What a connection read a minute ago, in this process's memory only. */
function cache<V>(now: () => number) {
  const m = new Map<string, { at: number; v: Promise<V> }>();
  return {
    async get(id: string, read: () => Promise<V>): Promise<V> {
      const hit = m.get(id);
      if (hit && now() - hit.at < CACHE_MS) return hit.v;
      m.delete(id);
      if (m.size >= MAX_CACHED) m.delete(m.keys().next().value!);
      const v = read();
      m.set(id, { at: now(), v });
      // A reading that failed is not kept: the next call asks again.
      v.catch(() => m.get(id)?.v === v && m.delete(id));
      return v;
    },
    put: (id: string, v: V) => void m.set(id, { at: now(), v: Promise.resolve(v) }),
    drop: (id: string) => void m.delete(id),
  };
}

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const client = (conn: { apiKey: string }) => new LumaClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);
  const limits = lookupLimits(kit.store, kit.now);
  const calendars = cache<Calendar>(kit.now);
  const eventLists = cache<LumaEvent[]>(kit.now);

  /** The calendar this connection serves. A key that stopped acting on one calendar must connect again. */
  const calendar = (conn: Connected) =>
    calendars.get(conn.id, async () => {
      const c = await client(conn).calendar();
      if (!c) throw new AdapterError("unauthorized", "This Luma key no longer acts on one calendar; connect a calendar's API key again.");
      return c;
    });
  /** The calendar's events that ended at most LOOKBACK_MS ago, soonest first. */
  const events = (conn: Connected) => eventLists.get(conn.id, () => client(conn).events(iso(kit.now() - LOOKBACK_MS)));
  const labelOf = (c: Calendar) => cap(`Luma: ${plain(c.name, 80) || "calendar"}`, 120);
  const upcoming = (e: LumaEvent) => Date.parse(e.end_at ?? e.start_at) > kit.now();
  const isPublic = (e: LumaEvent) => e.visibility === undefined || e.visibility === "public";

  /** The event a person names: its id (evt-...), its link or the slug at the end of its link. */
  async function eventNamed(conn: Connected, reference: string): Promise<LumaEvent | undefined> {
    const asked = reference.trim().toLowerCase();
    const slug = slugOf(asked);
    return (await events(conn)).find((e) => e.id.toLowerCase() === asked || (slug && slugOf(e.url) === slug));
  }

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the calendar's API key, checked with Luma before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Luma calendar API key is required.");
    let found: Calendar | null;
    try {
      found = await client({ apiKey }).calendar();
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Luma does not accept this API key. A key needs Luma Plus.");
      throw e;
    }
    if (!found) throw bad("This is an organization's API key. Connect one calendar: make the key on that calendar (Settings, Developer).");
    const conn: Connected = { id: kit.tokens.newId(), apiKey };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    calendars.put(conn.id, found);
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found) });
  }

  // ---------- reading ----------

  /** track/1 §1: the Test button. It asks Luma, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    return json(200, { ok: true, label: labelOf(await calendar(conn)), billing: { state: "free" } });
  }

  /** track/1 §3: the calendar, no levels or dues, and the one request it takes. */
  async function organization(conn: Connected) {
    const c = await calendar(conn);
    return json(200, {
      name: cap(plain(c.name, 120), 120),
      website: null,
      timezone: null,
      currency: null,
      levels: [],
      request_kinds: [{ id: SEAT, label: "Ask for a seat at an event", needs_level: false, needs_reference: true, reference_label: "Luma event link or ID", reference_from: "events" }],
      lookup: { reference_label: "Luma event link or ID", verifiers: ["email"] },
      directory: false,
      events: true,
      payments: "Nothing is paid through BizPlug. A paid ticket is bought on Luma.",
    });
  }

  /** track/1 §7: the next public events, soonest first, at most 10. */
  async function listEvents(conn: Connected) {
    const next = (await events(conn)).filter((e) => upcoming(e) && isPublic(e)).slice(0, MAX_EVENTS);
    return json(200, {
      events: next.map((e) => ({
        id: e.id,
        name: cap(plain(e.name, 200), 200),
        start: e.start_at,
        ...(e.end_at ? { end: e.end_at } : {}),
        ...(plain(e.location, 300) ? { location: plain(e.location, 300) } : {}),
        registration_open: e.registration_open,
      })),
    });
  }

  /**
   * track/1 §5: where a registration stands, by the event and the email it was made with. An unknown event, an email
   * that is not a guest and too many tries all answer the kit's NOT_FOUND, byte for byte.
   */
  async function lookup(conn: Connected, body: Record<string, unknown>) {
    const { reference, verifier } = readLookup(body, ["email"]);
    // Counted first, whatever follows: the limit says nothing about whether the event or the guest exists.
    if (!(await limits.allow(conn, reference))) return json(200, NOT_FOUND);
    const event = await eventNamed(conn, reference);
    if (!event || !isPublic(event)) return json(200, NOT_FOUND);
    const guest = await client(conn).guest(event.id, verifier.email!);
    if (!guest || !sameText(verifier.email, guest.email)) return json(200, NOT_FOUND);
    // Status-level only: the state and the event's date, never a ticket, an answer or a payment.
    return json(200, { found: true, kind: "registration", reference, state: REGISTRATION[guest.status], ...(date(event.start_at) ? { due: date(event.start_at) } : {}) });
  }

  // ---------- requests ----------

  /** Where a request's email is kept, sealed: only this adapter can make the name or open the value. */
  const remembered = (conn: Connected, key: string) => kit.secrets.name("request", conn.id, key);

  /**
   * track/1 §6.1: a seat at one upcoming public event whose registration is open, named in `reference`. The person
   * is added as pending approval; the host approves or declines in Luma. One BizPlug request id makes one, however
   * often it is sent. The answer is always `received`, whoever the person is (track/1 §2.5): someone already on the
   * guest list is not added again, and their registration is left as it is.
   */
  async function submit(conn: Connected, body: Record<string, unknown>) {
    const r = readTrackRequest(body, [SEAT]);
    if (!r.reference) throw bad("reference must name the event: its Luma link or ID.");
    const event = await eventNamed(conn, r.reference);
    if (!event || !isPublic(event) || !upcoming(event)) throw bad("reference must be one of the calendar's upcoming public events (GET /v1/events).");
    if (!event.registration_open) throw new AdapterError("unavailable", "Registration for this event is closed.");
    const key = requestKey(conn, r.request_id);
    const answer = await placeOnce(kit.store, {
      key,
      method: r.method,
      expired: false,
      name: cfg.name,
      work: async () => {
        const luma = client(conn);
        try {
          // Never overwrite: a person already on the list keeps the registration they have.
          const before = await luma.guest(event.id, r.customer.email);
          const added = before ? false : await luma.addPending(event.id, { email: r.customer.email, name: r.customer.name });
          await kit.secrets.set(remembered(conn, key), JSON.stringify({ email: r.customer.email, added }), REMEMBER_MS);
          // The request id: the event and BizPlug's mark, tagged for this connection. It holds no email.
          return { state: "received", id: kit.refs.mint(conn, "request", [event.id, key]), kind: SEAT };
        } catch (e) {
          // A refusal made nothing, so the same request id may be tried again (placeOnce gives the claim back).
          if (e instanceof Refused) throw bad(`Luma refused the request (${e.answered}).`);
          throw e;
        }
      },
    });
    return json(200, answer);
  }

  /** The event and BizPlug's mark inside a request id, when this adapter made it for this connection. */
  function parts(conn: Connected, id: string) {
    const p = kit.refs.open(conn, "request", id);
    if (!p || p.length !== 2) throw new AdapterError("not_found", "No such request on this connection.");
    return { eventId: p[0], key: p[1] };
  }

  /**
   * track/1 §6.2, GET: where it stands. A request for someone who was already on the guest list stays `received`, so
   * the answer never shows a registration that was there before. A request no longer remembered is `closed`.
   */
  async function requestState(conn: Connected, id: string) {
    const { eventId, key } = parts(conn, id);
    const kept = await kit.secrets.get(remembered(conn, key));
    if (!kept) return json(200, { id, state: "closed" });
    const { email, added } = JSON.parse(kept) as { email: string; added: boolean };
    if (!added) return json(200, { id, state: "received" });
    const guest = await client(conn).guest(eventId, email);
    return json(200, { id, state: guest ? REVIEW[guest.status] : "closed" });
  }

  /** track/1 §6.2, DELETE: Luma's API cannot take a guest off for them, so the person writes to the host. */
  async function withdraw(conn: Connected, id: string): Promise<Response> {
    parts(conn, id);
    throw new AdapterError("unavailable", "A seat request cannot be withdrawn here; cancel it from Luma's email or write to the host.");
  }

  const handle = createTrackApp<Connection>(kit, {
    connect,
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    disconnected: (conn) => {
      calendars.drop(conn.id);
      eventLists.drop(conn.id);
    },
    status,
    organization,
    events: listEvents,
    lookup,
    submit,
    requestState,
    withdraw,
  });
  return { handle, cfg, kit, contract: "track/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "luma", create: (env, deps) => createAdapter(env, deps) };
