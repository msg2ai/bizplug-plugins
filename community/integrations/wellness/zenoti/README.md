# Zenoti adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** BizPlug's listing check accepts
[`appt/1`](../../kit/contracts/appt-1.md), and from plug-in 0.100.0 a business can connect an `appt/1` integration
under Partner integrations and the plug-in uses it when answering customers; but this adapter is deployed and listed, but nothing here has run against a real Zenoti account: every test runs against a stand-in built from Zenoti's
published API reference. See [What is verified](#what-is-verified-and-what-is-not).

[Zenoti](https://www.zenoti.com) is the management system of spas, salons, med spas and fitness and wellness studios
(chains above all): its centers have services, therapists (providers), an appointment book, guests and invoices. Its
API is documented at https://docs.zenoti.com/ (index: https://docs.zenoti.com/llms.txt).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/zenoti.json`](listing/zenoti.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/zenoti` | One center's online-catalog services and therapists, the real open times from Zenoti's slots, appointments made and confirmed in Zenoti on an invoice; state, moving and cancelling |

**The folder.** This adapter sits in `community/integrations/wellness/` with other spa, salon and fitness systems.
BizPlug runs this adapter at `https://adapters.bizplug.ai/zenoti`. Its listing is published as `community/integrations/zenoti.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes BizPlug's listing check (`integrations/integration-listing-check.ts`) as
it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/wellness/zenoti
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Zenoti, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
```

`npm run demo` connects, reads the center, its services and therapists, four days of open times with one therapist,
gets a signed offer, makes an appointment (and the same offer again: the same appointment), reads its state, moves
it and cancels it. Every request carries a signature made with the development key.

Against a real Zenoti, on your machine:

```bash
npm run dev                                         # the adapter, talking to https://api.zenoti.com (or ZENOTI_API_BASE)
npm run play -- api_key=... center=<id or code>     # in another terminal: connect, services, staff, a week of times, a quote
npm run play -- api_key=... --book attendee=you@example.com   # also books the first time, then cancels it
```

`--book` makes a real appointment, a guest with that email and an invoice in Zenoti, and cancelling it applies the
center's own cancellation rules: use a test center and your own address.

## What a business needs

- A Zenoti organization (Zenoti is sold to businesses directly; there is no self-serve sign-up or sandbox named in
  its API docs). API access is for the organization's own use: Zenoti's onboarding guide asks an administrator with
  the **Manage API Keys** and **Manage Apps** permissions to create a **backend app** and generate its key. Whether
  API access is part of every Zenoti plan is not stated in the docs (to verify with Zenoti).
- Services enabled for the **online catalog** (Zenoti's "can book" for online booking) and therapists enabled for it,
  with schedules: the slots API only offers what the online catalog offers (`is_only_catalog_employees: true`).
- One center per connection. A chain connects each center it wants in BizPlug.

## Connecting

`connect.kind: "fields"`. Nothing is stored: the key, the center and its time zone are sealed into the token.

| Field | | |
| --- | --- | --- |
| `api_key` | required | At organization level: Configuration > Integrations > **Apps** > Add (a backend app), choose its API permissions, then **Generate API Key** ("Create the backend app and generate a new API key"). A key is valid for one year and must then be renewed in Zenoti; a refused key asks the business to connect again. |
| `center` | when the organization has more than one | The center's id or its code, as `GET /v1/centers` lists them. With one center, that one. |
| `time_zone` | optional | IANA (`Europe/Amsterdam`). Zenoti gives a center's time zone as a Windows zone (`location.time_zone.standard_name`, "W. Europe Standard Time"); the adapter reads it with the CLDR main zone of that Windows zone ([`src/services.ts`](src/services.ts) `WINDOWS_ZONES`, "Europe/Berlin" for that one: the same clock as Amsterdam). A zone not in that table must be given here. |

The key is checked by listing the centers (`GET /v1/centers`); the center must have at least one service guests can
book online. Calls send `Authorization: apikey <key>` ("Authentication"). Zenoti's other method, an employee's
access token, expires and needs an app id and secret: not used.

## How Zenoti maps to appt/1

**Location** (`GET /v1/centers?expand=working_hours`, the connected center): `display_name` or `name`, the time zone
above, `currency.code`, `address_info` (left out when Zenoti's placeholder city "Others" is all there is),
`contact_info.phone_1`, `working_hours` (`"800"`/`"2000"`, closed days left out) as `hours`. `methods: ["instant"]`.

**Services** (`GET /v1/Centers/{center_id}/services?expand=catalog_info`, up to three pages of 100, cached a minute):

| appt/1 | Zenoti service |
| --- | --- |
| `id`, `name`, `description` | `id`, `catalog_info.display_name` or `name`, `description` (plain text) |
| `duration_minutes` | `duration` (a service without a duration of 5 to 720 minutes is left out) |
| `price`, `currency` | `price_info.sale_price` in minor units, **only** when `include_tax` is true, `currency_id` is the center's currency and `catalog_info.show_price` is not false; else `null` (tax added on top is not what the guest pays) |
| `bookable_online`, `methods` | `catalog_info.can_book`; `["instant"]` |
| not offered | add-ons (`add_ons_info.is_add_on`) and services with `catalog_info.show_in_catalog: false` |

**Staff** (capability `staff`; `GET /v1/centers/{center_id}/therapists?date=<today>`): therapists with
`catalog_info.is_catalog_enabled`, named by `catalog_info.display_name` (what the online catalog shows), else their
display or first name; `role` is `job_info.name`. Which services each therapist performs is not in that answer, so
`service_ids` is left out; a therapist who does not perform a service simply has no slots for it.

**Availability.** Zenoti has no "open times for a range" call: open times belong to a *booking request* for one date
("Create a service booking", then "Retrieve available slots for a service booking"). For each local day of the center
in the range asked, the adapter makes `POST /v1/bookings` with `center_id`, `date`, `is_only_catalog_employees: true`
and one guest entry with the service (and `therapist: { id, gender: "3" }` when a therapist was chosen) **and no
guest id** (allowed since Zenoti's API change of 7 July 2026), then `GET /v1/bookings/{id}/slots`. Slots with
`Available: true` on that date are kept (Zenoti may add the next day with times when a day has none); their `Time` is
the center's local time without an offset (`2027-03-29T09:00:00`), read as a UTC instant in the center's zone (a time
the clocks skip is no time). Up to seven days are read at once; each day's answer is cached for a minute. Times in
the past are left out. Days asked for in a customer's time zone are read from the center's days that cover them.

**Quote**: the slots of the day asked for and the next (for alternatives), read again; a signed offer when the start
is one of them, valid 10 minutes, with the therapist when one was chosen, the exact price as for the service (or
`null`), `booking.methods: ["instant"]`. `booking.payment` is left out: whether a center asks for a card or payment at
booking is a setting the API does not show.

**Appointment** (`instant` only):

1. The guest: `GET /v1/guests/search?center_id&email`, the one whose email is the customer's; else `POST /v1/guests`
   with `center_id`, `personal_info` (`first_name`, `last_name` from the customer's name, `email`) and `preferences`
   with `receive_transactional_email: true` and every marketing choice off. The phone is not sent as a guest field:
   Zenoti's `mobile_phone.country_code` is Zenoti's own country id, which a phone number does not give exactly.
2. `POST /v1/bookings` as above, with the guest's `id`.
3. `POST /v1/bookings/{id}/slots/reserve` with `slot_time` in the center's local time.
4. `POST /v1/bookings/{id}/slots/confirm` with `notes`: the customer's note, their phone, and "Booked through
   BizPlug.". The answer's invoice gives `invoice_id` and the item's `appointment_id` and `invoice_item_id`.

The appointment id BizPlug gets carries those three ids (22 characters each), tagged for the connection. One offer
makes one appointment (the kit's `placeOnce`). When Zenoti's answer is lost after it made the appointment, the retry
(two minutes later) lists the center's appointments of that day (`GET /v1/appointments`) and answers the one of the
same guest, service and start instead of booking again. A refused reserve or confirm answers `409 unavailable` when
the time is no longer open, else `400`; an unconfirmed reservation expires in Zenoti by itself.

**State** (`GET /v1/appointments/{appointment_id}`, times from `start_time_utc`/`end_time_utc`):

| appt/1 state | Zenoti appointment |
| --- | --- |
| `confirmed` | any other `status`, not ended |
| `completed` | `status` 1 (closed), an `actual_completed_time`, or ended |
| `no_show` | `status` -2 |
| `cancelled` | `status` -1, or no longer found (404) |
| `rescheduled` | moved by this adapter and given a new id by Zenoti (`rescheduled_to` the new one) |

`requested` and `declined` do not occur: a confirmed booking is an appointment. The numeric status values are not
listed in Zenoti's API reference (see below).

**Cancel**: `PUT /v1/invoices/{invoice_id}/cancel?comments=...` ("Cancel a service booking": it cancels every
appointment on the invoice, here the one). Already cancelled answers `cancelled` without calling. Started, passed or
no longer confirmed answers `409`. **Inside the center's cancellation-fee window**
(`additional_info.cancellation_fee_duration`, read as hours before the start) it answers `409` too, so a customer is
never charged a fee through a chat: the business decides. A refusal by Zenoti (an invoice with payments on it) is
`409`.

**Reschedule** (capability `reschedule`; "Reschedule a service booking"): a new offer for the same service, then
`POST /v1/bookings` with the guest, the appointment's `invoice_id` and `invoice_item_id`, then reserve and confirm,
which "reschedules the existing appointment to the new time slot". When Zenoti keeps the appointment id, the
appointment's id stays the same (`previous_id` is that id); when it gives a new one, the new id is answered and the
old one answers `rescheduled`. One offer moves it once; a retry after a lost answer finds it at the new time.

## What is verified, and what is not

**Read in Zenoti's official docs** (docs.zenoti.com reference pages and their OpenAPI blocks, December 2026):
`Authorization: apikey <key>` and the backend-app onboarding (key valid one year); the rate limit of 60 calls a
minute; `GET /v1/centers` with `expand=working_hours` and its fields (`location.time_zone.standard_name`, `currency`,
`address_info`, `contact_info`, `working_hours` as `"800"`, `additional_info.cancellation_fee_duration`);
`GET /v1/Centers/{center_id}/services` with `expand`, `page`, `size` (at most 100) and `price_info`, `catalog_info`,
`add_ons_info`; `GET /v1/centers/{center_id}/therapists`; `POST /v1/bookings` (body and `id` answer);
`GET /v1/bookings/{id}/slots` (`Time` local without offset, `Available`); `POST .../slots/reserve` (`slot_time`,
`is_reserved`, error 502 "Slot is not available for reservation."); `POST .../slots/confirm` (`notes`, the invoice
with `appointment_id` and `invoice_item_id`); `GET /v1/appointments/{id}` (`appointment_id`, `invoice_id`,
`start_time_utc`, `status`, `actual_completed_time`); `GET /v1/appointments` (`center_id`, `start_date`,
`end_date` at most seven days apart, `include_no_show_cancel`); `PUT /v1/invoices/{invoice_id}/cancel`;
`GET /v1/guests/search`; `POST /v1/guests`; the reschedule flow with `invoice_id` and `invoice_item_id`; the
7 July 2026 change log (guest id optional at create, unless the organization setting EnableGuestSpecificDuration is
on).

**Not in the docs, assumed here** (the stand-in does the same):

- The appointment `status` numbers: -1 cancelled, -2 no-show, 1 closed. Zenoti's reports name the statuses (Open,
  Confirmed, Checkin, Closed, Cancel, Noshow) but the API reference gives no numbers.
- That a booking request without a guest id gives slots (the change log says it can be created and the guest given
  at reserve; the slots step is not mentioned).
- That a cancelled appointment is still returned by `GET /v1/appointments/{id}` with status -1 (a 404 is read as
  cancelled too).
- Whether a reschedule keeps the appointment id (both are handled).
- `cancellation_fee_duration` being hours.
- The CLDR mapping of Windows zones is standard, but Zenoti's own list of `standard_name` values is not published.

### Verify against a real Zenoti account

1. Connect with a key of a backend app; that `GET /v1/centers?expand=working_hours` lists the centers with
   `location.time_zone.standard_name` and `working_hours` as documented, and which permissions the app needs.
2. `POST /v1/bookings` without a guest id, then `GET .../slots`: that slots come back (and with
   EnableGuestSpecificDuration on, that it answers 400, which this adapter shows as `503`/`unknown`).
3. That slot times are the center's local time, and the slot interval (Zenoti's appointment-book setting).
4. That `sale_price` with `include_tax: true` is what the guest pays, also with therapist-level pricing (price scaling
   by therapist may make it differ: then the price must be `null`).
5. Book: the guest search by email, the new guest's preferences, reserve and confirm; that the confirmation email is
   sent; that `notes` shows on the appointment.
6. The `status` numbers of an open, confirmed, checked-in, closed, cancelled and no-show appointment.
7. Cancel: that `PUT /v1/invoices/{id}/cancel` cancels the appointment, what `is_charge_applied` does inside the fee
   window, and the unit of `cancellation_fee_duration`.
8. Reschedule: that the appointment keeps its id or which new id it gets; and that it is refused for a service with
   in-time discounts (code 5002), read as `400`.
9. A lost answer: that `GET /v1/appointments` returns the new appointment with the guest, service and `start_time_utc`.
10. Rate limits: one availability call of 14 days is 28 Zenoti calls, about half a minute's standard budget; ask
    Zenoti for a higher limit before many customers browse at once.
11. The API address of the organization (every page names `https://api.zenoti.com`; set `ZENOTI_API_BASE` when
    Zenoti gives another).

## Limits

- One center per connection; one guest and one service per appointment (no group bookings, add-ons, packages,
  rooms or equipment chosen, no service variants as durations).
- No payment: the appointment is on an open invoice the center collects at the visit (or by its own rules).
- No classes (Zenoti's class booking is a separate API) and no memberships.
- No webhooks: BizPlug reads the state when asked.
- Availability costs two Zenoti calls per day; the 60-a-minute limit is the business's whole organization's.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `ZENOTI_API_BASE` | default `https://api.zenoti.com` | Zenoti's API. Every business's API key is sent here: https only (http on localhost in development mode). |

`node src/server.ts` runs the adapter alone; `../../server.mts` (and the [Dockerfile](../../Dockerfile)) serves it with the
others under `/zenoti`.
