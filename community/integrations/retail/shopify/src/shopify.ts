/**
 * Shopify GraphQL Admin API client (https://shopify.dev/docs/api/admin-graphql), one per connection.
 *
 * Access, two ways, both made by the merchant alone in their own store (README: Connecting a store):
 *   client   an app the merchant creates in Shopify's Dev Dashboard and installs on their store: its client ID and
 *            secret are exchanged for an access token (client credentials grant, POST /admin/oauth/access_token),
 *            valid 24 hours (expires_in 86399). The token is kept sealed in the adapter's store (kit.secrets,
 *            under a name made from the shop and the app's credentials) for every instance to use, and asked again
 *            when it runs out or Shopify refuses it.
 *   token    a legacy custom app's Admin API access token (shpat_...), made in the store admin before Shopify
 *            stopped new ones on 2026-01-01: it does not expire.
 *
 * Every call is POST https://<shop>.myshopify.com/admin/api/<version>/graphql.json. A GraphQL answer can be HTTP 200
 * and still an error (`errors`, with `extensions.code` THROTTLED or ACCESS_DENIED); a mutation's refusals are in its
 * `userErrors`, read by the caller.
 */
import { AdapterError, type FetchLike } from "../../../kit/src/index.ts";

/** An answer Shopify refused that the contract has no word for (a missing scope, a GraphQL error); the caller decides. */
export class ShopifyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** BizPlug waits 8 seconds for a read call: a token, the store's catalog and a draft order calculation fit. */
const TIMEOUT_MS = 3_500;
const RECONNECT = "Shopify refused the saved credentials; create a new token or secret for the app in Shopify and connect again.";

export type Auth = { kind: "client"; clientId: string; clientSecret: string } | { kind: "token"; token: string };

/** Where access tokens from the client credentials grant are kept (orders.ts: sealed in the kit's store). */
export type TokenCache = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, token: string, ttlMs: number) => Promise<void>;
  forget: (key: string) => Promise<void>;
};

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text.slice(0, 300);
  }
}

/** A store's own address at Shopify: `name.myshopify.com`, from what a merchant may paste (its admin link, the name alone). */
export function shopDomain(v: string): string | null {
  let s = v.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const admin = /^admin\.shopify\.com$/.test(s) ? /\/store\/([a-z0-9][a-z0-9-]{0,59})/.exec(v.toLowerCase())?.[1] : null;
  if (admin) s = admin;
  if (/^[a-z0-9][a-z0-9-]{0,59}$/.test(s)) s = `${s}.myshopify.com`;
  return /^[a-z0-9][a-z0-9-]{0,59}\.myshopify\.com$/.test(s) ? s : null;
}

export class ShopifyClient {
  private readonly shop: string;
  private readonly auth: Auth;
  private readonly version: string;
  private readonly fetchImpl: FetchLike;
  private readonly cache: TokenCache;
  /** The name a token is kept under: the same shop and credentials, the same name. */
  private readonly key: string;

  constructor(shop: string, auth: Auth, version: string, fetchImpl: FetchLike, cache: TokenCache, key: string) {
    this.shop = shop;
    this.auth = auth;
    this.version = version;
    this.fetchImpl = fetchImpl;
    this.cache = cache;
    this.key = key;
  }

  private async send(url: string, init: { method: string; headers: Record<string, string>; body: string }): Promise<Response> {
    try {
      return await this.fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
    } catch {
      throw new AdapterError("upstream_unavailable", "Shopify did not answer in time.");
    }
  }

