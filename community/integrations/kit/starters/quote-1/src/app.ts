/**
 * The quote/1 adapter for Starter Jobs (DRAFT contract: the kit's contracts/quote-1.md).
 *
 * One function for each call BizPlug makes; the kit does the rest (BizPlug's signature, the routes, the limits, the
 * error format, the price arithmetic of an estimate). Nothing here needs a database: a connection travels sealed in
 * its own token, an estimate in its signed offer, a request in its id. The one thing remembered is that an estimate
 * already became a request (the kit's placeOnce), so that one estimate sends one; the process's memory is enough.
 */
import {
  AdapterError,
  SERVICE_ID,
  bad,
  cap,
  createKit,
  createQuoteApp,
  estimateBody,
  fromMinor,
  isoSeconds,
  json,
  minorDigits,
  needsVisitBody,
  placeOnce,
  plain,
  priceable,
  priceEstimate,
  quoteOffers,
  readCustomer,
  readEstimate,
  readJobRequest,
  readQuoteMethod,
  toMinor,
  unknownJob,
  validZone,
  type AdapterModule,
  type Conn,
  type Env,
  type FetchLike,
  type JobState,
  type Kv,
  type QuoteService,
} from "../../../src/index.ts";
import { loadConfig } from "./config.ts";
import { Refused, SystemClient, type Company, type LeadStatus, type Service } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds and kept nowhere else. */
export type Connection = {
  /** The business's Starter Jobs API key. */
  apiKey: string;
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** An estimate can be sent as a request for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** The company and its services are read again once they are this old. */
const ACCOUNT_MS = 60_000;
const MAX_REMEMBERED = 2_000;

/** Starter Jobs's lead statuses in quote/1's words (README: State mapping). */
const STATES: Record<LeadStatus, JobState> = { new: "requested", reviewing: "reviewing", scheduled: "scheduled", quoted: "quoted", won: "accepted", done: "completed", lost: "declined", withdrawn: "cancelled" };

type Account = { company: Company; services: QuoteService[] };

/** A whole number from 1 to 100,000, or nothing. */
const quantity = (v: unknown) => (Number.isInteger(v) && (v as number) >= 1 ? Math.min(v as number, 100_000) : undefined);

/**
 * A Starter Jobs service as quote/1 describes it (quote-1.md §5). Amounts are exact in minor units or not given: a
 * price that cannot be passed on exactly makes the service `on_request`, never a rounded one.
 */
export function serviceOf(s: Service, currency: string): QuoteService | null {
  const name = plain(s.name, 120);
  if (!SERVICE_ID.test(s.id) || !name) return null;
  const minor = s.price === null || s.price === undefined ? null : toMinor(s.price, currency);
  const amount = minor !== null && minor > 0 ? minor : null;
  const description = plain(s.description, 1000);
  const unit = plain(s.unit, 40);
  const min = quantity(s.min);
  const max = quantity(s.max);
  const addOns = s.add_ons.flatMap((a) => {
    const price = toMinor(a.price, currency);
    return SERVICE_ID.test(a.id) && plain(a.name, 120) && price !== null && price > 0 ? [{ id: a.id, name: plain(a.name, 120), price: { model: "fixed" as const, amount: price } }] : [];
  });
  return {
    id: s.id,
    name,
    ...(description ? { description } : {}),
    price: {
      model: amount === null ? "on_request" : s.from ? "from" : s.per_unit ? "per_unit" : "fixed",
      amount,
      ...(unit ? { unit } : {}),
      ...(min !== undefined ? { min_quantity: min } : {}),
      ...(max !== undefined && max >= (min ?? 1) ? { max_quantity: max } : {}),
    },
    ...(addOns.length ? { add_ons: addOns.slice(0, 20) } : {}),
    ...(s.visit_required ? { visit_required: true } : {}),
    ...(typeof s.taxable === "boolean" ? { taxable: s.taxable } : {}),
    available: s.active !== false,
  };
}

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = quoteOffers(kit);
  const client = (conn: { apiKey: string }) => new SystemClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);

  // ---------- what the system says about an account ----------

  async function readAccount(conn: { apiKey: string }): Promise<Account> {
    const system = client(conn);
    const [company, services] = await Promise.all([system.company(), system.services()]);
    return { company, services: services.flatMap((s) => serviceOf(s, company.currency) ?? []).slice(0, 500) };
  }

  /** Read once a minute for each connection, in this process's memory only; a reading that failed is not kept. */
  const accounts = new Map<string, { at: number; value: Promise<Account> }>();
  function keep(id: string, value: Promise<Account>) {
    accounts.delete(id);
    if (accounts.size >= MAX_REMEMBERED) accounts.delete(accounts.keys().next().value!);
    accounts.set(id, { at: kit.now(), value });
    value.catch(() => accounts.get(id)?.value === value && accounts.delete(id));
    return value;
  }
  function accountOf(conn: Connected, maxAge = ACCOUNT_MS): Promise<Account> {
    const hit = accounts.get(conn.id);
    return hit && kit.now() - hit.at < maxAge ? hit.value : keep(conn.id, readAccount(conn));
  }

  const labelOf = (a: Account) => cap(`Starter Jobs: ${plain(a.company.name, 60) || "account"} (${a.services.length} service${a.services.length === 1 ? "" : "s"})`, 120);

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the business's API key, checked with the system before a token is handed out. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A Starter Jobs API key is required.");
    let found: Account;
    try {
      found = await readAccount({ apiKey });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Starter Jobs does not know this API key.");
      throw e;
    }
    // A connection that could never estimate is refused now, with the reason, rather than left to fail in a chat.
    if (!priceable(found.company.currency)) throw bad(`This account's prices are in ${plain(found.company.currency, 10) || "no currency"}, which cannot be passed on safely.`);
    if (!validZone(found.company.time_zone)) throw bad("This account has no valid time zone; set one in Starter Jobs.");
    if (!found.services.length) throw bad("This Starter Jobs account has no service to offer.");
    const conn: Connected = { id: kit.tokens.newId(), apiKey };
    void keep(conn.id, Promise.resolve(found));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found) });
  }

  // ---------- reading ----------

  /** stay/1 §8 with `services`: the Test button. It asks the system, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const a = await accountOf(conn);
    return json(200, { ok: a.services.length > 0, label: labelOf(a), services: a.services.length, billing: { state: "free" } });
  }

  /** quote-1.md §4: who the business is, and the area it serves. Starter Jobs takes visit requests. */
  async function location(conn: Connected) {
    const { company } = await accountOf(conn);
    const phone = plain(company.phone, 40);
    return json(200, {
      id: cap(company.id, 128),
      name: plain(company.name, 120) || "Starter Jobs account",
      currency: company.currency,
      timezone: company.time_zone,
      ...(phone ? { phone } : {}),
      ...(company.postal_codes.length ? { service_area: { postal_codes: company.postal_codes } } : {}),
      methods: ["host_confirms"],
      visits: true,
    });
  }

  /** quote-1.md §5: the services and how each is priced. Starter Jobs's prices are before tax. */
  async function services(conn: Connected) {
    const a = await accountOf(conn);
    return json(200, { currency: a.company.currency, minor_unit: true, prices_include_tax: false, services: a.services });
  }

  /** quote-1.md §6: a signed estimate, worked out by the kit from the business's prices; never binding. */
  async function estimate(conn: Connected, body: Record<string, unknown>) {
    const est = readEstimate(body, kit.now());
    const { company, services } = await accountOf(conn);
    const priced = priceEstimate(services, est, company.postal_codes);
    if (priced.state === "unavailable") return json(200, priced);
    const rest = priced.state === "estimate" ? estimateBody(priced, company.currency, { taxIncluded: false, visits: true }) : needsVisitBody(priced, { visits: true });
    return json(200, { state: priced.state, offer: offers.sign({ ...offers.draft(conn, est, { validMs: OFFER_MS }), ...rest }) });
  }

  // ---------- the request ----------

  /** quote-1.md §7: the job, from a signed estimate, sent to Starter Jobs as a lead. One estimate sends one. */
  async function request(conn: Connected, body: Record<string, unknown>) {
    const method = readQuoteMethod(body);
    // Throws unless the offer carries this adapter's signature and was made for this very connection.
    const { offer, key } = offers.read(conn, body.offer);
    const est = readEstimate(body, kit.now());
    if (!offers.same(offer, est)) throw bad("The job is not the one estimated.");
    const extras = readJobRequest(body, est, { requireAddress: true, visits: true, now: kit.now() });
    const customer = readCustomer(body);
    const signed = offer.estimate as { state: string; reason?: string };
    const price = offer.price as { total: number; currency: string; basis: string } | undefined;
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // Still offered as estimated, or nothing is sent and the customer is asked to estimate again (409).
        const { company, services } = await accountOf(conn, 0);
        const again = priceEstimate(services, est, company.postal_codes);
        if (again.state === "unavailable") throw new AdapterError("unavailable", "Something in the job is no longer offered; ask for a new estimate.");
        if (again.state !== signed.state || (again.state === "estimate" && again.subtotal !== price?.total)) throw new AdapterError("unavailable", "The business's prices changed since the estimate; ask for a new one.");
        const note = price ? `${price.basis === "from" ? "From " : ""}${fromMinor(price.total, price.currency).toFixed(minorDigits(price.currency))} ${price.currency} before tax, an estimate shown in the chat` : `Needs a visit: ${signed.reason ?? "priced on request"}`;
        let lead;
        try {
          lead = await client(conn).createLead({
            reference: `bizplug-${key.slice(0, 24)}`,
            customer,
            ...(extras.address ? { address: extras.address } : {}),
            items: est.items,
            ...(est.answers ? { answers: est.answers } : {}),
            ...(est.preferred_dates ? { preferred_dates: est.preferred_dates } : {}),
            ...(extras.bookVisit ? { visit_at: extras.bookVisit.start } : {}),
            description: extras.description,
            estimate_note: note,
          });
        } catch (e) {
          // The system said no: certainly nothing was made, and the estimate may be sent again once fixed.
          if (e instanceof Refused) throw bad(`Starter Jobs refused the request (${e.answered}).`);
          throw e;
        }
        // The request id carries Starter Jobs's lead id, tagged for this connection: nobody else's token opens it.
        return { state: "requested", id: kit.refs.mint(conn, "request", [lead.id]), ...(extras.bookVisit ? { visit: { state: "requested", start: extras.bookVisit.start } } : {}) };
      },
    });
    return json(200, answer);
  }

  /** The lead a request id names. Only an id this adapter made for this connection opens. */
  async function leadOf(conn: Connected, id: string) {
    const parts = kit.refs.open(conn, "request", id);
    if (!parts) throw unknownJob();
    try {
      return await client(conn).lead(parts[0]);
    } catch (e) {
      if (e instanceof Refused && e.answered === 404) throw new AdapterError("not_found", "Starter Jobs no longer has this request.");
      throw e;
    }
  }

  /** quote-1.md §7.1: where the request stands, and the business's own quote when it has a total. */
  async function requestState(conn: Connected, id: string) {
    const lead = await leadOf(conn, id);
    const { company } = await accountOf(conn);
    const total = lead.quote_total === undefined ? null : toMinor(lead.quote_total, company.currency);
    const updated = Date.parse(lead.updated_at ?? "");
    return json(200, { id, state: STATES[lead.status], ...(Number.isNaN(updated) ? {} : { updated_at: isoSeconds(updated) }), ...(total !== null ? { quote: { total, currency: company.currency } } : {}) });
  }

  /** quote-1.md §7.2: withdrawn while the business has not taken it on; 409 after. */
  async function withdraw(conn: Connected, id: string) {
    const lead = await leadOf(conn, id);
    if (lead.status === "withdrawn") return json(200, { state: "cancelled" });
    const taken = () => new AdapterError("unavailable", "The business has already taken this request on; contact the business to change it.");
    if (lead.status !== "new") throw taken();
    try {
      await client(conn).withdraw(lead.id);
    } catch (e) {
      if (e instanceof Refused && e.answered === 409) throw taken();
      throw e;
    }
    return json(200, { state: "cancelled" });
  }

  const handle = createQuoteApp<Connection>(kit, {
    connect,
    // After DELETE /v1/connect: the kit has ended the token on every instance; this forgets what was read for it.
    disconnected: (conn) => void accounts.delete(conn.id),
    status,
    location,
    services,
    estimate,
    request,
    requestState,
    withdraw,
  });
  return { handle, cfg, kit, contract: "quote/1" };
}

/** The adapter as a server runs it, alone or beside others (the kit's server.ts). */
export const adapter: AdapterModule = { id: "starter", create: (env, deps) => createAdapter(env, deps) };
