# Tilby adapters (DRAFT reference for `order/1` and `table/1`)

**Status: DRAFT reference; the order adapter is deployed and listed, the table adapter deployed but not listed; neither tested on a real account.** These are the first restaurant adapters, built to prove the
[`order/1`](../../kit/contracts/order-1.md) and [`table/1`](../../kit/contracts/table-1.md) DRAFT contracts and the
[kit](../../kit/README.md) against a real restaurant management system's documented API. BizPlug's listing check
accepts both. A business can connect `order/1` under Partner integrations in the BizPlug portal (plug-in 0.100.0), and
the plug-in then uses it when answering customers; `table/1` cannot be connected in the portal (a restaurant connects
`order/1` there), so no plug-in calls the table adapter. Both are deployed but neither is listed, and nothing here has run
against a real Tilby shop:
every test runs against a stand-in built from Tilby's published OpenAPI. See [To verify](#to-verify-in-a-tilby-sandbox).

[Tilby](https://www.tilby.com) (by Zucchetti) is an Italian cloud POS used by restaurants, bars and shops. Its API is
documented at https://developer.tilby.com (index: https://developer.tilby.com/llms.txt).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`tilby.json`](listing/tilby.json) | `order/1` | `<ADAPTER_BASE_URL>/tilby` | Its Tilby menu (items, prices, photos, allergens, options) in the plug-in, signed takeaway quotes, and pickup orders sent to Tilby as open take-away sales it confirms |
| [`tilby-tables.json`](listing/tilby-tables.json) | `table/1` | `<ADAPTER_BASE_URL>/tilby-tables` | Open times derived from its Tilby booking shifts, and reservation requests sent to Tilby as provisional bookings it confirms |

BizPlug runs both adapters, at `https://adapters.bizplug.ai/tilby` (orders) and
`https://adapters.bizplug.ai/tilby-tables` (tables). The order listing is published as `community/integrations/tilby.json` (from the draft in `listing/`), so a restaurant can connect it; it has not yet been tested on a real Tilby shop, so connect it on a test plug-in first. The table listing (`listing/tilby-tables.json`) waits until the portal connects `table/1`.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/restaurants/tilby
npm run demo        # both adapters on 127.0.0.1 with a stand-in for Tilby, BizPlug played against them over HTTP
npm test            # the adapters' tests, no network
npm run dev         # both adapters against the real Tilby, on your machine (needs a shop's token)
```

`npm run demo` connects, reads the menu, gets a signed quote, places an order, reads its state and cancels it; then
reads a day's open times, gets a signed slot, makes a reservation request and cancels it. Every request carries a
signature made with the development key, which the adapters check as they will check BizPlug's.

## Connecting a shop

`connect.kind: "fields"`. Tilby issues a **static token bound to one shop** (Authentication guide); the shop owner
gives it. The adapter checks it with `GET /sessions/me` (which also names the shop and the token's user, who becomes
the sale's seller) and seals it with the settings into the connection token. Nothing is stored.

| Field | Listing | |
| --- | --- | --- |
| `api_token` | both | Required. Never leaves the sealed connection token. |
| `price_list` | orders | `1` to `10`, default `1`: which of Tilby's ten price lists (`price1` ... `price10`) online orders use. |
| `pickup_hours` | orders | Optional, `mon-fri 12:00-14:30 19:00-23:00; sat-sun 19:00-23:30`. Tilby's API has no opening hours, so without it any time is quoted and the restaurant confirms each order. |
| `lead_minutes` | both | Default 20 (orders) and 60 (tables). |
| `time_zone` | both | Default `Europe/Rome`. Tilby's shift times are local and its API names no zone. |

## How Tilby maps to the contracts

**Menu** (`GET /items` with `on_sale=true`, `GET /categories`, `GET /departments`, all paged by 100 up to 1,000):

| order/1 | Tilby |
| --- | --- |
| item, price | an item on sale and not deleted, not in a category with `display: false`; `price<N>` of the connection's price list, decimal euros **VAT included**, in minor units exactly (never rounded: `3.333` gives no price) |
| `tax_rate` | the VAT (`vat.value`) of the price list's department: `department_id` for list 1, `department<N>_id` for the others |
| `price: null` | `request_weighing` (sold by weight) or a price that is not a whole number of cents: shown, never quoted |
| categories | `categories` used by an item, in Tilby's `index` order |
| `image_urls` | `images[].image_url` (not deleted, https only), then `thumbnail` |
| `allergens` | `allergens[].name` as the shop entered them; none claimed when there are none. Tilby has no dietary field: `dietary` is never set |
| `option_groups` | the category's `variations`, then the item's: one value each (`required` makes it a required choice); a value adds `price_difference`, or `price_difference_type: "perc"` percent of the item's price. A value whose price is not a whole number of cents is **left out** (order/1 requires an exact integer; a basket naming it is `unknown_option`); a required choice left with no value makes the item `available: false`, quoted as `no_price` |
| `variants` | none: Tilby's `combinations` are retail SKUs, not menu sizes |

**Quote** (`POST /v1/quote`): priced here from the menu (read again when older than a minute), line by line, VAT
included; `taxes` shows the VAT in the total per rate, for information. Pickup only; `asap` is now plus the lead time;
a time before the lead time is `too_soon`, outside `pickup_hours` is `closed`. A Tilby item needs a department and a
VAT rate to be sold: without them it is `no_price`.

**Order** (`POST /v1/order`, `host_confirms` only): `POST /sales` with `status: "open"`, `order_type: "take_away"`,
`deliver_at` (the quote's ready time), `external_id: "bizplug-<offer key>"`, `channel: "bizplug"`, `sale_customer`
(name, email, mobile), `notes` (the customer's note, phone and email) and `sale_items` each with `item_id`, `name`,
`department_id`/`department`, `vat_perc`, `price`, `final_price`, `final_net_price` (Tilby's two-decimal net), the
chosen `variations` and the line's note, and the session's user as seller. Before sending, the basket is priced again
from Tilby: an item gone or a price changed answers `409 unavailable` and sends nothing. One quote makes one sale: the
kit's `placeOnce` claims the quote, and a sale an earlier attempt made (its answer lost) is found by `external_id`.

| order/1 state | Tilby sale |
| --- | --- |
| `requested` | `status: "open"` |
| `accepted` | `status: "stored"` (to verify) |
| `completed` | `status: "closed"` (paid at the till) |
| `cancelled` | `deleted_at` set, or the sale is gone |

`DELETE /v1/order/{id}` deletes an open sale (`DELETE /sales/{id}`); a stored or closed one answers `409`.

**Table availability** (`GET /booking_shifts`, `GET /bookings` of the day): a shift applies to a date within
`start_period`..`end_period` on its `weekdays_period`; it offers a time every 30 minutes from `start_time` to
`end_time` (both written as `"19:00:00"` or as `68400` seconds: the docs use both). With `online_seats_limit` above 0,
a time is `full` when the people of the shift's bookings (not cancelled or no-show) and the party pass the limit; with
no limit (null or 0) every time is open and the restaurant confirms by hand. `default_duration` (else 90 minutes) is
the reservation's length.

**Reservation** (`host_confirms` only): `POST /tilby_bookings` (the upsert by `external_id`) with
`status: "provisional"`, `booked_for`, `duration`, `people`, `shift_id`, `source: "BizPlug"`, `notes`, and a
`booking_customer` whose `uuid` is made from the shop and the email, so the same person is one Tilby customer. Tilby
warns that two simultaneous upserts with one `external_id` make two bookings: `placeOnce` makes this the only call,
and a booking an earlier attempt made is found by `external_id` first.

| table/1 state | Tilby booking `status` |
| --- | --- |
| `requested` | `provisional` |
| `confirmed` | `confirmed` |
| `seated` | `arrived`, `seated` |
| `completed` | `departed` |
| `no_show` | `noshow` |
| `cancelled` | `cancelled`, or deleted |

`DELETE /v1/reservation/{id}` sends `PUT /bookings/{id}` with the booking as Tilby gave it and
`status: "cancelled"`; a seated or completed one answers `409`.

## What is verified, and what is not

**Read in Tilby's official docs** (the OpenAPI blocks of the reference pages, December 2026): the static per-shop
token and `GET /sessions/me`; the item, category, department and VAT fields above; list paging
(`pagination`, `per_page`, `page` from 0) and filtering by any schema field (`external_id=...`,
`<field>_since`/`_max`); `/orders` deprecated since 2024-07-01 in favour of `POST /sales`; a sale's required fields
and its `order_type` values `normal`, `take_away`, `delivery`; `GET`/`DELETE /sales/{id}`; booking shifts and
bookings, `POST /tilby_bookings` and its warning on simultaneous upserts; booking statuses.

**Built and tested here against a stand-in only.** Each test's stand-in answers with the documented shapes and
refuses (422) what the docs mark required; it is not Tilby.

### To verify in a Tilby sandbox

A sandbox is **requested from Tilby** (Sandbox environment guide: request one, sign in at https://login.tilby.com,
then ask for a static token). It is not self-serve, and approval time is not stated. Production needs a signed
quote from Tilby and **certification of the integration** (Overview of the integration process, step 8), and then a
token from each shop's owner. Each integration has a Client ID that decides which APIs its tokens may call.

1. Which host: `api.tilby.com/v2` (the OpenAPI servers) or `api.scloby.com/v2` (the Authentication guide). Set
   `TILBY_API_BASE`.
2. Whether `GET /items?on_sale=true` filters as documented, and whether deleted items are returned at all.
3. Whether a sale posted with `status: "open"` and `order_type: "take_away"` shows on the till and in the kitchen
   as an order to prepare, and whether it prints (there is an `auto_print_order` field and a PDF on automatic
   printing, not read here). Whether `channel: "bizplug"` is accepted or must be a configured channel.
4. Whether `sale_customer` without a known `customer_id` is accepted, and whether it creates a customer.
5. Whether a percentage `price_difference` applies to the price list's price (here it does, and a value whose
   percentage does not come to whole cents is left out of the menu: check how often real menus hit this), and what a variation value's `price`
   field (beside `price_difference`) means. Whether one value per variation is the rule (`max: 1` here).
6. Whether `final_net_price` must agree with Tilby's own rounding, and whether `amount`/`final_amount` are
   recomputed by Tilby.
7. What `status: "stored"` means for an order (mapped to `accepted` here), and whether `DELETE /sales/{id}` on an
   open sale is a soft delete (`deleted_at`) or refused once the kitchen started.
8. Whether `booked_for_since`/`booked_for_max` filter bookings by time, and whether `online_seats_limit: 0` means
   "no limit" (read so here) or "no online bookings".
9. Whether `POST /tilby_bookings` accepts `people` as a number (the docs' example sends a text) and `shift_id`.
10. Whether `PUT /bookings/{id}` with the GET's body is accepted as is.
11. Rate limits (none documented; a 429 answers `upstream_unavailable` here) and the shop's currency (none in the
    API; `TILBY_CURRENCY`, default EUR).

## Not built

- `bizplug_checkout` (a hold then a paid sale): needs a Tilby object that is not live yet and a way to record an
  outside payment (`payments` with a payment method made for BizPlug): to design with a sandbox.
- Delivery (`order_type: "delivery"`): no delivery fee or area in Tilby's API.
- Item `components` (ingredients to add or remove), stock counts, Tilby's rooms and tables as table/1 `areas`,
  instant confirmation (`instant`), and shop address and phone (not in `sessions/me`; `GET /chain_shops/{id}` not read).

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `TILBY_API_BASE` | default `https://api.tilby.com/v2` | Tilby's API. Every shop's token is sent here: https only. |
| `TILBY_CURRENCY` | default `EUR` | The shops' currency. |

`node src/server.ts` runs both adapters, each under its id; `ADAPTERS=tilby` runs one.
