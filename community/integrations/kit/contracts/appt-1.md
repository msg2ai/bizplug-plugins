# Appointment contract `appt/1` — DRAFT

**Status: DRAFT, served from plug-in version 0.100.0.** The listing check accepts `appt/1`, and a plug-in of that version
or later whose business connected an adapter calls it ([which plug-in version calls which contract](../COMPATIBILITY.md)).
This page is the reference the first
appointment adapters are built against ([Cal.com](../../appointments/calcom/README.md)), so that BizPlug's side can be
written against something that already runs. It may change in any way until it is published.

Machine-readable: [`appt-1.openapi.json`](appt-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

It follows [`stay/1`](../../../../integrations/stay-1.md), [`order/1`](order-1.md) and [`table/1`](table-1.md)
everywhere it can: the same headers (`BizPlug-Contract: appt/1`), BizPlug's signature on **every** call, the sealed
connection token, the connect flow, the error format, the limits, money in minor units and signed offers valid at
most 15 minutes. Only what is about services and appointment times is new.

## 1. Scope

A business that sells time (a dental practice, a salon, a physiotherapist, a tutor, a law firm, a gym's trial class, a
software company's demo) connects the system it schedules in: a scheduling tool (Cal.com, Calendly), a practice
management system, a salon system. BizPlug's appointment engine, which 30-odd industries' plug-ins already use with
published hours (`find_appointment_slots`, `request_appointment`, `get_appointment_status` and their industry names:
§12), then reads the services and the real open times from the adapter, asks it for a signed offer for the time the
customer picked, and makes the appointment.

| Call | Required | Used for |
| --- | --- | --- |
| `GET /v1/status` | yes | The **Test** button and the billing state (stay/1 §8, `units` replaced by `services`) |
| `GET /v1/location` | yes | Who the business is: time zone, hours, address, how it takes appointments (§4) |
| `GET /v1/services` | yes | What can be booked: duration, price or none, description, category, online or not (§5) |
| `GET /v1/staff` | with capability `staff` | The people or resources a customer may choose between (§6) |
| `GET /v1/availability` | yes | Open times for one service over 1 to 14 days, optionally with one person (§7) |
| `POST /v1/quote` | yes | A signed offer for one time (§8) |
| `POST /v1/appointment` | yes | An appointment from a signed offer: confirmed, requested, or on the business's page (§9) |
| `GET /v1/appointment/{id}` | yes | Its state (§10.1) |
| `DELETE /v1/appointment/{id}` | yes | The customer cancels (§10.2) |
| `POST /v1/appointment/{id}/reschedule` | with capability `reschedule` | Moves it to a time from a new signed offer (§10.3) |
| `POST /v1/connect`, `POST /v1/connect/token`, `DELETE /v1/connect` | by `connect.kind` | As stay/1 §10, unchanged |

Paths are relative to the listing's `base_url`. Bodies are JSON (`application/json; charset=utf-8`).

## 2. Every request

As stay/1 §2, with `BizPlug-Contract: appt/1`. `BizPlug-Signature` (stay/1 §2.2) is **required on every call**, reads
included: open times are not secret, but a connection token alone must open nothing. The connection token is opaque,
at most 2,048 characters, sealed by the adapter (the kit seals the connection into it: no database).

What BizPlug sends: read calls carry a service id, dates, a time, a duration, a staff id and a time zone, and nothing
about the customer. The customer's name, email, phone, time zone and language, and the note they typed, go only in
`POST /v1/appointment`, after the customer confirmed the time in the chat; and not even there for `partner_link`,
where the business's own page asks for them (§9).

## 3. Answers, errors, limits, formats

As stay/1 §1.1 and §3: dates `YYYY-MM-DD`; date-times UTC ending in `Z`; money an integer in the currency's minor
unit, **never rounded**: an amount the adapter cannot state exactly is left out (`null`). The same error body and
codes (`invalid_request` 400, `unauthorized` 401 (reconnect), `payment_required` 402, `not_found` 404, `unavailable`
409 only on the write calls, `upstream_unavailable` 503 with `Retry-After` when known). BizPlug waits 8 s for a read
and 20 s for `/v1/appointment*` and `/v1/connect*`; no redirect is followed; an answer is at most 1 MB. Text is plain
text, never HTML. Ids match `^[A-Za-z0-9._:-]{1,64}$`; an appointment id `^[A-Za-z0-9_-]{1,128}$`.

**Local times.** Every UTC time an answer gives about an appointment also comes as the business's local date and time
(`date`, `local_time`) with the IANA `timezone` it is read in, so the assistant never converts. Days are local days:
on the nights clocks change, a day is 23 or 25 hours long, and a time that does not exist locally (02:30 on a
spring-forward night) is never offered.

**Failing closed** (stay/1 §3.1): anything BizPlug cannot use (a timeout, an error, an offer with a bad signature or
for another time) means no time and no appointment from the adapter. The plug-in falls back to what it does today:
the business's published hours, and a request the business confirms by email.

## 4. Location: `GET /v1/location`

```json
{ "id": "4512", "name": "Studio Dental Gent", "timezone": "Europe/Brussels", "currency": "EUR",
  "address": { "line1": "Veldstraat 1", "city": "Gent", "postal_code": "9000", "country": "BE" },
  "phone": "+32 9 123 45 67", "website": "https://studio.example", "booking_url": "https://cal.com/studio-dental",
  "hours": [ { "day": "mon", "open": "09:00", "close": "12:30" }, { "day": "mon", "open": "13:30", "close": "18:00" } ],
  "methods": ["instant", "host_confirms"], "lead_minutes": 120 }
```

`id`, `name`, `timezone` (IANA) and `methods` (§9) are required; the rest when the system has them. `currency` is
required when a service has a price. `hours` are the usual opening hours, local, `close` may be `24:00`; they are for
showing ("open Monday 9 to 18"), never for computing open times: only §7 says when a time is free. `booking_url` is
the business's own booking page, when it has one. `lead_minutes` is the shortest notice the business takes, when it
is one number for every service. BizPlug may cache this answer for 10 minutes.

## 5. Services: `GET /v1/services`

```json
{ "services": [
    { "id": "1201", "name": "Check-up and cleaning", "description": "Exam, scale and polish.",
      "category": "Dental care", "duration_minutes": 45, "price": 6500, "currency": "EUR",
      "bookable_online": true, "methods": ["instant"] },
    { "id": "1202", "name": "Implant consultation", "duration_minutes": 30, "durations": [30, 60],
      "price": null, "bookable_online": true, "methods": ["host_confirms"], "staff_ids": ["7", "9"] },
    { "id": "1203", "name": "Whitening", "duration_minutes": 60, "price": 25000, "currency": "EUR",
      "bookable_online": true, "methods": ["partner_link"], "payment": "on_booking_page" } ] }
```

| Field | Rule |
| --- | --- |
| `id`, `name` | Required. `name` at most 120 characters, `description` at most 1,000, `category` at most 60 (a label as the business wrote it) |
| `duration_minutes` | Required: the default length, 5 to 720. `durations`, when the customer may choose another length; it includes the default |
| `price` | Required, may be `null`. Minor units for the default duration, as the customer pays it; `0` is free; `null` means the system states no exact price ("from", "on request", priced after the visit), and BizPlug never names one |
| `currency` | Required when `price` is a number |
| `bookable_online` | Required. `false`: listed so the assistant can describe it, but a quote answers `not_bookable_online`; the customer calls the business |
| `methods` | Required when `bookable_online`: how an appointment for this service is made (§9), as far as can be told before a time is chosen. The quote says it for one time |
| `payment` | `none`, `at_business` (paid at the visit) or `on_booking_page` (paid when booking on the business's own page, with `partner_link`). Absent: not known |
| `staff_ids` | With capability `staff`: who can give it (§6). Absent: anyone, or the system chooses |
| `image_url` | One `https` picture, when the system has one |

At most 200 services. Services absent from the answer are not offered. BizPlug may cache the list for 10 minutes;
whether one is still offered is checked again at the quote.

## 6. Staff: `GET /v1/staff`

Only with capability `staff`, for systems where the customer picks a person or a resource (a stylist, a room, a
court):

```json
{ "staff": [ { "id": "7", "name": "Dr. An Peeters", "role": "Dentist", "service_ids": ["1201", "1202"] } ] }
```

`id` and `name` are required; `name` is the name the business shows to customers. At most 100. An adapter never
answers more about a person than this.

## 7. Availability: `GET /v1/availability`

`?service=1202&from=2027-03-29&to=2027-03-30` and optionally `&staff=7`, `&duration=60` (one of the service's
`durations`) and `&timezone=America/New_York`.

`from` a real date, not before yesterday (it may still be today where the business is) and at most 180 days ahead;
`to` from `from` to 13 days later (14 days, both counted; default `from`). The days are read in `timezone` when given
(a customer abroad, an online meeting), else in the business's own.

```json
{ "service": "1202", "from": "2027-03-29", "to": "2027-03-30", "timezone": "Europe/Brussels",
  "duration_minutes": 30,
  "slots": [ { "start": "2027-03-29T07:00:00Z", "end": "2027-03-29T07:30:00Z", "date": "2027-03-29",
               "local_time": "09:00", "methods": ["host_confirms"] },
             { "start": "2027-03-29T07:30:00Z", "end": "2027-03-29T08:00:00Z", "date": "2027-03-29",
               "local_time": "09:30", "staff_ids": ["7"], "methods": ["host_confirms"] } ],
  "more": false }
```

Only **open** times are listed, in order; a day with none has none. `date` and `local_time` are in the answer's
`timezone`. `methods` says how this time would be booked (a system may book at once far ahead and ask the business to
confirm at short notice). `staff_ids` when the system says who is free. At most 500 slots; `more: true` when there are
more in the range (ask for fewer days). Availability is **indicative**, as a stay/1 calendar: only the quote and the
appointment call count. BizPlug may cache this answer for 2 minutes.

A service that is not `bookable_online` answers `400` here; an unknown service `404 not_found`.

## 8. Quote: `POST /v1/quote`

```json
{ "service": "1202", "start": "2027-03-29T07:00:00Z", "staff": "7", "duration": 30 }
```

`start` is a `start` from §7. `staff` and `duration` are optional, as in §7. Answer, `state` one of:

- `available`: `offer` (signed, §8.1) holds this time for this service.
- `unavailable`: `reason` one of `not_open` (taken since, or never an open time), `not_bookable_online`,
  `duration_not_offered`, `unknown_staff`; and optional `alternatives`, at most 3 open times of the same service
  nearest to the one asked, unsigned: `[{ "start": "...", "date": "...", "local_time": "..." }]`.
- `unknown`: the adapter cannot say; no offer; optional `reason` (plain text, at most 200 characters).

An unknown service answers `404 not_found`.

### 8.1 The offer

```json
{ "kind": "signed_appt_offer", "protocol_version": "0.1",
  "offer": {
    "kind": "appt_offer", "protocol_version": "0.1", "contract": "appt/1",
    "canonical_domain": "adapters.example", "node_id": "calcom", "offer_id": "<opaque>",
    "generated_at": "2027-03-25T10:00:00Z", "valid_until": "2027-03-25T10:10:00Z",
    "request": { "service": "1202", "start": "2027-03-29T07:00:00Z", "staff": "7", "duration": 30 },
    "availability": { "available": true },
    "appointment": { "service": { "id": "1202", "name": "Implant consultation" }, "staff": { "id": "7", "name": "Dr. An Peeters" },
                     "start": "2027-03-29T07:00:00Z", "end": "2027-03-29T07:30:00Z", "date": "2027-03-29",
                     "local_time": "09:00", "timezone": "Europe/Brussels", "duration_minutes": 30 },
    "price": null,
    "booking": { "methods": ["host_confirms"], "payment": "at_business" },
    "agent_permission": { "may_quote_as_official_direct_offer": true } },
  "signature": { "jws": "<compact JWS over offer>" } }
```

| Field | Rule |
| --- | --- |
| `canonical_domain`, `node_id`, signing keys | As stay/1 §6.1: the `base_url`'s host, the listing id, the listing's `jwks_url` |
| `valid_until` | At most 15 minutes after `generated_at` |
| `request` | What was asked, normalised (`start` without milliseconds). `POST /v1/appointment` must repeat it exactly |
| `appointment` | What the time is, as the system will book it; `date` and `local_time` in the business's time zone |
| `price` | `null` when no exact price is known; else `{ "currency", "minor_unit": true, "exact": true, "total" }` for this service and duration. `total: 0` is free |
| `booking.methods` | Which methods this time is booked by (§9); one, as a rule |
| `booking.payment` | `none`, `at_business` or `on_booking_page`, as in §5 |

It signs that the adapter offered this time for this service; it is not a promise that it stays free, and for
`host_confirms` not a promise that the business accepts.

## 9. Making the appointment: `POST /v1/appointment`

```json
{ "method": "instant", "offer": "<the offer's signature.jws>",
  "service": "1202", "start": "2027-03-29T07:00:00Z", "staff": "7", "duration": 30,
  "customer": { "name": "Ana Silva", "email": "ana@example.com", "phone": "+32 470 12 34 56",
                "timezone": "Europe/Brussels", "language": "nl" },
  "note": "First visit; I have a crown on the lower left." }
```

`service`, `start`, `staff` and `duration` must be the ones offered. `method` must be one of the offer's
`booking.methods`. `customer.name` and `customer.email` are required (except for `partner_link`, where BizPlug sends
no customer at all); `phone` when the customer gave one (an adapter may answer 400 without it when the system
requires one); `timezone` (IANA) and `language` (`nl`, `pt-BR`) are the customer's, for the confirmation the system
sends them. `note` is what the customer typed, at most 500 characters.

The adapter checks the offer is its own, for this connection, not expired, and for this request. **One offer makes at
most one appointment**: a repeat of the call answers what the first answered, also after the offer expired, and a
lost answer is never a second appointment (the kit's `placeOnce`; an adapter also marks what it makes in the system,
so it finds an appointment an earlier attempt made when that attempt's answer was lost).

| Method | Answer | Meaning |
| --- | --- | --- |
| `instant` | `{ "state": "confirmed", "id", "start", "end" }` | The appointment is made and confirmed in the system; the system sends its own confirmation |
| `host_confirms` | `{ "state": "requested", "id", "start", "end" }` | The appointment is in the system as unconfirmed, holding the time as the system does; the business confirms or declines it there |
| `partner_link` | `{ "state": "redirect", "url" }` | Nothing is made. `url` opens the business's own booking page at this service and day (an `https` link, often through the adapter's `/go/...`), where the customer books and, for a paid service, pays |

`409 unavailable` when the time was taken since the quote (nothing was made; ask for another time). `id` is at most
128 characters and opens the appointment only through this connection.

## 10. After the appointment is made

### 10.1 State: `GET /v1/appointment/{id}`

```json
{ "id": "...", "state": "confirmed", "service": "1202", "start": "2027-03-29T07:00:00Z",
  "end": "2027-03-29T07:30:00Z", "date": "2027-03-29", "local_time": "09:00", "timezone": "Europe/Brussels" }
```

`state` one of `requested` (waiting for the business), `confirmed`, `declined`, `cancelled`, `rescheduled` (moved:
`rescheduled_to` names the new appointment's id), `completed`, `no_show`. An adapter answers the states its system
can tell apart and documents the mapping.

### 10.2 Cancelling: `DELETE /v1/appointment/{id}`

Cancels for the customer: `{ "state": "cancelled" }`, and the same again for one already cancelled or declined. An
appointment that has started or ended, or that the business does not let customers cancel online, answers
`409 unavailable`: the customer must contact the business.

### 10.3 Rescheduling: `POST /v1/appointment/{id}/reschedule`

Only with capability `reschedule`. BizPlug first asks for a new offer (§8) for the same service at the new time, then:

```json
{ "offer": "<the new offer's signature.jws>", "service": "1202", "start": "2027-03-30T12:00:00Z" }
```

`service`, `start`, `staff` and `duration` as offered. Answer `{ "state", "id", "start", "end", "previous_id" }`:
`state` `confirmed` or `requested` (the system may ask the business to confirm the new time), `id` the appointment
from now on, which may be a new id (`previous_id` then answers `rescheduled`). One offer moves an appointment once; a
repeat answers the same. `409 unavailable` when the new time was taken, or the appointment can no longer be moved
online. An offer whose only method is `partner_link` cannot move an appointment (400).

## 11. Listing

As a stay/1 listing, with `"contract": "appt/1"`, `"spans": ["slots"]`, `"capabilities"` from `location`, `services`,
`staff`, `availability`, `quote`, `book`, `reschedule` (`services`, `availability` and `quote` required; `book` is
the one that makes appointments) and `checkout` from `instant`, `host_confirms`, `partner_link`. The listing check
does not accept `appt/1` yet (§13).

## 12. How BizPlug's appointment engine uses it

BizPlug's appointment engine gives each industry's plug-in three tools (look-up, request, status) under the
industry's own names: `find_appointment_slots` / `request_appointment` / `get_appointment_status` (healthcare,
dental, dermatology), `find_salon_slots` (beauty), `find_class_slots` (fitness), `find_consult_slots` (legal,
accounting, lending), `find_demo_slots` (software), `find_tour_slots` (senior care, childcare), and others. Today they
compute times from the business's published hours and send a request by email. With an `appt/1` adapter connected:

| Tool | Asks (today) | With appt/1 |
| --- | --- | --- |
| look-up | `service` (id or name, optional), `date` | `GET /v1/services`; then, for the service, `GET /v1/availability?service=..&from=<date>` (the next 14 days when no date was given, until a day with times). The times shown are `local_time` |
| request | `service`, `date`, `time` (HH:MM local), name, email, phone, notes | `POST /v1/quote` with the `start` of that `date` and `local_time`; then `POST /v1/appointment` with the offer's method. The reference the customer gets is the appointment `id` |
| status | the reference | `GET /v1/appointment/{id}` |

Cancelling and moving are new tools the engine would add (`cancel_appointment`, `reschedule_appointment`), behind
the business's choice.

## 13. Open points (before publishing)

- **BizPlug's side does not exist yet.** It needs: `appt/1` in `INTEGRATION_CONTRACTS` (listing check, with `slots`,
  the capabilities above and `places: "book"`) and `instant` among the listing's `checkout` values (table/1 needs it
  too); an appointment provider beside `stay-provider.ts` (services and availability cache, offer verification with
  the listing's JWKS, the request tool sending `POST /v1/appointment`, the status tool reading
  `GET /v1/appointment/{id}`); the appointment engine reading services and times from the adapter instead of the
  published hours when one is connected; and the portal's Integrations panel for `appt/1`.
- **Payment.** No `bizplug_checkout` in this draft: a paid service is booked on the business's own page
  (`partner_link`) or paid at the visit. A hold-then-confirm flow as stay/1 §7.2 needs systems that can hold a time
  unpaid and record an outside payment.
- **Questions the system asks.** Systems let a business add its own questions to a booking (an insurance number, a
  pet's name). This draft sends none: an adapter offers `partner_link` for a service whose system requires an answer
  BizPlug cannot give. A `questions` list on the service, answered in `POST /v1/appointment`, is the likely extension.
- **Several attendees, classes and seats** (a group class, a party of three at a salon): one customer per
  appointment in this draft.
- **Several locations** under one connection: one location per connection in this draft; a chain connects each.
- **The business's own decision reaching the customer** (`requested` → `confirmed` or `declined`): BizPlug would read
  `GET /v1/appointment/{id}` when asked; no webhooks. Most systems also email the customer themselves.
