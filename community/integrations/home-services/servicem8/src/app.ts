/**
 * The quote/1 adapter for ServiceM8 (DRAFT contract: the kit's contracts/quote-1.md).
 *
 * A home-service business connects with a ServiceM8 API key (Settings > API Keys). BizPlug then reads the business's
 * price list (ServiceM8's materials) as services, gets a signed estimate worked out from those prices, and sends the
 * customer's request to ServiceM8 as a new job in the Quote stage, with the customer as its contact and the
 * estimated lines on it, for the business to price, send its own quote and confirm.
 *
 * Nothing here needs a database: a connection travels sealed in its own token, an estimate in its signed offer, a
 * request in its id. The store remembers that an estimate already became a request (the kit's placeOnce) and which
 * requests the customer withdrew here.
 */
import {
  AdapterError,
  bad,
  cap,
  createKit,
  createQuoteApp,
  estimateBody,
  fromMinor,
  json,
  minorDigits,
  needsVisitBody,
  placeOnce,
  plain,
  priceable,
  priceEstimate,
  publicHttps,
  quoteOffers,
  readCustomer,
  readEstimate,
  readJobRequest,
  readQuoteMethod,
  unknownJob,
  validZone,
  type AdapterModule,
  type Conn,
  type Customer,
  type EstimateRequest,
  type Env,
  type FetchLike,
  type JobAddress,
  type JobState,
  type Kv,
} from "../../../kit/src/index.ts";
import { mapCatalog, type Catalog } from "./catalog.ts";
import { loadConfig } from "./config.ts";
import { Refused, SystemClient, uuidFrom, type Job, type Vendor } from "./system.ts";

/** A connection: what the business gave when it connected, sealed inside the token BizPlug holds and kept nowhere else. */
export type Connection = {
  /** The business's ServiceM8 API key. */
  apiKey: string;
  /** The postal codes it serves (a code, or its beginning ending in *). Empty: no area is checked. */
  postalCodes: string[];
};
type Connected = Conn<Connection>;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number };

/** An estimate can be sent as a request for ten minutes (the contract allows fifteen at most). */
const OFFER_MS = 10 * 60_000;
/** The account and its price list are read again once they are this old (ServiceM8 allows 180 calls a minute). */
const ACCOUNT_MS = 60_000;
const MAX_REMEMBERED = 2_000;
const MAX_POSTAL_CODES = 200;
/** "The customer withdrew this request here" is kept this long. */
const WITHDRAWN_MS = 400 * 24 * 3600_000;
/** Job materials are written this many at a time. */
const AT_ONCE = 4;

type Account = { vendor: Vendor; catalog: Catalog };

/**
 * ServiceM8's job in quote/1's words (README: State mapping). An archived job is `cancelled` when the customer
 * withdrew it here, `declined` when the business archived it.
 */
export function stateOf(job: Job, withdrawnHere: boolean): JobState {
  if (!job.active) return withdrawnHere ? "cancelled" : "declined";
  switch (job.status) {
    case "Completed":
      return "completed";
    case "Unsuccessful":
      return "declined";
    case "Work Order":
      return job.scheduled ? "scheduled" : "accepted";
    default:
      return job.quoteSent ? "quoted" : job.scheduled ? "scheduled" : "requested";
  }
}

function readPostalCodes(v: unknown): string[] {
  const raw = Array.isArray(v) ? v.join(",") : typeof v === "string" ? v : "";
  const codes = [...new Set(raw.split(/[,;\n]+/).map((x) => x.trim().toUpperCase().replace(/\s+/g, " ")).filter(Boolean))];
  if (codes.length > MAX_POSTAL_CODES || codes.some((x) => !/^[A-Z0-9][A-Z0-9 -]{0,10}\*?$/.test(x)))
    throw bad(`postal_codes: at most ${MAX_POSTAL_CODES} postal codes, separated by commas; a code's beginning may end in * (787*, SW1*).`);
  return codes;
}

const oneLine = (a: JobAddress) => [a.line1, a.line2, a.city, [a.region, a.postal_code].filter(Boolean).join(" "), a.country].filter(Boolean).join(", ");
const nameParts = (name: string) => {
  const i = name.lastIndexOf(" ");
  return i > 0 ? { first: name.slice(0, i), last: name.slice(i + 1) } : { first: name, last: "" };
};

