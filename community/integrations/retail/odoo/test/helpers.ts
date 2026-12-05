/**
 * A stand-in for Odoo, answering as its External API documentation says
 * (https://www.odoo.com/documentation/19.0/developer/reference/external_api.html, and 18.0 for /jsonrpc): two servers,
 *
 *   https://linen.odoo.example      Odoo 19: POST /json/2/<model>/<method>, `Authorization: bearer <key>`, named
 *                                   arguments in the body, 200 with the return value, 401 for a key it does not take,
 *                                   4xx with { name, message, arguments, context, debug } for an error
 *   https://erp17.linen.example     Odoo 17: no /json/2 (404); POST /jsonrpc with common.authenticate and
 *                                   object.execute_kw(db, uid, key, model, method, args, kwargs)
 *
 * behind them one small set of records (products, variants' attribute values, taxes, a company, contacts, sales
 * orders) with the field names of Odoo's models, and the methods the adapter calls: context_get, read, search_read,
 * search_count, create, unlink, action_cancel. A sales order's totals are worked out as Odoo does for percentage
 * taxes, rounded per line. Nothing here reaches the network.
 */
import { createCaller, MemoryKv, type Env, type Kv } from "../../../kit/src/index.ts";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { createOdooOrders } from "../src/orders.ts";

export const NOW = Date.parse("2027-03-01T09:00:00Z"); // a Monday, 10:00 in Rome
export const JSON2 = "https://linen.odoo.example";
export const RPC = "https://erp17.linen.example";
export const DB = "linen";
export const LOGIN = "admin@linen.example";
export const KEY = "0123456789abcdef0123456789abcdef01234567";
export const BASE = "https://adapters.example";

