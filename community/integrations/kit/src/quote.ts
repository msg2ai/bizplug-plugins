/**
 * The `quote/1` contract (DRAFT, contracts/quote-1.md): a business that prices jobs (cleaning, plumbing, HVAC,
 * landscaping, moving, solar, catering...) publishes its services and how each is priced; BizPlug asks for an
 * estimate for a described job and gets a signed offer with line items and a total, or "needs a visit"; the customer
 * then sends a request the business reviews, prices and confirms. Read and checked here the same way for every
 * adapter; `createQuoteApp` serves the routes around the adapter's own functions (app.ts `createContractApp`), and
 * `priceEstimate` works out an estimate from a catalog, so an adapter whose system has a price list but no estimate
 * call (most of them) needs to write no price arithmetic of its own.
 *
 * BizPlug does not call quote/1 yet: this is the reference the first adapters are built against (Jobber).
 *
 * Kept in this one file, beside the other contracts, so that it adds to the kit without changing it: the signed
 * offers of quote/1 (`quoteOffers`) follow offers.ts's rules with an offer kind of their own.
 */
import { signJws, verifyJws } from "./jws.ts";
import { AdapterError, bad } from "./errors.ts";
import { readNote } from "./customer.ts";
import { createContractApp, within, type Handler } from "./app.ts";
import { dayNumber, DAY_MS, isoSeconds } from "./stay.ts";
import { canonical } from "./offers.ts";
import { dateTime, MENU_ID } from "./order.ts";
import type { Conn, Kit } from "./kit.ts";

/** A service, add-on or question id: what /v1/services answers and an estimate sends back. */
export const SERVICE_ID = MENU_ID;
/** At most this many lines in one estimate, and this many add-ons on a line. */
export const MAX_JOB_LINES = 20;
export const MAX_ADD_ONS = 20;
/** A quantity (rooms, hours, square feet, guests, panels) is a whole number from 1 to this. */
export const MAX_JOB_QUANTITY = 100_000;
/** At most this many answers to a service's questions, each at most 200 characters. */
export const MAX_ANSWERS = 30;
/** At most this many preferred dates, each from today (where the business is) to this many days ahead. */
export const MAX_PREFERRED_DATES = 3;
export const MAX_DAYS_AHEAD_QUOTE = 365;
/** A job's description, as the customer typed it: sent only with the request. */
export const MAX_DESCRIPTION = 2000;
/** An offer is valid at most this long (stay/1 §6.1, and the same in every contract). */
const MAX_OFFER_MS = 15 * 60_000;

/** How a service is priced (quote-1.md §5). */
export const PRICE_MODELS = ["fixed", "from", "per_unit", "on_request"] as const;
export type PriceModel = (typeof PRICE_MODELS)[number];

/** A service as /v1/services answers it. Money in minor units; `amount` null only for `on_request`. */
export type QuoteService = {
  id: string;
  name: string;
  description?: string;
  category_ids?: string[];
  price: { model: PriceModel; amount: number | null; unit?: string; min_quantity?: number; max_quantity?: number };
  add_ons?: QuoteAddOn[];
  /** Questions the business asks about this job (home size, number of windows...): ids an estimate answers by. */
  questions?: { id: string; label: string; type: "number" | "text" | "choice" | "boolean"; options?: string[]; required?: boolean }[];
  duration_minutes?: number;
  /** True: this job is always priced after a visit or a call, whatever its listed price. */
  visit_required?: boolean;
  taxable?: boolean;
  available?: boolean;
  image_urls?: string[];
};
export type QuoteAddOn = { id: string; name: string; price: { model: "fixed" | "per_unit"; amount: number } };

export type JobLine = { service: string; quantity: number; add_ons: string[] };
/** What POST /v1/estimate asks about, normalised (add-ons sorted): the `request` a quote offer signs. */
export type EstimateRequest = {
  items: JobLine[];
  postal_code?: string;
  country?: string;
  preferred_dates?: string[];
  answers?: Record<string, string | number | boolean>;
};
export type JobAddress = { line1: string; line2?: string; city: string; region?: string; postal_code: string; country?: string };
/** What only POST /v1/request carries beside the estimate request. */
export type JobRequestExtras = { description: string; address?: JobAddress; bookVisit?: { start: string } };

