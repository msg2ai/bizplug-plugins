# HubSpot Meetings adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** BizPlug's listing check accepts
[`appt/1`](../../kit/contracts/appt-1.md), and from plug-in 0.100.0 a business can connect an `appt/1` integration
under Partner integrations and the plug-in uses it when answering customers; but this adapter is deployed and listed, but nothing here has run against a real HubSpot account: every test runs against a stand-in built from
HubSpot's published API reference. See [What is verified](#what-is-verified-and-what-is-not).

[HubSpot](https://www.hubspot.com) is a CRM. Its meetings tool gives each user, or a team, **scheduling pages**
(meeting links: a personal page, a group page, a round-robin page) on `meetings.hubspot.com`, with open times taken
from the user's connected Google or Office 365 calendar. B2B firms use them for discovery calls, demos and
consultations: agencies, consultancies, software companies, recruiters, accountants and other professional services.
The meetings tool is in every HubSpot edition, Free included (the API reference marks the scheduler endpoints `FREE`
for every hub). The scheduler API is documented at
https://developers.hubspot.com/docs/api-reference/latest/meetings/scheduler/guide.

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/hubspot-meetings.json`](listing/hubspot-meetings.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/hubspot-meetings` | Its HubSpot scheduling pages as services, their real open times in the plug-in, meetings booked through HubSpot (a calendar event, a contact and a CRM meeting), pages HubSpot's API cannot book sent to the page itself; the meeting's state. No cancelling and no moving: HubSpot's API does neither |

BizPlug runs this adapter at `https://adapters.bizplug.ai/hubspot-meetings`. Its listing is published as `community/integrations/hubspot-meetings.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes BizPlug's listing check
(`integrations/integration-listing-check.ts`) as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/appointments/hubspot-meetings
npm run demo        # the adapter on 127.0.0.1 with a stand-in for HubSpot, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
```

`npm run demo` connects, reads the location and the scheduling pages, reads a week of open times, gets a signed
offer, books a meeting (and the same offer again: the same meeting), reads its state, shows the cancel answering
`409`; then books on an offline page (a request the user confirms) and sends a paid page to HubSpot's own page.

Against a real HubSpot account, on your machine:

```bash
npm run dev                                         # the adapter, talking to api.hubapi.com
npm run play -- access_token=pat-...                # in another terminal: connect, pages, a week of times, a quote
npm run play -- access_token=pat-... --book attendee=you@example.com   # also books the first open time
```

`--book` books a real meeting: HubSpot creates or updates a contact for the attendee, logs a CRM meeting and puts an
event in the user's calendar, and this adapter cannot cancel it. Use your own address, and cancel it in HubSpot or
the calendar afterwards. A HubSpot developer test account or sandbox account keeps it out of a live CRM.

## Connecting a HubSpot account

`connect.kind: "fields"`. The business makes a **service key** and pastes it:

1. In HubSpot: **Development > Keys > Service keys > Create service key** (super admins, or users with the Developer
   tools permission).
2. Scopes: `scheduler.meetings.meeting-link.read` (scheduling pages, booking information, open times),
   `crm.objects.contacts.write` (booking: the reference accepts any of a long list of CRM write scopes; this is the
   one that fits, as a booking makes a contact) and `crm.objects.contacts.read` (the state: the contact and its CRM
   meeting are searched). The account details need no scope.
3. Copy the key (it starts `pat-`) into BizPlug.

| Field | | |
| --- | --- | --- |
| `access_token` | required | A service key. Never leaves the sealed connection token. |
| `meeting_links` | optional | Scheduling page ids or slugs, separated by commas: only these are offered. Empty: every page of the account, the first 25. |
| `time_zone` | optional | Default the account's time zone (`GET /account-info/2026-09/details`). The location's time zone and the local times in every answer. |

The adapter checks the key with `GET /account-info/2026-09/details` (account id, name, time zone), reads the
scheduling pages and their booking information, and seals the key with the settings into the connection token.
Nothing is stored.

**Why a service key, and not a private app.** HubSpot stopped the creation of new legacy private apps: on
2026-09-28 for accounts created from that day, and on **2026-10-26** for older accounts (HubSpot developer
changelog, "Legacy Private App Creation Being Disabled", announced 2026-08-27). Existing private apps keep working,
and their access token works here too (the same `Authorization: Bearer` header). For new in-account integrations
HubSpot points to service keys: scoped, rotatable (with a 7-day grace period), and limited to REST API calls (no
webhooks, which this adapter does not use). A project app's static access token is a third bearer token that works
the same way. "Connect with HubSpot" (OAuth) needs a HubSpot app with this adapter's redirect, and is not built.

## How HubSpot maps to appt/1

Every call sends `Authorization: Bearer <key>` to `https://api.hubapi.com` under the dated version `2026-09` (the
latest version of the scheduler API, December 2026; the `v3` paths are the legacy ones).

**Services**: one per scheduling page (`GET /scheduler/2026-09/meetings/meeting-links`, cursor `after`), with each
page's booking information (`GET /scheduler/2026-09/meetings/meeting-links/book/{slug}?timezone=..`; a slug with `/`
is sent encoded as `%2F`, as the guide says). Read again when older than a minute.

