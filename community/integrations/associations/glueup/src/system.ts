/**
 * The client for Glue Up's open API v2: the one file that is all about Glue Up. Each method is one question the
 * adapter asks, with the page of Glue Up's API document (https://glueup.apidog.io) that says so.
 *
 *   Servers: https://api-services.glueup.com/v2 (global), https://api-services.glueup.cn/v2 (China),
 *            https://api.glueup.ru/v2 (Russia); https://api-demo-story.glueup.com/v2 (integration demo)
 *   Every call: header `a: v=1.0;k=<public key>;ts=<ms>;d=<digest>`, where the digest is the hex HMAC-SHA256, keyed
 *   with the private key, of requestMethod + publicKey + "1.0" + ts (Introduction: API Request Structure); and
 *   header `requestOrganizationId: <organization id>` on the membership directory calls.
 *
 *   POST /membershipDirectory/corporateMemberships/basic  { filter, search, order, offset, limit }
 *        → { value: [ { id, membershipId, featured, name } ], metadata: { pagination: { total } } }
 *          "only active company memberships"            (Retrieve the Basic Company Membership Directory List)
 *   GET  /membershipDirectory/member/{memberId}
 *        → { value: { membership: { id, membershipType: { id, title, type }, startDate },
 *                     individualMember: { id, emailAddress: { value }, givenName, familyName, companyName } } }
 *                                                       (Retrieve the Membership Member by Member ID)
 *   POST /event/list  { projection, filter: [ { projection, operator, values } ], order, offset, limit, language }
 *        → { value: [ { id, title, startDateTime, endDateTime, venueInfo: { name, cityName, timezone }, published } ] }
 *                                                       (Retrieve the Event List)
 *   PUT  /subscription/subscribeList  { givenName, familyName, emailAddress: { value }, phoneNumber: { value },
 *                                       notes: [ { note } ], organizationId, listId }
 *        → { value: { id, subscribed, ... } }           (Subscribe User to an Organization)
 *
 * Not said by Glue Up's document, and to verify on an account with APIs enabled: how the API answers a member id
 * that is not in the directory (taken here as a 404 or an empty `value`), whether the by-id call answers members
 * whose membership lapsed, the format of `startDateTime` (taken as epoch milliseconds or an ISO string), and whether
 * subscribing an email that is already a contact changes that contact's name or phone.
 */
import { createHmac } from "node:crypto";
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a request, and the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 5_000;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Glue Up refused the saved API keys; connect the organization again.";
const VERSION = "1.0";
/** Companies read at most for the directory: 5 pages of 100. */
const PAGE = 100;
const MAX_PAGES = 5;

export type Company = { id: string; name: string };
export type Member = { id: string; email: string; companyName?: string; level?: string };
export type GlueEvent = { id: string; title: string; start: string; end?: string; location?: string };
export type Credentials = { api: string; publicKey: string; privateKey: string; organizationId: string };

/** Glue Up answered and said no (a 4xx other than 401, 403 and 429): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Glue Up refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const idOf = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" && /^\d{1,18}$/.test(v) ? v : undefined);
/** An answer that is not what the document says is never guessed at: the call fails. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Glue Up's ${what} was not in the documented form.`);
/** A date-time Glue Up gives as epoch milliseconds or as an ISO string, as an ISO string; else undefined. */
const when = (v: unknown) => {
  const ms = typeof v === "number" ? v : typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? Date.parse(v) : Number.NaN;
  return Number.isFinite(ms) ? (typeof v === "string" ? v : new Date(ms).toISOString()) : undefined;
};

/** The `a` header: Glue Up's signature of one call (Introduction: API Request Structure). */
export function authHeader(method: string, publicKey: string, privateKey: string, ts: number): string {
  const d = createHmac("sha256", Buffer.from(privateKey, "utf8")).update(`${method}${publicKey}${VERSION}${ts}`).digest("hex");
  return `v=${VERSION};k=${publicKey};ts=${ts};d=${d}`;
}

export type SystemDeps = { fetch: FetchLike; now: () => number };

export class GlueUpClient {
  private readonly deps: SystemDeps;
  private readonly c: Credentials;
  constructor(deps: SystemDeps, credentials: Credentials) {
    this.deps = deps;
    this.c = credentials;
  }

