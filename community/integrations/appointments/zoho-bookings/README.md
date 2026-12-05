# Zoho Bookings adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** An appointment adapter for the
[`appt/1`](../../kit/contracts/appt-1.md) DRAFT contract, built on the [kit](../../kit/README.md) against Zoho
Bookings' published API v1. BizPlug's listing check accepts `appt/1`, and from plug-in 0.100.0 a business can connect
an `appt/1` integration under Partner integrations and the plug-in uses it when answering customers; but this adapter is deployed and listed, but nothing here has run against a real Zoho account: every test runs against a stand-in
built from Zoho's reference pages. See [What is verified](#what-is-verified-and-what-is-not).

[Zoho Bookings](https://www.zoho.com/bookings/) is Zoho's appointment scheduling app: a business sets up workspaces,
services (one-to-one appointments, classes, resources, collective bookings) and staff with their working hours, and
customers book on its booking pages. It serves the industries BizPlug's appointment engine covers, from clinics and
salons to consultants, tutors and software demos. Zoho runs it in separate data centres (US, EU, India, Australia,
Japan, Canada, Saudi Arabia, UK, China): this is the only `appt/1` option with Gulf-region data. Its API is documented
at https://www.zoho.com/bookings/help/api/v1/.

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/zoho-bookings.json`](listing/zoho-bookings.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/zoho-bookings` | Its Zoho Bookings appointment services and staff, the real open times in the plug-in, appointments made in Zoho Bookings at once, with or without a chosen staff member; state, moving and cancelling |

BizPlug runs this adapter at `https://adapters.bizplug.ai/zoho-bookings`. Its listing is published as `community/integrations/zoho-bookings.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes BizPlug's listing check
(`integrations/integration-listing-check.ts`) as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/appointments/zoho-bookings
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Zoho (EU data centre), BizPlug played against it
npm test            # the adapter's tests, no network
```

`npm run demo` connects, reads the location, services and staff, four days of open times, gets a signed offer, makes
an appointment (and the same offer again: the same appointment), reads its state, moves it, cancels it, and books a
time with a chosen staff member. `npm run demo -- --keep` keeps serving and prints a connection token for the
conformance runner:

```bash
node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract appt/1 --dev --insecure-local --token <the token> --write
```

Against a real Zoho Bookings account, on your machine:

```bash
npm run dev                                       # the adapter, talking to Zoho in the data centre you connect
npm run play -- data_centre=eu client_id=1000... client_secret=... refresh_token=1000...
npm run play -- data_centre=eu client_id=... client_secret=... refresh_token=... --book customer=you@example.com
```

`--book` makes a real appointment, and Zoho emails the customer and the staff member: use your own address. Every
call counts against Zoho's daily API limit (below).

## What a business needs

- A Zoho Bookings account with at least one **one-to-one appointment service** (`service_type: APPOINTMENT`) that has
  staff assigned. Classes, resources and collective services are listed but not booked through BizPlug.
- Access to the **Zoho API console** of its data centre, to make a Self Client.
- Enough **API calls**: Zoho counts every call, per user and day (Free 250, Basic 1,000, Premium and Zoho One 3,000;
  token requests are not counted). Open times cost one call per day and staff member (below), so a busy plug-in on
  the Free plan can run out within a day; the adapter then answers 503 until Zoho's day resets, and BizPlug falls
  back to the business's published hours.

## Connecting a Zoho Bookings account

`connect.kind: "fields"`. In the Zoho API console of its own data centre (the Bookings help names
`https://api-console.zoho.com`; other data centres have their own), the business:

1. Creates a **Self Client** and copies its Client ID and Client Secret.
2. Under **Generate Code**, enters the scope `zohobookings.data.CREATE` (the one scope every Bookings page names),
   picks a duration and copies the grant code.
3. Pastes the data centre, Client ID, Client Secret and grant code into BizPlug within those minutes.

The adapter exchanges the grant code once at the data centre's accounts server for a refresh token
(`POST <accounts>/oauth/v2/token`, `grant_type=authorization_code`), reads the workspaces, the services and one day's
open times (for the time zone Zoho gives its times in), and seals the data centre, the client and the refresh token
into the connection token. A business that already has a refresh token gives it in place of the grant code.

| Field | | |
| --- | --- | --- |
| `data_centre` | required | `us`, `eu`, `in`, `au`, `jp`, `ca`, `sa`, `uk` or `cn`. A code from a fixed list, never an address: a business's credentials go only to Zoho's own hosts ([`src/zoho.ts`](src/zoho.ts) `DATA_CENTRES`). |
| `client_id`, `client_secret` | required | The Self Client's. Never leave the sealed connection token. |
| `grant_code` or `refresh_token` | one of them | |
| `workspace` | optional | The workspace id, needed when the account has more than one. |
| `services` | optional | Service ids, separated by commas: only these are offered. |
| `time_zone` | optional | Used only when Zoho names no time zone with its open times. |

**Access tokens.** Zoho's access tokens last an hour, and one refresh token may make at most 10 of them in 10 minutes.
The adapter keeps the access token sealed in the kit's store (`kit.secrets`, under a name derived from the client and
refresh token) until five minutes before it ends, renews one at a time per refresh token, and renews once more when
Zoho refuses one (401). Zoho's refresh tokens do not change when used, so nothing must be written back: the adapter
runs on the memory store, and a restart costs one renewal. A refused refresh token ends the connection (401: connect
again).

