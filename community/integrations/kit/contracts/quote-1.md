# Quote contract `quote/1` — DRAFT

**Status: DRAFT, served from plug-in version 0.101.0.** The listing check accepts `quote/1`, and a plug-in of that version
or later whose business connected an adapter calls it ([which plug-in version calls which contract](../COMPATIBILITY.md)).
This page is the reference the first
adapters for businesses that price jobs are built against ([Jobber](../../home-services/jobber/README.md)), so that
BizPlug's side can be written against something that already runs. It may still change in any way until it is
published.

Machine-readable: [`quote-1.openapi.json`](quote-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

It follows [`stay/1`](../../../../integrations/stay-1.md) and [`order/1`](order-1.md) everywhere it can: the same
headers, request signature, connection token, connect flow, error format, limits, money rules and signed offers. Only
what is about services, estimates and job requests is new.

## 1. Scope

A business that prices jobs rather than selling from a shelf: cleaning, plumbing, electricians, HVAC, landscaping,
pest control, moving and storage, solar, catering, home services, and intake-only trades such as insurance. It
connects its own field-service or quoting system (Jobber, and later others such as Housecall Pro or ServiceTitan).
BizPlug's `quote` engine (`get_*_estimate`, `request_*`, `get_*_status`) then reads the services and how each is
priced, asks the adapter for a signed **estimate** for the job the customer described, and sends the customer's
**request** for the business to review, price and confirm. An estimate is never a final price: the business always
confirms.

| Call | Required | Used for |
| --- | --- | --- |
| `GET /v1/status` | yes | The **Test** button and the billing state (as stay/1 §8, `units` replaced by `services`) |
| `GET /v1/location` | yes | Who the business is, its currency and time zone, the area it serves, whether it takes visit requests |
| `GET /v1/services` | yes | The services, how each is priced (fixed, from, per unit, on request), add-ons and questions |
| `POST /v1/estimate` | yes | A signed estimate for one described job, or "needs a visit" |
| `POST /v1/request` | yes | Sends the job to the business from a signed estimate (§7) |
| `GET /v1/request/{id}` | yes | The request's state |
| `DELETE /v1/request/{id}` | optional | Withdraws a request the business has not taken on yet |
| `POST /v1/connect`, `POST /v1/connect/token`, `DELETE /v1/connect` | by `connect.kind` | As stay/1 §10, unchanged |

Paths are relative to the listing's `base_url`. Bodies are JSON (`application/json; charset=utf-8`).

## 2. Every request

As stay/1 §2, with `BizPlug-Contract: quote/1`. `BizPlug-Signature` (stay/1 §2.2) is **required on every call**,
reads included: a price list is public, but a connection token alone must open nothing. The connection token is
opaque, at most 2,048 characters, sealed by the adapter (the kit seals the connection into it: no database).

What BizPlug sends: read calls carry only ids, quantities, answers to the business's own questions, a postal code, a
country and preferred dates. The customer's name, email and phone, the street address and the job as the customer
described it go only in `POST /v1/request`, after the customer agreed to send it in the chat.

## 3. Answers, errors, limits, formats

As stay/1 §1.1 and §3: dates `YYYY-MM-DD`, date-times UTC ending in `Z`; money an integer in the currency's minor
unit (`minor_unit: true`), **never rounded**: an amount the adapter cannot state exactly is left out and the service
is priced `on_request`. The same error body and codes (`invalid_request` 400, `unauthorized` 401, `payment_required`
402, `not_found` 404, `unavailable` 409 only on `/v1/request*`, `upstream_unavailable` 503). BizPlug waits 8 s for a
read and 20 s for `/v1/request*` and `/v1/connect*`; no redirect followed; at most 1 MB. Text is plain text, never
HTML.

Failing closed (stay/1 §3.1): anything BizPlug cannot use means no estimate from the adapter. The plug-in falls back
to the business's published price rules and a plain request, as it does today.

## 4. Location: `GET /v1/location`

```json
{ "id": "acct_7Q2", "name": "Bright Windows Ltd", "currency": "USD", "timezone": "America/Chicago",
  "address": { "line1": "12 Main St", "city": "Austin", "region": "TX", "postal_code": "78701", "country": "US" },
  "phone": "+1 512 555 0100", "website": "https://brightwindows.example",
  "service_area": { "postal_codes": ["78701", "787*"], "radius_km": 40, "center": { "lat": 30.27, "lng": -97.74 }, "countries": ["US"] },
  "methods": ["host_confirms"], "visits": true }
```

`id`, `name`, `currency`, `timezone` (IANA) and `methods` are required; the rest when the system or the business
gave them. `service_area` is where the business works: `postal_codes` (each a code, or its beginning ending in `*`),
and/or a `radius_km` around `center`, and/or `countries`. Absent: the adapter does not know, and BizPlug does not
filter. An adapter that checks the area itself says so by answering `outside_service_area` (§6); one that has only a
radius and no geocoding leaves the check to the business. `visits` is true when a request may ask for an assessment
visit at a time (§7, `book_visit`). BizPlug may cache this answer for 10 minutes.

## 5. Services: `GET /v1/services`

```json
{ "currency": "USD", "minor_unit": true, "prices_include_tax": false,
  "categories": [ { "id": "windows", "name": "Window cleaning" } ],
  "services": [ {
      "id": "svc-1", "name": "Window cleaning", "description": "Inside and out, frames wiped.", "category_ids": ["windows"],
      "price": { "model": "per_unit", "amount": 600, "unit": "window", "min_quantity": 5, "max_quantity": 200 },
      "add_ons": [ { "id": "svc-9", "name": "Screen washing", "price": { "model": "per_unit", "amount": 200 } } ],
      "questions": [ { "id": "storeys", "label": "How many storeys?", "type": "number", "required": true } ],
      "duration_minutes": 120, "taxable": true, "available": true },
    { "id": "svc-2", "name": "Gutter cleaning", "price": { "model": "from", "amount": 12900 } },
    { "id": "svc-3", "name": "Roof moss removal", "price": { "model": "on_request", "amount": null }, "visit_required": true } ] }
```

- At most 100 categories and 500 services. Ids match `^[A-Za-z0-9._:-]{1,64}$`. `name` at most 120 characters,
  `description` 1,000; `image_urls` at most 5, each `https`.
- `price.model` is one of:

  | Model | `amount` | An estimate line is |
  | --- | --- | --- |
  | `fixed` | the price of the job | `amount × quantity` (quantity 1 unless the job is done several times) |
  | `from` | the starting price | `amount × quantity`, marked as a starting price: the total is a lower bound |
  | `per_unit` | the price per `unit` (window, hour, room, sq ft, guest, panel) | `amount × quantity` |
  | `on_request` | `null` | not priced: the job needs a visit or a call (§6) |

  `unit` is a short label as the business wrote it (no fixed list). `min_quantity` and `max_quantity` bound the
  quantity an estimate may ask for.
- `add_ons` are optional extras for that service: a `fixed` add-on costs its `amount` once per line, a `per_unit` one
  its `amount × quantity`.
- `questions` are what the business asks about the job (home size, number of storeys, type of pest). Their answers
  are sent with the estimate and the request; `required: true` ones must be answered. `type` is `number`, `text`,
  `choice` (one of `options`) or `boolean`. An adapter never invents a question the business did not set.
- `prices_include_tax`: true when prices are what the customer pays, tax included (most EU businesses); false when
  tax is added on the final quote (most US businesses). `taxable` per service when known.
- `visit_required: true`: the job is always priced after a visit or a call, whatever its listed price.
- `available: false` is not offered now. Services absent from the answer are not offered.
- BizPlug may cache this answer for 10 minutes; it is read again at the estimate.

## 6. Estimate: `POST /v1/estimate`

```json
{ "items": [ { "service": "svc-1", "quantity": 18, "add_ons": ["svc-9"] }, { "service": "svc-2" } ],
  "answers": { "storeys": 2 }, "postal_code": "78704", "country": "US", "preferred_dates": ["2027-03-15", "2027-03-16"] }
```

1 to 20 lines; `quantity` a whole number from 1 to 100,000 (default 1); `add_ons` up to 20 ids, no repeats (their
order does not matter). `answers` maps question ids to a text (at most 200 characters), a number or true/false, at
most 30. `postal_code` and `country` say where the job is when the customer gave them (never the street);
`preferred_dates` up to 3, from today to 365 days ahead.

Answer, `state` one of:

- `estimate`: `offer` (signed, §6.1) prices exactly this job, line by line. It is an estimate (`binding: false`):
  the business confirms the final price.
- `needs_visit`: the job cannot be priced from the catalog (a service `on_request` or `visit_required`). `offer`
  (signed) carries no price, only `estimate.reason`; a request can still be made from it.
- `unavailable`: the job cannot be asked as it is; `problems` (unsigned) say why, per line where it applies, so the
  assistant can change it and ask again: `[{ "line": 0, "service": "svc-1", "reason": "quantity_out_of_range" }]`.
  Reasons: `unknown_service`, `unknown_add_on`, `unavailable`, `quantity_out_of_range`, `missing_answer`,
  `outside_service_area`, `postal_code_required` (the business serves an area and none was given).
- `unknown`: the adapter cannot say; no offer; optional `reason` (plain text, at most 200 characters).

### 6.1 The offer

```json
{ "kind": "signed_quote_offer", "protocol_version": "0.1",
  "offer": {
    "kind": "quote_offer", "protocol_version": "0.1", "contract": "quote/1",
    "canonical_domain": "adapters.example", "node_id": "jobber", "offer_id": "<opaque>",
    "generated_at": "2027-03-12T17:50:00Z", "valid_until": "2027-03-12T18:00:00Z",
    "request": { "items": [ ... as asked, add_ons sorted ... ], "answers": { "storeys": 2 }, "postal_code": "78704", ... },
    "availability": { "available": true },
    "estimate": { "state": "estimate", "binding": false },
    "lines": [ { "service": "svc-1", "name": "Window cleaning", "model": "per_unit", "quantity": 18, "unit": "window",
                 "unit_price": 600, "add_ons": [ { "id": "svc-9", "name": "Screen washing", "price": 3600 } ],
                 "total": 14400, "taxable": true },
               { "service": "svc-2", "name": "Gutter cleaning", "model": "from", "quantity": 1, "unit_price": 12900,
                 "add_ons": [], "total": 12900, "from": true } ],
    "price": { "currency": "USD", "minor_unit": true, "exact": true, "basis": "from", "tax_included": false,
               "taxes_extra": true, "subtotal": 27300, "charges": [], "discounts": [], "total": 27300 },
    "ordering": { "methods": ["host_confirms"], "visits": true },
    "agent_permission": { "may_quote_as_official_direct_offer": true } },
  "signature": { "jws": "<compact JWS over offer>" } }
```

| Field | Rule |
| --- | --- |
| `canonical_domain`, `node_id`, signing keys | As stay/1 §6.1: the `base_url`'s host, the listing id, the listing's `jwks_url` |
| `valid_until` | At most 15 minutes after `generated_at` |
| `request` | The job as asked, normalised (add-ons and dates sorted). `POST /v1/request` must repeat it exactly |
| `estimate.binding` | Always `false` in this draft: an estimate is what the business's own prices give, never its confirmed price |
| `lines[].total` | `unit_price × quantity` plus the line's add-ons (§5) |
| `price.basis` | `fixed` when every line is `fixed` or `per_unit`; `from` when any line is a starting price, and `total` is then a lower bound |
| `price.total` | `subtotal + charges − discounts`, exact. `tax_included` false with `taxes_extra` true: tax is added on the business's final quote |
| `ordering.visits` | Whether a request from this offer may ask for an assessment visit (§7) |

A `needs_visit` offer has the same envelope with `estimate: { "state": "needs_visit", "binding": false, "reason":
"...", "services": ["svc-3"] }` and no `lines` or `price`. `signature` is `{ "jws": "<compact JWS>" }` over the
`offer` object, `alg: EdDSA`, a `kid` from the listing's key set.

## 7. Sending the request: `POST /v1/request`

```json
{ "method": "host_confirms", "offer": "<the offer's signature.jws>",
  "items": [ { "service": "svc-1", "quantity": 18, "add_ons": ["svc-9"] }, { "service": "svc-2" } ],
  "answers": { "storeys": 2 }, "postal_code": "78704", "country": "US", "preferred_dates": ["2027-03-15", "2027-03-16"],
  "customer": { "name": "Ana Silva", "email": "ana@example.com", "phone": "+1 512 555 0199" },
  "address": { "line1": "4 Elm St", "city": "Austin", "region": "TX", "postal_code": "78704", "country": "US" },
  "description": "Two-storey house, the back windows are hard to reach.",
  "book_visit": { "start": "2027-03-15T15:00:00Z" } }
```

The estimate's fields must be the ones estimated (BizPlug sends them again so a job is never read from an offer it
cannot check). `customer` as order/1 §7 (`phone` when the customer gave one; an adapter may answer 400 without it).
`address` is where the job is; its `postal_code` must be the estimated one when one was estimated; an adapter whose
business always comes to the job may answer 400 without it. `description` (at most 2,000 characters) is the job as
the customer described it. `book_visit` (only when the offer's `ordering.visits` is true) asks for an assessment
visit at `start`; the business still confirms the time.

The adapter checks the offer is its own, for this connection, not expired, and for this job. One offer makes at
most one request: a repeat of the call answers what the first answered (the kit's `placeOnce`).

| Method | Answer | Flow |
| --- | --- | --- |
| `host_confirms` | `{ "state": "requested", "id": "...", "visit": { "state": "requested", "start": "..." } }` | The request reaches the business's system as a new request (a lead) with the job, the estimate and the customer; the business reviews it, prices it and confirms. `visit` only when `book_visit` was sent |

This draft has only `host_confirms`: a job is never paid in the chat. `409 unavailable` when a service stopped being
offered since the estimate. `id` is at most 128 characters.

### 7.1 State: `GET /v1/request/{id}`

`{ "id": "...", "state": "...", "updated_at": "..." }`, `state` one of `requested` (sent, not yet looked at),
`reviewing` (the business is working on it, or an assessment was done), `scheduled` (an assessment visit or the job
is booked), `quoted` (the business sent its own quote), `accepted` (the customer accepted it, or it became a job),
`completed`, `declined` (the business closed it), `cancelled` (the customer withdrew it). An adapter answers the
states its system can tell apart and documents the mapping. Optional `quote: { "total": 31000, "currency": "USD" }`
when the business's own quote has a total.

### 7.2 Withdrawing: `DELETE /v1/request/{id}`

Withdraws a request the business has not taken on (`{ "state": "cancelled" }`, also when it was already withdrawn).
Once the business quoted, scheduled or accepted it, `409 unavailable`: the customer must contact the business.

## 8. Listing

As a stay/1 listing with `"contract": "quote/1"`, `"spans": ["jobs"]`, `"capabilities"` from `location`,
`services`, `estimate`, `request` (`services` and `estimate` required; `request` is the capability that places,
needed by `host_confirms`) and `checkout: ["host_confirms"]`. The listing check does not accept `quote/1` yet.

## 9. Open points (before publishing)

- **BizPlug's side does not exist yet.** It needs: `quote/1` in `INTEGRATION_CONTRACTS` (listing check: `{ spans:
  ["jobs"], capabilities: ["location", "services", "estimate", "request"], required: ["services", "estimate"],
  places: "request" }`), a quote provider beside `stay-provider.ts` (services cache, estimate verification with the
  offer's JWKS, `request_*` sending `POST /v1/request`, `get_*_status` reading `GET /v1/request/{id}`), the quote
  engine reading services from the adapter instead of the published price rules when one is connected, and the
  portal's Integrations panel for `quote/1`.
- Taxes: an estimate says whether tax is included or added later, never an amount, because most field-service
  systems set the tax rate on the final quote. A `taxes` list as order/1's may follow.
- Ranges ("between 400 and 900"): only a lower bound (`from`) in this draft.
- Answers that change the price (price per bedroom, a surcharge for a second storey): the catalog has no rules yet;
  an adapter whose system prices from answers may use them, and documents how.
- A radius service area needs geocoding of the customer's postal code; this draft leaves it to the adapter or the
  business.
- Whether `book_visit` should offer open times first (an `availability` call as table/1), rather than a wished time
  the business confirms.
