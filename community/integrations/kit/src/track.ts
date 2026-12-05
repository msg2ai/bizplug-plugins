/**
 * The `track/1` contract (DRAFT, contracts/track-1.md): an organization's own records for the track engine (chambers,
 * associations, nonprofits, property managers, public services). Four things, read and checked here the same way for
 * every adapter, with `createTrackApp` serving the routes around the adapter's own functions (app.ts
 * `createContractApp`):
 *
 *   directory  the member listings the organization publishes, with only the fields it marked public
 *   lookup     the status of a record the person already has (a membership, a case, a work order), by its reference
 *              and a verifier (the email on record): status-level answers only, and the same answer for "no such
 *              reference" as for "wrong verifier", so a reference cannot be tested
 *   request    a membership application, an enquiry, a maintenance request: sent to the organization, which reviews it
 *              (host_confirms), one per BizPlug request id however often it is repeated; its status; withdrawing it
 *   events     optionally, the organization's upcoming public events
 *
 * BizPlug does not call track/1 yet: this is the reference the first adapters are built against.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { b64u } from "./b64.ts";
import { bad } from "./errors.ts";
import { readCustomer, type Customer } from "./customer.ts";
import { createContractApp, json, within, type Handler } from "./app.ts";
import type { Conn, Kit } from "./kit.ts";
import type { Kv } from "./store.ts";

/** A kind of request, a membership level or a directory category id: what /v1/organization answers and a request sends back. */
export const TRACK_ID = /^[A-Za-z0-9._:-]{1,64}$/;
/** A reference the organization gave: a membership number, a case or ticket number. */
export const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9 ._/#-]{0,62}[A-Za-z0-9]$|^[A-Za-z0-9]$/;
/** BizPlug's own id for a request: the same id is the same request, however often it is sent. */
export const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** A directory page holds this many listings; at most this many pages are read. */
export const DIRECTORY_PAGE = 20;
export const DIRECTORY_MAX_PAGE = 50;
/** The methods of track/1 §6: the organization reviews every request. */
export const TRACK_METHODS = ["host_confirms"] as const;
/** The states a request may be in (track/1 §6.2). */
export const REQUEST_STATES = ["received", "under_review", "approved", "declined", "withdrawn", "closed"] as const;
export type RequestState = (typeof REQUEST_STATES)[number];
/** The verifiers a lookup may carry (track/1 §5); an adapter names the ones it checks in /v1/organization. */
export const VERIFIERS = ["email", "postal_code", "last_name"] as const;
export type Verifier = (typeof VERIFIERS)[number];

/** How often one reference may be looked up on one connection, whatever the answer, in LOOKUP_WINDOW_MS. */
export const LOOKUPS_PER_REFERENCE = 5;
/** How many lookups one connection may make in LOOKUP_WINDOW_MS, over every reference (approximate across instances). */
export const LOOKUPS_PER_CONNECTION = 120;
export const LOOKUP_WINDOW_MS = 15 * 60_000;

/** The one answer for a reference that is unknown, a verifier that does not match, a record that may not be shown, or too many tries. */
export const NOT_FOUND = Object.freeze({ found: false, message: "No record matches that reference and those details. Check both, or contact the organization." });

const clean = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");
/** A long text a person typed, line breaks kept (at most two in a row). */
const message = (v: unknown, max: number) =>
  typeof v === "string"
    ? v.replace(/<\/?[a-zA-Z][^<>]*>/g, " ").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim().slice(0, max)
    : "";

/** GET /v1/directory?q=&category=&page=: free text (at most 100 characters), a category id, a page from 1. */
export type DirectoryQuery = { q: string; category?: string; page: number };

export function readDirectoryQuery(url: URL): DirectoryQuery {
  const q = clean(url.searchParams.get("q") ?? "", 100);
  const c = url.searchParams.get("category");
  if (c !== null && c !== "" && !TRACK_ID.test(c)) throw bad("category must be an id from /v1/directory's categories.");
  const p = url.searchParams.get("page");
  const page = p === null || p === "" ? 1 : /^\d{1,3}$/.test(p) ? Number(p) : NaN;
  if (!Number.isInteger(page) || page < 1 || page > DIRECTORY_MAX_PAGE) throw bad(`page must be a whole number from 1 to ${DIRECTORY_MAX_PAGE}.`);
  return { q, ...(c ? { category: c } : {}), page };
}

