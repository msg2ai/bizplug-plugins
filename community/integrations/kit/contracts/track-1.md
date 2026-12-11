# Look-up and membership contract `track/1` — DRAFT

**Status: DRAFT, served from plug-in version 0.101.0.** The listing check accepts `track/1`, and a plug-in of that version
or later whose business connected an adapter calls it ([which plug-in version calls which contract](../COMPATIBILITY.md)).
This is
the reference the first adapters are built against ([Wild Apricot](../../associations/wildapricot/README.md)); it
may change in any way until it is published.

Machine-readable: [`track-1.openapi.json`](track-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

`track/1` connects a plug-in on BizPlug's **track** engine (chambers of commerce, associations, nonprofits, startup
directories, political campaigns, property management, utilities, government, public transit, pharmacies, airlines)
to the system that holds the organization's own records. Those plug-ins mostly **look things up** (a member
directory, a membership's status, an application, case or work order) and **send requests** (a membership
application, an enquiry, a maintenance request) that the organization reviews. It maps onto the engine's three tools
([look-up, request, status] in BizPlug's `industry-functions.ts`) and onto the member list behind `find_members`.

It follows [`stay/1`](../../../../integrations/stay-1.md), [`order/1`](order-1.md) and [`table/1`](table-1.md): the
same headers (`BizPlug-Contract: track/1`), the sealed connection token, the connect flow, the error format and the
limits, with these differences:

- BizPlug's signature is required on **every** call, reads included, whatever the adapter's `REQUIRE_SIGNED_READS`
  says: a lookup carries a person's email and answers about their record.
- There are **no signed offers**: nothing is priced or sold. A request is a request (`host_confirms`); the
  organization decides. Money appears only as **published dues** in `/v1/organization` (minor units), for
  information. Dues are never taken through BizPlug: a fee is invoiced by the organization, in its own system.

## 1. Scope

| Call | Required | Capability | Used for |
| --- | --- | --- | --- |
| `GET /v1/status` | yes | | The **Test** button and the billing state |
| `GET /v1/organization` | yes | | Who the organization is, its levels and dues, what can be looked up and asked for |
| `GET /v1/directory` | no | `directory` | The member listings the organization publishes (`find_members`) |
| `GET /v1/events` | no | `events` | Upcoming public events |
| `POST /v1/lookup` | yes | `lookup` | The status of a record the person already has, by its reference and a verifier |
| `POST /v1/request` | yes | `submit` | A membership application, an enquiry, a maintenance request |
| `GET /v1/request/{id}` | yes | `submit` | Its state |
| `DELETE /v1/request/{id}` | yes | `submit` | The person withdraws it (`409 unavailable` when the adapter cannot) |
| `POST /v1/connect`, `POST /v1/connect/token`, `DELETE /v1/connect` | by `connect.kind` | | As stay/1 §10, unchanged |

Listing: `"contract": "track/1"`, `"spans": ["records"]`, `capabilities` from `directory`, `events`, `lookup`,
`submit` (`lookup` and `submit` required), `checkout: ["host_confirms"]`; the capability that places is `submit`.

A person's name, email, phone and message go only in `POST /v1/request`, after they confirmed it in the chat. A
lookup's verifier goes only in `POST /v1/lookup`'s body, never in a URL.

## 2. Privacy rules (every adapter)

1. **Directory: published fields only.** A listing carries only what the organization marked public in its own
   system, and only for members who agreed to be listed (an explicit opt-in the adapter documents: a group, a flag,
   a directory setting). Where the system lets a member restrict a field, the restriction wins. A field the adapter
   cannot classify is not shown. No personal data beyond that: no home address, no birth date, no dues, notes or
   renewal dates of a member, and a member's level only where the organization publishes it as a public field.
2. **Directory ids are opaque.** A listing's `id` never is, or encodes readably, the reference a lookup takes.
3. **Lookup: status-level only.** A found record answers its kind, state, and at most a level name and a renewal or
   due date. Never contact details, amounts owed, notes or history.
4. **Lookup: no enumeration.** An unknown reference, a verifier that does not match, a record the adapter may not
   show and too many tries all answer the same `200 { "found": false, "message": "..." }`, byte for byte (the kit's
   `NOT_FOUND`). Tries are limited per reference and per connection before the system is asked (the kit's
   `lookupLimits`: 5 per reference and about 120 per connection per 15 minutes), and every try counts, found or
   not. The verifier is compared in constant time.
5. **Requests say nothing about the record.** The answer and the status of a request never reveal whether the email
   was already known to the organization, or that person's membership. A request never overwrites what the
   organization holds about a person; it adds to it.

## 3. Organization: `GET /v1/organization`

```json
{ "name": "Harbour Chamber of Commerce", "website": "https://harbourchamber.example",
  "timezone": "(UTC+03:00) Kuwait, Riyadh", "currency": "QAR",
  "levels": [ { "id": "8", "name": "Small business", "description": "Up to 49 staff.",
                "dues": { "amount": 180000, "currency": "QAR", "period": "EveryNYears" },
                "open_to_applications": true } ],
  "request_kinds": [ { "id": "membership_application", "label": "Membership application", "needs_level": true },
                     { "id": "enquiry", "label": "Enquiry", "needs_level": false } ],
  "lookup": { "reference_label": "Wild Apricot member ID", "verifiers": ["email"] },
  "directory": true, "events": true,
  "payments": "The organization invoices dues itself; nothing is paid through BizPlug." }
```

`levels` may be empty (a property manager, a utility). `dues` is `null` when there is none or it cannot be given
exactly in minor units. `request_kinds[].id` is the adapter's own (`membership_application`, `enquiry`,
`maintenance_request`, `service_request`, `volunteer_signup`...): BizPlug sends one back. A kind whose request must
name what it is about sets `needs_reference: true`, with a `reference_label` (what the person gives, as the
organization calls it) and, where BizPlug can offer the choices itself, `reference_from: "events"` (the `id` of one of
`GET /v1/events`' events): a seat at an event (`{ "id": "event_seat", "label": "Ask for a seat at an event",
"needs_level": false, "needs_reference": true, "reference_label": "Luma event link or ID", "reference_from": "events" }`).
Absent, `needs_reference` is false. `lookup.verifiers` names
the verifiers the adapter checks (§5). BizPlug may cache this answer for 10 minutes.

## 4. Directory: `GET /v1/directory?q=&category=&page=`

`q` free text (at most 100 characters), `category` an id from `categories`, `page` from 1 to 50; 20 listings a page.

```json
{ "total": 2, "page": 1, "pages": 1,
  "categories": [ { "id": "logistics", "label": "Logistics", "count": 1 } ],
  "listings": [ { "id": "m_4Vt0...", "name": "Acme Trading", "category": "Logistics",
                  "description": "Freight forwarding across the Gulf.", "website": "https://acme.example/",
                  "email": "info@acme.example", "phone": "+974 4400 1001" } ] }
