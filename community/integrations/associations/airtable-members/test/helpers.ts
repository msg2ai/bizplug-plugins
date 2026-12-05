/**
 * A stand-in for Airtable's Web API, built from its documentation (https://airtable.com/developers/web/api:
 * Authentication, List bases, Get base schema, List records with its POST listRecords form, Get record, Create
 * records, Update record, Errors, Rate limits, Field model). It answers with the documented shapes: records
 * `{ id, createdTime, fields }` keyed by field name with empty cells left out (an empty text, an empty list, an unticked
 * checkbox), `offset` while there are more pages of at most 100, `filterByFormula` (the few functions this adapter
 * writes: AND, OR, LOWER, TRIM, `&`, `=`), `fields` limiting what is answered, `maxRecords`, `{ error: { type,
 * message } }` errors, a 401 for a token it does not know, a 403 for a base the token was not given, Get record
 * falling back to the whole base when the id is not in the table, and `typecast` making a select's new option.
 * Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, type Kv } from "../../../kit/src/index.ts";
import { createCaller } from "../../../kit/src/index.ts";
import { type Env } from "../../../kit/src/index.ts";
import { type FetchLike } from "../../../kit/src/index.ts";
import { createAirtable } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://airtable.adapter.example";
export const API = "https://api.airtable.com";
export const TOKEN = "test-token-harbour-chamber-not-a-real-airtable-token";
export const BASE_ID = "appHarbourChamb01";
export const OTHER_BASE = "appSomeoneElse001";
/** The connect fields an organization enters, as the stand-in accepts them. */
export const FIELDS = { token: TOKEN, base_id: BASE_ID, currency: "QAR", website: "https://harbourchamber.example" };

