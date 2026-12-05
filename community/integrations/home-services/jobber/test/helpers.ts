/**
 * A stand-in for Jobber: its OAuth endpoints (authorize, token, with PKCE and refresh token rotation as Jobber's
 * "App authorization" and "Refresh Token Rotation" pages describe them) and its GraphQL endpoint, answering the
 * operations this adapter sends with the documented shapes (connections of `nodes` and `pageInfo`, mutation
 * payloads with `userErrors`, `extensions.cost` on every answer, a `THROTTLED` error when asked to). It reads an
 * operation by its name and variables, not by parsing GraphQL, and checks what the real one requires: a bearer
 * token that is current, the X-JOBBER-GRAPHQL-VERSION header, a client id on a request. Nothing here reaches the
 * network.
 */
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createCaller, MemoryKv, type Env, type Kv } from "../../../kit/src/index.ts";
import { createJobber } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T15:00:00Z"); // a Monday, 09:00 in Chicago
export const API = "https://api.getjobber.com/api";
export const BASE = "https://adapters.example";
export const RETURN = "https://www.bizplug.ai/portal/integrations/return";
export const CLIENT_ID = "app-client-id";
export const CLIENT_SECRET = "app-client-secret";

/** Jobber's ids are base64 global ids. */
export const gid = (type: string, n: number) => Buffer.from(`gid://Jobber/${type}/${n}`).toString("base64");

export type Call = { kind: "graphql" | "token"; op: string; variables?: any; auth?: string; version?: string; form?: Record<string, string> }; // eslint-disable-line @typescript-eslint/no-explicit-any

export function products() {
  return [
    { id: gid("ProductOrService", 11), name: "Window cleaning per window", description: "Inside and out, frames wiped.", category: "SERVICE", defaultUnitCost: 6, taxable: true, visible: true, durationMinutes: 120, quantityRange: { quantityEnabled: true, minQuantity: 5, maxQuantity: 200 } },
    { id: gid("ProductOrService", 12), name: "Gutter cleaning", description: "From a single-storey bungalow; final price by length.", category: "SERVICE", defaultUnitCost: 129, taxable: true, visible: true, durationMinutes: 90, quantityRange: null },
    { id: gid("ProductOrService", 13), name: "Deep clean, 3 bedrooms", description: "<p>Every room, top to bottom.</p>", category: "SERVICE", defaultUnitCost: 250.5, taxable: false, visible: true },
    { id: gid("ProductOrService", 14), name: "Roof moss removal", description: "Priced on site.", category: "SERVICE", defaultUnitCost: 0, visible: true },
    { id: gid("ProductOrService", 15), name: "Add-on: Screen washing", category: "SERVICE", defaultUnitCost: 25, visible: true },
    { id: gid("ProductOrService", 16), name: "Squeegee blade", category: "PRODUCT", defaultUnitCost: 9.99, visible: true },
    { id: gid("ProductOrService", 17), name: "Old service", category: "SERVICE", defaultUnitCost: 50, visible: false },
  ];
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; throttle?: boolean };