```

Every field but `id` and `name` is optional and present only under §2.1. `404 not_found` when the organization
publishes no directory. BizPlug may cache this answer for 10 minutes; it shows it as `find_members` does (contact is
direct: the person writes to the member, nobody introduces).

## 5. Lookup: `POST /v1/lookup`

```json
{ "reference": "1001", "verifier": { "email": "ops@acme.example" } }
```

`reference` 1 to 64 letters, digits, spaces and `. _ / # -`; `verifier` at least one of `email`, `postal_code`,
`last_name` that the adapter names in `/v1/organization`. Found:

```json
{ "found": true, "kind": "membership", "reference": "1001", "state": "active",
  "level": "Corporate", "renewal_due": "2027-06-30" }
```

`kind` is the adapter's (`membership`, `application`, `case`, `work_order`, `service_request`); `state` its own
words in snake case (a membership: `active`, `lapsed`, `pending_new`, `pending_renewal`, `pending_upgrade`,
`suspended`, `none`; a work order: `open`, `scheduled`, `in_progress`, `completed`, `cancelled`). Optional:
`level`, `renewal_due` or `due` (a date), `updated_at`. Not found, and everything §2.4 lists:

```json
{ "found": false, "message": "No record matches that reference and those details. Check both, or contact the organization." }
```

## 6. Requests

### 6.1 `POST /v1/request`

```json
{ "request_id": "bpreq_0001abcd", "method": "host_confirms", "kind": "membership_application", "level": "8",
  "topic": "Join as a small business", "message": "We are a 12-person software firm in Doha.",
  "customer": { "name": "Sara Khan", "email": "sara@newco.example", "phone": "+974 3300 4400" },
  "reference": "UNIT-4B" }
```

`request_id` is BizPlug's own id for the request (8 to 64 of `A-Z a-z 0-9 _ -`): **one id makes at most one
request**, however often and on whichever instance it is sent; a repeat answers what the first answered (the kit's
`placeOnce` with `requestKey`). `method` is `host_confirms` only. `kind` one of `request_kinds`; `level` when the
kind `needs_level` (a level `open_to_applications`). `topic` at most 120 characters, `message` at most 2,000 (line
breaks kept), `customer` as order/1 (name 120, email 200, phone 40), `reference` (what the request is about: a
membership number, a unit, an event's id): optional, and required when the kind `needs_reference` (`400
invalid_request` without one, or with one the adapter does not know).

Answer: `{ "state": "received", "id": "...", "kind": "membership_application" }`. Always `received` at first, for
§2.5. `id` at most 128 characters of `A-Z a-z 0-9 _ -`, opening only on its connection. `409 unavailable` when the
organization takes no requests of that kind now.

### 6.2 `GET /v1/request/{id}` and `DELETE /v1/request/{id}`

`GET` answers `{ "id", "state" }`, `state` one of `received`, `under_review`, `approved`, `declined`, `withdrawn`,
`closed`. A status never shows an email address or a phone number.

`DELETE` withdraws for the person: `{ "state": "withdrawn" }`, idempotent. A request already decided answers
`409 unavailable`.

## 7. Events: `GET /v1/events`

```json
{ "events": [ { "id": "501", "name": "Breakfast briefing", "start": "2027-03-10T07:30:00+03:00",
                "end": "2027-03-10T09:00:00+03:00", "location": "Harbour Hotel", "registration_open": true } ] }
```

At most 10, public ones only, soonest first. `start`/`end` an ISO date-time with its offset, or a date when the
system gives no time. Registering is not in this draft (see §8).

## 8. Open points (before publishing)

- BizPlug's side: `track/1` in the listing check (`INTEGRATION_CONTRACTS` with `spans: ["records"]`, capabilities
  `directory`, `events`, `lookup`, `submit`, required `lookup` and `submit`, places `submit`); the track engine's
  look-up, request and status tools and `find_members` reading from the adapter when a plug-in has one connected.
- How BizPlug's status reference (`BP-XXXXXX`) maps to an adapter's request `id` (BizPlug keeps the pair).
- BizPlug's side of `needs_reference`: the track engine's request tool asks for the reference by its
  `reference_label` (offering `GET /v1/events`' open events when `reference_from` is `events`) and sends it.
- Event registration (a signed offer would be needed where a fee applies) and paying dues (never in chat: a link to
  the organization's own invoice at most).
- Whether `email` alone is a strong enough verifier for records more sensitive than a membership (a case, a
  pharmacy request): those adapters may require two verifiers.
- How an organization's decision reaches the person: BizPlug would poll `GET /v1/request/{id}` when asked; no
  webhooks.
