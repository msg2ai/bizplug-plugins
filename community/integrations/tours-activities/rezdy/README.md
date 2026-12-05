# Rezdy adapter (DRAFT reference for `activity/1`)

**Status: DRAFT reference, deployed and listed.** This adapter is for products sold for a **session (a date and a start
time), per ticket type, with limited seats**: tours, excursions, attraction tickets, classes. It is built on the
[`activity/1`](../../kit/contracts/activity-1.md) DRAFT contract and the [kit](../../kit/README.md), against
Rezdy's published API. BizPlug's listing check knows `activity/1`, and a business can connect an `activity/1` integration under Partner
integrations in the BizPlug portal (plug-in 0.100.0), but the plug-in does not read it yet when answering customers: it
keeps using the business's published dates and prices. This adapter is deployed and listed, but nothing here has run against a real Rezdy
account: every test runs against a stand-in built from Rezdy's published API
specification. See [Verify against a real account](#verify-against-a-real-account).

[Rezdy](https://www.rezdy.com) is a booking system for tour and activity operators, based in Australia and used by
operators in many countries. The adapter uses the **Rezdy API for suppliers**
(https://developers.rezdy.com/rezdyapi/index-supplier.html). That page carries the full OpenAPI document, which is
what this adapter was built from.

| Listing (draft) | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/rezdy.json`](listing/rezdy.json) | `activity/1` | `<ADAPTER_BASE_URL>/rezdy` | Its Rezdy products, sessions and seats left in the plug-in, signed ticket prices that Rezdy itself quoted, bookings made in Rezdy (confirmed at once, or pending for the operator to confirm), their state and cancelling |

BizPlug runs this adapter at `https://adapters.bizplug.ai/rezdy`. Its listing is published as `community/integrations/rezdy.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes BizPlug's listing check as it is.

## Try it

You need Node 22.18 or later. There is nothing to install, no account is needed, and nothing leaves your machine:

```bash
cd community/integrations/tours-activities/rezdy
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Rezdy's API, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real Rezdy, on your machine (needs a supplier's API key)
```

`npm run demo -- --keep` keeps the adapter running and prints a connection token. To check it as BizPlug will:

```bash
node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract activity/1 --dev --insecure-local --token <token> --write
```

## What a business needs

- A Rezdy supplier account on a plan that includes API access.
- An **API key**. In Rezdy, go to Integrations, then Rezdy API, and request a key. Rezdy says a key can take up to
  48 hours to be issued. Production and staging (`api.rezdy-staging.com`) are separate systems, each with its own
  account and key.
- Products set up for sessions (booking mode "inventory"), priced per quantity, with no tax or fee added on top of
  the price (see [What is left out](#what-is-left-out)).

## Connecting

`connect.kind: "fields"`:

| Field | | |
| --- | --- | --- |
| `api_key` | required | The supplier's Rezdy API key. It is sent only in the `apiKey` header, never in an address, and lives only inside the sealed connection token. |
| `booking_url` | optional | The business's own booking page. When given, every offer also allows `partner_link`: a link through the adapter's own `/go/` address to this page with `product`, `date`, `time` (local `HH:MM`) and `tickets` added to the query. |

When a business connects, the adapter calls `GET /products`. It reads the supplier's id, alias, name and time zone,
and the currency that most products are sold in, from those products. It then reads the phone number and website
with `GET /companies/alias/{supplierAlias}` (if that call fails, they are simply left out), and seals all of it with
the key. Nothing is stored anywhere.

## How Rezdy maps to the contract

Every call sends the header `apiKey: <key>`. Every Rezdy answer carries `requestStatus { success, error { errorCode,
errorMessage } }`. The adapter reads `success: false` as a refusal whatever the HTTP status is.

| activity/1 | Rezdy |
| --- | --- |
| `GET /v1/location` | `id` is the products' `supplierId`, `name` is `supplierName`, `timezone` is the first offered product's `timezone`, and `phone` and `website` come from the company. `methods` follow from the products' `confirmMode` and the booking page |
| product, id `productCode` | Every product with `bookingMode: "INVENTORY"` in the connection's currency. Products whose `apiBookingSupported` is false are left out. `name`; `description` (else `shortDescription`) as plain text; `images[].largeSizeUrl` (else `itemUrl`), https only, at most 5; `durationMinutes`; `locationAddress` as the meeting point; `bookingUrl` as `booking_url`; `cancellationPolicyDays` as the cancellation summary |
| `timed` | Always `true`: Rezdy sells a session at a start time. An all-day session (`allDay`) still has a start time at local midnight |
| ticket categories | Price options with `priceGroupType` set to `EACH` or unset. The category id is the option's `id`, the name is its `label`, and the price is its `price` |
| `min_tickets`, `max_tickets` | The product's `quantityRequiredMin` and `quantityRequiredMax`. They are published only when every option takes one seat (`seatsUsed` 1). A quote always checks them against the seats the tickets take, and checks an option's own `minQuantity` and `maxQuantity` |
| money | Rezdy writes decimals in the major unit (`95.0`). The kit turns them into minor units only when exact, and never rounds |
| `GET /v1/availability` | `GET /availability?productCode=&startTimeLocal=<from> 00:00:00&endTimeLocal=<to> 23:59:59`, 100 to a page, following `offset`. One slot per session. `startTimeLocal` gives `date` and `local_time`, and `startTime` gives the UTC `start` (a session where the two disagree in the product's time zone is dropped). `seatsAvailable` gives `remaining`, and 0 means `sold_out`. A start inside the product's `minimumNoticeMinutes` is `too_soon`. A session's own `priceOptions` (Rezdy's per-session prices) give `prices`; on a shared session, only those of this product count |
| `POST /v1/quote` | First the session is checked: it must exist, be open, and have seats for every ticket (`seatsUsed` × quantity). Then `POST /bookings/quote` is called with `items[{ productCode, startTimeLocal, quantities[{ optionLabel, value }] }]`, which reserves nothing. Rezdy's `totalAmount` must equal the sum of the lines (each line is the session price, else the product price, times the quantity), and each `optionPrice` must equal the line's unit price. Otherwise the answer is `unknown`, never a signed price. Rezdy error codes become reasons: 21 `not_enough_places`, 22 `closed`, 26 and 27 `too_soon`, 18 `too_few_tickets`, 19 `too_many_tickets`, 32 `unknown_category` |
| `POST /v1/book` (`instant`, `host_confirms`) | First `GET /bookings?resellerReference=<ref>`, where the reference is made from the offer and the connection: a booking whose answer was lost is found, not made twice. If none is found, the tickets are quoted again; if seats are gone or the price changed, the answer is `409` and nothing is booked. Then `POST /bookings` is sent with the same item, `customer { firstName, lastName, email, phone }` (the name is split at its last space), `comments` (the customer's note) and `resellerReference`. **No payment is sent**: the booking keeps its `totalDue`, and the business takes payment itself (`payment: "at_business"`). `CONFIRMED` answers `confirmed` with Rezdy's `orderNumber` as `reference`. A pending status answers `requested` |
| which method | `confirmMode` `AUTOCONFIRM` gives `instant` and `MANUAL` gives `host_confirms`. `MANUAL_THEN_AUTO` and `AUTO_THEN_MANUAL` switch at `confirmModeMinParticipants`, counted in seats |
| `partner_link` | The business's booking page, filled in, behind the adapter's `/go/` link. Nothing is booked |
| `GET /v1/book/{id}` | `GET /bookings/{orderNumber}` (the order number is sealed in the id, tagged for the connection). It answers `date` from the first item's `startTimeLocal`, `start` from its `startTime`, `tickets` from `totalQuantity`, and `updated_at` from `dateUpdated` (else `dateConfirmed`, else `dateCreated`) |
| `DELETE /v1/book/{id}` | `DELETE /bookings/{orderNumber}`, with Rezdy's default of notifying the customer. A booking already cancelled answers `cancelled` without calling Rezdy again. A session that has started, or one inside the product's `cancellationPolicyDays`, answers `409`: the customer contacts the business. No `refund` is stated, because Rezdy refunds only its own automated payments and BizPlug took no payment |

| activity/1 state | Rezdy `status` |
| --- | --- |
| `requested` | `PROCESSING`, `NEW`, `ON_HOLD`, `PENDING_SUPPLIER`, `PENDING_CUSTOMER` |
| `confirmed` | `CONFIRMED` |
| `cancelled` | `CANCELLED`, `ABANDONED_CART` |

Rezdy has no `completed`, `declined` or `no_show` status, so the adapter never answers them.

**One offer, one booking.** The kit's `placeOnce` claims the offer, so a repeated `POST /v1/book` gets back what the
first one got, on any instance. Under that, the `resellerReference` is the same for every attempt with one offer, and
it is looked up before booking.

**Errors.** No answer in time, a 5xx, or an answer that is not Rezdy's envelope gives `503 upstream_unavailable`.
Rezdy's rate limit (100 calls a minute per key, answered with HTTP 406) also gives `503`, with `Retry-After`. A key
that Rezdy refuses (HTTP 401 or 403, or error codes 4, 5 or 6) gives `401`: connect again.

## What is left out

These are left out because the adapter cannot state them exactly:

- Products with `bookingMode` `NO_DATE` (gift cards, open-dated items) or `DATE_ENQUIRY` (enquiries), and products in
  another currency than the connection's.
- Products with a tax or fee that is **not** a percentage included in the price (`taxType` other than `PERCENT`, or
  `priceInclusive` not true): their listed price is not what the customer pays.
- Price options with `priceGroupType: "TOTAL"` (a price for a whole group): it is not documented how Rezdy counts
  them. A product with only such options is left out.
- Products where two price options share a label: Rezdy books quantities by `optionLabel`.
- **Extras**: the contract's `per: "booking" | "person"` does not map exactly onto Rezdy's `extraPriceType`
  (`ANY`, `FIXED`, `QUANTITY`), whose pricing the docs do not spell out. A quote with extras answers
  `unknown_extra`.
- Pickups, per-participant booking fields, promo codes, vouchers, and payments taken through Rezdy (RezdyPay).
- `bizplug_checkout`. Rezdy's quote reserves nothing, and the contract leaves holds out for now.
- Webhooks (Rezdy has them, but the contract has none).
- More than 300 products read (at most 200 offered), and more than 500 sessions in one availability call.

## Verify against a real account

None of this has been checked against a real Rezdy account. The facts above are read from Rezdy's published
OpenAPI document (December 2026). To check with a staging account (Rezdy's docs say staging is a separate system with
its own accounts and keys; ask Rezdy how to get one), run `REZDY_API_BASE=https://api.rezdy-staging.com/v1 npm run dev`
and play BizPlug with `node ../../kit/bin/play.ts`:

1. The HTTP status Rezdy uses for errors (`success: false`). The adapter reads the envelope whatever the status is.
   Also check that an unknown key answers 401 or error code 4.
2. Whether `POST /bookings/quote` works with no `customer`, and whether its `totalAmount` includes percentage taxes
   that are in the price, so that it equals the sum of the options' prices.
3. Whether `POST /bookings` with no `payments` is accepted, and which status it gets for an `AUTOCONFIRM` product
   (`CONFIRMED` with a `totalDue` is assumed) and for a `MANUAL` one (`PENDING_SUPPLIER` is assumed).
4. Whether a supplier-made booking keeps `resellerReference`, and whether `GET /bookings?resellerReference=` finds
   it (with no `role` given). This is what keeps a lost answer from making a second booking.
5. Whether a customer with only a first name is accepted (no `lastName` is sent then).
6. How `MANUAL_THEN_AUTO` and `AUTO_THEN_MANUAL` use `confirmModeMinParticipants`. The adapter assumes the second
   mode applies from that many participants on.
7. Whether `startTimeLocal` windows with `00:00:00` and `23:59:59` return every session of those days, all-day
   sessions included.
8. Whether `DELETE /bookings/{orderNumber}` can cancel a booking inside the product's cancellation policy (the
   adapter refuses those itself), and what an `ABANDONED_CART` booking means for a supplier.
9. Whether `apiKey` sent as a header (not as a query parameter) is accepted on every endpoint, as the docs say.
10. Rezdy's rate limit in practice (100 a minute, HTTP 406), and whether it sends `Retry-After`.

## Deploy

As for every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `REZDY_API_BASE` | default `https://api.rezdy.com/v1` | The Rezdy API. Every business's key is sent there, so it must be https. Staging: `https://api.rezdy-staging.com/v1`. |

`node src/server.ts` runs it. In the folder's shared server, it would answer under `<ADAPTER_BASE_URL>/rezdy`.
