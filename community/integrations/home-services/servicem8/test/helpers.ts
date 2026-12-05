/**
 * A stand-in for ServiceM8's REST API that answers `fetch` as its API reference documents it
 * (developer.servicem8.com/reference): the same paths under /api_1.0, the `X-API-Key` header, arrays of records
 * with ServiceM8's field names, prices as decimal text, 0/1 flags, creates that answer `{ errorCode: 0, message:
 * "OK" }` with the new uuid in `x-record-uuid`, a 404 for an unknown job, a delete that archives (`active` 0), and
 * cursor pages with `x-next-cursor`. No network and no account: `npm test` and `npm run demo` run on this.
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { MemoryKv, createCaller, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T15:00:00Z");
export const BASE = "https://servicem8.adapter.example";
export const API = "https://api.servicem8.com/api_1.0";
export const KEY = "smk-0123456789abcdef0123456789abcdef";
/** The connect fields a business enters. */
export const FIELDS = { api_key: KEY, postal_codes: "78701, 787*" };

/** Material uuids, as ServiceM8 makes them. */
export const ID = {
  windows: "6a1c1f2e-0b4d-4c55-9f00-000000000001",
  screens: "6a1c1f2e-0b4d-4c55-9f00-000000000002",
  gutters: "6a1c1f2e-0b4d-4c55-9f00-000000000003",
  deepClean: "6a1c1f2e-0b4d-4c55-9f00-000000000004",
  roofMoss: "6a1c1f2e-0b4d-4c55-9f00-000000000005",
  guard: "6a1c1f2e-0b4d-4c55-9f00-000000000006",
  oven: "6a1c1f2e-0b4d-4c55-9f00-000000000007",
  old: "6a1c1f2e-0b4d-4c55-9f00-000000000008",
};

/** 18 windows (18 x 6.00) with screen washing (25.00 once) and gutters from 129.00: from 262.00, before tax. */
export const JOB = { items: [{ service: ID.windows, quantity: 18, add_ons: [ID.screens] }, { service: ID.gutters }], postal_code: "78704", preferred_dates: ["2027-03-04"] };
export const JOB_TOTAL = 26200;
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+1 512 555 0199" };
export const ADDRESS = { line1: "4 Elm St", city: "Austin", region: "TX", postal_code: "78704", country: "US" };

export type Call = { method: string; path: string; query: URLSearchParams; body?: Record<string, unknown>; key: string };
export type SmJob = Record<string, unknown> & { uuid: string; status: string; active: number; quote_sent: number; job_is_scheduled_until_stamp: string };

const material = (uuid: string, name: string, price: string, more: Record<string, unknown> = {}) => ({
  uuid,
  active: 1,
  edit_date: "2027-02-01 09:00:00",
  name,
  item_number: "",
  price,
  cost: "0.00",
  quantity_in_stock: 0,
  price_includes_taxes: 0,
  barcode: "",
  item_is_inventoried: 0,
  item_description: "",
  use_description_for_invoicing: "0",
  tax_rate_uuid: "",
  ...more,
});

export const MATERIALS = [
  material(ID.windows, "Window cleaning per window", "6.00", { item_description: "Inside and out, frames wiped." }),
  material(ID.screens, "Add-on: Screen washing", "25.00"),
  material(ID.gutters, "Gutter cleaning", "129.00", { item_description: "From 129.00; <b>final price</b> by length." }),
  material(ID.deepClean, "Deep clean, 3 bedrooms", "250.50"),
  material(ID.roofMoss, "Roof moss removal", "0.00", { item_description: "Priced on site." }),
  material(ID.guard, "Gutter guard (per metre)", "12.00", { item_is_inventoried: 1, quantity_in_stock: 40 }),
  material(ID.oven, "Oven clean", "99.00", { price_includes_taxes: 1 }),
  material(ID.old, "Old service", "50.00", { active: 0 }),
];

