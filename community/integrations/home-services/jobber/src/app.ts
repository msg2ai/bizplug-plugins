/**
 * The quote/1 adapter for Jobber (DRAFT contract: ../../kit/contracts/quote-1.md).
 *
 *   connect   redirect (stay/1 §10): a short settings page of the adapter's own (currency, time zone, the postal
 *             codes served), then Jobber's OAuth sign-in with PKCE; a one-time code back to BizPlug
 *   services  Jobber's products and services (`productOrServices`), mapped by catalog.ts
 *   estimate  worked out here from those prices (the kit's priceEstimate), signed; Jobber has no estimate call
 *   request   host_confirms: finds the client by email or creates one (`clientCreate`), then creates a Jobber
 *             Request (`requestCreate`) with the job, the estimate, the customer's description, the address, the
 *             preferred dates and, when asked, an assessment at the wished time. The request's title carries a
 *             reference derived from the signed offer, so a retry finds the request instead of making a second one
 *   state     the request's `requestStatus`, its quotes and jobs (README: State mapping)
 *   withdraw  `requestArchive` while the business has not taken the request on
 *
 * What it keeps: nothing for a quote or a request (the quote travels in its signed offer, the request in its id).
 * For a connection, the refresh token Jobber issued at sign-in is sealed in the connection token, and the newest
 * access and refresh tokens are sealed in the store under the connection's id: Jobber rotates refresh tokens, so the
 * one in the token stops working after the first renewal and the store must survive a restart (README: Deploy).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  AdapterError,
  b64u,
  bad,
  cap,
  createKit,
  createQuoteApp,
  estimateBody,
  json,
  needsVisitBody,
  page,
  placeOnce,
  priceable,
  priceEstimate,
  quoteOffers,
  readCustomer,
  readEstimate,
  readJobRequest,
  readQuoteMethod,
  unknownJob,
  type AdapterModule,
  type Conn,
  type Env,
  type EstimateRequest,
  type FetchLike,
  type JobState,
  type Kv,
  type QuoteService,
} from "../../../kit/src/index.ts";
import { mapCatalog } from "./catalog.ts";
import { loadConfig } from "./config.ts";
import { allProducts, JobberClient, JobberError, Q, refusedBy, requestTokens, type Access, type JobberAccount, type JobberDeps, type JobberRequest, type SavedTokens } from "./jobber.ts";

/** A connection, as its token carries it: sealed inside the connection token BizPlug holds, and kept nowhere else. */
export type Connection = {
  accountId: string;
  accountName: string;
  /** The refresh token Jobber issued at sign-in; empty when it did not fit in the token. The store holds the newest. */
  refresh: string;
  currency: string;
  timeZone: string;
  /** The postal codes served (a code, or its beginning ending in *). Empty: no area is checked. */
  postalCodes: string[];
};
type Connected = Conn<Connection>;
type Settings = Pick<Connection, "currency" | "timeZone" | "postalCodes">;

export type Deps = { store?: Kv; fetch?: FetchLike; now?: () => number; sleep?: (ms: number) => Promise<void> };

const OFFER_MS = 10 * 60_000;
const CATALOG_TTL_MS = 5 * 60_000;
const ESTIMATE_FRESH_MS = 60_000;
const MAX_CACHED = 2_000;
const CODE_MS = 10 * 60_000;
const PENDING_MS = CODE_MS + 60_000;
/** A connection's tokens are kept this long after they were last written; every renewal writes them again. */
const TOKENS_MS = 100 * 86_400_000;
/** A withdrawal is remembered this long, so an archived request reads `cancelled` rather than `declined`. */
const WITHDRAWN_MS = 400 * 86_400_000;
const COOKIE = "bizplug_jobber";
const ATTEMPT_ID = /^[A-Za-z0-9_-]{16,64}$/;
export const CURRENCIES = ["USD", "CAD", "GBP", "AUD", "NZD", "EUR", "ZAR"];
const MAX_POSTAL_CODES = 100;

const sha256 = (s: string) => createHash("sha256").update(s).digest("base64url");
const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const validZone = (z: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: z });
    return /^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/.test(z);
  } catch {
    return false;
  }
};

