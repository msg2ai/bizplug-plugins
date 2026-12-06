/**
 * The track/1 adapter for Glue Up (DRAFT contract: track-1.md in the kit's contracts).
 *
 * For chambers of commerce and associations that run on Glue Up, from Doha to Shanghai to McLean: Glue Up serves
 * them from a global, a Chinese and a Russian server. One organization per connection, through the public and
 * private key of its API account (APIs must be enabled on the account). It publishes:
 *
 * - directory: the active company memberships of the organization's membership directory, by name only (the basic
 *   list Glue Up offers; §2.1);
 * - events: published events open to the public that have not ended, soonest first;
 * - lookup: whether an individual member is in the directory, by their member ID and the email on record;
 * - submit: an enquiry, added to a subscriber list the organization chose, with the person's message as a note,
 *   for the team to follow up in Glue Up. Membership applications are made on Glue Up's own forms: its API takes
 *   none.
 *
 * Nothing here needs a database: a connection travels sealed in its token and a request in its id.
 */
import {
  AdapterError,
  DIRECTORY_PAGE,
  NOT_FOUND,
  bad,
  cap,
  createKit,
  createTrackApp,
  json,
  lookupLimits,
  placeOnce,
  plain,
  readDirectoryQuery,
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
import { loadConfig, REGIONS, type Region } from "./config.ts";
import { GlueUpClient, Refused, type Company, type GlueEvent } from "./system.ts";

/** A connection: what the organization gave when it connected, sealed inside the token BizPlug holds. */
export type Connection = {
  publicKey: string;
  privateKey: string;
  organizationId: string;
  region: Region;
  /** The organization's name, as it gave it: Glue Up's API has no call that answers it. */
  name: string;
  /** The subscriber list enquiries go to; without one, no requests are taken. */
  listId?: string;
};
type Connected = Conn<Connection>;
type Listing = { id: string; name: string };

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const CACHE_MS = 60_000;
const MAX_CACHED = 500;
const ENQUIRY = "enquiry";
const MAX_EVENTS = 10;

const words = (s: string | undefined) => (s ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const field = (f: Record<string, unknown>, key: string) => (typeof f[key] === "string" ? (f[key] as string).trim() : "");
/** Printable characters only: keys go into a request header. */
const printable = (s: string, max: number) => s.length > 0 && s.length <= max && !/[^\x21-\x7e]/.test(s);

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
  const client = (c: Connection) => new GlueUpClient({ fetch: kit.fetch, now: kit.now }, { api: cfg.apis[c.region], publicKey: c.publicKey, privateKey: c.privateKey, organizationId: c.organizationId });
  const limits = lookupLimits(kit.store, kit.now);
  const directories = cache<Listing[]>(kit.now);
  const eventLists = cache<GlueEvent[]>(kit.now);
  const labelOf = (c: Connection) => cap(`Glue Up: ${plain(c.name, 80) || "organization"}`, 120);
  const kindsOf = (c: Connection) => (c.listId ? [ENQUIRY] : []);

  /** Listing ids are opaque (§2.2): a name only this adapter can make, never Glue Up's membership id. */
  const listingsOf = (conn: Connected, companies: Company[]): Listing[] => companies.map((c) => ({ id: `m_${kit.secrets.name("member", conn.id, c.id).slice(0, 22)}`, name: cap(plain(c.name, 120), 120) }));
  const listings = (conn: Connected) => directories.get(conn.id, async () => listingsOf(conn, await client(conn).companies()));

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the API account's keys, the organization and its server, checked with Glue Up first. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const publicKey = field(f, "public_key");
    const privateKey = field(f, "private_key");
    const organizationId = field(f, "organization_id");
    const region = (field(f, "region") || "global").toLowerCase();
    const name = plain(field(f, "organization_name"), 120);
    const listId = field(f, "enquiry_list_id");
    if (!printable(publicKey, 200) || !printable(privateKey, 512)) throw bad("The Glue Up API public key and private key are required.");
    if (!/^\d{1,18}$/.test(organizationId)) throw bad("organization_id must be the Glue Up organization's number.");
    if (!(region in REGIONS)) throw bad("region must be global, cn or ru: the Glue Up server the organization is on.");
    if (!name) throw bad("organization_name is required: the name the plug-in shows.");
    if (listId && !/^\d{1,18}$/.test(listId)) throw bad("enquiry_list_id must be the number of a Glue Up subscriber list.");
    const c: Connection = { publicKey, privateKey, organizationId, region: region as Region, name, ...(listId ? { listId } : {}) };
    let companies: Company[];
    try {
      // One read proves the keys, the organization and the server together.
      companies = await client(c).companies();
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Glue Up does not accept these keys for this organization. Check that APIs are enabled on the account.");
      if (e instanceof Refused) throw bad(`Glue Up refused the keys or the organization (${e.answered}). Check the organization number and the server.`);
      throw e;
    }
    const conn: Connected = { id: kit.tokens.newId(), ...c };
    directories.put(conn.id, listingsOf(conn, companies));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(c) });
  }

  // ---------- reading ----------

  /** track/1 §1: the Test button. It asks Glue Up, so keys that stopped working show here (401). */
  async function status(conn: Connected) {
    await listings(conn);
    return json(200, { ok: true, label: labelOf(conn), billing: { state: "free" } });
  }

  /** track/1 §3: no levels (Glue Up's API gives no membership types with dues), an enquiry when a list is set. */
  async function organization(conn: Connected) {
    return json(200, {
      name: cap(plain(conn.name, 120), 120),
      website: null,
      timezone: null,
      currency: null,
      levels: [],
      request_kinds: kindsOf(conn).map((id) => ({ id, label: "Enquiry", needs_level: false })),
      lookup: { reference_label: "Glue Up member ID", verifiers: ["email"] },
      directory: true,
      events: true,
      payments: "The organization invoices dues itself; nothing is paid through BizPlug.",
    });
  }

  /** track/1 §4: a search over the directory's company names, 20 a page. */
  async function directory(conn: Connected, url: URL) {
    const q = readDirectoryQuery(url);
    const asked = words(q.q);
    // Glue Up's basic list gives no category: a category filter matches nothing.
    const hits = q.category ? [] : (await listings(conn)).filter((l) => asked.every((t) => words(l.name).some((w) => w.startsWith(t))));
    return json(200, {
      total: hits.length,
      page: q.page,
      pages: Math.max(1, Math.ceil(hits.length / DIRECTORY_PAGE)),
      categories: [],
      listings: hits.slice((q.page - 1) * DIRECTORY_PAGE, q.page * DIRECTORY_PAGE),
    });
  }

  /** track/1 §7: published public events that have not ended, soonest first, at most 10. */
  async function listEvents(conn: Connected) {
    const now = kit.now();
    const next = (await eventLists.get(conn.id, () => client(conn).events()))
      .filter((e) => Date.parse(e.end ?? e.start) > now)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
      .slice(0, MAX_EVENTS);
    return json(200, {
      events: next.map((e) => ({
        id: e.id,
        name: cap(plain(e.title, 200), 200),
        start: e.start,
        ...(e.end ? { end: e.end } : {}),
        ...(plain(e.location, 300) ? { location: plain(e.location, 300) } : {}),
        // Glue Up's list says nothing of registration: a published public event is taken as open.
        registration_open: true,
      })),
    });
  }

  /**
   * track/1 §5: whether a member is in the directory, by their member ID and the email on record. An unknown ID,
   * another email and too many tries all answer the kit's NOT_FOUND, byte for byte.
   */
  async function lookup(conn: Connected, body: Record<string, unknown>) {
    const { reference, verifier } = readLookup(body, ["email"]);
    if (!(await limits.allow(conn, reference))) return json(200, NOT_FOUND);
    if (!/^\d{1,18}$/.test(reference)) return json(200, NOT_FOUND);
    const m = await client(conn).member(reference);
    if (!m || !sameText(verifier.email, m.email)) return json(200, NOT_FOUND);
    // The directory holds only active memberships; never the email or the company's other details.
    return json(200, { found: true, kind: "membership", reference, state: "active", ...(m.level ? { level: plain(m.level, 120) } : {}) });
  }

  // ---------- requests ----------

  /**
   * track/1 §6.1: an enquiry, added to the organization's enquiry list with the message as a note. One BizPlug
   * request id makes one. The answer is always `received` (§2.5).
   */
  async function submit(conn: Connected, body: Record<string, unknown>) {
    if (!conn.listId) throw new AdapterError("unavailable", "The organization takes no requests through BizPlug.");
    const r = readTrackRequest(body, kindsOf(conn));
    const key = requestKey(conn, r.request_id);
    const [givenName, ...rest] = r.customer.name.trim().split(/\s+/);
    const note = [r.topic, r.message, r.reference ? `Reference: ${r.reference}` : "", "Sent through the organization's BizPlug plug-in."].filter(Boolean).join("\n\n");
    const answer = await placeOnce(kit.store, {
      key,
      method: r.method,
      expired: false,
      name: cfg.name,
      work: async () => {
        try {
          const id = await client(conn).subscribe({ listId: conn.listId!, givenName, familyName: rest.join(" "), email: r.customer.email, ...(r.customer.phone ? { phone: r.customer.phone } : {}), note });
          return { state: "received", id: kit.refs.mint(conn, "request", [id]), kind: ENQUIRY };
        } catch (e) {
          if (e instanceof Refused) throw bad(`Glue Up refused the enquiry (${e.answered}).`);
          throw e;
        }
      },
    });
    return json(200, answer);
  }

  function opened(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "request", id);
    if (!parts || parts.length !== 1) throw new AdapterError("not_found", "No such request on this connection.");
  }

  /** track/1 §6.2, GET: Glue Up's API cannot read a subscription's follow-up, so an enquiry stays `received`. */
  async function requestState(conn: Connected, id: string) {
    opened(conn, id);
    return json(200, { id, state: "received" });
  }

  /** track/1 §6.2, DELETE: Glue Up's API cannot take an enquiry back; the person writes to the organization. */
  async function withdraw(conn: Connected, id: string): Promise<Response> {
    opened(conn, id);
    throw new AdapterError("unavailable", "An enquiry cannot be withdrawn here; write to the organization.");
  }

  const handle = createTrackApp<Connection>(kit, {
    connect,
    disconnected: (conn) => {
      directories.drop(conn.id);
      eventLists.drop(conn.id);
    },
    status,
    organization,
    directory,
    events: listEvents,
    lookup,
    submit,
    requestState,
    withdraw,
  });
  return { handle, cfg, kit, contract: "track/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "glueup", create: (env, deps) => createAdapter(env, deps) };
