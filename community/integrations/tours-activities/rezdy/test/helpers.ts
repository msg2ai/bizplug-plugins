/**
 * A stand-in for the Rezdy API for suppliers (https://developers.rezdy.com/rezdyapi/index-supplier.html, the OpenAPI
 * document embedded in that page), and the adapter wired to it with BizPlug's side played by the kit's caller. No
 * network and no account: `npm test` and `npm run demo` run on this.
 *
 * It answers in the documented shapes: the `apiKey` header, the `requestStatus` envelope with `errorCode` and
 * `errorMessage`, `products` (productCode, bookingMode, confirmMode, priceOptions with id/label/price/seatsUsed,
 * taxes, locationAddress, images...), `sessions` (startTime in UTC, startTimeLocal as `yyyy-MM-dd HH:mm:ss`,
 * seatsAvailable, per-session priceOptions carrying their productCode), `POST /bookings/quote` (amounts, no order
 * number, no status, nothing reserved), `POST /bookings` (quantities by optionLabel, an order number, CONFIRMED or
 * PENDING_SUPPLIER by the product's confirmMode), search by resellerReference, get, and `DELETE` (cancelled; an order
 * already cancelled answers it again with a warning). Decimal prices, 100 results a page, 406 past the rate limit.
 * Where the docs do not say (the HTTP status of an error), it answers 200 with `success: false`, and 401 for a key it
 * does not know: the client reads both the same way.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { DAY_MS, MemoryKv, createCaller, dayNumber, isoDay, isoSeconds, zonedTime, type Env, type FetchLike, type Kv } from "../../../kit/src/index.ts";
import { createAdapter } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z"); // a Monday, 13:00 in Rome
export const BASE = "https://rezdy.adapter.example";
export const API = "https://api.rezdy.com/v1";
export const KEY = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6";
/** The connect fields the demo and a conformance run use. */
export const FIELDS = { api_key: KEY };
export const CUSTOMER = { name: "Ana Maria Silva", email: "ana@example.com", phone: "+39 333 1234567" };
/** Friday's 09:30 Capri tour (08:30 UTC) for two adults and a child: 2 × 95 + 50. */
export const TOUR = { product: "PCAPRI", date: "2027-03-05", start: "2027-03-05T08:30:00Z", tickets: [{ category: "101", quantity: 2 }, { category: "102", quantity: 1 }] };
export const TOUR_TOTAL = 24000;