/** POST /v1/lookup: a reference and at least one verifier, each one line of plain text. */
export type Lookup = { reference: string; verifier: Partial<Record<Verifier, string>> };

export function readLookup(body: Record<string, unknown>, accepted: readonly Verifier[] = VERIFIERS): Lookup {
  const reference = clean(body.reference, 200);
  if (!reference || !REFERENCE.test(reference)) throw bad("reference must be the number or code the organization gave (letters, digits, . _ / # - and spaces, at most 64).");
  const v = body.verifier && typeof body.verifier === "object" && !Array.isArray(body.verifier) ? (body.verifier as Record<string, unknown>) : null;
  if (!v) throw bad(`verifier is required: one of ${accepted.join(", ")}.`);
  const verifier: Lookup["verifier"] = {};
  for (const k of Object.keys(v)) {
    if (!(VERIFIERS as readonly string[]).includes(k)) throw bad(`verifier.${k} is not a verifier.`);
    const val = clean(v[k], k === "email" ? 200 : 80);
    if (!val) continue;
    if (k === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) throw bad("verifier.email must be an email address.");
    verifier[k as Verifier] = val;
  }
  if (!accepted.some((k) => verifier[k])) throw bad(`verifier must give ${accepted.length === 1 ? accepted[0] : `one of ${accepted.join(", ")}`}.`);
  return { reference, verifier };
}

/** POST /v1/request (track/1 §6): what BizPlug sends once the person confirmed it in the chat. */
export type TrackRequest = {
  /** BizPlug's id for the request: one id, one request. */
  request_id: string;
  method: "host_confirms";
  /** One of /v1/organization's request_kinds. */
  kind: string;
  topic: string;
  message: string;
  customer: Customer;
  /** A membership level id, for a kind that asks for one. */
  level?: string;
  /** The reference the request is about (a membership number, a unit), when the person gave one. */
  reference?: string;
};

export function readTrackRequest(body: Record<string, unknown>, kinds?: readonly string[]): TrackRequest {
  if (typeof body.request_id !== "string" || !REQUEST_ID.test(body.request_id)) throw bad("request_id must be 8 to 64 letters, digits, _ or -.");
  if (body.method !== "host_confirms") throw bad("method must be host_confirms: the organization reviews every request.");
  if (typeof body.kind !== "string" || !TRACK_ID.test(body.kind)) throw bad("kind must be one of /v1/organization's request_kinds.");
  if (kinds && !kinds.includes(body.kind)) throw bad(`kind must be one of ${kinds.join(", ")}.`);
  const topic = clean(body.topic, 120);
  if (!topic) throw bad("topic is required.");
  const text = message(body.message, 2000);
  if (!text) throw bad("message is required.");
  const customer = readCustomer(body);
  const level = body.level === undefined || body.level === null || body.level === "" ? undefined : body.level;
  if (level !== undefined && (typeof level !== "string" || !TRACK_ID.test(level))) throw bad("level must be an id from /v1/organization's levels.");
  const ref = body.reference === undefined || body.reference === null || body.reference === "" ? "" : clean(body.reference, 200);
  if (body.reference !== undefined && body.reference !== null && body.reference !== "" && !REFERENCE.test(ref)) throw bad("reference must be the number or code the organization gave.");
  return { request_id: body.request_id, method: "host_confirms", kind: body.kind, topic, message: text, customer, ...(level ? { level: level as string } : {}), ...(ref ? { reference: ref } : {}) };
}

/** A short, stable name for a BizPlug request on a connection: the key `placeOnce` claims, and a mark the adapter may write into its system. */
export const requestKey = (conn: { id: string }, requestId: string): string => b64u(createHash("sha256").update(`track/1\u001f${conn.id}\u001f${requestId}`).digest().subarray(0, 16));

/**
 * True when two texts a person and a record hold are the same, case and outer spaces aside, compared in constant time
 * (an email, a postal code). Empty on either side is never the same.
 */
export function sameText(given: string | undefined, onRecord: string | undefined, normalise: (s: string) => string = (s) => s.trim().toLowerCase().replace(/\s+/g, " ")): boolean {
  const a = createHash("sha256").update(normalise(given ?? "")).digest();
  const b = createHash("sha256").update(normalise(onRecord ?? "")).digest();
  return timingSafeEqual(a, b) && Boolean(given?.trim()) && Boolean(onRecord?.trim());
}