**Why a Self Client and not "Continue with Zoho".** A redirect flow needs a server-based client registered by
BizPlug in every data centre and a redirect page; a Self Client is something any Zoho account can make at once, and
it binds the connection to the business's own client, which it can revoke in the console. The kit's `redirect` connect
(as Hospitable uses) is the path once a BizPlug Zoho client exists (open question below).

## How Zoho Bookings maps to appt/1

Every call goes to `https://www.zohoapis.<dc>/bookings/v1/json/<endpoint>` with
`Authorization: Zoho-oauthtoken <access token>`; reads send query parameters, writes multipart form-data, as each
reference page shows. Answers come in `{ response: { status: "success", returnvalue } }`.

**Services** (`GET services?workspace_id=`, read again when older than a minute):

| appt/1 | Zoho service |
| --- | --- |
| `id`, `name`, `description` | `id`, `name`, `description` (plain text, tags removed) |
| `duration_minutes` | `duration` ("30 mins", "1 hour") |
| `price`, `currency` | `price` (a number or a text, in the major unit) and `currency`, in minor units only where exact. **A price of 0 is `null`**: Zoho does not tell "free" from "no price set" |
| `bookable_online` | `service_type: APPOINTMENT`, a length from 5 to 720 minutes and at least one `assigned_staffs` |
| `methods` | `instant`: an appointment made through the API is booked at once |
| `staff_ids` | `assigned_staffs` |
| `payment` | left out: the API does not say whether the business takes payment on its booking page |

**Staff** (capability `staff`, `GET staffs?workspace_id=`): `id`, `name`, `designation` as `role`, and the offered
services each is assigned to. Nothing else about a person is passed on.

**Location**: the workspace (`GET workspaces`): its `id`, `name` and `embed_url` (its booking page) as
`booking_url`; `timezone` the one Zoho gives its open times in, read at connect; `currency` from a priced service.
Zoho's API has no opening hours, so `hours` is left out.

**Availability** (`GET availableslots?service_id=&staff_id=&selected_date=dd-MMM-yyyy`): Zoho answers **one date
for one staff member** per call (`date_list` is for group services only). The local days asked for are turned into
the business's dates they touch (a customer's day in another time zone touches two), and each date is asked for each
staff member who gives the service (the one asked for, or the first seven). At most 28 calls go out for one answer,
seven at a time, each given 2.5 seconds, so the answer comes well within BizPlug's 8 seconds: 14 days for two staff
members, or 4 days for seven. When the range needs more, the last days are left out and `more: true` says so. Zoho's
times ("10:00", or "07:00 AM" by the account's time format) are read in the `time_zone` of its answer; a time the
clocks skip is never offered. Each slot carries `staff_ids`: who is free then. A refusal for one staff member's day
counts as no times for them.

**Quote**: the times of the day asked for and the next (for alternatives), for the staff asked for or all; a signed
offer when the start is one of them, valid 10 minutes, with the exact price when there is one. The staff member who
will give it (the one asked for, or the first free) is sealed in the offer's id, so the appointment goes to the
person who was free.

**Appointment** (`instant`, `POST appointment`): `service_id`, `staff_id`, `from_time` (`dd-MMM-yyyy HH:mm:ss` in the
business's time zone), `timezone`, `customer_details` (`name`, `email`, `phone_number` when given) and `notes` (the
customer's note, then `BizPlug offer <key>`). One offer makes one appointment (the kit's `placeOnce`). When Zoho's
answer is lost, the retry two minutes later first looks for the appointment (`POST fetchappointment` by service,
staff member, time and customer email) whose `notes` carry the offer's mark, and answers it. A refusal answers `409
unavailable` when the time is no longer open for that staff member, else `400`; nothing was made either way.

**State** (`GET getappointment?booking_id=`; the appointment id is Zoho's booking id, `#AN-00014`, tagged for the
connection):

| appt/1 | Zoho `status` |
| --- | --- |
| `confirmed` | `upcoming`, `ongoing`, before its end |
| `completed` | `completed`; or `upcoming` after its end (derived) |
| `requested` | `pending`, `pending_payment` |
| `cancelled` | `cancel`, `payment_failure`, or no longer found |
| `no_show` | `noshow` / `no_show` |
| anything else | 503: not guessed at |

