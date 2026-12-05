# Cal.com adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** This is the first appointment adapter,
built to prove the [`appt/1`](../../kit/contracts/appt-1.md) DRAFT contract and the [kit](../../kit/README.md) against
a real scheduling system's documented API. BizPlug's listing check accepts `appt/1`, and from plug-in 0.100.0 a
business can connect an `appt/1` integration under Partner integrations and the plug-in uses it when answering
customers; but this adapter is deployed and listed, but nothing here has run against a real Cal.com account: every
test runs against a stand-in built from Cal.com's published API v2 reference. See [What is
verified](#what-is-verified-and-what-is-not).

[Cal.com](https://cal.com) is scheduling software: a business publishes event types (a 45-minute check-up, a
discovery call, a haircut) on booking pages, with its hours, buffers and calendars deciding the open times. It serves
every industry BizPlug's appointment engine covers, from dental practices and salons to law firms, tutors and
software demos. Its API v2 is documented at https://cal.com/docs/api-reference/v2 (index:
https://cal.com/docs/llms.txt).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/calcom.json`](listing/calcom.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/calcom` | Its Cal.com event types as services, the real open times in the plug-in, appointments made in Cal.com (confirmed at once, or for the business to confirm), paid ones on its own Cal.com page; state, moving and cancelling |

**The industry folder.** Appointment adapters live in `community/integrations/appointments/<id>`, whatever the
industry that uses them: one Cal.com, Calendly or practice-system adapter serves dentists and tutors alike, as
BizPlug's one appointment engine does. Future `appt/1` adapters go beside this one.

**Why the listing is in `listing/` and not `community/integrations/calcom.json`.** The listing check
(`integrations/integration-listing-check.ts`, a copy of BizPlug's) knows `appt/1` (spans `slots`; capabilities
`location`, `services`, `staff`, `availability`, `quote`, `book`, `reschedule`; `places: "book"`; `instant` among the
checkout values), and this listing passes it as it is. BizPlug runs this adapter at
`https://adapters.bizplug.ai/calcom`. Its listing is published as `community/integrations/calcom.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/appointments/calcom
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Cal.com, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
```

`npm run demo` connects, reads the location and the services, reads four days of open times, gets a signed offer,
makes an appointment (and the same offer again: the same appointment), reads its state, moves it, cancels it; then
makes a request the business confirms, and sends a paid service to the business's own Cal.com page. Every request
carries a signature made with the development key, which the adapter checks as it will check BizPlug's.

Against a real Cal.com, on your machine:

```bash
npm run dev                                       # the adapter, talking to api.cal.com (or CALCOM_API_BASE)
npm run play -- api_key=cal_live_...              # in another terminal: connect, services, a week of times, a quote
npm run play -- api_key=cal_live_... --book attendee=you@example.com   # also books the first time, then cancels it
```

`--book` makes a real booking (and Cal.com emails the attendee and the host); use an event type of your own and your
own address. Use a test-mode key (`cal_...`) where you have one.

### Against a local, self-hosted Cal.com

Cal.com's code is open source: its community edition is [Cal.diy](https://github.com/calcom/cal.diy) (MIT; Cal.com
says it is for self-hosting at your own risk, not for production). To test without a cal.com account:

1. Run the web app: `docker compose up -d` in a clone of cal.diy (its README: "Running Cal.diy with Docker Compose";
   image `calcom/cal.diy`), or `yarn dx` from source, which also seeds test users. Sign in at http://localhost:3000,
   set your hours and a few event types (one that requires confirmation, one with several durations), and create an
   API key under Settings > Security.