/** A UTC instant as the local date and time Jobber's schedule takes (`LocalDateTimeAttributes`). */
export function localDateTime(iso: string, timeZone: string): { date: string; time: string; timezone: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date(iso)).map((p) => [p.type, p.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}:${parts.second}`, timezone: timeZone };
}

/** The settings page's answers, checked. Throws a 400 with the reason. */
export function readSettings(q: URLSearchParams): Settings {
  const currency = (q.get("currency") ?? "").trim().toUpperCase();
  if (!CURRENCIES.includes(currency) || !priceable(currency)) throw bad(`Choose the currency your Jobber prices are in (${CURRENCIES.join(", ")}).`);
  const timeZone = (q.get("time_zone") ?? "").trim();
  if (!validZone(timeZone)) throw bad("Give your time zone as a name such as America/Chicago or Europe/London.");
  const postalCodes = [...new Set((q.get("postal_codes") ?? "").split(/[,;\n]+/).map((x) => x.trim().toUpperCase().replace(/\s+/g, " ")).filter(Boolean))];
  if (postalCodes.length > MAX_POSTAL_CODES || postalCodes.some((x) => !/^[A-Z0-9][A-Z0-9 -]{0,10}\*?$/.test(x))) throw bad(`List at most ${MAX_POSTAL_CODES} postal codes, separated by commas; a code's beginning may end in * (787*, SW1*).`);
  return { currency, timeZone, postalCodes };
}

/** A sign-in on its way: which browser started it, where BizPlug wants it back, and what was chosen on the settings page. */
type Attempt = { browserHash: string; state: string; returnUrl: string; expiresAt: number; settings?: Settings; verifier?: string };
/** What a one-time code stands for, until BizPlug exchanges it. */
type Handover = { id: string; label: string; stateHash: string; at: number; account: JobberAccount; refresh: string; settings: Settings };

/** Jobber's request state, its quotes and jobs, in quote/1's words (README: State mapping). */
export function stateOf(r: Pick<JobberRequest, "requestStatus" | "quotes" | "jobs">, withdrawn: boolean): JobState {
  const s = String(r.requestStatus ?? "").toLowerCase();
  const quotes = r.quotes?.nodes ?? [];
  if (r.jobs?.nodes?.length || quotes.some((q) => /approved|converted/i.test(q.quoteStatus))) return "accepted";
  if (s === "archived") return withdrawn ? "cancelled" : "declined";
  if (s === "completed") return "completed";
  if (quotes.some((q) => /awaiting_response|changes_requested|sent/i.test(q.quoteStatus))) return "quoted";
  if (s === "converted") return "quoted";
  if (s === "upcoming" || s === "today" || s === "overdue") return "scheduled";
  if (s === "unscheduled" || s === "assessment_completed" || quotes.length) return "reviewing";
  return "requested";
}