export type Call = { host: string; model: string; method: string; params: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Rec = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export function fixtures() {
  const tmpl = (id: number, name: string) => [id, name];
  const cat = (id: number, name: string) => [id, `All / ${name}`];
  const product = (id: number, t: number, name: string, price: number, over: Rec = {}): Rec => ({
    id, name, display_name: name, product_tmpl_id: tmpl(t, name), lst_price: price, default_code: false, categ_id: cat(5, "Jackets"), taxes_id: [1], description_sale: false,
    product_template_variant_value_ids: [], sale_ok: true, active: true, company_id: false, ...over,
  });
  return {
    users: [{ id: 2, name: "Mitchell Admin", login: LOGIN, tz: "Europe/Rome", company_id: [1, "Linen & Co"] }] as Rec[],
    companies: [{ id: 1, name: "Linen & Co", currency_id: [1, "EUR"], street: "Via Roma 1", street2: false, city: "Milano", zip: "20121", country_id: [109, "Italy"], phone: "+39 02 1234567", website: "https://linen.example", tax_calculation_rounding_method: "round_per_line" }] as Rec[],
    countries: [{ id: 109, code: "IT" }] as Rec[],
    currencies: [{ id: 1, name: "EUR", decimal_places: 2 }, { id: 2, name: "USD", decimal_places: 2 }, { id: 3, name: "KWD", decimal_places: 3 }] as Rec[],
    taxes: [
      { id: 1, name: "22%", amount_type: "percent", amount: 22, price_include: true, include_base_amount: false, company_id: [1, "Linen & Co"] },
      { id: 2, name: "10%", amount_type: "percent", amount: 10, price_include: true, include_base_amount: false, company_id: [1, "Linen & Co"] },
      { id: 3, name: "Other company 21%", amount_type: "percent", amount: 21, price_include: false, include_base_amount: false, company_id: [9, "Other"] },
    ] as Rec[],
    values: [
      { id: 11, name: "Black", attribute_id: [1, "Colour"] },
      { id: 12, name: "Navy", attribute_id: [1, "Colour"] },
      { id: 13, name: "M", attribute_id: [2, "Size"] },
      { id: 14, name: "L", attribute_id: [2, "Size"] },
    ] as Rec[],
    products: [
      product(201, 20, "Linen blazer", 129, { display_name: "Linen blazer (Black, M)", product_template_variant_value_ids: [11, 13], default_code: "LB-BLK-M", description_sale: "Unlined, washed linen." }),
      product(202, 20, "Linen blazer", 139, { display_name: "Linen blazer (Black, L)", product_template_variant_value_ids: [11, 14], default_code: "LB-BLK-L", description_sale: "Unlined, washed linen." }),
      product(203, 20, "Linen blazer", 129, { display_name: "Linen blazer (Navy, M)", product_template_variant_value_ids: [12, 13], description_sale: "Unlined, washed linen." }),
      product(210, 21, "Canvas tote", 24.5, { categ_id: cat(6, "Bags"), taxes_id: [1, 3] }),
      product(220, 22, "Odd price", 10.005, { categ_id: cat(6, "Bags") }),
      product(230, 23, "Gift wrapping service", 2, { sale_ok: false }),
      product(240, 24, "Old season scarf", 15, { active: false }),
      product(250, 25, "Sourdough loaf", 3.2, { categ_id: cat(7, "Bakery"), taxes_id: [2] }),
    ] as Rec[],
  };
}

const halfUp = (num: number, den: number) => Math.floor((2 * num + den) / (2 * den));

type Fault = { status: number; times: number; match: (c: Call) => boolean; body?: unknown };

/** The stand-in. `state` is what it holds now; `calls` every model method it was asked. */
export function fakeOdoo(opts: { now?: () => number } = {}) {
  const now = opts.now ?? (() => NOW);
  const f = fixtures();
  const calls: Call[] = [];
  const faults: Fault[] = [];
  const state = { ...f, partners: [] as Rec[], orders: [] as Rec[], keys: new Set([KEY]), inventory: false, pricelist: false, extraTax: 0 };
  let nextPartner = 100;
  let nextOrder = 1;
  const stamp = () => new Date(now()).toISOString().slice(0, 19).replace("T", " ");

  const tables = (): Record<string, Rec[]> => ({
    "res.users": state.users, "res.company": state.companies, "res.country": state.countries, "res.currency": state.currencies, "account.tax": state.taxes,
    "product.template.attribute.value": state.values, "product.product": state.products, "res.partner": state.partners, "sale.order": state.orders,
  });
  const ORDER_FIELDS_KNOWN = new Set(["id", "name", "state", "amount_total", "amount_untaxed", "amount_tax", "currency_id", "client_order_ref", "write_date", "partner_id", "order_line", "commitment_date", "origin", "company_id", "delivery_status"]);
  const value = (r: Rec, field: string) => (Array.isArray(r[field]) && r[field].length === 2 && typeof r[field][1] === "string" ? r[field][0] : r[field]);

  function matches(r: Rec, domain: unknown[]): boolean {
    const stack: boolean[] = [];
    for (let i = domain.length - 1; i >= 0; i--) {
      const t = domain[i];
      if (t === "|" || t === "&") {
        const [x, y] = [stack.pop()!, stack.pop()!];
        stack.push(t === "|" ? x || y : x && y);
      }
      else {
        const [field, op, v] = t as [string, string, any]; // eslint-disable-line @typescript-eslint/no-explicit-any
        const x = value(r, field);
        let ok: boolean;
        if (op === "=") ok = (x ?? false) === v;
        else if (op === "in") ok = (v as unknown[]).includes(x);
        else if (op === "child_of") ok = x === v;
        else if (op === "ilike") ok = String(x || "").toLowerCase().includes(String(v).toLowerCase());
        else if (op === "=ilike") ok = String(x || "").toLowerCase() === String(v).toLowerCase();
        else throw Object.assign(new Error(`Invalid leaf ${op}`), { status: 422 });
        stack.push(ok);
      }
    }
    return stack.every(Boolean);
  }
  const pick = (model: string, r: Rec, fields?: string[]) => {
    if (model === "sale.order") for (const fl of fields ?? []) if (!ORDER_FIELDS_KNOWN.has(fl) || (fl === "delivery_status" && !state.inventory)) throw Object.assign(new Error(`Invalid field '${fl}' on model 'sale.order'`), { status: 422, name: "ValueError" });
    return fields ? Object.fromEntries(fields.map((k) => [k, r[k] ?? false])) : { ...r };
  };

  /** A sales order's totals, as Odoo works out percentage taxes rounded per line. */
  function totals(order: Rec) {
    let untaxed = 0;
    let tax = 0;
    for (const [, , l] of order.order_line as [number, number, Rec][]) {
      if (l.display_type) continue;
      const p = state.products.find((x) => x.id === l.product_id)!;
      const line = Math.round(l.price_unit * 100) * l.product_uom_qty;
      const taxes = (p.taxes_id as number[]).map((id) => state.taxes.find((t) => t.id === id)!).filter((t) => t.company_id[0] === order.company_id);
      const incl = taxes.filter((t) => t.price_include);
      const sumIncl = incl.reduce((s, t) => s + t.amount, 0);
      const base = incl.length ? Math.round((line * 100) / (100 + sumIncl)) : line;
      untaxed += base;
      tax += incl.length ? line - base : taxes.reduce((s, t) => s + halfUp(line * t.amount, 100), 0);
    }
    tax += state.extraTax ?? 0;
    return { amount_untaxed: untaxed / 100, amount_tax: tax / 100, amount_total: (untaxed + tax) / 100 };
  }

  function method(model: string, name: string, p: Rec): unknown {
    const table = tables()[model];
    if (!table) throw Object.assign(new Error(`Object ${model} doesn't exist`), { status: 404, name: "werkzeug.exceptions.NotFound" });
    switch (name) {
      case "context_get":
        return { lang: "en_US", tz: state.users[0].tz, uid: state.users[0].id };
      case "read":
        return (p.ids as number[]).map((id) => table.find((r) => r.id === id)).filter(Boolean).map((r) => pick(model, r!, p.fields));
      case "search_read": {
        let rows = table.filter((r) => matches(r, p.domain ?? []));
        if (p.order === "name, id") rows = [...rows].sort((a, b) => String(a.name).localeCompare(String(b.name)) || a.id - b.id);
        return rows.slice(p.offset ?? 0, (p.offset ?? 0) + (p.limit ?? 1e9)).map((r) => pick(model, r, p.fields));
      }
      case "search_count":
        return table.filter((r) => matches(r, p.domain ?? [])).length;
      case "create": {
        const vals: Rec[] = p.vals_list;
        if (model === "res.partner") return vals.map((v) => (state.partners.push({ id: nextPartner, ...v }), nextPartner++));
        if (model !== "sale.order") throw Object.assign(new Error("not here"), { status: 422 });
        return vals.map((v) => {
          if (!state.partners.some((x) => x.id === v.partner_id)) throw Object.assign(new Error("Record does not exist or has been deleted."), { status: 422, name: "odoo.exceptions.MissingError" });
          for (const [, , l] of v.order_line) {
            if (l.display_type) continue;
            const prod = state.products.find((x) => x.id === l.product_id);
            if (!prod || !prod.sale_ok) throw Object.assign(new Error("Product cannot be sold"), { status: 422, name: "odoo.exceptions.UserError" });
          }
          const id = nextOrder++;
          // `price_unit` given is kept, unless the stand-in is told to apply a pricelist instead.
          const order_line = v.order_line.map(([a, b, l]: [number, number, Rec]) => [a, b, l.display_type ? l : { ...l, price_unit: state.pricelist ? state.products.find((x) => x.id === l.product_id)!.lst_price : l.price_unit }]);
          const o = { id, name: `S${String(id).padStart(5, "0")}`, state: "draft", currency_id: [1, "EUR"], write_date: stamp(), ...v, order_line, company_id: v.company_id };
          Object.assign(o, totals(o));
          state.orders.push(o);
          return id;
        });
      }
      case "unlink":
        for (const id of p.ids) {
          const o = table.find((r) => r.id === id);
          if (o && model === "sale.order" && !["draft", "cancel"].includes(o.state)) throw Object.assign(new Error("You can not delete a sent quotation or a confirmed sales order."), { status: 422, name: "odoo.exceptions.UserError" });
        }
        for (const id of p.ids) table.splice(table.findIndex((r) => r.id === id) >>> 0, table.some((r) => r.id === id) ? 1 : 0);
        return true;
      case "action_cancel":
        for (const id of p.ids) {
          const o = table.find((r) => r.id === id);
          if (o) Object.assign(o, { state: "cancel", write_date: stamp() });
        }
        return true;
    }
    throw Object.assign(new Error(`The method '${name}' does not exist on the model '${model}'`), { status: 404, name: "werkzeug.exceptions.NotFound" });
  }

  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const run = (call: Call): { ok: true; result: unknown } | { ok: false; status: number; name: string; message: string } => {
    calls.push(call);
    const fault = faults.find((x) => x.times > 0 && x.match(call));
    if (fault) {
      fault.times--;
      if (fault.status === 0) throw new TypeError("network down");
      return { ok: false, status: fault.status, name: String((fault.body as Rec)?.name ?? "odoo.exceptions.UserError"), message: String((fault.body as Rec)?.message ?? "fault") };
    }
    try {
      return { ok: true, result: method(call.model, call.method, call.params) };
    } catch (e) {
      const err = e as Error & { status?: number; name?: string };
      return { ok: false, status: err.status ?? 500, name: err.name && err.name !== "Error" ? err.name : "odoo.exceptions.UserError", message: err.message };
    }
  };

  const fetch = async (u: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
    const url = new URL(u);
    if (url.origin !== JSON2 && url.origin !== RPC) throw new TypeError(`The stand-in for Odoo was asked for another address: ${url.origin}`);
    const body = JSON.parse(init.body ?? "{}");
    const json2 = /^\/json\/2\/([a-z_.]+)\/([a-z_]+)$/.exec(url.pathname);
    if (json2 && init.method === "POST") {
      if (url.origin === RPC) return new Response("<html>404 Not Found</html>", { status: 404, headers: { "content-type": "text/html" } });
      const auth = /^bearer (.+)$/i.exec(init.headers.authorization ?? "")?.[1];
      if (!auth || !state.keys.has(auth)) return answer(401, { name: "werkzeug.exceptions.Unauthorized", message: "Invalid apikey", arguments: [], context: {}, debug: "" });
      const { ...params } = body;
      const r = run({ host: url.origin, model: json2[1], method: json2[2], params });
      return r.ok ? answer(200, r.result) : answer(r.status, { name: r.name, message: r.message, arguments: [r.message], context: {}, debug: "Traceback (stand-in)" });
    }
    if (url.pathname === "/jsonrpc" && init.method === "POST" && url.origin === RPC) {
      const { service, method: m, args } = body.params ?? {};
      const fail = (name: string, message: string) => answer(200, { jsonrpc: "2.0", id: body.id, error: { code: 200, message: "Odoo Server Error", data: { name, message, arguments: [message], debug: "" } } });
      if (service === "common" && m === "authenticate") {
        const [db, login, key] = args;
        calls.push({ host: url.origin, model: "common", method: "authenticate", params: {} });
        return answer(200, { jsonrpc: "2.0", id: body.id, result: db === DB && login === LOGIN && state.keys.has(key) ? state.users[0].id : false });
      }
      if (service === "object" && m === "execute_kw") {
        const [db, uid, key, model, meth, posArgs, kwargs] = args;
        if (db !== DB || uid !== state.users[0].id || !state.keys.has(key)) return fail("odoo.exceptions.AccessDenied", "Access Denied");
        const params = { ...(posArgs?.length ? { ids: posArgs[0] } : {}), ...(kwargs ?? {}) };
        const r = run({ host: url.origin, model, method: meth, params });
        return r.ok ? answer(200, { jsonrpc: "2.0", id: body.id, result: r.result }) : fail(r.name, r.message);
      }
      return fail("KeyError", "unknown service");
    }
    return answer(404, { name: "werkzeug.exceptions.NotFound", message: "Not Found" });
  };
  /** The next `times` calls that `match` answer `status` (0: the connection fails). */
  const fail = (status: number, match: (c: Call) => boolean, times = 1, body?: unknown) => void faults.push({ status, times, match, body });
  return { fetch, state, calls, fail };
}

const bizplugKey = generateKeyPairSync("ed25519").privateKey;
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
    ...over,
  };
}