| appt/1 | HubSpot |
| --- | --- |
| `id`, `name` | the link's `id`, `name` (else its `slug`) |
| `duration_minutes`, `durations` | `customParams.durations` (milliseconds): the first is the default |
| `price` | always `null`: a scheduling page states no price |
| `methods` | `partner_link` (the page's `link`) when the page has a `paymentLinkId` (the API does not book pages with payment), a required form field other than name, email and phone (`customParams.formFields[].isRequired`), or consent the customer must tick (`legalConsentEnabled` with `processingConsentType: "REQUIRED_CHECKBOX"` or a required communication checkbox); else `host_confirms` when `isOffline` (HubSpot cannot read the calendar), else `instant` |
| `payment` | `on_booking_page` for a page with a payment link |
| no staff | group and round-robin pages are one service each: HubSpot picks the member |

**Location**: `id` the account (`portalId`), `name` the scheduling pages' branding `companyName` (else the account's
name), `address` and `website` from the branding (`companyAddressLine1/2`, `companyCity`, `companyZip`,
`companyCountry`, `companyDomain`). No `hours`: HubSpot keeps weekly availability per page, and does not say in
which time zone the page reads it. No `currency`: no page states a price.

**Availability** (`GET /scheduler/2026-09/meetings/meeting-links/book/availability-page/{slug}?timezone=..&monthOffset=..`):
HubSpot answers one month at a time (the current month in the time zone asked, or `monthOffset` months later), by
duration in milliseconds (`linkAvailabilityByDuration["1800000"].availabilities[].startMillisUtc`). The adapter asks
for each month that holds a day of the range, keeps the times of the length asked that fall inside the local days
asked for (23 or 25 hours on the nights clocks change), and gives each as UTC and as a local date and time. HubSpot
applies the page's hours, increments, buffers, weeks to advertise and the calendar's busy times.

**Quote**: the times of the day asked and the next two (for alternatives); a signed offer when the start is one of
them, valid 10 minutes, with `price: null`.

**Appointment** (`POST /v1/appointment`):