  /** The access token: the legacy app's own, or one from the client credentials grant (kept, or asked now). */
  async token(fresh = false): Promise<string> {
    if (this.auth.kind === "token") return this.auth.token;
    const kept = fresh ? null : await this.cache.get(this.key).catch(() => null);
    if (kept) return kept;
    const res = await this.send(`https://${this.shop}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: this.auth.clientId, client_secret: this.auth.clientSecret }).toString(),
    });
    const body = (await bodyOf(res)) as { access_token?: unknown; expires_in?: unknown; error?: unknown; error_description?: unknown } | null;
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Shopify's rate limit was reached; try again shortly.", 10);
    if (res.status >= 500) throw new AdapterError("upstream_unavailable", `Shopify answered ${res.status}.`);
    if (res.status === 404) throw new ShopifyError("not_found", "No Shopify store answers at this address.");
    if (!res.ok || typeof body?.access_token !== "string") {
      const why = typeof body?.error_description === "string" ? body.error_description : typeof body?.error === "string" ? body.error : `${res.status}`;
      throw new AdapterError("unauthorized", `${RECONNECT} (${String(why).slice(0, 120)})`);
    }
    // A minute early: never a token that runs out on the way.
    const seconds = typeof body.expires_in === "number" ? body.expires_in : 3600;
    await this.cache.set(this.key, body.access_token, Math.max(0, seconds - 60) * 1000).catch(() => undefined);
    return body.access_token;
  }

  /** One GraphQL call. Throws AdapterError for anything the contract can say, ShopifyError for what the caller judges. */
  async gql<T>(query: string, variables: Record<string, unknown> = {}, retried = false): Promise<T> {
    const token = await this.token();
    const res = await this.send(`https://${this.shop}/admin/api/${this.version}/graphql.json`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query, variables }),
    });
    const body = (await bodyOf(res)) as { data?: T; errors?: { message?: string; extensions?: { code?: string } }[] } | null;
    if (res.status === 401 && this.auth.kind === "client" && !retried) {
      // A token Shopify no longer takes (revoked, or run out early): one new one, once.
      await this.cache.forget(this.key).catch(() => undefined);
      return this.gql<T>(query, variables, true);
    }
    if (res.status === 401 || res.status === 403) throw new AdapterError("unauthorized", RECONNECT);
    if (res.status === 402 || res.status === 423) throw new AdapterError("upstream_unavailable", "The Shopify store is frozen or locked; its owner must reopen it.");
    if (res.status === 404) throw new ShopifyError("not_found", "No Shopify store answers at this address.");
    if (res.status === 429) throw new AdapterError("upstream_unavailable", "Shopify's rate limit was reached; try again shortly.", 10);
    if (!res.ok) throw new AdapterError("upstream_unavailable", `Shopify answered ${res.status}.`);
    const errors = Array.isArray(body?.errors) ? body.errors : [];
    if (errors.length) {
      const code = errors.find((e) => e?.extensions?.code)?.extensions?.code ?? "graphql";
      if (code === "THROTTLED") throw new AdapterError("upstream_unavailable", "Shopify's rate limit was reached; try again shortly.", 2);
      throw new ShopifyError(code, String(errors[0]?.message ?? "Shopify refused the query.").slice(0, 200));
    }
    if (!body || typeof body !== "object" || !body.data) throw new AdapterError("upstream_unavailable", "Shopify's answer was not in the documented form.");
    return body.data;
  }
}

/** A Shopify global id's number: gid://shopify/ProductVariant/44001 gives "44001". */
export const numericId = (gid: unknown): string | null => (typeof gid === "string" ? (/^gid:\/\/shopify\/[A-Za-z]+\/(\d{1,20})$/.exec(gid)?.[1] ?? null) : null);
export const gid = (type: "Product" | "ProductVariant" | "DraftOrder" | "Collection", id: string) => `gid://shopify/${type}/${id}`;

// ---------- The queries, with the fields this adapter reads (as documented for 2026-10) ----------

const IMAGE = "... on MediaImage { image { url } }";
const VARIANT = `fragment V on ProductVariant { id title price sku availableForSale inventoryQuantity inventoryPolicy inventoryItem { tracked } selectedOptions { name value } media(first: 1) { nodes { ${IMAGE} } } }`;
/** 25 products of 25 variants stay under Shopify's limit of 1,000 cost points for one query. */
export const PAGE = 25;
export const VARIANTS = 25;