export type Call = { method: string; path: string; body?: any; token: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Field = { id: string; name: string; type: string; options?: Record<string, unknown> };
type Table = { id: string; name: string; primaryFieldId: string; fields: Field[]; records: { id: string; createdTime: string; fields: Record<string, unknown> }[] };

let ids = 0;
const fid = () => `fld${String(++ids).padStart(14, "0")}`;
const f = (name: string, type: string, options?: Record<string, unknown>): Field => ({ id: fid(), name, type, ...(options ? { options } : {}) });
const choices = (...names: string[]) => ({ choices: names.map((name, i) => ({ id: `sel${String(i).padStart(14, "0")}`, name, color: "blueLight2" })) });
const rec = (n: number, fields: Record<string, unknown>) => ({ id: `rec${String(n).padStart(14, "0")}`, createdTime: "2026-01-10T09:00:00.000Z", fields });

/** A chamber's base: Members (with private fields the adapter must never read), Levels and Requests. */
export function base() {
  const members: Table = {
    id: "tblMembers0000001",
    name: "Members",
    primaryFieldId: "",
    fields: [
      f("Company", "singleLineText"), f("Member number", "singleLineText"), f("Email", "email"), f("Status", "singleSelect", choices("Active", "Lapsed", "Pending", "Pending renewal", "Suspended")),
      f("Level", "multipleLookupValues"), f("Renewal due", "date"), f("List in directory", "checkbox"), f("Category", "singleSelect", choices("Logistics", "Design", "Legal")),
      f("About", "multilineText"), f("Website", "url"), f("Public email", "email"), f("Public phone", "phoneNumber"),
      f("Home address", "multilineText"), f("Notes", "multilineText"), f("Dues owed", "currency", { precision: 2, symbol: "QAR" }),
    ],
    records: [
      rec(1, { Company: "Acme Trading", "Member number": "1001", Email: "ops@acme.example", Status: "Active", Level: ["Corporate"], "Renewal due": "2027-06-30", "List in directory": true, Category: "Logistics", About: "Freight <b>forwarding</b> across the Gulf.", Website: "acme.example", "Public email": "info@acme.example", "Public phone": "+974 4400 2200", "Home address": "Villa 9, West Bay", Notes: "Late payer", "Dues owed": 1200 }),
      rec(2, { Company: "Dune Design", "Member number": "1002", Email: "hello@dune.example", Status: "Lapsed", Level: ["Small business"], "List in directory": true, Category: "Design", Website: "http://dune.example" }),
      rec(3, { Company: "Hidden Holdings", "Member number": "1003", Email: "quiet@hidden.example", Status: "Active", Level: ["Small business"], Category: "Logistics", "Public email": "x@hidden.example" }),
      rec(4, { Company: "Bayside Law", "Member number": "1004", Email: "desk@bayside.example", Status: "Pending renewal", "List in directory": true, Category: "Legal", "Public phone": "+974 4400 3300" }),
      rec(5, { Company: "Quote \"Corp\"", "Member number": "1005", Email: "q@quote.example", Status: "Suspended", "List in directory": true }),
    ],
  };
  members.primaryFieldId = members.fields[0].id;
  const levels: Table = {
    id: "tblLevels00000001",
    name: "Levels",
    primaryFieldId: "",
    fields: [f("Name", "singleLineText"), f("Description", "multilineText"), f("Dues", "currency", { precision: 2, symbol: "QAR" }), f("Period", "singleSelect", choices("Yearly")), f("Open to applications", "checkbox")],
    records: [
      rec(101, { Name: "Corporate", Description: "<p>50 staff or more.</p>", Dues: 4500, Period: "Yearly" }),
      rec(102, { Name: "Small business", Description: "Up to 49 staff.", Dues: 1800.5, Period: "Yearly", "Open to applications": true }),
      rec(103, { Name: "Odd", Dues: 10.005, "Open to applications": true }),
    ],
  };
  levels.primaryFieldId = levels.fields[0].id;
  const requests: Table = {
    id: "tblRequests000001",
    name: "Requests",
    primaryFieldId: "",
    fields: [
      f("Request ID", "singleLineText"), f("Kind", "singleSelect", choices("Membership application", "Enquiry")), f("Status", "singleSelect", choices("Received", "In review", "Approved", "Declined", "Withdrawn")),
      f("Level", "singleLineText"), f("Name", "singleLineText"), f("Email", "email"), f("Phone", "phoneNumber"), f("Topic", "singleLineText"), f("Message", "multilineText"), f("Reference", "singleLineText"),
    ],
    records: [],
  };
  requests.primaryFieldId = requests.fields[0].id;
  return { name: "Harbour Chamber CRM", tables: [members, levels, requests] };
}

const empty = (v: unknown) => v === undefined || v === null || v === "" || v === false || (Array.isArray(v) && v.length === 0);
const shown = (fields: Record<string, unknown>, only?: string[]) => Object.fromEntries(Object.entries(fields).filter(([k, v]) => !empty(v) && (!only || only.includes(k))));

/**
 * A formula over one record: the subset this adapter writes. Unknown functions or fields throw, as Airtable answers
 * 422 INVALID_FILTER_BY_FORMULA.
 */
export function evaluate(formula: string, fields: Record<string, unknown>, known: Set<string>): unknown {
  let i = 0;
  const ws = () => { while (/\s/.test(formula[i] ?? "")) i++; };
  const toText = (v: unknown): string => (v === undefined || v === null || v === false ? "" : v === true ? "1" : Array.isArray(v) ? v.map(toText).join(", ") : String(v));
  const truthy = (v: unknown) => !(v === undefined || v === null || v === false || v === "" || v === 0 || (Array.isArray(v) && !v.length));
  function primary(): unknown {
    ws();
    const ch = formula[i];
    if (ch === "{") {
      const end = formula.indexOf("}", i);
      if (end < 0) throw new Error("bad field");
      const name = formula.slice(i + 1, end);
      i = end + 1;
      if (!known.has(name)) throw new Error(`unknown field ${name}`);
      return fields[name];
    }
    if (ch === '"') {
      const end = formula.indexOf('"', i + 1);
      if (end < 0) throw new Error("bad string");
      const s = formula.slice(i + 1, end);
      i = end + 1;
      return s;
    }
    if (ch === "(") {
      i++;
      const v = expr();
      ws();
      if (formula[i++] !== ")") throw new Error("missing )");
      return v;
    }
    const m = /^[A-Z]+/.exec(formula.slice(i));
    if (!m) throw new Error(`unexpected ${ch}`);
    i += m[0].length;
    ws();
    if (formula[i++] !== "(") throw new Error("missing (");
    const args: unknown[] = [];
    ws();
    if (formula[i] === ")") i++;
    else for (;;) {
      args.push(expr());
      ws();
      const c = formula[i++];
      if (c === ")") break;
      if (c !== ",") throw new Error("missing ,");
    }
    if (m[0] === "AND") return args.every(truthy);
    if (m[0] === "OR") return args.some(truthy);
    if (m[0] === "LOWER") return toText(args[0]).toLowerCase();
    if (m[0] === "TRIM") return toText(args[0]).trim();
    throw new Error(`unknown function ${m[0]}`);
  }
  function concat(): unknown {
    let v = primary();
    for (ws(); formula[i] === "&"; ws()) {
      i++;
      v = toText(v) + toText(primary());
    }
    return v;
  }
  function expr(): unknown {
    const a = concat();
    ws();
    if (formula[i] === "=") {
      i++;
      const b = concat();
      return toText(a) === toText(b);
    }
    return a;
  }
  const v = expr();
  ws();
  if (i !== formula.length) throw new Error("trailing text");
  return truthy(v);
}

/** The stand-in. `on` may answer any call itself (a fault); `bases` the token can open. */
export function fakeAirtable(opts: { on?: (c: Call) => Response | undefined } = {}) {
  const data = base();
  const tokens = new Map<string, Set<string>>([[TOKEN, new Set([BASE_ID, OTHER_BASE])]]);
  const calls: Call[] = [];
  let next = 1000;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (status: number, type: string, message: string) => answer(status, { error: { type, message } });
  const tableOf = (name: string) => data.tables.find((t) => t.id === name || t.name === name);
  const view = (r: Table["records"][number], only?: string[]) => ({ id: r.id, createdTime: r.createdTime, fields: shown(r.fields, only) });

  function write(t: Table, input: unknown, typecast: boolean, into: Record<string, unknown>): Response | null {
    if (!input || typeof input !== "object") return error(422, "INVALID_REQUEST_MISSING_FIELDS", "fields is required");
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      const field = t.fields.find((x) => x.name === k || x.id === k);
      if (!field) return error(422, "UNKNOWN_FIELD_NAME", `Unknown field name: "${k}"`);
      if (field.type === "singleSelect" && typeof v === "string") {
        const list = (field.options as { choices: { name: string }[] }).choices;
        if (!list.some((c) => c.name === v)) {
          if (!typecast) return error(422, "INVALID_MULTIPLE_CHOICE_OPTIONS", `Insufficient permissions to create new select option "${v}"`);
          list.push({ name: v });
        }
      }
      into[field.name] = v;
    }
    return null;
  }

  async function handle(method: string, url: URL, body: any, bases: Set<string>): Promise<Response> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const p = url.pathname;
    if (method === "GET" && p === "/v0/meta/bases") return answer(200, { bases: [...bases].map((id) => ({ id, name: id === BASE_ID ? data.name : "Someone else's base", permissionLevel: "create" })) });
    const schema = /^\/v0\/meta\/bases\/([^/]+)\/tables$/.exec(p);
    if (schema && method === "GET") {
      if (!bases.has(schema[1])) return error(403, "INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND", "Invalid permissions, or the requested model was not found.");
      if (schema[1] !== BASE_ID) return answer(200, { tables: [{ id: "tblOther000000001", name: "Contacts", primaryFieldId: "fldOther000000001", fields: [{ id: "fldOther000000001", name: "Name", type: "singleLineText" }], views: [] }] });
      return answer(200, { tables: data.tables.map(({ records: _r, ...t }) => ({ ...t, views: [{ id: "viwGrid0000000001", name: "Grid view", type: "grid" }] })) });
    }
    const m = /^\/v0\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/.exec(p);
    if (!m) return error(404, "NOT_FOUND", "Could not find what you are looking for");
    const [, baseId, tableName, third] = m.map((x) => (x === undefined ? x : decodeURIComponent(x)));
    if (!bases.has(baseId) || baseId !== BASE_ID) return error(403, "INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND", "Invalid permissions, or the requested model was not found.");
    const t = tableOf(tableName);
    if (!t) return error(403, "INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND", "Invalid permissions, or the requested model was not found.");
    const known = new Set(t.fields.map((x) => x.name));
    if (method === "POST" && third === "listRecords") {
      const only: string[] | undefined = body?.fields;
      for (const n of only ?? []) if (!known.has(n)) return error(422, "UNKNOWN_FIELD_NAME", `Unknown field name: "${n}"`);
      const pageSize = Math.min(100, Number(body?.pageSize ?? 100));
      if (!(pageSize >= 1)) return error(422, "INVALID_REQUEST_UNKNOWN", "pageSize");
      let rows = t.records;
      if (body?.filterByFormula) {
        try {
          rows = rows.filter((r) => evaluate(body.filterByFormula, r.fields, known));
        } catch (e) {
          return error(422, "INVALID_FILTER_BY_FORMULA", `The formula for filtering records is invalid: ${(e as Error).message}`);
        }
      }
      if (body?.maxRecords) rows = rows.slice(0, body.maxRecords);
      const start = body?.offset ? Number(String(body.offset).replace(/^itr/, "")) : 0;
      const page = rows.slice(start, start + pageSize);
      return answer(200, { records: page.map((r) => view(r, only)), ...(start + pageSize < rows.length ? { offset: `itr${start + pageSize}` } : {}) });
    }
    if (method === "POST" && !third) {
      const into: Record<string, unknown> = {};
      const refused = write(t, body?.fields, body?.typecast === true, into);
      if (refused) return refused;
      const r = { id: `rec${String(next++).padStart(14, "0")}`, createdTime: new Date(NOW).toISOString(), fields: into };
      t.records.push(r);
      return answer(200, view(r));
    }
    if (third && (method === "GET" || method === "PATCH")) {
      // Get record: "if the record is not found in the table, the request falls back to a base-wide search".
      const r = t.records.find((x) => x.id === third) ?? (method === "GET" ? data.tables.flatMap((x) => x.records).find((x) => x.id === third) : undefined);
      if (!r) return answer(404, { error: "NOT_FOUND" });
      if (method === "GET") return answer(200, view(r));
      const refused = write(t, body?.fields, body?.typecast === true, r.fields);
      return refused ?? answer(200, view(r));
    }
    return error(404, "NOT_FOUND", "Could not find what you are looking for");
  }

  const fetch: FetchLike = async (u, init) => {
    const url = new URL(u);
    if (url.origin !== API) throw new TypeError(`The stand-in for Airtable was asked for another address: ${url.origin}`);
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const token = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1] ?? "";
    const call: Call = { method: init.method, path: url.pathname + url.search, token, ...(body ? { body } : {}) };
    calls.push(call);
    const custom = opts.on?.(call);
    if (custom) return custom;
    const bases = tokens.get(token);
    if (!bases) return error(401, "AUTHENTICATION_REQUIRED", "Authentication required");
    return handle(init.method, url, body, bases);
  };
  return { fetch, calls, data, tokens, to: (part: string) => calls.filter((c) => c.path.includes(part)) };
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** What BizPlug sends once a person confirmed a request in the chat. */
export const request = (over: Record<string, unknown> = {}) => ({
  request_id: "bpreq_0001abcd",
  method: "host_confirms",
  kind: "membership_application",
  level: "rec00000000000102",
  topic: "Join as a small business",
  message: "We are a 12-person software firm in Doha.",
  customer: { name: "Sara Khan", email: "sara@newco.example", phone: "+974 3300 4400" },
  ...over,
});

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; airtable?: ReturnType<typeof fakeAirtable>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const airtable = opts.airtable ?? fakeAirtable();
  const store = opts.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "airtable-members", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = {
    ADAPTER_BASE_URL: BASE,
    ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
    BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks),
    ...opts.env,
  };
  const made = createAirtable(env, { store, fetch: airtable.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, airtable, store, time, bizplug, stranger, connect };
}
