# Loyverse adapter (DRAFT reference for `order/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** BizPlug's listing check accepts [`order/1`](../../kit/contracts/order-1.md),
a business can connect an `order/1` integration under Partner integrations in the BizPlug portal (plug-in 0.100.0),
and the plug-in then uses it when answering customers. But this adapter is deployed and listed, but nothing here
has run against a real Loyverse account: every test runs against a stand-in built from Loyverse's published OpenAPI
file.

**This adapter offers only `bizplug_checkout`, and BizPlug has not built `bizplug_checkout` for orders.** BizPlug
places `order/1` orders only as `host_confirms` today, which Loyverse cannot take (below). So, if it were connected,
the plug-in could show the Loyverse menu, but each order would reach the restaurant as a request from BizPlug, not as
a Loyverse receipt, until BizPlug builds its checkout for orders. See [Verify against a real account](#verify-against-a-real-account).

[Loyverse](https://loyverse.com) is a free point of sale for cafés, restaurants, bars and small shops, used worldwide.
Its API is documented at https://developer.loyverse.com/docs/ (the OpenAPI file:
https://developer.loyverse.com/docs/API-Reference__v1.0.yaml).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`loyverse.json`](listing/loyverse.json) | `order/1` | `<ADAPTER_BASE_URL>/loyverse` | Its Loyverse menu (items, variants, modifiers, prices, photos) for one store in the plug-in, signed pickup quotes, and orders paid in BizPlug's checkout, recorded in Loyverse as paid sales receipts |

BizPlug runs this adapter at `https://adapters.bizplug.ai/loyverse`. Its listing is published as `community/integrations/loyverse.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first.

## What Loyverse's API can do with an order, and what this adapter does

Loyverse's API writes **one kind of sale: a sales receipt** (`POST /receipts`, "Create a sales receipt"). A receipt
is a finished sale: it carries its payment (`payments`, at most one in a POST), it counts in the sales reports and
takes stock. The API has **no open ticket and no unpaid order**: Loyverse's open tickets (saved orders a café pays
later) exist only in the POS app and are not in the API (checked in the API reference, December 2026: no endpoint,
field or webhook for tickets). A receipt can be read (`GET /receipts/{number}`, `cancelled_at`) and refunded
(`POST /receipts/{number}/refund`), not withdrawn.

So the adapter does not offer what it cannot do:

- **`host_confirms` is not offered.** In `order/1` it means "the order reaches the restaurant's system as an open,
  unpaid order the restaurant accepts". Loyverse cannot hold one. A receipt written without payment would be a sale
  the restaurant never made, in its reports and its stock.
- **`partner_link` is not offered.** Loyverse has no online ordering page of its own.
- **`bizplug_checkout` is offered.** `POST /v1/order` holds the order for 45 minutes **in the adapter only**: nothing
  is written to Loyverse and no stock is reserved. BizPlug's checkout charges the signed total, then
  `POST /v1/order/{id}/confirm` writes the paid sales receipt to Loyverse, with the business's own payment type for
  BizPlug, the signed prices, the customer's name and contact, the pickup time and the notes. A paid order is a sale
  in Loyverse, which is exactly what a receipt is.

What the restaurant sees: a receipt with source `BizPlug` and order name `BizPlug-<id>` in the Back Office's
receipts. **Whether it reaches the kitchen** (a kitchen printer or the Kitchen Display app) or shows on the POS is not
documented, and is the first thing to check (below). Until it is, a restaurant must watch its receipts, or a webhook
(`receipts.update`) must tell it: an order nobody prepares is worse than no order.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/restaurants/loyverse
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Loyverse, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real Loyverse, on your machine (needs an access token)
```

## What a business needs

- A Loyverse account. Loyverse's pricing page lists Integrations (the API and access tokens) among its free tools;
  one third-party guide says tokens need a paid add-on on some plans (not confirmed: check the Back Office).
- A **personal access token**: Back Office, Integrations, Access tokens, Add access token (Loyverse's help: "How to
  Create Tokens for API"; up to 20 per account). It gives full access to the account (Loyverse's own warning), so
  the adapter only reads and writes what is listed below.
- A **payment type** for BizPlug orders: Back Office, Settings, Payment types, add one of type Other named `BizPlug`
  (or another name, given at connect), available in the store.
- Fixed prices for what it sells online (variable prices and items sold by weight are shown, never quoted), and taxes
  included in the price (see Limits).

## Connecting

`connect.kind: "fields"`. The adapter checks the token with `GET /merchant/` (the account's currency), picks the
store (`GET /stores`) and the payment type (`GET /payment_types`), reads the menu once, and seals everything into the
connection token. Nothing is stored.

| Field | | |
| --- | --- | --- |
| `access_token` | required | Never leaves the sealed connection token. |
| `time_zone` | required | IANA, such as `Europe/Lisbon`. Loyverse's API gives no time zone for a store or account. |
| `store_id` | when the account has several stores | Store IDs are not shown in the Back Office: connect without it, and the answer lists each store's name and ID. |
| `payment_type` | default `BizPlug` | The name of the payment type paid orders are recorded with. |
| `pickup_hours` | optional | `mon-fri 08:00-18:00; sat 09:00-13:00`. Loyverse's API has no opening hours. |
| `lead_minutes` | default 20 | The shortest time from now an order can be ready. |

OAuth 2.0 (an app registered at developer.loyverse.com, scopes `MERCHANT_READ STORES_READ ITEMS_READ TAXES_READ
PAYMENT_TYPES_READ RECEIPTS_READ RECEIPTS_WRITE`, tokens valid 12 hours with a refresh token) is documented by
Loyverse but not built here: a personal access token needs no app review and no stored refresh token.

## How Loyverse maps to the contract

**Menu** (`GET /items`, `/categories`, `/modifiers`, `/taxes`, paged by 250 with `cursor`, up to 1,000 items read):

| order/1 | Loyverse |
| --- | --- |
| item | an item that is not deleted and has a variant; ordered by name |
| `price` | the variant's entry for the store in `stores[]` (`pricing_type: FIXED`, `price`), else `default_pricing_type`/`default_price`; in minor units exactly, never rounded (`1.333` gives no price) |
| `price: null` | `VARIABLE` pricing (typed at the till), `sold_by_weight`, a price that is not whole cents, or an `ADDED` tax on the item: shown, never quoted |
| `available` | `available_for_sale` in the store (default true) |
| `variants`, `variant_required` | an item with option names (`option1_name`...): each variant, named by its option values, with `attributes` and `sku`; the item's price is the lowest of its available variants |
| `tax_rate`, prices include tax | the item's one `INCLUDED` tax in the store (several: no `tax_rate`) |
| `option_groups` | the item's `modifiers_ids` available in the store, each an optional group (`min: 0`, `max`: all its options); an option adds its `price`. An option whose price is not whole cents is left out |
| categories | `category_id`, used categories only |
| `image_urls` | `image_url` when https |
| `allergens`, `dietary`, `stock` | never set: Loyverse has no allergen or dietary field, and its API does not say whether a sale beyond the stock count is refused, so a count is not shown as a limit (`/inventory` is not read) |
| `?q=`, `?category=` | filtered here: Loyverse's API has no search |

**Quote**: priced here from the menu (read again when older than a minute), VAT included; `taxes` shows each
included tax's share for information. Pickup only; `asap` is now plus the lead time; earlier is `too_soon`, outside
`pickup_hours` is `closed`.

**Order** (`bizplug_checkout` only): the basket is priced again from Loyverse; a price changed or an item gone
answers `409 unavailable` and holds nothing. One quote makes one hold (the kit's `placeOnce`). What the receipt needs
later (lines, the customer's name, email and phone, the notes) is kept **sealed** in the store (`kit.secrets`) until
the hold ends plus an hour, and deleted once the receipt is written.

**Confirm**: the payment must be the signed total and currency. `POST /receipts` with `store_id`, `order:
"BizPlug-<id>"`, `source: "BizPlug"`, `note` (pickup time, payment reference, customer, note), `line_items`
(`variant_id`, `quantity`, `price` as signed, `line_note`, the included taxes as `line_taxes`, the options as
`line_modifiers` with their signed `price`) and one payment (`payment_type_id`, `money_amount`, `paid_at`). A receipt
an earlier attempt made is found first by `GET /receipts?order=...&store_id=...`, so a repeated confirmation never
makes a second one.

| order/1 state | Loyverse |
| --- | --- |
| `held` | no receipt yet, within the 45-minute hold |
| `released` | released with `DELETE`, or the hold ran out |
| `confirmed` | the receipt exists |
| `cancelled` | the receipt has `cancelled_at` |

`DELETE /v1/order/{id}` releases a hold; a paid order answers `409`: it is refunded in Loyverse.

## Verify against a real account

Loyverse has no sandbox; a free account with a test store will do. Facts read in the API reference (December 2026):
the endpoints and fields above, paging, soft deletion, the error list, 401/402/429, the rate limit (300 requests in
300 seconds per account), and that a POST receipt takes at most one payment. To check, in order:

1. **Does an API receipt reach the kitchen?** Whether a receipt made by `POST /receipts` prints on a kitchen printer,
   shows in the Kitchen Display app or on the POS. If not, the restaurant needs a webhook or another alert before
   this adapter is listed.
2. Whether `payments` is accepted with `payment_type_id` and `paid_at` (as the docs' example sends) and `money_amount`
   (the schema marks it required and read-only at once), and whether a payment type of type Other is accepted.
3. Whether `total_money` of the receipt equals the signed total when every line carries its `price`, `line_taxes`
   with the item's included taxes, and `line_modifiers` with their `price`; and whether leaving `line_taxes` out
   applies the item's taxes anyway.
4. Whether `GET /receipts?order=` filters by the exact order name.
5. Whether a variant without an entry for a store in `stores[]` is sold there at its default price (read so here).
6. Whether modifiers can be required or single-choice in Loyverse (the API says neither; read as optional, any
   number).
7. Whether personal access tokens need a paid add-on on any plan.
8. The account's `currency.decimal_places` for currencies such as JPY or KWD (a mismatch with the currency's own
   minor unit is refused at connect).

## Limits

- **No `host_confirms`**: Loyverse's API cannot hold an unpaid order (above). BizPlug has not built
  `bizplug_checkout` for orders yet either, so until it does, an order through this adapter reaches the restaurant as
  a request from BizPlug: nothing is paid or written to Loyverse.
- **Added taxes** (`ADDED`, as US sales tax usually is): Loyverse does not document how it rounds them, so an item
  with one is shown without a price and not quoted. A menu priced this way cannot be ordered from.
- A hold reserves nothing in Loyverse: an item sold out at the till in the 45 minutes is still recorded when paid.
- Discounts, loyalty points, customers (`customer_id`), dining options and delivery are not used.
- At most 1,000 items are read and 500 answered (`truncated` beyond).

## Deploy

As every adapter ([kit/README.md](../../kit/README.md)), plus:

| Variable | | |
| --- | --- | --- |
| `LOYVERSE_API_BASE` | default `https://api.loyverse.com/v1.0` | Loyverse's API. Every business's token is sent here: https only. |

A held order's details are kept in the kit's store until it is paid: with several instances, set `STORE_URL` to a
shared store.
