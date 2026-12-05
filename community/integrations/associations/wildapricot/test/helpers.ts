/**
 * A stand-in for Wild Apricot's Admin API, answering with the documented shapes (WildApricot's OpenAPI 9.14.0-oas3:
 * the client-credentials token, accounts, contactfields with `Access`, contacts with `FieldValues[].CustomAccessLevel`
 * and membership `Status`, membershiplevels, membergroups with `ContactIds`, events with `AccessLevel`,
 * RejectPendingMembership). Where the docs say nothing (system codes such as RenewalDue and IsArchived, what a
 * rejected application looks like), it does what README "To verify" lists. Nothing here reaches the network.
 */
import { createCaller, MemoryKv, type Env, type Kv } from "../../../kit/src/index.ts";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createWildApricot } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const API = "https://api.wildapricot.org/v2.3";
export const OAUTH = "https://oauth.wildapricot.org/auth/token";
export const API_KEY = "wa-test-api-key-chamber";
export const ACCOUNT = 42;
export const BASE = "https://adapters.example";

export type Call = { method: string; path: string; query: Record<string, string>; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const fv = (FieldName: string, SystemCode: string, Value: unknown, CustomAccessLevel?: string) => ({ FieldName, SystemCode, Value, ...(CustomAccessLevel ? { CustomAccessLevel } : {}) });

/** A contact as Wild Apricot answers it: shortcuts and the same values in FieldValues. */
function contact(Id: number, o: { first?: string; last?: string; org?: string; email: string; level?: { Id: number; Name: string }; status?: string; enabled?: boolean; extra?: ReturnType<typeof fv>[] }) {
  return {
    Id,
    Url: `${API}/accounts/${ACCOUNT}/contacts/${Id}`,
    FirstName: o.first ?? "",
    LastName: o.last ?? "",
    Organization: o.org ?? "",
    Email: o.email,
    DisplayName: o.org || `${o.first} ${o.last}`,
    MembershipEnabled: o.enabled ?? Boolean(o.status),
    ...(o.level ? { MembershipLevel: { Id: o.level.Id, Url: `${API}/accounts/${ACCOUNT}/membershiplevels/${o.level.Id}`, Name: o.level.Name } } : {}),
    ...(o.status ? { Status: o.status } : {}),
    FieldValues: [fv("First name", "FirstName", o.first ?? ""), fv("Last name", "LastName", o.last ?? ""), fv("Organization", "Organization", o.org ?? ""), fv("e-Mail", "Email", o.email), fv("Archived", "IsArchived", false), ...(o.extra ?? [])],
  };
}

const CORPORATE = { Id: 7, Name: "Corporate" };
const SMALL = { Id: 8, Name: "Small business" };

export function fixtures() {
  return {
    account: { Id: ACCOUNT, Name: "Harbour Chamber of Commerce", PrimaryDomainName: "harbourchamber.example", TimeZone: { ZoneId: "Arabic Standard Time", Name: "(UTC+03:00) Kuwait, Riyadh", UtcOffset: 180 }, Currency: { Code: "QAR", Name: "Qatari riyal", Symbol: "QR" } },
    fields: [
      { Id: 1, FieldName: "First name", SystemCode: "FirstName", Access: "Public", AdminOnly: false, IsEditable: true, FieldType: "String" },
      { Id: 2, FieldName: "Last name", SystemCode: "LastName", Access: "Public", AdminOnly: false, IsEditable: true, FieldType: "String" },
      { Id: 3, FieldName: "Organization", SystemCode: "Organization", Access: "Public", AdminOnly: false, IsEditable: true, FieldType: "String" },
      { Id: 4, FieldName: "e-Mail", SystemCode: "Email", Access: "Members", AdminOnly: false, IsEditable: true, FieldType: "String" },
      { Id: 5, FieldName: "Phone", SystemCode: "Phone", Access: "Public", AdminOnly: false, IsEditable: true, FieldType: "String" },
      { Id: 6, FieldName: "Industry", SystemCode: "custom-6", Access: "Public", AdminOnly: false, IsEditable: true, FieldType: "Choice" },
      { Id: 7, FieldName: "About us", SystemCode: "custom-7", Access: "Public", AdminOnly: false, IsEditable: true, FieldType: "String" },
      { Id: 8, FieldName: "Website", SystemCode: "custom-8", Access: "Public", AdminOnly: false, IsEditable: true, FieldType: "String" },
      { Id: 9, FieldName: "Annual revenue", SystemCode: "custom-9", Access: "Nobody", AdminOnly: false, IsEditable: true, FieldType: "String" },
      { Id: 10, FieldName: "Member directory note", SystemCode: "custom-10", Access: "Members", AdminOnly: false, IsEditable: true, FieldType: "String" },
      { Id: 11, FieldName: "Notes", SystemCode: "Notes", Access: "Nobody", AdminOnly: true, IsEditable: true, FieldType: "String" },
      { Id: 12, FieldName: "Renewal due", SystemCode: "RenewalDue", Access: "Members", AdminOnly: false, IsEditable: false, FieldType: "DateTime" },
      { Id: 13, FieldName: "Archived", SystemCode: "IsArchived", Access: "Nobody", AdminOnly: true, IsEditable: true, FieldType: "Boolean" },
    ],
    levels: [
      { Id: 7, Url: "", Name: "Corporate", Description: "For companies of 50 staff or more.", PublicCanApply: true, Type: "Individual", MembershipFee: 5250.5, RenewalPeriod: { Kind: "EveryNYears" } },
      { Id: 8, Url: "", Name: "Small business", Description: "Up to 49 staff.", PublicCanApply: true, Type: "Individual", MembershipFee: 1800, RenewalPeriod: { Kind: "EveryNYears" } },
      { Id: 9, Url: "", Name: "Board", PublicCanApply: false, Type: "Individual", MembershipFee: 0, RenewalPeriod: { Kind: "Never" } },
    ],
    groups: [
      { Id: 300, Name: "Listed in directory", ContactIds: [1001, 1002, 1003, 1005, 1006] },
      { Id: 301, Name: "Board members", ContactIds: [1004] },
    ],
    contacts: [
      contact(1001, { org: "Acme Trading", first: "Omar", last: "Haddad", email: "ops@acme.example", level: CORPORATE, status: "Active", extra: [fv("Industry", "custom-6", { Id: 61, Label: "Logistics" }), fv("About us", "custom-7", "Freight forwarding across the <b>Gulf</b>."), fv("Website", "custom-8", "acme.example"), fv("Phone", "Phone", "+974 4400 1001"), fv("Annual revenue", "custom-9", "QAR 50M"), fv("Member directory note", "custom-10", "members only"), fv("Renewal due", "RenewalDue", "2027-06-30T00:00:00"), fv("Notes", "Notes", "Paid by bank transfer")] }),
      contact(1002, { org: "Doha Design Studio", first: "Lina", last: "Saleh", email: "hello@dds.example", level: SMALL, status: "PendingRenewal", extra: [fv("Industry", "custom-6", { Id: 62, Label: "Design" }), fv("About us", "custom-7", "Brand and web design."), fv("Phone", "Phone", "+974 5500 2002", "Member"), fv("Website", "custom-8", "https://dds.example/")] }),
      contact(1003, { org: "Lapsed Co", email: "x@lapsed.example", level: SMALL, status: "Lapsed", extra: [fv("Industry", "custom-6", { Id: 61, Label: "Logistics" })] }),
      contact(1004, { org: "Hidden Corp", email: "ceo@hidden.example", level: CORPORATE, status: "Active", extra: [fv("Industry", "custom-6", { Id: 61, Label: "Logistics" })] }),
      { ...contact(1005, { org: "Archived Ltd", email: "a@archived.example", level: SMALL, status: "Active" }), FieldValues: [fv("Organization", "Organization", "Archived Ltd"), fv("Archived", "IsArchived", true)] },
      contact(1006, { first: "Jane", last: "Doe", email: "jane@doe.example", level: SMALL, status: "Active", extra: [fv("Industry", "custom-6", { Id: 63, Label: "Legal services" }), fv("About us", "custom-7", "Commercial law for logistics firms.")] }),
      contact(1007, { first: "Pat", last: "Prospect", email: "pat@prospect.example" }),
    ],
    events: [
      { Id: 501, Name: "Breakfast briefing", EventType: "Regular", StartDate: "2027-03-10T07:30:00+03:00", StartTimeSpecified: true, EndDate: "2027-03-10T09:00:00+03:00", EndTimeSpecified: true, Location: "Harbour Hotel", RegistrationEnabled: true, AccessLevel: "Public" },
      { Id: 502, Name: "Board retreat", EventType: "Regular", StartDate: "2027-03-12T09:00:00+03:00", AccessLevel: "AdminOnly", RegistrationEnabled: false },
      { Id: 503, Name: "Members' networking night", EventType: "RSVP", StartDate: "2027-03-20T00:00:00", StartTimeSpecified: false, AccessLevel: "Restricted", RegistrationEnabled: true },
    ],
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean };

/** The stand-in. `state` is what it holds now; `calls` every API request (the token endpoint as POST /token). */
export function fakeWildApricot() {
  const f = fixtures();
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const contacts = new Map<number, any>(f.contacts.map((c) => [c.Id, structuredClone(c)])); // eslint-disable-line @typescript-eslint/no-explicit-any
  const state = { ...f, contacts, keys: new Set([API_KEY]), tokens: new Map<string, string>(), tokensIssued: 0, rejected: [] as number[] };
  let nextContact = 2000;
  const answer = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fieldDef = (v: { FieldName?: string; SystemCode?: string }) => f.fields.find((d) => (v.SystemCode && d.SystemCode === v.SystemCode) || (v.FieldName && d.FieldName.toLowerCase() === v.FieldName.toLowerCase()));

  /** A create or update body applied to a contact, as the docs describe: shortcuts, membership, field values (by name or system code). */
  function apply(c: any, b: any) { // eslint-disable-line @typescript-eslint/no-explicit-any
    for (const k of ["FirstName", "LastName", "Organization", "Email"]) if (typeof b[k] === "string") {
      c[k] = b[k];
      const v = c.FieldValues.find((x: { SystemCode: string }) => x.SystemCode === k);
      if (v) v.Value = b[k];
    }
    if (b.MembershipEnabled !== undefined) c.MembershipEnabled = b.MembershipEnabled;
    if (b.MembershipLevel?.Id !== undefined) {
      const l = f.levels.find((x) => x.Id === b.MembershipLevel.Id);
      if (!l) return "unknown level";
      c.MembershipLevel = { Id: l.Id, Name: l.Name };
    }
    if (b.Status !== undefined) c.Status = b.Status;
    c.lastRecreateInvoice = b.RecreateInvoice;
    for (const v of b.FieldValues ?? []) {
      const d = fieldDef(v);
      if (!d) return `unknown field ${v.FieldName ?? v.SystemCode}`;
      const at = c.FieldValues.find((x: { SystemCode: string }) => x.SystemCode === d.SystemCode);
      if (at) at.Value = v.Value;
      else c.FieldValues.push({ FieldName: d.FieldName, SystemCode: d.SystemCode, Value: v.Value });
    }
    return null;
  }

  async function handle(method: string, url: URL, body: any): Promise<Response> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const path = url.pathname.replace(/^\/v2\.3/, "");
    const q = Object.fromEntries(url.searchParams);
    const acct = `/accounts/${ACCOUNT}`;
    if (method === "GET" && path === "/accounts") return answer(200, [f.account]);
    if (method === "GET" && path === acct) return answer(200, f.account);
    if (method === "GET" && path === `${acct}/contactfields`) return answer(200, f.fields);
    if (method === "GET" && path === `${acct}/membershiplevels`) return answer(200, f.levels);
    if (method === "GET" && path === `${acct}/membergroups`) return answer(200, f.groups.map(({ ContactIds: _c, ...g }) => g));
    const group = new RegExp(`^${acct}/membergroups/(\\d+)$`).exec(path);
    if (method === "GET" && group) {
      const g = f.groups.find((x) => x.Id === Number(group[1]));
      return g ? answer(200, { ...g, ContactsCount: g.ContactIds.length }) : answer(404, { message: "Not found" });
    }
    if (method === "GET" && path === `${acct}/events`) {
      if (q.$filter !== "IsUpcoming eq true") return answer(400, { message: "filter" });
      return answer(200, { Events: f.events.slice(0, Number(q.$top ?? 100)) });
    }
    if (method === "GET" && path === `${acct}/contacts`) {
      if (q.$async !== "false") return answer(200, { ResultId: "r1", ResultUrl: "", ProcessingState: "Waiting" });
      let rows = [...contacts.values()];
      if (q.simpleQuery) rows = rows.filter((c) => [c.FirstName, c.LastName, c.Organization, c.Email].some((x: string) => (x ?? "").toLowerCase().includes(q.simpleQuery.toLowerCase())));
      if (q.$filter === "Member eq true") rows = rows.filter((c) => c.Status);
      const top = Math.min(Number(q.$top ?? 100), 100);
      const skip = Number(q.$skip ?? 0);
      return answer(200, rows.slice(skip, skip + top));
    }
    if (method === "POST" && path === `${acct}/contacts`) {
      if (!body?.Email) return answer(400, { message: "Email is required" });
      if ([...contacts.values()].some((c) => c.Email.toLowerCase() === body.Email.toLowerCase())) return answer(400, { message: "Email must be unique" });
      const c = contact(nextContact++, { email: body.Email });
      const why = apply(c, body);
      if (why) return answer(400, { message: why });
      contacts.set(c.Id, c);
      return answer(200, c);
    }
    const one = new RegExp(`^${acct}/contacts/(\\d+)$`).exec(path);
    if (one) {
      const c = contacts.get(Number(one[1]));
      if (!c) return answer(404, { message: "Contact not found" });
      if (method === "GET") return answer(200, c);
      if (method === "PUT") {
        if (body?.Id !== c.Id) return answer(400, { message: "Id must match" });
        const why = apply(c, body);
        return why ? answer(400, { message: why }) : answer(200, c);
      }
    }
    if (method === "POST" && path === `/rpc/${ACCOUNT}/RejectPendingMembership`) {
      const c = contacts.get(Number(q.contactId));
      if (!c) return answer(404, { message: "Contact not found" });
      if (c.Status !== "PendingNew") return answer(400, { message: "Action is not allowed" });
      // What a rejected application looks like is not documented: here, the membership is switched off.
      c.MembershipEnabled = false;
      delete c.Status;
      delete c.MembershipLevel;
      state.rejected.push(c.Id);
      return answer(200, undefined);
    }
    return answer(404, { message: "Not found" });
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (url.origin + url.pathname === OAUTH) {
      calls.push({ method: init.method, path: "/token", query: {}, body: init.body });
      const basic = /^Basic (.+)$/.exec(init.headers.authorization ?? "")?.[1];
      const [id, secret] = basic ? Buffer.from(basic, "base64").toString().split(":") : [];
      if (init.method !== "POST" || init.body !== "grant_type=client_credentials&scope=auto" || init.headers["content-type"] !== "application/x-www-form-urlencoded") return answer(400, { error: "invalid_request" });
      if (id !== "APIKEY" || !state.keys.has(secret)) return answer(400, { error: "invalid_client" });
      const token = `wa-token-${++state.tokensIssued}`;
      state.tokens.set(token, secret);
      return answer(200, { access_token: token, token_type: "Bearer", expires_in: 1800, refresh_token: "rt", Permissions: [{ AccountId: ACCOUNT, AvailableScopes: ["contacts_view", "account_view"] }] });
    }
    if (url.origin + "/v2.3" !== API || !url.pathname.startsWith("/v2.3/")) throw new TypeError(`The stand-in for Wild Apricot was asked for another address: ${url.origin}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call: Call = { method: init.method, path: url.pathname.replace(/^\/v2\.3/, ""), query: Object.fromEntries(url.searchParams), body };
    calls.push(call);
    const auth = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    if (!auth || !state.tokens.has(auth) || !state.keys.has(state.tokens.get(auth)!)) return answer(401, { message: "Unauthorized" });
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      if (fault.status === -1) {
        // Done, but the answer is lost on the way back.
        await handle(init.method, url, body);
        throw new TypeError("connection reset");
      }
      return answer(fault.status, { message: "fault" });
    }
    return handle(init.method, url, body);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails; -1: Wild Apricot does it, the answer is lost). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  /** API calls only (not the token endpoint). */
  const apiCalls = () => calls.filter((c) => c.path !== "/token");
  return { fetch, state, calls, apiCalls, fail };
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

export function env(over: Env = {}): Env {
  const keys = createCaller({ baseUrl: BASE, listing: "x", key: bizplugKey, kid: "bizplug-test" });
  return {
    ADAPTER_BASE_URL: BASE,
    ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
    BIZPLUG_KEYS_JSON: JSON.stringify(keys.jwks),
    ...over,
  };
}

export const FIELDS = { api_key: API_KEY, directory_group: "Listed in directory", category_field: "Industry", description_field: "About us", website_field: "Website" };

/** The adapter against a stand-in Wild Apricot, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; wa?: ReturnType<typeof fakeWildApricot> } = {}) {
  const time = opts.time ?? clock();
  const wa = opts.wa ?? fakeWildApricot();
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createWildApricot(e, { store, now: time.now, fetch: wa.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, wa, store, time, bizplug, connect, env: e };
}

export const CUSTOMER = { name: "Sara Khan", email: "sara@newco.example", phone: "+974 3300 4400" };
export const request = (over: Record<string, unknown> = {}) => ({ request_id: "bpreq_0001abcd", method: "host_confirms", kind: "membership_application", level: "8", topic: "Join as a small business", message: "We are a 12-person software firm in Doha.", customer: CUSTOMER, ...over });