export const FIELDS = { odoo_url: "linen.odoo.example", api_key: KEY, pickup_hours: "mon-sat 09:00-19:00", lead_minutes: "30" };
export const RPC_FIELDS = { odoo_url: RPC, database: DB, login: LOGIN, api_key: KEY };

/** The adapter against a stand-in Odoo, called as BizPlug calls it. */
export function instance(opts: { env?: Env; store?: Kv; time?: ReturnType<typeof clock>; odoo?: ReturnType<typeof fakeOdoo> } = {}) {
  const time = opts.time ?? clock();
  const odoo = opts.odoo ?? fakeOdoo({ now: time.now });
  const store = opts.store ?? new MemoryKv(time.now);
  const e = env(opts.env);
  const made = createOdooOrders(e, { store, now: time.now, fetch: odoo.fetch as never });
  const bizplug = createCaller({ baseUrl: BASE, listing: made.cfg.listingId, key: bizplugKey, kid: "bizplug-test", handle: made.handle, now: time.now });
  const connect = async (fields: Record<string, string> = {}, base: Record<string, string> = FIELDS) => {
    const r = await bizplug.call("POST", "/v1/connect", { body: { fields: { ...base, ...fields } } });
    if (r.status !== 200) throw new Error(`connect answered ${r.status}: ${r.text}`);
    return r.json.connection_token as string;
  };
  return { ...made, odoo, store, time, bizplug, connect, env: e };
}

export const CUSTOMER = { name: "Ana Silva", email: "ana@example.com", phone: "+39 333 1234567" };
