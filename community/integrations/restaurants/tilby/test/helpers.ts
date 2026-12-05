/**
 * A stand-in for Tilby's API v2, answering with the documented shapes (the OpenAPI blocks of
 * https://developer.tilby.com/reference: sessions/me, items, categories, departments, sales, booking_shifts, bookings,
 * tilby_bookings). It checks what the real one documents as required (a sale's currency, name, open_at, seller and
 * status; a sale item's department, VAT, prices, quantity, type and uuid; a booking's booked_for, duration and status
 * and its customer's uuid and name) and answers 422 otherwise. Nothing here reaches the network.
 */
import { createCaller, MemoryKv, type Env, type Kv } from "../../../kit/src/index.ts";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createTilbyOrders } from "../src/orders.ts";
import { createTilbyTables } from "../src/tables.ts";

export const NOW = Date.parse("2027-03-01T12:00:00Z"); // a Monday, 13:00 in Rome
export const API = "https://api.tilby.com/v2";
export const TOKEN = "tilby-static-token-pizzeria";
export const BASE = "https://adapters.example";

export type Call = { method: string; path: string; query: Record<string, string>; body?: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

const SAMPLE_IMAGE = "https://mediastore.tilby.example/items/101.jpg";

export function fixtures() {
  return {
    session: { id: 38, username: "mario.rossi", first_name: "Mario", last_name: "Rossi", client_id: "bizplug-sandbox", shop: { id: 1330, name: "Pizzeria da Mario", uuid: "478620d3-989a-4ebd-968a-53e45de2fa79" } },
    categories: [
      { id: 1, name: "Pizze", display: true, index: 1, image_url: "https://mediastore.tilby.example/cat/pizze.jpg", variations: [{ id: 50, name: "Impasto", required: false, index: 1, variation_values: [{ id: 501, value: "Classico", price_difference: 0, default_value: true, index: 1 }, { id: 502, value: "Integrale", price_difference: 1, price_difference_type: "value", index: 2 }] }] },
      { id: 2, name: "Bevande", display: true, index: 2 },
      { id: 3, name: "Personale", display: false, index: 3 },
      { id: 4, name: "Vecchia", deleted_at: "2026-01-01T00:00:00Z" },
    ],
    departments: [
      { id: 10, name: "Cucina", vat_id: 2, vat: { id: 2, code: "B", value: 10 } },
      { id: 11, name: "Bevande", vat_id: 1, vat: { id: 1, code: "A", value: 22 } },
      { id: 12, name: "Asporto", vat_id: 2, vat: { id: 2, code: "B", value: 10 } },
    ],
    items: [
      {
        id: 101, name: "Margherita", description: "Pomodoro, <b>mozzarella</b>, basilico.", category_id: 1, on_sale: true, index: 1, sku: "PZ-MARG",
        price1: 8, price2: 7.5, department_id: 10, department2_id: 12, vat_perc: 10,
        images: [{ id: 1, image_url: SAMPLE_IMAGE }, { id: 2, image_url: "http://insecure.example/x.jpg" }, { id: 3, image_url: "https://mediastore.tilby.example/old.jpg", deleted_at: "2026-01-01T00:00:00Z" }],
        allergens: [{ id: 1, name: "Glutine" }, { id: 7, name: "Latte" }],
        variations: [{ id: 60, name: "Aggiunte", required: false, index: 2, variation_values: [{ id: 601, value: "Bufala", price_difference: 2, price_difference_type: "value" }, { id: 602, value: "Senza formaggio", price_difference: -1 }] }],
      },
      {
        id: 102, name: "Diavola", category_id: 1, on_sale: true, index: 2, price1: 9.5, department_id: 10,
        variations: [
          { id: 61, name: "Cottura", required: true, variation_values: [{ id: 611, value: "Normale", price_difference: 0, default_value: true }, { id: 612, value: "Ben cotta", price_difference: 0 }] },
          { id: 62, name: "Porzione", required: false, variation_values: [{ id: 621, value: "Doppia", price_difference: 50, price_difference_type: "perc" }] },
        ],
      },
      { id: 103, name: "Calzone", category_id: 1, on_sale: true, index: 3, price1: 10.33, department_id: 10, variations: [{ id: 63, name: "Extra", variation_values: [{ id: 631, value: "Grande", price_difference: 15, price_difference_type: "perc" }] }] },
      { id: 201, name: "Acqua naturale", category_id: 2, on_sale: true, price1: 1.5, department_id: 11, thumbnail: "https://mediastore.tilby.example/acqua.jpg" },
      { id: 202, name: "Tiramisù al peso", category_id: 1, on_sale: true, price1: 25, request_weighing: true, department_id: 10 },
      { id: 203, name: "Pizza ritirata", category_id: 1, on_sale: true, price1: 7, department_id: 10, deleted_at: "2026-06-01T00:00:00Z" },
      { id: 204, name: "Fuori menu", category_id: 1, on_sale: false, price1: 7, department_id: 10 },
      { id: 205, name: "Pasto staff", category_id: 3, on_sale: true, price1: 5, department_id: 10 },
      { id: 206, name: "Senza reparto", category_id: 2, on_sale: true, price1: 3.333 },
      // A required choice whose every value is a percentage that does not come to whole cents of 10.33.
      { id: 104, name: "Pizza del giorno", category_id: 1, on_sale: true, index: 4, price1: 10.33, department_id: 10, variations: [{ id: 64, name: "Formato", required: true, variation_values: [{ id: 641, value: "Media", price_difference: 15, price_difference_type: "perc" }, { id: 642, value: "Grande", price_difference: 25, price_difference_type: "perc" }] }] },
    ],
    shifts: [
      { id: 1, name: "Pranzo", start_period: "2020-01-01", end_period: "2030-12-31", start_time: "12:00:00", end_time: "14:30:00", weekdays_period: ["Mo", "Tu", "We", "Th", "Fr"], default_duration: 60, online_seats_limit: 20, instore_seats_limit: null },
      // As the docs' own example writes a shift: times in seconds, the weekdays in one text.
      { id: 2, name: "Cena", start_period: "2020-01-01T00:00:00.000Z", end_period: null, start_time: 68400, end_time: 82800, weekdays_period: ["Mo, Tu, We, Th, Fr, Sa, Su"], default_duration: 90, online_seats_limit: 0 },
    ],
  };
}

type Fault = { status: number; times: number; match: (c: Call) => boolean };

/** The stand-in. `state` is what it holds now (sales and bookings it was sent); `calls` every request. */
export function fakeTilby(opts: { now?: () => number } = {}) {
  const f = fixtures();
  const now = opts.now ?? (() => NOW);
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = {
    ...f,
    sales: new Map<number, any>(), // eslint-disable-line @typescript-eslint/no-explicit-any
    bookings: new Map<number, any>([[900, { id: 900, booked_for: "2027-03-02T11:00:00.000Z", duration: 60, people: 16, status: "confirmed", shift_id: 1, customer_id: 5, deleted_at: null }]]), // eslint-disable-line @typescript-eslint/no-explicit-any
    customers: new Map<string, number>(),
    tokens: new Set([TOKEN]),
  };
  let nextSale = 5000;
  let nextBooking = 7000;
  const answer = (status: number, body: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const page = (rows: unknown[], q: Record<string, string>) => {
    if (q.pagination !== "true") return rows;
    const per = Number(q.per_page ?? 1000);
    const p = Number(q.page ?? 0);
    return { page: p, per_page: per, pages: Math.max(1, Math.ceil(rows.length / per)), results: rows.slice(p * per, p * per + per) };
  };
  const unprocessable = (why: string) => answer(422, { error: { message: why } });

  async function handle(method: string, url: URL, body: any): Promise<Response> { // eslint-disable-line @typescript-eslint/no-explicit-any
    const path = url.pathname.replace(/^\/v2/, "");
    const q = Object.fromEntries(url.searchParams);
    if (method === "GET" && path === "/sessions/me") return answer(200, f.session);
    if (method === "GET" && path === "/items") return answer(200, page(f.items.filter((i) => q.on_sale !== "true" || i.on_sale === true), q));
    if (method === "GET" && path === "/categories") return answer(200, page(f.categories, q));
    if (method === "GET" && path === "/departments") return answer(200, page(f.departments, q));
    if (method === "GET" && path === "/booking_shifts") return answer(200, page(f.shifts, q));

    if (method === "POST" && path === "/sales") {
      for (const k of ["currency", "name", "open_at", "seller_id", "seller_name", "status"]) if (body?.[k] === undefined || body?.[k] === null) return unprocessable(`${k} is required`);
      if (!["open", "closed", "stored"].includes(body.status)) return unprocessable("status");
      if (body.order_type && !["normal", "take_away", "delivery"].includes(body.order_type)) return unprocessable("order_type");
      for (const it of body.sale_items ?? []) for (const k of ["final_net_price", "final_price", "price", "quantity", "seller_id", "seller_name", "type", "uuid", "vat_perc", "department_id"]) if (it[k] === undefined || it[k] === null) return unprocessable(`sale_items.${k} is required`);
      const id = nextSale++;
      const sale = { ...body, id, deleted_at: null, created_at: new Date(now()).toISOString(), updated_at: new Date(now()).toISOString(), sale_items: body.sale_items.map((s: object, i: number) => ({ ...s, id: id * 10 + i, sale_id: id })) };
      state.sales.set(id, sale);
      return answer(201, sale);
    }
    if (method === "GET" && path === "/sales") return answer(200, page([...state.sales.values()].filter((s) => !q.external_id || s.external_id === q.external_id), q));
    const sale = /^\/sales\/(\d+)$/.exec(path);
    if (sale) {
      const s = state.sales.get(Number(sale[1]));
      if (!s || (method === "DELETE" && s.deleted_at)) return answer(404, { error: "Sale not found" });
      if (method === "GET") return answer(200, s);
      if (method === "DELETE") {
        s.deleted_at = new Date(now()).toISOString();
        return answer(200, undefined);
      }
    }

    if (method === "GET" && path === "/bookings") {
      const rows = [...state.bookings.values()].filter((b) => (!q.external_id || b.external_id === q.external_id) && (!q.booked_for_since || Date.parse(b.booked_for) >= Date.parse(q.booked_for_since)) && (!q.booked_for_max || Date.parse(b.booked_for) <= Date.parse(q.booked_for_max)));
      return answer(200, page(rows, q));
    }
    if (method === "POST" && path === "/tilby_bookings") {
      for (const k of ["booked_for", "duration", "status"]) if (body?.[k] === undefined || body?.[k] === null) return unprocessable(`${k} is required`);
      const c = body.booking_customer;
      if (!c?.uuid || !(c.company_name || (c.first_name && c.last_name))) return unprocessable("booking_customer needs a uuid and a name");
      if (!state.customers.has(c.uuid)) state.customers.set(c.uuid, 100 + state.customers.size);
      const found = [...state.bookings.values()].find((b) => body.external_id && b.external_id === body.external_id);
      const id = found?.id ?? nextBooking++;
      const { booking_customer: _c, ...rest } = body;
      const b = { ...found, ...rest, id, customer_id: state.customers.get(c.uuid), deleted_at: null, updated_at: new Date(now()).toISOString() };
      state.bookings.set(id, b);
      return answer(200, b);
    }
    const booking = /^\/bookings\/(\d+)$/.exec(path);
    if (booking) {
      const b = state.bookings.get(Number(booking[1]));
      if (!b) return answer(404, { error: "Booking not found" });
      if (method === "GET") return answer(200, b);
      if (method === "PUT") {
        for (const k of ["booked_for", "duration", "status"]) if (body?.[k] === undefined || body?.[k] === null) return unprocessable(`${k} is required`);
        Object.assign(b, body, { id: b.id, updated_at: new Date(now()).toISOString() });
        return answer(200, b);
      }
    }
    return answer(404, { error: "Not found" });
  }

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (url.origin + "/v2" !== API || !url.pathname.startsWith("/v2/")) throw new TypeError(`The stand-in for Tilby was asked for another address: ${url.origin}`);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const call: Call = { method: init.method, path: url.pathname.replace(/^\/v2/, ""), query: Object.fromEntries(url.searchParams), body };
    calls.push(call);
    const auth = /^Bearer (.+)$/.exec(init.headers.authorization ?? "")?.[1];
    if (!auth || !state.tokens.has(auth)) return answer(401, { error: "Unauthorized" });
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      return answer(fault.status, { error: "fault" });
    }
    return handle(init.method, url, body);
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1) => faults.push({ status, times, match });
  return { fetch, state, calls, fail };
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

export const FIELDS = { api_token: TOKEN, pickup_hours: "mon-sat 12:00-14:30 19:00-23:00" };

/** One adapter (`orders`: order/1, `tables`: table/1) against a stand-in Tilby, called as BizPlug calls it. */
export function instance(which: "orders" | "tables", opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; tilby?: ReturnType<typeof fakeTilby> } = {}) {
  const time = opts.time ?? clock();
  const tilby = opts.tilby ?? fakeTilby({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = (which === "orders" ? createTilbyOrders : createTilbyTables)(e, { store, now: time.now, fetch: tilby.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...FIELDS, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, tilby, store, time, bizplug, connect, env: e };
}

export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+39 333 1234567" };
