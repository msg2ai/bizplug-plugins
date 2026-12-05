/**
 * Odoo's External API (https://www.odoo.com/documentation/19.0/developer/reference/external_api.html), one client per
 * connection. Two ways in, the same model methods behind both:
 *
 *   json2     Odoo 19 and later (Odoo Online today): POST <url>/json/2/<model>/<method>, `Authorization: bearer <API
 *             key>`, `X-Odoo-Database` when the server hosts several databases. The body names the method's
 *             arguments (`ids`, `context`, `domain`, `fields`...; positional arguments are not supported). 200 answers
 *             the method's return value; an error is a 4xx or 5xx with `{ name, message, arguments, context, debug }`
 *             (401 for a key Odoo does not take).
 *   jsonrpc   Odoo 17 and 18, self-hosted or on odoo.sh: POST <url>/jsonrpc, `common.authenticate(db, login, key, {})`
 *             once for the user id, then `object.execute_kw(db, uid, key, model, method, args, kwargs)`. Odoo removes
 *             /jsonrpc in Odoo 22 (fall 2028) and Odoo Online 21.1 (winter 2027): json2 is the way that lasts.
 *
 * Both need an API key (Preferences > Account Security > New API Key) of a user who may read products and write sales
 * orders. Every call is one Odoo transaction (json2 says so; execute_kw is the same), so the adapter never relies on two
 * calls happening together.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** BizPlug waits 8 seconds for a read and 20 for an order: Odoo gets less than either, per call. */
const READ_TIMEOUT_MS = 3_000;
const WRITE_TIMEOUT_MS = 8_000;
const RECONNECT = "Odoo refused the saved API key (it may have expired: Odoo keys last at most three months); make a new one and connect again.";

export type Transport = { kind: "json2" } | { kind: "jsonrpc"; uid: number };