| Method | HubSpot |
| --- | --- |
| `instant`, `host_confirms` | `POST /scheduler/2026-09/meetings/meeting-links/book` with `slug`, `firstName` and `lastName` (the name split at its last space; one word is a first name and an empty last name), `email`, `startTime` (Unix milliseconds), `duration` (milliseconds), `timezone` (the customer's, else the business's), `locale` (the customer's language, lower case), `guestEmails: []`, `likelyAvailableUserIds: []`, `formFields` (the customer's phone in the page's `phone` or `mobilephone` field, when it has one) and `legalConsentResponses` (optional communication checkboxes, sent as not consented: the customer was never shown them). The answer is `confirmed`; `requested` when HubSpot booked it **offline** (`isOffline: true`: no calendar event, the user is notified of the time asked and confirms it with the customer) |
| `partner_link` | Nothing is sent to HubSpot. A `/go` link (valid an hour, ends with the connection) forwards to the page's `link`; the customer picks the time again there (HubSpot documents no address parameter that opens a page at a time) and pays where the page asks |

The customer's `note` is not sent: the booking API has no field for it, and a page's own text field has a name the
adapter cannot know.

One offer makes one booking: the kit's `placeOnce` claims the offer first. When HubSpot's answer is lost, the claim is
kept two minutes; the retry after that searches the contact by email (`POST /crm/objects/2026-09/contacts/search`) and
its CRM meeting at that start (`POST /crm/objects/2026-09/meetings/search`, `associations.contact` and
`hs_meeting_start_time`), and answers it instead of booking again. A refusal (4xx) answers `409 unavailable` when the
time is no longer open, else `400`; either way nothing was made.

**The appointment id** carries the page, the contact id HubSpot answered, the start and end, and whether it was
booked offline, tagged for the connection. HubSpot's booking answer has no id of the meeting itself.

**State** (`GET /v1/appointment/{id}`): the contact's CRM meeting at that start (`POST /crm/objects/2026-09/meetings/search`) and its `hs_meeting_outcome`:

| appt/1 state | HubSpot |
| --- | --- |
| `confirmed` | `SCHEDULED`, no outcome, or no CRM meeting found |
| `requested` | the same, for an offline booking |
| `completed` | `COMPLETED` |
| `no_show` | `NO_SHOW` |
| `cancelled` | `CANCELED`; also `RESCHEDULED` (the user moved it in HubSpot: this time no longer holds, and HubSpot does not say to which meeting) |

**Cancel**: HubSpot's scheduler API has no cancel. Changing the CRM meeting's outcome would not remove the calendar
event or tell anyone, so the adapter does not do it: `DELETE /v1/appointment/{id}` answers `409 unavailable` (contact
the business), and `{ "state": "cancelled" }` for one HubSpot already shows as cancelled. **Reschedule**: not offered
(HubSpot's guide: "Reschedule through this API" is not supported).

## What is verified, and what is not

**Read in HubSpot's official docs** (the 2026-09 meetings scheduler guide and the OpenAPI block of each reference
page, December 2026): the four scheduler endpoints, their paths, query parameters (`limit`, `after`, `name`, `type`,
`organizerUserId`; `timezone`; `monthOffset`) and scope (`scheduler.meetings.meeting-link.read`); the meeting link
fields (`id`, `slug`, `link`, `name`, `type`, `organizerUserId`, `userIdsOfLinkMembers`, `defaultLink`,
`paymentLinkId`); the booking information (`isOffline`, `customParams` with `durations` in milliseconds,
`formFields` with `name` and `isRequired`, `legalConsentEnabled`, `legalConsentOptions`, `availability`,
`startTimeIncrementMinutes`, `weeksToAdvertise`; `brandingMetadata`; `linkAvailability`); the availability answer
(`linkAvailabilityByDuration`, `startMillisUtc`, `endMillisUtc`, `hasMore`); the booking body and answer (`slug`,
`firstName`, `lastName`, `email`, `startTime`, `duration`, `guestEmails`, `timezone`, `locale`,
`likelyAvailableUserIds`, `formFields`, `legalConsentResponses`; `calendarEventId`, `start`, `end`, `contactId`,
`isOffline`) and offline bookings; what the API does not support (reschedule, payment, CAPTCHA, IP address); the
account details (`portalId`, `portalName`, `timeZone`); the CRM search (`filterGroups`, `associations.contact`) and
the meeting outcome values; service keys and the private app sunset (developer changelog and the service key guide).

**Unverified, to check against a real account:**

1. **`startTime` and `duration` units.** The guide says Unix milliseconds and milliseconds (and its example sends
   `1726059600000` and `1800000`); the OpenAPI schema of the same endpoint says an ISO 8601 date-time and "minutes".
   The adapter follows the guide.
2. That `lastName: ""` is accepted for a one-word name.
3. That a scheduling page booking logs a CRM meeting on the contact with `hs_meeting_start_time` equal to the booked
   start (the state and the lost-answer search depend on it), also for offline bookings.
4. That `crm.objects.contacts.read` is enough to search meetings (the meetings search reference lists it among the
   accepted scopes) and `crm.objects.contacts.write` enough to book.
5. The account's `timeZone` format: read as an IANA name; another form makes the business give `time_zone`.
6. What HubSpot answers when a time was taken since the quote (read here as "no longer open" only after the
   availability says so).
7. Whether "the current month" for `monthOffset` is the month in the `timezone` asked (assumed), and whether
   `hasMore` on the availability page means more than the month.
8. Which `formFields` names a page uses for the phone number (`phone` and `mobilephone` assumed, as HubSpot's contact
   properties), and that the default name and email fields are not listed among them.
9. The `locale` values HubSpot accepts (the example is `en-us`).
10. Rate limits under load: 100 to 190 requests per 10 seconds per key by the account's tier; one availability call
    is one HubSpot call per month in the range.

## Not built

- **Cancel and reschedule**: not in HubSpot's scheduler API.
- **Staff**: group and round-robin members are not offered as a choice (`likelyAvailableUserIds` is sent empty).
- **Guests** (`guestEmails`), the customer's note, and answers to a page's own questions (those pages use `partner_link`).
- **Paid pages** (payment links): booked and paid on HubSpot's page.
- **OAuth** and webhooks.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `HUBSPOT_API_BASE` | default `https://api.hubapi.com` | HubSpot's API. Every business's key is sent here: https only (http on localhost in development mode). |

`node src/server.ts` runs the adapter alone; `../../server.mts` (and the [Dockerfile](../../Dockerfile)) serves it
with the others under `/hubspot-meetings`.