  /**
   * One call: the `value` of Glue Up's answer; or Glue Up said no and did nothing (`unauthorized` for 401 or 403,
   * Refused for another 4xx, a 429 as `upstream_unavailable`); or it is not known what it did (no answer, a 5xx).
   * An answer with `errors` is a refusal too.
   */
  private async call(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.c.api}${path}`, {
        method,
        headers: {
          a: authHeader(method, this.c.publicKey, this.c.privateKey, this.deps.now()),
          requestOrganizationId: this.c.organizationId,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the organization's keys must not sign calls to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Glue Up did not answer in time.");
    }
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Glue Up's rate limit was reached; try again shortly.", 60);
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Glue Up answered ${res.status}.`);
    let r: unknown;
    try {
      r = await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Glue Up's answer was not JSON.");
    }
    if (!record(r)) throw broken("answer");
    if (Array.isArray(r.errors) && r.errors.length) throw new Refused(400);
    return r.value;
  }

  /** The organization's active company memberships in its membership directory, by name (at most 500). */
  async companies(): Promise<Company[]> {
    const out: Company[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const v = await this.call("POST", "/membershipDirectory/corporateMemberships/basic", { projection: [], filter: [], order: { name: "asc" }, offset: page * PAGE, limit: PAGE });
      if (!Array.isArray(v)) throw broken("company directory");
      for (const c of v) {
        const id = record(c) ? idOf(c.id) : undefined;
        const name = record(c) ? text(c.name) : undefined;
        if (id && name) out.push({ id, name });
      }
      if (v.length < PAGE) break;
    }
    return out;
  }

  /** One member of the membership directory by their member id, or null when there is none. */
  async member(memberId: string): Promise<Member | null> {
    let v: unknown;
    try {
      v = await this.call("GET", `/membershipDirectory/member/${encodeURIComponent(memberId)}`);
    } catch (e) {
      if (e instanceof Refused && (e.answered === 404 || e.answered === 400)) return null;
      throw e;
    }
    if (v === null || v === undefined || (record(v) && Object.keys(v).length === 0)) return null;
    if (!record(v) || !record(v.individualMember)) throw broken("member");
    const m = v.individualMember;
    const email = record(m.emailAddress) ? text(m.emailAddress.value) : undefined;
    const id = idOf(m.id);
    if (!id || !email) return null;
    const type = record(v.membership) && record(v.membership.membershipType) ? text(v.membership.membershipType.title) : undefined;
    return { id, email, ...(text(m.companyName) ? { companyName: text(m.companyName) } : {}), ...(type ? { level: type } : {}) };
  }

  /** Published events open to the public, the latest first (at most 50); the adapter keeps the upcoming ones. */
  async events(): Promise<GlueEvent[]> {
    const v = await this.call("POST", "/event/list", {
      projection: ["id", "title", "startDateTime", "endDateTime", "venueInfo"],
      filter: [
        { projection: "published", operator: "eq", values: [true] },
        { projection: "openToPublic", operator: "eq", values: [true] },
      ],
      order: { startDateTime: "desc" },
      offset: 0,
      limit: 50,
      language: { code: "en" },
    });
    if (!Array.isArray(v)) throw broken("list of events");
    const out: GlueEvent[] = [];
    for (const e of v) {
      if (!record(e)) continue;
      const id = idOf(e.id);
      const title = text(e.title);
      const start = when(e.startDateTime);
      if (!id || !title || !start) continue;
      const venue = record(e.venueInfo) ? e.venueInfo : {};
      const location = [text(venue.name), text(venue.cityName)].filter(Boolean).join(", ");
      out.push({ id, title, start, ...(when(e.endDateTime) ? { end: when(e.endDateTime) } : {}), ...(location ? { location } : {}) });
    }
    return out;
  }

  /**
   * Adds a person to one of the organization's subscriber lists, with their enquiry as a note, for the team to pick
   * up in Glue Up (Subscribe User to an Organization). Answers Glue Up's id for the subscription.
   */
  async subscribe(input: { listId: string; givenName: string; familyName: string; email: string; phone?: string; note: string }): Promise<string> {
    const v = await this.call("PUT", "/subscription/subscribeList", {
      givenName: input.givenName,
      familyName: input.familyName,
      emailAddress: { value: input.email },
      ...(input.phone ? { phoneNumber: { value: input.phone.slice(0, 50) } } : {}),
      notes: [{ note: input.note }],
      organizationId: Number(this.c.organizationId),
      listId: Number(input.listId),
    });
    const id = record(v) ? idOf(v.id) : undefined;
    if (!id) throw broken("subscription");
    return id;
  }
}
