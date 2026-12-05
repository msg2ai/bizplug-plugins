# Calendly adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** An appointment adapter for
[Calendly](https://calendly.com), built on the [`appt/1`](../../kit/contracts/appt-1.md) DRAFT contract and the
[kit](../../kit/README.md), next to the [Cal.com](../calcom/README.md) reference. BizPlug's listing check accepts
`appt/1`, and from plug-in 0.100.0 a business can connect an `appt/1` integration under Partner integrations and the
plug-in uses it when answering customers; but this adapter is deployed and listed, but nothing here has run against
a real Calendly account: every test runs against a stand-in built from Calendly's published API v2 reference. See
[What is verified](#what-is-verified-and-what-is-not).

Calendly is scheduling software: a user publishes event types (a 30-minute consultation, a demo, a check-up) on a
scheduling page, and its availability, buffers and connected calendars decide the open times. Its API v2 is
documented at https://developer.calendly.com (index: https://developer.calendly.com/llms.txt; OpenAPI file:
https://developer.calendly.com/openapi/calendly-api.yaml).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/calendly.json`](listing/calendly.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/calendly` | Its Calendly event types as services, the real open times in the plug-in, appointments made in Calendly through its Scheduling API, event types with questions only the customer can answer on its own Calendly page; state and cancelling |

BizPlug runs this adapter at `https://adapters.bizplug.ai/calendly`. Its listing is published as `community/integrations/calendly.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes BizPlug's listing check (`integrations/integration-listing-check.ts`)
as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/appointments/calendly
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Calendly, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
```

`npm run demo` connects, reads the location and the services, reads four days of open times, gets a signed offer,
makes an appointment (and the same offer again: the same appointment), reads its state, cancels it; then sends a
service with a question only the customer can answer to the business's own Calendly page. Every request carries a
signature made with the development key, which the adapter checks as it will check BizPlug's.

Against a real Calendly, on your machine:

```bash
npm run dev                                         # the adapter, talking to api.calendly.com
npm run play -- access_token=<token>                # in another terminal: connect, services, a week of times, a quote
npm run play -- access_token=<token> --book attendee=you@example.com   # also books the first time, then cancels it
```

`--book` makes a real booking, and Calendly emails the invitee and the host: use an event type of your own and your
own address (`phone=` too when the event type asks a phone number).

## What a business needs

- A Calendly account whose user has at least one **active one-on-one event type that does not require payment**.
- A **personal access token** of that user. Calendly's rate-limit page names a limit for the Free plan (50 requests a
  minute per user) and for paid plans (500). Whether the Scheduling API
  (`POST /invitees`) is open on the Free plan is stated only in a Calendly community post, not in the API reference:
  to verify.

## Connecting a Calendly account

`connect.kind: "fields"`. The business creates a **personal access token** in Calendly (Profile menu > Developer >
Personal access tokens, or the Integrations page when Developer is not shown; Calendly shows it once) and pastes it.
The adapter checks it with `GET /users/me` (which also gives the name, the time zone and the scheduling page), reads
the event types, and seals the token with the settings into the connection token. Nothing is stored.

| Field | | |
| --- | --- | --- |
| `access_token` | required | Never leaves the sealed connection token. |
| `event_types` | optional | Slugs or uuids, separated by commas: only these are offered (a secret one too, when named). Empty: every active event type that is not secret. |
| `time_zone` | optional | Default the Calendly user's. The location's time zone and the local times in every answer. |

A personal access token is a JWT; Calendly does not document its length. The connection token may be at most 2,048
characters: the stand-in's token makes one of about 350, and a much longer real token could make one too long to
issue (connect then fails with a 400; to verify).

**OAuth is not built.** Calendly's documentation says personal access tokens are for internal or private
applications, and that a public application other Calendly users connect to should use OAuth. A listing that any
business can connect should therefore move to "Continue with Calendly" (an OAuth app registered with Calendly,
scopes `users:read`, `event_types:read`, `scheduled_events:read`, `scheduled_events:write`, and a refresh token kept
in a durable `kit.store`, through the kit's `redirect` connect as Hospitable uses it) before it goes live. The calls
below stay the same with an OAuth access token.

## How Calendly maps to appt/1

Every call sends `Authorization: Bearer <token>` to `https://api.calendly.com` ([`src/calendly.ts`](src/calendly.ts)).
Calendly names every resource by its full URI; the adapter's ids are the last part (the uuid).

**Services** (`GET /event_types?user=<uri>&active=true&count=100`, every page, read again when older than a minute):

| appt/1 | Calendly event type |
| --- | --- |
| `id`, `name`, `description` | the uuid of `uri`, `name`, `description_plain` |
| `duration_minutes` | `duration`. `duration_options` is not offered as `durations`: neither the available-times call nor `POST /invitees` takes a length, so only the default length can be booked |
| `price` | always `null`: Calendly gives no price for an event type that is not paid |
| left out | **`is_paid: true`** (Calendly: "Event types that require payment cannot be scheduled via the API."), `booking_method: "poll"` (meeting polls), `type: "AdhocEventType"` (one-off meetings), `active: false`, `deleted_at`, a duration that is not a whole number of minutes from 5 to 720, `secret` ones unless the business named them |
| `bookable_online: false` | `kind: "group"`: a group event has several invitees, and the API cancels a whole event, so cancelling one customer's place would cancel everyone's |
| `methods: ["partner_link"]` | an enabled, required custom question that is not a phone number (only the customer can answer it), or a location only the invitee can fill in (`ask_invitee` alone): the event type's `scheduling_url` |
| `methods: ["instant"]` | every other offered event type. Calendly has no "the host confirms" step: a booking is made at once |

**Location**: `GET /users/me` at connect: `name`, `timezone` (Calendly's own example writes `America/New York`; a
space is read as the underscore it stands for), `scheduling_url` as `booking_url`, the user's uuid as `id`. Calendly's
API gives no address, opening hours or currency for a user, so none are given.

**Availability** (`GET /event_type_available_times?event_type=<uri>&start_time=..&end_time=..`): the local days asked
for are sent as exact UTC instants (start of the first day to the end of the last, in the time zone of the answer: 23
or 25 hours on the nights clocks change), one call (Calendly allows up to 31 days, appt/1 asks at most 14).
Calendly refuses a `start_time` in the past, so a range that starts earlier starts a minute after now; a range that
has ended asks nothing. Each `start_time` (written with microseconds) is read again as an instant; `end` is the start
plus the event type's `duration`. Calendly applies the event type's availability, buffers, notice, limits and the
connected calendars; nothing is recomputed here. `staff` is not offered.

**Quote**: the open times of the day asked for and the next two (for alternatives); a signed offer when the start is
one of them, valid 10 minutes, `price: null`, `booking.methods` the service's.

**Appointment** (`POST /v1/appointment`):

| Method | Calendly |
| --- | --- |
| `instant` | `POST /invitees` with `event_type` (the URI), `start_time` (UTC, `Z`), `invitee` (`name`, `email`, `timezone` the customer's or the business's), `location` (the event type's first location the adapter can fill: a conferencing kind or `inbound_call` by its kind alone, `physical` or `custom` with its configured text, `outbound_call` with the customer's phone; none for round robin or no location, as Calendly asks), `questions_and_answers` (a required `phone_number` question with the customer's phone; the customer's note in the first enabled multi-line `text` question, when there is one: otherwise the note is not sent), and `tracking` with `utm_source: "bizplug"` and `utm_content` the offer's key. The answer is `confirmed` |
| `partner_link` | Nothing is sent to Calendly. A `/go` link (valid an hour, ends with the connection) forwards to the event type's `scheduling_url` with `month` and `date` of the offered day; the customer books there |

The customer's `language` has no field in `POST /invitees` and is not sent.

One offer makes one booking: the kit's `placeOnce` claims the offer first. Calendly's API has no idempotency key, so
the offer's key travels in the booking's `tracking.utm_content`. When Calendly's answer is lost (a timeout after it
made the booking), the claim is kept two minutes; the retry after that first lists the user's events with that
invitee email around that start (`GET /scheduled_events?user=&invitee_email=&min_start_time=&max_start_time=`), reads
their invitees (`GET /scheduled_events/{uuid}/invitees?email=`), and answers the one whose `tracking` carries the
offer's key instead of booking again. A refusal (400) answers `409 unavailable` when the time is no longer open, else
`400` with Calendly's documented message ("Required Questions and Answers cannot be blank." and the others); a 403
answers 400 (the plan or the token's permissions). Either way nothing was made.

**State** (`GET /scheduled_events/{uuid}` and `GET /scheduled_events/{uuid}/invitees/{invitee_uuid}`; the appointment
id is both uuids, tagged for the connection):

| appt/1 state | Calendly |
| --- | --- |
| `confirmed` | event `active`, not ended |
| `completed` | event `active`, ended (derived: Calendly does not mark visits done) |
| `no_show` | the invitee has a `no_show` |
| `rescheduled` | the invitee `canceled` with `rescheduled: true` and a `new_invitee` (the customer moved it on Calendly's own reschedule page); `rescheduled_to` is the new booking's id |
| `cancelled` | event or invitee `canceled`, or no longer found |

`requested` and `declined` never occur: Calendly books at once.

**Cancel**: `POST /scheduled_events/{uuid}/cancellation` with a reason. Already cancelled answers `cancelled` without
calling (and Calendly's "Event is already canceled" reads the same); started or past, moved, or refused by Calendly
("Event in the past", "You are not allowed to cancel this event") answers `409`.

**No reschedule.** Calendly's API has no call that moves a booking: the invitee's `reschedule_url` is a page. The
capability is left out; an appointment the customer moved on that page reads `rescheduled` (above).

## What is verified, and what is not

**Read in Calendly's official docs** (the API reference and its OpenAPI file, the authentication, rate-limit and
"schedule events with AI agents" guides, December 2026): Bearer authentication with a personal access token or OAuth;
`GET /users/me` and its fields; `GET /event_types` (`user`, `active`, `count`, `page_token`; `is_paid`,
`booking_method`, `kind`, `pooling_type`, `type`, `secret`, `duration`, `duration_options`, `custom_questions` with
`name`, `type`, `position`, `enabled`, `required`, `locations` with `kind` and `location`, `scheduling_url`,
`deleted_at`); `GET /event_type_available_times` (all three parameters required, start not in the past, at most 31
days, `status`, `invitees_remaining`, `start_time`, `scheduling_url`); `POST /invitees` (body, required fields, the
location kinds and when to omit a location, `questions_and_answers` matched on the exact question, `tracking`, the 201
answer, and its four documented 400 messages including the paid-event-type refusal); `GET /scheduled_events` filters;
an event and an invitee (`status` `active`/`canceled`, `rescheduled`, `new_invitee`, `no_show`, `tracking`); the
cancellation call and its 403 messages; the rate limits (50 a minute per user on Free, 500 on paid plans); that
personal access tokens are for internal applications and OAuth for public ones.

**Not documented by Calendly, chosen here:** what `POST /invitees` answers for a time taken since the offer (the
stand-in answers the generic 400 "The supplied parameters are invalid."; the adapter decides 409 only after the open
times say the time is gone).

**Built and tested here against a stand-in only.** The stand-in ([`test/helpers.ts`](test/helpers.ts)) answers with
the documented shapes and messages and computes open times from a weekly schedule (with the clocks changing in the
tests' week); it is not Calendly.

### To verify against a real Calendly account

1. That a personal access token of a Free-plan user can call `POST /invitees` (the community post says so; the
   reference does not), and what a plan without it answers (read here as a 403: 400 to BizPlug).
2. The length of a real personal access token, and that the sealed connection token stays under 2,048 characters.
3. That `POST /invitees` keeps `tracking.utm_source` and `utm_content` as sent, and that `GET .../invitees?email=`
   returns them, so a lost answer is found.
4. That `min_start_time` and `max_start_time` include an event starting exactly at the requested time.
5. What `POST /invitees` answers for a time taken since the offer (status and message).
6. That `location` with the first configured kind is accepted for an event type with several locations, and that
   `physical` and `custom` take the configured text as `location.location`.
7. That the customer's note in a non-required multi-line question is accepted, and whether the phone question added
   by Calendly's "text reminders" setting appears in `custom_questions` (else `invitee.text_reminder_number` may be
   required: such an event type may then refuse the booking).
8. That `scheduling_url?month=YYYY-MM&date=YYYY-MM-DD` opens the event type's page at that day.
9. That an invitee who reschedules on Calendly's page leaves the old invitee `canceled` with `rescheduled: true` and
   `new_invitee`, as the reference describes.
10. Cancelling as the host through the API: that Calendly emails the invitee, and what it answers for an event type of
    a team the token's user does not own.
11. That `is_paid` is `true` for every event type that requires payment (Stripe and PayPal).

## Limits and not built

- **Paid event types** are not offered at all: Calendly's API refuses to book them, and no price is known.
- **No prices, images, hours, address or currency**: Calendly's API gives none for these event types.
- **One length per service**: `duration_options` cannot be chosen through the API.
- **Rescheduling** through BizPlug: Calendly's API cannot move a booking.
- **Group events** are listed, not booked. **Meeting polls**, **one-off meetings** and **routing forms** are left out.
- **Staff**: team event types (round robin, collective) are booked as Calendly assigns them; choosing a host is not
  offered. Only the token's user's own event types are read (`user=`), not the organization's.
- **Questions of the business's own** that are required: sent to the booking page instead (appt/1 open point).
- **OAuth** (see Connecting) and webhooks (BizPlug reads the state when asked).

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `CALENDLY_API_BASE` | default `https://api.calendly.com` | Calendly's API. Every business's token is sent here: https only (http on localhost in development mode). |

`node src/server.ts` runs the adapter alone; `../../server.mts` (and the [Dockerfile](../../Dockerfile)) serves it
with the others under `/calendly`.
