# Time-range rental contract `rental/1` — DRAFT

**Status: DRAFT, served from plug-in version 0.101.0.** The listing check accepts `rental/1`, and a plug-in of that version
or later whose business connected an adapter calls it ([which plug-in version calls which contract](../COMPATIBILITY.md)).
This is
the reference the first time-range rental adapters are built against ([Booqable](../../rentals/booqable/README.md));
it may change in any way until it is published.

Machine-readable: [`rental-1.openapi.json`](rental-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins. Kit helpers: [`src/rental.ts`](../src/rental.ts) (`createRentalApp`, `readRentalRequest`, ...).

It follows [`stay/1`](../../../../integrations/stay-1.md) and [`order/1`](order-1.md): the same headers
(`BizPlug-Contract: rental/1`), BizPlug's signature on **every** call, the sealed connection token, the connect flow,
the error format, the limits and the money rules. Only what is about renting something for a range of time is new.

## 1. Scope

`stay/1` books **nights**. Many businesses hire things out by the **hour or the day** instead, with a start and an end
time: a coworking space (hot desks, meeting rooms, day passes, private offices), a car rental company (a vehicle
class, from a pickup date-time to a return date-time, maybe at another branch), an equipment, bike or boat hire shop,
a venue, a sports court. `rental/1` is one contract for all of them: a catalogue of **resources** with rates per hour,
day or week, **availability** for a half-open range `[start, end)`, a **signed quote** for one rental, a **booking**
from that quote, its **state**, and **cancelling**.

| Call | Required | Used for |
| --- | --- | --- |
| `GET /v1/status` | yes | The **Test** button and the billing state (as stay/1 §8, `units` replaced by `resources`) |
| `GET /v1/locations` | yes | Where rentals start and end: time zone, currency, address, hours |
| `GET /v1/resources` | yes | What can be rented: names, photos, capacity, rates, deposit, extras |
| `GET /v1/availability?start=...&end=...` | yes | What is free in a window, per resource |
| `POST /v1/quote` | yes | The binding price for one rental, signed |
| `POST /v1/book` | yes | Books a signed quote (§8) |
| `GET /v1/book/{id}` | yes | The booking's state |
| `DELETE /v1/book/{id}` | yes | The customer cancels |
| `POST /v1/connect`, `POST /v1/connect/token`, `DELETE /v1/connect` | by `connect.kind` | As stay/1 §10, unchanged |

Paths are relative to the listing's `base_url`. Bodies are JSON (`application/json; charset=utf-8`).

BizPlug's stay engine today answers coworking (`span: "days"`) and car rental (`span: "days"`) from the business's
published rates only; a connected `rental/1` adapter would give it live availability and exact prices, by the hour
where the business rents by the hour.

## 2. Every request

As stay/1 §2, with `BizPlug-Contract: rental/1`. `BizPlug-Signature` (stay/1 §2.2) is **required on every call**,
reads included: a catalogue is public, but a connection token alone must open nothing. The connection token is opaque,
at most 2,048 characters, sealed by the adapter (the kit seals the connection into it: no database).

What BizPlug sends: read calls carry only ids, times and quantities. The customer's name, email and phone and the note
they typed go only in `POST /v1/book`, after the customer confirmed the booking in the chat.

## 3. Answers, errors, limits, formats

As stay/1 §1.1 and §3, and order/1 §3:

- **Times** are UTC date-times ending in `Z`, **whole minutes** (`2027-03-12T09:00:00Z`). A range is half-open:
  `[start, end)` contains `start` and not `end`, so a rental ending at 12:00 and one starting at 12:00 do not overlap.
  Answers also give the same times as **local wall-clock times** (`local_start`, `2027-03-12T10:00`) in the
  location's IANA `timezone`, for the assistant to say. BizPlug turns "Tuesday" or "from Friday 10:00" into UTC with
  the location's `timezone`; the adapter never guesses a zone from the request.
- **Money** is an integer in the currency's minor unit (`minor_unit: true`), **never rounded**: an amount the adapter
  cannot state exactly is left out (`null`), and the quote answers `unknown`.
- **Errors**: the same body and codes (`invalid_request` 400, `unauthorized` 401, `payment_required` 402,
  `not_found` 404, `unavailable` 409 only on `POST /v1/book` and `DELETE /v1/book/{id}`, `upstream_unavailable`
  503). BizPlug waits 8 s for a read and 20 s for `/v1/book*` and `/v1/connect*`; no redirect followed; at most 1 MB.
  Text is plain text, never HTML.
- **Limits**: a rental is at most 92 days long and starts at most 400 days ahead, and not more than 5 minutes in the
  past; an availability window is at most 31 days and must not have ended; a quantity is 1 to 50; at most 20 extras.

Failing closed (stay/1 §3.1): anything BizPlug cannot use means no price and no booking from the adapter. The plug-in
falls back to the business's published rates and a plain booking request, as it does today.

## 4. Locations: `GET /v1/locations`

```json
{ "locations": [
    { "id": "ams-centraal", "name": "Amsterdam Centraal", "timezone": "Europe/Amsterdam", "currency": "EUR",
      "address": { "line1": "Stationsplein 1", "city": "Amsterdam", "postal_code": "1012 AB", "country": "NL" },
      "phone": "+31 20 123 4567",
      "hours": [ { "day": "mon", "open": "08:00", "close": "18:00" } ],
      "pickup": true, "return": true } ],
  "methods": ["host_confirms"], "lead_minutes": 60 }
```

One entry per place a rental starts or ends (a branch, a building, a depot), at most 100. A business with one place
answers one. `id`, `name`, `timezone` (IANA) and `currency` are required; the rest when the system has them. `hours`
are local times in `timezone` (`close` may be `24:00`): the times a rental may start or end there when the business
keeps opening hours. `pickup`/`return` (default `true`) say whether rentals start or end there. `methods` are the
booking methods the adapter supports (§8); `lead_minutes` the shortest time from now a rental can start. BizPlug may
cache this answer for 10 minutes.

## 5. Resources: `GET /v1/resources[?location=<id>]`

```json
{ "currency": "EUR", "minor_unit": true, "prices_include_tax": true,
  "resources": [ {
      "id": "c1f3", "kind": "category", "type": "vehicle", "name": "Compact (VW Polo or similar)",
      "description": "5 seats, manual, air conditioning.", "image_urls": ["https://..."],
      "locations": ["ams-centraal"], "capacity": 5, "quantity": 4,
      "spans": ["days"], "min_minutes": 1440, "max_minutes": 132480, "step_minutes": 60,
      "rates": [ { "unit": "day", "price": 4500 }, { "unit": "week", "price": 27000 } ],
      "tax_rate": 21, "deposit": { "amount": 30000, "refundable": true },
      "attributes": [ { "name": "Transmission", "value": "Manual" } ],
      "extras": [ { "id": "gps", "name": "GPS", "price": 500, "per": "day", "max_quantity": 1 },
                  { "id": "child-seat", "name": "Child seat", "price": 1500, "per": "rental", "max_quantity": 2 } ],
      "available": true } ] }
```

- At most 500 resources. Ids match `^[A-Za-z0-9._:-]{1,64}$`. `name` at most 120 characters, `description` 1,000;
  `image_urls` at most 5, each `https`.
- `kind`: `resource` is one bookable thing (Meeting room 3, court 2); `category` is any of `quantity`
  interchangeable things (a car class, the hot desks, the city bikes): the business assigns which one.
- `type` is a hint for the assistant: `desk`, `office`, `meeting_room`, `day_pass`, `vehicle`, `equipment`,
  `venue`, `court`, `other`.
- `capacity` is how many people it is for (seats in a room or a car), when known.
- `spans` are how it is rented: `hours` (any start and end on `step_minutes`) and/or `days` (whole days or 24-hour
  periods; the business's rule is the adapter's to apply). `min_minutes` and `max_minutes` bound one rental.
- `rates` are the published rates, per `hour`, `day` or `week`, in minor units, VAT included when
  `prices_include_tax`. They are **indicative**: seasonal prices, charging rules and minimums are the booking system's,
  and only the quote's price counts. `price: null` (or no rates): the system has a price the adapter cannot state
  exactly; such a resource can be shown but is quoted only if the system prices it.
- `deposit` is a security deposit held or charged by the business on top of the price, **not** part of a quote's
  total; `null` or absent: none or unknown.
- `attributes` are short plain-text labels **as the business entered them** (no fixed list); an adapter never infers
  them.
- `extras` are add-ons for this resource (a child seat, a projector, insurance), each with a `price` per `rental`,
  `hour` or `day`, up to `max_quantity`.
- `available: false`: not rentable now (archived, under maintenance). Resources absent from the answer are not on
  offer. BizPlug may cache this answer for 10 minutes.

## 6. Availability: `GET /v1/availability`

`start` and `end` (UTC, whole minutes, at most 31 days apart, not ended), optional `resource` (one id; else every
resource, of `location` when given) and `quantity` (default 1).

```json
{ "start": "2027-03-12T08:00:00Z", "end": "2027-03-12T17:00:00Z", "quantity": 1,
  "results": [
    { "resource": "room-3", "location": "ams-centraal", "timezone": "Europe/Amsterdam",
      "available": false, "reason": "booked", "quantity_available": 0,
      "free": [ { "start": "2027-03-12T08:00:00Z", "end": "2027-03-12T10:00:00Z",
                  "local_start": "2027-03-12T09:00", "local_end": "2027-03-12T11:00" },
                { "start": "2027-03-12T13:00:00Z", "end": "2027-03-12T17:00:00Z",
                  "local_start": "2027-03-12T14:00", "local_end": "2027-03-12T18:00" } ] },
    { "resource": "hot-desk", "location": "ams-centraal", "timezone": "Europe/Amsterdam",
      "available": true, "quantity_available": 9 } ] }
```

One entry per resource asked about. `available` is whether the **whole** window is free for `quantity`;
`quantity_available` how many of a category are free throughout (when the system says); `free` (optional) the windows
inside `[start, end)` in which the resource is free for `quantity`, each at least its `min_minutes`, so the assistant
can offer "free 9:00–11:00 and from 14:00". `reason` when not available: `booked`, `closed` (outside the location's
hours), `too_soon` (before `lead_minutes`), `too_short`, `too_long`, `not_here` (not at that location),
`not_rentable`. Availability is **indicative**, as a stay/1 calendar: only the quote counts. BizPlug may cache this
answer for 2 minutes.

## 7. Quote: `POST /v1/quote`

```json
{ "resource": "c1f3", "start": "2027-03-12T09:00:00Z", "end": "2027-03-15T09:00:00Z", "quantity": 1,
  "extras": [ { "id": "gps", "quantity": 1 } ],
  "location": "ams-centraal", "return_location": "ams-centraal" }
```

`resource`, `start` and `end` are required; `quantity` defaults to 1; `extras` (each id once; their order does not
matter) default to none; `location` and `return_location` name where it starts and ends when the business has more
than one place (a one-way rental names another `return_location`).

Answer, `state` one of:

- `quoteable`: `offer` (signed, §7.1) prices exactly this rental.
- `unavailable`: the rental cannot be booked as asked; `reason` (as §6, plus `unknown_resource`, `unknown_extra`,
  `extra_not_offered`, `one_way_not_offered`, `no_price`) and, optionally, `alternatives` (unsigned, at most 3):
  `[{ "resource": "c1f4", "start": "...", "end": "..." }]`: another resource for the same time, or the same resource at
  the nearest free time.
- `unknown`: the adapter cannot say; no offer; optional `reason` (plain text, at most 200 characters).

### 7.1 The offer

```json
{ "kind": "signed_rental_offer", "protocol_version": "0.1",
  "offer": {
    "kind": "rental_offer", "protocol_version": "0.1", "contract": "rental/1",
    "canonical_domain": "adapters.example", "node_id": "booqable", "offer_id": "<opaque>",
    "generated_at": "2027-03-01T12:00:00Z", "valid_until": "2027-03-01T12:10:00Z",
    "request": { "resource": "c1f3", "start": "2027-03-12T09:00:00Z", "end": "2027-03-15T09:00:00Z",
                 "quantity": 1, "extras": [ { "id": "gps", "quantity": 1 } ],
                 "location": "ams-centraal", "return_location": "ams-centraal" },
    "availability": { "available": true },
    "rental": { "resource": { "id": "c1f3", "name": "Compact (VW Polo or similar)", "type": "vehicle" },
                "timezone": "Europe/Amsterdam",
                "local_start": "2027-03-12T10:00", "local_end": "2027-03-15T10:00",
                "location": { "id": "ams-centraal", "name": "Amsterdam Centraal" },
                "return_location": { "id": "ams-centraal", "name": "Amsterdam Centraal" } },
    "lines": [ { "kind": "rental", "id": "c1f3", "label": "Compact (VW Polo or similar), 3 days",
                 "unit": "day", "units": 3, "quantity": 1, "unit_price": 4500, "total": 13500 },
               { "kind": "extra", "id": "gps", "label": "GPS, 3 days",
                 "unit": "day", "units": 3, "quantity": 1, "unit_price": 500, "total": 1500 } ],
    "price": { "currency": "EUR", "minor_unit": true, "exact": true, "tax_included": true,
               "subtotal": 15000, "charges": [], "discounts": [],
               "taxes": [ { "label": "VAT 21%", "rate": 21, "amount": 2603, "included": true } ],
               "total": 15000 },
    "deposit": { "amount": 30000, "currency": "EUR", "refundable": true, "collected": "by_business" },
    "booking": { "methods": ["host_confirms"], "payment": "with_business" },
    "agent_permission": { "may_quote_as_official_direct_offer": true } },
  "signature": { "jws": "<compact JWS over offer>" } }
```

| Field | Rule |
| --- | --- |
| `canonical_domain`, `node_id`, signing keys | As stay/1 §6.1: the `base_url`'s host, the listing id, the listing's `jwks_url` |
| `valid_until` | At most 15 minutes after `generated_at` |
| `request` | The rental as asked, normalised (extras sorted by id, times to the second). `POST /v1/book` must repeat it exactly |
| `rental` | What is rented, the location(s) and the same range in local time, for the assistant to say |
| `lines[].total` | `unit_price × units × quantity` (`units`: the hours, days or weeks billed; `unit: "rental"`, `units: 1` for a flat price). A line may also be the booking system's own total for the line, with `unit` and `units` left out |
| `price.total` | `subtotal + charges − discounts + taxes not included`, exact. `price.exact` must be `true` |
| `taxes[].amount` | Informational when `included` is true; an additive tax (`included: false`) is exact and part of `total` |
| `taxes_added` | `true` when the booking system prices before tax and does not say the tax per quote: the business adds its taxes on top of `total` at payment, and the assistant says "plus taxes". Absent or `false`: `total` is what the customer pays |
| `deposit` | Not part of `total`. `collected`: `by_business` (at pickup or arrival) |
| `booking.methods` | Which of the listing's methods this offer allows (§8) |
| `booking.payment` | `with_business` (the business takes payment) or `partner_link` (paid on the business's own page) |

`signature` is `{ "jws": "<compact JWS>" }` over the `offer` object, `alg: EdDSA`, a `kid` from the listing's key set.
It signs that the adapter priced this rental for this time; with `host_confirms` it is not a promise that the
business accepts.

## 8. Booking: `POST /v1/book`

```json
{ "method": "host_confirms", "offer": "<the offer's signature.jws>",
  "resource": "c1f3", "start": "2027-03-12T09:00:00Z", "end": "2027-03-15T09:00:00Z", "quantity": 1,
  "extras": [ { "id": "gps", "quantity": 1 } ], "location": "ams-centraal", "return_location": "ams-centraal",
  "customer": { "name": "Ana Silva", "email": "ana@example.com", "phone": "+31 6 1234 5678" },
  "note": "Arriving on the 9:40 train." }
```

The rental fields must be the ones quoted (BizPlug sends them again so a rental is never read from an offer it cannot
check). `note` is at most 500 characters. `customer.phone` is sent when the customer gave one; an adapter may answer
400 without it (a car rental usually needs one).

The adapter checks the offer is its own, for this connection, not expired, and for this rental, and checks
availability again. **One offer makes at most one booking**: a repeat of the call answers what the first answered (the
kit's `placeOnce`), also after the offer expired; the adapter also marks the booking in its system with an id derived
from the offer, and looks it up before making one, so a booking whose answer was lost is found, not made twice.

| Method | Answer | Meaning |
| --- | --- | --- |
| `host_confirms` | `{ "state": "requested", "id": "..." }` | The booking is in the business's system as provisional (a concept, an option, a tentative booking); the business confirms or declines it there and takes payment itself |
| `instant` | `{ "state": "confirmed", "id": "..." }` | The system had it free and the business allows instant confirmation; payment as the business arranges |
| `partner_link` | `{ "state": "redirect", "url": "..." }` | The business's own booking page for this rental (a host in `booking_hosts`), when it takes payment there |

`409 unavailable` when the resource is no longer free since the quote; nothing is made. `id` is at most 128
characters.

## 9. State and cancelling

`GET /v1/book/{id}` answers `{ "id", "state", "resource", "start", "end", "updated_at" }` (the last four when known),
`state` one of `requested` (sent, not yet accepted), `confirmed`, `declined`, `cancelled`, `in_use` (picked up,
checked in, started), `completed` (returned, ended), `no_show`. An adapter answers the states its system can tell apart
and documents the mapping.

`DELETE /v1/book/{id}` cancels for the customer: `{ "state": "cancelled" }`, idempotent (a booking already cancelled
answers the same; a declined one answers `{ "state": "declined" }`). A booking `in_use`, `completed` or `no_show`
answers `409 unavailable`: the customer must contact the business. The business's own cancellation terms apply; the
adapter does not refund.

## 10. Listing

As a stay/1 listing with `"contract": "rental/1"`, `"spans"` one or both of `"hours"` and `"days"`,
`"capabilities"` from `locations`, `resources`, `availability`, `quote`, `book` (`resources`, `availability` and
`quote` required; `book` is the capability that places a booking, which `host_confirms` needs) and `checkout` from
`host_confirms` and `partner_link`. The listing check does not accept `rental/1` yet.

## 11. Open points (before publishing)

- **BizPlug's side does not exist yet.** It needs `rental/1` in `INTEGRATION_CONTRACTS`
  (`{ spans: ["hours", "days"], capabilities: ["locations", "resources", "availability", "quote", "book"],
  required: ["resources", "availability", "quote"], places: "book" }`), a rental provider beside `stay-provider.ts`
  (resource cache, availability for the engine's check tool, quote verification with the offer's JWKS, booking,
  state), the stay engine's coworking and car-rental rows (and events, equipment hire) reading a connected rental
  adapter instead of the published rates, a span `hours` for the stay engine, and the portal's Integrations panel.
- `instant` as a `checkout` value: the listing check's `checkout` list has no `instant` (table/1 has the same gap).
- `bizplug_checkout` (a hold, BizPlug charges the signed total, then confirm): not in this draft. Rental systems
  usually take a deposit and a card at pickup; a hold-and-confirm flow would follow stay/1 §7.2.
- Recurring bookings (a desk every Tuesday), memberships and credits (coworking members pay with plan credits, not
  money), and driver requirements (age, licence) for car rental: not modelled. A member booking with credits needs
  the member's identity, which BizPlug does not send.
- `taxes_added`: a quote whose total is before tax (US sales tax, a system that does not compute tax per quote) is
  honest but not a final total. Whether BizPlug shows such quotes, or treats them as `unknown`, is to decide.
- Webhooks: none. BizPlug would poll `GET /v1/book/{id}` when asked.