/**
 * Lookups are limited before the adapter asks its system anything: LOOKUPS_PER_REFERENCE tries of one reference on
 * one connection, and about LOOKUPS_PER_CONNECTION on one connection, per LOOKUP_WINDOW_MS. Every try counts, found or
 * not, so the limit itself says nothing about whether a reference exists. `allow` is false once a limit is reached:
 * the adapter then answers NOT_FOUND, as for anything else it may not show.
 */
export function lookupLimits(store: Kv, now: () => number, limits: { perReference?: number; perConnection?: number; windowMs?: number } = {}) {
  const perReference = limits.perReference ?? LOOKUPS_PER_REFERENCE;
  const perConnection = limits.perConnection ?? LOOKUPS_PER_CONNECTION;
  const windowMs = limits.windowMs ?? LOOKUP_WINDOW_MS;
  const name = (connId: string, reference: string) => b64u(createHash("sha256").update(`${connId}\u001f${reference.toLowerCase()}`).digest().subarray(0, 12));
  return {
    async allow(conn: { id: string }, reference: string): Promise<boolean> {
      // The connection's count: read then written, so two instances at one moment may each let one more through.
      const bucket = Math.floor(now() / windowMs);
      const ck = `lookups:${conn.id}:${bucket}`;
      const used = Number((await store.get(ck)) ?? "0") || 0;
      if (used >= perConnection) return false;
      await store.set(ck, String(used + 1), windowMs);
      // The reference's tries: one atomic slot each, so the limit holds exactly, on any number of instances.
      const rk = `lookup:${name(conn.id, reference)}`;
      for (let i = 0; i < perReference; i++) if (await store.add(`${rk}:${i}`, "", windowMs)) return true;
      return false;
    },
  };
}

export type TrackAdapter<T extends object> = {
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  /** GET /v1/status. */
  status: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/organization: who the organization is, what can be looked up and asked for. */
  organization: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/directory. Leave out when the adapter publishes no directory. */
  directory?: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** GET /v1/events. Leave out when the adapter publishes no events. */
  events?: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** POST /v1/lookup. */
  lookup: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** POST /v1/request. */
  submit: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** GET /v1/request/{id}. */
  requestState: (conn: Conn<T>, id: string) => Promise<Response>;
  /** DELETE /v1/request/{id}: the person withdraws it. */
  withdraw?: (conn: Conn<T>, id: string) => Promise<Response>;
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  deadlines?: { read: number; write: number };
};

/** track/1's routes. BizPlug's signature is required on every call, reads included (track/1 §2): a lookup is a write in all but name. */
export function createTrackApp<T extends object>(kit: Kit<T>, adapter: TrackAdapter<T>): Handler {
  const absent = (what: string) => Promise.resolve(json(404, { error: { code: "not_found", message: `This adapter publishes no ${what}.` } }));
  return createContractApp<T>(kit, {
    contract: "track/1",
    signed: ["/v1/"],
    connect: adapter.connect,
    connectToken: adapter.connectToken,
    disconnected: adapter.disconnected,
    pages: adapter.pages,
    deadlines: adapter.deadlines,
    route(conn, m, path, url, body, d) {
      if (path === "/v1/status" && m === "GET") return within(d.read, adapter.status(conn));
      if (path === "/v1/organization" && m === "GET") return within(d.read, adapter.organization(conn));
      if (path === "/v1/directory" && m === "GET") return adapter.directory ? within(d.read, adapter.directory(conn, url)) : absent("directory");
      if (path === "/v1/events" && m === "GET") return adapter.events ? within(d.read, adapter.events(conn, url)) : absent("events");
      if (path === "/v1/lookup" && m === "POST") return within(d.read, adapter.lookup(conn, body));
      if (path === "/v1/request" && m === "POST") return within(d.write, adapter.submit(conn, body));
      const one = /^\/v1\/request\/([A-Za-z0-9_-]{1,128})$/.exec(path);
      if (one && m === "GET") return within(d.read, adapter.requestState(conn, one[1]));
      if (one && m === "DELETE") return adapter.withdraw ? within(d.write, adapter.withdraw(conn, one[1])) : Promise.resolve(json(409, { error: { code: "unavailable", message: "A request cannot be withdrawn here; contact the organization." } }));
      return null;
    },
  });
}
