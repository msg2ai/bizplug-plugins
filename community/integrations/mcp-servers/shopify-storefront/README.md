# BizPlug adapter for a Shopify store's own MCP endpoint

An open-source adapter that serves a Shopify store's catalog (products, sizes and colours, prices, what can be
bought) to its BizPlug plug-in, prices a customer's basket with the store's own cart and a signed quote, and sends the
customer to the store's own checkout to finish. It follows BizPlug's [`order/1` contract](../../kit/contracts/order-1.md)
(**DRAFT**) and is built on the [adapter kit](../../kit/README.md): no database, no dependencies, nothing to build.

A business connects with **its store's address and nothing else**: no app to create in Shopify, no key. The adapter
asks the store's `https://{store}/api/ucp/mcp`, the endpoint every Shopify store answers shopping assistants on, with
the kit's [`McpClient`](../../kit/src/mcp.ts). The [Shopify adapter](../../retail/shopify/) over the Admin API is the
other way: it needs an app's credentials, and it sees stock counts and makes draft orders the shop confirms.

**Not ready for a business yet. Three things are missing:**

- **BizPlug's order plug-ins use `partner_link` from plug-in version 0.124.0 only** (in review at BizPlug on 11 December 2026, not released). A plug-in on an
  older version connected to this adapter shows the catalog and a signed price, and the order still goes to the
  shop as a request by email.
- **No sign-in is sent to Shopify,** so the adapter has Shopify's lowest limits, shared with everybody who sends
  none. Shopify's page says: "Don't use unauthenticated requests for production traffic." Signed requests
  (HTTP Message Signatures, ECDSA P-256, against a key in the agent profile) are not built here.