**Cancel**: `POST updateappointment` with `action=cancel`; already cancelled answers `cancelled` without calling;
started or past, or refused by Zoho, `409`.

**Reschedule** (capability `reschedule`): a new offer for the same service, then `POST rescheduleappointment` with
`booking_id`, `start_time` (`dd-MMM-yyyy HH:mm:ss`) and `staff_id` when the person free at the new time is another.
Zoho keeps the booking id, so `id` and `previous_id` are the same. A lost answer is found by the appointment being at
the new time already.

## What is verified, and what is not

**Read in Zoho's official docs** (December 2026): the Bookings API v1 reference pages for fetch workspaces, fetch
services, fetch staff, fetch availability, book appointment, get appointment, fetch appointment, update appointment,
reschedule appointment and generate access token: URLs, methods, parameters, the `dd-MMM-yyyy` and
`dd-MMM-yyyy HH:mm:ss` formats, one date per availability call, `time_zone` in the availability answer and the
account's time format deciding how slots are written, the answer envelope and field names, the fetch appointment
status list, the scope `zohobookings.data.CREATE`, the daily API limits. Zoho OAuth's pages: the refresh request
(`grant_type=refresh_token` at the accounts server of the user's data centre), one-hour access tokens, 10 access
tokens per refresh token in 10 minutes, the error codes, and the accounts servers of US, EU, IN, AU, JP, CA, SA and UK.
The Zoho CRM "multi DC" page names `accounts.zoho.com.cn` and the API domains `www.zohoapis.eu` and
`www.zohoapis.com.cn`; the Bookings and OAuth pages name `www.zohoapis.com` and `www.zohoapis.in`.

**Not stated in the docs, assumed here** (the stand-in answers this way):

- The API domains `www.zohoapis.com.au`, `.jp`, `.ca`, `.sa` and `.uk`, by Zoho's pattern; the developer console
  address in data centres other than the US.
- How a refusal looks (a taken time, a wrong id): read here as an HTTP 4xx, or `response.status` other than
  `success`, or `returnvalue.status: "failure"`. Zoho's pages show no error answer.
- That `from_time` in `POST appointment` and `start_time` in `rescheduleappointment` are read in the `timezone` sent
  (the business's own); the reschedule page's sample writes another format than it documents.
- That the times of `getappointment` (`start_time` in `time_zone`, no end time) and of `appointment` are the
  business's; `fetchappointment` gives `iso_start_time` too.
- The lower-case status values other than `upcoming` and `cancel` (seen in samples).
- That `price` is the price of the service in the major unit, and that 0 means "not priced".
- The Self Client grant code exchange with `redirect_uri=https://deluge.zoho.com/delugeauth/callback`, as the
  Bookings "Generate access token" page shows.

### Verify against a real account

1. Make a Self Client in the EU and in the Saudi data centre; connect with a grant code and with a refresh token.
2. `GET workspaces`, `services`, `staffs` with `zohobookings.data.CREATE` alone: that the scope suffices for reads.
3. `availableslots` for a 24-hour and a 12-hour account: the slot format, `time_zone`, and a date with no times
   ("Slots Not Available"); a staff member not assigned to the service (what Zoho answers).
4. `POST appointment` as form-data: that `from_time` is read in `timezone`, whether `phone_number` is required, what a
   taken time answers, and that `notes` comes back in `fetchappointment`.
5. Whether a service set to need approval makes `pending` appointments through the API (then `host_confirms` would be
   the method), and whether a prepaid service can be booked through the API without payment (then it must be
   `partner_link` to its `embed_url`).
6. `rescheduleappointment` with `start_time` only, and with `staff_id`: the booking id stays, the time zone used.
7. `updateappointment` `action=cancel` on a cancelled and on a past appointment.
8. The real status strings for each state.
9. `price` for a priced service (number or text, major unit) and for an unpriced one.
10. The call count of a 14-day availability answer against the plan's daily limit.

## Limits and what is not built

- **Daily API limits** decide how much a plug-in can ask (above). Open times are not cached by the adapter beyond
  BizPlug's own two minutes.
- **Classes, resources and collective bookings** are listed as not bookable online.
- **One workspace per connection**; a business with several connects each.
- **Payments**: no price is collected; prepaid services are not detected (to verify).
- **Custom booking fields** (`additional_fields`) are not sent: a service whose form requires one may refuse the
  booking (to verify).
- **"Continue with Zoho"** (redirect OAuth) and webhooks: not built.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)); this adapter has no variables of its own.
`node src/server.ts` runs it alone; `../../server.mts` (and the [Dockerfile](../../Dockerfile)) serves it with the
others under `/zoho-bookings`. A store that survives a restart (`STORE_URL`) is not required,
but saves an access-token renewal per connection at each restart.