/** The stand-in. `state` is what it holds now; `calls` every request it was sent. */
export function fakeJobber(opts: { now?: () => number; rotation?: boolean } = {}) {
  const now = opts.now ?? (() => NOW);
  const rotation = opts.rotation ?? true;
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = {
    account: { id: gid("Account", 7), name: "Bright Windows Ltd" },
    products: products(),
    clients: new Map<string, { id: string; firstName: string; lastName: string; emails: { address: string }[]; phones: unknown[]; properties: unknown[] }>(),
    requests: new Map<string, { id: string; title: string; requestStatus: string; clientId: string; updatedAt: string; requestDetails: any; assessment?: any; quotes: { id: string; quoteStatus: string }[]; jobs: { id: string }[] }>(), // eslint-disable-line @typescript-eslint/no-explicit-any
    codes: new Map<string, { redirectUri: string; challenge: string; used: boolean }>(),
    access: new Map<string, number>(),
    refresh: new Set<string>(),
    disconnected: false,
    /** False: clients(searchTerm) finds nobody, as if Jobber's search did not cover emails. */
    searchFindsEmails: true,
  };
  let next = 100;
  const answer = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const cost = { requestedQueryCost: 52, actualQueryCost: 40, throttleStatus: { maximumAvailable: 10000, currentlyAvailable: 9960, restoreRate: 500 } };
  const data = (d: unknown) => answer(200, { data: d, extensions: { cost } });
  const userError = (key: string, message: string) => data({ [key]: { userErrors: [{ message, path: ["input"] }] } });
  /** A JWT-shaped access token whose exp is in 60 minutes, as Jobber's are. */
  const newAccess = () => {
    const exp = Math.floor(now() / 1000) + 3600;
    const t = `h.${Buffer.from(JSON.stringify({ exp, sub: state.account.id })).toString("base64url")}.${randomBytes(8).toString("hex")}`;
    state.access.set(t, exp * 1000);
    return t;
  };
  const issue = (refresh?: string) => {
    let r = refresh;
    if (!r || rotation) {
      if (r) state.refresh.delete(r);
      r = `refresh-${randomUUID()}`;
      state.refresh.add(r);
    }
    return answer(200, { access_token: newAccess(), refresh_token: r });
  };

  function token(form: Record<string, string>): Response {
    if (form.client_id !== CLIENT_ID || form.client_secret !== CLIENT_SECRET) return answer(401, { error: "invalid_client" });
    if (form.grant_type === "authorization_code") {
      const c = state.codes.get(form.code);
      if (!c || c.used || c.redirectUri !== form.redirect_uri) return answer(400, { error: "invalid_grant" });
      if (createHash("sha256").update(form.code_verifier ?? "").digest("base64url") !== c.challenge) return answer(400, { error: "invalid_grant" });
      c.used = true;
      state.disconnected = false;
      return issue();
    }
    if (form.grant_type === "refresh_token") {
      if (!state.refresh.has(form.refresh_token) || state.disconnected) return answer(401, { error: "invalid_grant" });
      return issue(form.refresh_token);
    }
    return answer(400, { error: "unsupported_grant_type" });
  }

  function graphql(op: string, v: any): Response { // eslint-disable-line @typescript-eslint/no-explicit-any
    switch (op) {
      case "BizPlugAccount":
        return data({ account: state.account });
      case "BizPlugServices": {
        const per = 4;
        const start = v.after ? Number(Buffer.from(v.after, "base64").toString()) : 0;
        const nodes = state.products.slice(start, start + per);
        const more = start + per < state.products.length;
        return data({ productOrServices: { nodes, pageInfo: { hasNextPage: more, endCursor: more ? Buffer.from(String(start + per)).toString("base64") : null } } });
      }
      case "BizPlugClientByEmail": {
        const term = String(v.term ?? "").toLowerCase();
        const nodes = state.searchFindsEmails ? [...state.clients.values()].filter((c) => c.emails.some((e) => e.address.toLowerCase().includes(term))) : [];
        return data({ clients: { nodes: nodes.map((c) => ({ id: c.id, emails: c.emails })) } });
      }
      case "BizPlugClientCreate": {
        const i = v.input;
        if (!i?.firstName && !i?.companyName) return userError("clientCreate", "Client needs a name");
        const id = gid("Client", next++);
        state.clients.set(id, { id, firstName: i.firstName, lastName: i.lastName, emails: i.emails ?? [], phones: i.phones ?? [], properties: i.properties ?? [] });
        return data({ clientCreate: { client: { id }, userErrors: [] } });
      }
      case "BizPlugClientRequests":
        return data({ requests: { nodes: [...state.requests.values()].filter((r) => r.clientId === v.clientId).reverse().map(({ id, title, requestStatus }) => ({ id, title, requestStatus })) } });
      case "BizPlugRequestCreate": {
        const i = v.input;
        if (!i?.clientId || !state.clients.has(i.clientId)) return userError("requestCreate", "Client can't be blank");
        for (const s of i.requestDetails?.form?.sections ?? []) if (!s.label || !Array.isArray(s.items) || !s.items.length || s.items.some((x: { label?: string }) => !x.label)) return userError("requestCreate", "Form sections need a label and items");
        if (i.assessment?.schedule?.startAt && !(i.assessment.schedule.startAt.date && i.assessment.schedule.startAt.timezone)) return userError("requestCreate", "Assessment start needs a date and a timezone");
        const id = gid("Request", next++);
        state.requests.set(id, { id, title: i.title, requestStatus: i.assessment ? "upcoming" : "new", clientId: i.clientId, updatedAt: new Date(now()).toISOString(), requestDetails: i.requestDetails, assessment: i.assessment, quotes: [], jobs: [] });
        return data({ requestCreate: { request: { id, requestStatus: state.requests.get(id)!.requestStatus }, userErrors: [] } });
      }
      case "BizPlugRequest": {
        const r = state.requests.get(v.id);
        if (!r) return answer(200, { data: null, errors: [{ message: "Request not found", extensions: { code: "NOT_FOUND" } }] });
        return data({ request: { id: r.id, title: r.title, requestStatus: r.requestStatus, updatedAt: r.updatedAt, quotes: { nodes: r.quotes }, jobs: { nodes: r.jobs } } });
      }
      case "BizPlugRequestArchive": {
        const r = state.requests.get(v.id);
        if (!r) return userError("requestArchive", "Request not found");
        r.requestStatus = "archived";
        r.updatedAt = new Date(now()).toISOString();
        return data({ requestArchive: { request: { id: r.id, requestStatus: r.requestStatus }, userErrors: [] } });
      }
      case "BizPlugDisconnect":
        state.disconnected = true;
        state.refresh.clear();
        state.access.clear();
        return data({ appDisconnect: { app: { id: gid("App", 1) }, userErrors: [] } });
    }
    return answer(200, { errors: [{ message: `Unknown operation ${op}` }] });
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (!url.href.startsWith(`${API}/`)) throw new TypeError(`The stand-in for Jobber was asked for another address: ${url.origin}`);
    const path = url.pathname.replace(/^\/api/, "");
    if (path === "/oauth/token" && init.method === "POST") {
      if (!/x-www-form-urlencoded/.test(init.headers["content-type"] ?? "")) return answer(400, { error: "invalid_request" });
      const form = Object.fromEntries(new URLSearchParams(init.body ?? ""));
      const call: Call = { kind: "token", op: form.grant_type, form };
      calls.push(call);
      const fault = faults.find((x) => x.times > 0 && x.match(call));
      if (fault) {
        fault.times--;
        if (fault.status === 0) throw new TypeError("network down");
        return answer(fault.status, { error: "fault" });
      }
      return token(form);
    }
    if (path === "/graphql" && init.method === "POST") {
      const body = JSON.parse(init.body ?? "{}");
      const op = /^(?:query|mutation)\s+(\w+)/.exec(String(body.query ?? ""))?.[1] ?? "";
      const auth = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1];
      const call: Call = { kind: "graphql", op, variables: body.variables, auth, version: init.headers["x-jobber-graphql-version"] };
      calls.push(call);
      const exp = auth ? state.access.get(auth) : undefined;
      if (!exp || exp <= now()) return answer(401, { message: "Unauthorized" });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(call.version ?? "")) return answer(400, { errors: [{ message: "X-JOBBER-GRAPHQL-VERSION is required" }] });
      const fault = faults.find((x) => x.times > 0 && x.match(call));
      if (fault) {
        fault.times--;
        if (fault.throttle) return answer(200, { errors: [{ message: "Throttled", extensions: { code: "THROTTLED", cost: { requestedQueryCost: 5200, throttleStatus: { maximumAvailable: 10000, currentlyAvailable: 200, restoreRate: 500 } } } }] });
        if (fault.status === 0) throw new TypeError("network down");
        return answer(fault.status, { errors: [{ message: "fault" }] });
      }
      return graphql(op, body.variables ?? {});
    }
    return answer(404, { error: "Not found" });
  };

  /** Jobber's authorize page, as the business approving: the URL its "Allow access" sends the browser to. */
  function authorize(to: string): string {
    const u = new URL(to);
    if (u.origin + u.pathname !== `${API}/oauth/authorize`) throw new Error(`not Jobber's authorize page: ${to}`);
    const q = u.searchParams;
    if (q.get("client_id") !== CLIENT_ID || q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) throw new Error("an authorize request Jobber would refuse");
    const code = `jobber-code-${randomUUID()}`;
    state.codes.set(code, { redirectUri: q.get("redirect_uri")!, challenge: q.get("code_challenge")!, used: false });
    const back = new URL(q.get("redirect_uri")!);
    back.searchParams.set("code", code);
    back.searchParams.set("state", q.get("state")!);
    return back.toString();
  }

  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  const throttle = (match: (c: Call) => boolean, times = 1) => faults.push({ status: 200, times, match, throttle: true });
  const ops = () => calls.filter((c) => c.kind === "graphql").map((c) => c.op);
  return { fetch, state, calls, ops, fail, throttle, authorize };
}

