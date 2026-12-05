/**
 * The track/1 adapter for Starter Members (DRAFT contract: track-1.md in the kit's contracts).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature on every call, the routes, the
 * limits, the error format). Nothing is priced or sold: an organization publishes a directory, answers whether a
 * membership is in order, and reviews the requests people send it. Nothing here needs a database: a connection
 * travels sealed in its token and a request in its id. What is remembered is how often a reference was looked up,
 * and that a BizPlug request id already became an application, so that one id makes one.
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
  publicHttps,
  readDirectoryQuery,
  readLookup,
  readTrackRequest,
  requestKey,
  sameText,
  toMinor,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type Kv,
} from "../../../src/index.ts";
import { loadConfig } from "./config.ts";
import { Refused, SystemClient, type Organization } from "./system.ts";

/** A connection: what the organization gave when it connected, sealed inside the token BizPlug holds. */
export type Connection = {
  /** The organization's Starter Members API key. */
  apiKey: string;
};
type Connected = Conn<Connection>;
/** One member in the directory, as track/1 §4 shows it. */
type Listing = { id: string; name: string; category?: string; description?: string; website?: string; email?: string; phone?: string };

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** The organization and the directory are read again once they are this old. */
const CACHE_MS = 60_000;
const MAX_CACHED = 500;
const KINDS = { application: "membership_application", enquiry: "enquiry" } as const;

/** Starter Members's words in track/1's: a membership's state, and a request's. */
const MEMBERSHIP: Record<string, string> = { active: "active", lapsed: "lapsed", pending: "pending_new", suspended: "suspended" };
const REQUEST: Record<string, string> = { received: "received", in_review: "under_review", accepted: "approved", rejected: "declined", withdrawn: "withdrawn", closed: "closed" };

