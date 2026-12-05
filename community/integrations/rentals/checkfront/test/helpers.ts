/**
 * A stand-in for Checkfront's API 3.0 (https://api.checkfront.com), built from its reference pages: the response
 * envelope (`version`, `host_id`, `name`, `locale`, `request.status: "OK"`), HTTP Basic with the token pair, GET
 * parameters in the query and POST bodies form-encoded, `company`, `booking/form` with staff/customer `required`,
 * `item` unrated and rated (`rate.status`, `rate.available`, `rate.slip`, decimal strings), `booking/session` with its
 * `sub_total`, `tax_total`, `tax_inc_total`, `discount`, `total` and lines keyed by line id (a package line opted out
 * at `item_total: "0.00"`, as the docs' example), `booking/session/end`, `booking/create` with `session_id` and
 * `form[...]`, `booking/index` (`customer_email`, `item_id`, `created_date` with a `>` prefix), `booking/{code}` and
 * `booking/{code}/update` with `status_id`.
 *
 * Where the docs show no example, the stand-in answers as the adapter assumes (README: What is verified): the shape of
 * booking/create's answer (`booking.code`, `request.data.url`), GET booking/{code} (`booking` with booking/index's
 * fields and unix `start_date`/`end_date`), a rate that is not free (`rate.status: "UNAVAILABLE"`), errors as
 * `request.status: "ERROR"` with `request.error.details`, and 401 for an unknown key pair.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { MemoryKv, addDays, createCaller, zonedTime, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createCheckfront } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z");
export const BASE = "https://checkfront.adapter.example";
export const HOST = "velo.checkfront.com";
export const API = `https://${HOST}/api/3.0`;
export const KEY = "3be98641f0745b6fe7dacc2df947adbc1da7312d";
export const SECRET = "4c4d598a5d940f08fdb435b69af986c70f2206dd";
/** The connect fields a business enters: the demo and a conformance run use these. */
export const FIELDS = { host: "velo", api_key: KEY, api_secret: SECRET };
export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+31 6 1234 5678" };
const TZ = "Europe/Amsterdam";

export type Call = { method: string; path: string; query: URLSearchParams; form: URLSearchParams; auth: string };
export type Held = { booking_id: number; code: string; status_id: string; item_id: string; from: number; to: number; qty: number; customer_email: string; customer_name: string; customer_phone?: string; note?: string; created_date: number; start_date: number; end_date: number };

/** Prices in cents; Checkfront answers them as decimal strings. `tax`: added (`tax_total`) or included (`tax_inc_total`), in percent. */
type ItemRow = { item_id: number; name: string; unit: string; stock: number; unlimited?: 0 | 1; status: string; price: number; tax: { rate: number; included: boolean }; summary: string; image?: Record<string, unknown> };
const ITEMS: ItemRow[] = [
  { item_id: 11, name: "City bike", unit: "D", stock: 10, status: "A", price: 1500, tax: { rate: 21, included: true }, summary: "<p>Three gears, a <b>basket</b> and a lock.</p>", image: { "1": { title: "", src: "11-1", path: "/media/M11-1.jpg", url: "https://storage.googleapis.com/cf-public-eu/velo/media/L11-1", url_medium: "https://storage.googleapis.com/cf-public-eu/velo/media/M11-1", url_small: "https://storage.googleapis.com/cf-public-eu/velo/media/S11-1" } } },
  { item_id: 12, name: "Cargo bike", unit: "D", stock: 1, status: "A", price: 3500, tax: { rate: 21, included: true }, summary: "Room for two children and the shopping." },
  { item_id: 13, name: "Meeting room", unit: "H", stock: 1, status: "A", price: 2500, tax: { rate: 21, included: false }, summary: "Eight seats and a screen." },
  { item_id: 14, name: "Houseboat", unit: "N", stock: 1, status: "A", price: 18000, tax: { rate: 9, included: true }, summary: "Nightly." },
  { item_id: 15, name: "Old tandem", unit: "D", stock: 2, status: "D", price: 2000, tax: { rate: 21, included: true }, summary: "" },
  { item_id: 16, name: "Helmet", unit: "D", stock: 50, unlimited: 1, status: "A", price: 250, tax: { rate: 21, included: true }, summary: "" },
];
const dec = (cents: number) => (cents / 100).toFixed(2);

