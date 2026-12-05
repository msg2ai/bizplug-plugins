/**
 * A stand-in for Starter Jobs that answers `fetch` the way its API does (src/system.ts lists the calls), and the
 * adapter wired to it, with BizPlug's side played by the kit's caller. No network and no account: `npm test` and
 * `npm run demo` run on this. Make it answer as your system's documentation says, mistakes included.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, isoSeconds, type Env, type FetchLike, type Kv } from "../../../src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T15:00:00Z");
export const BASE = "https://starter.adapter.example";
export const API = "https://api.starter.example";
export const KEY = "starter-key-good";
/** The connect fields a business enters, as the stand-in accepts them. */
export const FIELDS = { api_key: KEY };

/** 18 windows with screen washing (18 x 6.00 + 25.00) and gutters from 129.00: from 262.00, before tax. */
export const JOB = { items: [{ service: "windows", quantity: 18, add_ons: ["screens"] }, { service: "gutters" }], postal_code: "78704", preferred_dates: ["2027-03-04"] };
export const JOB_TOTAL = 26200;
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+1 512 555 0199" };
export const ADDRESS = { line1: "4 Elm St", city: "Austin", region: "TX", postal_code: "78704", country: "US" };

export type Call = { method: string; path: string; body?: Record<string, unknown>; key: string };
type Lead = { id: string; status: string; reference: string; updated_at: string; quote_total?: number; body: Record<string, unknown> };

export const SERVICES = [
  { id: "windows", name: "Window cleaning", description: "Inside and out, frames wiped.", price: 6, unit: "window", per_unit: true, min: 5, max: 200, taxable: true, add_ons: [{ id: "screens", name: "Screen washing", price: 25 }] },
  { id: "gutters", name: "Gutter cleaning", description: "<p>Final price by length.</p>", price: 129, from: true, taxable: true },
  { id: "deep-clean", name: "Deep clean, 3 bedrooms", price: 250.5, taxable: false },
  { id: "roof-moss", name: "Roof moss removal", description: "Priced on site.", price: null },
  { id: "old", name: "Old service", price: 50, active: false },
];

/** `on` may answer any call itself (an error, a slow answer, another shape); `keys` are the API keys it knows. */
export function fakeSystem(opts: { now?: () => number; keys?: string[]; currency?: string; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const now = opts.now ?? Date.now;
  const keys = new Set(opts.keys ?? [KEY]);
  const calls: Call[] = [];
  const services = structuredClone(SERVICES) as Record<string, unknown>[];
  const leads = new Map<string, Lead>();
  let next = 1001;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => ok({ error: message }, status);
  const shown = (l: Lead) => ({ id: l.id, status: l.status, updated_at: l.updated_at, ...(l.quote_total !== undefined ? { quote_total: l.quote_total } : {}) });

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, key: (init.headers.authorization ?? "").replace(/^Bearer /, ""), ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return no(404, "Not this API.");
    if (!keys.has(call.key)) return no(401, "Unknown API key.");
    const p = u.pathname;
    if (p === "/v1/company") return ok({ id: "co_42", name: "Bright Windows", currency: opts.currency ?? "USD", time_zone: "America/Chicago", postal_codes: ["78701", "787*"], phone: "+1 512 555 0100" });
    if (p === "/v1/services") return ok(services);
    if (p === "/v1/leads" && init.method === "POST") {
      const b = call.body ?? {};
      const customer = b.customer as { email?: string } | undefined;
      if (typeof b.reference !== "string" || !customer?.email || !Array.isArray(b.items) || !b.items.length) return no(422, "A reference, a customer's email and the items are required.");
      const l: Lead = { id: `L${next++}`, status: "new", reference: b.reference, updated_at: isoSeconds(now()), body: b };
      leads.set(l.id, l);
      return ok(shown(l), 201);
    }
    const one = /^\/v1\/leads\/([^/]+)(\/withdraw)?$/.exec(p);
    const l = one ? leads.get(decodeURIComponent(one[1])) : undefined;
    if (one && !l) return no(404, "No such lead.");
    if (l && one![2] && init.method === "POST") {
      if (l.status !== "new" && l.status !== "withdrawn") return no(409, "The business has taken this lead on.");
      l.status = "withdrawn";
      l.updated_at = isoSeconds(now());
      return ok(shown(l));
    }
    if (l && init.method === "GET") return ok(shown(l));
    return no(404, "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return { fetch, calls, to, services, leads, revoke: (key: string) => keys.delete(key) };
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
  const system = opts.system ?? fakeSystem({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "starter", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async () => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: FIELDS } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, time, bizplug, connect };
}