- **It is deployed nowhere.** `listing/shopify-storefront.json` is a draft with a placeholder address.

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo                                          # with a stand-in for a store: nothing leaves your machine
npm run demo -- --store your-store.com                # a real store, read only: connect, catalog, search
npm run demo -- --store your-store.com --cart         # and a quote and an order, which make a cart on the store
npm test                                              # what the adapter promises BizPlug, against the stand-in
npm run dev                                           # the adapter alone on http://127.0.0.1:8787
```

A cart is only a basket on the store: nobody pays for it, nothing is reserved, and one nobody opens ends by itself.
From your machine the store is named Shopify's own sample agent profile, because it could not read one on
`localhost`.

## What a business enters

| Field | What it is |
| --- | --- |
| `store` | The store's address, as its customers type it (`your-store.com`) or its `your-store.myshopify.com` one. |
| `timezone` | The store's time zone, such as `Europe/Lisbon`. The endpoint does not say it. |
| `name` (optional) | The name shown for the connection. Empty: the address. |
| `country` (optional) | Two letters, such as `US`: where the store's customers are, for its prices and what it sells there. Empty: the store decides. |
| `prices_include_tax` (optional) | `yes` when the store's prices already hold its tax (most of Europe), `no` when tax is added at checkout (the United States). Default `no`. The endpoint does not say it. |

Anybody can type any store's address: the catalog of a store is public. A connection gives no control over a store.

## What a customer gets

| | |
| --- | --- |
| Menu | The store's products, at most 500, each with at most 10 of its variants (what the store's search answers), their attributes, SKU, photo and whether they can be bought. No stock counts and no collections: the endpoint gives neither. |
| Quote | The basket is put in a cart on the store, and **the cart's own prices are signed**. The catalog can call something available that the cart then refuses (a subscription, a free gift): that is answered per line as `sold_out`, and fewer in stock than asked as `insufficient_stock` with the number the store kept. |
| What the price is | The items' total, exactly. Delivery, and tax where `prices_include_tax` is `no`, are added on the store's checkout, where the customer sees the final amount before paying. A cart whose total is not the sum of its lines (a discount the store applies) is answered `unknown`, never rounded or guessed. |
| Order | `partner_link` only: `{ "state": "redirect", "url": "<base_url>/go/..." }`. The link is this adapter's own, works for 24 hours, forwards only to the cart's checkout address sealed inside it, and ends when the business disconnects. The customer chooses delivery and pays on the store. |

No name, email or phone of a customer is sent to the store. There is no order state to read here: the order is
made on the store, by the customer.

## What is kept, and where

| What | Where |
| --- | --- |
| The store's address and what the business typed | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| A quote | Nowhere: it is in the signed offer, with the cart's id. |
| A cart | On the store. One is made for each quote; one that was never opened ends by itself (the demo store gave it 30 days). |
| "This quote already gave its link" | The store, for 24 hours, under a name made from the quote. Nothing of the customer, the basket or the price. |
| What a store's server answered to the handshake | The store, for an hour, by the store's address: its protocol version, never a credential. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says
when to give it a file, Redis or MongoDB.

## From a store's tools to `order/1`

| `order/1` | The store's tool |
| --- | --- |
| `POST /v1/connect`, `GET /v1/status` | `search_catalog`, 5 products: the store answers, and in which currency |
| `GET /v1/location` | None: what the business typed |
| `GET /v1/menu` (`q`, `truncated`) | `search_catalog`, four pages of 125 at most. `category` answers 400 |
| `POST /v1/quote` | `lookup_catalog` (10 ids a call) for names and variants, then `create_cart`; `cancel_cart` when the cart cannot be quoted |
| `POST /v1/order` | `get_cart`: the quoted cart, checked again against the signed total |
| `GET /v1/order/{id}`, `DELETE`, `/confirm` | Not served |

Sources: Shopify's [Storefront Catalog MCP](https://shopify.dev/docs/agents/catalog/storefront-catalog),
[Cart MCP](https://shopify.dev/docs/agents/carts-and-checkout/cart-mcp),
[agent profiles](https://shopify.dev/docs/agents/profiles) and
[limits](https://shopify.dev/docs/agents/profiles/auth-and-rate-limiting) pages, read on 11 December 2026.
`src/system.ts` lists every shape, and where the demo store answered otherwise than the pages say.

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../kit/README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones).

Every request to a store names an **agent profile**: a small JSON file at a public https address that says what the
adapter may be given. The adapter serves its own at `<ADAPTER_BASE_URL>/ucp-profile.json` and names that one.
`SHOPIFY_STOREFRONT_AGENT_PROFILE` names another instead. The listing's `booking_hosts` is the adapter's own host:
the customer's link starts there.

```bash
npm start
```

## Verified, and not

Run on 11 December 2026 against Shopify's own demo store (`hydrogen-preview.myshopify.com`), with Shopify's sample
agent profile and no sign-in: connect, status, the menu (57 products), search, a quote priced by the store's cart, a
line the cart refused, a quantity the store lowered, the order's link and its forward to the store's checkout.

Behind a storefront password (11 December 2026, a development store, which keeps its password until it is on a
paid plan): connect, menu, search, quote and order all answer, as the store's `/api/ucp/mcp` does not ask for the
password. **A customer cannot check out there:** the order's link forwards to the store's cart, and with no
cookies that ends, after six redirects, on the store's `/password` page. Such a store suits a test of this adapter,
not a customer's order.

Never run:

- **With the profile this adapter serves.** Only Shopify's sample profile was named to a store. Whether a store
  reads the profile, and what it then gives, is unknown.
- **From a deployed adapter,** and under Shopify's limits for requests without sign-in.
- **A checkout finished by a customer,** or a store with prices in several currencies, or a catalog of more than 57
  products. More than 500 is tested against the stand-in only.
- **With a BizPlug plug-in.** BizPlug's side of `partner_link` for orders (plug-in version 0.124.0, in review at BizPlug on 11 December 2026, not released) is
  checked there against a stand-in adapter, not against this one.

## Licence

MIT. See `LICENSE`.
