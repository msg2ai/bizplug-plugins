# BigCommerce adapter (DRAFT reference for `order/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** A shop adapter on the [kit](../../kit/README.md) for the
[`order/1`](../../kit/contracts/order-1.md) DRAFT contract, beside [Shopify](../shopify/) and
[WooCommerce](../woocommerce/). BigCommerce (https://www.bigcommerce.com) is a hosted e-commerce platform used by shops
of every size, worldwide.
BizPlug's listing check accepts `order/1`, a business can connect an `order/1` integration under Partner
integrations in the BizPlug portal (plug-in 0.100.0), and the plug-in then uses it when answering customers. But this
adapter is deployed and listed, but nothing here has run against a real BigCommerce store: every test runs against a stand-in built from BigCommerce's documented REST Management API. See
[Verify against a real account](#verify-against-a-real-account).

| Listing | Contract | Answers at | What a shop gets |
| --- | --- | --- | --- |
| [`bigcommerce.json`](listing/bigcommerce.json) | `order/1` | `<ADAPTER_BASE_URL>/bigcommerce` | Its BigCommerce products (variants by size and colour, choice modifiers, prices, stock, photos, categories) in the plug-in, signed quotes, and pickup orders sent to BigCommerce as orders awaiting payment, which the shop handles as any other |

BizPlug runs this adapter at `https://adapters.bizplug.ai/bigcommerce`. Its listing is published as `community/integrations/bigcommerce.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/retail/bigcommerce
npm run demo        # the adapter on 127.0.0.1 with a stand-in for BigCommerce, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real BigCommerce, on your machine (needs a store and an API account)
```

`npm run demo -- --keep` keeps serving and prints a connection token, for
`node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract order/1 --dev --insecure-local --token <token> --write`.

## What a business needs

- A BigCommerce store (any plan; a trial store works for trying it).
- Prices **entered with tax** (Settings > Tax: "prices entered with tax"), as stores in the UK, the EU, Australia and
  most VAT countries set them. A store whose prices exclude tax (most US stores) can connect and show its catalog, but
  gets no signed quote: see [Tax](#tax).
- An active physical **inventory location** with a postal code: the pickup address. Its operating hours, when set, are
  the pickup hours.
- Products that are visible and physical.

## Connecting a store

`connect.kind: "fields"`. Everything is done by the merchant alone, in their own control panel; nothing needs
BigCommerce's or BizPlug's approval.

1. In the control panel, **Settings > Store-level API accounts > Create API account**, type **V2/V3 API token**.
2. Give it these OAuth scopes: **Products: read-only**, **Orders: modify**, **Information & settings: read-only**,
   **Store inventory: read-only**. Save.
3. BigCommerce shows the **access token** and the **API path** once
   (`https://api.bigcommerce.com/stores/<store_hash>/v3/`). Copy both into BizPlug.

The access token is static: it does not expire, and it is revoked by deleting the API account. It is sent as
`X-Auth-Token` on every call, only to `https://api.bigcommerce.com` (`BIGCOMMERCE_API_BASE`).

| Field | | |
| --- | --- | --- |
| `store_hash` | required | The store hash; the whole API path, or `store-<hash>.mybigcommerce.com`, is read too. |
| `access_token` | required | The API account's access token. Sealed in the connection token. |
| `location_id` | optional | The inventory location orders are picked up at. Default: the first active physical location. |
| `pickup_hours` | optional | `mon-fri 09:00-18:00; sat 10:00-16:00`. Default: the location's `operating_hours`; with neither, any time is quoted and the shop confirms each order. |
| `lead_minutes` | default 60 | The shortest time from now an order can be picked up. |

Connecting reads `GET /v2/store` (name, default currency, time zone, `is_price_entered_with_tax`, country),
`GET /v3/inventory/locations` (the pickup location: address, `time_zone`, `operating_hours`), `GET /v2/orders?limit=1`
(that the account may read orders) and the catalog, and needs a visible physical product. A missing scope answers
BigCommerce's 403 and is shown to the merchant. The write scope on orders cannot be checked without writing; a
missing one shows at the first order.

## How BigCommerce maps to `order/1`

**Menu** (`GET /v3/catalog/products?is_visible=true&type=physical&sort=name&include=variants,images,modifiers,bulk_pricing_rules`).
BigCommerce answers at most 10 products a page when modifiers are included, so pages are read side by side: up to 100
products without a search (then `truncated: true`), up to 50 for a search.

| order/1 | BigCommerce |
| --- | --- |
| item | a visible physical product; `id` is the product id |
| variants | the variants with option values: `name` their labels (`Black / M`), `attributes` the option display names and labels, `sku`, `image_url` |
| `variant_required` | a product with such variants; a product with only its base variant is an item without variants |
| `price` | the variant's `calculated_price` (the sale price when set), else the product's, in minor units **exactly** (`10.005` GBP has no price); with variants, the lowest |
| `prices_include_tax` | the store's `is_price_entered_with_tax` |
| `available` | `availability: available`, the variant not `purchasing_disabled`, and not a counted stock of 0 |
| `stock` | `inventory_level` of the product (`inventory_tracking: product`) or the variant (`variant`); left out with `none` |
| `option_groups` | modifiers of type `radio_buttons`, `rectangles`, `dropdown` or `swatch`: one value each, `min` 1 when `required`. A value's price is its `relative` price adjuster, or a `percentage` one when it is a whole number of minor units of an item without variants; values with `purchasing_disabled` are left out |
| categories | the product's `categories`, named by `GET /v3/catalog/trees/categories` (hidden ones left out) |
| `image_urls` | the product's images (`url_standard`), thumbnail first, https only |
| `allergens`, `dietary`, `tax_rate` | not set: BigCommerce has no such fields, and a product's tax rate depends on zone and class |

A product with a **required** modifier of another type (text, date, file, checkbox, product list) is shown
`available: false` and quoted `no_price`: nothing here can fill it in. Optional ones are left out. A product with
**bulk pricing rules** is shown at its price for one and quoted `no_price`. `?q=` is BigCommerce's `keyword` search
(words only), `?category=` its `categories:in`; neither is cached.

**Quote** (`POST /v1/quote`): the basket's products are read again (`id:in`), each line checked (variant, modifiers,
availability, stock over every line of the same product or variant), priced, and `GET /v2/store` read again to check
the prices are still entered with tax. The offer signs the lines and `total` = the sum of the lines, `tax_included:
true`, `taxes: []` (the VAT is in the prices; BigCommerce states it per order, `GET /v2/orders/{id}/taxes`).

### Tax

For a store whose prices are entered **without** tax, the quote answers `unknown` with the reason. The tax BigCommerce
adds depends on the tax zone matched to the address, the tax class of each product, the priority (compounding) of
rates, the store's `rounding_strategy`, and for automatic tax a provider (BigCommerce's own or Avalara) that the Orders
API does not run for orders it creates ("If a store has automatic tax enabled, BigCommerce does not compute sales tax
on orders created with the API"). None of that can be reproduced here to the cent, and order/1 signs exact totals only.
The way forward is BigCommerce's own calculation through a server-side cart and checkout (`POST /v3/carts`,
`GET /v3/checkouts/{id}`) converted into the order (`POST /v3/checkouts/{id}/orders`); not built.

**Order** (`POST /v1/order`, `host_confirms` only): `POST /v2/orders` with

- `status_id: 7` (**Awaiting Payment**: "customer has completed checkout process, but payment has yet to be
  confirmed"), `customer_id: 0` (guest), `external_source: "Chat (BizPlug)"`,
  `external_order_id: "bizplug-<offer key>"`;
- `products`: `product_id`, `quantity`, `variant_id`, and `product_options` (`{ id: <modifier id>, value: "<value id>" }`);
  no price overrides, so BigCommerce prices the order itself;
- `billing_address`: the customer's name, email and phone at the **pickup location's address** (an order needs a billing
  address with a ZIP code, and the location is where it is collected);
- `customer_message` the customer's note; `staff_notes` the pickup time in the store's zone, the location, each line's
  note and the phone.

Then:

- **The signed total.** BigCommerce's `total_inc_tax` must be the signed total. If it is not (a price list or customer
  group price the catalog does not show, a changed price or tax setting), the order is archived at once
  (`DELETE /v2/orders/{id}`) and the answer is `409 unavailable`: nothing stays open.
- **One quote, one order.** The kit's `placeOnce` claims the quote. Before creating, `GET /v2/orders?external_order_id=`
  finds an order an earlier attempt made (its answer lost): one at the signed total is the answer, one at another total
  is archived.
- **The shop** sees the order under Orders, awaiting payment, and takes payment at pickup. Orders created through the
  V2 Orders API send no order email (BigCommerce documents this).

| order/1 state | BigCommerce `status_id` |
| --- | --- |
| `requested` | 7 Awaiting Payment, 1 Pending, 0 Incomplete |
| `accepted` | 11 Awaiting Fulfillment, 9 Awaiting Shipment, 12 Manual Verification Required, 3 Partially Shipped, 13 Disputed, 14 Partially Refunded |
| `ready` | 8 Awaiting Pickup |
| `completed` | 10 Completed, 2 Shipped |
| `declined` | 6 Declined |
| `cancelled` | 5 Cancelled, 4 Refunded, an archived (`is_deleted`) or missing order |

`DELETE /v1/order/{id}` sets `status_id: 5` (Cancelled) while the order is still `requested`; afterwards `409`.

## What is verified, and what is not

**Read in BigCommerce's docs** (docs.bigcommerce.com, December 2026): store-level API accounts, `X-Auth-Token` and the
OAuth scope names on each endpoint; Create Order (`products` or `consignments`, `billing_address` with a ZIP of two or
more characters, `product_options` `{ id, value }`, `variant_id`, `status_id`, `external_source`, `external_order_id`,
`staff_notes`, `customer_message`; no order email from the V2 API; prices calculated by BigCommerce's pricing service
when not given; no sales tax computed on API orders with automatic tax); List Orders (`external_order_id` filter);
Get, Update and Archive Order; the order statuses and their descriptions; List Products (`include`, at most 10 per page
with modifiers, `keyword`, `categories:in`, `id:in`, `is_visible`, `type`, `sort`, `availability`,
`inventory_tracking`, `calculated_price`, `base_variant_id`); product variants (`option_values`, `calculated_price`,
`purchasing_disabled`, `inventory_level`, `image_url`); modifiers (types, `required`, `option_values`, `adjusters.price`
`relative`/`percentage`, `adjusters.purchasing_disabled`); category trees' categories; inventory locations (address
with an alpha-3 country, `operating_hours`, `time_zone`); Get Store Information (`currency`,
`is_price_entered_with_tax`, `timezone`, `country_code`); the tax settings, zones and rates (to decide not to compute
tax locally).