export const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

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
    JOBBER_CLIENT_ID: CLIENT_ID,
    JOBBER_CLIENT_SECRET: CLIENT_SECRET,
    ...over,
  };
}

/** A memory store that says it survives a restart, as the adapter needs on a server. */
export const durableStore = (now: () => number): Kv => Object.defineProperty(new MemoryKv(now), "durable", { value: true }) as unknown as Kv;

export const SETTINGS = { currency: "USD", time_zone: "America/Chicago", postal_codes: "78701, 787*" };

/** The adapter against a stand-in Jobber, called as BizPlug calls it, with a browser for the sign-in. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; jobber?: ReturnType<typeof fakeJobber> } = {}) {
  const time = opts.time ?? clock();
  const jobber = opts.jobber ?? fakeJobber({ now: time.now });
  const store = opts.store ?? durableStore(time.now);
  const e = env(opts.env);
  const made = createJobber(e, { store, now: time.now, fetch: jobber.fetch as never, sleep: async () => undefined });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const local = (to: string) => {
    const u = new URL(to);
    return u.pathname + u.search;
  };

  /** The whole sign-in, step by step, as BizPlug, the business's browser and Jobber play it. Each step is returned. */
  async function signIn(settings: Record<string, string> = SETTINGS) {
    const state = bizplug.state(RETURN);
    const start = await bizplug.browse(`/connect?state=${encodeURIComponent(state)}&return_url=${encodeURIComponent(RETURN)}`);
    const attempt = /name="attempt" value="([^"]+)"/.exec(start.text)?.[1] ?? "";
    const cookie = (start.headers.get("set-cookie") ?? "").split(";")[0];
    const q = new URLSearchParams({ attempt, ...settings });
    const cont = await bizplug.browse(`/connect/continue?${q}`, { cookie });
    const authorizeUrl = cont.headers.get("location") ?? "";
    const callback = cont.status === 302 ? jobber.authorize(authorizeUrl) : "";
    const back = callback ? await bizplug.browse(local(callback), { cookie }) : null;
    const returned = back?.headers.get("location") ? new URL(back.headers.get("location")!) : null;
    const code = returned?.searchParams.get("code") ?? "";
    const exchanged = code ? await bizplug.call("POST", "/v1/connect/token", { body: { code, state } }) : null;
    return { state, start, attempt, cookie, cont, authorizeUrl, callback, back, returned, code, exchanged, token: (exchanged?.json?.connection_token ?? "") as string };
  }

  const connect = async (settings?: Record<string, string>) => {
    const s = await signIn(settings);
    if (!s.token) throw new Error(`sign-in failed: ${s.start.status} ${s.cont.status} ${s.back?.status} ${s.back?.text?.slice(0, 200)} ${s.exchanged?.text}`);
    return s.token;
  };
  return { ...made, jobber, store, time, bizplug, signIn, connect, env: e };
}

export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+1 512 555 0199" };
export const ADDRESS = { line1: "4 Elm St", city: "Austin", region: "TX", postal_code: "78704", country: "US" };
/** 18 windows with screens, and gutters: 18 x 6.00 + 25.00 + from 129.00. */
export const JOB = { items: [{ service: "svc-11", quantity: 18, add_ons: ["svc-15"] }, { service: "svc-12" }], postal_code: "78704", preferred_dates: ["2027-03-04"] };
