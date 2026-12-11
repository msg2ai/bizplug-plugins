# Dated activities contract `activity/1` — DRAFT

**Status: DRAFT, served from plug-in version 0.101.0.** The listing check accepts `activity/1`, and a plug-in of that version
or later whose business connected an adapter calls it ([which plug-in version calls which contract](../COMPATIBILITY.md)).
This page is
the reference the first adapters are built against ([Bókun](../../tours-activities/bokun/README.md)), so that
BizPlug's side can be written against something that already runs. It may still change in any way until it is
published.

Machine-readable: [`activity-1.openapi.json`](activity-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

It follows [`stay/1`](../../../../integrations/stay-1.md), [`order/1`](order-1.md) and [`table/1`](table-1.md)
everywhere it can: the same headers (`BizPlug-Contract: activity/1`), BizPlug's signature on **every** call, the
sealed connection token, the connect flow, the error format, the limits and the money rules. Only what is about
products sold for a date is new.

## 1. Scope

`stay/1` sells **nights**. This contract sells a **product for a date**, often at a **start time**, priced **per
ticket category** (adult, child, senior, family...) with a **limited number of places**: a tour departure, a cruise
excursion, a timed museum entry, a theme-park day ticket, a show, a match, an event night, a guest-list spot or a
table package, a wedding-date consultation. The industries BizPlug books with its stay engine for one date
(`span: "single"`: tour-operators, travel, theme-parks, museums, sports-teams, cruise-lines, wedding-services,
bars-nightlife, casinos' shows) and the dated side of `events` are its users.

The business connects its own booking system (Bókun, Checkfront, Rezdy, FareHarbor, Ventrata...). BizPlug's stay
engine then reads the products and the open dates and times from the adapter at chat time, asks it for a signed
price for the customer's tickets, and sends the booking.

| Call | Required | Used for |
| --- | --- | --- |
| `GET /v1/status` | yes | The **Test** button and the billing state (as stay/1 §8, `units` replaced by `items`: the number of products) |
| `GET /v1/location` | yes | Who the business is: name, time zone, currency, how it takes bookings |
| `GET /v1/products` | yes | Products: title, description, photos, duration, meeting point, ticket categories and their prices, extras |
| `GET /v1/availability?product=<id>&from=YYYY-MM-DD&to=YYYY-MM-DD` | yes | Open dates and start times with the places left, at most 31 days |
| `POST /v1/quote` | yes | The binding price for one product, date, start time and tickets, signed |
| `POST /v1/book` | yes (capability `book`) | Books a signed quote (§8) |
| `GET /v1/book/{id}` | yes | The booking's state |
| `DELETE /v1/book/{id}` | when the system allows cancelling | The customer cancels |
| `POST /v1/connect`, `POST /v1/connect/token`, `DELETE /v1/connect` | by `connect.kind` | As stay/1 §10, unchanged |

Paths are relative to the listing's `base_url`. Bodies are JSON (`application/json; charset=utf-8`).

## 2. Every request

As stay/1 §2, with `BizPlug-Contract: activity/1`. `BizPlug-Signature` (stay/1 §2.2) is **required on every call**,
reads included: a price list is public, but a connection token alone must open nothing. The connection token is
opaque, at most 2,048 characters, sealed by the adapter (the kit seals the connection into it: no database).

What BizPlug sends: read calls carry only a product id, dates, a start time, ticket categories and quantities. The
customer's name, email and phone and a note go only in `POST /v1/book`, after the customer confirmed the booking in
the chat.

## 3. Answers, errors, limits, formats

As stay/1 §1.1 and §3. Dates `YYYY-MM-DD` are the **business's local date**; date-times are UTC ending in `Z`, and
every start time is also given as `local_time` (`HH:MM`) in the location's `timezone` (IANA), so nobody converts
twice. Money is an integer in the currency's minor unit (`minor_unit: true`), **never rounded**: an amount the
adapter cannot state exactly is left out and the quote answers `unknown`. The same error body and codes
(`invalid_request` 400, `unauthorized` 401, `payment_required` 402, `not_found` 404, `unavailable` 409 only on
`POST /v1/book` and `DELETE /v1/book/{id}`, `upstream_unavailable` 503). BizPlug waits 8 s for a read and 20 s for
`/v1/book*` and `/v1/connect*`; no redirect followed; at most 1 MB. Text is plain text, never HTML.

Failing closed (stay/1 §3.1): anything BizPlug cannot use means no price, no availability and no booking from the
adapter. The plug-in falls back to the business's published products and a plain booking request, as it does today.

## 4. Location: `GET /v1/location`

```json
{ "id": "84211", "name": "Amalfi Boat Tours", "currency": "EUR", "timezone": "Europe/Rome",
  "address": { "line1": "Molo Pennello", "city": "Amalfi", "postal_code": "84011", "country": "IT" },
  "phone": "+39 089 000000", "website": "https://amalfiboats.example",
  "methods": ["host_confirms", "instant"] }
```

`id`, `name`, `currency`, `timezone` (IANA) and `methods` are required; the rest when the system has them. `methods`
are the booking methods the connection allows (§8). BizPlug may cache this answer for 10 minutes.

## 5. Products: `GET /v1/products`

```json
{ "currency": "EUR", "minor_unit": true, "prices_include_tax": true,
  "products": [ {
      "id": "1201", "title": "Capri boat tour", "description": "A day around Capri by gozzo boat.",
      "image_urls": ["https://..."], "duration_minutes": 480, "timed": true,
      "meeting_point": { "name": "Amalfi harbour, Molo Pennello", "address": "Molo Pennello, 84011 Amalfi",
                         "latitude": 40.6333, "longitude": 14.6029 },
      "languages": ["en", "it"],
      "ticket_categories": [
        { "id": "adult", "name": "Adult", "min_age": 18, "price": 9500 },
        { "id": "child", "name": "Child", "min_age": 4, "max_age": 17, "price": 5000 } ],
      "min_tickets": 1, "max_tickets": 12,
      "extras": [ { "id": "lunch", "name": "Lunch on board", "price": 2500, "per": "person" } ],
      "cancellation": { "summary": "Free cancellation up to 24 hours before the start.",
                        "refund_schedule": [ { "hours_before_start": 24, "refund_percent": 100 } ] },
      "booking_url": "https://..." } ] }
```

- At most 200 products. Ids (products, ticket categories, extras) match `^[A-Za-z0-9._:-]{1,64}$`. `title` at most
  120 characters, `description` 2,000; `image_urls` at most 5, each `https`.
- `timed: true`: sold for a start time on a date (a tour departure, a timed entry, a show). `timed: false`: sold for
  the whole date (a day ticket); its availability has one entry per date and a quote sends no `start`.
- `ticket_categories[].price` is the usual price of one ticket in minor units, as the customer pays it when
  `prices_include_tax` is true, before tax when false: a **from** price for browsing. A date or a start time may be
  priced otherwise (seasons, dynamic pricing): only `/v1/availability` per start time, and the quote, count.
  `null`: no fixed price (priced on request). `min_age`/`max_age` when the system has them.
- `min_tickets`/`max_tickets`: the fewest and most tickets one booking may have, when the system says.
- `extras` (an add-on: lunch, transfer, photo pack) add their `price` once per booking (`per: "booking"`) or per
  ticket (`per: "person"`); a quote may name them with a quantity.
- `cancellation.summary` is plain text as the business wrote it, at most 300 characters; `refund_schedule` rows when
  the system gives them in that form.
- `booking_url`: the business's own page for the product, when it has one (for information; a booking link that
  BizPlug sends a customer to is only ever an offer's `booking.direct_booking_url`, §6.1).
- Products absent from the answer are not on sale. BizPlug may cache the answer for 10 minutes.

## 6. Availability: `GET /v1/availability`

`product` an id from `/v1/products`; `from` and `to` real dates, `to` not before `from`, at most 31 days both
counted, not passed (yesterday still counts: it may be today where the business is) and at most 730 days ahead. `to`
may be left out for one day.

```json
{ "product": "1201", "timezone": "Europe/Rome", "currency": "EUR", "minor_unit": true,
  "slots": [
    { "date": "2027-05-12", "start": "2027-05-12T07:30:00Z", "local_time": "09:30",
      "available": true, "remaining": 7,
      "prices": [ { "category": "adult", "price": 9500 }, { "category": "child", "price": 5000 } ] },
    { "date": "2027-05-12", "start": "2027-05-12T12:00:00Z", "local_time": "14:00",
      "available": false, "reason": "sold_out", "remaining": 0 } ] }
```

One entry per start time the business sells on each day asked (one per day for a product that is not `timed`, with
no `start` and no `local_time`), in order. Days with nothing on sale are left out.

- `available` is what the system shows now: `true` with room for at least one ticket, `false` with `reason`
  (`sold_out`, `closed`, `too_soon`: past the booking cut-off).
- `remaining` is the places left when the system counts them, `null` when it sets no limit or does not say. A
  customer asking for more tickets than `remaining` is told before a quote is asked.
- `prices` per ticket category for that start, when they differ from the product's or the system gives them per
  start; left out otherwise.

Availability is **indicative**, as a stay/1 calendar: only the quote counts. BizPlug may cache this answer for 2
minutes.

## 7. Quote: `POST /v1/quote`

```json
{ "product": "1201", "date": "2027-05-12", "start": "2027-05-12T07:30:00Z",
  "tickets": [ { "category": "adult", "quantity": 2 }, { "category": "child", "quantity": 1 } ],
  "extras": [ { "id": "lunch", "quantity": 3 } ] }
```

`date` as in §6; `start` a UTC date-time from `/v1/availability` for a `timed` product, left out otherwise;
`tickets` 1 to 10 lines, one per category, quantities 1 to 100 and 100 tickets at most in all; `extras` optional, up
to 20, quantities 1 to 99.

Answer, `state` one of:

- `quoteable`: `offer` (signed, §7.1) prices exactly these tickets on this date and start.
- `unavailable`: no offer; `reason` (`sold_out`, `not_enough_places`, `closed`, `too_soon`, `unknown_product`,
  `unknown_category`, `unknown_extra`, `too_few_tickets`, `too_many_tickets`, `no_price`) and, when the system
  shows them, `remaining` and up to 3 `alternatives` (`[{ "date": "...", "start": "..." }]`, unsigned: BizPlug
  quotes one only after a new quote for it).
- `unknown`: the adapter cannot say; no offer; optional `reason` (plain text, at most 200 characters).

### 7.1 The offer

```json
{ "kind": "signed_activity_offer", "protocol_version": "0.1",
  "offer": {
    "kind": "activity_offer", "protocol_version": "0.1", "contract": "activity/1",
    "canonical_domain": "adapters.example", "node_id": "bokun", "offer_id": "<opaque>",
    "generated_at": "2027-05-01T09:50:00Z", "valid_until": "2027-05-01T10:00:00Z",
    "request": { "product": "1201", "date": "2027-05-12", "start": "2027-05-12T07:30:00Z",
                 "tickets": [ { "category": "adult", "quantity": 2 }, { "category": "child", "quantity": 1 } ],
                 "extras": [ { "id": "lunch", "quantity": 3 } ] },
    "availability": { "available": true, "remaining": 7 },
    "activity": { "product": { "id": "1201", "title": "Capri boat tour" }, "date": "2027-05-12",
                  "start": "2027-05-12T07:30:00Z", "local_time": "09:30", "timezone": "Europe/Rome",
                  "duration_minutes": 480, "meeting_point": { "name": "Amalfi harbour, Molo Pennello" } },
    "lines": [ { "category": "adult", "name": "Adult", "quantity": 2, "unit_price": 9500, "total": 19000 },
               { "category": "child", "name": "Child", "quantity": 1, "unit_price": 5000, "total": 5000 } ],
    "extras": [ { "id": "lunch", "name": "Lunch on board", "quantity": 3, "unit_price": 2500, "total": 7500 } ],
    "price": { "currency": "EUR", "minor_unit": true, "exact": true, "tax_included": true,
               "subtotal": 31500, "charges": [], "discounts": [], "taxes": [], "total": 31500 },
    "cancellation": { "summary": "Free cancellation up to 24 hours before the start.",
                      "refund_schedule": [ { "hours_before_start": 24, "refund_percent": 100 } ] },
    "booking": { "methods": ["host_confirms", "instant"], "payment": "at_business" },
    "agent_permission": { "may_quote_as_official_direct_offer": true } },
  "signature": { "jws": "<compact JWS over offer>" } }
```

| Field | Rule |
| --- | --- |
| `canonical_domain`, `node_id`, signing keys | As stay/1 §6.1: the `base_url`'s host, the listing id, the listing's `jwks_url` |
| `valid_until` | At most 15 minutes after `generated_at` |
| `request` | What was asked, normalised (tickets and extras sorted by id, an empty `extras` left out). `POST /v1/book` must repeat it exactly |
| `availability.remaining` | Places left when quoted, when the system counts them |
| `lines[].total`, `extras[].total` | `unit_price × quantity` |
| `price.total` | `subtotal + charges − discounts + taxes not included`, exact; `subtotal` is the sum of the lines and extras. `price.exact` must be `true` |
| `taxes[].amount` | Informational when `included` is true; an additive tax (`included: false`) is exact and part of `total` |
| `cancellation` | What the business's system says about cancelling this booking; absent when it says nothing |
| `booking.methods` | Which of the listing's methods this offer allows (§8) |
| `booking.payment` | `at_business` (the business takes payment: on arrival, by its own payment link) or `partner_link` (paid on the business's booking page) |
| `booking.direct_booking_url` | Required when `methods` includes `partner_link`: as stay/1 §6.1, on a host in the listing's `booking_hosts` (the adapter's own `/go/` link that forwards to the business's page) |

`signature` is `{ "jws": "<compact JWS>" }` over the `offer` object, `alg: EdDSA`, a `kid` from the listing's key
set. It signs that the adapter priced these tickets at this total when it was made; whether the places are still free
is settled by `POST /v1/book`.

## 8. Booking: `POST /v1/book`

```json
{ "method": "instant", "offer": "<the offer's signature.jws>",
  "product": "1201", "date": "2027-05-12", "start": "2027-05-12T07:30:00Z",
  "tickets": [ { "category": "adult", "quantity": 2 }, { "category": "child", "quantity": 1 } ],
  "extras": [ { "id": "lunch", "quantity": 3 } ],
  "customer": { "name": "Ana Silva", "email": "ana@example.com", "phone": "+39 333 1234567" },
  "note": "One of us is vegetarian." }
```

`product`, `date`, `start`, `tickets` and `extras` must be the ones quoted (BizPlug sends them again so a booking is
never read from an offer it cannot check). `customer.name` (at most 120 characters) and `customer.email` (200) are
always sent, `customer.phone` (40) when the customer gave one; an adapter may answer 400 without it when the system
requires one. `note` is what the customer typed, at most 500 characters.

The adapter checks the offer is its own, for this connection, not expired, and for these tickets. **One offer makes
at most one booking**: a repeat of the call (a timeout, a retry on another instance) answers what the first answered
(the kit's `placeOnce`), and an adapter whose system takes an external reference sends one derived from the offer and
looks the booking up by it before making another, so a booking whose answer was lost is found, not doubled.

| Method | Answer | Flow |
| --- | --- | --- |
| `host_confirms` | `{ "state": "requested", "id": "..." }` | The booking reaches the business's system as a request or an unconfirmed booking; the business confirms it there and takes payment itself |
| `instant` | `{ "state": "confirmed", "id": "...", "reference": "..." }` | The system had the places and the business allows instant confirmation: the booking is made and the places taken; `reference` is the system's own booking reference for the customer. The business takes payment itself (on arrival, or by its own payment request) |
| `partner_link` | `{ "state": "redirect", "url": "..." }` | No booking is made by the adapter: the customer books and pays on the business's page (`booking.direct_booking_url`) |

`409 unavailable` when the places were taken since the quote. `id` is at most 128 characters.

### 8.1 State: `GET /v1/book/{id}`

```json
{ "id": "...", "state": "confirmed", "reference": "ABT-T1234", "product": "1201", "date": "2027-05-12",
  "start": "2027-05-12T07:30:00Z", "tickets": 3, "updated_at": "2027-05-01T10:01:00Z" }
```

`state` one of `requested` (sent, not yet accepted), `confirmed`, `declined`, `cancelled`, `completed` (the activity
took place, or the ticket was used), `no_show`. An adapter answers the states its system can tell apart and documents
the mapping; the other fields when it knows them.

### 8.2 Cancelling: `DELETE /v1/book/{id}`

The customer cancels: `{ "state": "cancelled" }` and, when the system says, `"refund": { "amount": 9500, "currency":
"EUR" }` (minor units; what the business's system will refund, informational: BizPlug took no payment). Idempotent: a
booking already cancelled answers the same. Past the cancellation cut-off, used or completed: `409 unavailable`, and
the customer must contact the business.

## 9. Listing

As a stay/1 listing with `"contract": "activity/1"`, `"spans"` from `dates` (products sold for a whole date) and
`times` (products sold for a start time), `"capabilities"` from `location`, `products`, `availability`, `quote` and
`book` (all five required in this draft) and `checkout` from `host_confirms`, `instant`, `partner_link`.
`booking_hosts` names the adapter's own host when it offers `partner_link`. The listing check does not accept
`activity/1` yet.

## 10. Open points (before publishing)

- **BizPlug's side does not exist yet.** It needs: `activity/1` in `INTEGRATION_CONTRACTS` (listing check, with the
  spans `dates`/`times` and the capability `products`), an activity provider beside `stay-provider.ts` (products
  cache, availability, quote verification with the offer's JWKS, the request tool sending `POST /v1/book`, the
  status tool reading `GET /v1/book/{id}`), the stay engine's `span: "single"` industries (and `events`) reading
  products and start times from the adapter when one is connected, and the portal's Integrations panel for
  `activity/1` (connect, Test, method choice).
- `bizplug_checkout` (a hold, BizPlug's checkout charging the signed total, then confirm) as stay/1 §7.2: most
  systems can hold (Bókun's reserve-then-confirm, OCTO's `ON_HOLD` bookings); left out until BizPlug's checkout for
  activities is decided.
- Per-participant details (names, ages, the questions a tour operator asks per traveller: dietary needs, pickup
  hotel, passport) and pickup places: not in this draft; an adapter puts what it needs in `note`, and an operator
  who requires them should use `host_confirms` or `partner_link`.
- Seat maps (sports teams, theatres) and table packages with a minimum spend (nightlife): a section or a table type
  is a product or a ticket category here; reserved seat selection is out of scope.
- Promo codes and resident discounts: `discounts` exists; nothing fills it yet.
- Multi-day products (a 5-day trip): one start date and `duration_minutes`; nights on the way are the operator's.
- Webhooks: none. A business's confirmation reaches the customer when BizPlug reads `GET /v1/book/{id}`.
