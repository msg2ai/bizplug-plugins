# Clover adapter (DRAFT reference for `order/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** This adapter serves a restaurant's or café's
[Clover](https://www.clover.com) menu to its BizPlug plug-in, prices a customer's basket with a signed quote and
sends the order to Clover, by BizPlug's [`order/1`](../../kit/contracts/order-1.md) DRAFT contract. BizPlug's listing
check accepts `order/1`, and a business can connect an `order/1` integration under Partner integrations in the BizPlug portal
(plug-in 0.100.0), and the plug-in then uses it when answering customers. But this adapter is deployed and listed, but nothing here has run
against a real Clover merchant: every test runs against a stand-in built from Clover's published API reference. See
[Verify against a real account](#verify-against-a-real-account).

Clover (by Fiserv) is a point-of-sale system used by restaurants, cafés, bars and shops. Its REST API is documented
at https://docs.clover.com/dev/reference (index: https://docs.clover.com/dev/llms.txt).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`clover.json`](listing/clover.json) | `order/1` | `<ADAPTER_BASE_URL>/clover` | Its Clover menu (items, prices, modifiers, tax rates) in the plug-in, signed pickup quotes with the tax Clover computes, and orders that appear open and unpaid on its Clover devices |

BizPlug runs this adapter at `https://adapters.bizplug.ai/clover`. Its listing is published as `community/integrations/clover.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/restaurants/clover
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Clover, BizPlug played against it over HTTP
npm test            # its tests, no network
npm run dev         # the adapter against the real Clover, on your machine (needs a merchant ID and API token)
```

`npm run demo -- --keep` keeps serving and prints a development connection token, for BizPlug's conformance test:
`node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract order/1 --dev --token <token> --write --insecure-local`.

## What a business needs

- A Clover merchant account in a region the adapter reaches: North America (`api.clover.com`), Europe
  (`api.eu.clover.com`), Latin America (`api.la.clover.com`), or a developer sandbox test merchant
  (`apisandbox.dev.clover.com`; its web dashboard is `sandbox.dev.clover.com`).
- Its **merchant ID** and a **merchant-generated API token**, made in the Clover Dashboard: Account & Setup,
  API Tokens, Create new token, with read access to Merchant, Inventory and Orders and write access to Orders.
- Items on its menu with a fixed price, and an **order type** for pickup orders (Setup > Order Types: Clover requires
  an order type to create an order through the API).

## Connecting

`connect.kind: "fields"`. The adapter checks the token with Clover (`GET /v3/merchants/{mId}`, `/properties`,
`/order_types`, then the menu) and seals it with the settings into the connection token. Nothing is stored.

| Field | | |
| --- | --- | --- |
| `merchant_id` | required | The merchant's 13-character ID. |
| `api_token` | required | Never leaves the sealed connection token. Sent as `Authorization: Bearer`. |
| `region` | `na` (default), `eu`, `la`, `sandbox` | Which Clover API answers for this merchant. |
| `order_type` | optional | A Clover order type by name or id. Empty: a visible type whose label or system type reads take-out, take-away, pickup, to-go or collect; else the merchant's default type. |
| `pickup_hours` | optional | `mon-fri 07:00-15:00; sat 08:00-14:00`. Without it any time is quoted and the restaurant confirms each order. |
| `lead_minutes` | optional | Default 20. |

Refused at connect: a token Clover refuses (401/403), a merchant whose currency does not have two decimals (Clover's
amounts are cents), a merchant with no time zone, no usable order type, or no item.

**Which token.** Clover's docs say production apps for many merchants use **expiring OAuth tokens** (an access token
that lasts 30 minutes, renewed with a single-use refresh token at `/oauth/v2/refresh`), and recommend
**merchant-generated tokens** for single-merchant and non-public integrations. This adapter takes a merchant-generated
token, which a business can make itself; it does not do Clover's OAuth flow (README: Not built). Clover's docs also
say a sandbox test token must not be used in production.

## How Clover maps to the contract

**Menu** (`GET /items?expand=categories,modifierGroups,taxRates`, `GET /categories`,
`GET /modifier_groups?expand=modifiers`, each paged by 1,000 up to 3,000, read as `{ elements: [...] }`):

| order/1 | Clover |
| --- | --- |
| item | an item not `hidden` on the Register; `available: false` is shown as sold out |
| `price` | `price` in cents as Clover holds it, for `priceType: "FIXED"` only. `VARIABLE` (set at the till) and `PER_UNIT` (by weight) items have `price: null`: shown, never quoted |
| `prices_include_tax` | the merchant's `vat` property: Clover's item `price` includes VAT for VAT merchants and excludes tax for the others (Item reference) |
| `tax_rate` | the item's one percentage tax rate (`rate / 100,000`: Clover's 100% is 10,000,000); left out when it has none, several, or a flat tax |
| categories | `categories` used by an item and not deleted, in `sortOrder` |
| `option_groups` | the item's `modifierGroups`: `minRequired` as `min`, `maxAllowed` as `max` (no maximum: all its modifiers), each available modifier with its `price` in cents (none: 0). A required group with no available modifier makes the item `available: false`, quoted `no_price` |
| `sku` | `sku` |
| `image_urls`, `description`, `allergens`, `dietary` | never set: the inventory API has no image address, description or allergens (an item's menu details hold only an image file name) |
| `variants` | none: Clover's item groups are separate items, each shown as its own item |

**Quote** (`POST /v1/quote`): pickup only. The basket is priced here from the menu (read again when older than a
minute), then the same cart is sent to Clover's **checkout** (`POST /atomic_order/checkouts`, which computes the
totals, tax and discounts Clover would charge and creates nothing), with the connection's order type. The offer is
signed only when Clover's `subtotal` equals the lines and its `total` equals the subtotal (VAT merchants) or the
subtotal plus `totalTaxAmount` (others); anything else (an automatic discount or service charge, a price changed
meanwhile) answers `unknown`. Taxes come from `taxSummaries` (`included: true` for VAT merchants, additive
otherwise). Clover has no quantity on a line item, so a basket is sent as one line item per unit, at most 200.