export function createAdapter(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = quoteOffers(kit);
  const client = (conn: { apiKey: string }) => new SystemClient({ api: cfg.api, fetch: kit.fetch }, conn.apiKey);

  // ---------- what ServiceM8 says about an account ----------

  async function readAccount(conn: { apiKey: string }): Promise<Account> {
    const sm = client(conn);
    const [vendor, materials] = await Promise.all([sm.vendor(), sm.materials()]);
    return { vendor, catalog: mapCatalog(materials, vendor.currency) };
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

  const count = (a: Account) => a.catalog.services.length;
  const labelOf = (a: Account) => cap(`ServiceM8: ${plain(a.vendor.name, 60) || "account"} (${count(a)} service${count(a) === 1 ? "" : "s"})`, 120);

  // ---------- connecting ----------

  /** stay/1 §10, `fields`: the API key, checked with ServiceM8 before a token is handed out, and the area served. */
  async function connect(body: Record<string, unknown>) {
    const f = body.fields && typeof body.fields === "object" ? (body.fields as Record<string, unknown>) : {};
    const apiKey = typeof f.api_key === "string" ? f.api_key.trim() : "";
    // Printable characters only: the key goes into a request header.
    if (!apiKey || apiKey.length > 512 || /[^\x21-\x7e]/.test(apiKey)) throw bad("A ServiceM8 API key is required (Settings > API Keys in ServiceM8).");
    const postalCodes = readPostalCodes(f.postal_codes);
    let found: Account;
    try {
      found = await readAccount({ apiKey });
    } catch (e) {
      if (e instanceof AdapterError && e.code === "unauthorized") throw bad("ServiceM8 does not accept this API key.");
      if (e instanceof Refused && e.answered === 403) throw bad("This ServiceM8 API key may not read the account and its price list.");
      throw e;
    }
    // A connection that could never estimate is refused now, with the reason, rather than left to fail in a chat.
    if (!priceable(found.vendor.currency)) throw bad(`This account's prices are in ${plain(found.vendor.currency, 10) || "no currency"}, which cannot be passed on safely.`);
    if (!validZone(found.vendor.timezone)) throw bad("This ServiceM8 account has no valid time zone; set one in ServiceM8.");
    if (!count(found)) throw bad("This ServiceM8 account has no service in its price list (Settings > Price List) to offer.");
    const conn: Connected = { id: kit.tokens.newId(), apiKey, postalCodes };
    void keep(conn.id, Promise.resolve(found));
    return json(200, { connection_token: kit.tokens.issue(conn), label: labelOf(found) });
  }

  // ---------- reading ----------

  /** stay/1 §8 with `services`: the Test button. It asks ServiceM8, so a key that stopped working shows here (401). */
  async function status(conn: Connected) {
    const a = await accountOf(conn);
    return json(200, { ok: count(a) > 0, label: labelOf(a), services: count(a), billing: { state: "free" } });
  }

  /** quote-1.md §4: who the business is, and the area it serves as it said when connecting. */
  async function location(conn: Connected) {
    const { vendor } = await accountOf(conn);
    const website = publicHttps(vendor.website, 500);
    return json(200, {
      id: cap(vendor.uuid, 128),
      name: plain(vendor.name, 120) || "ServiceM8 account",
      currency: vendor.currency,
      timezone: vendor.timezone,
      ...(website ? { website: website.toString() } : {}),
      ...(conn.postalCodes.length ? { service_area: { postal_codes: conn.postalCodes } } : {}),
      methods: ["host_confirms"],
      visits: true,
    });
  }

  /** quote-1.md §5: the services and how each is priced. */
  async function services(conn: Connected) {
    const { vendor, catalog } = await accountOf(conn);
    return json(200, { currency: vendor.currency, minor_unit: true, prices_include_tax: catalog.taxIncluded, services: catalog.services });
  }

  /** quote-1.md §6: a signed estimate, worked out by the kit from the business's prices; never binding. */
  async function estimate(conn: Connected, body: Record<string, unknown>) {
    const est = readEstimate(body, kit.now());
    const { vendor, catalog } = await accountOf(conn);
    const priced = priceEstimate(catalog.services, est, conn.postalCodes);
    if (priced.state === "unavailable") return json(200, priced);
    const rest = priced.state === "estimate" ? estimateBody(priced, vendor.currency, { taxIncluded: catalog.taxIncluded, visits: true }) : needsVisitBody(priced, { visits: true });
    return json(200, { state: priced.state, offer: offers.sign({ ...offers.draft(conn, est, { validMs: OFFER_MS }), ...rest }) });
  }

  // ---------- the request ----------

  /** The job's description: everything the business needs to price it, in plain text. */
  function describe(est: EstimateRequest, catalog: Catalog, note: string, words: string, visit: string | undefined, reference: string) {
    const name = (id: string) => plain(catalog.byId.get(id)?.name.replace(/^\s*add[\s-]?on\s*[:\-–]\s*/i, ""), 120) || id;
    const lines = est.items.map((l) => `- ${name(l.service)} x ${l.quantity}${l.add_ons.length ? ` (with ${l.add_ons.map(name).join(", ")})` : ""}`);
    const answers = Object.entries(est.answers ?? {}).map(([k, v]) => `- ${k}: ${String(v)}`);
    return [
      "Job request from BizPlug",
      ...lines,
      "",
      `Estimate: ${note}`,
      ...(words ? ["", "In the customer's words:", words] : []),
      ...(answers.length ? ["", "Answers:", ...answers] : []),
      ...(est.preferred_dates?.length ? ["", `Preferred dates: ${est.preferred_dates.join(", ")}`] : []),
      ...(visit ? ["", `Asks for an assessment visit at ${visit} (UTC); confirm the time with the customer.`] : []),
      "",
      `BizPlug reference: ${reference}`,
    ].join("\n");
  }

  /** The client this customer is in ServiceM8: found by email, or made with a billing contact. */
  async function clientFor(sm: SystemClient, seed: string, customer: Customer, address: JobAddress | undefined): Promise<string> {
    const found = await sm.clientByEmail(customer.email);
    if (found) return found;
    const uuid = await sm.createClient({
      uuid: uuidFrom(`${seed}:client`),
      name: customer.name,
      ...(address
        ? { address: oneLine(address), address_street: [address.line1, address.line2].filter(Boolean).join(", "), address_city: address.city, ...(address.region ? { address_state: address.region } : {}), address_postcode: address.postal_code, ...(address.country ? { address_country: address.country } : {}) }
        : {}),
    });
    await sm.createClientContact({ company_uuid: uuid, ...nameParts(customer.name), email: customer.email, ...(customer.phone ? { mobile: customer.phone } : {}), type: "BILLING", is_primary_contact: "1" });
    return uuid;
  }

  /** quote-1.md §7: the job, from a signed estimate, sent to ServiceM8 as a new job in the Quote stage. One estimate sends one. */
  async function request(conn: Connected, body: Record<string, unknown>) {
    const method = readQuoteMethod(body);
    // Throws unless the offer carries this adapter's signature and was made for this very connection.
    const { offer, key } = offers.read(conn, body.offer);
    const est = readEstimate(body, kit.now());
    if (!offers.same(offer, est)) throw bad("The job is not the one estimated.");
    const extras = readJobRequest(body, est, { requireAddress: true, visits: true, now: kit.now() });
    const customer = readCustomer(body);
    const signed = offer.estimate as { state: string; reason?: string };
    const price = offer.price as { total: number; currency: string; basis: string; tax_included: boolean } | undefined;
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        const visit = extras.bookVisit ? { visit: { state: "requested", start: extras.bookVisit.start } } : {};
        const sm = client(conn);
        const seed = `servicem8:${conn.id}:${key}`;
        const jobUuid = uuidFrom(`${seed}:job`);
        const made = () => ({ state: "requested", id: kit.refs.mint(conn, "request", [jobUuid]), ...visit });
        // An earlier try that ServiceM8 did not answer may have made the job: it is found by its uuid, never made twice.
        if (await sm.job(jobUuid)) return made();

        // Still offered as estimated, or nothing is sent and the customer is asked to estimate again (409).
        const { catalog } = await accountOf(conn, 0);
        const again = priceEstimate(catalog.services, est, conn.postalCodes);
        if (again.state === "unavailable") throw new AdapterError("unavailable", "Something in the job is no longer offered; ask for a new estimate.");
        if (again.state !== signed.state || (again.state === "estimate" && again.subtotal !== price?.total)) throw new AdapterError("unavailable", "The business's prices changed since the estimate; ask for a new one.");

        const note = price
          ? `${price.basis === "from" ? "from " : ""}${fromMinor(price.total, price.currency).toFixed(minorDigits(price.currency))} ${price.currency} ${price.tax_included ? "including tax" : "before tax"}, shown in the chat as an estimate, not a final price`
          : `needs a visit (${signed.reason ?? "priced on request"})`;
        const reference = `bizplug-${key.slice(0, 24)}`;
        try {
          const company = await clientFor(sm, seed, customer, extras.address);
          await sm.createJob({
            uuid: jobUuid,
            status: "Quote",
            company_uuid: company,
            ...(extras.address ? { job_address: oneLine(extras.address).slice(0, 500) } : {}),
            job_description: describe(est, catalog, note, extras.description, extras.bookVisit?.start, reference),
            purchase_order_number: reference.slice(0, 100),
          });
        } catch (e) {
          // ServiceM8 said no: no job was made, and the estimate may be sent again once fixed.
          if (e instanceof Refused) throw bad(`ServiceM8 refused the request (${e.answered}).`);
          throw e;
        }

        // The job exists from here on, with everything in its description: the rest is added as well as it goes,
        // and a part that fails does not make the request fail (the business sees the job either way).
        const extrasToWrite: (() => Promise<unknown>)[] = [
          () => sm.createJobContact({ job_uuid: jobUuid, ...nameParts(customer.name), email: customer.email, ...(customer.phone ? { mobile: customer.phone } : {}), type: "JOB" }),
        ];
        if (price) {
          for (const line of est.items) {
            for (const [id, qty] of [[line.service, line.quantity], ...line.add_ons.map((a) => [a, 1] as const)] as const) {
              const m = catalog.byId.get(id);
              if (!m) continue;
              const amount = typeof m.price === "string" || typeof m.price === "number" ? String(m.price) : "";
              extrasToWrite.push(() =>
                sm.createJobMaterial({
                  job_uuid: jobUuid,
                  material_uuid: m.uuid,
                  name: m.name,
                  quantity: String(qty),
                  ...(amount ? (catalog.taxIncluded ? { displayed_amount: amount, displayed_amount_is_tax_inclusive: "1" } : { price: amount }) : {}),
                }),
              );
            }
          }
        }
        for (let i = 0; i < extrasToWrite.length; i += AT_ONCE) await Promise.allSettled(extrasToWrite.slice(i, i + AT_ONCE).map((w) => w()));
        return made();
      },
    });
    return json(200, answer);
  }

  /** The job a request id names. Only an id this adapter made for this connection opens. */
  async function jobOf(conn: Connected, id: string): Promise<Job> {
    const parts = kit.refs.open(conn, "request", id);
    if (!parts) throw unknownJob();
    const job = await client(conn).job(parts[0]);
    if (!job) throw new AdapterError("not_found", "ServiceM8 no longer has this request.");
    return job;
  }
  const withdrawnKey = (job: Job) => `withdrawn:${job.uuid}`;

  /** quote-1.md §7.1: where the request stands. */
  async function requestState(conn: Connected, id: string) {
    const job = await jobOf(conn, id);
    const here = !job.active && (await kit.store.get(withdrawnKey(job))) !== null;
    return json(200, { id, state: stateOf(job, here) });
  }

  /** quote-1.md §7.2: withdrawn while the business has not taken it on (a quote not yet sent, nothing scheduled); 409 after. */
  async function withdraw(conn: Connected, id: string) {
    const job = await jobOf(conn, id);
    const state = stateOf(job, !job.active && (await kit.store.get(withdrawnKey(job))) !== null);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state !== "requested") throw new AdapterError("unavailable", "The business has already taken this request on; contact the business to change it.");
    await kit.store.set(withdrawnKey(job), "1", WITHDRAWN_MS);
    await client(conn).archiveJob(job.uuid);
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
export const adapter: AdapterModule = { id: "servicem8", create: (env, deps) => createAdapter(env, deps) };