/** Odoo answered and refused (an access error, a missing model or field, a UserError): the caller decides. */
export class OdooError extends Error {
  /** access: the user may not; missing: no such model, method or field (a module not installed); refused: any other refusal. */
  readonly code: "access" | "missing" | "refused";
  constructor(code: OdooError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

const record = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const short = (v: unknown) => String(v ?? "").replace(/[\u0000-\u001f]/g, " ").slice(0, 160);

/** The address a business pastes (`mycompany.odoo.com`, `https://erp.example.com/odoo/action-...`) as https://host[:port]. */
export function odooUrl(v: string): string | null {
  const t = v.trim();
  if (!t || t.length > 200) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`);
  } catch {
    return null;
  }
  // The API key goes there: https only, never a user name or password in the address.
  if (u.protocol !== "https:" || u.username || u.password || !/^[a-z0-9.-]+$/i.test(u.hostname) || !u.hostname.includes(".")) return null;
  return u.origin.toLowerCase();
}

export type CallParams = { ids?: number[]; context?: Record<string, unknown> } & Record<string, unknown>;

export class OdooClient {
  readonly url: string;
  private readonly db: string | undefined;
  private readonly key: string;
  private readonly fetchImpl: FetchLike;
  transport: Transport;

  constructor(o: { url: string; db?: string; key: string; transport: Transport; fetch: FetchLike }) {
    this.url = o.url;
    this.db = o.db || undefined;
    this.key = o.key;
    this.transport = o.transport;
    this.fetchImpl = o.fetch;
  }

  private async post(path: string, headers: Record<string, string>, body: unknown, write: boolean): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.url}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json; charset=utf-8", accept: "application/json", "user-agent": "BizPlug-Odoo-adapter/0.1", ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS),
        // Never followed: the key must not travel to another address.
        redirect: "manual",
      });
    } catch {
      throw new AdapterError("upstream_unavailable", "Odoo did not answer in time.");
    }
    const text = await res.text().catch(() => "");
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text.slice(0, 200);
    }
    return { status: res.status, body: parsed };
  }

  /** One model method. Throws AdapterError for what the contract can say, OdooError for what the caller judges. */
  async call<T>(model: string, method: string, params: CallParams = {}, write = false): Promise<T> {
    if (this.transport.kind === "json2") {
      const r = await this.post(`/json/2/${model}/${method}`, { authorization: `bearer ${this.key}`, ...(this.db ? { "x-odoo-database": this.db } : {}) }, params, write);
      if (r.status === 200) return r.body as T;
      const e = record(r.body) ? r.body : {};
      const name = String(e.name ?? "");
      if (r.status === 401) throw new AdapterError("unauthorized", RECONNECT);
      if (r.status === 429) throw new AdapterError("upstream_unavailable", "Odoo's rate limit was reached; try again shortly.", 10);
      if (r.status >= 500) throw new AdapterError("upstream_unavailable", `Odoo answered ${r.status}.`);
      if (r.status === 403 || /AccessError/.test(name)) throw new OdooError("access", short(e.message) || "access denied");
      if (r.status === 404) throw new OdooError("missing", short(e.message) || `${model}.${method} not found`);
      if (r.status >= 300 && r.status < 400) throw new OdooError("missing", `Odoo redirected the call (${r.status}).`);
      throw new OdooError("refused", short(e.message) || `Odoo answered ${r.status}`);
    }
    const { ids, ...kwargs } = params;
    return this.rpc<T>("object", "execute_kw", [this.db ?? "", this.transport.uid, this.key, model, method, ids ? [ids] : [], kwargs], write);
  }

  /** One JSON-RPC call (`/jsonrpc`): its `result`, or its `error.data.name` judged. */
  async rpc<T>(service: "common" | "object", method: string, args: unknown[], write = false): Promise<T> {
    const r = await this.post("/jsonrpc", {}, { jsonrpc: "2.0", method: "call", params: { service, method, args }, id: Math.floor(Math.random() * 1e9) }, write);
    if (r.status === 404) throw new OdooError("missing", "No /jsonrpc endpoint at this address.");
    if (r.status === 429) throw new AdapterError("upstream_unavailable", "Odoo's rate limit was reached; try again shortly.", 10);
    if (r.status !== 200 || !record(r.body)) throw new AdapterError("upstream_unavailable", `Odoo answered ${r.status}.`);
    if ("error" in r.body) {
      const err = record(r.body.error) ? r.body.error : {};
      const data = record(err.data) ? err.data : {};
      const name = String(data.name ?? "");
      const message = short(data.message ?? err.message);
      if (/AccessDenied/.test(name) || /SessionExpired/.test(name)) throw new AdapterError("unauthorized", RECONNECT);
      if (/AccessError/.test(name)) throw new OdooError("access", message || "access denied");
      if (/does not exist|has no attribute|Invalid field/i.test(message) || /KeyError|AttributeError/.test(name)) throw new OdooError("missing", message);
      throw new OdooError("refused", message || "Odoo refused the call");
    }
    return r.body.result as T;
  }
}

/** A many2one as Odoo answers it: `[id, "Display name"]`, or false. */
export type M2O = [number, string] | false;
export const m2oId = (v: unknown): number | null => (Array.isArray(v) && Number.isInteger(v[0]) ? (v[0] as number) : null);
export const m2oName = (v: unknown): string => (Array.isArray(v) && typeof v[1] === "string" ? v[1] : "");
/** Odoo's text fields answer `false` when empty. */
export const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** Odoo's datetimes: "2027-03-01 15:00:00", UTC. */
export const odooDateTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
export const fromOdooDateTime = (v: unknown): number => (typeof v === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v) ? Date.parse(`${v.replace(" ", "T")}Z`) : NaN);

// The records and fields this adapter reads (Odoo 17, 18 and 19 field names).
export type OProduct = {
  id: number;
  name?: string;
  display_name?: string;
  product_tmpl_id?: M2O;
  /** The template's sales price plus the variant's extra, in the company's currency (a float). */
  lst_price?: number;
  default_code?: string | false;
  categ_id?: M2O;
  taxes_id?: number[];
  description_sale?: string | false;
  product_template_variant_value_ids?: number[];
};
export type OValue = { id: number; name?: string; attribute_id?: M2O };
export type OTax = { id: number; name?: string; amount_type?: string; amount?: number; price_include?: boolean; include_base_amount?: boolean; company_id?: M2O };
export type OOrder = { id: number; name?: string; state?: string; amount_total?: number; currency_id?: M2O; client_order_ref?: string | false; write_date?: string };

export const PRODUCT_FIELDS = ["id", "name", "display_name", "product_tmpl_id", "lst_price", "default_code", "categ_id", "taxes_id", "description_sale", "product_template_variant_value_ids"];
export const TAX_FIELDS = ["id", "name", "amount_type", "amount", "price_include", "include_base_amount", "company_id"];
export const ORDER_FIELDS = ["id", "name", "state", "amount_total", "currency_id", "client_order_ref", "write_date"];