const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "other";
const words = (s: string | undefined) => (s ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const date = (v: unknown) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);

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
  const client = (conn: { apiKey: string }) => new SystemClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);
  const limits = lookupLimits(kit.store, kit.now);
  const orgs = cache<Organization>(kit.now);
  const directories = cache<Listing[]>(kit.now);

  const org = (conn: Connected) => orgs.get(conn.id, () => client(conn).organization());
  const labelOf = (o: Organization) => cap(`Starter Members: ${plain(o.name, 80) || "organization"}`, 120);
  /** What can be asked for: an application only while a plan takes them. */
  const kindsOf = (o: Organization) => [...(o.plans.some((p) => p.open) ? [KINDS.application] : []), KINDS.enquiry];

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the organization's API key, checked with the system before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Starter Members API key is required.");
    let found: Organization;
    try {
      found = await client({ apiKey }).organization();
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Starter Members does not know this API key.");
      throw e;
    }
    const conn: Connected = { id: kit.tokens.newId(), apiKey };
    // BizPlug asks for the status right after connecting: it is answered from what was just read.
    orgs.put(conn.id, found);
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found) });
  }

  // ---------- reading ----------

  /** track/1 §1: the Test button. It asks the system, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    return json(200, { ok: true, label: labelOf(await org(conn)), billing: { state: "free" } });
  }

  /** track/1 §3: who the organization is, its levels with their published dues, what can be looked up and asked for. */
  async function organization(conn: Connected) {
    const o = await org(conn);
    const currency = /^[A-Z]{3}$/.test(o.currency) ? o.currency : null;
    return json(200, {
      name: cap(plain(o.name, 120), 120),
      website: publicHttps(o.website, 300)?.toString() ?? null,
      timezone: plain(o.timezone, 80) || null,
      currency,
      levels: o.plans.map((p) => {
        // Dues that cannot be given exactly in minor units are left out (null), never rounded.
        const amount = currency && p.dues !== undefined ? toMinor(p.dues, currency) : null;
        return {
          id: p.id,
          name: plain(p.name, 120),
          ...(plain(p.description, 500) ? { description: plain(p.description, 500) } : {}),
          dues: amount === null ? null : { amount, currency, period: p.period ?? null },
          open_to_applications: p.open,
        };
      }),
      request_kinds: kindsOf(o).map((k) => ({ id: k, label: k === KINDS.application ? "Membership application" : "Enquiry", needs_level: k === KINDS.application })),
      lookup: { reference_label: "Starter Members member number", verifiers: ["email"] },
      directory: true,
      events: false,
      payments: "The organization invoices dues itself; nothing is paid through BizPlug.",
    });
  }

  /**
   * track/1 §2.1: only members who agreed to be listed, and only the fields they marked public. A field that is not
   * one of these, or not in a form that can be passed on, is not shown. The id is opaque: never the member number.
   */
  const listings = (conn: Connected) =>
    directories.get(conn.id, async () => {
      const out: Listing[] = [];
      for (const m of await client(conn).members()) {
        const p = m.public;
        const name = plain(p.company, 120);
        if (!m.listed || !name) continue;
        const email = plain(p.email, 200);
        out.push({
          id: `m_${kit.secrets.name("member", conn.id, m.id).slice(0, 22)}`,
          name,
          ...(plain(p.category, 80) ? { category: plain(p.category, 80) } : {}),
          ...(plain(p.about, 500) ? { description: plain(p.about, 500) } : {}),
          ...(publicHttps(p.website, 300) ? { website: publicHttps(p.website, 300)!.toString() } : {}),
          ...(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? { email } : {}),
          ...(plain(p.phone, 40) ? { phone: plain(p.phone, 40) } : {}),
        });
      }
      return out.sort((a, b) => a.name.localeCompare(b.name));
    });

  /** track/1 §4: a search over the published listings, 20 a page. */
  async function directory(conn: Connected, url: URL) {
    const q = readDirectoryQuery(url);
    const all = await listings(conn);
    const categories = new Map<string, { id: string; label: string; count: number }>();
    for (const l of all) {
      if (!l.category) continue;
      const c = categories.get(slug(l.category)) ?? { id: slug(l.category), label: l.category, count: 0 };
      c.count++;
      categories.set(c.id, c);
    }
    const asked = words(q.q);
    const hits = all.filter((l) => (!q.category || (l.category && slug(l.category) === q.category)) && asked.every((t) => [l.name, l.category, l.description].some((f) => words(f).some((w) => w.startsWith(t)))));
    return json(200, {
      total: hits.length,
      page: q.page,
      pages: Math.max(1, Math.ceil(hits.length / DIRECTORY_PAGE)),
      categories: [...categories.values()],
      listings: hits.slice((q.page - 1) * DIRECTORY_PAGE, q.page * DIRECTORY_PAGE),
    });
  }

  /**
   * track/1 §5: a membership's state, by its number and the email on record. An unknown number, another email and
   * too many tries all answer the kit's NOT_FOUND, byte for byte, so a number cannot be tested.
   */
  async function lookup(conn: Connected, body: Record<string, unknown>) {
    const { reference, verifier } = readLookup(body, ["email"]);
    // Counted first, whatever follows: the limit says nothing about whether the reference exists.
    if (!(await limits.allow(conn, reference))) return json(200, NOT_FOUND);
    const m = await client(conn).membership(reference);
    if (!m || !sameText(verifier.email, m.email)) return json(200, NOT_FOUND);
    // Status-level only: never the email, an amount owed or a note.
    return json(200, {
      found: true,
      kind: "membership",
      reference,
      state: MEMBERSHIP[m.status] ?? "none",
      ...(m.plan ? { level: plain(m.plan, 120) } : {}),
      ...(date(m.renews_on) ? { renewal_due: date(m.renews_on) } : {}),
    });
  }

  // ---------- requests ----------

  /**
   * track/1 §6.1: an application or an enquiry, for the organization to review. One BizPlug request id makes one,
   * however often it is sent and on whichever instance: a repeat answers what the first answered. The answer is
   * always `received`, whoever the person is (track/1 §2.5).
   */
  async function submit(conn: Connected, body: Record<string, unknown>) {
    const o = await org(conn);
    const r = readTrackRequest(body, kindsOf(o));
    if (r.kind === KINDS.application && !o.plans.some((p) => p.open && p.id === r.level)) throw bad("level must be one of /v1/organization's levels that are open to applications.");
    const key = requestKey(conn, r.request_id);
    const answer = await placeOnce(kit.store, {
      key,
      method: r.method,
      expired: false,
      name: cfg.name,
      work: async () => {
        try {
          const made = await client(conn).apply({
            kind: r.kind,
            ...(r.kind === KINDS.application ? { plan: r.level } : {}),
            topic: r.topic,
            message: r.message,
            name: r.customer.name,
            email: r.customer.email,
            ...(r.customer.phone ? { phone: r.customer.phone } : {}),
            ...(r.reference ? { reference: r.reference } : {}),
            external_id: key,
          });
          // The request id: the system's own id, tagged for this connection. Nobody else's token opens it.
          return { state: "received", id: kit.refs.mint(conn, "request", [made.id]), kind: r.kind };
        } catch (e) {
          // A refusal made nothing, so the same request id may be tried again (placeOnce gives the claim back).
          if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "The organization takes no requests of this kind now.");
          if (e instanceof Refused) throw bad(`Starter Members refused the request (${e.answered}).`);
          throw e;
        }
      },
    });
    return json(200, answer);
  }

  /** The system's id inside a request id, when this adapter made it for this connection. */
  function applicationOf(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "request", id);
    if (!parts || parts.length !== 1) throw new AdapterError("not_found", "No such request on this connection.");
    return parts[0];
  }
  const missing = (e: unknown) => (e instanceof Refused && e.answered === 404 ? new AdapterError("not_found", "No such request on this connection.") : e);

  /** track/1 §6.2, GET: where it stands. Never an email address or a phone number. */
  async function requestState(conn: Connected, id: string) {
    const a = await client(conn).application(applicationOf(conn, id)).catch((e) => Promise.reject(missing(e)));
    return json(200, { id, state: REQUEST[a.status] });
  }

  /** track/1 §6.2, DELETE: the person withdraws it; again answers the same. A decided one is 409. */
  async function withdraw(conn: Connected, id: string) {
    try {
      await client(conn).withdraw(applicationOf(conn, id));
    } catch (e) {
      if (e instanceof Refused && e.answered === 409) throw new AdapterError("unavailable", "This request was already decided; contact the organization.");
      throw missing(e);
    }
    return json(200, { state: "withdrawn" });
  }

  const handle = createTrackApp<Connection>(kit, {
    connect,
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    disconnected: (conn) => {
      orgs.drop(conn.id);
      directories.drop(conn.id);
    },
    status,
    organization,
    directory,
    lookup,
    submit,
    requestState,
    withdraw,
  });
  return { handle, cfg, kit, contract: "track/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "starter", create: (env, deps) => createAdapter(env, deps) };