**Order** (`POST /v1/order`, `host_confirms` only): the basket is priced again and checked with Clover's checkout
against the signed total (else `409 unavailable`, nothing made); then `POST /atomic_order/orders` with the order
type, `currency`, the line items with their `modifications` and the line's note, a `title`
`BizPlug <customer> #<offer mark>` and a `note` with the pickup time (the restaurant's local time), the customer's
name, phone, email and note. An order Clover totals otherwise than the signed total is deleted again
(`409 unavailable`). Clover's Order schema says an order made by the REST API is hidden until its `state` is set to
`"open"`, so the adapter sets it (`POST /orders/{id}`) when the answer has another state. One quote makes one order:
the kit's `placeOnce` claims the quote, and an order an earlier attempt made (its answer lost) is found by its title
(`GET /orders?filter=title=...`).

| order/1 state | Clover order |
| --- | --- |
| `requested` | not deleted, `paymentState` `OPEN` or `PARTIALLY_PAID` (Clover has no "accepted" step) |
| `completed` | `paymentState: "PAID"` (paid at the till) |
| `cancelled` | deleted (`deletedTimestamp`, or 404), or `REFUNDED` / `CREDITED` |

`DELETE /v1/order/{id}` deletes an order with `paymentState` `OPEN` (`DELETE /orders/{id}`); one with any payment
answers `409`.

## What is verified, and what is not

**Read in Clover's official docs** (docs.clover.com, December 2026): the four REST hosts and the sandbox; Bearer
tokens, merchant-generated tokens from the Dashboard, expiring OAuth tokens (30 minutes) and the refresh endpoint; the
`User-Agent` header the reference marks required; the fields of merchant, properties (`defaultCurrency`, `timezone`,
`vat`), address, item (`hidden`, `available`, `price` in cents, `priceType`, `sku`, expandable `categories`,
`modifierGroups`, `taxRates`, rate unit 1e7 = 100%), category, modifier group (`minRequired`, `maxAllowed`,
`modifiers` with `price` and `available`), order type; the atomic order checkout (`total`, `subtotal`,
`totalTaxAmount`, `taxSummaries`, `isVat`) and create endpoints and the `orderCart` fields (`lineItems` with `item.id`,
`note`, `modifications.modifier.id`; `orderType`, `title`, `note`, `currency`); an order's `total`, `paymentState`
values, `state` ("must be manually set to open" for REST orders), `deletedTimestamp`; `GET`/`POST`/`DELETE
/orders/{id}` and the `title` filter of `GET /orders`; VAT merchants' prices include VAT.

**Built and tested here against a stand-in only.** The stand-in answers with the documented shapes and refuses what
the reference marks required; it is not Clover.

### Verify against a real account

A Clover developer account and sandbox test merchant are self-serve (https://sandbox.dev.clover.com). Check, in order:

1. That a merchant-generated token with the permissions above opens `/v3/merchants/{mId}`, `/properties`,
   `/order_types`, `/items`, `/modifier_groups` and the atomic order endpoints in production, not only in the
   sandbox; and whether such tokens expire.
2. That expanded collections arrive as `{ elements: [...] }` (read here; a plain array is read too).
3. That `hidden` is the right filter for "not sold online" (or whether `available` alone should decide).
4. That `atomic_order/checkouts` returns `subtotal`, `total`, `totalTaxAmount` and `taxSummaries` as documented, and
   how it rounds tax (the adapter only compares Clover's numbers, it computes no tax itself).
5. Whether the atomic order endpoints work for European and Latin American merchants: the guide carries a
   "North America—United States and Canada" label.
6. Whether an atomic order comes back with `state: "open"` or must be opened (the adapter opens it either way), and
   whether it shows on the Register and Orders app and prints to a kitchen printer.
7. That `GET /orders?filter=title=<title>` matches an exact title with spaces and `#`.
8. That `DELETE /orders/{id}` on an unpaid order is allowed with the token's permissions (the merchant property
   `deleteOrders` may govern it), and what `paymentState` an order paid in part shows.
9. How a merchant finds its merchant ID in the current Dashboard (the listing's help only suggests the web address
   or Account & Setup).
10. Rate limits (none read; a 429 answers `upstream_unavailable` here).

## Not built

- Clover's OAuth flow (an app in the Clover App Market, expiring access tokens refreshed with single-use refresh
  tokens kept in a store): needed to offer this adapter to merchants without making a token themselves.
- `bizplug_checkout`: Clover's order payment goes through its Ecommerce API (`POST /v1/orders/{id}/pay` on
  `scl.clover.com`) with an OAuth token and card tokenization; recording a payment taken elsewhere is not built.
- Delivery, item groups as `variants`, stock counts (`itemStock`; Clover does not say it refuses an order beyond
  stock), images and allergens (not in the inventory API), Clover's own opening hours (`/opening_hours`, whose time
  format is not documented: `pickup_hours` is used instead), discounts and service charges (a basket Clover discounts
  is answered `unknown`).

## Deploy

As every adapter ([kit/README.md](../../kit/README.md)), plus:

| Variable | | |
| --- | --- | --- |
| `CLOVER_API_BASE` | not set | Only for a stand-in on this machine: answers for every region. Every merchant's token is sent there: https only, or http on 127.0.0.1 in development. |

`node src/server.ts` runs the adapter under `<ADAPTER_BASE_URL>/clover`.
