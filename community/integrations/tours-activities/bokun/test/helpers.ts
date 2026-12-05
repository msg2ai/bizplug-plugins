/**
 * A stand-in for an OCTO supplier API as Bókun serves it (https://docs.octo.travel: Authentication, Headers, Errors,
 * Suppliers, Products, Availability, Bookings; the pricing and content capabilities; the Bókun OCTO guide on
 * https://bokun.dev). It answers with the documented shapes: prices as integers in minor units with
 * `currencyPrecision`, local date-times with their UTC offset, `vacancies`/`capacity`/`status`, a hold
 * (`ON_HOLD`) then a confirm, the client's `uuid` as an idempotency key, `{ error, errorMessage }` errors (400, and
 * 403 for a token it does not know), and a cancel refused past the cancellation cut-off. Pricing and content fields
 * are only answered when `Octo-Capabilities` asks for them. Nothing here reaches the network.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createCaller, MemoryKv, zonedTime, type Env, type Kv } from "../../../kit/src/index.ts";
import { createBokun } from "../src/app.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z"); // a Monday, 13:00 in Rome
export const API = "https://api.bokun.io/octo/v1";
export const TOKEN = "octo-token-amalfi/64572";
export const DUBAI_TOKEN = "octo-token-dunes";
export const BASE = "https://adapters.example";

export type Call = { method: string; path: string; headers: Record<string, string>; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const price = (retail: number, currency = "EUR") => ({ original: retail, retail, net: Math.round(retail * 0.8), currency, currencyPrecision: currency === "JPY" ? 0 : 2 });

/** Two suppliers: an Amalfi boat-tour operator with a museum pass (EUR, Europe/Rome), and a Dubai desert-safari operator (AED, Asia/Dubai). */
export function fixtures() {
  const capri = {
    id: "1201", internalName: "Capri boat tour", reference: "CAP", locale: "en", timeZone: "Europe/Rome", allowFreesale: false, instantConfirmation: true, instantDelivery: true, availabilityRequired: true, availabilityType: "START_TIME",
    defaultCurrency: "EUR", availableCurrencies: ["EUR"], pricingPer: "UNIT",
    title: "Capri boat tour", shortDescription: "A day around Capri.", description: "<p>A day around <b>Capri</b> by gozzo boat.</p>",
    media: [{ src: "https://images.bokun.example/capri.jpg", type: "image/jpeg", rel: "COVER" }, { src: "http://insecure.example/x.jpg", type: "image/jpeg", rel: "GALLERY" }, { src: "https://images.bokun.example/logo.png", type: "image/png", rel: "LOGO" }],
    locations: [{ title: "Amalfi harbour, Molo Pennello", types: ["START"], place: { latitude: 40.6333, longitude: 14.6029, postalAddress: { streetAddress: "Molo Pennello", addressLocality: "Amalfi", postalCode: "84011", addressCountry: "IT" } } }],
    durationMinutesFrom: 480, durationMinutesTo: null,
    options: [{
      id: "DEFAULT", default: true, internalName: "Shared tour", title: "Shared tour", availabilityLocalStartTimes: ["09:30", "14:00"],
      cancellationCutoff: "24 hours", cancellationCutoffAmount: 24, cancellationCutoffUnit: "hour", requiredContactFields: ["firstName", "lastName", "emailAddress"],
      restrictions: { minUnits: 1, maxUnits: 12 },
      units: [
        { id: "adult", internalName: "Adult", title: "Adult", type: "ADULT", restrictions: { minAge: 18, maxAge: 99, minQuantity: null, maxQuantity: null }, pricingFrom: [price(9500)] },
        { id: "child", internalName: "Child", title: "Child", type: "CHILD", restrictions: { minAge: 4, maxAge: 17, minQuantity: null, maxQuantity: 6 }, pricingFrom: [price(5000)] },
      ],
    }],
  };
  const museum = {
    id: "1400", internalName: "Paper museum", timeZone: "Europe/Rome", instantConfirmation: false, availabilityType: "OPENING_HOURS", defaultCurrency: "EUR", pricingPer: "UNIT",
    title: "Amalfi paper museum", description: "Six centuries of paper making.", durationMinutesFrom: 60,
    media: [], locations: [],
    options: [
      { id: "STD", default: true, title: "Standard entry", cancellationCutoffAmount: 9999, cancellationCutoffUnit: "day", restrictions: { minUnits: 1, maxUnits: 20 }, units: [{ id: "adult", title: "Adult", type: "ADULT", pricingFrom: [price(700)] }, { id: "student", type: "STUDENT", pricingFrom: [price(450)] }] },
      { id: "GUIDED", title: "Guided visit", cancellationCutoffAmount: 2, cancellationCutoffUnit: "day", restrictions: { minUnits: 2, maxUnits: 20 }, units: [{ id: "adult", title: "Adult", type: "ADULT", pricingFrom: [price(1200)] }] },
    ],
  };
  const dollars = { id: "1500", internalName: "US charter", timeZone: "Europe/Rome", availabilityType: "START_TIME", defaultCurrency: "USD", title: "Charter", options: [{ id: "DEFAULT", units: [{ id: "adult", type: "ADULT", pricingFrom: [price(100000, "USD")] }] }] };
  const safari = {
    id: "77", internalName: "Desert safari", timeZone: "Asia/Dubai", instantConfirmation: true, availabilityType: "START_TIME", defaultCurrency: "AED", pricingPer: "UNIT", title: "Evening desert safari", durationMinutesFrom: 360,
    options: [{ id: "DEFAULT", availabilityLocalStartTimes: ["15:30"], cancellationCutoffAmount: 1, cancellationCutoffUnit: "day", restrictions: { minUnits: 1, maxUnits: 8 }, units: [{ id: "adult", title: "Adult", type: "ADULT", pricingFrom: [price(25000, "AED")] }] }],
  };
  return {
    accounts: {
      [TOKEN]: { supplier: { id: "64572", name: "Amalfi Boat Tours", endpoint: API, contact: { website: "https://amalfiboats.example", email: "info@amalfiboats.example", telephone: "+39089000000", address: "Molo Pennello, Amalfi" } }, products: [capri, museum, dollars] },
      [DUBAI_TOKEN]: { supplier: { id: "901", name: "Dunes Safari", endpoint: API, contact: { website: null, email: null, telephone: null, address: null } }, products: [safari] },
    } as Record<string, { supplier: any; products: any[] }>, // eslint-disable-line @typescript-eslint/no-explicit-any
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean; after?: boolean };
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** A local date-time with its offset, as OCTO writes one: 2027-05-12T09:30:00+02:00. */
function localWithOffset(ms: number, timeZone: string, date: string, time: string): string {
  const offset = Math.round((zonedTime(date, time, "UTC") - ms) / 60_000);
  const sign = offset < 0 ? "-" : "+";
  const a = Math.abs(offset);
  return `${date}T${time}:00${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

/** The stand-in. `state.bookings` holds what it was sent; `calls` every request; `fail` makes the next matching calls fail. */
export function fakeOcto(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const capacity = new Map<string, number>([["1201:DEFAULT", 12], ["1400:STD", 50], ["1400:GUIDED", 15], ["77:DEFAULT", 8]]);
  /** Places already sold elsewhere, by availability id. */
  const sold = new Map<string, number>([["2027-03-05T14:00:00+01:00", 12], ["2027-03-06T09:30:00+01:00", 10]]);
  const bookings = new Map<string, any>(); // eslint-disable-line @typescript-eslint/no-explicit-any
  let ref = 1000;
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const error = (code: string, message: string, extra: Record<string, unknown> = {}) => answer(code === "UNAUTHORIZED" ? 403 : 400, { error: code, errorMessage: message, ...extra });
  const taken = (availabilityId: string) => (sold.get(availabilityId) ?? 0) + [...bookings.values()].filter((b) => b.availabilityId === availabilityId && (b.status === "CONFIRMED" || b.status === "PENDING" || (b.status === "ON_HOLD" && Date.parse(b.utcExpiresAt) > now()))).reduce((n, b) => n + b.unitItems.length, 0);

  /** Every availability of an option from one local date to another. */
  function availabilities(p: any, o: any, from: string, to: string, units: { id: string; quantity: number }[] | undefined, pricing: boolean) { // eslint-disable-line @typescript-eslint/no-explicit-any
    const out = [];
    for (let d = Date.parse(`${from}T00:00:00Z`); d <= Date.parse(`${to}T00:00:00Z`); d += DAY) {
      const date = new Date(d).toISOString().slice(0, 10);
      const monday = new Date(d).getUTCDay() === 1;
      const times = p.availabilityType === "OPENING_HOURS" ? ["00:00"] : o.availabilityLocalStartTimes;
      for (const time of times) {
        const start = zonedTime(date, time, p.timeZone);
        const id = localWithOffset(start, p.timeZone, date, time);
        const cap = capacity.get(`${p.id}:${o.id}`) ?? 10;
        const vacancies = Math.max(0, cap - taken(id));
        const closed = p.availabilityType === "OPENING_HOURS" && monday;
        const status = closed ? "CLOSED" : vacancies === 0 ? "SOLD_OUT" : vacancies < cap / 2 ? "LIMITED" : "AVAILABLE";
        const a: Record<string, unknown> = {
          id, localDateTimeStart: id, localDateTimeEnd: id, allDay: p.availabilityType === "OPENING_HOURS", available: status === "AVAILABLE" || status === "LIMITED",
          status, vacancies: closed ? 0 : vacancies, capacity: cap, maxUnits: o.restrictions?.maxUnits ?? null, utcCutoffAt: iso(start - 2 * 3600_000),
          openingHours: p.availabilityType === "OPENING_HOURS" ? [{ from: "09:00", to: "18:00" }] : [],
        };
        if (pricing) {
          // August is high season: every unit 20% dearer.
          const season = date.slice(5, 7) === "08" ? 1.2 : 1;
          const unitPrice = (u: any) => ({ ...price(Math.round(u.pricingFrom[0].retail * season), u.pricingFrom[0].currency), unitId: u.id }); // eslint-disable-line @typescript-eslint/no-explicit-any
          a.unitPricing = o.units.map(unitPrice);
          if (units?.length) {
            const total = units.reduce((n, x) => n + unitPrice(o.units.find((u: { id: string }) => u.id === x.id)).retail * x.quantity, 0);
            a.pricing = { ...price(total, p.defaultCurrency), includedTaxes: p.defaultCurrency === "EUR" ? [{ name: "IVA 10%", retail: Math.round(total / 11), net: null }] : [] };
          }
        }
        out.push(a);
      }
    }
    return out;
  }

  const strip = (p: any, content: boolean, pricing: boolean) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const { title, shortDescription, description, media, locations, durationMinutesFrom, durationMinutesTo, defaultCurrency, availableCurrencies, pricingPer, ...core } = p;
    const options = p.options.map((o: any) => ({ ...o, ...(content ? {} : { title: undefined }), units: o.units.map((u: any) => { const { pricingFrom, title: t, ...rest } = u; return { ...rest, ...(content ? { title: t } : {}), ...(pricing ? { pricingFrom } : {}) }; }) })); // eslint-disable-line @typescript-eslint/no-explicit-any
    return { ...core, options, ...(content ? { title, shortDescription, description, media, locations, durationMinutesFrom, durationMinutesTo } : {}), ...(pricing ? { defaultCurrency, availableCurrencies, pricingPer } : {}) };
  };

  function view(b: any) { // eslint-disable-line @typescript-eslint/no-explicit-any
    const start = Date.parse(b.availabilityId);
    const cutoff = (b.cutoffHours ?? 0) * 3600_000;
    const cancellable = (b.status === "CONFIRMED" || b.status === "PENDING" || b.status === "ON_HOLD") && start - cutoff > now();
    const { cutoffHours: _c, ...rest } = b;
    return { ...rest, cancellable, availability: { id: b.availabilityId, localDateTimeStart: b.availabilityId } };
  }

  async function handle(method: string, path: string, body: any, account: { supplier: any; products: any[] }, caps: string): Promise<Response> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const pricing = /(^|,)\s*(octo\/)?pricing/.test(caps);
    const content = /(^|,)\s*(octo\/)?content/.test(caps);
    const product = (id: unknown) => account.products.find((p) => p.id === id);
    if (method === "GET" && path === "/supplier") return answer(200, account.supplier);
    if (method === "GET" && path === "/products") return answer(200, account.products.map((p) => strip(p, content, pricing)));
    if (method === "POST" && path === "/availability") {
      const p = product(body?.productId);
      if (!p) return error("INVALID_PRODUCT_ID", "The product id was invalid", { productId: body?.productId ?? null });
      const o = p.options.find((x: { id: string }) => x.id === body.optionId);
      if (!o) return error("INVALID_OPTION_ID", "The option id was invalid", { optionId: body.optionId ?? null });
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.localDateStart ?? "") || !/^\d{4}-\d{2}-\d{2}$/.test(body.localDateEnd ?? "")) return error("BAD_REQUEST", "localDateStart and localDateEnd are required");
      for (const u of body.units ?? []) if (!o.units.some((x: { id: string }) => x.id === u.id)) return error("INVALID_UNIT_ID", "The unit id was invalid", { unitId: u.id });
      return answer(200, availabilities(p, o, body.localDateStart, body.localDateEnd, body.units, pricing));
    }
    if (method === "POST" && path === "/bookings") {
      if (typeof body?.uuid !== "string") return error("BAD_REQUEST", "uuid is required");
      // The uuid is an idempotency key: the same uuid answers the booking it made.
      if (bookings.has(body.uuid)) return answer(200, view(bookings.get(body.uuid)));
      const p = product(body.productId);
      if (!p) return error("INVALID_PRODUCT_ID", "The product id was invalid", { productId: body.productId ?? null });
      const o = p.options.find((x: { id: string }) => x.id === body.optionId);
      if (!o) return error("INVALID_OPTION_ID", "The option id was invalid", { optionId: body.optionId ?? null });
      const day = String(body.availabilityId ?? "").slice(0, 10);
      const a = /^\d{4}-\d{2}-\d{2}$/.test(day) ? availabilities(p, o, day, day, undefined, false).find((x) => x.id === body.availabilityId) : undefined;
      if (!a) return error("INVALID_AVAILABILITY_ID", "The availability id was invalid", { availabilityId: body.availabilityId ?? null });
      const items = Array.isArray(body.unitItems) ? body.unitItems : [];
      if (!items.length) return error("BAD_REQUEST", "unitItems is required");
      for (const u of items) if (!o.units.some((x: { id: string }) => x.id === u.unitId)) return error("INVALID_UNIT_ID", "The unit id was invalid", { unitId: u.unitId });
      if (!a.available || (a.vacancies as number) < items.length) return error("UNPROCESSABLE_ENTITY", "There is not enough availability");
      const season = day.slice(5, 7) === "08" ? 1.2 : 1;
      const total = items.reduce((n: number, it: { unitId: string }) => n + Math.round(o.units.find((u: { id: string }) => u.id === it.unitId).pricingFrom[0].retail * season), 0);
      const b = {
        id: `bk-${bookings.size + 1}`, uuid: body.uuid, testMode: false, resellerReference: null, supplierReference: null, status: "ON_HOLD", utcCreatedAt: iso(now()), utcUpdatedAt: iso(now()), utcExpiresAt: iso(now() + (body.expirationMinutes ?? 30) * 60_000), utcRedeemedAt: null, utcConfirmedAt: null,
        productId: p.id, optionId: o.id, availabilityId: a.id, contact: null, notes: body.notes ?? null, deliveryMethods: ["VOUCHER"], voucher: null, cancellation: null,
        unitItems: items.map((it: { unitId: string }, i: number) => ({ uuid: `${body.uuid}-${i}`, unitId: it.unitId })), pricing: price(total, p.defaultCurrency),
        cutoffHours: (o.cancellationCutoffAmount ?? 0) * ({ minute: 1 / 60, hour: 1, day: 24 } as Record<string, number>)[o.cancellationCutoffUnit ?? "hour"],
        instant: p.instantConfirmation !== false,
      };
      bookings.set(body.uuid, b);
      const { instant: _i, ...shown } = view(b);
      return answer(200, shown);
    }
    const one = /^\/bookings\/([^/]+)(\/confirm|\/cancel)?$/.exec(path);
    if (one) {
      const b = bookings.get(decodeURIComponent(one[1]));
      if (!b) return error("INVALID_BOOKING_UUID", "The booking uuid was invalid", { uuid: one[1] });
      if (b.status === "ON_HOLD" && Date.parse(b.utcExpiresAt) <= now()) b.status = "EXPIRED";
      const shown = () => { const { instant: _i, ...v } = view(b); return answer(200, v); };
      if (method === "GET" && !one[2]) return shown();
      if (method === "POST" && one[2] === "/confirm") {
        if (b.status === "EXPIRED") return error("INVALID_BOOKING_UUID", "The booking has expired", { uuid: b.uuid });
        if (b.status !== "ON_HOLD") return shown();
        const c = body?.contact;
        if (!c || !(c.fullName || (c.firstName && c.lastName)) || !c.emailAddress) return error("BAD_REQUEST", "contact is required");
        // Bókun keeps a first and a last name: the full name is split at its last space.
        const full = String(c.fullName ?? `${c.firstName} ${c.lastName}`);
        const at = full.lastIndexOf(" ");
        Object.assign(b, { status: b.instant ? "CONFIRMED" : "PENDING", contact: { ...c, firstName: at > 0 ? full.slice(0, at) : full, lastName: at > 0 ? full.slice(at + 1) : "" }, resellerReference: body.resellerReference ?? null, emailReceipt: body.emailReceipt ?? false, supplierReference: `CAP-T${ref++}`, utcConfirmedAt: iso(now()), utcUpdatedAt: iso(now()) });
        return shown();
      }
      if (method === "POST" && one[2] === "/cancel") {
        if (b.status === "CANCELLED") return shown();
        if (!view(b).cancellable && !body?.force) return error("BAD_REQUEST", "This booking cannot be cancelled");
        Object.assign(b, { status: "CANCELLED", cancellation: { refund: "FULL", reason: body?.reason ?? null, utcCancelledAt: iso(now()) }, utcUpdatedAt: iso(now()) });
        return shown();
      }
    }
    return answer(404, { error: "BAD_REQUEST", errorMessage: "Not found" });
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (!u.startsWith(`${API}/`)) throw new TypeError(`The stand-in for Bókun was asked for another address: ${url.origin}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call: Call = { method: init.method, path: url.pathname.slice(new URL(API).pathname.length), headers: init.headers, body };
    calls.push(call);
    const token = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    const account = token ? f.accounts[token] : undefined;
    if (!account) return error("UNAUTHORIZED", "The API key was invalid");
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault && !fault.after) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      return answer(fault.status, { error: "INTERNAL_SERVER_ERROR", errorMessage: "fault" });
    }
    const res = await handle(init.method, call.path, body, account, init.headers["octo-capabilities"] ?? "");
    if (fault?.after) {
      // The call was carried out, and its answer lost on the way back.
      fault.times--;
      throw new TypeError("connection reset");
    }
    return res;
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails). `after`: carried out first, then the answer lost. */
  const fail = (status: number, match: (c: Call) => boolean, times = 1, after = false) => faults.push({ status, times, match, after });
  return { fetch, state: { bookings, sold, capacity, accounts: f.accounts }, calls, fail };
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;
export const strangerKey = generateKeyPairSync("ed25519").privateKey;

/** A clock tests move by hand. */
export function clock(start = NOW) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms), set: (ms: number) => (t = ms) };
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

export const FIELDS = { octo_token: TOKEN };

/** The adapter against a stand-in Bókun, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; octo?: ReturnType<typeof fakeOcto> } = {}) {
  const time = opts.time ?? clock();
  const octo = opts.octo ?? fakeOcto({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createBokun(e, { store, now: time.now, fetch: octo.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const stranger = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: strangerKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, octo, store, time, bizplug, stranger, connect, env: e };
}

export const CUSTOMER = { name: "Ana Maria Silva", email: "ana@example.com", phone: "+39 333 1234567" };
/** Two adults and a child on the 09:30 Capri tour of Friday 5 March 2027 (08:30 UTC). */
export const CAPRI = { product: "1201:DEFAULT", date: "2027-03-05", start: "2027-03-05T08:30:00Z", tickets: [{ category: "adult", quantity: 2 }, { category: "child", quantity: 1 }] };
