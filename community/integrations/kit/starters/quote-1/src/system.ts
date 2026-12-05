/**
 * The client for Starter Jobs's API: the one file that is all about the field-service system. Each method is one
 * question the adapter asks. Rewrite their insides for your system, and write next to each which page of its
 * documentation says so; what they answer can stay as it is, so src/app.ts hardly changes.
 *
 * Starter Jobs is imaginary. Its API, as test/helpers.ts answers it (amounts are decimals in the major unit):
 *
 *   Authorization: Bearer <the business's API key>
 *   GET  /v1/company                  { id, name, currency, time_zone, postal_codes?: string[], phone? }
 *   GET  /v1/services                 [ { id, name, description?, price: number | null, unit?, per_unit?, from?,
 *                                         min?, max?, taxable?, visit_required?, active?, add_ons?: [ { id, name, price } ] } ]
 *   POST /v1/leads                    201 { id, status }      a new lead (a job request) for the business to price
 *   GET  /v1/leads/{id}               { id, status, updated_at?, quote_total? }
 *   POST /v1/leads/{id}/withdraw      { id, status: "withdrawn" }                  409: the business took it on
 *
 * A lead's status: new, reviewing, scheduled, quoted, won, done, lost, withdrawn.
 */
import { AdapterError, type FetchLike } from "../../../src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a request; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
const WRITE_TIMEOUT_MS = 12_000;

export type Company = { id: string; name: string; currency: string; time_zone: string; postal_codes: string[]; phone?: string };
export type AddOn = { id: string; name: string; price: unknown };
/** A service as the system lists it. `price` is null when the business prices it after a visit. */
export type Service = {
  id: string;
  name: string;
  description?: string;
  price: unknown;
  unit?: string;
  per_unit?: boolean;
  from?: boolean;
  min?: number;
  max?: number;
  taxable?: boolean;
  visit_required?: boolean;
  active?: boolean;
  add_ons: AddOn[];
};
export type LeadStatus = "new" | "reviewing" | "scheduled" | "quoted" | "won" | "done" | "lost" | "withdrawn";
export type Lead = { id: string; status: LeadStatus; updated_at?: string; quote_total?: unknown };
export type NewLead = {
  /** Made from the signed offer: the same estimate always sends the same reference. */
  reference: string;
  customer: { name: string; email: string; phone?: string };
  address?: { line1: string; line2?: string; city: string; region?: string; postal_code: string; country?: string };
  items: { service: string; quantity: number; add_ons: string[] }[];
  answers?: Record<string, string | number | boolean>;
  preferred_dates?: string[];
  visit_at?: string;
  description: string;
  /** What the customer was shown in the chat, in words, for the business. */
  estimate_note: string;
};

const STATUSES: LeadStatus[] = ["new", "reviewing", "scheduled", "quoted", "won", "done", "lost", "withdrawn"];

/** The system answered and said no (a 4xx other than 401 and 429): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `Starter Jobs refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v : undefined);
/** An answer that is not what the documentation says is never guessed at: the call fails, and BizPlug falls back. */
const broken = (what: string) => new AdapterError("upstream_unavailable", `Starter Jobs's ${what} was not in the documented form.`);

export type SystemDeps = { api: string; fetch: FetchLike };

export class SystemClient {
  private readonly deps: SystemDeps;
  private readonly apiKey: string;
  constructor(deps: SystemDeps, apiKey: string) {
    this.deps = deps;
    this.apiKey = apiKey;
  }

  /**
   * One call. It ends in one of three ways, and src/app.ts relies on telling them apart: the answer as JSON; the
   * system said no and did nothing (`unauthorized` for 401, Refused for another 4xx); or it is not known what the
   * system did (no answer in time, a 5xx, an answer that is not JSON).
   */
  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.apiKey}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Jobs did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", "Starter Jobs refused the saved API key; connect the account again.");
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Starter Jobs's rate limit was reached; try again shortly.", 60);
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Starter Jobs answered ${res.status}.`);
    try {
      return await res.json();
    } catch {
      throw new AdapterError("upstream_unavailable", "Starter Jobs's answer was not JSON.");
    }
  }

  /** Whose account the key opens: its name, the one currency its prices are in, its time zone and the area it serves. */
  async company(): Promise<Company> {
    const r = await this.call("GET", "/v1/company");
    if (!record(r) || typeof r.id !== "string" || typeof r.name !== "string" || typeof r.currency !== "string" || typeof r.time_zone !== "string") throw broken("company");
    const codes = Array.isArray(r.postal_codes) ? r.postal_codes.filter((c): c is string => typeof c === "string") : [];
    return { id: r.id, name: r.name, currency: r.currency, time_zone: r.time_zone, postal_codes: codes, ...(text(r.phone) ? { phone: text(r.phone) } : {}) };
  }

  /** Every service of the account. One that does not say its id and name is left out. */
  async services(): Promise<Service[]> {
    const r = await this.call("GET", "/v1/services");
    if (!Array.isArray(r)) throw broken("list of services");
    return r
      .filter((x): x is Record<string, unknown> => record(x) && typeof x.id === "string" && typeof x.name === "string")
      .map((x) => ({
        ...(x as unknown as Service),
        add_ons: Array.isArray(x.add_ons) ? x.add_ons.filter((a): a is AddOn => record(a) && typeof a.id === "string" && typeof a.name === "string") : [],
      }));
  }

  /** A new lead: the job request the business reviews, prices and confirms in Starter Jobs. */
  async createLead(lead: NewLead): Promise<Lead> {
    return this.leadOf(await this.call("POST", "/v1/leads", lead));
  }

  async lead(id: string): Promise<Lead> {
    return this.leadOf(await this.call("GET", `/v1/leads/${encodeURIComponent(id)}`));
  }

  /** Withdraws a lead. Refused(409) once the business has taken it on. */
  async withdraw(id: string): Promise<Lead> {
    return this.leadOf(await this.call("POST", `/v1/leads/${encodeURIComponent(id)}/withdraw`));
  }

  /** A lead as documented: an id that is safe in an address, and a status from the list. */
  private leadOf(r: unknown): Lead {
    if (!record(r) || typeof r.id !== "string" || !/^[A-Za-z0-9._-]{1,60}$/.test(r.id) || !STATUSES.includes(r.status as LeadStatus)) throw broken("lead");
    return { id: r.id, status: r.status as LeadStatus, ...(text(r.updated_at) ? { updated_at: text(r.updated_at) } : {}), ...(r.quote_total !== undefined ? { quote_total: r.quote_total } : {}) };
  }
}