const ZONE = "Europe/Rome";
const supplier = { supplierId: 13398, supplierAlias: "amalfiboattours", supplierName: "Amalfi Boat Tours", timezone: ZONE };
export const PRODUCTS: any[] = [ // eslint-disable-line @typescript-eslint/no-explicit-any
  {
    ...supplier, productCode: "PCAPRI", productType: "DAYTOUR", name: "Capri boat tour", shortDescription: "A day around Capri.", description: "<p>A day around <b>Capri</b> by gozzo boat, with a swim stop.</p>",
    currency: "EUR", advertisedPrice: 95, bookingMode: "INVENTORY", confirmMode: "AUTOCONFIRM", quantityRequired: true, quantityRequiredMin: 1, quantityRequiredMax: 12, unitLabel: "Participant", unitLabelPlural: "Participants",
    priceOptions: [{ id: 101, label: "Adult", price: 95.0, seatsUsed: 1, priceGroupType: "EACH", productCode: "PCAPRI" }, { id: 102, label: "Child", price: 50, seatsUsed: 1, maxQuantity: 6, priceGroupType: "EACH", productCode: "PCAPRI" }],
    images: [{ id: 1, itemUrl: "https://img.rezdy.com/capri.jpg", largeSizeUrl: "https://img.rezdy.com/capri-1280.jpg" }, { id: 2, itemUrl: "http://insecure.example/x.jpg" }],
    durationMinutes: 480, minimumNoticeMinutes: 120, cancellationPolicyDays: 1, apiBookingSupported: true, bookingUrl: "https://amalfiboattours.rezdy.com/123/capri-boat-tour",
    locationAddress: { addressLine: "Molo Pennello", postCode: "84011", city: "Amalfi", countryCode: "it", latitude: 40.6333, longitude: 14.6029 },
    taxes: [{ label: "IVA", taxFeeType: "TAX", taxType: "PERCENT", taxPercent: 10, priceInclusive: true }],
    extras: [{ id: 9, name: "Lunch on board", price: 25, extraPriceType: "QUANTITY" }], bookingFields: [],
  },
  // The business confirms each booking; a family ticket takes four seats.
  {
    ...supplier, productCode: "PKAYAK", productType: "ACTIVITY", name: "Sea kayak at sunset", shortDescription: "Two hours on the water.", description: "Two hours of kayaking along the cliffs.",
    currency: "EUR", bookingMode: "INVENTORY", confirmMode: "MANUAL", quantityRequired: true, durationMinutes: 120, unitLabel: "Kayaker", unitLabelPlural: "Kayakers",
    priceOptions: [{ id: 201, label: "Family of 4", price: 120, seatsUsed: 4 }, { id: 202, label: "Adult", price: 40, seatsUsed: 1 }], bookingFields: [],
  },
  // Left out: a gift card (no sessions), a product in dollars, one with a fee on top, one priced for the whole group.
  { ...supplier, productCode: "PGIFT1", name: "Gift card", currency: "EUR", bookingMode: "NO_DATE", confirmMode: "AUTOCONFIRM", priceOptions: [{ id: 301, label: "Gift", price: 100 }] },
  { ...supplier, productCode: "PUSD01", name: "Charter (USD)", currency: "USD", bookingMode: "INVENTORY", confirmMode: "AUTOCONFIRM", priceOptions: [{ id: 401, label: "Adult", price: 1000 }] },
  { ...supplier, productCode: "PFEE01", name: "Grotto visit", currency: "EUR", bookingMode: "INVENTORY", confirmMode: "AUTOCONFIRM", priceOptions: [{ id: 501, label: "Adult", price: 20 }], taxes: [{ label: "Harbour fee", taxFeeType: "FEE", taxType: "FIXED_PER_QUANTITY", taxAmount: 2 }] },
  { ...supplier, productCode: "PBOAT1", name: "Private boat", currency: "EUR", bookingMode: "INVENTORY", confirmMode: "AUTOCONFIRM", priceOptions: [{ id: 601, label: "Boat (up to 8)", price: 900, priceGroupType: "TOTAL" }] },
];
const COMPANY = { alias: "amalfiboattours", companyName: "Amalfi Boat Tours", currency: "EUR", timezone: ZONE, phone: "+39 089 000000", website: "https://amalfiboats.example" };
const TIMES: Record<string, string[]> = { PCAPRI: ["09:30", "14:00"], PKAYAK: ["18:00"], PFEE01: ["10:00"], PBOAT1: ["10:00"], PUSD01: ["10:00"] };
const SEATS: Record<string, number> = { PCAPRI: 12, PKAYAK: 8 };

