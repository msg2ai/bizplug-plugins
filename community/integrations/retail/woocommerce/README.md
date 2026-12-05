# WooCommerce adapter (DRAFT reference for `order/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** One of the first two shop adapters, built to show that the
[`order/1`](../../kit/contracts/order-1.md) DRAFT contract is not shaped by restaurants alone, and to give BizPlug's
shop industries (retail, fashion, electronics, furniture, beauty e-commerce, florists, grocery, convenience stores)
a reference on the [kit](../../kit/README.md).
BizPlug's listing check accepts `order/1`, a business can connect an `order/1` integration under Partner
integrations in the BizPlug portal (plug-in 0.100.0), and the plug-in then uses it when answering customers. But this
adapter is deployed and listed, but nothing here has run against a real store: every test runs against a stand-in built from the WooCommerce REST API v3 documentation. See
[To verify](#to-verify-on-a-test-store).

| Listing | Contract | Answers at | What a shop gets |
| --- | --- | --- | --- |
| [`woocommerce.json`](listing/woocommerce.json) | `order/1` | `<ADAPTER_BASE_URL>/woocommerce` | Its WooCommerce products (variations by size and colour, prices, stock, photos, categories) in the plug-in, quotes with its own VAT or sales tax, signed, and pickup orders sent to WooCommerce for it to confirm |

BizPlug runs this adapter at `https://adapters.bizplug.ai/woocommerce`. Its listing is published as `community/integrations/woocommerce.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. Why `retail/`: see
the [Shopify adapter](../shopify/README.md) (one platform serves many order industries; restaurants stay in
`restaurants/`).

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/retail/woocommerce
npm run demo        # the adapter on 127.0.0.1 with a stand-in store, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against a real store, on your machine (needs its REST API key)
```

## Connecting a store

`connect.kind: "fields"`. Self-serve in WordPress: **WooCommerce > Settings > Advanced > REST API > Add key**, a user
who manages the shop, permission **Read/Write**. WooCommerce shows the consumer key (`ck_...`) and secret (`cs_...`)
once.

| Field | | |
| --- | --- | --- |
| `store_url` | required | The shop's public **https** address (`https://shop.example`, or `https://example.com/shop`; a pasted `/wp-json/...` is cut off). No port, user, query or IP address. |
| `consumer_key`, `consumer_secret` | required | Sealed in the connection token. |
| `order_status` | default `on-hold` | What a new order becomes: `on-hold` (WooCommerce reduces stock and emails the shop; it confirms) or `pending` (pending payment, stock not reduced). |
| `pickup_hours` | optional | `mon-fri 09:00-18:00; sat 10:00-16:00` (WooCommerce has no store hours). Without it any time is quoted and the shop confirms each order. |
| `lead_minutes` | default 60 | The shortest time from now an order can be picked up. |
| `time_zone` | optional | Default: WordPress's own (`timezone_string`, or a whole-hour `gmt_offset`, from `<store>/wp-json/`). |

**The key.** The docs say to send it over HTTPS as HTTP Basic auth, and, where a server does not pass the
Authorization header on (some hosts), as the `consumer_key`/`consumer_secret` query string. Connecting tries Basic
first, then the query string, and remembers which one the store takes. Calls never follow a redirect, so the key is
never sent on to another address.

**The address.** Unlike a fixed booking-system API, the address is the merchant's, and the adapter calls it with a
key. It must be public https; when connecting, its name is resolved and refused if any address is private (loopback,
RFC 1918, link-local and cloud metadata `169.254.169.254`, CGNAT, IPv6 ULA/link-local). (A name that changes to a
private address after connecting is not re-checked: see To verify.)

Connecting reads `/settings/general` (currency, store address, whether taxes are on), `/settings/tax` (prices include
tax, rounding), `/taxes` and WordPress's `/wp-json/` (site name, time zone), and needs a published product.

## How WooCommerce maps to `order/1`

**Menu** (`GET /products?status=publish&orderby=title`, one page of 100; `/products/{id}/variations` for each
variable product, 8 at a time; `/products/categories`):

| order/1 | WooCommerce |
| --- | --- |
| item | a published `simple` or `variable` product, not `catalog_visibility: hidden` (`grouped` and `external` products are left out: a list of others, and sold elsewhere) |
| variants | a variable product's published variations: `name` the attribute options (`Small / Pink`), `attributes` (Size Small, Colour Pink), `sku`, `image_url`. A variation with an "any" attribute (empty option: the customer would pick the value at checkout) is left out |
| `variant_required` | a variable product; its `price` is the lowest variation's |
| `price` | `price` (the current price, the sale price while on sale) in minor units **exactly** (JPY `"1500"` is 1500, KWD `"3.125"` is 3125, `"24.999"` USD has no price); `""` has none |
| `prices_include_tax` | `woocommerce_prices_include_tax`, or true when taxes are off |
| `tax_rate` | the item's tax class rate at the store's address, when there is exactly one |
| `available` | `purchasable` and `stock_status` not `outofstock` |
| `stock` | `stock_quantity` when `manage_stock` and `backorders: "no"` (a variation's `manage_stock: "parent"` uses the product's) |
| categories, `image_urls` | the product's categories; its images, https only |
| `truncated` | more than one page, or a product with more than 100 variations |

`?q=` is WooCommerce's own `search`, `?category=` its `category` filter; neither is cached.

**Quote** (`POST /v1/quote`): each product and variation is read as WooCommerce has it now (`GET /products/{id}`,
`/products/{id}/variations/{vid}`), stock counted over every line of it (a variation that shares its product's stock
counts against the product), then priced **here** from the store's settings, for a pickup at the store's address, as
WooCommerce documents its tax ([tax.ts](src/tax.ts)):

- the rates of the item's tax class (a variation's class `parent` is the product's) matching the store's country,
  state, postcode (exact, `prefix*` or a range `a...b`) and city; of each priority, the first matching rate;
- prices **with tax** (`yes`, the UK and EU): the total is the prices; the tax in each line, `A × rate / (100 + sum of
  rates)`, is shown per rate for information;
- prices **before tax** (`no`, the US): each rate's tax on each line, `A × rate / 100`, added to the total;
- rounded half up per line (WooCommerce's default), or once per rate when the store rounds at subtotal;
- a `tax_status` of `none` (or `shipping`) is not taxed; taxes off: no tax.

Rates are read as text into ten-thousandths of a percent and worked out in integers: nothing passes through a binary
fraction. A **compound** rate (tax on tax) is not worked out: the line answers `no_price` rather than a wrong total.
WooCommerce has no "calculate" endpoint, so the order checks the result (below).

**Order** (`POST /v1/order`, `host_confirms` only): `POST /orders` with `status: "pending"`, `set_paid: false`, the
customer as `billing` (name, email, phone), the lines (`product_id`, `variation_id`, `quantity`, the line's note as
`meta_data` "Note"), a shipping line `local_pickup` "Pickup in store" at 0, a `customer_note` (pickup time in the
shop's zone and the customer's note) and `meta_data` `bizplug_offer` (the offer's key) and `bizplug_pickup_at`. Then:

- **The signed total.** WooCommerce works out the order's `total` itself. If it is not the signed total (a price or
  rate changed, or the store's tax arithmetic differs from tax.ts), the order is deleted (`force=true`) and the answer
  is `409 unavailable`: nothing stays made, and a pending order reduced no stock.
- **Then on hold.** At the signed total, it is moved to `on-hold` (unless the shop chose `pending`): WooCommerce
  reduces stock and sends its "new order" email on that change.
- **One quote, one order.** The kit's `placeOnce` claims the quote. Before creating, `GET /orders?search=<email>
  &after=<offer time>&dates_are_gmt=true` finds an order an earlier attempt made (its `bizplug_offer` is the key), and
  finishes it (on hold, or deleted at another total).

| order/1 state | WooCommerce `status` |
| --- | --- |
| `requested` | `pending`, `on-hold` (`checkout-draft`) |
| `accepted` | `processing` |
| `completed` | `completed` |
| `declined` | `failed` |
| `cancelled` | `cancelled`, `refunded`, trashed or deleted |

`DELETE /v1/order/{id}` sets a pending or on-hold order to `cancelled` (WooCommerce gives its stock back); a
processing or completed one answers `409`.

## What is verified, and what is not

**Read in WooCommerce's REST API docs** (woocommerce.github.io/woocommerce-rest-api-docs, v3, December 2026): Basic auth
over HTTPS and the query-string fallback; key permissions; paging with `per_page`/`page` and `X-WP-TotalPages`;
product, variation and category fields above; `GET /orders` filters (`search`, `after`, `status` default `any`, `dp`);
order create fields (`status` writable, default `pending`; `set_paid`; `meta_data`; `shipping_lines[].method_id`;
`customer_note`); `DELETE /orders/{id}?force=true`; settings groups and `/taxes` (rates with `postcodes`/`cities`
arrays, `priority`, `compound`, `class`). The tax rules from WooCommerce's tax documentation.

**Built and tested here against a stand-in only.** The stand-in answers the documented shapes and works out an order's
total with its own (simpler) arithmetic, so the adapter's check of the total is exercised.

### To verify on a test store

A WordPress + WooCommerce test site is free and self-serve (local, or any host).

1. Basic auth and the query-string fallback on common hosts; a store that redirects (http to https, `www.`) is
   refused, not followed: whether to read the final address at connect.
2. Whether `woocommerce_apply_base_tax_for_local_pickup` (default yes) makes WooCommerce tax a REST-created order with a
   `local_pickup` shipping line at the store's address, as assumed; and with no billing address at all.
3. Whether the per-line rounding here equals WooCommerce's own on real orders in the US (several rates) and the EU
   (prices with tax), and with "round at subtotal"; the total check catches any difference, but every such order
   would be refused.
4. Whether creating an order then `PUT status: on-hold` sends the shop's "new order" email and reduces stock as
   checkout does, and whether `pending` orders created by REST are left alone by "hold stock" (they are not made by
   checkout).
5. Whether `search=<email>` finds an order by its billing email right after it is made (it is the retry's lookup), with
   and without HPOS (custom order tables).
6. Whether the `dp` query parameter is honoured on create and update (documented on list only); a store set to 0
   decimals for a currency that has 2 would otherwise fail the total check.
7. Whether `meta_data` keys without a leading underscore are acceptable to shops (they show under Custom fields).
8. Rate limits (WooCommerce has none by default; some hosts do) and timeouts on slow shared hosting: a menu with many
   variable products makes one call each.
9. DNS: the address is checked when connecting only; a deployment may want an egress proxy that refuses private
   ranges for every call.

## Not built

- `bizplug_checkout`: would set the order paid (`set_paid`, a payment method for BizPlug) after BizPlug's charge.
- Shipping and local delivery (`order/1` §9: WooCommerce's shipping zones and rates depend on the full address).
- Coupons, compound tax rates, product add-ons and bundles (plugins), "any" variation attributes, grouped products.
- Several locations or stock per warehouse (plugins).

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)); nothing else to set.
`node src/server.ts` runs the adapter alone.
