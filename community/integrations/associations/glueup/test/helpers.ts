/**
 * A stand-in for Glue Up's open API v2 that answers `fetch` as its document does (src/system.ts lists the calls),
 * checking every call's `a` signature with the API account's private key, and the adapter wired to it, with
 * BizPlug's side played by the kit's caller. No network and no account.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";
import { authHeader } from "../src/system.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://glueup.adapter.example";
export const API = "https://api-services.glueup.com/v2";
export const PUBLIC_KEY = "doha_chamber_api";
export const PRIVATE_KEY = "glueup-private-test-value";
export const ORG_ID = "533";
export const LIST_ID = "77";
/** The connect fields an organization enters, as the stand-in accepts them. */
export const FIELDS = { public_key: PUBLIC_KEY, private_key: PRIVATE_KEY, organization_id: ORG_ID, organization_name: "Harbour Chamber of Commerce", enquiry_list_id: LIST_ID };

export type Call = { method: string; path: string; body?: Record<string, unknown>; org: string; signed: boolean };

/** Active company memberships in the membership directory, as the basic list answers them. */
const COMPANIES = [
  { id: 9001, membershipId: 501, featured: true, name: "Acme Trading" },
  { id: 9002, membershipId: 502, featured: false, name: "Dune Design" },
  { id: 9003, membershipId: 503, featured: false, name: "Gulf Logistics" },
];
const MEMBERS: Record<string, unknown> = {
  "1001": { membership: { id: 501, membershipType: { id: 3, title: "Corporate", type: "company" }, startDate: "2026-01-01" }, individualMember: { id: 1001, membershipId: 501, featured: true, emailAddress: { value: "ops@acme.example" }, phone: { value: "+974 4400 2200" }, givenName: "Omar", familyName: "Haddad", companyName: "Acme Trading", properties: [], primary: true } },
};
const EVENTS = [
  { id: 301, title: "Breakfast briefing", startDateTime: Date.parse("2027-03-10T04:30:00Z"), endDateTime: Date.parse("2027-03-10T06:00:00Z"), venueInfo: { timezone: "Asia/Qatar", name: "Harbour Hotel", cityName: "Doha", country: { code: "QA", name: "Qatar" } }, published: true },
  { id: 302, title: "Trade mission debrief", startDateTime: "2027-04-02T14:00:00Z", endDateTime: "2027-04-02T16:00:00Z", venueInfo: { timezone: "Asia/Qatar", name: "Chamber House", cityName: "Doha" }, published: true },
  { id: 300, title: "New Year reception", startDateTime: Date.parse("2027-01-15T15:00:00Z"), endDateTime: Date.parse("2027-01-15T18:00:00Z"), venueInfo: { name: "Harbour Hotel" }, published: true },
];

export function fakeGlueUp(opts: { on?: (c: Call) => Response | undefined | Promise<Response | undefined>; missingMember?: number } = {}) {
  const calls: Call[] = [];
  const subscriptions: Record<string, unknown>[] = [];
  let next = 7000;
  const ok = (value: unknown, extra: Record<string, unknown> = {}) => new Response(JSON.stringify({ warnings: [], errors: [], value, ...extra }), { status: 200, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => new Response(JSON.stringify({ warnings: [], errors: [message] }), { status, headers: { "content-type": "application/json" } });

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const a = init.headers.a ?? "";
    const ts = Number(/;ts=(\d+);/.exec(a)?.[1]);
    const signed = a === authHeader(init.method, PUBLIC_KEY, PRIVATE_KEY, ts);
    const call: Call = { method: init.method, path: u.pathname.replace(/^\/v2/, ""), org: init.headers.requestOrganizationId ?? "", signed, ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (!url.startsWith(API)) return no(404, "Not this API.");
    if (!signed) return no(401, "Invalid signature.");
    if (call.org !== ORG_ID) return no(403, "Not this organization.");
    const p = call.path;
    if (p === "/membershipDirectory/corporateMemberships/basic" && init.method === "POST") {
      const offset = Number(call.body?.offset ?? 0);
      const limit = Number(call.body?.limit ?? 20);
      return ok(COMPANIES.slice(offset, offset + limit), { metadata: { pagination: { total: COMPANIES.length } } });
    }
    const member = /^\/membershipDirectory\/member\/(\d+)$/.exec(p);
    if (member && init.method === "GET") return MEMBERS[member[1]] ? ok(MEMBERS[member[1]]) : no(opts.missingMember ?? 404, "Member not found.");
    if (p === "/event/list" && init.method === "POST") return ok(EVENTS, { metadata: { pagination: { total: EVENTS.length } } });
    if (p === "/subscription/subscribeList" && init.method === "PUT") {
      const b = call.body ?? {};
      if (String(b.listId) !== LIST_ID) return no(400, "Unknown list.");
      const s = { ...b, id: next++, subscribed: true };
      subscriptions.push(s);
      return ok(s);
    }
    return no(404, "No such call.");
  };

  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return { fetch, calls, to, subscriptions };
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;

export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** What BizPlug sends once a person confirmed an enquiry in the chat. */
export const request = (over: Record<string, unknown> = {}) => ({
  request_id: "bpreq_0001abcd",
  method: "host_confirms",
  kind: "enquiry",
  topic: "Joining as a small business",
  message: "We are a 12-person software firm in Doha. What does membership include?",
  customer: { name: "Sara Khan", email: "sara@newco.example", phone: "+974 3300 4400" },
  ...over,
});

export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeGlueUp>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeGlueUp();
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "glueup", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, memory, time, bizplug, connect };
}
