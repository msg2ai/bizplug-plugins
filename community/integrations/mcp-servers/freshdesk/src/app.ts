/**
 * The track/1 adapter for a business's Freshdesk support desk (DRAFT contract: the kit's contracts/track-1.md), over
 * Freshdesk's own MCP server (src/system.ts).
 *
 *   request   a customer's request becomes one ticket in the desk, with their name, email, topic and message; one
 *             BizPlug request id makes one ticket; its state is the ticket's status
 *   lookup    how a ticket stands, by its number and the email of the person it is from: answered only when that
 *             email is the ticket's requester's, and then with the status alone. Never a subject, a text, a note, a
 *             conversation or an agent's name. No such ticket and another email answer the same, byte for byte
 *
 * No directory and no events: a support desk publishes neither.
 *
 * Freshdesk counts every successful tool call as one "action" of a yearly allowance (1,200 on its smallest plan with
 * the server). So this adapter never lists, searches or polls, and it says what each call costs:
 *
 *   connect            1   the server's list of tools (no action), then one small read to prove the key works
 *   status             0   the server's list of tools only
 *   organization       0   what the business typed
 *   request            1   createTicket; a repeat of the same request id costs nothing
 *   request's state    1   fetchTicket
 *   lookup             1   fetchTicket with the requester embedded; 2 (and fetchContact) where the server's
 *                          fetchTicket cannot embed it
 *
 * Reads are also held to a number of actions a day the business chose (default 3, which is what 1,200 a year is).
 * Nothing needs a database: a connection travels sealed in its token and a request in its id. What is remembered is
 * how often a reference was looked up, how many actions were spent today, and that a request id already made a ticket.
 */
import {
  AdapterError,
  McpToolError,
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
  type RequestState,
} from "../../../kit/src/index.ts";
import { loadConfig } from "./config.ts";
import { Desk, SYSTEM, aboutTheDesk } from "./system.ts";

type Kind = { id: string; label: string };
/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds, kept nowhere else. */
export type Connection = {
  /** The account's name at Freshdesk: `acme` of acme.freshdesk.com. */
  subdomain: string;
  /** The API key of the agent the tickets are opened and read as. */
  apiKey: string;
  /** The business's name, as it gave it. */
  name: string;
  /** What a customer may ask for (track/1 §3 request_kinds). */
  kinds: Kind[];
  /** Whether the server's fetchTicket said it can embed the requester, when the business connected. */
  embed: boolean;
  /** The most actions a day this connection spends on reading (look-ups and states). */
  budget: number;
};
type Connected = Conn<Connection>;
export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

const DAY_MS = 86_400_000;
/** 1,200 actions a year, Freshdesk's smallest allowance, is three a day. */
export const DEFAULT_ACTIONS_PER_DAY = 3;
export const MAX_ACTIONS_PER_DAY = 1000;
const MAX_KINDS = 5;
const DEFAULT_KINDS: Kind[] = [{ id: "support_request", label: "Support request" }];
/** A ticket Freshdesk made but did not name: the request was received, and its state cannot be read. */
const UNNAMED = "-";
/** One label of a host name: a Freshdesk account's own name. */
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TICKET = /^[1-9]\d{0,11}$/;

/** Freshdesk's status numbers in this adapter's words (track/1 §5: the adapter's own, in snake case). */
const LOOKUP_STATE: Record<number, string> = { 2: "open", 3: "pending", 4: "resolved", 5: "closed" };
/** And as a request's state (track/1 §6.2). A status the account made itself is work under way in both. */
const REQUEST_STATE: Record<number, RequestState> = { 2: "received", 3: "under_review", 4: "closed", 5: "closed" };

const html = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 64);
const isoTime = (v: string) => (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(v) ? v : undefined);

/** "acme", "acme.freshdesk.com" or "https://acme.freshdesk.com/a/tickets" is the account acme. Anything else is none. */
function accountOf(given: string): string | null {
  const host = given.toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "");
  const label = host.endsWith(".freshdesk.com") ? host.slice(0, -".freshdesk.com".length) : host;
  return LABEL.test(label) ? label : null;
}

