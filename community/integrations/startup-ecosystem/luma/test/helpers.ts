/**
 * A stand-in for Luma that answers `fetch` the way its public API does (src/system.ts lists the calls and the pages
 * of Luma's reference), and the adapter wired to it, with BizPlug's side played by the kit's caller. No network and
 * no account: `npm test` and `npm run demo` run on this.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, createCaller, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://luma.adapter.example";
export const API = "https://public-api.luma.com";
export const KEY = "secret-luma-calendar-key";
export const ORG_KEY = "secret-luma-organization-key";
/** The connect fields a business enters, as the stand-in accepts them. */
export const FIELDS = { api_key: KEY };

export type Call = { method: string; path: string; query: Record<string, string>; body?: Record<string, unknown>; key: string };
type Guest = { id: string; user_email: string; user_name: string; approval_status: string };

const CALENDAR = { id: "cal-founders", name: "Riverside Founders Hub", is_personal: false };
const place = (full: string, city: string) => ({ address: full, city, region: "NC", country: "US", city_state: `${city}, NC`, full_address: full, description: null });
/** Five events: two upcoming public ones, one private, one with registration closed, one that ended last week. */
export const EVENTS = [
  { platform: "luma", id: "evt-past", name: "Founder breakfast", start_at: "2027-02-20T13:00:00.000Z", end_at: "2027-02-20T15:00:00.000Z", url: "https://luma.com/breakfast", visibility: "public", registration_open: false, require_approval: false, location_type: "offline", geo_address_json: place("100 N Tryon St, Charlotte, NC", "Charlotte") },
  { platform: "luma", id: "evt-pitch", name: "Pitch night", start_at: "2027-03-10T22:00:00.000Z", end_at: "2027-03-11T00:30:00.000Z", url: "https://luma.com/pitch-night", visibility: "public", registration_open: true, require_approval: true, location_type: "offline", geo_address_json: place("1 Hub Plaza, Charlotte, NC", "Charlotte") },
  { platform: "luma", id: "evt-private", name: "Investor dinner", start_at: "2027-03-12T23:00:00.000Z", end_at: "2027-03-13T01:00:00.000Z", url: "https://luma.com/dinner", visibility: "private", registration_open: true, require_approval: true, location_type: "offline", geo_address_json: null },
  { platform: "luma", id: "evt-full", name: "Office hours", start_at: "2027-03-15T15:00:00.000Z", end_at: "2027-03-15T17:00:00.000Z", url: "https://luma.com/office-hours", visibility: "public", registration_open: false, require_approval: false, location_type: "online", geo_address_json: null },
  { platform: "external", id: "evt-elsewhere", name: "Someone else's event", start_at: "2027-03-20T15:00:00.000Z", end_at: "2027-03-20T17:00:00.000Z", url: "https://example.org/e", host: "Other" },
];

/** `on` may answer any call itself (an error, another shape); `pageSize` splits the event list into pages. */
export function fakeLuma(opts: { on?: (c: Call) => Response | undefined | Promise<Response | undefined>; pageSize?: number; guestNotFound?: number } = {}) {
  const calls: Call[] = [];
  const guests = new Map<string, Guest[]>([["evt-pitch", [{ id: "gst-1", user_email: "ada@startup.example", user_name: "Ada", approval_status: "approved" }]]]);
  /** Emails that unsubscribed from the calendar: Luma skips them. */
  const unsubscribed = new Set(["gone@nowhere.example"]);
  let next = 100;
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const no = (status: number, message: string) => ok({ message }, status);

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const call: Call = { method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams), key: init.headers["x-luma-api-key"] ?? "", ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.origin !== API) return no(404, "Not this API.");
    if (call.key !== KEY && call.key !== ORG_KEY) return no(401, "Invalid API key.");
    const p = u.pathname;
    if (p === "/v1/api-keys/get-self" && init.method === "GET") {
      return call.key === ORG_KEY
        ? ok({ id: "key-2", name: "Org", masked_key: "****", scope: { type: "organization", organization: { id: "org-1", name: "Hub Org" } }, calendar: null, acting_user: null, created_at: "2026-01-01T00:00:00Z", last_used_at: null })
        : ok({ id: "key-1", name: "BizPlug", masked_key: "****", scope: { type: "calendar", calendar: CALENDAR }, calendar: CALENDAR, acting_user: { id: "usr-1", name: "Host", avatar_url: null }, created_at: "2026-01-01T00:00:00Z", last_used_at: null });
    }
    if (p === "/v1/calendars/events/list" && init.method === "GET") {
      const after = Date.parse(call.query.after ?? "1970-01-01");
      const all = EVENTS.filter((e) => Date.parse(e.end_at) > after);
      const size = opts.pageSize ?? Number(call.query.pagination_limit ?? 50);
      const from = Number(call.query.pagination_cursor ?? 0);
      const page = all.slice(from, from + size);
      const more = from + size < all.length;
      return ok({ entries: page.map((e) => ({ ...e, tags: [], submitted_by: null })), has_more: more, ...(more ? { next_cursor: String(from + size) } : {}) });
    }
    if (p === "/v1/events/guests/get" && init.method === "GET") {
      if (!EVENTS.some((e) => e.id === call.query.event_id)) return no(404, "Event not found.");
      const g = (guests.get(call.query.event_id) ?? []).find((x) => x.user_email.toLowerCase() === (call.query.id ?? "").toLowerCase());
      return g ? ok({ ...g, registered_at: "2027-02-01T00:00:00Z", event_tickets: [] }) : no(opts.guestNotFound ?? 404, "Guest not found.");
    }
    if (p === "/v1/events/guests/add" && init.method === "POST") {
      const b = call.body ?? {};
      const list = guests.get(String(b.event_id)) ?? [];
      const skipped: { email: string }[] = [];
      for (const g of (b.guests as { email: string; name: string }[]) ?? []) {
        if (unsubscribed.has(g.email)) {
          skipped.push({ email: g.email });
          continue;
        }
        list.push({ id: `gst-${next++}`, user_email: g.email, user_name: g.name, approval_status: String(b.approval_status ?? "approved") });
      }
      guests.set(String(b.event_id), list);
      return ok({ skipped });
    }
    return no(404, "No such call.");
  };

  /** The calls made so far to paths that contain `part`. */
  const to = (part: string) => calls.filter((c) => c.path.includes(part));
  /** The host decides in Luma. */
  const decide = (eventId: string, email: string, status: string) => {
    const g = (guests.get(eventId) ?? []).find((x) => x.user_email === email);
    if (g) g.approval_status = status;
  };
  return { fetch, calls, to, guests, decide };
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

/** What BizPlug sends once a person confirmed a seat request in the chat. */
export const request = (over: Record<string, unknown> = {}) => ({
  request_id: "bpreq_0001abcd",
  method: "host_confirms",
  kind: "event_seat",
  topic: "A seat at Pitch night",
  message: "I'm a pre-seed founder in fintech and would like to pitch.",
  customer: { name: "Sara Khan", email: "sara@newco.example" },
  reference: "evt-pitch",
  ...over,
});

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeLuma>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeLuma();
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "luma", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a calendar and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, memory, time, bizplug, connect };
}
