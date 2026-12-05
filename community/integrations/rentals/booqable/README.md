# Booqable adapter (DRAFT reference for `rental/1`)

**Status: DRAFT reference, deployed and listed.** This is the first time-range rental adapter, built to prove the
[`rental/1`](../../kit/contracts/rental-1.md) DRAFT contract and the [kit](../../kit/README.md)'s rental helpers
(`kit/src/rental.ts`) against a real rental system's documented API. BizPlug's listing check knows `rental/1`, and a business can connect a `rental/1` integration under Partner
integrations in the BizPlug portal (plug-in 0.100.0), but the plug-in does not read it yet when answering customers: it
keeps using the business's published rates. This adapter is deployed and listed, but nothing here has run against a real Booqable account: every test runs against a
stand-in built from Booqable's published API docs. See [To verify](#to-verify-in-a-booqable-trial).

[Booqable](https://booqable.com) is rental management software used by equipment, bike, camera, party, AV and
outdoor rental businesses (and anything rented by the hour or the day). Its API v4 is documented at
https://developers.booqable.com (index: https://developers.booqable.com/llms.txt).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/booqable.json`](listing/booqable.json) | `rental/1` | `<ADAPTER_BASE_URL>/booqable` | Its Booqable rental products in the plug-in, live availability for the customer's start and end times, Booqable's own price signed, and bookings sent to Booqable as draft orders it reserves (or reserved at once) |

BizPlug runs this adapter at `https://adapters.bizplug.ai/booqable`. Its listing is published as `community/integrations/booqable.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes the listing check as it is (see
[BizPlug's side](#bizplugs-side)).

### Why Booqable

Of the rental and coworking systems surveyed (Nexudus, OfficeRnD, Optix, Cobot, Andcards, Spacebring, Skedda, Rent
Centric, TSD, HQ Rental Software, Booqable, Rentle, Rentsyst and others), Booqable is the one that can be built and
tried **now**: a business makes an API access token itself (no partner programme), there is a 14-day trial with no
card, and its public docs cover every call `rental/1` needs (catalogue, availability for an exact range, the price for
a range, orders, cancelling, webhooks), down to field names and error codes. It is not tied to one industry: desks,
rooms, bikes, cars and courts are all "products" rented for a range. Runners-up: **HQ Rental Software** for car rental
(detailed public API with a reservation flow, but API access is on its PRO plan) and **Nexudus** for coworking (its
Marketplaces API is almost `rental/1`'s shape, but needs a Nexudus account from sales or a trial).

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/rentals/booqable
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Booqable, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real Booqable, on your machine (needs a company's access token)
```

`npm run demo` connects, reads locations and resources, asks what is free in a range, gets a signed quote, books it
(twice, to show one offer makes one order), reads its state and cancels it; then books a meeting room instantly and
shows that an overlapping time is refused and the hour right after it is free. Every request carries a signature made
with the development key, which the adapter checks as it will check BizPlug's.

## Connecting a company

`connect.kind: "fields"`. Booqable gives each employee **access tokens they make themselves**: in Booqable, open your
user's settings (`https://<slug>.booqable.com/employees/current`), name a new authentication method (BizPlug) and
create it (Authentication guide). The adapter checks it with `GET /companies/current` and seals it with the settings
into the connection token. Nothing is stored.

| Field | | |
| --- | --- | --- |
| `company_slug` | required | The first part of the Booqable address (`canal-hire` for `canal-hire.booqable.com`); the whole address is accepted too. |
| `api_token` | required | The access token. Never leaves the sealed connection token. |
| `resource_type` | default `equipment` | What the company rents: `equipment`, `vehicle`, `desk`, `office`, `meeting_room`, `day_pass`, `venue`, `court`, `other`. A product with one of these as a Booqable **tag** (`meeting-room` works) is that type instead. |
| `confirmation` | default `request` | `request`: a draft order the business reserves (`host_confirms`); `instant`: reserved at once when free; `both`. |
| `lead_minutes` | default 60 | The shortest time from now a rental can start. |

**Test credentials**: start a free trial at https://booqable.com (14 days, no card), add a location and a few rental
products, then make an access token as above. Booqable's pricing page lists "API access" on the Grow and Scale plans
and gives a trial "full access to all features"; whether a trial's tokens reach the API is to verify. A token is
typed into the connect call only (the kit's `createCaller` signs it, as `scripts/demo.ts` does); never commit one.

## How Booqable maps to the contract

**Time.** rental/1 sends and answers real UTC. Booqable keeps rental times (`starts_at`, `stops_at`, and the
`from`/`till` of availability and prices) as **the company's wall-clock time written with a `Z`** (Orders: Rental
Period and Time Zones): `2027-03-12T10:00:00Z` is 10:00 in Amsterdam for an Amsterdam company. The adapter converts
every time with the company's time zone (`settings.defaults.timezone`, else `companies.default_timezone`), also across
a change to or from summer time, and answers the local times (`local_start`, `local_end`) for the assistant.

| rental/1 | Booqable |
| --- | --- |
| `GET /v1/locations` | `GET /locations`: not archived, `location_type` not `internal`, pickup enabled. Every location has the company's time zone and `currency`. A country is passed on only as a two-letter code |
| resource | a product with `product_type: rental`, not archived, shown in the store. `kind: category` (Booqable assigns the stock item); `type` from a tag or the connection; `name`, `description` (or `excerpt`), `photo_url` (https only) |
| `rates` | `price_type: simple` with `price_period` hour, day or week: `base_price_in_cents` per period. `fixed`, `structure` (tiered), `private_structure` and minute or month periods give no rate: the quote prices them |
| `deposit` | the product's `deposit_in_cents` |
| `extras` | products shown in the store with `product_type` `sales_item` (or `consumable`) or `service`: a sales item or fixed price per rental, a service with an hourly or daily price per period, otherwise no price (the quote then answers `unknown`) |
| `spans` | `hours` and `days`, or `days` only when the company's `settings.orders.use_times` is false |
| `prices_include_tax` | `settings.pricing.tax_strategy` is `inclusive` |
| `GET /v1/availability` | `GET /inventory_availabilities` with `from`, `till` (the exact range), `item_id` (up to 50 at once) and `location_id`: `available` units. Items Booqable does not track are not reported and count as free |
| `POST /v1/quote` | availability as above, then `GET /item_prices` for the resource and its extras over the range: `price_each_in_cents` × quantity per line, labelled with Booqable's `charge_label` ("3 days"). Inclusive tax: `total` is what the customer pays; exclusive: `tax_included: false` and `taxes_added: true` (Booqable does not give the tax per quote) |

**Booking** (`POST /v1/book`), Booqable's own booking flow (Orders: How to Build a Booking Flow):

1. One offer makes one order: the kit's `placeOnce` claims the offer, and the order is **tagged**
   `bizplug-<offer key>` (a key derived from the signed offer). `GET /orders?filter[tag_list]=...` finds an order an
   earlier attempt made: one with its products is the booking; one without (the answer to `POST /orders` was lost) gets
   its products now. Never two live orders for one offer.
2. Availability is checked again; taken meanwhile is `409 unavailable` and nothing is made.
3. The customer is found by email (`GET /customers?filter[email]=`) or made (`POST /customers`).
4. `POST /orders` with `starts_at`/`stops_at` (wall clock), `start_location_id`, `stop_location_id` (a one-way rental
   returns elsewhere), `customer_id`, `status: draft` and the tags.
5. `POST /order_fulfillments` with a `book_product` action (`mode: create_new`) for the resource and each extra: the
   only way that allocates inventory (Lines do not).
6. `instant`: `POST /order_status_transitions` from `draft` to `reserved`. Booqable's `422 items_not_available`
   (a shortage) answers `409 unavailable`. If booking the products or reserving fails, the draft is cancelled, so
   nothing half-made is left.
7. `POST /notes` on the order: "Booked through BizPlug for <name> - <email> - Tel. <phone> - <the customer's note>".

A `draft` order does not hold inventory in Booqable (Orders: Statuses): with `host_confirms` two customers may ask for
the same time, and the business reserves one of them.

| rental/1 state | Booqable order `status` |
| --- | --- |
| `requested` | `new`, `draft` (`concept` in older answers) |
| `confirmed` | `reserved` |
| `in_use` | `started` |
| `completed` | `stopped`, `archived` |
| `cancelled` | `canceled`, or the order is gone |

`DELETE /v1/book/{id}` sends `POST /order_status_transitions` from the order's status to `canceled`; a started or
stopped one answers `409`. Booqable has no "declined": an order the business turns down is cancelled.

## What is verified, and what is not

**Read in Booqable's official docs** (developers.booqable.com, API v4, December 2026) [V]: the company endpoint
`https://{company_slug}.booqable.com/api/4/`; access tokens made at `/employees/current` and sent as Bearer; JSON:API
answers, `page[number]`/`page[size]` and `filter[...]`; money in `_in_cents` fields; the wall-clock rule for rental
times; order statuses `new`, `draft` (formerly `concept`), `reserved`, `started`, `stopped`, `canceled`, `archived`,
and that `draft` does not influence availability; the booking flow (orders, then `book_product` through order
fulfillments, then a status transition to `reserved`) and its warning about Lines; `items_not_available` with reason
`shortage`; that a canceled order cannot be restored; `inventory_availabilities` (`from`, `till`, `item_id`,
`location_id` required; `available`, `plannable`; untracked items omitted); `item_prices` (`price_each_in_cents`,
`charge_label`, `charge_length`); orders filterable by `tag_list`, customers by `email`; notes on orders; the location,
company, settings and product fields above; webhooks (`order.reserved`, `order.canceled`, ... with an HMAC signature;
not used here). The API calls itself **still in Beta**.

**Built and tested here against a stand-in only.** The stand-in ([test/helpers.ts](test/helpers.ts)) answers with the
documented shapes, counts only reserved and started orders against stock with half-open ranges, refuses reserving a
shortage with `422 items_not_available`, and refuses what the docs mark required. It is not Booqable.

### To verify in a Booqable trial

1. Whether a trial's access tokens reach the API (the pricing page puts "API access" on Grow and Scale).
2. The format `from`/`till` filters take: the wall-clock `...Z` form is sent (Orders: "use the Z form in filters");
   the examples also show `2024-10-01 09:00:00` and `... UTC`.
3. Whether `item_prices` takes several `filter[item_id][]` and `inventory_availabilities` several comma-separated
   `filter[item_id]` (both documented by example), and whether `item_prices` applies price rules, location prices and
   coupons as an order would. The order's own total is not compared with the quote yet.
4. The `tax_strategy` value for prices including tax (`inclusive` is assumed; the docs' example shows `exclusive`),
   and whether `item_prices` is before or after tax in each.
5. Deposits: the order's deposit follows `deposit_type`/`deposit_value` (company, customer); only product deposits
   are quoted here.
6. Whether `POST /orders` takes `status: "draft"` with `tag_list`, and whether `filter[tag_list]` matches one tag
   exactly.
7. What `settings.orders.use_times: false` does to times sent with an order (fixed start and stop times).
8. Whether stock per location and one-way rentals (another `stop_location_id`) behave as assumed.
9. Rate limits (none documented; a 429 answers `upstream_unavailable` here) and the largest `page[size]`.
10. The customer's phone: kept in the order's note; a customer property may be better.

## Not built

- `partner_link` (Booqable's own online store checkout for the rental): no documented deep link with a range.
- Free windows within a range (`free` in availability): Booqable answers a count for one exact range; plannings
  could give the busy times, not read here.
- Bundles, variations chosen by the customer, delivery (`fulfillment_type: delivery`), coupons, payments and deposits
  through BizPlug, webhooks for state changes.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `BOOQABLE_DOMAIN` | default `booqable.com` | Companies are at `https://<slug>.<domain>/api/4`. Every company's token is sent there: https only. |

`node src/server.ts` runs it alone; `../../server.mts` (and the `Dockerfile`) also serves it with the other adapters.

## BizPlug's side

BizPlug's listing check knows `rental/1` (`{ spans: ["hours", "days"], capabilities: ["locations", "resources",
"availability", "quote", "book"], required: ["resources", "availability", "quote"], places: "book" }`, with
`instant` among the checkout values), and a business can connect a `rental/1` integration under Partner integrations
in the BizPlug portal (plug-in 0.100.0). Not yet: the plug-in reading it when answering customers; it keeps using
the business's published rates. See the contract's
[open points](../../kit/contracts/rental-1.md#11-open-points-before-publishing).