**Not read in the docs, written from general knowledge and to verify:** that an empty V2 list answers `204 No Content`;
the V2 error body `[{ status, message }]`; the rate-limit header `X-Rate-Limit-Time-Reset-Ms`; that `include=variants`
on List Products returns each product's variants (its response schema does not list the field).

**Built and tested here against a stand-in only.** The stand-in answers the documented shapes; its tax and order
pricing are a stand-in's.

### Verify against a real account

A trial store or a sandbox store from a BigCommerce partner account is enough.

1. Create the API account with the four scopes; connect; check that a missing scope is reported, and whether
   `Orders: modify` is needed for `GET /v2/orders` (or read-only suffices for the connect check).
2. `include=variants,images,modifiers,bulk_pricing_rules` on List Products: the page cap of 10, and that variants come
   back on each product.
3. **The order total:** for a store with prices entered with tax and the pickup location in the store's own tax zone,
   that `POST /v2/orders` without price overrides gives `total_inc_tax` equal to the sum of `calculated_price` plus
   modifier adjusters. Check with a sale price, a percentage modifier, a customer group discount for guests, and a
   price list on the default channel (the last two should make the total differ, and the order be archived).
4. Whether `should_subtract_store_tax` or a billing address in another tax zone changes the total of a tax-inclusive
   store.