const sid = (v: unknown, field: string) => {
  if (typeof v !== "string" || !SERVICE_ID.test(v)) throw bad(`${field} must be an id from /v1/services.`);
  return v;
};
const POSTAL = /^[A-Z0-9][A-Z0-9 -]{1,10}$/;

/** A postal code as the contract sends it: trimmed, upper case, 2 to 11 letters, digits, spaces or hyphens; "" when absent. */
export const readPostalCode = (v: unknown, field = "postal_code"): string => {
  if (v === undefined || v === null || v === "") return "";
  const pc = typeof v === "string" ? v.trim().toUpperCase().replace(/\s+/g, " ") : "";
  if (!POSTAL.test(pc)) throw bad(`${field} must be a postal code.`);
  return pc;
};

/**
 * The job of POST /v1/estimate (and repeated in POST /v1/request): 1 to 20 lines of a service, a quantity from 1 to
 * 100,000 and up to 20 add-ons; where (a postal code, a country) and when (up to 3 preferred dates) when known; the
 * answers to the services' questions. Throws a 400 that names the field. `now` decides which dates have passed: a
 * date is accepted from yesterday in UTC (it may be today where the business is).
 */
export function readEstimate(body: Record<string, unknown>, now: number = Date.now()): EstimateRequest {
  const raw = body.items;
  if (!Array.isArray(raw) || !raw.length) throw bad("items must be a list of at least one line.");
  if (raw.length > MAX_JOB_LINES) throw bad(`items has more than ${MAX_JOB_LINES} lines.`);
  const items = raw.map((l, i): JobLine => {
    const f = `items[${i}]`;
    if (!l || typeof l !== "object" || Array.isArray(l)) throw bad(`${f} must be an object.`);
    const line = l as Record<string, unknown>;
    const service = sid(line.service, `${f}.service`);
    const q = line.quantity === undefined ? 1 : line.quantity;
    if (!Number.isInteger(q) || (q as number) < 1 || (q as number) > MAX_JOB_QUANTITY) throw bad(`${f}.quantity must be a whole number from 1 to ${MAX_JOB_QUANTITY}.`);
    const raws = line.add_ons === undefined ? [] : line.add_ons;
    if (!Array.isArray(raws) || raws.length > MAX_ADD_ONS) throw bad(`${f}.add_ons must be a list of at most ${MAX_ADD_ONS} ids.`);
    const addOns = raws.map((a, j) => sid(a, `${f}.add_ons[${j}]`));
    if (new Set(addOns).size !== addOns.length) throw bad(`${f}.add_ons names an add-on twice.`);
    return { service, quantity: q as number, add_ons: addOns.sort() };
  });
  const out: EstimateRequest = { items };
  const pc = readPostalCode(body.postal_code);
  if (pc) out.postal_code = pc;
  if (body.country !== undefined && body.country !== null) {
    const c = typeof body.country === "string" ? body.country.trim().toUpperCase() : "";
    if (!/^[A-Z]{2}$/.test(c)) throw bad("country must be a two-letter country code (ISO 3166-1).");
    out.country = c;
  }
  if (body.preferred_dates !== undefined && body.preferred_dates !== null) {
    const d = body.preferred_dates;
    if (!Array.isArray(d) || d.length > MAX_PREFERRED_DATES) throw bad(`preferred_dates must be a list of at most ${MAX_PREFERRED_DATES} dates.`);
    const today = Math.floor(now / DAY_MS);
    const dates = d.map((x, i) => {
      const n = dayNumber(x);
      if (Number.isNaN(n)) throw bad(`preferred_dates[${i}] must be YYYY-MM-DD.`);
      if (n < today - 1) throw bad(`preferred_dates[${i}] has passed.`);
      if (n > today + MAX_DAYS_AHEAD_QUOTE) throw bad(`preferred_dates[${i}] is more than ${MAX_DAYS_AHEAD_QUOTE} days ahead.`);
      return x as string;
    });
    if (new Set(dates).size !== dates.length) throw bad("preferred_dates names a date twice.");
    if (dates.length) out.preferred_dates = dates.sort();
  }
  if (body.answers !== undefined && body.answers !== null) {
    const a = body.answers;
    if (typeof a !== "object" || Array.isArray(a)) throw bad("answers must be an object of question ids to answers.");
    const entries = Object.entries(a as Record<string, unknown>);
    if (entries.length > MAX_ANSWERS) throw bad(`answers has more than ${MAX_ANSWERS} answers.`);
    const answers: Record<string, string | number | boolean> = {};
    for (const [k, v] of entries) {
      if (!SERVICE_ID.test(k)) throw bad(`answers.${k.slice(0, 40)} is not a question id from /v1/services.`);
      if (typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1e9)) answers[k] = v;
      else if (typeof v === "string") answers[k] = readNote(v, 200);
      else throw bad(`answers.${k} must be a text, a number or true/false.`);
    }
    if (entries.length) out.answers = answers;
  }
  return out;
}

