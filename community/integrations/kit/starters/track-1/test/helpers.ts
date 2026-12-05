/**
 * A stand-in for Starter Members that answers `fetch` the way its API does (src/system.ts lists the calls), and the
 * adapter wired to it, with BizPlug's side played by the kit's caller. No network and no account: `npm test` and
 * `npm run demo` run on this. Make it answer as your system's documentation says, mistakes included.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, type Env, type FetchLike, type Kv } from "../../../src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://starter.adapter.example";
export const API = "https://api.starter.example";
export const KEY = "starter-key-good";
/** The connect fields a business enters, as the stand-in accepts them. */
export const FIELDS = { api_key: KEY };

export type Call = { method: string; path: string; body?: Record<string, unknown>; key: string };
type App = { id: string; kind: string; plan?: string; email: string; external_id: string; status: string };

const ORGANIZATION = {
  name: "Harbour Chamber of Commerce",
  website: "https://harbourchamber.example",
  timezone: "Asia/Qatar",
  currency: "QAR",
  plans: [
    { id: "corporate", name: "Corporate", description: "<p>50 staff or more.</p>", dues: 4500, period: "yearly", open: false },
    { id: "small", name: "Small business", description: "Up to 49 staff.", dues: 1800.5, period: "yearly", open: true },
  ],
};
/** Three members: two agreed to be listed. What is not under `public` never leaves the system. */
const MEMBERS = [
  { id: "1001", listed: true, email: "ops@acme.example", status: "active", plan: "Corporate", renews_on: "2027-06-30", public: { company: "Acme Trading", category: "Logistics", about: "Freight <b>forwarding</b> across the Gulf.", website: "https://acme.example/", email: "info@acme.example", phone: "+974 4400 2200" } },
  { id: "1002", listed: true, email: "hello@dune.example", status: "lapsed", plan: "Small business", public: { company: "Dune Design", category: "Design", website: "http://dune.example" } },
  { id: "1003", listed: false, email: "quiet@hidden.example", status: "active", plan: "Small business", public: { company: "Hidden Holdings", category: "Logistics" } },
];

/** `on` may answer any call itself (an error, another shape); `keys` are the API keys it knows. */
export function fakeSystem(opts: { keys?: string[]; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const keys = new Set(opts.keys ?? [KEY]);
  const calls: Call[] = [];
  const applications = new Map<string, App>();
  let next = 5001;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => ok({ error: message }, status);

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, key: (init.headers.authorization ?? "").replace(/^Bearer /, ""), ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return no(404, "Not this API.");
    if (!keys.has(call.key)) return no(401, "Unknown API key.");
    const p = u.pathname;
    if (p === "/v1/organization" && init.method === "GET") return ok(ORGANIZATION);
    if (p === "/v1/members" && init.method === "GET") return ok(MEMBERS.map(({ id, listed, public: pub }) => ({ id, listed, public: pub })));
    const member = /^\/v1\/members\/([^/]+)$/.exec(p);
    if (member && init.method === "GET") {
      const m = MEMBERS.find((x) => x.id === decodeURIComponent(member[1]));
      return m ? ok({ number: m.id, email: m.email, status: m.status, plan: m.plan, ...(m.renews_on ? { renews_on: m.renews_on } : {}) }) : no(404, "No such member.");
    }
    if (p === "/v1/applications" && init.method === "POST") {
      const b = call.body ?? {};
      if (typeof b.email !== "string" || typeof b.kind !== "string") return no(422, "kind and email are required.");
      if (b.kind === "membership_application" && !ORGANIZATION.plans.some((x) => x.open && x.id === b.plan)) return no(409, "That plan takes no applications.");
      const a: App = { id: `A${next++}`, kind: b.kind, email: b.email, external_id: String(b.external_id ?? ""), status: "received", ...(typeof b.plan === "string" ? { plan: b.plan } : {}) };
      applications.set(a.id, a);
      return ok({ id: a.id, status: a.status }, 201);
    }
    const one = /^\/v1\/applications\/([^/]+)(\/withdraw)?$/.exec(p);
    const a = one ? applications.get(decodeURIComponent(one[1])) : undefined;
    if (one && !a) return no(404, "No such application.");
    if (a && one![2] && init.method === "POST") {
      if (a.status === "received" || a.status === "in_review") a.status = "withdrawn";
      return a.status === "withdrawn" ? ok({ id: a.id, status: a.status }) : no(409, "Already decided.");
    }
    if (a && init.method === "GET") return ok({ id: a.id, status: a.status });
    return no(404, "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return { fetch, calls, to, applications, revoke: (key: string) => keys.delete(key) };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

/** One deployment's two secrets. Instances given the same ones are one deployment, as several machines would be. */
export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

/** What BizPlug sends once a person confirmed a request in the chat. */
export const request = (over: Record<string, unknown> = {}) => ({
  request_id: "bpreq_0001abcd",
  method: "host_confirms",
  kind: "membership_application",
  level: "small",
  topic: "Join as a small business",
  message: "We are a 12-person software firm in Doha.",
  customer: { name: "Sara Khan", email: "sara@newco.example", phone: "+974 3300 4400" },
  ...over,
});

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeSystem>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeSystem();
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "starter", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects an organization and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, memory, time, bizplug, connect };
}