/** "Support request, Returns" is two kinds. Null when a label is unusable or there are too many. */
function kindsOf(given: string): Kind[] | null {
  if (!given) return DEFAULT_KINDS;
  const kinds = given.split(",").map((l) => plain(l, 60)).map((label) => ({ id: slug(label), label }));
  if (!kinds.length || kinds.length > MAX_KINDS || kinds.some((k) => !k.id) || new Set(kinds.map((k) => k.id)).size !== kinds.length) return null;
  return kinds;
}

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const desk = (c: { id: string; subdomain: string; apiKey: string }) => new Desk({ fetch: kit.fetch, store: kit.store }, c);
  const limits = lookupLimits(kit.store, kit.now);
  const label = (c: { name: string }) => cap(`${SYSTEM}: ${c.name}`, 120);

  /**
   * Takes `actions` of today's reading allowance, or refuses when that many are not left. Read then written: two
   * instances at one moment may each let one more through. The refusal is the same whatever was asked about.
   */
  async function spend(conn: Connected, actions: number, strict = true) {
    const day = Math.floor(kit.now() / DAY_MS);
    const key = `actions:${conn.id}:${day}`;
    const used = Number((await kit.store.get(key)) ?? "0") || 0;
    if (strict && used + actions > conn.budget) {
      throw new AdapterError("upstream_unavailable", "This support desk's look-ups for today are used up; try again tomorrow, or contact the business.", Math.min(3600, Math.ceil(((day + 1) * DAY_MS - kit.now()) / 1000)));
    }
    await kit.store.set(key, String(used + actions), 2 * DAY_MS);
  }

  /** What the server's tools say against this adapter's mapping, as one sentence a business can act on, or nothing. */
  async function unusable(d: Desk): Promise<{ problem: string | null; embeds: boolean }> {
    const f = await d.check();
    if (f.missing.length) return { problem: `${SYSTEM}'s MCP server does not list ${f.missing.join(", ")}. Check that MCP is switched on for the account (Admin, Apps & Integrations, MCP) and that its plan includes it.`, embeds: false };
    if (f.unfit.length) return { problem: `${SYSTEM}'s ${f.unfit.join(", ")} takes other fields than this adapter sends. The adapter's field mapping (src/system.ts) has to be corrected first.`, embeds: false };
    return { problem: null, embeds: f.embeds };
  }

  // ---------- connecting ----------

  /** track/1 §1 (stay/1 §10 `fields`): the account and an agent's API key, tried on Freshdesk before a token is made. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const text = (k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
    const subdomain = accountOf(text("subdomain"));
    if (!subdomain) throw bad("subdomain must be your Freshdesk account's own name: acme for acme.freshdesk.com. A custom domain is not served by Freshdesk's MCP server.");
    const apiKey = text("api_key");
    // Printable characters only: the key is a request header's whole value.
    if (apiKey.length < 8 || apiKey.length > 200 || /[^\x21-\x7e]/.test(apiKey)) throw bad("api_key must be a Freshdesk API key (in Freshdesk: your profile settings, or Admin, Apps & Integrations, MCP).");
    const name = plain(text("organization_name"), 120);
    if (!name) throw bad("organization_name is required: the name the plug-in shows.");
    const kinds = kindsOf(text("request_kinds"));
    if (!kinds) throw bad(`request_kinds must be at most ${MAX_KINDS} different labels, separated by commas, such as "Support request, Returns".`);
    const perDay = text("actions_per_day");
    if (perDay && !/^[1-9]\d{0,3}$/.test(perDay)) throw bad(`actions_per_day must be a whole number from 1 to ${MAX_ACTIONS_PER_DAY}.`);
    const budget = perDay ? Number(perDay) : DEFAULT_ACTIONS_PER_DAY;
    if (budget > MAX_ACTIONS_PER_DAY) throw bad(`actions_per_day must be a whole number from 1 to ${MAX_ACTIONS_PER_DAY}.`);

    const id = kit.tokens.newId();
    const d = desk({ id, subdomain, apiKey });
    let embed: boolean;
    try {
      const found = await unusable(d);
      if (found.problem) throw bad(found.problem);
      embed = found.embeds;
      // The list of tools may be given to anyone: one read that Freshdesk itself answers proves the key. 1 action.
      await d.probe();
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad(`${SYSTEM} does not accept this API key for ${subdomain}.freshdesk.com.`);
      if (e instanceof McpToolError) throw bad(`${SYSTEM} listed its tools and then refused a first read with this API key. Check that the key's agent may use the account.`);
      if (e instanceof AdapterError && e.code === "upstream_unavailable") throw bad(`${subdomain}.freshdesk.com did not answer as ${SYSTEM}'s MCP server does. Check the account's name, that MCP is switched on for it, and that its plan includes it.`);
      throw e;
    }
    const conn: Connected = { id, subdomain, apiKey, name, kinds, embed, budget };
    return json(200, { connection_token: kit.tokens.issue(conn), label: label(conn) });
  }

  // ---------- reading ----------

  /**
   * track/1 §1: the Test button. It asks the server for its tools and calls none, so it spends no action. A key the
   * server itself refuses shows here (401); one that only Freshdesk behind it refuses shows at the next request.
   */
  async function status(conn: Connected) {
    const { problem } = await unusable(desk(conn));
    if (problem) throw new AdapterError("upstream_unavailable", problem);
    return json(200, { ok: true, label: label(conn), billing: { state: "free" } });
  }

  /** track/1 §3: what the business typed. A support desk has no levels, no dues, no directory and no events. */
  async function organization(conn: Connected) {
    return json(200, {
      name: conn.name,
      website: null,
      timezone: null,
      currency: null,
      levels: [],
      request_kinds: conn.kinds.map((k) => ({ id: k.id, label: k.label, needs_level: false })),
      lookup: { reference_label: "Ticket number", verifiers: ["email"] },
      directory: false,
      events: false,
      payments: "Nothing is paid through BizPlug.",
    });
  }

  /**
   * track/1 §5: how a ticket stands, by its number and the requester's email. An unknown number, another email, a
   * deleted ticket, anything Freshdesk says about that one ticket and too many tries all answer the kit's NOT_FOUND,
   * byte for byte. Only what is about the whole desk (the key, Freshdesk's limits, today's allowance) answers
   * otherwise, and that says nothing about a ticket.
   */
  async function lookup(conn: Connected, body: Record<string, unknown>) {
    const { reference, verifier } = readLookup(body, ["email"]);
    // Counted first, whatever follows: the limit says nothing about whether the ticket exists.
    if (!(await limits.allow(conn, reference))) return json(200, NOT_FOUND);
    if (!TICKET.test(reference)) return json(200, NOT_FOUND);
    // The whole look-up's actions are taken before anything is asked, so running out cannot tell a ticket from none.
    await spend(conn, conn.embed ? 1 : 2);
    const d = desk(conn);
    const number = Number(reference);
    try {
      const t = await d.ticket(number, conn.embed);
      if (!t || t.id !== number || t.gone) return json(200, NOT_FOUND);
      let email = t.requesterEmail;
      if (!email && t.requesterId !== null) {
        // The server said it embeds the requester and did not: one more action than was taken above.
        if (conn.embed) await spend(conn, 1, false);
        email = await d.contactEmail(t.requesterId);
      }
      if (!sameText(verifier.email, email)) return json(200, NOT_FOUND);
      // Status-level only (track/1 §2.3): the state, and when the ticket last changed.
      const state = t.status === null ? "open" : (LOOKUP_STATE[t.status] ?? "in_progress");
      return json(200, { found: true, kind: "ticket", reference, state, ...(isoTime(t.updatedAt) ? { updated_at: t.updatedAt } : {}) });
    } catch (e) {
      if (aboutTheDesk(e)) throw e;
      // Whatever else went wrong was about this ticket, or could have been: it is not told apart from "no such ticket".
      if (e instanceof AdapterError) return json(200, NOT_FOUND);
      throw e;
    }
  }

  // ---------- requests ----------

  /**
   * track/1 §6.1: one ticket for one BizPlug request id, however often it is sent and on whichever instance. The
   * answer is always `received`, whoever the person is (§2.5). 1 action, and none for a repeat.
   */
  async function submit(conn: Connected, body: Record<string, unknown>) {
    const r = readTrackRequest(body, conn.kinds.map((k) => k.id));
    const key = requestKey(conn, r.request_id);
    const kind = conn.kinds.find((k) => k.id === r.kind)!;
    // Freshdesk shows a ticket's description as HTML: everything a person typed goes in as text.
    const parts = [
      `<p><b>${html(kind.label)}</b></p>`,
      `<p>${html(r.message).replace(/\n/g, "<br>")}</p>`,
      ...(r.customer.phone ? [`<p>Phone: ${html(r.customer.phone)}</p>`] : []),
      ...(r.reference ? [`<p>About: ${html(r.reference)}</p>`] : []),
      `<p>Sent through the BizPlug plug-in of ${html(conn.name)}. Request ${key}.</p>`,
    ];
    const answer = await placeOnce(kit.store, {
      key,
      method: r.method,
      expired: false,
      name: cfg.name,
      work: async () => {
        // A refusal is not told apart from a lost answer: Freshdesk does not document what a refused ticket answers.
        // The request id is then held for two minutes (the kit's placeOnce) before it may be tried again.
        const number = await desk(conn).create({ name: r.customer.name, email: r.customer.email, subject: r.topic, html: parts.join("") });
        // The request id: the ticket's number, tagged for this connection. Nobody else's token opens it.
        return { state: "received", id: kit.refs.mint(conn, "request", [number === null ? UNNAMED : String(number)]), kind: r.kind };
      },
    });
    return json(200, answer);
  }

  /** track/1 §6.2, GET: the ticket's status as a request's state. 1 action. Never an email address or a phone number. */
  async function requestState(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "request", id);
    if (!parts || parts.length !== 1 || !(parts[0] === UNNAMED || TICKET.test(parts[0]))) throw new AdapterError("not_found", "No such request on this connection.");
    if (parts[0] === UNNAMED) return json(200, { id, state: "received" });
    await spend(conn, 1);
    const t = await desk(conn).ticket(Number(parts[0]), false);
    if (!t) throw new AdapterError("upstream_unavailable", `${SYSTEM} answered without the ticket.`);
    const state: RequestState = t.gone ? "closed" : t.status === null ? "received" : (REQUEST_STATE[t.status] ?? "under_review");
    return json(200, { id, state });
  }

  // No `withdraw`: closing a ticket for a customer is the desk's own decision. The kit answers 409 unavailable.
  const handle = createTrackApp<Connection>(kit, { connect, status, organization, lookup, submit, requestState });
  return { handle, cfg, kit, contract: "track/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "freshdesk", create: (env, deps) => createAdapter(env, deps) };