export function createJobber(env: Env, deps: Deps = {}) {
  const cfg = loadConfig(env);
  const kit = createKit<Connection>(cfg, deps);
  const offers = quoteOffers(kit);
  const { now } = kit;
  // Jobber rotates refresh tokens: kept in memory, a restart would end every connection once its first renewal ran.
  if (!cfg.local && !kit.store.durable)
    throw new Error("Jobber's renewed tokens must survive a restart: set STORE_URL=file:./data/adapters.db for one machine, or a redis:// or mongodb:// address for several (kit/README.md: The store)");
  const basePath = cfg.baseUrl.pathname.replace(/\/$/, "");
  const cache = new Map<string, { at: number; services: QuoteService[] }>();

  async function kept<V>(key: string): Promise<V | null> {
    const text = await kit.secrets.get(key);
    if (text === null) return null;
    try {
      return JSON.parse(text) as V;
    } catch {
      return null;
    }
  }
  const keep = (key: string, value: unknown, ttlMs?: number) => kit.secrets.set(key, JSON.stringify(value), ttlMs);

  const tokensKey = (id: string) => `oauth:${id}`;
  const tokens = {
    read: (id: string) => kept<SavedTokens>(tokensKey(id)),
    write: (id: string, saved: SavedTokens, ttlMs = TOKENS_MS) => keep(tokensKey(id), saved, ttlMs),
    claim: (id: string, ms: number) => kit.store.add(`renewing:${id}`, "1", ms),
    release: (id: string) => kit.store.delete(`renewing:${id}`),
    forget: (id: string) => kit.store.delete(tokensKey(id)),
    ended: (id: string) => kit.revoked(id, { fresh: true }),
  };
  const jobberDeps: JobberDeps = { graphqlUrl: cfg.graphqlUrl, apiVersion: cfg.apiVersion, app: cfg.oauth, fetch: kit.fetch, now, tokens, renewing: new Map(), ...(deps.sleep ? { sleep: deps.sleep } : {}) };
  const clientOf = (conn: Connected) => new JobberClient(jobberDeps, { connectionId: conn.id, ...(conn.refresh ? { fallbackRefresh: conn.refresh } : {}) });

  /** A Jobber refusal on a read, in the contract's words. */
  const upstream = (e: unknown) => (e instanceof JobberError ? new AdapterError("upstream_unavailable", `Jobber refused the request (${e.status}).`) : e);

  async function catalogOf(conn: Connected, maxAge = CATALOG_TTL_MS): Promise<QuoteService[]> {
    const hit = cache.get(conn.id);
    if (hit && now() - hit.at < maxAge && now() >= hit.at) return hit.services;
    let services: QuoteService[];
    try {
      services = mapCatalog(await allProducts(clientOf(conn)), conn.currency).services;
    } catch (e) {
      throw upstream(e);
    }
    cache.delete(conn.id);
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(conn.id, { at: now(), services });
    return services;
  }

  const labelOf = (name: string, n: number) => cap(`Jobber: ${name} (${n} service${n === 1 ? "" : "s"})`, 120);

  // ---------- quote/1 ----------

  async function status(conn: Connected) {
    const d = await clientOf(conn).gql<{ account: JobberAccount }>(Q.account).catch((e) => Promise.reject(upstream(e)));
    const services = await catalogOf(conn, 0);
    return json(200, { ok: true, label: labelOf(d.account?.name ?? conn.accountName, services.length), services: services.length, billing: { state: "free" } });
  }

  async function location(conn: Connected) {
    return json(200, {
      id: conn.accountId,
      name: conn.accountName,
      currency: conn.currency,
      timezone: conn.timeZone,
      ...(conn.postalCodes.length ? { service_area: { postal_codes: conn.postalCodes } } : {}),
      methods: ["host_confirms"],
      visits: true,
    });
  }

  async function services(conn: Connected) {
    // Jobber's prices are before tax: the tax rate is set on the business's own quote.
    return json(200, { currency: conn.currency, minor_unit: true, prices_include_tax: false, services: await catalogOf(conn) });
  }

  async function estimate(conn: Connected, body: Record<string, unknown>) {
    const est = readEstimate(body, now());
    const priced = priceEstimate(await catalogOf(conn, ESTIMATE_FRESH_MS), est, conn.postalCodes);
    if (priced.state === "unavailable") return json(200, priced);
    const rest = priced.state === "estimate" ? estimateBody(priced, conn.currency, { taxIncluded: false, visits: true }) : needsVisitBody(priced, { visits: true });
    return json(200, { state: priced.state, offer: offers.sign({ ...offers.draft(conn, est, { validMs: OFFER_MS }), ...rest }) });
  }

  const money = (minor: number, currency: string) => new Intl.NumberFormat("en", { style: "currency", currency }).format(minor / 10 ** (new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2));

  /** The Jobber request's title: what the job is, and the reference that finds it again. */
  const titleOf = (names: string[], ref: string) => `${cap(names.join(", ") || "Job request", 120)} (BizPlug ${ref})`;

  async function request(conn: Connected, body: Record<string, unknown>) {
    const method = readQuoteMethod(body);
    const { offer, key } = offers.read(conn, body.offer);
    const est: EstimateRequest = readEstimate(body, now());
    if (!offers.same(offer, est)) throw bad("The job is not the one estimated.");
    const extras = readJobRequest(body, est, { requireAddress: true, visits: true, now: now() });
    const customer = readCustomer(body);
    const ref = key.slice(0, 12);
    const c = clientOf(conn);
    const signed = offer.estimate as { state: string; reason?: string };
    const signedPrice = offer.price as { total: number; basis: string; taxes_extra?: boolean } | undefined;
    const answer = await placeOnce(kit.store, {
      key,
      method,
      expired: offers.expired(offer),
      name: cfg.name,
      work: async () => {
        // 1. The client, by email; a request an earlier attempt made (its answer lost on the way) is found by its reference.
        const email = customer.email.toLowerCase();
        const found = await c.gql<{ clients: { nodes: { id: string; emails?: { address?: string }[] }[] } }>(Q.clientsByEmail, { term: email }).catch((e) => Promise.reject(upstream(e)));
        let clientId = found.clients?.nodes?.find((n) => n.emails?.some((m) => String(m.address ?? "").toLowerCase() === email))?.id ?? "";
        if (clientId) {
          const theirs = await c.gql<{ requests: { nodes: JobberRequest[] } }>(Q.clientRequests, { clientId }).catch((e) => Promise.reject(upstream(e)));
          const earlier = theirs.requests?.nodes?.find((r) => String(r.title ?? "").includes(`(BizPlug ${ref})`));
          if (earlier) return answerOf(conn, earlier.id, extras.bookVisit);
        }
        // 2. Still offered as estimated: else nothing is sent and the customer is asked to estimate again.
        const catalog = await catalogOf(conn, 0);
        const again = priceEstimate(catalog, est, conn.postalCodes);
        if (again.state === "unavailable") throw new AdapterError("unavailable", `Something in the job is no longer offered (${again.problems[0].reason}); ask for a new estimate.`);
        if (again.state !== signed.state || (again.state === "estimate" && signedPrice && again.subtotal !== signedPrice.total)) throw new AdapterError("unavailable", "The business's prices changed since the estimate; ask for a new one.");
        // 3. A new client when none has this email, with the job's address as its property.
        const a = extras.address!;
        if (!clientId) {
          const [first, ...rest] = customer.name.split(" ");
          const made = await c.gql<{ clientCreate: { client?: { id: string } | null; userErrors?: { message?: string }[] } }>(Q.clientCreate, {
            input: {
              firstName: first,
              lastName: rest.join(" ") || first,
              emails: [{ description: "MAIN", primary: true, address: customer.email }],
              ...(customer.phone ? { phones: [{ description: "MOBILE", primary: true, number: customer.phone }] } : {}),
              properties: [{ address: { street1: a.line1, ...(a.line2 ? { street2: a.line2 } : {}), city: a.city, ...(a.region ? { province: a.region } : {}), postalCode: a.postal_code, ...(a.country ? { country: a.country } : {}) } }],
            },
          }).catch((e) => Promise.reject(e instanceof JobberError ? bad(`Jobber refused the new client (${e.status}).`) : e));
          const refused = refusedBy(made.clientCreate);
          if (refused || !made.clientCreate?.client?.id) throw bad(`Jobber refused the new client${refused ? `: ${refused.messages[0]}` : ""}.`);
          clientId = made.clientCreate.client.id;
        }
        // 4. The request, with everything the business needs to price and confirm it.
        const byId = new Map(catalog.map((s) => [s.id, s]));
        const lines = (offer.lines as { service: string; name: string; quantity: number; unit?: string; total: number; from?: boolean; add_ons: { name: string; price: number }[] }[] | undefined) ?? [];
        const jobItems = est.items.map((l) => {
          const s = byId.get(l.service);
          const priced = lines.find((x) => x.service === l.service && x.quantity === l.quantity);
          const addOns = l.add_ons.map((id) => s?.add_ons?.find((x) => x.id === id)?.name ?? id);
          return {
            label: cap(`${s?.name ?? l.service} x ${l.quantity}${s?.price.unit ? ` ${s.price.unit}` : ""}`, 200),
            answerText: cap([priced ? `${priced.from ? "from " : ""}${money(priced.total, conn.currency)}` : "priced on request", addOns.length ? `add-ons: ${addOns.join(", ")}` : ""].filter(Boolean).join("; "), 500),
          };
        });
        const estimateText =
          signed.state === "estimate" && signedPrice
            ? `${signedPrice.basis === "from" ? "From " : ""}${money(signedPrice.total, conn.currency)}${signedPrice.taxes_extra ? " plus tax" : ""}, worked out from your Jobber prices. An estimate shown to the customer, not a final price.`
            : `Needs a visit or a call: ${signed.reason ?? "priced on request"}`;
        const sections = [
          { label: "Job", items: jobItems },
          { label: "Estimate", items: [{ label: "Estimate given in the chat", answerText: estimateText }] },
          ...(extras.description ? [{ label: "In the customer's words", items: [{ label: "Description", answerText: extras.description }] }] : []),
          ...(est.answers ? [{ label: "Answers", items: Object.entries(est.answers).map(([k, v]) => ({ label: k, answerText: String(v) })) }] : []),
          ...(est.preferred_dates ? [{ label: "Preferred dates", items: [{ label: "Dates", answerText: est.preferred_dates.join(", ") }] }] : []),
          {
            label: "Contact and address",
            items: [
              { label: "Customer", answerText: [customer.name, customer.email, customer.phone].filter(Boolean).join(", ") },
              { label: "Address", answerText: [a.line1, a.line2, a.city, a.region, a.postal_code, a.country].filter(Boolean).join(", ") },
            ],
          },
          { label: "BizPlug", items: [{ label: "Reference", answerText: ref }] },
        ];
        const names = est.items.map((l) => byId.get(l.service)?.name ?? l.service);
        let made: { requestCreate: { request?: { id: string } | null; userErrors?: { message?: string }[] } };
        try {
          made = await c.gql(Q.requestCreate, {
            input: {
              clientId,
              title: titleOf(names, ref),
              requestDetails: { form: { sections } },
              ...(extras.bookVisit ? { assessment: { instructions: cap(`Assessment visit asked for via BizPlug. ${estimateText}`, 500), schedule: { startAt: localDateTime(extras.bookVisit.start, conn.timeZone) } } } : {}),
            },
          });
        } catch (e) {
          // A GraphQL error is Jobber refusing the request as written: certainly nothing was made.
          if (e instanceof JobberError) throw bad(`Jobber refused the request (${e.messages[0] ?? e.status}).`);
          throw e;
        }
        const refused = refusedBy(made.requestCreate);
        if (refused) throw bad(`Jobber refused the request: ${refused.messages[0]}.`);
        const id = made.requestCreate?.request?.id;
        if (typeof id !== "string" || !id) throw new AdapterError("upstream_unavailable", "Jobber's answer to the request had no id.");
        return answerOf(conn, id, extras.bookVisit);
      },
    });
    return json(200, answer);
  }

  function answerOf(conn: Connected, jobberId: string, visit?: { start: string }) {
    return { state: "requested", id: kit.refs.mint(conn, "request", [jobberId]), ...(visit ? { visit: { state: "requested", start: visit.start } } : {}) };
  }

  async function requestOf(conn: Connected, id: string): Promise<JobberRequest> {
    const parts = kit.refs.open(conn, "request", id);
    if (!parts) throw unknownJob();
    let d: { request: JobberRequest | null };
    try {
      d = await clientOf(conn).gql(Q.request, { id: parts[0] });
    } catch (e) {
      // A request deleted in Jobber cannot be looked up any more.
      if (e instanceof JobberError) throw new AdapterError("not_found", "Jobber no longer has this request.");
      throw e;
    }
    if (!d.request) throw new AdapterError("not_found", "Jobber no longer has this request.");
    return d.request;
  }

  const withdrawnKey = (conn: Connected, jobberId: string) => `withdrawn:${conn.id}:${sha256(jobberId)}`;

  async function requestState(conn: Connected, id: string) {
    const r = await requestOf(conn, id);
    const withdrawn = (await kit.store.get(withdrawnKey(conn, r.id))) !== null;
    const updated = r.updatedAt && !Number.isNaN(Date.parse(r.updatedAt)) ? new Date(Date.parse(r.updatedAt)).toISOString().replace(/\.\d{3}Z$/, "Z") : undefined;
    return json(200, { id, state: stateOf(r, withdrawn), ...(updated ? { updated_at: updated } : {}) });
  }

  async function withdraw(conn: Connected, id: string) {
    const r = await requestOf(conn, id);
    const withdrawn = (await kit.store.get(withdrawnKey(conn, r.id))) !== null;
    const state = stateOf(r, withdrawn);
    if (state === "cancelled") return json(200, { state: "cancelled" });
    if (state !== "requested") throw new AdapterError("unavailable", "The business has already taken this request on; contact the business to change it.");
    // Remembered first: once archived, the request reads as withdrawn by the customer, not declined by the business.
    await kit.store.set(withdrawnKey(conn, r.id), "1", WITHDRAWN_MS);
    let done: { requestArchive?: { userErrors?: { message?: string }[] } };
    try {
      done = await clientOf(conn).gql(Q.requestArchive, { id: r.id });
    } catch (e) {
      await kit.store.delete(withdrawnKey(conn, r.id)).catch(() => undefined);
      throw upstream(e);
    }
    const refused = refusedBy(done.requestArchive);
    if (refused) {
      await kit.store.delete(withdrawnKey(conn, r.id)).catch(() => undefined);
      throw new AdapterError("unavailable", `Jobber did not archive the request: ${refused.messages[0]}.`);
    }
    return json(200, { state: "cancelled" });
  }

  // ---------- connecting (stay/1 §10, redirect) ----------

  const cookieOf = (attemptId: string, value: string, maxAge: number) => `${COOKIE}_${attemptId}=${value}; Max-Age=${maxAge}; Path=${basePath || "/"}; HttpOnly; Secure; SameSite=Lax`;
  const html = (status: number, title: string, inner: string, headers: Record<string, string> = {}) =>
    new Response(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#1d1d1f}label{display:block;margin-top:1rem;font-weight:600}input,select,textarea{width:100%;font:inherit;padding:.4rem;margin-top:.25rem;box-sizing:border-box}small{color:#555;font-weight:400}button{margin-top:1.5rem;font:inherit;padding:.6rem 1.2rem}.err{color:#b00020}</style></head><body>${inner}</body></html>`,
      { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'", ...headers } },
    );
  const again = "This connection attempt has expired or was already used. Start again from Integrations in your BizPlug portal.";

  function settingsPage(attemptId: string, values: URLSearchParams | null, error = "") {
    const v = (k: string, d = "") => esc(values?.get(k) ?? d);
    const chosen = values?.get("currency") ?? "USD";
    return `<h1>Connect Jobber to BizPlug</h1><p>Three settings Jobber does not give to apps. Then you sign in to Jobber and approve the connection there.</p>${error ? `<p class="err">${esc(error)}</p>` : ""}
<form method="get" action="${esc(`${basePath}/connect/continue`)}"><input type="hidden" name="attempt" value="${esc(attemptId)}">
<label>Currency of your Jobber prices<select name="currency">${CURRENCIES.map((c) => `<option${c === chosen ? " selected" : ""}>${c}</option>`).join("")}</select></label>
<label>Your time zone <small>(for visit times; for example America/Chicago)</small><input name="time_zone" required value="${v("time_zone", "America/New_York")}"></label>
<label>Postal codes you serve <small>(optional, separated by commas; a beginning may end in *, such as 787* or SW1*. Empty: estimates for any address.)</small><textarea name="postal_codes" rows="3">${v("postal_codes")}</textarea></label>
<button type="submit">Continue to Jobber</button></form>`;
  }

  /** The browser's cookie for an attempt, and the attempt, when they belong together. */
  async function attemptOf(req: Request, attemptId: string): Promise<Attempt | null> {
    if (!ATTEMPT_ID.test(attemptId)) return null;
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}_${attemptId}=([A-Za-z0-9_-]{16,128})(?:;|$)`).exec(req.headers.get("cookie") ?? "")?.[1] ?? "";
    const attempt = await kept<Attempt>(`attempt:${attemptId}`);
    if (!attempt || attempt.expiresAt <= now() || !cookie || !same(sha256(cookie), attempt.browserHash)) return null;
    return attempt;
  }

  /** Step 1: BizPlug sent the business's browser here. The settings page, for this browser only. */
  async function connectStart(url: URL) {
    const state = url.searchParams.get("state") ?? "";
    const returnUrl = url.searchParams.get("return_url") ?? "";
    const invalid = "This connection link is not valid, has expired or was already opened. Start again from Integrations in your BizPlug portal.";
    const checked = await kit.signatures.connectState(state, returnUrl);
    if (!checked) return page(400, invalid);
    const life = checked.expiresAt - now();
    if (!(await kit.store.add(`state:${sha256(state)}`, "1", life))) return page(400, invalid);
    const id = b64u(randomBytes(24));
    const browser = b64u(randomBytes(24));
    await keep(`attempt:${id}`, { browserHash: sha256(browser), state, returnUrl, expiresAt: checked.expiresAt } satisfies Attempt, life);
    return html(200, "Connect Jobber", settingsPage(id, null), { "set-cookie": cookieOf(id, browser, Math.max(1, Math.floor(life / 1000))) });
  }

  /** Step 1b: the settings, checked; on to Jobber's sign-in with PKCE. */
  async function connectContinue(req: Request, url: URL) {
    const attemptId = url.searchParams.get("attempt") ?? "";
    const attempt = await attemptOf(req, attemptId);
    if (!attempt) return page(400, again);
    let settings: Settings;
    try {
      settings = readSettings(url.searchParams);
    } catch (e) {
      if (e instanceof AdapterError) return html(400, "Connect Jobber", settingsPage(attemptId, url.searchParams, e.message));
      throw e;
    }
    const verifier = b64u(randomBytes(48));
    await keep(`attempt:${attemptId}`, { ...attempt, settings, verifier } satisfies Attempt, attempt.expiresAt - now());
    const to = new URL(cfg.oauth.authorizeUrl);
    to.searchParams.set("response_type", "code");
    to.searchParams.set("client_id", cfg.oauth.clientId);
    to.searchParams.set("redirect_uri", cfg.oauth.redirectUri);
    to.searchParams.set("state", attemptId);
    to.searchParams.set("code_challenge", sha256(verifier));
    to.searchParams.set("code_challenge_method", "S256");
    return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }

  /** Step 3: Jobber sent the browser back with its code. Exchange it, check the account, then back to BizPlug with a code of our own. */
  async function connectCallback(req: Request, url: URL) {
    const attemptId = url.searchParams.get("state") ?? "";
    const jobberCode = url.searchParams.get("code") ?? "";
    // Jobber's App Marketplace "Connect" button arrives with no state: there is no BizPlug plug-in to connect it to.
    if (!attemptId) return page(400, "To connect Jobber to your plug-in, start from Integrations in your BizPlug portal.");
    if (url.searchParams.get("error") || !jobberCode || jobberCode.length > 4096) return page(400, "Jobber did not authorize the connection. Start again from Integrations in your BizPlug portal.");
    const attempt = await attemptOf(req, attemptId);
    if (!attempt || !attempt.settings || !attempt.verifier || !(await kit.store.add(`returned:${attemptId}`, "1", attempt.expiresAt - now()))) return page(400, again);
    await kit.store.delete(`attempt:${attemptId}`);
    const code = b64u(randomBytes(32));
    let connectionId = "";
    try {
      let issued;
      try {
        issued = await requestTokens(kit.fetch, cfg.oauth, { code: jobberCode, verifier: attempt.verifier }, now());
      } catch (e) {
        if (e instanceof JobberError) throw bad("Jobber refused the authorization code.");
        throw e;
      }
      // Checked with the access just issued, before anything is kept: the account, and something to offer.
      const fresh = new JobberClient(jobberDeps, { token: issued.access } satisfies Access);
      const account = (await fresh.gql<{ account: JobberAccount }>(Q.account)).account;
      if (!account?.id) throw bad("Jobber did not say which account this is.");
      const { services } = mapCatalog(await allProducts(fresh), attempt.settings.currency);
      if (!services.length) throw bad("This Jobber account has no visible service to offer. Add your services under Settings, Products & Services in Jobber, then connect again.");
      connectionId = kit.tokens.newId();
      await tokens.write(connectionId, issued, PENDING_MS);
      const accountName = cap(String(account.name ?? "Jobber account"), 80);
      await keep(`code:${sha256(code)}`, { id: connectionId, label: labelOf(accountName, services.length), stateHash: sha256(attempt.state), at: now(), account: { id: account.id, name: accountName }, refresh: issued.refresh, settings: attempt.settings } satisfies Handover, CODE_MS);
    } catch (e) {
      if (connectionId) await tokens.forget(connectionId).catch(() => undefined);
      if (!(e instanceof AdapterError)) console.error(`${cfg.name}: a sign-in could not be completed`, e instanceof Error ? e.name : typeof e);
      return page(e instanceof AdapterError && e.code === "invalid_request" ? 400 : 502, `${e instanceof AdapterError ? e.message : "The connection could not be completed."} Start again from Integrations in your BizPlug portal.`);
    }
    const back = new URL(attempt.returnUrl);
    back.searchParams.set("state", attempt.state);
    back.searchParams.set("code", code);
    return new Response(null, { status: 302, headers: { location: back.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer", "set-cookie": cookieOf(attemptId, "", 0) } });
  }

  /** Step 4: BizPlug exchanges our one-time code for the connection token. */
  async function connectToken(body: Record<string, unknown>) {
    const { code, state } = body;
    if (typeof code !== "string" || !code || code.length > 512 || typeof state !== "string" || !state) throw bad("code and state are required.");
    const refused = () => bad("The code is unknown, used or expired; connect again.");
    const name = sha256(code);
    const handover = await kept<Handover>(`code:${name}`);
    if (!handover || !(await kit.store.add(`exchanged:${name}`, "1", CODE_MS))) throw refused();
    await kit.store.delete(`code:${name}`);
    if (!same(sha256(state), handover.stateHash) || now() - handover.at >= CODE_MS) {
      await tokens.forget(handover.id);
      throw refused();
    }
    const saved = await tokens.read(handover.id);
    if (!saved) throw bad("The connection took too long to complete; connect again.");
    await tokens.write(handover.id, saved);
    const conn: Connected = { id: handover.id, accountId: handover.account.id, accountName: handover.account.name, refresh: handover.refresh, ...handover.settings };
    let token: string;
    try {
      token = kit.tokens.issue(conn);
    } catch {
      // A refresh token too long to travel in the connection token: the store alone holds it.
      token = kit.tokens.issue({ ...conn, refresh: "" });
    }
    return json(200, { connection_token: token, label: handover.label });
  }

  async function disconnected(conn: Connected) {
    cache.delete(conn.id);
    // Jobber is told too, so the app's access to the account ends there (appDisconnect); not required to succeed.
    await clientOf(conn).gql(Q.appDisconnect).catch(() => undefined);
    try {
      await tokens.forget(conn.id).catch(() => tokens.forget(conn.id));
    } catch (e) {
      console.error(`${cfg.name}: connection ${conn.id} was disconnected, but its tokens could not be removed from the store (entry oauth:${conn.id}).`, e instanceof Error ? e.name : typeof e);
      throw e;
    }
  }

  const handle = createQuoteApp<Connection>(kit, {
    connectToken,
    pages: async (req, url, path) => (path === "/connect" ? connectStart(url) : path === "/connect/continue" ? connectContinue(req, url) : path === "/oauth/callback" ? connectCallback(req, url) : null),
    disconnected,
    status,
    location,
    services,
    estimate,
    request,
    requestState,
    withdraw,
  });
  const notes = [`Jobber API version ${cfg.apiVersion}; OAuth redirect ${cfg.oauth.redirectUri}`];
  if (!kit.store.durable) notes.push("no STORE_URL: connections end when this process stops (Jobber rotates refresh tokens)");
  return { handle, cfg, kit, notes, contract: "quote/1" };
}

/** The adapter as a server runs it (../../../kit/src/server.ts). */
/**
 * Outside development Jobber needs its OAuth app and a store that keeps renewed tokens: served with other adapters
 * (server.mts) without them it is skipped with a log line, not a failed start (kit/src/server.ts `needs`).
 */
export const jobber: AdapterModule = {
  id: "jobber",
  needs: { env: ["JOBBER_CLIENT_ID", "JOBBER_CLIENT_SECRET"], durableStore: true },
  create: (env, deps) => createJobber(env, deps),
};