export type Call = { method: string; path: string; query: URLSearchParams; body?: Record<string, any>; key: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Fault = { status: number; times: number; match: (c: Call) => boolean; after?: boolean; body?: unknown };

/** `keys` are the API keys it knows; `fail` makes the next matching calls fail. */
export function fakeRezdy(opts: { now?: () => number; keys?: string[] } = {}) {
  const now = opts.now ?? Date.now;
  const keys = new Set(opts.keys ?? [KEY]);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const bookings = new Map<string, any>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  /** Seats sold elsewhere, by product and local start. */
  const sold = new Map<string, number>([["PCAPRI 2027-03-05 14:00:00", 12], ["PCAPRI 2027-03-06 09:30:00", 10]]);
  let next = 100;
  const ok = (body: Record<string, unknown>, status = 200) => Response.json({ requestStatus: { success: true, version: "v1" }, ...body }, { status });
  const no = (errorCode: string, errorMessage: string, status = 200) => Response.json({ requestStatus: { success: false, error: { errorCode, errorMessage }, version: "v1" } }, { status });
  const live = (b: any) => b.status !== "CANCELLED" && b.status !== "ABANDONED_CART"; // eslint-disable-line @typescript-eslint/no-explicit-any
  const seatsOf = (p: any, quantities: { optionLabel: string; value: number }[]) => quantities.reduce((n, q) => n + q.value * (p.priceOptions.find((o: any) => o.label === q.optionLabel)?.seatsUsed ?? 1), 0); // eslint-disable-line @typescript-eslint/no-explicit-any
  const taken = (code: string, local: string) => (sold.get(`${code} ${local}`) ?? 0) + [...bookings.values()].filter((b) => live(b) && b.items[0].productCode === code && b.items[0].startTimeLocal === local).reduce((n, b) => n + b.seats, 0);

  /** The sessions of a product on one local day: none on Mondays (the boats stay in); Saturdays an adult pays 110. */
  function sessionsOn(p: any, day: number) { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (new Date(day * DAY_MS).getUTCDay() === 1) return [];
    return (TIMES[p.productCode] ?? []).map((time, i) => {
      const local = `${isoDay(day)} ${time}:00`;
      const start = zonedTime(isoDay(day), time, ZONE);
      const seats = SEATS[p.productCode] ?? 10;
      const saturday = new Date(day * DAY_MS).getUTCDay() === 6;
      return {
        id: day * 10 + i, productCode: p.productCode, startTime: isoSeconds(start), endTime: isoSeconds(start + (p.durationMinutes ?? 60) * 60_000), startTimeLocal: local, endTimeLocal: local, allDay: false, seats, seatsAvailable: Math.max(0, seats - taken(p.productCode, local)),
        // A shared session also carries another product's price options: the adapter must pick its own.
        priceOptions: [...p.priceOptions.map((o: any) => ({ ...o, productCode: p.productCode, ...(saturday && o.label === "Adult" && p.productCode === "PCAPRI" ? { price: 110 } : {}) })), { id: 999, label: "Adult", price: 1, productCode: "POTHER" }], // eslint-disable-line @typescript-eslint/no-explicit-any
      };
    });
  }

  /** POST /bookings/quote and POST /bookings check the same rules: the amounts, or Rezdy's refusal. */
  function check(body: any): { error: Response } | { p: any; session: any; quantities: any[]; seats: number; total: number; amount: number } { // eslint-disable-line @typescript-eslint/no-explicit-any
    const item = body?.items?.[0];
    if (!item || body.items.length !== 1) return { error: no("10", "items is required") };
    const p = PRODUCTS.find((x) => x.productCode === item.productCode);
    if (!p) return { error: no("23", "Product not found") };
    if (item.startTime && item.startTimeLocal) return { error: no("7", "Only one of startTime or startTimeLocal can be used") };
    const day = dayNumber(String(item.startTimeLocal ?? "").slice(0, 10));
    const session = Number.isNaN(day) ? undefined : sessionsOn(p, day).find((s) => s.startTimeLocal === item.startTimeLocal);
    if (!session) return { error: no("22", "Session not found") };
    if (Date.parse(session.startTime) - (p.minimumNoticeMinutes ?? 0) * 60_000 <= now()) return { error: no("26", "Minimum book ahead start time") };
    const quantities = [];
    for (const q of item.quantities ?? []) {
      const o = session.priceOptions.find((x: any) => x.label === q.optionLabel && x.productCode === p.productCode); // eslint-disable-line @typescript-eslint/no-explicit-any
      if (!o || !Number.isInteger(q.value) || q.value < 1) return { error: no("32", `Invalid price option: ${q.optionLabel}`) };
      if (o.maxQuantity && q.value > o.maxQuantity) return { error: no("19", "Maximum quantity reached") };
      quantities.push({ optionLabel: o.label, optionPrice: o.price, value: q.value });
    }
    if (!quantities.length) return { error: no("10", "quantities is required") };
    const seats = seatsOf(p, quantities);
    if (p.quantityRequiredMin && seats < p.quantityRequiredMin) return { error: no("18", "Minimum quantity required") };
    if (p.quantityRequiredMax && seats > p.quantityRequiredMax) return { error: no("19", "Maximum quantity reached") };
    if (session.seatsAvailable < seats) return { error: no("21", "Not enough seats available") };
    const amount = quantities.reduce((n, q) => n + Math.round(q.optionPrice * 100) * q.value, 0) / 100;
    return { p, session, quantities, seats, amount, total: amount };
  }

  const itemOf = (c: { p: any; session: any; quantities: any[]; seats: number; amount: number }) => ({ productName: c.p.name, productCode: c.p.productCode, startTime: c.session.startTime, endTime: c.session.endTime, startTimeLocal: c.session.startTimeLocal, endTimeLocal: c.session.endTimeLocal, quantities: c.quantities, totalQuantity: c.quantities.reduce((n, q) => n + q.value, 0), amount: c.amount, extras: [], participants: [], subtotal: c.amount }); // eslint-disable-line @typescript-eslint/no-explicit-any
  const shown = ({ seats: _s, ...b }: any) => b; // eslint-disable-line @typescript-eslint/no-explicit-any

  async function handle(method: string, p: string, q: URLSearchParams, body: any): Promise<Response> { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (method === "GET" && p === "/products") {
      const offset = Number(q.get("offset") ?? 0);
      const limit = Math.min(Number(q.get("limit") ?? 100), 100);
      return ok({ products: PRODUCTS.slice(offset, offset + limit) });
    }
    const company = /^\/companies\/alias\/([^/]+)$/.exec(p);
    if (method === "GET" && company) return decodeURIComponent(company[1]) === COMPANY.alias ? ok({ company: COMPANY }) : no("1", "Company not found");
    if (method === "GET" && p === "/availability") {
      const prod = PRODUCTS.find((x) => x.productCode === q.get("productCode"));
      if (!prod) return no("23", "Product not found");
      const from = q.get("startTimeLocal") ?? "";
      const to = q.get("endTimeLocal") ?? "";
      if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(to)) return no("10", "startTime or startTimeLocal is required");
      const out = [];
      for (let d = dayNumber(from.slice(0, 10)); d <= dayNumber(to.slice(0, 10)); d++) out.push(...sessionsOn(prod, d).filter((s) => s.startTimeLocal >= from && s.startTimeLocal <= to));
      const offset = Number(q.get("offset") ?? 0);
      return ok({ sessions: out.slice(offset, offset + Math.min(Number(q.get("limit") ?? 100), 100)) });
    }
    if (method === "POST" && p === "/bookings/quote") {
      const c = check(body);
      if ("error" in c) return c.error;
      return ok({ booking: { supplierId: 13398, supplierName: supplier.supplierName, customer: body.customer ?? {}, items: [itemOf(c)], totalAmount: c.total, totalCurrency: c.p.currency, totalPaid: 0, totalDue: c.total, payments: [] } });
    }
    if (method === "POST" && p === "/bookings") {
      if (!body?.customer?.firstName) return no("10", "customer is required");
      if (typeof body.resellerReference === "string" && body.resellerReference.length > 30) return no("3", "resellerReference is at most 30 characters");
      const c = check(body);
      if ("error" in c) return c.error;
      const at = isoSeconds(now());
      const b = {
        orderNumber: `R${String(next++).padStart(6, "0")}`, status: c.p.confirmMode === "AUTOCONFIRM" ? "CONFIRMED" : "PENDING_SUPPLIER", supplierId: 13398, supplierName: supplier.supplierName, supplierAlias: supplier.supplierAlias,
        customer: { ...body.customer, name: [body.customer.firstName, body.customer.lastName].filter(Boolean).join(" ") }, items: [itemOf(c)], totalAmount: c.total, totalCurrency: c.p.currency, totalPaid: 0, totalDue: c.total,
        dateCreated: at, dateUpdated: at, ...(c.p.confirmMode === "AUTOCONFIRM" ? { dateConfirmed: at } : {}), comments: body.comments, resellerReference: body.resellerReference, payments: [], source: "API", seats: c.seats,
      };
      bookings.set(b.orderNumber, b);
      return ok({ booking: shown(b) });
    }
    if (method === "GET" && p === "/bookings") {
      const ref = q.get("resellerReference");
      return ok({ bookings: [...bookings.values()].filter((b) => !ref || b.resellerReference === ref).map(shown) });
    }
    const one = /^\/bookings\/([^/]+)$/.exec(p);
    if (one) {
      const b = bookings.get(decodeURIComponent(one[1]));
      if (!b) return no("24", "Order not found");
      if (method === "GET") return ok({ booking: shown(b) });
      if (method === "DELETE") {
        if (b.status === "CANCELLED") return Response.json({ requestStatus: { success: true, warning: { warningMessage: "This order is already cancelled" }, version: "v1" }, booking: shown(b) });
        Object.assign(b, { status: "CANCELLED", dateUpdated: isoSeconds(now()), notified: q.get("sendNotifications") !== "false" });
        return ok({ booking: shown(b) });
      }
    }
    return Response.json({ requestStatus: { success: false, error: { errorCode: "2", errorMessage: "Not found" } } }, { status: 404 });
  }

  const fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    if (!url.startsWith(`${API}/`)) throw new TypeError(`The stand-in for Rezdy was asked for another address: ${u.origin}`);
    const call: Call = { method: init.method, path: u.pathname.slice(new URL(API).pathname.length), query: u.searchParams, key: init.headers.apikey ?? "", ...(init.body ? { body: JSON.parse(init.body) } : {}) };
    calls.push(call);
    if (!keys.has(call.key)) return Response.json({ requestStatus: { success: false, error: { errorCode: "4", errorMessage: "Invalid API key" }, version: "v1" } }, { status: 401 });
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault && !fault.after) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      if (fault.body !== undefined) return Response.json(fault.body, { status: fault.status });
      return fault.status === 406 ? new Response("Too Many Requests", { status: 406 }) : Response.json({ requestStatus: { success: false, error: { errorCode: "31", errorMessage: "Internal error" } } }, { status: fault.status });
    }
    const res = await handle(init.method, call.path, call.query, call.body);
    if (fault?.after) {
      // The call was carried out, and its answer lost on the way back.
      fault.times--;
      throw new TypeError("connection reset");
    }
    return res;
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails; `body` instead of an internal error). `after`: carried out first, then the answer lost. */
  const fail = (status: number, match: (c: Call) => boolean, times = 1, after = false, body?: unknown) => faults.push({ status, times, match, after, body });
  return { fetch, calls, bookings, sold, fail, revoke: (key: string) => keys.delete(key), to: (part: string) => calls.filter((c) => c.path.includes(part)) };
}