5. That `product_options` with a modifier id and value id is accepted for a product with a variant, and refused when
   a required modifier is missing.
6. How an order in Awaiting Payment shows in the control panel, whether inventory is deducted, and that setting
   status 5 cancels it (and returns stock).
7. `GET /v2/orders?external_order_id=` right after creating (indexing delay), and whether archived orders are listed.
8. Whether `inventory_level` should be left out when the store allows backorders (BigCommerce's backorder settings),
   and whether a location other than the default needs per-location inventory (the Catalog API reports the default
   location only).
9. Rate limits per store plan (429 answers `upstream_unavailable` with BigCommerce's reset time).
10. The location's `operating_hours` format (`HH:MM`) and closing at midnight.

## Limits, and what is not built

- Stores whose prices exclude tax: no signed quote (see [Tax](#tax)).
- `bizplug_checkout`: would need an order marked paid from BizPlug's charge (a status the shop counts as paid, and a
  transaction): to design with BizPlug's checkout.
- Delivery and shipping: not offered (a shipping rate depends on the full address).
- Pickup consignments (`consignments.pickups` with a `pickup_method_id`, BigCommerce's Buy Online Pick up In Store):
  the order is a plain order billed to the location, with the pickup in `staff_notes`. Using a pickup method would
  also deduct stock at that location.
- Coupons and promotions (BigCommerce does not apply marketing promotions to API orders), bulk pricing, gift wrapping,
  digital products, text/date/file/checkbox/product-list modifiers, multi-currency (quotes are in the store's default
  currency), several storefronts (channel 1).
- More than 100 products in the menu without a search (`truncated`), 50 with one.
- Special opening hours of a location (holidays) are not read.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `BIGCOMMERCE_API_BASE` | default `https://api.bigcommerce.com` | BigCommerce's API host. https only. |

The adapter keeps nothing between calls: it runs without a durable store. `node src/server.ts` runs it alone.
