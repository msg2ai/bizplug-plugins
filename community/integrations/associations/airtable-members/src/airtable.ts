/**
 * An Airtable Web API client (https://airtable.com/developers/web/api/introduction), one per connection. Only the
 * calls this adapter makes, each with the page of the docs it follows:
 *
 *   GET   /v0/meta/bases                                  List bases (schema.bases:read): `bases[]` `{ id, name, permissionLevel }`, `offset`
 *   GET   /v0/meta/bases/{baseId}/tables                  Get base schema (schema.bases:read): `tables[]` `{ id, name, primaryFieldId, fields[] { id, name, type, options } }`
 *   POST  /v0/{baseId}/{tableIdOrName}/listRecords        List records (data.records:read), the parameters in the body: `filterByFormula`,
 *                                                         `fields`, `pageSize` (at most 100), `maxRecords`, `offset`. Answer `records[]`
 *                                                         `{ id, createdTime, fields }` and `offset` while there are more. Empty cells are left out.
 *   GET   /v0/{baseId}/{tableIdOrName}/{recordId}         Get record (data.records:read)
 *   POST  /v0/{baseId}/{tableIdOrName}                    Create records (data.records:write), the single-record form `{ fields, typecast }`
 *   PATCH /v0/{baseId}/{tableIdOrName}/{recordId}         Update record (data.records:write): only the fields sent change
 *
 * Access is a personal access token, `Authorization: Bearer <token>` (Authentication). Errors are
 * `{ "error": { "type", "message" } }` (Errors; one documented 404 has `error` as a plain string). Rate limit: 5
 * requests a second per base, then 429 and 30 seconds to wait (Rate limits).
 */
import { AdapterError } from "../../../kit/src/index.ts";
import { type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for a request: two or three calls fit in a read. */
const READ_TIMEOUT_MS = 3_000;
const WRITE_TIMEOUT_MS = 7_000;
const RECONNECT = "Airtable refused the saved personal access token; make a new one (airtable.com/create/tokens) and connect again.";

export type AtField = { id: string; name: string; type: string; options?: Record<string, unknown> };
export type AtTable = { id: string; name: string; primaryFieldId?: string; fields: AtField[] };
export type AtRecord = { id: string; createdTime?: string; fields: Record<string, unknown> };
export type ListQuery = { filterByFormula?: string; fields?: string[]; maxRecords?: number; pageSize?: number };

/** Airtable answered and said no (a 4xx other than 401 and 429): nothing was done. */
export class AtError extends Error {
  readonly status: number;
  readonly type: string;
  constructor(status: number, type: string) {
    super(`Airtable answered ${status} ${type}`);
    this.status = status;
    this.type = type;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const broken = (what: string) => new AdapterError("upstream_unavailable", `Airtable's ${what} was not in the documented form.`);

function recordOf(v: unknown): AtRecord | null {
  return record(v) && typeof v.id === "string" && record(v.fields) ? { id: v.id, fields: v.fields, ...(typeof v.createdTime === "string" ? { createdTime: v.createdTime } : {}) } : null;
}

export class AirtableClient {
  private readonly api: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(api: string, token: string, fetchImpl: FetchLike) {
    this.api = api;
    this.token = token;
    this.fetchImpl = fetchImpl;
  }

  private async call(method: "GET" | "POST" | "PATCH", path: string, body?: unknown): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${this.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" || path.endsWith("/listRecords") ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS),
        // Never followed: the token must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Airtable did not answer in time.");
    }
    let parsed: unknown = null;
    try {
      const text = await res.text();
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (res.ok) return parsed;
    const err = record(parsed) ? parsed.error : undefined;
    const type = typeof err === "string" ? err : record(err) && typeof err.type === "string" ? err.type : "";
    if (res.status === 401) throw new AdapterError("unauthorized", RECONNECT);
    // Rate limits: "wait 30 seconds before subsequent requests will succeed".
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Airtable's rate limit was reached; try again shortly.", 30);
    if (res.status >= 400 && res.status < 500) throw new AtError(res.status, type || "UNKNOWN");
    throw new AdapterError("upstream_unavailable", `Airtable answered ${res.status}.`);
  }

  /** The name of one base the token can open, or null when it is not among them (at most 5 pages of 1,000). */
  async baseName(baseId: string): Promise<string | null> {
    let offset: string | undefined;
    for (let page = 0; page < 5; page++) {
      const r = await this.call("GET", `/v0/meta/bases${offset ? `?offset=${encodeURIComponent(offset)}` : ""}`);
      if (!record(r) || !Array.isArray(r.bases)) throw broken("list of bases");
      const hit = r.bases.find((b) => record(b) && b.id === baseId);
      if (hit) return typeof (hit as Record<string, unknown>).name === "string" ? ((hit as Record<string, unknown>).name as string) : "";
      if (typeof r.offset !== "string" || !r.offset) return null;
      offset = r.offset;
    }
    return null;
  }

  /** The tables of a base, with their fields. */
  async tables(baseId: string): Promise<AtTable[]> {
    const r = await this.call("GET", `/v0/meta/bases/${encodeURIComponent(baseId)}/tables`);
    if (!record(r) || !Array.isArray(r.tables)) throw broken("base schema");
    return r.tables
      .filter((t): t is Record<string, unknown> => record(t) && typeof t.id === "string" && typeof t.name === "string" && Array.isArray(t.fields))
      .map((t) => ({
        id: t.id as string,
        name: t.name as string,
        ...(typeof t.primaryFieldId === "string" ? { primaryFieldId: t.primaryFieldId } : {}),
        fields: (t.fields as unknown[]).filter((f): f is AtField => record(f) && typeof f.id === "string" && typeof f.name === "string" && typeof f.type === "string"),
      }));
  }

  /** Records of a table, page after page (100 a page), at most `pages` pages. */
  async list(baseId: string, table: string, q: ListQuery, pages = 1): Promise<AtRecord[]> {
    const out: AtRecord[] = [];
    let offset: string | undefined;
    for (let page = 0; page < pages; page++) {
      const r = await this.call("POST", `/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(table)}/listRecords`, { pageSize: 100, ...q, ...(offset ? { offset } : {}) });
      if (!record(r) || !Array.isArray(r.records)) throw broken("list of records");
      for (const x of r.records) {
        const rec = recordOf(x);
        if (rec) out.push(rec);
      }
      if (typeof r.offset !== "string" || !r.offset) break;
      offset = r.offset;
    }
    return out;
  }

  /** One record, or null when Airtable has none by that id (404). */
  async get(baseId: string, table: string, recordId: string): Promise<AtRecord | null> {
    try {
      const r = recordOf(await this.call("GET", `/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(table)}/${encodeURIComponent(recordId)}`));
      if (!r) throw broken("record");
      return r;
    } catch (e) {
      if (e instanceof AtError && e.status === 404) return null;
      throw e;
    }
  }

  /** A new record. `typecast`: Airtable turns text into a select's option (and makes the option when it is new). */
  async create(baseId: string, table: string, fields: Record<string, unknown>): Promise<AtRecord> {
    const r = recordOf(await this.call("POST", `/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(table)}`, { fields, typecast: true }));
    if (!r) throw broken("new record");
    return r;
  }

  /** PATCH: only these fields change. */
  async update(baseId: string, table: string, recordId: string, fields: Record<string, unknown>): Promise<AtRecord> {
    const r = recordOf(await this.call("PATCH", `/v0/${encodeURIComponent(baseId)}/${encodeURIComponent(table)}/${encodeURIComponent(recordId)}`, { fields, typecast: true }));
    if (!r) throw broken("record");
    return r;
  }
}