/** `on` may answer any call itself (an error, a slow answer, another shape); `keys` are the API keys it knows. */
export function fakeSystem(opts: { keys?: string[]; currency?: string; pageSize?: number; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const keys = new Set(opts.keys ?? [KEY]);
  const calls: Call[] = [];
  const materials = structuredClone(MATERIALS) as Record<string, unknown>[];
  const clients = new Map<string, Record<string, unknown>>();
  const contacts: Record<string, unknown>[] = [];
  const jobs = new Map<string, SmJob>();
  const jobContacts: Record<string, unknown>[] = [];
  const jobMaterials: Record<string, unknown>[] = [];
  const pageSize = opts.pageSize ?? 1000;
  const send = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const error = (status: number, message: string) => send({ errorCode: status === 400 ? 1000 : status, message }, status);
  const created = (uuid: string) => send({ errorCode: 0, message: "OK" }, 200, { "x-record-uuid": uuid });
  /** The `$filter` conditions this stand-in understands: `<field> eq <value>` joined by `and`. */
  const matches = (filter: string | null, r: Record<string, unknown>) =>
    !filter ||
    filter.split(/\s+and\s+/).every((cond) => {
      const m = /^(\w+) eq (?:'((?:[^']|'')*)'|(\d+))$/.exec(cond.trim());
      if (!m) return false;
      const want = m[2] !== undefined ? m[2].replace(/''/g, "'") : Number(m[3]);
      return typeof want === "number" ? Number(r[m[1]]) === want : r[m[1]] === want;
    });

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname.replace(/^\/api_1\.0/, ""), query: u.searchParams, key: init.headers["x-api-key"] ?? "", ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (!url.startsWith(`${API}/`)) return error(404, "Resource not found. The requested record does not exist or has been deleted.");
    if (!keys.has(call.key)) return error(401, "Authentication failed. Please check your API key or OAuth token.");
    const p = call.path;
    const filter = u.searchParams.get("$filter");
    const body = call.body ?? {};
    if (p === "/vendor.json" && call.method === "GET")
      return send([{ uuid: "a9d3e2c0-1111-4c2b-8000-00000000c042", active: 1, edit_date: "2026-01-01 12:00:00", name: "Bright Windows", currency: opts.currency ?? "USD", timezone_name: "America/Chicago", website: "https://brightwindows.example", email: "office@brightwindows.example", job_default_status: "Quote", displayed_amounts_are_tax_inclusive: "0" }]);
    if (p === "/material.json" && call.method === "GET") {
      const all = materials.filter((m) => matches(filter, m));
      const cursor = u.searchParams.get("cursor");
      if (cursor === null) return send(all);
      const start = cursor === "-1" ? 0 : all.findIndex((m) => m.uuid === cursor);
      if (start < 0) return error(400, "An error occurred completing your request");
      const page = all.slice(start, start + pageSize);
      const next = all[start + pageSize];
      return send(page, 200, next ? { "x-next-cursor": next.uuid as string } : {});
    }
    if (p === "/companycontact.json" && call.method === "GET") return send(contacts.filter((c) => matches(filter, c)));
    const create = /^\/(company|companycontact|job|jobcontact|jobmaterial)\.json$/.exec(p);
    if (create && call.method === "POST") {
      const uuid = typeof body.uuid === "string" ? body.uuid : randomUUID();
      const r = { ...body, uuid, active: 1, edit_date: "2027-03-01 09:00:00" };
      if (create[1] === "company") {
        if (typeof body.name !== "string" || !body.name) return error(400, "An error occurred completing your request");
        clients.set(uuid, r);
      } else if (create[1] === "companycontact") {
        if (!clients.has(body.company_uuid as string)) return error(400, "An error occurred completing your request");
        contacts.push(r);
      } else if (create[1] === "job") {
        if (!["Quote", "Work Order", "Unsuccessful", "Completed"].includes(body.status as string)) return error(400, "An error occurred completing your request");
        if (jobs.has(uuid)) return error(400, "An error occurred completing your request");
        jobs.set(uuid, { ...r, status: body.status as string, quote_sent: 0, job_is_scheduled_until_stamp: "", generated_job_id: String(1000 + jobs.size), total_invoice_amount: "0.00" } as SmJob);
      } else {
        if (!jobs.has(body.job_uuid as string)) return error(400, "An error occurred completing your request");
        (create[1] === "jobcontact" ? jobContacts : jobMaterials).push(r);
      }
      return created(uuid);
    }
    const one = /^\/job\/([^/]+)\.json$/.exec(p);
    if (one) {
      const j = jobs.get(decodeURIComponent(one[1]));
      if (!j) return error(404, "Resource not found. The requested record does not exist or has been deleted.");
      if (call.method === "GET") return send(j);
      if (call.method === "DELETE") {
        j.active = 0;
        return send({ errorCode: 0, message: "OK" });
      }
    }
    return error(404, "Resource not found. The requested record does not exist or has been deleted.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return { fetch, calls, to, materials, clients, contacts, jobs, jobContacts, jobMaterials, revoke: (key: string) => keys.delete(key) };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

/** One deployment's two secrets. */
export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeSystem>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeSystem();
  const store = opts.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "servicem8", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, unknown> = FIELDS) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, time, bizplug, connect };
}