/**
 * What only POST /v1/request carries: the job as the customer described it (at most 2,000 characters), the address
 * (its postal code must be the one estimated, when one was), and a requested assessment visit. `requireAddress`
 * when the business always comes to the customer (home services); `visits` when the adapter can request one.
 */
export function readJobRequest(body: Record<string, unknown>, est: EstimateRequest, options: { requireAddress?: boolean; visits?: boolean; now?: number } = {}): JobRequestExtras {
  const now = options.now ?? Date.now();
  const description = readNote(body.description, MAX_DESCRIPTION);
  const out: JobRequestExtras = { description };
  const a = body.address && typeof body.address === "object" && !Array.isArray(body.address) ? (body.address as Record<string, unknown>) : null;
  if (a) {
    const line1 = readNote(a.line1, 200);
    const city = readNote(a.city, 100);
    const postal = readPostalCode(a.postal_code, "address.postal_code");
    if (!line1 || !city || !postal) throw bad("address needs line1, city and postal_code.");
    if (est.postal_code && postal !== est.postal_code) throw bad("address.postal_code is not the one estimated.");
    const line2 = readNote(a.line2, 200);
    const region = readNote(a.region, 100);
    const country = readNote(a.country, 2).toUpperCase();
    if (est.country && country && country !== est.country) throw bad("address.country is not the one estimated.");
    const c = /^[A-Z]{2}$/.test(country) ? country : est.country;
    out.address = { line1, ...(line2 ? { line2 } : {}), city, ...(region ? { region } : {}), postal_code: postal, ...(c ? { country: c } : {}) };
  } else if (body.address !== undefined && body.address !== null) throw bad("address must be an object.");
  else if (options.requireAddress) throw bad("address is required: the business comes to the job.");
  if (body.book_visit !== undefined && body.book_visit !== null) {
    if (!options.visits) throw bad("This business does not take visit requests here.");
    const v = body.book_visit as Record<string, unknown>;
    const at = dateTime(v && typeof v === "object" ? v.start : undefined);
    if (Number.isNaN(at)) throw bad("book_visit.start must be a UTC date-time (2027-03-12T09:00:00Z).");
    if (at < now) throw bad("book_visit.start has passed.");
    if (at > now + MAX_DAYS_AHEAD_QUOTE * DAY_MS) throw bad(`book_visit.start is more than ${MAX_DAYS_AHEAD_QUOTE} days ahead.`);
    out.bookVisit = { start: isoSeconds(at) };
  }
  return out;
}

/** The methods of quote-1.md §7. Only `host_confirms` in this draft: the business always prices and confirms. */
export const QUOTE_METHODS = ["host_confirms"] as const;

export function readQuoteMethod(body: Record<string, unknown>): "host_confirms" {
  if (body.method !== "host_confirms") throw bad("method must be host_confirms: the business reviews every request.");
  return "host_confirms";
}

