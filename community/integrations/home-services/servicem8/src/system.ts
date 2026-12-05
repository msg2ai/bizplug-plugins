/**
 * ServiceM8's REST API (https://developer.servicem8.com/docs/rest-overview), one client per connection.
 *
 * Base address https://api.servicem8.com/api_1.0, JSON over HTTP, and the business's private-app API key in the
 * `X-API-Key` header on every call (developer.servicem8.com/docs/authentication: made in ServiceM8 under Settings >
 * API Keys, no developer account needed). The calls this adapter makes, each from the API reference:
 *
 *   GET    /vendor.json                         the account: uuid, name, currency, timezone_name, website (listVendors)
 *   GET    /material.json?$filter=active eq 1&cursor=-1
 *                                               the price list: uuid, name, item_description, price (text),
 *                                               price_includes_taxes (0/1), item_is_inventoried (0/1), active
 *                                               (listMaterials; pages of up to 1,000, the next in `x-next-cursor`)
 *   GET    /companycontact.json?$filter=email eq '<email>' and active eq 1
 *                                               a client that already has this email (listCompanyContacts)
 *   POST   /company.json                       a new client ("Company" in the API) (createClients)
 *   POST   /companycontact.json                its contact, type BILLING (createCompanyContacts)
 *   POST   /job.json                           the request: a job with status "Quote" (createJobs)
 *   POST   /jobcontact.json                    the customer as the job's contact, type JOB (createJobContacts)
 *   POST   /jobmaterial.json                   each estimated line on the job, so the business's quote starts from it
 *                                               (createJobMaterials)
 *   GET    /job/{uuid}.json                    a job: status, active, quote_sent, job_is_scheduled_until_stamp (getJobs)
 *   DELETE /job/{uuid}.json                    archives a job: `active` becomes 0 (deleteJobs)
 *
 * A create answers 200 `{ "errorCode": 0, "message": "OK" }` and the new record's uuid in the `x-record-uuid`
 * header; a uuid may also be given in the body ("UUID is optional for record creation"), which this adapter does
 * for the job so that a repeat can find it. Limits: 180 requests a minute and 20,000 a day per account, then 429
 * with a text body.
 */
import { createHash } from "node:crypto";
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a request; the kit answers 503 a little before that. */
const READ_TIMEOUT_MS = 3_500;
/** A request makes several writes in a row: each gets less than the whole. */
const WRITE_TIMEOUT_MS = 4_000;
/** 2 pages of 1,000 materials: a quote/1 catalog holds 500 services. */
const MAX_PAGES = 2;

export type Vendor = { uuid: string; name: string; currency: string; timezone: string; website?: string };
export type Material = {
  uuid: string;
  name: string;
  item_description?: string;
  /** As ServiceM8 writes it, a decimal in text ("120.00"); read by toMinor only. */
  price: unknown;
  price_includes_taxes: boolean;
  item_is_inventoried: boolean;
};
export type JobStatus = "Quote" | "Work Order" | "Unsuccessful" | "Completed";
export type Job = { uuid: string; status: JobStatus; active: boolean; quoteSent: boolean; scheduled: boolean };

const STATUSES: JobStatus[] = ["Quote", "Work Order", "Unsuccessful", "Completed"];

