# Open Dental adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed but not started or listed.** BizPlug's listing check knows [`appt/1`](../../kit/contracts/appt-1.md),
and a business can connect an `appt/1` integration under Partner integrations in the BizPlug portal (plug-in 0.100.0),
which the plug-in then uses when answering customers. This adapter is deployed but not started or listed, and nothing here has run against a real
Open Dental database: every test runs
against a stand-in built from Open Dental's published API documentation. See
[What is verified](#what-is-verified-and-what-is-not).

[Open Dental](https://www.opendental.com) is practice management software for dental offices: the schedule
(appointments in operatories, for providers), patients, charting, billing and insurance. It runs on the practice's own
server; its REST API ([specification](https://www.opendental.com/site/apispecification.html)) reaches that database
either through Open Dental's hosted web service ("Remote" mode, `https://api.opendental.com/api/v1`, through the
practice's eConnector) or on the practice's own network. This adapter uses Remote mode. It is for dental practices.

| Listing | Contract | Answers at | What a practice gets |
| --- | --- | --- | --- |
| [`listing/opendental.json`](listing/opendental.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/opendental` | Its appointment types as services, its providers as staff, real open times from its schedule, appointments made on its Open Dental schedule (for the practice to confirm, or confirmed at once), state, moving and cancelling |

BizPlug has deployed this adapter at `https://adapters.bizplug.ai/opendental`, but it is not started until BizPlug has
its own Open Dental developer key (`OPENDENTAL_DEVELOPER_KEY`). The listing still waits in `listing/` until the adapter
has been tested on a real Open Dental database; a separate pull request then publishes it as
`community/integrations/opendental.json`. It passes the listing check as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/dental/opendental
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Open Dental, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
```

Against Open Dental (its hosted test database, or a practice that agreed), on your machine:

```bash
OPENDENTAL_DEVELOPER_KEY=... npm run dev
npm run play -- customer_key=... time_zone=America/Chicago            # connect, services, staff, a week of times, a quote
npm run play -- customer_key=... time_zone=... --book attendee=you@example.com   # also books the first time, then cancels it
```

`--book` makes a real appointment, and a real patient when the name and email are new: use Open Dental's test
database. Open Dental publishes a developer/customer key pair for that database on its
[API Developer Setup](https://www.opendental.com/site/apisetup.html) page.

## What a practice needs

- Open Dental with the API enabled and the **eConnector** running (Remote mode goes through it).
- A **customer key** for this adapter: Open Dental's API uses two keys. The **developer key** belongs to whoever runs
  the adapter (from Open Dental's API Developer Portal, after a request to Open Dental). The developer generates one
  **customer key** per practice in that portal and gives it to the practice, which adds it in Open Dental under
  **Setup > Advanced Setup > API** (accepting the licence agreement there) and checks **Enabled**. Open Dental says a
  key can take up to 15 minutes to take effect. Open Dental's API Permissions page lists the API's pricing tiers;
  they are not repeated here.
- **Appointment types** with a time pattern in Open Dental: these are what customers book.
  A practice without them has nothing to offer here.
- Provider schedules in Open Dental, so that `Appointments GET Slots` finds open time.

## Connecting

`connect.kind: "fields"`. The adapter checks the key with `GET /preferences?PrefName=PracticeTitle` (which also gives
the practice's name), reads the appointment types (and the providers or confirmation statuses when a field names
them), and seals the settings into the connection token. Nothing is stored.

| Field | | |
| --- | --- | --- |
| `customer_key` | required | Never leaves the sealed connection token. |
| `time_zone` | required | IANA, such as `America/Chicago`. Open Dental's date-times carry no zone; they are read as the practice's local time. |
| `booking` | optional | `request` (default): appointments go on the schedule for the practice to confirm (`host_confirms`). `instant`: they count as confirmed at once. |
| `confirmed_status` | optional | The name of the practice's appointment confirmation status (Definitions, category 2) that means "confirmed", such as `Appointment Confirmed`. With it, a requested appointment reads `confirmed` once the practice sets that status. |
| `appointment_types` | optional | AppointmentTypeNums, separated by commas. Empty: every visible type with a time pattern. |
| `providers` | optional | ProvNums, separated by commas. Empty: every active, visible provider who is a person. |

## How Open Dental maps to appt/1

Every call sends `Authorization: ODFHIR {DeveloperKey}/{CustomerKey}` and `Content-Type: application/json`
([`src/opendental.ts`](src/opendental.ts)).

**Services** (`GET /appointmenttypes`, kept 10 minutes): `id` the `AppointmentTypeNum`, `name` the
`AppointmentTypeName`, `duration_minutes` the `Pattern`'s length times 5 (one character per 5 minutes, as the
Appointments POST page says of `Pattern`). Hidden types (`IsHidden`) and types without a pattern are not offered.
`price` is always `null`: Open Dental prices procedures through fee schedules and insurance, not appointment types, so
there is no exact price to state.

**Staff** (`GET /providers`, kept 10 minutes): providers not `IsHidden`, not `IsNotPerson`, `ProvStatus` `Active`;
`name` the `PreferredName`, else first and last name.

**Location**: the practice's `PracticeTitle`, the time zone the practice gave, the booking method. No hours or address
(the adapter asks Open Dental as little as it can: see the rate limit below).

**Availability** (`GET /appointments/Slots?dateStart=..&dateEnd=..&lengthMinutes=..[&ProvNum=..]`): Open Dental
answers open periods (`DateTimeStart`, `DateTimeEnd`, `ProvNum`, `OpNum`) at least the appointment's length long. The
adapter cuts each period into start times one appointment apart, from the start of the period, and reads each local
time as an instant in the practice's zone (a time the clocks skip is dropped; days are 23 or 25 hours on the nights
the clocks change). Without `staff`, Open Dental searches its default provider (the practice's default provider);
with `staff`, that provider. `staff_ids` says whose time it is.

**Quote**: the slots of the day asked for and the next (for alternatives); a signed offer when the start is one of
them, valid 10 minutes, `price: null`, `booking.methods` the connection's one method.

**Appointment** (`POST /v1/appointment`, `host_confirms` or `instant` by the connection):

1. The time is read again with `GET /appointments/Slots`: Open Dental's documentation does not say it refuses an
   appointment over another one, so a time taken since the quote answers `409 unavailable` and nothing is made.
2. The patient: `GET /patients?LName=..&FName=..&Email=..`, and one patient whose last name, first names and email
   all match exactly (case aside) is used. Otherwise `POST /patients` adds one (`LName` the last word of the name,
   `FName` the rest; one word is both; `Email`, `WirelessPhone`), and the appointment is marked `IsNewPatient`.
3. `POST /appointments` with `PatNum`, `Op` and `ProvNum` from the slot, `AptDateTime` (local), `AppointmentTypeNum`
   (Open Dental takes the pattern from it) and a `Note`: "Booked online through BizPlug (ref ...)", the phone for an
   existing patient, and the customer's note. The appointment is `Scheduled`, with Open Dental's default confirmation
   status: it holds the time on the schedule, and the practice confirms it there.

One offer makes one appointment (the kit's `placeOnce`). When Open Dental's answer is lost, the retry looks for the
patient's appointments that day (`GET /appointments?PatNum=..&date=..`) and answers the one whose note carries the
offer's key instead of booking again.

**State** (`GET /appointments/{AptNum}`; the appointment id is the AptNum, tagged for the connection):

| appt/1 state | Open Dental |
| --- | --- |
| `requested` | `AptStatus` `Scheduled`, with `booking: request`, unless `Confirmed` is the `confirmed_status` |
| `confirmed` | `Scheduled` with `booking: instant`, or with `Confirmed` the `confirmed_status` |
| `completed` | `Complete` |
| `cancelled` | `Broken`, `UnschedList`, `Planned`, `PtNote`, `PtNoteCompleted`, or no longer found |

`declined`, `no_show` and `rescheduled` are not told apart: a practice that declines a request breaks or deletes it
(`cancelled`); a missed appointment is also `Broken`; a move keeps the AptNum.

**Cancel**: `PUT /appointments/{AptNum}/Break` with `sendToUnscheduledList: "false"` (it stays on the schedule as
broken, which the docs name the use for cancellations; no `breakType`, which needs a practice preference). Already
off the schedule answers `cancelled` without calling; started, passed or `Complete`, or refused by Open Dental, `409`.

**Reschedule** (capability `reschedule`): a new offer for the same appointment type; the time read again with Slots;
then `PUT /appointments/{AptNum}` with `AptDateTime`, `Op` and `ProvNum`. The AptNum, and so the id, stays the same.

**Rate limit.** Open Dental throttles per customer key: one request a second for a developer with any permission
beyond read-only, one per five seconds for read-only; past that it answers 429 with `Retry-After` (answered here as
`503` with `Retry-After`). Appointment types and providers are therefore kept 10 minutes per connection, an
availability or quote call is one Open Dental call, and an appointment three or four (Slots, patient lookup, perhaps a
new patient, the appointment). The adapter needs a developer key with write permissions.

## What is verified, and what is not

**Read in Open Dental's official docs** (December 2026): the Remote base URL and the 1 s / 5 s throttle with 429 and
`Retry-After`, 100 items per list, `yyyy-MM-dd HH:mm:ss`, the `Content-Type` requirement, 400 for an eConnector that
is not running, 504 after 60 s (API Implementation); the `ODFHIR {DeveloperKey}/{CustomerKey}` header, the Developer
Portal, customer keys per practice, Setup > Advanced Setup > API and the 15-minute delay (API Developer Setup);
Appointments GET single and multiple (`PatNum`, `date` filters), GET Slots (parameters and `DateTimeStart`,
`DateTimeEnd`, `ProvNum`, `OpNum`; default provider; full appointment length), POST (required `PatNum`, `Op`,
`AptDateTime`; `ProvNum`, `Note`, `IsNewPatient`, `AppointmentTypeNum`; `Pattern` in 5-minute characters; `AptStatus`
default `Scheduled`; `Confirmed` a Definitions category 2 DefNum), PUT, PUT Break (`sendToUnscheduledList`,
`breakType`) and the `AptStatus` values; AppointmentTypes GET (`AppointmentTypeNum`, `AppointmentTypeName`,
`IsHidden`, `Pattern`); Providers GET (fields as used); Definitions GET (`Category`); Patients GET multiple
(`LName`, `FName`, `Email`, `hideInactive`) and POST (only `LName` and `FName` required); Preferences GET
(`PrefName`).

**Not found in the docs, assumed and marked here (to verify):**

1. That date-times are the practice's local time (no page states a zone). The adapter asks the practice for its zone.
2. That `PracticeTitle` is the preference holding the practice's name (the Preferences page names no practice
   preferences; the name comes from Open Dental's database schema as commonly known).
3. The shape of a customer key (read as 8 to 64 letters and digits) and of a developer key.
4. That `POST /appointments` answers the new appointment object (the specification says POST "typically" returns it),
   and that `PUT` answers 200 (the adapter reads the appointment again after a PUT rather than trust its body).
5. That `POST /appointments` does not refuse an overlapping time (the adapter assumes it does not, and checks Slots
   first; a race between that check and the POST can still double-book, as two front-desk users could).
6. What `POST /patients` does with a likely duplicate: the docs say new patients are "compared against existing
   patient information" but not whether a match is refused. The adapter's exact name-and-email lookup avoids most.
7. Whether Slots honours the appointment type's blockouts (`BlockoutTypes`); the parameters do not take a type.
8. How Slots behaves with clinics enabled (it takes no `ClinicNum`): practices with several clinics are not
   supported by this draft.
9. That `PUT /appointments/{AptNum}/Break` without `breakType` works when the broken-appointment procedure preference
   is `None`.
10. The error body format (read here only by status code; its text is never passed on).
11. Countries: Open Dental's API pages do not say where Open Dental is sold. It is US software (Oregon), with users in
    Canada and elsewhere; that is general knowledge, not from the API docs.

**Built and tested here against a stand-in only** ([`test/helpers.ts`](test/helpers.ts)): it answers with the
documented field names and string booleans, computes open periods from each provider's weekly hours and the scheduled
appointments (with the clocks changing in the tests' week), refuses a wrong `ODFHIR` header (401) and a missing
`Content-Type`; it is not Open Dental.

### Verify against a real account (Open Dental's test database first)

1. `GET /appointments/Slots` with `dateStart`, `dateEnd`, `lengthMinutes` and `ProvNum`: that `DateTimeStart` and
   `DateTimeEnd` are local and bound an open period (not one slot each), and how long periods are split.
2. `POST /appointments` with `AppointmentTypeNum` and no `Pattern`: the pattern taken from the type; the answer's
   body; what a taken time answers.
3. `GET /patients?LName=&FName=&Email=`: that `Email` filters exactly; `POST /patients` for a duplicate.
4. `PracticeTitle` through `GET /preferences?PrefName=PracticeTitle`.
5. `PUT /appointments/{AptNum}/Break` with only `sendToUnscheduledList: "false"`.
6. `PUT /appointments/{AptNum}` moving `AptDateTime` and `Op`: the AptNum kept.
7. The 429 throttle under BizPlug's pattern (one call per availability or quote; three or four per appointment).
8. A practice with clinics enabled, and one whose eConnector is off (400 at connect, read as "is its eConnector running?").
9. The confirmation status names a real practice uses, for `confirmed_status`.

## Not built

- **Prices**: none stated (see Services).
- **Clinics** (several locations under one customer key) and choosing an operatory.
- **Web Sched** (`GET SlotsWebSched`, `POST WebSched`): needs Open Dental's Web Sched eService; the general Slots and
  POST are used instead.
- **Planned appointments** and the ASAP list: a planned appointment has no time, so it cannot answer a chosen slot.
- **Insurance, birth date and other intake questions**: the practice asks them when it confirms.
- **Durations** other than the type's pattern.
- **Webhooks**: BizPlug reads the state when asked.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `OPENDENTAL_DEVELOPER_KEY` | required | The developer key from Open Dental's API Developer Portal. Unset, the adapter does not start. |
| `OPENDENTAL_API_BASE` | default `https://api.opendental.com/api/v1` | Every practice's customer key is sent here: https only (http on localhost in development mode). |

`node src/server.ts` runs the adapter alone; `../../server.mts` (and the [Dockerfile](../../Dockerfile)) serves it with
the other adapters under `/opendental`, and skips it with a log line while `OPENDENTAL_DEVELOPER_KEY` is not set.
