# Foodics adapter (DRAFT reference for `order/1`)

**Status: DRAFT reference, not connectable.** An [`order/1`](../../kit/contracts/order-1.md) adapter for
[Foodics](https://www.foodics.com/), the cloud POS and restaurant management system used by restaurants, cafés and
kitchens in Saudi Arabia, the UAE, Qatar, Kuwait, Oman, Jordan and Egypt. Built on the [kit](../../kit/README.md).
BizPlug's listing check accepts `order/1`, a business can connect an `order/1` integration under Partner
integrations in the BizPlug portal (plug-in 0.100.0), and the plug-in then uses it when answering customers. But this
adapter, though deployed, is not listed, and nothing here has run against a real Foodics account: every test runs against a
stand-in built from Foodics' published API documentation. See [Verify against a real account](#verify-against-a-real-account).

| Listing | Contract | Answers at | What a restaurant gets |
| --- | --- | --- | --- |
| [`foodics.json`](listing/foodics.json) | `order/1` | `<ADAPTER_BASE_URL>/foodics` | Its Foodics menu for one branch (branch prices, stock, modifiers) in the plug-in, quotes priced by Foodics' own orders calculator with its VAT and rounding, signed, and pick-up orders that reach the branch's cashier as pending orders it accepts or declines |

BizPlug runs this adapter at `https://adapters.bizplug.ai/foodics`. The listing still waits in this folder (`listing/`)
until the adapter has been tested on a real Foodics account; a separate pull request then publishes it as
`community/integrations/foodics.json`.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/restaurants/foodics
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Foodics, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real Foodics, on your machine (needs an access token)
```

## What a business needs

- A Foodics account with a branch that **receives online (API) orders** (Foodics console: Branches > the branch).
- An access token for a Foodics app that has the scopes `general.read` (menu, branches, settings),
  `orders.limited.create` and `orders.id.write` (create orders with our own id), `orders.limited.read` or
  `orders.limited.get` (read an order) and `orders.limited.decline` (withdraw a pending one).

### How the token is obtained

Foodics has no self-serve API keys. An integration is an **app Foodics creates** (developers.foodics.com: Get
Started): the integrator emails support@foodics.com with the integration's scopes and its redirect URL, and Foodics
creates the app and a sandbox account. A business then authorizes the app in its Foodics console
(`https://console.foodics.com/authorize?client_id=...&state=...`), Foodics redirects with a `code`, and the code is
exchanged within 600 seconds at `POST https://api.foodics.com/oauth/token` (`grant_type=authorization_code`, `code`,
`client_id`, `client_secret`, `redirect_uri`) for an `access_token`. **The token does not expire**; the business can
revoke it in its console.

This adapter takes that token as a connect field (`connect.kind: "fields"`), so whoever runs the app's OAuth flow
(BizPlug, once Foodics creates the BizPlug app it is being asked for, or a partner with its own app) gives it to BizPlug once. An OAuth
connect flow inside the adapter (`connect.kind: "oauth"`, the way the Hospitable adapter signs in) is the natural next
step once a production app exists; it is not built.

## Connecting a business

| Field | | |
| --- | --- | --- |
| `access_token` | required | The app's access token for this business. Sealed in the connection token; never stored. |
| `branch` | optional | The branch's reference (`B01`) or id. Empty: the only branch with `receives_online_orders`; several such branches must be named. |
| `menu_group_id` | optional | Only products of this menu group (`filter[groups.id]`), such as an online menu. |
| `pickup_hours` | optional | `mon-thu 12:00-23:00; fri 13:00-23:30; sat-sun 12:00-23:00` in the branch's time. Without it any time is quoted and the branch accepts each order. |
| `lead_minutes` | default 20 | The shortest time from now an order can be picked up. |
| `time_zone` | optional | An IANA zone (`Asia/Riyadh`). Without it, Foodics' `business_timezone` (an offset such as `+03:00`) is used as `Etc/GMT-3`; an offset that is not whole hours must be given. |

Connecting calls `GET /whoami` (the token, its `scopes`, `business.name`, `country_iso_code`, `is_blocked`),
`GET /settings` (`business_currency`, `business_timezone`), the branch (`GET /branches/{id}` or
`GET /branches?filter[reference]=`; it must have `receives_online_orders: true`) and the menu, which must have an
active product. A currency whose minor unit is not stable across runtimes is refused (SAR, AED, QAR, EGP are 2
digits, KWD, BHD, OMR and JOD 3).

## How Foodics maps to `order/1`

**Menu** (`GET /settings`, `GET /products?include=category,branches,modifiers.options.branches&filter[is_active]=true`,
pages of 50, at most 10 pages = 500 products; kept 5 minutes, because Foodics allows 90 requests a minute):

| order/1 | Foodics |
| --- | --- |
| item | a product that is `is_active`, `is_ready`, not `is_non_revenue`, not deleted, and not `branches[].pivot.is_active: false` for the branch |
| `price` | the branch's `branches[].pivot.price` when set, else `price`, in minor units **exactly** (`10.005` SAR has no price). Open price (`pricing_method: 2`) and sold by weight (`selling_method: 2`): `null` |
| `available` | not `branches[].pivot.is_in_stock: false` for the branch |
| `prices_include_tax` | the settings' `tax_inclusive_pricing` |
| `option_groups` | the product's modifiers: `min` from `pivot.minimum_options`, `max` from `pivot.maximum_options` (at most the options listed), options the modifier's active options in stock in the branch (branch price when set), without `pivot.excluded_options_ids`; `default` from `pivot.default_options_ids` |
| categories | the product's `category` |
| `image_urls`, `description`, `sku` | `image` (https only), `description`, `sku` |
| `?q=`, `?category=` | filtered from the menu read (Foodics' `filter[name]` is not documented as a partial match) |
| `truncated` | more than 500 products |
| not set | `allergens` (not part of a product), `tax_rate` on the item (a product has a tax group; the quote shows Foodics' rates), variants (Foodics sizes are separate products or modifiers) |

**Quote** (`POST /v1/quote`, pickup only): the basket is priced from the menu (read again when older than a minute),
then **Foodics prices it itself** with `POST /orders_calculator` (which sends no order): `type: 2` (pick up), the
branch, each product with its `unit_price` and each option with `quantity` equal to the line's quantity. The offer
signs Foodics' `total_price`, which must be an exact amount; each line's `total_price` must equal the line priced from
the menu, and the calculator must have added no discount or charge. The rest of the total is:

- **Tax.** With tax-inclusive prices (usual in Saudi Arabia and the Gulf), VAT is in the prices and is shown per rate
  for information (`included: true`, rounded to the minor unit). With tax-exclusive prices, Foodics' tax is added:
  shown per rate when the rates, each to the minor unit, add up to the total tax, else as one `Tax` amount.
- **Rounding.** Foodics rounds an order's total as the business's settings say (`final_price_rounding_method`,
  `final_price_rounding_level`: to 0.01, 0.1, 0.25, 0.5 or 1). The difference is a `Rounding` charge (up) or
  discount (down), at most one rounding step.

Anything that does not add up, or a calculation Foodics refuses, answers `unknown`: never a price Foodics did not give.

**Order** (`POST /v1/order`, `host_confirms` only): `POST /orders` with `type: 2` (pick up), the branch, the products
and options at the signed unit prices (a line's note as its `kitchen_notes`), `customer_notes` (pick-up time in the
branch's zone, the customer's name, phone, email and note), the customer's `customer_name`, `customer_dial_code` and
`customer_phone` when the phone is in international form, `due_at` (UTC, `YYYY-MM-DD HH:MM:SS`) only for a time the
customer chose, and `meta.external_number` (`BP-` and 8 characters, which Foodics prints on the receipt). It reaches
the cashier as a **pending** order; the branch accepts or declines it, and takes payment at pickup.

- **One quote, one order.** Foodics asks the caller to make the order's `id` (a UUIDv4) and refuses a second order
  with the same id (`422`, `errors.id: ["Duplicate ID."]`). The adapter makes the id from the offer, so a retry whose
  first answer was lost is refused by Foodics and the adapter reads that order (`GET /orders/{id}`) and answers it.
  The kit's `placeOnce` also claims the quote.
- **The signed total.** Before sending, the menu prices must still be the signed ones (else `409 unavailable`). Foodics
  computes the order's total itself; if it is not the signed total (a tax or rounding setting changed), the order is
  declined at once (`PUT /orders/{id}` with `status: 3`) and the answer is `409 unavailable`.

| order/1 state | Foodics order `status` |
| --- | --- |
| `requested` | 1 Pending, 8 Draft |
| `accepted` | 2 Active, 6 Joined |
| `completed` | 4 Closed |
| `declined` | 3 Declined, by the branch |
| `cancelled` | 3 Declined through `DELETE /v1/order/{id}` (the adapter remembers it 90 days), 5 Returned, 7 Void, or the order is gone |

`DELETE /v1/order/{id}` declines an order that is still pending (`PUT /orders/{id}`, `{ "status": 3 }`, scope
`orders.limited.decline`); Foodics refuses it otherwise ("You can only decline pending orders"), answered `409`.

## What is verified, and what is not

**Read in Foodics' docs** (developers.foodics.com and apidocs.foodics.com, December 2026): base URLs (production
`api.foodics.com/v5`, sandbox `api-sandbox.foodics.com/v5`); the OAuth flow, non-expiring tokens and the 90 requests
a minute limit with `retry-after`, and the IP blocking after repeated 401/403/429; pagination (50 a page, `links`,
`meta`), `filter[...]`, `include=`; error codes; `/whoami` (scopes, business), `/settings` (currency, time zone as an
offset, `tax_inclusive_pricing`, rounding); branches (`reference`, `receives_online_orders`, `phone`, `address`);
products and their includes, branch pivot (`price`, `is_active`, `is_in_stock`) and modifier pivot
(`minimum_options`, `maximum_options`, `free_options`, `default_options_ids`, `excluded_options_ids`); modifier options
(`is_active`, `is_in_stock`, `price`); the orders calculator (input and output fields, floats); `POST /orders` (our
UUIDv4 `id`, "Duplicate ID", auto-calculated totals and taxes, customer fields, `due_at`, `meta.external_number`);
order types, sources and statuses; declining a pending order; all times in UTC.

**Not verified, to check on a real account:** see below. Everything is built and tested against a stand-in only; its
tax and rounding are a stand-in's.

### Verify against a real account

A Foodics sandbox account and app come from support@foodics.com. Then, in the sandbox:

1. The OAuth flow end to end, and the exact scope names `/whoami` lists (the docs name both `orders.limited.read` and
   `orders.limited.get` for reading an order; the adapter only requires `general.read` and `orders.limited.create` at
   connect).
2. Whether `include=modifiers.options.branches` (a nested include) is accepted, and whether a modifier option's
   `branches[].pivot` carries `price`, `is_active` and `is_in_stock` as a product's does.
3. Whether a product absent from a branch's custom attributes (`branches`) is sold there at its default price, as
   assumed, or must be assigned to the branch.
4. **Option quantity**: whether an option's `quantity` in `/orders_calculator` and `/orders` counts per unit of the
   product or for the whole line (the docs' example sends 2 for a product of quantity 2; the adapter sends the line's
   quantity and checks the calculator's line total, so a different reading answers `unknown`, never a wrong price).
5. Whether the calculator's `products[].total_price` includes the options (the docs' first sample suggests so), and
   whether with tax-exclusive pricing it adds the branch's tax as `POST /orders` does.
6. The Get Order answer's wrapper: the sample shows `{ "order": ... }`, other answers `{ "data": ... }`; both are read.
7. Whether an order with `due_at` is shown as a scheduled (ahead) order on the cashier, and how an order without one
   is timed; whether `customer_notes` and `meta.external_number` show and print as expected.
8. Whether `customer_name`, `customer_dial_code` and `customer_phone` create a new customer each time or reuse one by
   phone.
9. Whether `filter[is_active]=true` and `filter[groups.id]` filter as named.
10. `opening_from`/`opening_to` of a branch: whether they are local times; if so they could replace `pickup_hours`.
11. Price tags (`price_tags`, an "Online Menu" price): whether online orders should use them instead of the branch price.
12. The rate limit with a menu of 500 products (10 calls), and whether webhooks (`order.updated`) should replace reading
    the state.

## Limits

- Pick-up only: delivery needs a customer address with a delivery zone (`customer_address_delivery_zone_id`,
  coordinates) and a delivery charge the adapter cannot quote from a postal code.
- `host_confirms` only: `bizplug_checkout` would add a payment of a Foodics payment method of type 7 to the order
  (scope `orders.limited.pay`); to design with BizPlug's checkout.
- No combos, discounts, coupons, charges or loyalty.
- Products with a modifier that has free options are shown but not quoted (which options are free is not documented).
- At most 500 products (10 pages); `truncated` beyond.
- One branch per connection; connect again for another.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `FOODICS_API_BASE` | default `https://api.foodics.com/v5` | `https://api-sandbox.foodics.com/v5` for a sandbox account. |

The adapter keeps nothing between calls except a "withdrawn through BizPlug" mark per cancelled order, so a durable
`STORE_URL` keeps that state across restarts. `node src/server.ts` runs the adapter alone.