/** The key that plays BizPlug's in these tests. */
const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

/** One deployment's two secrets. Instances given the same ones are one deployment. */
export const secrets = (): Env => ({
  ADAPTER_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  CONNECTION_SECRET_KEY: randomBytes(32).toString("base64"),
});

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms), set: (ms: number) => (t = ms) };
}

/** The adapter on the stand-in, and `bizplug` to call it as BizPlug does: every request signed, nothing on the network. */
export function makeApp(opts: { env?: Env; store?: Kv; system?: ReturnType<typeof fakeRezdy>; time?: ReturnType<typeof clock> } = {}) {
  const time = opts.time ?? clock();
  const system = opts.system ?? fakeRezdy({ now: time.now });
  const memory = new MemoryKv(time.now);
  const store = opts.store ?? memory;
  const trusted = createCaller({ baseUrl: BASE, listing: "rezdy", key: bizplugKey, kid: "bizplug-test" });
  const env: Env = { ADAPTER_BASE_URL: BASE, ...secrets(), BIZPLUG_KEYS_JSON: JSON.stringify(trusted.jwks), ...opts.env };
  const made = createAdapter(env, { store, fetch: system.fetch, now: time.now });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  /** Connects a business and answers its connection token. */
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, env, system, store, memory, time, bizplug, stranger, connect };
}