2. Run API v2 from the same source: `apps/api/v2` (its README: copy `.env.example` to `.env`, keep `NEXTAUTH_SECRET`
   equal to the web app's, `yarn dev`). It listens on `API_PORT`, 5555 in the example file, under `/v2`.
3. Run this adapter against it: `CALCOM_API_BASE=http://localhost:5555/v2 npm run dev` (http is allowed only on
   localhost, and only in development mode), then `npm run play -- api_key=<that key> --book attendee=you@example.com`.

The community edition may be behind cal.com in API v2 versions (the `cal-api-version` values below): a 404 or an
older answer shape there is a version the local build does not have yet. Docker was not running where this adapter
was written, so this path is documented from Cal.diy's own READMEs and has not been run.

## Connecting a Cal.com account

`connect.kind: "fields"`. The business creates an **API key** in Cal.com (Settings > Security; a live key starts
`cal_live_`, a test-mode key `cal_`) and pastes it. The adapter checks it with `GET /v2/me` (which also gives the
name and time zone), reads the event types, and seals the key with the settings into the connection token. Nothing
is stored.

| Field | | |
| --- | --- | --- |
| `api_key` | required | Never leaves the sealed connection token. |
| `event_types` | optional | Ids or slugs, separated by commas: only these are offered. Empty: every event type that is not hidden. |
| `time_zone` | optional | Default the Cal.com profile's. The location's time zone and the local times in every answer. |

Why an API key and not "Continue with Cal.com" (OAuth): Cal.com's own documentation recommends OAuth for
integrations, but an OAuth client must be requested from and approved by Cal.com first, while any account can make
an API key at once. A business connects in a minute, and the adapter stays the same: the kit's `redirect` connect
flow (as Hospitable uses) is the path to OAuth once a client exists (open question below). Cal.com's deprecated
"Platform" OAuth clients (`x-cal-client-id`) are not used.

## How Cal.com maps to appt/1

Every call sends `Authorization: Bearer <key>` and the `cal-api-version` its reference page requires
([`src/calcom.ts`](src/calcom.ts) `VERSIONS`): event types `2026-06-12`, slots `2024-09-04`, schedules `2024-06-11`,
a booking (create, get, cancel, reschedule) `2026-02-25`, the bookings list `2026-05-01`; `/v2/me` takes none.
Without the header an endpoint answers in an older shape, so it is never left out.

**Services** (`GET /v2/event-types`, read again when older than a minute):

| appt/1 | Cal.com event type |
| --- | --- |
| `id`, `name`, `description` | `id`, `title`, `description` (plain text, tags removed) |
| `duration_minutes`, `durations` | `lengthInMinutes`, `lengthInMinutesOptions` |
| `price`, `currency` | `price` and `currency` of a paid event type (a payment app's price, kept in the smallest currency unit), as minor units only where exact; **`null` when the event type is not paid**: Cal.com says nothing about what a visit costs without a payment app, so the adapter never claims "free" |
| `bookable_online: false` | seats (`seats`, `seatsPerTimeSlot`), recurring (`recurrence`), `bookingRequiresAuthentication`, `requiresBookerEmailVerification` |
| `methods` | `partner_link` for a paid event type (Cal.com takes the payment on its page) and for one with a required question of the business's own (`bookingFields` with `field: "custom"`, `required`); else `confirmationPolicy`: none or disabled `instant`, `type: "always"` `host_confirms`, `type: "time"` both (confirmation below the notice threshold) |
| not offered | `hidden` event types, and the ones the business did not choose |

**Location**: `GET /v2/me` (name, time zone) and `GET /v2/schedules/default` (weekly `availability` as `hours`, when
the schedule's time zone is the business's; one-off `overrides` are not hours), `booking_url` the event types' page
without the event type, `lead_minutes` when every event type has the same `minimumBookingNotice`.

**Availability** (`GET /v2/slots?eventTypeId=..&start=..&end=..&timeZone=..&format=range[&duration=..]`): the local
days asked for are sent as exact UTC instants (start of the first day to the end of the last, in the time zone of the
answer: 23 or 25 hours on the nights clocks change). Cal.com groups the answer by date and writes each start with an
offset (`2027-03-29T09:00:00.000+02:00`); the adapter reads every start again as an instant and gives its UTC time
and its local date and time itself, so a date key in another zone cannot shift a day. Cal.com applies the event
type's hours, buffers, minimum notice, booking window, limits and the connected calendars; nothing is recomputed
here. `staff` is not offered: a personal API key sees its own event types (team and round-robin hosts are an open
question).

**Quote**: the slots of the day asked for and the next two (for alternatives); a signed offer when the start is one
of them, valid 10 minutes. `booking.methods` is decided for that time (`confirmationPolicy.type: "time"` asks the
business to confirm a time inside the notice threshold). The price is signed only for the default length: Cal.com
can price each length on its own, and the event type's `price` is one number.

**Appointment** (`POST /v1/appointment`):

| Method | Cal.com |
| --- | --- |
| `instant`, `host_confirms` | `POST /v2/bookings` with `start`, `eventTypeId`, `lengthInMinutes` (another length), `attendee` (`name`, `email`, `timeZone` the customer's or the business's, `phoneNumber`, `language` when Cal.com knows it), `bookingFieldsResponses.notes` (the customer's note) and `metadata.bizplug_offer` (the offer's key). Cal.com answers `accepted` (`confirmed`) or `pending` (`requested`) by the event type's policy; the adapter answers what Cal.com made |
| `partner_link` | Nothing is sent to Cal.com. A `/go` link (valid an hour, ends with the connection) forwards to the event type's page with `month`, `date` and `slot` of the offered time; the customer books and pays there |

One offer makes one booking: the kit's `placeOnce` claims the offer first. When Cal.com's answer is lost (a timeout
after it made the booking), the claim is kept two minutes; the retry after that first looks for a booking of that
event type, attendee and time whose `metadata.bizplug_offer` is the offer's key (`GET /v2/bookings`), and answers it
instead of booking again. A refusal of the booking (400) answers `409 unavailable` when the time is no longer open,
else `400`; either way nothing was made and the offer may be tried again.

**State** (`GET /v2/bookings/{uid}`; the appointment id is the uid, tagged for the connection):

| appt/1 state | Cal.com booking |
| --- | --- |
| `requested` | `pending` |
| `confirmed` | `accepted` (or `awaiting_host`), not ended |
| `completed` | `accepted`, ended (derived: Cal.com does not mark visits done) |
| `no_show` | ended, every attendee `absent` |
| `declined` | `rejected` |
| `rescheduled` | `cancelled` with `rescheduledToUid` (`rescheduled_to` is the new booking's id) |
| `cancelled` | `cancelled`, or no longer found |

**Cancel**: `POST /v2/bookings/{uid}/cancel` with a reason; already cancelled or declined answers `cancelled`
without calling; started or past, or refused by Cal.com (an event type that disables cancelling), `409`.

**Reschedule** (capability `reschedule`): a new offer for the same event type, then
`POST /v2/bookings/{uid}/reschedule` with `start`. Cal.com makes a new booking with a new uid (the new `id`) and
cancels the old one with `rescheduledToUid`; for an event type that requires confirmation the moved booking is
pending again (no `rescheduledBy` is sent, so the host confirms). One offer moves it once; a lost answer is found
through the old booking's `rescheduledToUid`.

## What is verified, and what is not

**Read in Cal.com's official docs** (the OpenAPI block of each API v2 reference page, December 2026): API keys
(`cal_live_` / `cal_` prefixes, Bearer header, 120 requests a minute); the `cal-api-version` of each endpoint used;
`GET /v2/me`; the event type output (`lengthInMinutes`, `lengthInMinutesOptions`, `price`, `currency`, `hidden`,
`confirmationPolicy` with `always`/`time` and `noticeThreshold`, `seats`, `recurrence`,
`bookingRequiresAuthentication`, `requiresBookerEmailVerification`, `bookingUrl`, `bookingFields` with `field`,
`slug`, `required`, `hidden`; hidden event types only for one's own list); `GET /v2/schedules/default`; `GET /v2/slots`
(UTC `start`/`end`, `timeZone`, `format=range`, `duration`; answers keyed by date with offset times); the booking
input (`start` in UTC, `eventTypeId`, `attendee` with required `name` and `timeZone`, `phoneNumber`, the `language`
list, `metadata` up to 50 string keys, `lengthInMinutes`, `bookingFieldsResponses`) and output (`uid`, `status`
`accepted`/`pending`/`cancelled`/`rejected`/`awaiting_host`, `rescheduledToUid`, `attendees[].absent`, `metadata`);
the bookings list filters (`eventTypeId`, `attendeeEmail`, `afterStart`, `beforeEnd`) and its cursor pagination;
cancel and reschedule inputs. The booking page's `month`, `date` and `slot` parameters are named on the "Booking link
date range" feature page.

**Read in Cal.com's source, not its API docs**: a payment app keeps the price in the smallest currency unit
(`convertToSmallestCurrencyUnit` in the Stripe app's settings).

**Built and tested here against a stand-in only.** The stand-in ([`test/helpers.ts`](test/helpers.ts)) answers with
the documented shapes, computes open times from a weekly schedule (with the clocks changing in the tests' week), and
refuses a call without the right `cal-api-version`; it is not Cal.com.

### To verify against a real Cal.com account

1. `GET /v2/event-types` with only the API key: that it lists the key's own event types (hidden ones included), and
   not an error that asks for `username`.
2. That `price` in the event type output is in the smallest currency unit (25000 for 250.00 EUR) and `currency` is
   lowercase or uppercase (both are read); what `price` is for an event type priced per duration, and for "Pay at
   location".
3. `confirmationPolicy.type: "time"`: that confirmation is required for bookings made with **less** notice than the
   threshold (as the booking page settings read), not more.
4. That `POST /v2/bookings` with an API key creates a booking for a paid event type at all (it is never sent here;
   such types use `partner_link`), and what Cal.com answers for a taken time (400 with which code; read here as "no
   longer open" only after the slots say so).
5. That the system `notes` field is filled by `bookingFieldsResponses.notes`, and whether `attendee.phoneNumber` is
   enough when the phone question is required.
6. That a booking's `metadata` is returned by `GET /v2/bookings` (list) as by the single booking, so a lost answer is
   found.
7. That cancelling an event type with `disableCancelling` answers a 4xx (read as `409`).
8. That a reschedule keeps the booking's `metadata`, and whether `rescheduledToUid` is set on the old booking at once.
9. The booking page's `slot` parameter format (sent as a UTC time, `2027-03-29T07:00:00Z`), and `duration`.
10. Team event types: whether a personal key's list includes them, and how round robin would be offered as staff.
11. Rate limits under load (120 a minute per key: one availability call is one Cal.com call).

## Not built

- **Staff** (`GET /v1/staff`): team, collective and round-robin event types and choosing a host.
- **Seats** (group classes): a seated booking is cancelled by seat (`seatUid`); listed as not bookable online.
- **Recurring** event types and **instant meetings** (`isInstantEvent`).
- **Questions of the business's own**: sent to the booking page instead (appt/1 open point).
- **OAuth** ("Continue with Cal.com") and webhooks (BizPlug reads the state when asked).
- **Locations the attendee chooses** (`attendeeAddress`, `attendeePhone`): no `location` is sent, so Cal.com uses
  the event type's default. An event type whose only location asks the attendee may refuse the booking (to verify).

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `CALCOM_API_BASE` | default `https://api.cal.com/v2` | Cal.com's API v2. Every business's API key is sent here: https only (http on localhost in development mode). A deployment for a self-hosted Cal.com sets its own; one deployment serves one Cal.com. |

`node src/server.ts` runs the adapter alone; `../../server.mts` (and the [Dockerfile](../../Dockerfile)) runs it with
the others under `/calcom`.
