# Mindbody adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed but not started or listed, so not connectable yet.** An appointment adapter for
[Mindbody](https://www.mindbodyonline.com), built against the [`appt/1`](../../kit/contracts/appt-1.md) DRAFT contract
and the [kit](../../kit/README.md). BizPlug's listing check accepts `appt/1`, and from plug-in 0.100.0 a business can
connect an `appt/1` integration under Partner integrations and the plug-in uses it when answering customers; but this
adapter, though deployed, is not started or listed, and nothing here has run against a real Mindbody site: every test runs against a
stand-in built from Mindbody's published Public API v6. See [What is verified](#what-is-verified-and-what-is-not).

**Live use needs Mindbody's approval.** Mindbody gives an API key to a *developer account*. That account works
against Mindbody's free sandbox site (site id `-99`) at once; to reach a real business, Mindbody must first approve
the developer account for live access ("request to go live" in the developer portal), and then **each business
(site) activates the integration** with an activation code or link the developer gets from
`GET /site/activationcode` and sends to the site owner. Until both have happened, Mindbody refuses calls for that
site (the adapter answers that the login or the site's access was refused).

[Mindbody](https://www.mindbodyonline.com) is business software for wellness, beauty and fitness: med spas, salons,
massage and day spas, yoga and pilates studios, gyms, physiotherapy and chiropractic clinics. Its Public API v6 is
documented at https://developers.mindbodyonline.com/PublicDocumentation/V6. This adapter covers its **appointments**
(a facial, a massage, a consultation with one staff member), not its classes.

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/mindbody.json`](listing/mindbody.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/mindbody` | Its appointment session types bookable online as services, its appointment staff, the real open times, appointments made in Mindbody (booked at once, or as requests it accepts in Mindbody); state, moving and cancelling |

**The industry folder.** This adapter lives in `community/integrations/wellness/` with the other wellness, beauty and
fitness systems; it implements the same `appt/1` contract as [Cal.com](../../appointments/calcom/README.md). BizPlug has
deployed this adapter at `https://adapters.bizplug.ai/mindbody`, but it is not started until BizPlug has its own
Mindbody API key (`MINDBODY_API_KEY`). The listing still waits in `listing/` until the adapter has been tested on a real
Mindbody site; a separate pull request then publishes it as `community/integrations/mindbody.json`. It passes BizPlug's
listing check (`integrations/integration-listing-check.ts`) as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/wellness/mindbody
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Mindbody, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
```

`npm run demo` connects, reads the location, the services and the staff, reads four days of open times, gets a
signed offer, makes an appointment (and the same offer again: the same appointment), reads its state, moves it and
cancels it. With `-- --keep` it keeps serving; BizPlug's conformance test then runs against it:

```bash
npm run demo -- --keep     # prints its address
node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract appt/1 --dev --insecure-local \
  --field site_id=-99 --field username=frontdesk --field password=stand-in-password --write
```

Against Mindbody's sandbox, on your machine (a developer account of your own, https://developers.mindbodyonline.com):

```bash
MINDBODY_API_KEY=<your developer API key> npm run dev
npm run play -- site_id=-99 username=<sandbox staff login> password=<its password>
npm run play -- site_id=-99 username=... password=... --book email=you@example.com   # also books, then cancels
```

The sandbox's staff login is the one Mindbody's developer portal gives for site `-99`. `--book` makes a real
appointment in that site and may add a client with your email.

## What a business needs

- A Mindbody site with **appointment** session types made bookable online, and staff who give them.
- A **staff login** (username and password) of that site that may book appointments. A login of its own for BizPlug
  is best: it shows who booked, and it can be switched off on its own.
- Its owner to **activate the integration** for the site, with the activation link the adapter's operator sends (see
  above).

## Connecting

`connect.kind: "fields"`. The adapter issues a staff user token with the login (`POST /usertoken/issue`), reads the
site (`GET /site/sites`) and its locations, checks the choices, and seals everything into the connection token.
Nothing is stored. The deployment's `MINDBODY_API_KEY` is the developer account's: the business never sees it.

| Field | | |
| --- | --- | --- |
| `site_id` | required | The site id (`-99` is the sandbox). |
| `username`, `password` | required | A staff login. Never leaves the sealed connection token; the user token issued from it is kept in memory until shortly before its `Expires`, and issued again when Mindbody refuses it. |
| `location_id` | when the site has several | The location customers book at: one location per connection. |
| `session_types` | optional | Ids, separated by commas: only these are offered. Empty: every appointment session type bookable online. |
| `confirmation` | optional | `instant` (default) or `request`: appointments are added as requests (`IsRequest`) the business accepts in Mindbody. |
| `time_zone` | optional | Default the site's (see "To verify": the form Mindbody gives it in). |

Why a staff login: `POST /appointment/addappointment` requires a staff user token, and Mindbody issues one only from a
staff member's username and password. (A consumer login, for Mindbody's consumer-facing apps, is a separate API.)

## How Mindbody maps to appt/1

Every call goes to `https://api.mindbodyonline.com/public/v6` with the headers `Api-Key`, `SiteId` and
`Authorization: <TokenType> <AccessToken>` from the issued user token. Query parameters use Mindbody's `request.`
prefix (`request.sessionTypeIds`). **Every date-time Mindbody reads or writes is the site's local time, without an
offset** ("The date and time the availability starts in the site local time zone"): the adapter writes and reads
them in the site's time zone, so each UTC time BizPlug sees is exact, including on the nights clocks change.

**Services** (`GET /site/sessiontypes?request.onlineOnly=true`, read again when older than a minute):

| appt/1 | Mindbody session type |
| --- | --- |
| `id`, `name`, `description`, `category` | `Id`, `Name`, `OnlineDescription` (plain text, tags removed), `Category` |
| `duration_minutes` | `DefaultTimeLength` (no `durations`: another length is answered `duration_not_offered`) |
| `price` | **always `null`**: a session type has no price in Mindbody; clients pay with pricing options (passes, memberships), so the adapter never names one |
| `bookable_online`, `methods` | `true`, and `instant` or `host_confirms` by the connection's `confirmation` |
| not offered | session types whose `Type` is not `Appointment` (classes, enrollments), ones not bookable online, and the ones the business did not choose |

**Staff** (`GET /staff/staff?request.filters=AppointmentInstructor&request.locationId=..`): `id`, and as `name` the
`DisplayName` (the nickname clients see), else `Name`, else first and last name. Nothing more about a person.
`service_ids` is not given (it would take one call per staff member).

**Location**: the connection's location from `GET /site/locations` (`Name`, `Address`, `Address2`, `City`,
`PostalCode`, `Phone`) and the site from `GET /site/sites` (`Name`, `CountryCode`, `TimeZone`). No `hours`: Mindbody
has no single weekly opening-hours answer for a site.

**Availability**: `GET /appointment/bookableitems` for the session type at the location, from the local start of the
first day to the end of the last (`request.startDate`, `request.endDate`), optionally `request.staffIds`; and
`GET /appointment/activesessiontimes` for the session type (Mindbody: "the active business hours ... and which
increments services can be booked at"). Each availability is one staff member's free window: a start time of the
business inside it is open when the whole session (`SessionType.StaffTimeLength`, else `DefaultTimeLength`) ends by
`EndDateTime` and starts by `BookableEndDateTime`, and is after now. When ActiveSessionTimes gives no time the
adapter can read, starts are every session length from the window's start. `staff_ids` lists who is free, except
staff whose availability is `IsMasked` (their names are hidden from clients).

**Quote**: the open times of the day asked for and the next two (for alternatives); a signed offer when the start is
one of them, valid 10 minutes, naming the staff member (unless masked). `price` is `null`.

**Appointment** (`POST /v1/appointment`, `instant` or `host_confirms`):

1. The client: `GET /client/clients?request.searchText=<email>`, the first with exactly that `Email`; otherwise
   `POST /client/addclient` with `FirstName` (every word but the last of the name), `LastName` (the last word),
   `Email` and `MobilePhone`. A one-word name is refused (400) before anything is sent: Mindbody requires both.
2. The time is checked to be open again: a staff login can double-book a staff member in Mindbody, so nothing is sent
   for a time that is no longer free (`409 unavailable`). The staff member is the one asked for, else the one in the
   offer if still free, else anyone free then.
3. `POST /appointment/addappointment` with `ClientId`, `LocationId`, `SessionTypeId`, `StaffId`, `StartDateTime` and
   `EndDateTime` (site local), `StaffRequested`, `ApplyPayment: false` (paid as the business settles it, not from a
   pass by the adapter), `SendEmail: true`, `Notes` (the customer's note), `IsRequest` with `confirmation: request`, and
   `PartnerExternalId` the offer's key. `Status: "Requested"` answers `requested`, any other `confirmed`.

One offer makes one appointment (the kit's `placeOnce`). When Mindbody's answer is lost, the retry after the claim
expires first looks for the client's appointments that day (`GET /appointment/staffappointments`) carrying the
offer's key as `PartnerExternalId`, and answers that one. Mindbody's own request deduplication on addappointment is a
second guard. A refusal answers `409` when the time is no longer open, else `400`.

**State** (`GET /appointment/staffappointments?request.appointmentIds=..` over a range from the appointment's day to
200 days ahead; the appointment id is Mindbody's id, tagged for the connection):

| appt/1 state | Mindbody `Status` |
| --- | --- |
| `requested` | `Requested` |
| `confirmed` | `Booked`, `Confirmed`, `Arrived` (and `None`) |
| `completed` | `Completed` |
| `no_show` | `NoShow` |
| `cancelled` | `Cancelled`, `LateCancelled`, or no longer listed |

`declined` and `rescheduled` are not told apart: Mindbody moves an appointment in place, and a declined request is
not documented as a status of its own.

**Cancel**: `POST /appointment/updateappointment` with `Execute: "cancel"` and `SendEmail: true`. Already cancelled
answers `cancelled` without calling; started or passed, or refused by Mindbody, `409`.

**Reschedule** (capability `reschedule`): a new offer for the same session type, the new time checked open with the
appointment's own time left out (`request.appointmentId` on bookableitems), then `POST /appointment/updateappointment`
with the new `StartDateTime`, `EndDateTime`, `StaffId` and `SessionTypeId`. Mindbody keeps the appointment and its
id, so the answer's `id` and `previous_id` are the same id. One offer moves it once; a lost answer is recognised by
the appointment already being at the new time.

## What is verified, and what is not

**Read in Mindbody's official material**: the endpoints, query keys (`request.*`), headers (`Api-Key`, `siteId`,
`authorization`) and PascalCase field names of every model used, from Mindbody's official SDKs
(github.com/mindbody/Mindbody-API-SDKs, `PublicAPI`, generated from the Public API v6 definition; the documentation
site itself renders in the browser and could not be read by a script): `usertoken/issue` (`Username`, `Password` →
`TokenType`, `AccessToken`, `Expires`), `site/sites` (`TimeZone`, `CountryCode`), `site/locations`,
`site/sessiontypes` (`request.onlineOnly`, `Type`, `DefaultTimeLength`, `StaffTimeLength`, `OnlineDescription`),
`staff/staff` (`request.filters` with `AppointmentInstructor`), `appointment/activesessiontimes`,
`appointment/bookableitems` (availabilities in site local time, `BookableEndDateTime`, `IsMasked`,
`request.appointmentId`), `appointment/staffappointments`, `appointment/addappointment` (required `ClientId`,
`LocationId`, `SessionTypeId`, `StaffId`, `StartDateTime`; `IsRequest`, `PartnerExternalId`, `ApplyPayment`;
request deduplication), `appointment/updateappointment` (`Execute` values including `cancel`), the appointment
`Status` values, `client/clients` (`request.searchText`), `client/addclient` (required `FirstName`, `LastName`), the
error body (`Message`, `Code`), and that the activation code needs Mindbody's live approval first.

**Built and tested here against a stand-in only.** The stand-in ([`test/helpers.ts`](test/helpers.ts)) answers with
those shapes, computes availabilities from weekly staff schedules and the appointments it holds (with the clocks
changing in the tests' week), and refuses calls without the API key, an activated site or a valid user token; it is
not Mindbody.

### Verify against a real account (the sandbox, site -99, first)

1. The form of `Site.TimeZone`: an IANA name, or a Windows name such as "Pacific Standard Time" (both are read; the
   Windows names mapped are the main markets', in [`src/connection.ts`](src/connection.ts)). Otherwise `time_zone`
   is required at connect.
2. The form of `ActiveSessionTimes` strings ("09:00:00" is assumed; a date-time's time part and "9:00 AM" are read
   too), and that they are the increments the consumer booking uses.
3. That `bookableitems` availabilities already leave out booked times (the adapter assumes so, and checks the time
   again before booking), and the largest `request.limit` it accepts (200 is sent).
4. The `Authorization` header form: `Bearer <AccessToken>` is sent, from `TokenType`.
5. How Mindbody answers an unactivated site and a wrong staff login (read as "refused": 401, 403, or any 4xx from
   `usertoken/issue`).
6. That `staffappointments` returns an appointment by `request.appointmentIds` across a 200-day range, whether it
   returns cancelled ones (with `Status: "Cancelled"`) or leaves them out (read as cancelled), and that
   `PartnerExternalId` comes back on it.
7. `addappointment` with `IsRequest: true` from a staff token: that the appointment is `Requested`, and how a declined
   request shows.
8. `Execute: "cancel"` inside the site's late-cancel window: whether Mindbody refuses it (answered `409`) or turns it
   into a late cancel.
9. `updateappointment` with a new time: that the id is kept and `EndDateTime` is honoured.
10. Required client fields (`GET /client/requiredclientfields`): a site that requires more than name, email and
    phone refuses `addclient`; the adapter then answers 400 for a new client (existing clients book fine).
11. `SendEmail: true` on addappointment: whether the client gets Mindbody's booking confirmation by it, or by the
    site's automatic emails.
12. Rate limits and the read deadline: one availability call is two Mindbody calls (plus a token now and then).

## Not built

- **Classes, enrollments and courses** (Mindbody's class schedule, waitlists): appt/1 has one customer per time.
- **Prices and payment**: no price is named (pricing options are bought separately); `ApplyPayment` is `false`.
- **Resources and add-ons** (`ResourceIds`, `addappointmentaddon`), **gender preference**, **several locations** per
  connection (one connection per location).
- **Webhooks**: BizPlug reads the state when asked.
- **partner_link**: Mindbody's consumer booking pages are not linked to a service and a time in a documented way.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `MINDBODY_API_KEY` | required | The developer account's API key (`Api-Key`). Approved for live access by Mindbody before any real site can be used. |
| `MINDBODY_API_BASE` | default `https://api.mindbodyonline.com/public/v6` | Mindbody's Public API v6. Every business's staff login is sent here: https only (http on localhost in development mode). |

`node src/server.ts` runs the adapter alone.
