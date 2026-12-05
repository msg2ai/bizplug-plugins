/**
 * The client for Starter Members's API: the one file that is all about the membership system. Each method is one
 * question the adapter asks. Rewrite their insides for your system, and write next to each which page of its
 * documentation says so; what they answer can stay as it is, so src/app.ts hardly changes.
 *
 * Starter Members is imaginary. Its API, as test/helpers.ts answers it (amounts are decimals in the major unit):
 *
 *   Authorization: Bearer <the organization's API key>
 *   GET  /v1/organization           { name, website?, timezone?, currency, plans: [ { id, name, description?, dues?, period?, open } ] }
 *   GET  /v1/members                [ { id, listed, public: { company?, category?, about?, website?, email?, phone? } } ]
 *                                   `listed`: the member agreed to be in the directory; `public`: only the fields it
 *                                   marked public (the rest of a member is never in this answer)
 *   GET  /v1/members/{number}       { number, email, status: "active" | "lapsed" | "pending" | "suspended", plan?, renews_on? }   404
 *   POST /v1/applications           201 { id, status: "received" }        409: that kind is closed now
 *   GET  /v1/applications/{id}      { id, status: "received" | "in_review" | "accepted" | "rejected" | "withdrawn" | "closed" }
 *   POST /v1/applications/{id}/withdraw   { id, status: "withdrawn" }   409: already decided
 */
import { AdapterError, type FetchLike } from "../../../src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a request, and the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 5_000;
const WRITE_TIMEOUT_MS = 12_000;
const RECONNECT = "Starter Members refused the saved API key; connect the account again.";

export type Plan = { id: string; name: string; description?: string; dues?: unknown; period?: string; open: boolean };
export type Organization = { name: string; website?: string; timezone?: string; currency: string; plans: Plan[] };
/** A member as the directory may show it: `public` holds only what the member marked public. */
export type Member = { id: string; listed: boolean; public: Record<string, unknown> };
export type Membership = { number: string; email: string; status: string; plan?: string; renews_on?: string };
export type ApplicationStatus = "received" | "in_review" | "accepted" | "rejected" | "withdrawn" | "closed";
export type Application = { id: string; status: ApplicationStatus };
export type NewApplication = {
  kind: string;
  plan?: string;
  topic: string;
  message: string;
  name: string;
  email: string;
  phone?: string;
  reference?: string;
  /** A mark of BizPlug's request: where your system keeps an external id, a lost answer can be found by it. */
  external_id: string;
};

/** The system answered and said no (a 4xx other than 401 and 429): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Starter Members refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v : undefined);
/** An answer that is not what the documentation says is never guessed at: the call fails. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Starter Members's ${what} was not in the documented form.`);
const STATUSES = ["received", "in_review", "accepted", "rejected", "withdrawn", "closed"];

export type SystemDeps = { api: string; fetch: FetchLike };

export class SystemClient {
  private readonly deps: SystemDeps;
  private readonly apiKey: string;
  constructor(deps: SystemDeps, apiKey: string) {
    this.deps = deps;
    this.apiKey = apiKey;
  }

  /**
   * One call: the answer as JSON; or the system said no and did nothing (`unauthorized` for 401, Refused for another
   * 4xx, a 429 as `upstream_unavailable` with its Retry-After); or it is not known what it did (no answer, a 5xx).
   */
  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the organization's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Members did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Starter Members's rate limit was reached; try again shortly.", 60);
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Starter Members answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Members's answer was not JSON.");
    }
  }

  /** Who the organization is, its currency and its membership plans. */
  async organization(): Promise<Organization> {
    const r = await this.call("GET", "/v1/organization");
    if (!record(r) || typeof r.name !== "string" || typeof r.currency !== "string" || !Array.isArray(r.plans)) throw broken("organization");
    const plans = r.plans.filter((p): p is Record<string, unknown> => record(p) && typeof p.id === "string" && typeof p.name === "string");
    return {
      name: r.name,
      currency: r.currency,
      ...(text(r.website) ? { website: text(r.website) } : {}),
      ...(text(r.timezone) ? { timezone: text(r.timezone) } : {}),
      plans: plans.map((p) => ({ id: p.id as string, name: p.name as string, description: text(p.description), dues: p.dues, period: text(p.period), open: p.open === true })),
    };
  }

  /** Every member with what it marked public. A member without an id is left out. */
  async members(): Promise<Member[]> {
    const r = await this.call("GET", "/v1/members");
    if (!Array.isArray(r)) throw broken("list of members");
    return r.filter((m): m is Member => record(m) && typeof m.id === "string" && typeof m.listed === "boolean" && record(m.public));
  }

  /** One membership by its number, or null when there is none. */
  async membership(number: string): Promise<Membership | null> {
    let r: unknown;
    try {
      r = await this.call("GET", `/v1/members/${encodeURIComponent(number)}`);
    } catch (e) {
      if (e instanceof Refused && e.answered === 404) return null;
      throw e;
    }
    if (!record(r) || typeof r.number !== "string" || typeof r.email !== "string" || typeof r.status !== "string") throw broken("membership");
    return { number: r.number, email: r.email, status: r.status, ...(text(r.plan) ? { plan: text(r.plan) } : {}), ...(text(r.renews_on) ? { renews_on: text(r.renews_on) } : {}) };
  }

  /** A new application or enquiry, for the organization to review. Refused(409) when that kind is closed now. */
  async apply(input: NewApplication): Promise<Application> {
    return this.applicationOf(await this.call("POST", "/v1/applications", input));
  }

  async application(id: string): Promise<Application> {
    return this.applicationOf(await this.call("GET", `/v1/applications/${encodeURIComponent(id)}`));
  }

  /** Withdraws it; withdrawing a withdrawn one answers it again. Refused(409) once it was decided. */
  async withdraw(id: string): Promise<Application> {
    return this.applicationOf(await this.call("POST", `/v1/applications/${encodeURIComponent(id)}/withdraw`));
  }

  /** An id that is safe in an address and fits a request id, and a documented status. */
  private applicationOf(r: unknown): Application {
    if (!record(r) || typeof r.id !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(r.id) || !STATUSES.includes(r.status as string)) throw broken("application");
    return { id: r.id, status: r.status as ApplicationStatus };
  }
}
