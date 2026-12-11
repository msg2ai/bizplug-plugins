# Order contract `order/1` — DRAFT

**Status: DRAFT, served from plug-in version 0.99.0.** The listing check accepts `order/1`, and a plug-in of that version
or later whose business connected an adapter calls it ([which plug-in version calls which contract](../COMPATIBILITY.md)).
This page is the reference the first
adapters are built against, a restaurant system ([Tilby](../../restaurants/tilby/README.md)) and two shop systems
([Shopify](../../retail/shopify/README.md), [WooCommerce](../../retail/woocommerce/README.md)), so that BizPlug's side
can be written against something that already runs. It may still change in any way until it is published.

Machine-readable: [`order-1.openapi.json`](order-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

It follows [`stay/1`](../../../../integrations/stay-1.md) everywhere it can: the same headers, request signature,
connection token, connect flow, error format, limits and money rules. Only what is about menus and orders is new.

## 1. Scope

A business that sells from a menu or a catalog connects its own system: a restaurant, café or bakery its POS or
restaurant management system (Tilby), a shop its e-commerce platform (Shopify, WooCommerce). These are the industries
of BizPlug's order engine: restaurants, coffee shops, food delivery, ghost kitchens, meal kits, grocery, convenience
stores, retail, fashion, electronics, furniture, beauty e-commerce, florists and subscription boxes. The engine's tools
(`browse_menu`, `search_products`, `place_order`, `reserve_item`, `get_order_status`...) then read the menu or catalog
from the adapter at chat time, ask it for a signed price for the customer's basket, and send the order. "Menu" below
means either; an "item" is a dish or a product. The business confirms and takes payment itself unless it chose
BizPlug's checkout.

| Call | Required | Used for |
| --- | --- | --- |
| `GET /v1/status` | yes | The **Test** button and the billing state (as stay/1 §8, `units` replaced by `items`) |
| `GET /v1/location` | yes | Who the business is: address, hours, currency, how it takes orders |
| `GET /v1/menu` | yes | Categories, items, variants, options, prices, photos, allergens, availability, stock; a search for a large catalog |
| `POST /v1/quote` | yes | The binding price for one basket, signed |
| `POST /v1/order` | yes | Places a signed quote (§7) |
| `GET /v1/order/{id}` | yes | The order's state |
| `DELETE /v1/order/{id}` | when the listing allows `bizplug_checkout`, else optional | Releases a hold; withdraws a request not yet accepted |
| `POST /v1/order/{id}/confirm` | when the listing allows `bizplug_checkout` | After BizPlug's checkout charged the signed total |
| `POST /v1/connect`, `POST /v1/connect/token`, `DELETE /v1/connect` | by `connect.kind` | As stay/1 §10, unchanged |

Paths are relative to the listing's `base_url`. Bodies are JSON (`application/json; charset=utf-8`).

## 2. Every request

As stay/1 §2, with `BizPlug-Contract: order/1`. `BizPlug-Signature` (stay/1 §2.2) is **required on every call**,
reads included: a menu is public, but a connection token alone must open nothing. The connection token is opaque, at
most 2,048 characters, sealed by the adapter (the kit seals the connection into it: no database).

What BizPlug sends: read calls carry only ids, quantities, a fulfilment type, a time and, for delivery, a postal code.
The customer's name, email and phone, a delivery address and the notes a customer typed ("no onions") go only in
`POST /v1/order`, after the customer confirmed the order in the chat.

## 3. Answers, errors, limits, formats

As stay/1 §1.1 and §3: dates `YYYY-MM-DD`, date-times UTC ending in `Z`; money an integer in the currency's minor
unit (`minor_unit: true`), **never rounded**: an amount the adapter cannot state exactly is left out and the quote
answers `unknown`. The same error body and codes (`invalid_request` 400, `unauthorized` 401, `payment_required` 402,
`not_found` 404, `unavailable` 409 only on `POST /v1/order`, `upstream_unavailable` 503). BizPlug waits 8 s for a read
and 20 s for `/v1/order*` and `/v1/connect*`; no redirect followed; at most 1 MB. Text is plain text, never HTML.

Failing closed (stay/1 §3.1): anything BizPlug cannot use means no price and no order from the adapter. The plug-in
falls back to the business's published menu and a plain order request, as it does today.

## 4. Location: `GET /v1/location`

```json
{ "id": "1330", "name": "Trattoria da Mario", "currency": "EUR", "timezone": "Europe/Rome",
  "address": { "line1": "Via Roma 1", "city": "Milano", "postal_code": "20121", "country": "IT" },
  "phone": "+39 02 1234567", "website": "https://trattoria.example",
  "hours": [ { "day": "mon", "open": "12:00", "close": "15:00" }, { "day": "mon", "open": "19:00", "close": "23:00" } ],
  "fulfilment": ["pickup"], "methods": ["host_confirms"], "lead_minutes": 20 }
```

`id`, `name`, `currency`, `timezone` (IANA), `fulfilment` and `methods` are required; the rest when the system has
them. `hours` are local times in `timezone`, `close` may be `24:00`. `fulfilment` is what the adapter takes (`pickup`,
`delivery`); `methods` the order methods it supports (§7); `lead_minutes` the shortest time from now an order can be
ready. BizPlug may cache this answer for 10 minutes.

## 5. Menu: `GET /v1/menu`

```json
{ "currency": "EUR", "minor_unit": true, "prices_include_tax": true,
  "categories": [ { "id": "12", "name": "Pizze", "image_url": "https://..." } ],
  "items": [ {
      "id": "101", "name": "Margherita", "description": "Pomodoro, mozzarella, basilico.", "category_ids": ["12"],
      "price": 800, "tax_rate": 10, "image_urls": ["https://..."],
      "allergens": ["Glutine", "Latte"], "dietary": ["vegetarian"], "available": true,
      "variants": [ { "id": "101.2", "name": "Large", "price": 1100, "available": true } ],
      "option_groups": [ { "id": "7", "name": "Aggiunte", "min": 0, "max": 3,
          "options": [ { "id": "7.21", "name": "Bufala", "price": 200, "default": false } ] } ] } ] }
```

A shop's product with sizes and colours (retail, fashion):

```json
{ "id": "8001", "name": "Linen blazer", "category_ids": ["412"], "price": 12900, "available": true,
  "variant_required": true, "image_urls": ["https://..."],
  "variants": [
    { "id": "44001", "name": "Black / M", "price": 12900, "available": true, "stock": 3, "sku": "LB-BLK-M",
      "attributes": [ { "name": "Colour", "value": "Black" }, { "name": "Size", "value": "M" } ] },
    { "id": "44002", "name": "Black / L", "price": 13900, "available": false, "stock": 0, "sku": "LB-BLK-L",
      "attributes": [ { "name": "Colour", "value": "Black" }, { "name": "Size", "value": "L" } ] } ] }
```

- At most 100 categories and 500 items. Ids match `^[A-Za-z0-9._:-]{1,64}$`. `name` at most 120 characters,
  `description` 1,000; `image_urls` at most 5, each `https`.
- `price` is the item's price in minor units for quantity 1 with no options, as the customer pays it when
  `prices_include_tax` is true (EU menus; Italian prices include IVA), before tax when false. `null`: the item has no
  exact price (priced by weight, "ask"): it can be shown but not quoted. `tax_rate` is a percentage when known.
- `variants` (sizes, formats; a shop's size and colour combinations) each **replace** the item's price; a basket
  line names at most one. `variant_required: true`: the item is only sold as one of its variants (a shop's product
  with sizes), a line without one is answered `variant_required`, and the item's `price` is the lowest variant price
  ("from"). A variant may say what it is made of, `attributes` (at most 5 `{ name, value }`, each at most 60
  characters: Colour Black, Size M), so the assistant can find "the blazer in black, size M"; it may carry its own
  `sku` and `image_url` (https). `option_groups`
  (extras, choices) each add their `price` (negative allowed: "without cheese") per unit; `min`/`max` options of a
  group per line, `min` > 0 meaning required.
- `allergens` and `dietary` are short plain-text labels **as the business entered them** (no fixed list; the EU's 14
  allergens in the business's language usually). An adapter never infers them; when the system has none, the fields
  are left out, and the plug-in says to ask the restaurant.
- `available: false` is sold out or not on sale now. Items absent from the answer are not on offer (but see
  `truncated`).
- `stock` (item without variants, or variant) is the quantity that can still be ordered, when the system counts it
  and does not sell beyond it; left out otherwise (not counted, or sold on backorder). `sku` (at most 64 characters) is
  the business's own product code, when it has one.
- BizPlug may cache the menu for 10 minutes; availability, stock and price are checked again at the quote.

**A large catalog.** A shop may have far more than 500 products. Two optional query parameters narrow the answer:
`q` (at most 100 characters: words the customer used, "linen blazer") and `category` (a category id); the adapter
answers the items its system finds for them, in the same shape. Without them it answers at most 500 items and
`"truncated": true` when there are more, so the assistant searches instead of reading the whole catalog. An adapter
whose system cannot search answers the whole menu and BizPlug filters it itself (an adapter may ignore both
parameters: a restaurant's menu is never truncated). BizPlug caches only the answer without `q` and `category`.

## 6. Quote: `POST /v1/quote`

```json
{ "items": [ { "item": "101", "variant": "101.2", "options": ["7.21"], "quantity": 2 },
             { "item": "205", "quantity": 1 } ],
  "fulfilment": { "type": "pickup", "when": "asap" } }
```

1 to 50 lines; `quantity` 1 to 99; `options` up to 20 ids, no repeats (their order does not matter). `when` is
`"asap"` or a UTC date-time from now to 14 days ahead. For `delivery`, `fulfilment.postal_code` is required (and only
the postal code: the address comes with the order).

Answer, `state` one of:

- `quoteable`: `offer` (signed, §6.1) prices exactly this basket.
- `unavailable`: the basket cannot be ordered as asked; `problems` (unsigned) say why per line, so the assistant can
  change the basket and ask again: `[{ "line": 0, "item": "101", "reason": "sold_out" }]`. Reasons: `unknown_item`,
  `unknown_option`, `sold_out`, `options_required`, `too_many_options`, `no_price`, `closed` (the time is outside the
  hours), `too_soon` (before `lead_minutes`), `fulfilment_not_offered`, `outside_delivery_area`, `variant_required`
  (the line names no variant of an item that needs one), `insufficient_stock` (fewer left than asked; the problem
  carries `stock`, the quantity that can be ordered, counted over every line of that item or variant).
- `unknown`: the adapter cannot say; no offer; optional `reason` (plain text, at most 200 characters).

### 6.1 The offer

```json
{ "kind": "signed_order_offer", "protocol_version": "0.1",
  "offer": {
    "kind": "order_offer", "protocol_version": "0.1", "contract": "order/1",
    "canonical_domain": "adapters.example", "node_id": "tilby", "offer_id": "<opaque>",
    "generated_at": "2027-03-12T17:50:00Z", "valid_until": "2027-03-12T18:00:00Z",
    "request": { "items": [ ... as asked, options sorted ... ], "fulfilment": { "type": "pickup", "when": "asap" } },
    "availability": { "available": true },
    "lines": [ { "item": "101", "variant": "101.2", "name": "Margherita (Large)",
                 "options": [ { "id": "7.21", "name": "Bufala", "price": 200 } ],
                 "quantity": 2, "unit_price": 1300, "total": 2600, "tax_rate": 10 } ],
    "price": { "currency": "EUR", "minor_unit": true, "exact": true, "tax_included": true,
               "subtotal": 3500, "charges": [], "discounts": [],
               "taxes": [ { "label": "IVA 10%", "rate": 10, "amount": 318, "included": true } ],
               "total": 3500 },
    "fulfilment": { "type": "pickup", "when": "asap" },
    "ordering": { "methods": ["host_confirms"], "payment": "at_restaurant" },
    "agent_permission": { "may_quote_as_official_direct_offer": true } },
  "signature": { "jws": "<compact JWS over offer>" } }
```

| Field | Rule |
| --- | --- |
| `canonical_domain`, `node_id`, signing keys | As stay/1 §6.1: the `base_url`'s host, the listing id, the listing's `jwks_url` |
| `valid_until` | At most 15 minutes after `generated_at` |
| `request` | The basket as asked, normalised (options sorted). `POST /v1/order` must repeat it exactly |
| `lines[].total` | `unit_price × quantity`; `unit_price` is the variant's (or item's) price plus its options' |
| `price.total` | `subtotal + charges − discounts + taxes not included`, exact. `price.exact` must be `true` |
| `taxes[].amount` | Informational when `included` is true (it is already in the prices and may be rounded); an additive tax (`included: false`) is exact and part of `total` |
| `ordering.methods` | Which of the listing's methods this offer allows (§7) |
| `ordering.payment` | `at_restaurant` (host_confirms: the restaurant takes payment) or `bizplug_checkout` |

`signature` is `{ "jws": "<compact JWS>" }` over the `offer` object, `alg: EdDSA`, a `kid` from the listing's key set.

## 7. Placing an order: `POST /v1/order`

```json
{ "method": "host_confirms", "offer": "<the offer's signature.jws>",
  "items": [ { "item": "101", "variant": "101.2", "options": ["7.21"], "quantity": 2, "note": "well done" },
             { "item": "205", "quantity": 1 } ],
  "fulfilment": { "type": "pickup", "when": "asap" },
  "customer": { "name": "Ana Silva", "email": "ana@example.com", "phone": "+39 333 1234567" },
  "note": "We are two, arriving by bike." }
```

`items` and `fulfilment` must be the ones quoted (BizPlug sends them again so a basket is never read from an offer it
cannot check); a line's `note` (at most 140 characters) and the order's `note` (500) are what the customer typed. For
delivery, `fulfilment.address` (`line1`, `line2`, `city`, `postal_code` equal to the quoted one, `country`) is
added. `customer.phone` is sent when the customer gave one; an adapter may answer 400 without it.

The adapter checks the offer is its own, for this connection, not expired, and for this basket. One offer makes
at most one order: a repeat of the call answers what the first answered (the kit's `placeOnce`).

| Method | Answer | Flow |
| --- | --- | --- |
| `host_confirms` | `{ "state": "requested", "id": "..." }` | The order reaches the restaurant's system as an open, unpaid order; the restaurant accepts it and takes payment at pickup or delivery |
| `bizplug_checkout` | `{ "state": "held", "id": "...", "hold_until": "..." }` | As stay/1 §7.2: a hold of at least 35 minutes, BizPlug charges the **signed total**, then `POST /v1/order/{id}/confirm` with `{ "payment": { "provider", "reference", "amount", "currency" } }` answers `{ "state": "confirmed" }`, idempotently; `DELETE` releases |
| `partner_link` | `{ "state": "redirect", "url": "..." }` | The business's own online ordering page (a host in `booking_hosts`) |

`409 unavailable` when an item sold out or the time closed since the quote. `id` is at most 128 characters.

### 7.1 State: `GET /v1/order/{id}`

`{ "id": "...", "state": "...", "updated_at": "..." }`, `state` one of `requested` (sent, not yet accepted),
`accepted`, `ready`, `completed`, `declined`, `cancelled`, `held`, `confirmed` (paid by BizPlug's checkout),
`released`. An adapter answers the states its system can tell apart and documents the mapping.

### 7.2 Withdrawing: `DELETE /v1/order/{id}`

Releases a hold (`{ "state": "released" }`), or withdraws a `host_confirms` request the restaurant has not accepted
(`{ "state": "cancelled" }`). Once accepted, `409 unavailable`: the customer must call the restaurant.

## 8. Listing

As a stay/1 listing with `"contract": "order/1"`, `"spans": ["orders"]`, `"capabilities"` from `location`, `menu`,
`quote`, `order` (all four required in this draft) and `checkout` from `host_confirms`, `bizplug_checkout`,
`partner_link`. The listing check does not accept `order/1` yet.

## 9. Open points (before publishing)

- **BizPlug's side does not exist yet.** It needs: `order/1` in `INTEGRATION_CONTRACTS` (listing check), an order
  provider beside `stay-provider.ts` (menu cache, quote verification with the offer's JWKS, `place_order` sending
  `POST /v1/order`, `get_order_status` reading `GET /v1/order/{id}`), the order engine reading menu items from the
  adapter instead of the published menu when one is connected, and the portal's Integrations panel for `order/1`.
- Whether `unavailable` should carry a signed offer as stay/1 does (here it does not: a basket is changed, not
  re-dated, and nothing is booked from it).
- Delivery fees and delivery areas: modelled (`charges`, `outside_delivery_area`) but no reference adapter does
  delivery yet.
- Tips, discounts and loyalty: `discounts` exists; nothing fills it yet.
- Shipping. `pickup` (collect in store, reserve to try on) and `delivery` (local, by the business) fit the order
  engine's industries; a parcel sent by a carrier does not yet. It would need a third type, `shipping`, quoted with a
  country and a postal code and priced as a `charges` line, and the full address only in `POST /v1/order`. Neither
  shop reference adapter offers it: Shopify's and WooCommerce's shipping rates depend on the full address, and a rate
  the adapter cannot state exactly would make the quote `unknown`.
- `ordering.payment` says `at_restaurant` for "the business takes payment" also for a shop; to rename (`at_business`)
  before publishing.
- Weight. An item sold by weight has `price: null` (it can be shown, not quoted), in a deli as in a restaurant.

## 10. Changes in this draft

- Retail (Shopify and WooCommerce reference adapters), all optional and backwards compatible: `GET /v1/menu?q=&category=`
  and `truncated`; an item's `variant_required`, `sku` and `stock`; a variant's `attributes`, `sku`, `stock` and
  `image_url`; the quote problems `variant_required` and `insufficient_stock` (with `stock`). An adapter that sets none
  of them (Tilby) answers as before.
