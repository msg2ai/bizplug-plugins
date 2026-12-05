# Acuity Scheduling adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** This adapter is built against the
[`appt/1`](../../kit/contracts/appt-1.md) DRAFT contract and the [kit](../../kit/README.md), from Acuity Scheduling's
published API v1 reference. BizPlug's listing check accepts `appt/1`, and from plug-in 0.100.0 a business can connect
an `appt/1` integration under Partner integrations and the plug-in uses it when answering customers; but this adapter is deployed and listed, but nothing here has run against a real Acuity account: every test runs against a stand-in
built from the reference pages. See [What is verified](#what-is-verified-and-what-is-not).

[Acuity Scheduling](https://acuityscheduling.com) (a Squarespace company) is online scheduling software: a business
publishes appointment types (a 45-minute check-up, a consultation, a class) on its scheduling page, with calendars
(people or rooms), their hours and its rules deciding the open times. It is used across the industries BizPlug's
appointment engine covers: health and wellness practices, salons and spas, coaches, consultants, tutors, photographers.
Its API is documented at https://developers.acuityscheduling.com (index: https://developers.acuityscheduling.com/llms.txt).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/acuity.json`](listing/acuity.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/acuity` | Its appointment types as services and its calendars as staff, the real open times in the plug-in, appointments made in Acuity at once, priced types and types with required intake questions on its own scheduling page; state, moving and cancelling |

BizPlug runs this adapter at `https://adapters.bizplug.ai/acuity`. Its listing is published as `community/integrations/acuity.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes BizPlug's listing check (`integrations/integration-listing-check.ts`) as
it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/appointments/acuity
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Acuity, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
```

`npm run demo` connects, reads the location, the services and the staff, reads four days of open times, gets a signed
offer, makes an appointment (and the same offer again: the same appointment), reads its state, moves it, cancels it,
and sends a priced type to the business's own scheduling page. `npm run demo -- --keep` keeps serving, for
`node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract appt/1 --dev --insecure-local --field user_id=18237465 --field api_key=standin0000000000000000000000000 --write`
(the stand-in's own credentials).

Against a real Acuity account, on your machine:

```bash
npm run dev                                           # the adapter, talking to acuityscheduling.com/api/v1
npm run play -- user_id=... api_key=...               # in another terminal: connect, services, staff, a week of times, a quote
npm run play -- user_id=... api_key=... --book customer=you@example.com   # also books the first time, then cancels it
```

`--book` makes a real appointment, and Acuity emails the client and the business: use an appointment type of your own
and your own address.

## Connecting an Acuity account

`connect.kind: "fields"`. The business copies its **user ID** and **API key** from Acuity (Integrations > API) and
pastes them. The adapter checks them with `GET /me` (HTTP Basic auth: the user id as user name, the key as password),
which also gives the name, time zone, currency and scheduling page, reads the appointment types, and seals the pair
with the settings into the connection token. Nothing is stored.

| Field | | |
| --- | --- | --- |
| `user_id` | required | A number. |
| `api_key` | required | Never leaves the sealed connection token. |
| `appointment_types` | optional | Ids, separated by commas: only these are offered (a private type too). Empty: every type that is not private. |
| `paid_types` | optional | `page` (default): a priced type is booked on the business's scheduling page. `visit`: it is booked here, and the customer pays at the visit. |

Acuity also offers OAuth2 for apps that connect many accounts; that needs a client registered with Acuity first, and
is not built (the kit's `redirect` connect flow is the path).

## How Acuity maps to appt/1

Every call is made **as a client**, never with `admin=true`: Acuity then applies the business's own availability,
minimum notice, scheduling limits and cancellation and rescheduling rules, as on its scheduling page.

**Services** (`GET /appointment-types` and `GET /forms`, read again when older than a minute):

| appt/1 | Acuity appointment type |
| --- | --- |
| `id`, `name`, `description`, `category` | `id`, `name`, `description` (plain text, tags removed), `category` |
| `duration_minutes` | `duration` (types outside 5 to 720 minutes are not offered) |
| `price`, `currency` | `price` (a decimal string) in the account's `currency` (`GET /me`), in minor units only where exact. **`null` for `"0.00"`**: that is also what a type without a price says, so the adapter never claims "free" |
| `bookable_online: false` | `type` `class` or `series` (group bookings), or no `calendarIDs` |
| `methods` | `partner_link` for a priced type (unless `paid_types=visit`) and for a type with an intake form, shown to clients (`hidden` not true), that has a `required` field; else `instant`. Acuity has no "the business confirms" step, so `host_confirms` is never offered |
| `payment` | `at_business` for a priced type with `paid_types=visit`; else left out (whether the scheduling page takes payment is the business's setting, which the API does not show) |
| `staff_ids` | `calendarIDs` |
| not offered | deleted types (`active` `"false"`), private ones unless chosen, and the ones the business did not choose |

**Staff** (capability `staff`, `GET /calendars`): each calendar that an offered type is on, with its `name` and the
types on it. A `staff` id is a calendar id, sent as `calendarID`.

**Location**: `GET /me`: `id`, `name`, `timezone`, `currency` (when a service has a price), `booking_url` the
`schedulingPage`. No `hours`: the API documents no business hours. No `lead_minutes`: the minimum notice is not in the
API either (Acuity applies it to the times it gives).

**Availability**: the local days asked for (in the business's zone, or the customer's) cover a range of instants; the
adapter asks `GET /availability/dates?month=..&appointmentTypeID=..&timezone=<business zone>[&calendarID=..]` for the
business's own dates in that range (one call a month, two at a month's end), then
`GET /availability/times?date=..` for each open date, and reads every `time` again as an instant from the offset
Acuity writes (`2027-03-29T09:00:00+0200`). Times outside the range asked are dropped; each slot gets its UTC time and
its local date and time in the answer's zone. A slot is the type's `duration` long. With `staff`, `staff_ids` names it.

**Quote**: the times of the day asked for and the next two (for alternatives); a signed offer when the start is one
of them, valid ten minutes. `duration` other than the type's answers `duration_not_offered` (add-ons that lengthen a
type are not used).

**Appointment** (`POST /v1/appointment`):

| Method | Acuity |
| --- | --- |
| `instant` | `POST /appointments` with `datetime` (the offered time with the business's offset), `appointmentTypeID`, `calendarID` (only when a person was chosen; else Acuity picks a free calendar), `firstName` and `lastName` (the customer's name split at the last space: a one-word name answers 400, as Acuity requires both), `email`, `phone` when given, `timezone` the customer's (else the business's). Answers `confirmed` |
| `partner_link` | Nothing is sent to Acuity. A `/go` link (valid an hour) forwards to the `schedulingPage` with `appointmentType=<id>` (and `calendarID` when a person was chosen); the customer books, and pays where the business asks for it, there |

The customer's `note` is **not sent**: Acuity lets only an admin set `notes`, and this adapter never books as admin.
`language` is not sent either (no such field).

One offer makes one appointment: the kit's `placeOnce` claims the offer first. Acuity has no field to mark an
appointment with the offer, so when Acuity's answer is lost (a timeout after it made it), the claim is kept two
minutes and the retry first looks for a scheduled appointment of that type, for that email, at that very time
(`GET /appointments?email=..&appointmentTypeID=..&minDate=..&maxDate=..`), and answers it instead of booking again.
A refusal whose `error` is `not_available...` or `no_available_calendar` answers `409 unavailable` (nothing was made);
any other refusal (`required_field`, `invalid_email`...) answers 400.

**State** (`GET /appointments/{id}`; the appointment id is Acuity's, tagged for the connection):

| appt/1 state | Acuity appointment |
| --- | --- |
| `confirmed` | scheduled, not ended |
| `completed` | scheduled, ended (derived: Acuity does not mark visits done) |
| `cancelled` | carries `noShow: false` (the docs: cancelled appointments carry `noShow`), or `canceled: true`, or no longer found |
| `no_show` | `noShow: true` |

`requested`, `declined` and `rescheduled` do not occur: Acuity has no request step, and a move keeps the same id.

**Cancel**: `PUT /appointments/{id}/cancel` with a `cancelNote`, as a client. Already cancelled answers `cancelled`
without calling; started or past, `canClientCancel: false`, or refused by Acuity (`cancel_not_allowed`,
`cancel_too_close`) answers `409`.

**Reschedule** (capability `reschedule`): a new `instant` offer for the same type, then
`PUT /appointments/{id}/reschedule` with `datetime` and `calendarID` (the chosen person, or `null` so Acuity finds a
free calendar, as the offer was made across all of them). Acuity keeps the appointment's id, so the answer's `id` is
the same, with `previous_id` naming it. `canClientReschedule: false` and `reschedule_not_allowed`/`reschedule_too_close`
answer `409`. A lost answer is found by the appointment already being at the new time.

## What is verified, and what is not

**Read in Acuity's official reference** (https://developers.acuityscheduling.com, December 2026): base URL
`https://acuityscheduling.com/api/v1` and HTTP Basic auth with user id and API key (Quick Start); `GET /me` (`id`,
`timezone`, `currency`, `schedulingPage`, `name`); `GET /appointment-types` (`id`, `active` as a string, `name`,
`description`, `duration`, `price` as a decimal string, `category`, `private`, `type` service/class/series,
`classSize`, `calendarIDs`); `GET /calendars` (`id`, `name`); `GET /forms` (`hidden`, `appointmentTypeIDs`, `fields`
with `required`); `GET /availability/dates` (`month`, `appointmentTypeID`, `calendarID`, `timezone`; answers
`[{ date }]`); `GET /availability/times` (`date`, `appointmentTypeID`, `calendarID`, `timezone`; answers
`[{ time }]` with an offset); `POST /appointments` (body fields and requirements, `admin` behaviour, notes admin-only,
the `error` codes); `GET /appointments` (filters, cancelled ones left out by default, `noShow` on cancelled ones);
`GET /appointments/{id}` (`canClientCancel`, `canClientReschedule`); `PUT .../cancel` (`cancelNote`, error codes);
`PUT .../reschedule` (`datetime`, `calendarID` with `null`, error codes).

**Not documented, so not relied on or marked here**: rate limits; which plans include API access (BizPlug's
platform notes say the top plans, unverified); whether a client booking of a priced type through the API is accepted
without payment (hence `partner_link` by default); the scheduling page's `appointmentType` and `calendarID` address
parameters; whether a single appointment's answer carries `canceled` (the adapter reads it when present).

**Built and tested here against a stand-in only.** The stand-in ([`test/helpers.ts`](test/helpers.ts)) answers with
the documented shapes, computes open times from weekly hours per calendar (with the clocks changing in the tests'
week), refuses notes without admin and a missing required form field; it is not Acuity.

### Verify against a real Acuity account

1. `GET /me` answers `currency` and `schedulingPage` for the account, and the plan the API needs.
2. `GET /appointment-types`: `active` is `"true"`/`"false"` (or a boolean), deleted ones are left out without
   `includeDeleted`, and `"0.00"` is what a type without a price says.
3. `GET /availability/dates` and `/availability/times` with `timezone` set to the business's zone: that `date` and
   `month` are read in that zone (and not the calendar's), and that times come with their offset as documented.
4. `POST /appointments` as a client for a priced type: whether Acuity refuses it, or books it unpaid (which decides
   whether `paid_types=visit` is safe for businesses that take payment online).
5. The error code for a time taken since the offer (`not_available` expected) and whether `phone` is required by an
   account setting (the adapter sends it when the customer gave one).
6. `GET /appointments/{id}` for a cancelled appointment: that it is returned, with `noShow` (and whether `canceled`).
7. `PUT .../reschedule`: that the id stays the same and `calendarID: null` finds a free calendar.
8. The scheduling page link `<schedulingPage>?appointmentType=<id>` (and `&calendarID=`) opens that type.
9. Rate limits under load (an availability call of 14 days is up to 2 + 16 Acuity calls).

## Not built

- **Classes and series** (group bookings, `/availability/classes`): listed as not bookable online.
- **Add-ons**, **coupons and packages** (`certificate`), **labels**.
- **Intake forms**: types with a required question go to the scheduling page; optional questions are left empty.
- **The customer's note**: only an admin may set `notes`.
- **OAuth2** and webhooks (BizPlug reads the state when asked).
- **Business hours** in `location`: not in the API.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `ACUITY_API_BASE` | default `https://acuityscheduling.com/api/v1` | Every business's user id and API key are sent here: https only (http on localhost in development mode). |

`node src/server.ts` runs the adapter alone; `../../server.mts` (and the [Dockerfile](../../Dockerfile)) serves it
with the others under `/acuity`.
