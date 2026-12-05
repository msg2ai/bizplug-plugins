/**
 * A stand-in for Starter Tables that answers `fetch` the way its API does (src/system.ts lists the calls), and the
 * adapter wired to it, with BizPlug's side played by the kit's caller. No network and no account: `npm test` and
 * `npm run demo` run on this. Make it answer as your reservation system's documentation says, mistakes included.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, dayNumber, type Env, type FetchLike, type Kv } from "../../../src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z"); // a Monday, 13:00 in Rome
export const BASE = "https://starter.adapter.example";
export const API = "https://api.starter.example";
export const KEY = "starter-key-good";
/** The connect fields a restaurant enters, as the stand-in accepts them. */
export const FIELDS = { api_key: KEY };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+39 333 1234567" };

export type Call = { method: string; path: string; query: URLSearchParams; body?: Record<string, unknown>; key: string };
export type Held = { id: string; date: string; time: string; party: number; status: string; name: string; email: string; phone?: string; note?: string; reference: string };

/** Lunch and dinner every day but Sunday; up to 12 covers at each time, parties of 8 at most. */
const SHIFTS = [
  { id: "lunch", name: "Lunch", duration: 75, times: ["12:00", "12:30", "13:00", "13:30"] },
  { id: "dinner", name: "Dinner", duration: 90, times: ["19:00", "19:30", "20:00", "20:30", "21:00", "21:30"] },
];
const COVERS = 12;
const MAX_PARTY = 8;
/** Bookings that hold no table. */
const FREE = new Set(["cancelled", "declined", "no_show"]);

/** `confirms`: how the restaurant takes bookings; `on` may answer any call itself (an error, another shape). */
export function fakeSystem(opts: { keys?: string[]; confirms?: "by_hand" | "instantly"; on?: (c: Call) => Response | undefined } = {}) {
  const keys = new Set(opts.keys ?? [KEY]);
  const calls: Call[] = [];
  // One booking already in the book: ten people for lunch on Tuesday at 12:30.
  const bookings = new Map<string, Held>([["B100", { id: "B100", date: "2027-03-02", time: "12:30", party: 10, status: "confirmed", name: "Rossi", email: "rossi@example.com", reference: "phone" }]]);
  let next = 101;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => ok({ error: message }, status);
  const shown = (b: Held) => ({ id: b.id, status: b.status, date: b.date, time: b.time, party: b.party });
  const shiftsOn = (date: string) => (new Date(`${date}T12:00:00Z`).getUTCDay() === 0 ? [] : SHIFTS);
  const covers = (date: string, time: string) => [...bookings.values()].filter((b) => b.date === date && b.time === time && !FREE.has(b.status)).reduce((n, b) => n + b.party, 0);

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, query: u.searchParams, key: (init.headers.authorization ?? "").replace(/^Bearer /, ""), ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return no(404, "Not this API.");
    if (!keys.has(call.key)) return no(401, "Unknown API key.");
    const p = u.pathname;
    if (p === "/v1/restaurant") return ok({ id: "R7", name: "Trattoria Sole", timezone: "Europe/Rome", currency: "EUR", confirms: opts.confirms ?? "by_hand", notice_minutes: 60 });

    if (p === "/v1/times") {
      const date = u.searchParams.get("date") ?? "";
      const party = Number(u.searchParams.get("party"));
      if (Number.isNaN(dayNumber(date)) || !Number.isInteger(party) || party < 1) return no(422, "date and party are required.");
      return ok(shiftsOn(date).flatMap((s) => s.times.map((time) => {
        const why = party > MAX_PARTY ? "party_too_large" : covers(date, time) + party > COVERS ? "full" : null;
        return { time, shift: { id: s.id, name: s.name }, duration: s.duration, open: !why, ...(why ? { why } : {}) };
      })));
    }

    if (p === "/v1/bookings" && init.method === "POST") {
      const b = call.body ?? {};
      for (const k of ["date", "time", "party", "name", "email", "reference"]) if (b[k] === undefined || b[k] === "") return no(422, `${k} is required.`);
      if (!shiftsOn(b.date as string).some((s) => s.times.includes(b.time as string))) return no(422, "The restaurant takes no booking at that time.");
      if ((b.party as number) > MAX_PARTY || covers(b.date as string, b.time as string) + (b.party as number) > COVERS) return no(409, "That time is full.");
      const held: Held = { ...(b as Omit<Held, "id" | "status">), id: `B${next++}`, status: opts.confirms === "instantly" ? "confirmed" : "pending" };
      bookings.set(held.id, held);
      return ok(shown(held), 201);
    }
    const one = /^\/v1\/bookings\/([^/]+)$/.exec(p);
    const b = one ? bookings.get(decodeURIComponent(one[1])) : undefined;
    if (one && !b) return no(404, "No such booking.");
    if (b && init.method === "GET") return ok(shown(b));
    if (b && init.method === "DELETE") {
      if (["seated", "completed", "no_show"].includes(b.status)) return no(409, "The party has already been seated.");
      b.status = "cancelled";
      return ok(shown(b));
    }
    return no(404, "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  return { fetch, calls, to, bookings };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;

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
  const trusted = createCaller({ baseUrl: BASE, listing: "starter", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = {
    ADAPTER_BASE_URL: BASE,
    ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
    BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks),
    ...opts.env,
  };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a restaurant and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, time, bizplug, connect };
}