/** A service area (quote-1.md §4): postal codes, or their beginnings ending in `*` ("SW1*", "941*"). Empty: anywhere. */
export function inServiceArea(area: string[] | undefined, postal: string | undefined): boolean | null {
  if (!area || !area.length) return true;
  if (!postal) return null;
  const pc = postal.replace(/[\s-]/g, "");
  return area.some((a) => {
    const x = a.toUpperCase().replace(/[\s-]/g, "");
    return x.endsWith("*") ? pc.startsWith(x.slice(0, -1)) : pc === x;
  });
}

/** A line of an estimate, as the offer signs it. */
export type EstimateLine = {
  service: string;
  name: string;
  model: PriceModel;
  quantity: number;
  unit?: string;
  unit_price: number;
  add_ons: { id: string; name: string; price: number }[];
  total: number;
  /** True when this line's total is a starting price (`from`). */
  from?: boolean;
  taxable?: boolean;
};
export type EstimateProblem = { line?: number; service?: string; reason: "unknown_service" | "unknown_add_on" | "unavailable" | "quantity_out_of_range" | "outside_service_area" | "postal_code_required" | "missing_answer" };
export type Priced =
  | { state: "estimate"; lines: EstimateLine[]; subtotal: number; basis: "fixed" | "from"; taxable: boolean }
  | { state: "needs_visit"; reason: string; services: string[] }
  | { state: "unavailable"; problems: EstimateProblem[] };

/** No total beyond this many minor units: far above any job, far below where a double loses a unit. */
const MAX_MINOR = 1e12;

/**
 * An estimate from a catalog, as quote-1.md §6 defines it: each line's unit price (the service's, or a starting
 * price for `from`) times its quantity, plus its add-ons (a `fixed` add-on once per line, a `per_unit` one per unit);
 * the subtotal is their sum, exact in minor units. A line whose service is `on_request` or `visit_required` makes
 * the whole job `needs_visit`; anything that cannot be asked as it is (an unknown service, a quantity outside the
 * service's range, a missing required answer, a postal code outside `area`) makes it `unavailable`, with every
 * problem listed so the assistant can change the job and ask again.
 */
export function priceEstimate(catalog: QuoteService[], est: EstimateRequest, area?: string[]): Priced {
  const problems: EstimateProblem[] = [];
  const inArea = inServiceArea(area, est.postal_code);
  if (inArea === null) problems.push({ reason: "postal_code_required" });
  else if (!inArea) problems.push({ reason: "outside_service_area" });
  const byId = new Map(catalog.map((s) => [s.id, s]));
  const lines: EstimateLine[] = [];
  const visit: string[] = [];
  let reason = "";
  est.items.forEach((l, i) => {
    const s = byId.get(l.service);
    if (!s) return void problems.push({ line: i, service: l.service, reason: "unknown_service" });
    if (s.available === false) return void problems.push({ line: i, service: l.service, reason: "unavailable" });
    const { min_quantity: min, max_quantity: max } = s.price;
    if ((min !== undefined && l.quantity < min) || (max !== undefined && l.quantity > max)) return void problems.push({ line: i, service: l.service, reason: "quantity_out_of_range" });
    for (const q of s.questions ?? []) if (q.required && (est.answers?.[q.id] === undefined || est.answers[q.id] === "")) problems.push({ line: i, service: l.service, reason: "missing_answer" });
    const addOns = l.add_ons.map((id) => s.add_ons?.find((a) => a.id === id));
    if (addOns.some((a) => !a)) return void problems.push({ line: i, service: l.service, reason: "unknown_add_on" });
    if (s.visit_required || s.price.model === "on_request" || s.price.amount === null || !Number.isSafeInteger(s.price.amount)) {
      visit.push(s.id);
      reason ||= s.visit_required ? `${s.name} is priced after a visit.` : `${s.name} is priced on request.`;
      return;
    }
    const chosen = addOns.map((a) => ({ id: a!.id, name: a!.name, price: a!.price.model === "per_unit" ? a!.price.amount * l.quantity : a!.price.amount }));
    const total = s.price.amount * l.quantity + chosen.reduce((n, a) => n + a.price, 0);
    lines.push({
      service: s.id,
      name: s.name,
      model: s.price.model,
      quantity: l.quantity,
      ...(s.price.unit ? { unit: s.price.unit } : {}),
      unit_price: s.price.amount,
      add_ons: chosen,
      total,
      ...(s.price.model === "from" ? { from: true } : {}),
      ...(s.taxable !== undefined ? { taxable: s.taxable } : {}),
    });
  });
  if (problems.length) return { state: "unavailable", problems };
  if (visit.length) return { state: "needs_visit", reason, services: visit };
  const subtotal = lines.reduce((n, l) => n + l.total, 0);
  if (!Number.isSafeInteger(subtotal) || Math.abs(subtotal) > MAX_MINOR) return { state: "needs_visit", reason: "The job is too large to estimate here.", services: [] };
  return { state: "estimate", lines, subtotal, basis: lines.some((l) => l.from) ? "from" : "fixed", taxable: lines.some((l) => l.taxable) };
}