export const Q = {
  scopes: "query Scopes { currentAppInstallation { accessScopes { handle } } }",
  shop: "query Shop { shop { name currencyCode taxesIncluded ianaTimezone url billingAddress { address1 address2 city zip provinceCode countryCodeV2 phone } } }",
  count: 'query Count { shop { name } productsCount(query: "status:active") { count } }',
  products: `query Menu($first: Int!, $after: String, $query: String) { products(first: $first, after: $after, query: $query, sortKey: TITLE) { pageInfo { hasNextPage endCursor } nodes { id title status description(truncateAt: 1000) hasOnlyDefaultVariant collections(first: 3) { nodes { id title image { url } } } media(first: 5) { nodes { ${IMAGE} } } variantsCount { count } variants(first: ${VARIANTS}) { nodes { ...V } } } } } ${VARIANT}`,
  basket: `query Basket($ids: [ID!]!) { nodes(ids: $ids) { __typename ... on Product { id title status hasOnlyDefaultVariant variants(first: 2) { nodes { ...V } } } ... on ProductVariant { ...V product { id title } } } } ${VARIANT}`,
  calculate: "mutation Calc($input: DraftOrderInput!) { draftOrderCalculate(input: $input) { calculatedDraftOrder { currencyCode taxesIncluded subtotalPriceSet { shopMoney { amount currencyCode } } totalTaxSet { shopMoney { amount currencyCode } } totalDiscountsSet { shopMoney { amount currencyCode } } totalShippingPriceSet { shopMoney { amount currencyCode } } totalPriceSet { shopMoney { amount currencyCode } } taxLines { title ratePercentage priceSet { shopMoney { amount currencyCode } } } } userErrors { field message } } }",
  create: "mutation Create($input: DraftOrderInput!) { draftOrderCreate(input: $input) { draftOrder { id name status totalPriceSet { shopMoney { amount currencyCode } } } userErrors { field message } } }",
  find: "query Find($query: String!) { draftOrders(first: 5, query: $query) { nodes { id name status tags totalPriceSet { shopMoney { amount currencyCode } } } } }",
  draft: "query Draft($id: ID!) { draftOrder(id: $id) { id name status updatedAt order { id cancelledAt closed displayFulfillmentStatus updatedAt } } }",
  remove: "mutation Remove($input: DraftOrderDeleteInput!) { draftOrderDelete(input: $input) { deletedId userErrors { field message } } }",
};

// The fields this adapter reads, as documented.
export type Money = { amount: string; currencyCode: string };
export type MoneyBag = { shopMoney: Money };
export type SVariant = {
  id: string;
  title?: string;
  /** A decimal as text ("129.00"), in the shop's currency. */
  price?: string | null;
  sku?: string | null;
  availableForSale?: boolean;
  inventoryQuantity?: number | null;
  inventoryPolicy?: "DENY" | "CONTINUE";
  inventoryItem?: { tracked?: boolean } | null;
  selectedOptions?: { name?: string; value?: string }[];
  media?: { nodes?: { image?: { url?: string } | null }[] };
  product?: { id: string; title?: string };
};
export type SProduct = {
  id: string;
  title?: string;
  status?: "ACTIVE" | "ARCHIVED" | "DRAFT" | "UNLISTED";
  description?: string;
  hasOnlyDefaultVariant?: boolean;
  collections?: { nodes?: { id: string; title?: string; image?: { url?: string } | null }[] };
  media?: { nodes?: { image?: { url?: string } | null }[] };
  variantsCount?: { count?: number };
  variants?: { nodes?: SVariant[] };
};
export type SShop = {
  name?: string;
  currencyCode?: string;
  taxesIncluded?: boolean;
  ianaTimezone?: string;
  url?: string;
  billingAddress?: { address1?: string | null; address2?: string | null; city?: string | null; zip?: string | null; provinceCode?: string | null; countryCodeV2?: string | null; phone?: string | null };
};
export type SCalculated = {
  currencyCode?: string;
  taxesIncluded?: boolean;
  subtotalPriceSet?: MoneyBag;
  totalTaxSet?: MoneyBag;
  totalDiscountsSet?: MoneyBag;
  totalShippingPriceSet?: MoneyBag;
  totalPriceSet?: MoneyBag;
  taxLines?: { title?: string; ratePercentage?: number | null; priceSet?: MoneyBag }[];
};
export type UserError = { field?: string[] | null; message?: string };
export type SDraft = {
  id: string;
  name?: string;
  status?: "OPEN" | "INVOICE_SENT" | "COMPLETED";
  updatedAt?: string;
  tags?: string[];
  totalPriceSet?: MoneyBag;
  order?: { id: string; cancelledAt?: string | null; closed?: boolean; displayFulfillmentStatus?: string; updatedAt?: string } | null;
};