/** `on` may answer any call itself (an error, a lost answer); `required` adds a field staff must fill in. */
export function fakeCheckfront(opts: { now?: () => number; currency?: string; required?: string; on?: (c: Call) => Response | undefined | Promise<Response | undefined> } = {}) {
  const now = opts.now ?? Date.now;
  const pairs = new Map([[KEY, SECRET]]);
  const calls: Call[] = [];
  const bookings = new Map<string, Held>();
  const slips = new Map<string, { item: ItemRow; from: number; to: number; qty: number; units: number; start_date: string }>();
  const sessions = new Map<string, { slip: string; open: boolean }>();
  const prices = new Map<number, number>();
  let next = 1;
  const envelope = (resource: string, extra: Record<string, unknown>, status = "OK") => ({ version: "3.0", account_id: 1, host_id: HOST, name: "Velo & Co", locale: { id: "nl_NL", lang: "nl", currency: opts.currency ?? "EUR" }, request: { status, resource, records: 0, limit: 0, page: 1, pages: 1, time: 0.004, method: "get" }, ...extra });
  const ok = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (resource: string, details: string, status = 200) => ok({ ...envelope(resource, {}, "ERROR"), request: { status: "ERROR", resource, error: { title: "Error", details } } }, status);
  const live = (b: Held) => b.status_id !== "STOP" && b.status_id !== "VOID";
  const priceOf = (x: ItemRow) => prices.get(x.item_id) ?? x.price;

  function freeOf(item: ItemRow, from: number, to: number) {
    if (item.unlimited) return 1_000_000_000;
    const mine = [...bookings.values()].filter((b) => live(b) && b.item_id === String(item.item_id) && b.from < to && from < b.to);
    const points = [from, ...mine.map((b) => b.from).filter((t) => t > from && t < to)];
    const used = (t: number) => mine.filter((b) => b.from <= t && t < b.to).reduce((n, b) => n + b.qty, 0);
    return item.stock - Math.max(0, ...points.map(used));
  }

  const itemView = (x: ItemRow) => ({ unit: x.unit, item_id: x.item_id, sku: x.name.toLowerCase().replace(/\W+/g, ""), url: "", lock: 1, visibility: "*", name: x.name, pos: 0, summary: x.summary, details: "", meta: "{}", stock: x.stock, unlimited: x.unlimited ?? 0, image: x.image ?? [], category_id: 1, rated: 1, type: "I", status: x.status, alias_id: 0, len: 1, category: "Rentals" });

  /** A rated answer for an item: its range from the query's local dates (and times, hourly), as Checkfront reads them. */
  function rated(x: ItemRow, q: URLSearchParams) {
    const d = (v: string | null) => (v && /^\d{8}$/.test(v) ? `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6)}` : null);
    const [sd, ed] = [d(q.get("start_date")), d(q.get("end_date")) ?? d(q.get("start_date"))];
    if (!sd || !ed) return null;
    const qty = Number(q.get("param[qty]") ?? 1);
    let from: number, to: number, units: number;
    if (x.unit === "H") {
      const [st, et] = [q.get("start_time"), q.get("end_time")];
      if (!st || !et || !/^\d{2}:\d{2}$/.test(st) || !/^\d{2}:\d{2}$/.test(et)) return null;
      [from, to] = [zonedTime(sd, st, TZ), zonedTime(ed, et, TZ)];
      units = Math.ceil((to - from) / 3_600_000);
    } else {
      [from, to] = [zonedTime(sd, "00:00", TZ), zonedTime(addDays(ed, 1), "00:00", TZ)];
      units = Math.round((Date.parse(`${ed}T00:00:00Z`) - Date.parse(`${sd}T00:00:00Z`)) / 86_400_000) + 1;
    }
    if (!(to > from) || !Number.isInteger(qty) || qty < 1) return null;
    const free = freeOf(x, from, to);
    const sub = priceOf(x) * units * qty;
    const slip = `${x.item_id}.${q.get("start_date")}${x.unit === "H" ? `T${q.get("start_time")?.replace(":", "")}` : ""}X${units}-qty.${qty}.${randomBytes(3).toString("hex")}`;
    if (free >= qty) slips.set(slip, { item: x, from, to, qty, units, start_date: sd });
    return { ...itemView(x), qty, days: units, rate: { status: free >= qty ? "AVAILABLE" : "UNAVAILABLE", available: x.unlimited ? 1_000_000_000 : Math.max(0, free), ...(free >= qty ? { slip } : {}), summary: { title: `${Math.max(0, free)} Available`, price: { total: `€${dec(sub)}` } }, sub_total: dec(sub), start_date: q.get("start_date"), end_date: q.get("end_date") } };
  }

  function sessionView(id: string) {
    const s = sessions.get(id)!;
    const l = slips.get(s.slip)!;
    const sub = priceOf(l.item) * l.units * l.qty;
    const tax = Math.round((sub * l.item.tax.rate) / 100);
    const incl = Math.round(sub - sub / (1 + l.item.tax.rate / 100));
    const at = Math.floor(l.from / 1000);
    const lines: Record<string, unknown> = { "1": { item_id: l.item.item_id, name: l.item.name, unit: l.item.unit, rate: { total: dec(sub), item_total: dec(sub), qty: l.qty, summary: "" }, date: { start_date: at, end_date: at }, slip: s.slip, available: freeOf(l.item, l.from, l.to) } };
    // The docs' example: an optional package line, opted out, at no cost.
    if (l.item.item_id === 11) lines["1.1"] = { item_id: 16, name: "Helmet", unit: "D", rate: { total: "2.50", item_total: "0.00", qty: 1 }, slip: "16.x", available: 1_000_000_000, optin: "O", opt: "out" };
    return { id, age: 0, summary: l.item.name, start_date: at, end_date: at, currency_id: opts.currency ?? "EUR", sub_total: dec(sub), tax_total: l.item.tax.included ? "0.00" : dec(tax), tax_inc_total: l.item.tax.included ? dec(incl) : "0.00", discount: "0.00", total: dec(l.item.tax.included ? sub : sub + tax), due: dec(l.item.tax.included ? sub : sub + tax), paid_total: "0.00", deposit: null, tax: [], qty: l.qty, item: lines };
  }

  const bookingView = (b: Held) => ({ booking_id: b.booking_id, code: b.code, status_id: b.status_id, status_name: b.status_id, created_date: b.created_date, total: "0.00", tax_total: "0.00", paid_total: "0.00", customer_name: b.customer_name, customer_email: b.customer_email, summary: "", date_desc: "", start_date: b.start_date, end_date: b.end_date, token: "t" });

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const form = new URLSearchParams(init.body ?? "");
    const call: Call = { method: init.method, path: u.pathname.replace(/^\/api\/3\.0/, ""), query: u.searchParams, form, auth: init.headers.authorization ?? "" };
    calls.push(call);
    const custom = await opts.on?.(call);
    if (custom) return custom;
    if (u.host !== HOST || !u.pathname.startsWith("/api/3.0/")) return ok({ error: "Not this API." }, 404);
    const [user, pass] = Buffer.from(call.auth.replace(/^Basic /, ""), "base64").toString().split(":");
    if (!call.auth.startsWith("Basic ") || pairs.get(user) !== pass) return ok({ error: "You do not have access to this resource." }, 401);
    const p = call.path;
    const q = u.searchParams;
    if (p === "/company" && init.method === "GET")
      return ok(envelope("company", { company: { url: HOST, name: "Velo & Co", plan_id: 1, email: "hello@velo.example", address: "Stationsplein 1", city: "Amsterdam", postal_zip: "1012 AB", region: "NH", country_id: "NL", currency_id: opts.currency ?? "EUR", timezone: TZ, locale_id: "nl_NL", lang_id: "nl", phone: "+31 20 123 4567", utc_offset: 1, currency: { symbol: "€", decimals: 2 } }, hours: false }));
    if (p === "/booking/form" && init.method === "GET") {
      const f = (lbl: string, staff: number, customer: number) => ({ value: "", define: { required: customer, layout: { staff: { invoice: 1, form: 1, required: staff }, customer: { invoice: 1, form: 1, required: customer }, sys: 0, lbl, type: "text" } } });
      return ok(envelope("booking", { booking_form_ui: { msg: [], errors: 0, mode: "html", _cnf: [], customer_name: f("Name", 1, 1), booking_policy: { body: "Policy", fields: { customer_tos_agree: f("I have read and agreed to the Terms of Service", 0, 1) } }, customer_email: f("E-mail", 0, 1), customer_phone: f("Phone", 0, 0), ...(opts.required ? { [opts.required]: f("Driver licence", 1, 1) } : {}), note: f("Note", 0, 0) } }));
    }
    if (p === "/item" && init.method === "GET") {
      if (!q.get("start_date")) return ok(envelope("item", { items: Object.fromEntries(ITEMS.map((x) => [x.item_id, itemView(x)])) }));
      const ids = (q.get("item_id") ?? "").split(",").filter(Boolean);
      const out: Record<string, unknown> = {};
      for (const x of ITEMS.filter((y) => y.status === "A" && (!ids.length || ids.includes(String(y.item_id))))) {
        const r = rated(x, q);
        if (r) out[x.item_id] = r;
      }
      return ok(envelope("item", { items: out }));
    }
    const one = /^\/item\/(\d+)$/.exec(p);
    if (one && init.method === "GET") {
      const x = ITEMS.find((y) => String(y.item_id) === one[1]);
      if (!x) return error("item", "Item not found.", 404);
      if (!q.get("start_date")) return ok(envelope("item", { item: itemView(x) }));
      const r = rated(x, q);
      return r ? ok(envelope("item", { query: Object.fromEntries(q), item: r })) : error("item", "Invalid dates.");
    }
    if (p === "/booking/session" && init.method === "POST") {
      const slip = form.get("slip[]") ?? form.get("slip") ?? "";
      if (!slips.has(slip)) return error("booking", "Invalid SLIP.");
      const id = randomBytes(13).toString("hex");
      sessions.set(id, { slip, open: true });
      return ok(envelope("booking", { booking: { session: sessionView(id) } }));
    }
    if (p === "/booking/session/end" && init.method === "POST") {
      const s = sessions.get(form.get("session_id") ?? "");
      if (s) s.open = false;
      return ok(envelope("booking", {}));
    }
    if (p === "/booking/create" && init.method === "POST") {
      const s = sessions.get(form.get("session_id") ?? "");
      if (!s?.open) return error("booking", "No booking session.");
      if (!form.get("form[customer_name]")) return error("booking", "Name is required.");
      if (opts.required && !form.get(`form[${opts.required}]`)) return error("booking", "Driver licence is required.");
      const l = slips.get(s.slip)!;
      if (freeOf(l.item, l.from, l.to) < l.qty) return error("booking", "The item is no longer available.");
      const n = next++;
      const code = `VLCO-${String(100 + n).padStart(3, "0")}327`;
      const at = Math.floor(zonedTime(l.start_date, "00:00", TZ) / 1000);
      bookings.set(code, { booking_id: n, code, status_id: "PEND", item_id: String(l.item.item_id), from: l.from, to: l.to, qty: l.qty, customer_name: form.get("form[customer_name]")!, customer_email: form.get("form[customer_email]") ?? "", ...(form.get("form[customer_phone]") ? { customer_phone: form.get("form[customer_phone]")! } : {}), ...(form.get("form[note]") ? { note: form.get("form[note]")! } : {}), created_date: Math.floor(now() / 1000), start_date: at, end_date: Math.floor(l.to / 1000) });
      s.open = false;
      return ok({ ...envelope("booking", { booking: { booking_id: n, code, status_id: "PEND" } }), request: { status: "OK", resource: "booking", id: "create", data: { url: `https://${HOST}/reserve/booking/${code}` } } });
    }
    if (p === "/booking/index" && init.method === "GET") {
      const since = /^>(\d+)$/.exec(q.get("created_date") ?? "");
      const found = [...bookings.values()].filter((b) => (!q.get("customer_email") || b.customer_email === q.get("customer_email")) && (!q.get("item_id") || b.item_id === q.get("item_id")) && (!since || b.created_date > Number(since[1])));
      return ok(envelope("booking", { "booking/index": found.length ? Object.fromEntries(found.map((b) => [b.booking_id, bookingView(b)])) : [] }));
    }
    const bk = /^\/booking\/([A-Z0-9-]+)(\/update)?$/.exec(p);
    if (bk) {
      const b = bookings.get(bk[1]);
      if (!b) return error("booking", "Booking not found.", 404);
      if (bk[2] && init.method === "POST") {
        const status = q.get("status_id") ?? form.get("status_id");
        if (!status || !["PEND", "HOLD", "PART", "PAID", "WAIT", "STOP", "VOID"].includes(status)) return error("booking", "Invalid status.");
        b.status_id = status;
        return ok(envelope("booking", {}));
      }
      if (init.method === "GET") return ok(envelope("booking", { booking: bookingView(b) }));
    }
    return error("unknown", "No such call.", 404);
  };

  return { fetch, calls, bookings, sessions, prices, to: (part: string) => calls.filter((c) => c.path.includes(part)), revoke: (key: string) => pairs.delete(key) };
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;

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
export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeCheckfront>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeCheckfront({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const trusted = createCaller({ baseUrl: BASE, listing: "checkfront", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createCheckfront(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, time, bizplug, connect };
}