export type SignedQuoteOffer = { kind: "signed_quote_offer"; protocol_version: "0.1"; offer: Record<string, unknown>; signature: { jws: string } };

/**
 * Signed offers of quote/1 (§6.1), by the rules of offers.ts: signed with the adapter's key, valid at most 15
 * minutes, `canonical_domain` the base_url's host, `node_id` the listing's id, and an `offer_id` that carries,
 * sealed, the connection it was made for and whatever the adapter needs again. Nothing is stored.
 */
export function quoteOffers<T extends object>(kit: Kit<T>) {
  const { cfg } = kit;
  return {
    draft(conn: Conn<T>, request: EstimateRequest, options: { keep?: unknown; validMs?: number } = {}): Record<string, unknown> {
      const made = kit.now();
      return {
        kind: "quote_offer",
        protocol_version: "0.1",
        contract: "quote/1",
        canonical_domain: cfg.baseUrl.hostname,
        node_id: cfg.listingId,
        offer_id: kit.offers.id(conn, options.keep ?? null),
        generated_at: isoSeconds(made),
        valid_until: isoSeconds(made + Math.min(Math.max(options.validMs ?? 10 * 60_000, 1000), MAX_OFFER_MS)),
        request,
        agent_permission: { may_quote_as_official_direct_offer: true },
      };
    },
    sign(offer: Record<string, unknown>): SignedQuoteOffer {
      if (offer.kind !== "quote_offer") throw new Error("An offer of this kind is a quote_offer.");
      return { kind: "signed_quote_offer", protocol_version: "0.1", offer, signature: { jws: signJws(offer, cfg.signingKey, cfg.publicKey.kid!) } };
    },
    /** As offers.ts `read`: this adapter's quote offer, for this connection, that a request can be made from. Throws 400 otherwise. */
    read<K = unknown>(conn: Conn<T>, jws: unknown): { offer: Record<string, unknown>; kept: K; key: string } {
      const v = verifyJws(jws, { keys: [cfg.publicKey] });
      const text = v.ok && typeof v.payload.offer_id === "string" ? kit.vault.openText("offer", v.payload.offer_id) : null;
      if (!v.ok || text === null || v.payload.kind !== "quote_offer") throw bad("offer is not an estimate this adapter signed.");
      let inside: unknown;
      try {
        inside = JSON.parse(text);
      } catch {
        inside = null;
      }
      if (!Array.isArray(inside) || inside[0] !== conn.id) throw bad("offer is not an estimate for this connection.");
      if ((v.payload.availability as { available?: unknown } | undefined)?.available !== true) throw bad("offer is not an estimate a request can be made from.");
      return { offer: v.payload, kept: inside[1] as K, key: kit.offers.key(v.payload.offer_id as string) };
    },
    expired: (offer: Record<string, unknown>): boolean => kit.offers.validUntil(offer) <= kit.now(),
    same: (offer: Record<string, unknown>, request: EstimateRequest): boolean => canonical(offer.request) === canonical(request),
  };
}

/**
 * The offer's body for a priced job (quote-1.md §6.1): lines, the price, and that it is an estimate. `taxIncluded`
 * says whether the catalog's prices include tax; when they do not and a line is taxable, `taxes_extra` says tax is
 * added on the business's final quote.
 */