/** ServiceM8 answered and said no (a 4xx other than 401 and 429): it did nothing. */
export class Refused extends AdapterError {
  readonly answered: number;
  constructor(answered: number) {
    super("upstream_unavailable", `ServiceM8 refused the request (${answered}).`);
    this.answered = answered;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => (typeof v === "string" ? v : undefined);
/** ServiceM8's flags are 0/1, as numbers or text. */
const flag = (v: unknown) => v === 1 || v === "1" || v === true;
/** A timestamp that says something: ServiceM8 writes an empty one as "" or "0000-00-00 00:00:00". */
const stamped = (v: unknown) => typeof v === "string" && /[1-9]/.test(v);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const broken = (what: string) => new AdapterError("upstream_unavailable", `ServiceM8's ${what} was not in the documented form.`);

/** A uuid made from a text: the same estimate always names the same job. Version 4 layout, so it reads as any uuid. */
export function uuidFrom(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export type SystemDeps = { api: string; fetch: FetchLike };
type Answer = { body: unknown; headers: Headers };

export class SystemClient {
  private readonly deps: SystemDeps;
  private readonly apiKey: string;
  constructor(deps: SystemDeps, apiKey: string) {
    this.deps = deps;
    this.apiKey = apiKey;
  }

  /**
   * One call. It ends in one of three ways, kept apart: the answer; ServiceM8 said no and did nothing
   * (`unauthorized` for 401, Refused for another 4xx); or it is not known what it did (no answer in time, a 5xx,
   * an answer that is not JSON).
   */
  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<Answer> {
    let res: Response;
    try {
      res = await this.deps.fetch(`${this.deps.api}${path}`, {
        method,
        headers: { "x-api-key": this.apiKey, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the business's key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "ServiceM8 did not answer in time.");
    }
    if (res.status === 401) throw new AdapterError("unauthorized", "ServiceM8 refused the saved API key; connect the account again.");
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "ServiceM8's request limit was reached; try again shortly.", 60);
    if (res.status >= 400 && res.status < 500) throw new Refused(res.status);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `ServiceM8 answered ${res.status}.`);
    try {
      return { body: await res.json(), headers: res.headers };
    } catch {
      throw new AdapterError("upstream_unavailable", "ServiceM8's answer was not JSON.");
    }
  }

  /** A create: the new record's uuid, from `x-record-uuid` (or the one given), once ServiceM8 answered errorCode 0. */
  private async create(path: string, body: Record<string, unknown>): Promise<string> {
    const r = await this.call("POST", path, body);
    if (record(r.body) && r.body.errorCode !== undefined && r.body.errorCode !== 0) throw broken("answer to a create");
    const uuid = r.headers.get("x-record-uuid") ?? (typeof body.uuid === "string" ? body.uuid : "");
    if (!UUID.test(uuid)) throw broken("answer to a create");
    return uuid;
  }

  /** The account the key opens: its name, its one currency, its time zone. */
  async vendor(): Promise<Vendor> {
    const r = (await this.call("GET", "/vendor.json")).body;
    if (!Array.isArray(r)) throw broken("account");
    const v = r.find((x) => record(x) && x.active !== 0 && x.active !== "0");
    if (!record(v) || typeof v.uuid !== "string" || typeof v.name !== "string") throw broken("account");
    return { uuid: v.uuid, name: v.name, currency: text(v.currency)?.trim().toUpperCase() ?? "", timezone: text(v.timezone_name)?.trim() ?? "", ...(text(v.website) ? { website: text(v.website) } : {}) };
  }

  /** The active materials (ServiceM8's items, services and labour rates), up to 2,000. */
  async materials(): Promise<Material[]> {
    const out: Material[] = [];
    let cursor = "-1";
    for (let page = 0; page < MAX_PAGES; page++) {
      const q = new URLSearchParams({ $filter: "active eq 1", cursor });
      const r = await this.call("GET", `/material.json?${q}`);
      if (!Array.isArray(r.body)) throw broken("list of materials");
      for (const m of r.body) {
        if (!record(m) || typeof m.uuid !== "string" || typeof m.name !== "string" || m.active === 0 || m.active === "0") continue;
        out.push({
          uuid: m.uuid,
          name: m.name,
          ...(text(m.item_description) ? { item_description: text(m.item_description) } : {}),
          price: m.price,
          price_includes_taxes: flag(m.price_includes_taxes),
          item_is_inventoried: flag(m.item_is_inventoried),
        });
      }
      const next = r.headers.get("x-next-cursor");
      if (!next || next === cursor) break;
      cursor = next;
    }
    return out;
  }

  /** The client one of whose contacts has this email, if any. */
  async clientByEmail(email: string): Promise<string | null> {
    // An OData string in single quotes: a quote inside one is written twice.
    const q = new URLSearchParams({ $filter: `email eq '${email.replace(/'/g, "''")}' and active eq 1` });
    const r = (await this.call("GET", `/companycontact.json?${q}`)).body;
    if (!Array.isArray(r)) throw broken("list of client contacts");
    const hit = r.find((c) => record(c) && typeof c.company_uuid === "string" && UUID.test(c.company_uuid) && typeof c.email === "string" && c.email.toLowerCase() === email.toLowerCase());
    return hit ? (hit as { company_uuid: string }).company_uuid : null;
  }

  createClient(body: Record<string, unknown>) {
    return this.create("/company.json", body);
  }
  createClientContact(body: Record<string, unknown>) {
    return this.create("/companycontact.json", body);
  }
  createJob(body: Record<string, unknown>) {
    return this.create("/job.json", body);
  }
  createJobContact(body: Record<string, unknown>) {
    return this.create("/jobcontact.json", body);
  }
  createJobMaterial(body: Record<string, unknown>) {
    return this.create("/jobmaterial.json", body);
  }

  /** A job, or null when ServiceM8 has none with this uuid (404). */
  async job(uuid: string): Promise<Job | null> {
    let r: Answer;
    try {
      r = await this.call("GET", `/job/${encodeURIComponent(uuid)}.json`);
    } catch (e) {
      if (e instanceof Refused && e.answered === 404) return null;
      throw e;
    }
    const j = r.body;
    if (!record(j) || typeof j.uuid !== "string" || !STATUSES.includes(j.status as JobStatus)) throw broken("job");
    return { uuid: j.uuid, status: j.status as JobStatus, active: j.active === undefined || flag(j.active), quoteSent: flag(j.quote_sent), scheduled: stamped(j.job_is_scheduled_until_stamp) };
  }

  /** Archives a job (`active` 0). ServiceM8 calls this a delete; the job stays readable. */
  async archiveJob(uuid: string): Promise<void> {
    await this.call("DELETE", `/job/${encodeURIComponent(uuid)}.json`);
  }
}
