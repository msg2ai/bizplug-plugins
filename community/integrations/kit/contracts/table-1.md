# Table reservation contract `table/1` — DRAFT

**Status: DRAFT, not served.** BizPlug does not call `table/1` yet and the listing check does not accept it. This is
the reference the first restaurant adapters are built against ([Tilby](../../restaurants/tilby/README.md)); it may
change in any way until it is published.

Machine-readable: [`table-1.openapi.json`](table-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

It follows [`stay/1`](../../../../integrations/stay-1.md) and [`order/1`](order-1.md): the same headers
(`BizPlug-Contract: table/1`), BizPlug's signature on **every** call, the sealed connection token, the connect flow,
the error format and the limits. There is no money in this draft: a table is requested, not sold.

## 1. Scope

| Call | Required | Used for |
| --- | --- | --- |
| `GET /v1/status` | yes | The **Test** button and the billing state |
| `GET /v1/location` | yes | As order/1 §4 (the same answer; `methods` are this contract's) |
| `GET /v1/availability?date=YYYY-MM-DD&party=N` | yes | The times a party can ask for on one day |
| `POST /v1/quote` | yes | A signed offer for one time and party |
| `POST /v1/reservation` | yes | A reservation request (or a reservation) from a signed offer |
| `GET /v1/reservation/{id}` | yes | Its state |
| `DELETE /v1/reservation/{id}` | yes | The customer cancels |
| `POST /v1/connect`, `POST /v1/connect/token`, `DELETE /v1/connect` | by `connect.kind` | As stay/1 §10, unchanged |

Read calls carry a date, a time and a party size only. The customer's name, email, phone and note go only in
`POST /v1/reservation`, after the customer confirmed in the chat.

## 2. Availability: `GET /v1/availability`

`date` a real date, not before yesterday (it may be today where the restaurant is) and at most 120 days ahead;
`party` 1 to 50.

```json
{ "date": "2027-03-12", "party": 4, "timezone": "Europe/Rome",
  "slots": [ { "slot": "2027-03-12T18:30:00Z", "local_time": "19:30", "shift": { "id": "2", "name": "Cena" },
               "available": true, "methods": ["host_confirms"] },
             { "slot": "2027-03-12T19:00:00Z", "local_time": "20:00", "shift": { "id": "2", "name": "Cena" },
               "available": false, "reason": "full" } ],
  "areas": [ { "id": "3", "name": "Terrazza" } ] }
```

One entry per time the restaurant takes reservations that day, in order. `slot` is UTC; `local_time` the same in
`timezone`. `available` is what the adapter can tell: `true` when the restaurant's system shows room (or sets no limit
and confirms by hand), `false` with `reason` (`full`, `closed`, `party_too_large`, `too_soon`). Availability is
**indicative**, as a stay/1 calendar: only the quote and the restaurant's answer count. `areas` are optional rooms a
customer may prefer. BizPlug may cache this answer for 2 minutes.

## 3. Quote: `POST /v1/quote`

```json
{ "slot": "2027-03-12T18:30:00Z", "party": 4, "area": "3" }
```

Answer `state`: `available` with `offer`, `unavailable` with `reason` and optional `alternatives`
(`[{ "slot": "..." }]`, at most 3, unsigned), or `unknown`. The offer:

```json
{ "kind": "signed_table_offer", "protocol_version": "0.1",
  "offer": { "kind": "table_offer", "protocol_version": "0.1", "contract": "table/1",
             "canonical_domain": "...", "node_id": "...", "offer_id": "...", "generated_at": "...", "valid_until": "...",
             "request": { "slot": "2027-03-12T18:30:00Z", "party": 4, "area": "3" },
             "availability": { "available": true },
             "reservation": { "local_time": "19:30", "timezone": "Europe/Rome", "duration_minutes": 90,
                              "shift": { "id": "2", "name": "Cena" }, "methods": ["host_confirms"] },
             "agent_permission": { "may_quote_as_official_direct_offer": true } },
  "signature": { "jws": "..." } }
```

Signed as order/1 §6.1, valid at most 15 minutes. It signs that the adapter offered this time to this party; it is
not a promise that the restaurant accepts.

## 4. Reservation: `POST /v1/reservation`

```json
{ "method": "host_confirms", "offer": "<signature.jws>", "slot": "2027-03-12T18:30:00Z", "party": 4, "area": "3",
  "customer": { "name": "Ana Silva", "email": "ana@example.com", "phone": "+39 333 1234567" },
  "note": "A high chair, please." }
```

`slot`, `party` and `area` must be the ones offered. One offer makes at most one reservation; a repeat answers what
the first answered.

| Method | Answer | Meaning |
| --- | --- | --- |
| `host_confirms` | `{ "state": "requested", "id": "..." }` | The reservation is in the restaurant's system as provisional; the restaurant confirms or declines it there |
| `instant` | `{ "state": "confirmed", "id": "..." }` | The system had room and the business allows instant confirmation |

`409 unavailable` when the time filled up since the quote.

## 5. State and cancelling

`GET /v1/reservation/{id}` answers `{ "id", "state", "slot", "party" }`, `state` one of `requested`, `confirmed`,
`declined`, `cancelled`, `seated`, `completed`, `no_show`.

`DELETE /v1/reservation/{id}` cancels for the customer: `{ "state": "cancelled" }`, idempotent. A reservation
already seated or completed answers `409 unavailable`.

## 6. Open points (before publishing)

- BizPlug's side: `table/1` in the listing check, a reservation provider, and the restaurant industry's
  `reservations` feature reading availability from the adapter.
- Deposits and card guarantees (no money in this draft).
- How a restaurant's own confirmation reaches the customer: BizPlug would poll `GET /v1/reservation/{id}` when
  asked; no webhooks.