export function estimateBody(priced: Extract<Priced, { state: "estimate" }>, currency: string, options: { taxIncluded: boolean; visits?: boolean }) {
  return {
    availability: { available: true },
    estimate: { state: "estimate", binding: false },
    lines: priced.lines,
    price: {
      currency,
      minor_unit: true,
      exact: true,
      basis: priced.basis,
      tax_included: options.taxIncluded,
      ...(!options.taxIncluded && priced.taxable ? { taxes_extra: true } : {}),
      subtotal: priced.subtotal,
      charges: [],
      discounts: [],
      total: priced.subtotal,
    },
    ordering: { methods: [...QUOTE_METHODS], visits: Boolean(options.visits) },
  };
}

/** The offer's body for a job priced after a visit: no price, the reason, and the request still to be made from it. */
export function needsVisitBody(priced: Extract<Priced, { state: "needs_visit" }>, options: { visits?: boolean }) {
  return {
    availability: { available: true },
    estimate: { state: "needs_visit", binding: false, reason: priced.reason, services: priced.services },
    ordering: { methods: [...QUOTE_METHODS], visits: Boolean(options.visits) },
  };
}

/** The states of GET /v1/request/{id} (quote-1.md §7.1). */
export const JOB_STATES = ["requested", "reviewing", "quoted", "accepted", "scheduled", "completed", "declined", "cancelled"] as const;
export type JobState = (typeof JOB_STATES)[number];

/** A request id this adapter did not make for this connection. */
export const unknownJob = () => new AdapterError("not_found", "No such request on this connection.");

export type QuoteAdapter<T extends object> = {
  connect?: (body: Record<string, unknown>) => Promise<Response>;
  connectToken?: (body: Record<string, unknown>) => Promise<Response>;
  disconnected?: (conn: Conn<T>) => void | Promise<void>;
  /** GET /v1/status. */
  status: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/location: the business, its currency, time zone and service area. */
  location: (conn: Conn<T>) => Promise<Response>;
  /** GET /v1/services: the catalog and how each service is priced. */
  services: (conn: Conn<T>, url: URL) => Promise<Response>;
  /** POST /v1/estimate: a signed estimate for a described job, or "needs a visit". */
  estimate: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** POST /v1/request: sends the job to the business from a signed estimate. */
  request: (conn: Conn<T>, body: Record<string, unknown>) => Promise<Response>;
  /** GET /v1/request/{id}. */
  requestState: (conn: Conn<T>, id: string) => Promise<Response>;
  /** DELETE /v1/request/{id}: the customer withdraws a request the business has not taken on yet. */
  withdraw?: (conn: Conn<T>, id: string) => Promise<Response>;
  pages?: (req: Request, url: URL, path: string) => Promise<Response | null>;
  mayForward?: (target: URL) => boolean;
  deadlines?: { read: number; write: number };
};

export function createQuoteApp<T extends object>(kit: Kit<T>, adapter: QuoteAdapter<T>): Handler {
  return createContractApp<T>(kit, {
    contract: "quote/1",
    signed: ["/v1/request"],
    connect: adapter.connect,
    connectToken: adapter.connectToken,
    disconnected: adapter.disconnected,
    pages: adapter.pages,
    mayForward: adapter.mayForward,
    deadlines: adapter.deadlines,
    route(conn, m, path, url, body, d) {
      if (path === "/v1/status" && m === "GET") return within(d.read, adapter.status(conn));
      if (path === "/v1/location" && m === "GET") return within(d.read, adapter.location(conn));
      if (path === "/v1/services" && m === "GET") return within(d.read, adapter.services(conn, url));
      if (path === "/v1/estimate" && m === "POST") return within(d.read, adapter.estimate(conn, body));
      if (path === "/v1/request" && m === "POST") return within(d.write, adapter.request(conn, body));
      const one = /^\/v1\/request\/([A-Za-z0-9_-]{1,128})$/.exec(path);
      if (one && m === "GET") return within(d.read, adapter.requestState(conn, one[1]));
      if (one && m === "DELETE" && adapter.withdraw) return within(d.write, adapter.withdraw(conn, one[1]));
      return null;
    },
  });
}
