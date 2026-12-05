# Boulevard adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed and listed, not yet tested on a real account.** BizPlug's listing check accepts
[`appt/1`](../../kit/contracts/appt-1.md), and from plug-in 0.100.0 a business can connect an `appt/1` integration
under Partner integrations and the plug-in uses it when answering customers; but this adapter is deployed and listed, but nothing here has run against a real Boulevard business: Boulevard's API is open only to businesses on its
Enterprise tier and to developers it onboards, and this adapter was built from Boulevard's **public** developer
documentation alone, with a stand-in for its API. See [What is verified](#what-is-verified-and-what-is-not).

[Boulevard](https://www.joinblvd.com) is salon and spa software: med spas, day spas, hair and nail salons, barbers,
aesthetics and wellness clinics in the United States and Canada book their services, staff and rooms in it. Its
APIs are GraphQL, documented at https://developers.joinblvd.com (version `2026-06`, the one all new apps must use).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/boulevard.json`](listing/boulevard.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/boulevard` | Its Boulevard services and staff, the real open times (with a chosen person or anyone), appointments booked in Boulevard, state, moving and cancelling; services that need a card or a booking question are sent to its own booking page |

**The industry folder.** This adapter sits in `community/integrations/wellness/`, beside the other wellness and beauty
systems (Mindbody, Zenoti, Vagaro). BizPlug runs this adapter at `https://adapters.bizplug.ai/boulevard`. Its listing is published as `community/integrations/boulevard.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes BizPlug's listing check
(`integrations/integration-listing-check.ts`) as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/wellness/boulevard
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Boulevard, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
```

The demo connects, reads the location, services and staff, reads four days of a person's open times, gets a signed
offer, books it (and the same offer again: the same appointment), reads its state, moves it, cancels it, then sends a
service with a required booking question to the business's own page.

Against a real Boulevard (a sandbox business first):

```bash
BOULEVARD_HOST=https://sandbox.joinblvd.com npm run dev
npm run play -- business_id=... client_id=... client_secret=... currency=USD
npm run play -- business_id=... client_id=... client_secret=... --book attendee=you@example.com
```

## What a business needs

- **Boulevard's Enterprise tier.** The developer docs say: "Custom Applications are limited to Enterprise tier
  customers" (Admin API overview, App Registration). A developer account and a sandbox business are provisioned
  on request through Boulevard ("contact your Boulevard partner contact to get onboarded").
- **A Boulevard app installed on the business**, registered in Boulevard's Developer Portal (Manage Apps, Create new
  app) with a manifest. A machine-to-machine app fits (`"token_distribution": "offline"`): the owner installs it
  from Manage Business, Apps & Integrations, Custom Apps, and approves the consent screen. Its manifest declares
  these scopes (Client API ones from Booking an Appointment, "Scopes"; `appointment:read` and `appointment:write`
  for the Admin API from the App Registration example; whether they cover every Admin call here is **to verify**):

  ```json
  { "manifest_version": 1, "app": { "name": "BizPlug", "author": "<you>" },
    "version": { "name": "1.0.0", "token_distribution": "offline", "required_scopes": [
      { "name": "business:read", "justification": null }, { "name": "location:read", "justification": null },
      { "name": "service:read", "justification": null }, { "name": "staff:read", "justification": null },
      { "name": "cart:write", "justification": null }, { "name": "appointment:read", "justification": null },
      { "name": "appointment:write", "justification": null } ] } }
  ```
- **Online booking turned on** for the location (`Location.allowOnlineBooking`), and online rescheduling for moving
  appointments (`allowOnlineRescheduling`).

Apps registered in the Developer Portal are private to the business that registers them, so each business (or the
agency that runs its Boulevard) registers and installs its own, and gives this adapter that app's credentials.

## Connecting

`connect.kind: "fields"`:

| Field | | |
| --- | --- | --- |
| `business_id` | required | The business's UUID in Boulevard. |
| `client_id` | required | The installed app's OAuth client id (Developer Portal: OAuth Credentials). |
| `client_secret` | required | That app's client secret, Base64 as the portal shows it. Never leaves the sealed connection token. |
| `location_id` | optional | Required when the business has several locations: one connection per location. `urn:blvd:Location:<uuid>` or the bare uuid. |
| `currency` | optional | `USD` or `CAD`. Boulevard's `Money` is "an integer of the smallest currency unit" and "the applicable currency is specified separately", in no field the Client API has: without this, no price is given. |
| `booking_url` | optional | The business's own booking page, for `partner_link`. Default: the business's `customBookingUrl` in Boulevard, when it has one. |

The adapter mints a Client API token with the client credentials grant, reads `business` and its locations, picks
the location, reads the menu, and seals the connection into its token. Nothing is stored.

**Authentication** (Client API Authentication; Client Credentials M2M): `POST <host>/oauth2/token` with JSON
`{ grant_type: "client_credentials", client_id, client_secret, business_id, resource }`, where `resource` is
`<host>/api/2026-06/client` or `<host>/api/2026-06/admin`: a token is bound to one API. Tokens last 24 hours with no
refresh token; the adapter keeps them in memory until five minutes before they end and mints a new one on a 401.
`401 invalid_client` (wrong id or secret) or `400 invalid_grant` (app not installed) ends the connection (`401
unauthorized`: connect again). Hosts: `https://dashboard.boulevard.io` (production), `https://sandbox.joinblvd.com`
(sandbox).

**Why not the HMAC API key ("blvd-admin-v1")**: that is the 2020-01 scheme (Basic auth with `API_KEY:` and a token
signed with HMAC-SHA256 over `blvd-admin-v1<business id><timestamp>`). Version 2020-01 is "Frozen. Deprecated", and
"as of August 2026, all new apps and integrations must use API version 2026-06" with OAuth2 (API Versioning). This
adapter uses 2026-06 only.

## How Boulevard maps to appt/1

Every operation is listed in [`src/boulevard.ts`](src/boulevard.ts) with the exact GraphQL text sent. All of them
were validated against the 2026-06 Client and Admin API schemas published with the developer portal (see Verified).

**Services**: a cart at the location (`createCart(input: { locationId })`) lists the menu in `availableCategories`.
Only `CartAvailableBookableItem`s that are not `disabled` are services (products, memberships and gift cards are not).

| appt/1 | Boulevard |
| --- | --- |
| `id`, `name`, `description`, `category` | `id` (`urn:blvd:Service:<uuid>`), `name`, `description` (plain text), the category's `name` |
| `duration_minutes` | `listDurationRange.min` (the length differs by person when `variable`; the times and the offer say each one's) |
| `price`, `currency` | `listPriceRange.min` when it is one price for every person (`min == max`, not `variable`) and the business named its currency; else `null`. A list price, before tax |
| `bookable_online`, `methods` | `instant` when the location takes online bookings; `partner_link` when the cart asks for a card (`features.paymentInfoRequired`) and there is a booking page; else not online |
| `payment` | `at_business` for `instant` (nothing is paid when booking), `on_booking_page` for `partner_link` |
| `staff_ids` | the `staffVariants`' `staff.id` |

**Staff** (capability `staff`): the people the services' `staffVariants` name (`displayName`, `role.name`), with the
services each gives. A staff id in availability or a quote picks that person's variant (`itemStaffVariantId`).

**Location**: the location of the connection from `business { locations }`: `name`, `tz`, `address` (`zip` as
`postal_code`, `country` when a two-letter code), `phoneNumber`, `website`, and `hours` (seven `LocationDays`,
Sunday first, `start`/`finish` hours and minutes) when `showLocationHours` is on.

**Availability**: a cart holding the service (and the person's variant), kept ten minutes and reused; it reserves
nothing. `cartBookableDates(id, searchRangeLower, searchRangeUpper, tz)` first, then `cartBookableTimes(id,
searchDate, tz)` for each date that has times, **one after the other** as Boulevard asks ("Query sequentially, not in
parallel"; "Narrow down dates before querying times"). Each `startTime` is read again as an instant and given in UTC
and in the answer's time zone. After 5.5 seconds the adapter stops asking for more dates and answers `more: true`.
The `end` of a time is its start plus the length: the person's, or, without a person and with lengths that differ
by person, the longest (the latest it can end).

**Quote**: the times of the day asked (and the next two for alternatives, when it is not open). The offer's length
is the person's; without one, the length of whoever `cartBookableStaffVariants` says is free then, when they all
take as long, else the longest. The price is the cart item's `lineTotal` ("after discounts and taxes"), signed only
for a chosen person or a service with one price, and only with a currency. A service whose cart has a required
booking question (`bookingQuestionsEnabled` and a `required` question) is booked on the business's page. A quote
reserves nothing in Boulevard.

**Appointment** (`POST /v1/appointment`):

| Method | Boulevard |
| --- | --- |
| `instant` | A new cart: `createCart` with `locationId`, `clientInformation` (`firstName`, `lastName`: the last word of the name, `email`, `phoneNumber` in E.164 when the phone can be written so) and `clientMessage` (the note); `addCartSelectedBookableItem`; `cartBookableTimes` for the day; `reserveCartBookableItems` with that time's id; `checkoutCart`. The appointment is `appointments[forCartOwner].appointmentId`; Boulevard emails its own confirmation |
| `partner_link` | Nothing is sent to Boulevard. A `/go` link (an hour) to the business's booking page; the page is not opened at the day and time (Boulevard documents no address for that) |

One offer makes one appointment (the kit's `placeOnce`). The cart an attempt checks out is remembered for a day with
the offer's key; when Boulevard's answer to the checkout is lost, the retry reads that cart in the Admin API
(`node(id)` as `Cart`: `completedAt`, `appointments`) and answers its appointment instead of booking again. A time
that is gone (not listed any more, or `CART_TIME_NOT_AVAILABLE` / `CART_MISSING_ITEM_TIME` at reserve or checkout)
answers `409 unavailable`; any other `BlvdError` `400` with its code. After a refused checkout the reservation is
given back (`cartClearReservedTime`), so the time is not held 30 minutes for nothing.

**State** (Admin API `appointment(id)`):

| appt/1 state | Boulevard |
| --- | --- |
| `confirmed` | `BOOKED`, `CONFIRMED` (the client confirmed), `ARRIVED`, `ACTIVE` |
| `completed` | `FINAL` |
| `no_show` | `CANCELLED` with `cancellation.reason: NO_SHOW` |
| `cancelled` | `CANCELLED` (any other reason), or not found |

Boulevard has no unconfirmed booking a business accepts or declines: there is no `host_confirms` and no `declined`.

**Cancel**: `cancelAppointment(input: { id, reason: CLIENT_CANCEL, notes, notifyClient: true })` in the Admin API.
Already cancelled answers `cancelled` without calling; started (`ARRIVED`, `ACTIVE`, `FINAL`, or past its start), a
no-show, or refused by Boulevard: `409`. Boulevard's own cancellation fee policy is not applied by this call (to
verify).

**Reschedule** (capability `reschedule`): a new offer for the same service, then in the Admin API
`appointmentRescheduleAvailableTimes(input: { appointmentId, date, tz })`, the `bookableTimeId` of the offered start,
and `appointmentReschedule(input: { appointmentId, bookableTimeId, sendNotification: true })`. Boulevard moves the
same appointment, so `id` and `previous_id` are the same. Moving keeps the person: an offer for another person is
refused (400). A location without `allowOnlineRescheduling`, or an appointment that is not `BOOKED`/`CONFIRMED` or has
started: `409`.

## What is verified, and what is not

**Read in Boulevard's official developer documentation** (https://developers.joinblvd.com, December 2026; the portal
is a single-page app, so its pages were read from the content it ships): API Versioning (2020-01 frozen, 2026-06
current, URL paths); Client API overview (endpoints); Client API Authentication and Client Credentials M2M (token
endpoint, parameters, `resource`, 24-hour tokens, error codes); App Registration and Install Flow (Enterprise tier,
manifest, offline apps, Custom Apps); Booking an Appointment (steps 1 to 7, scopes); Querying available dates and
times (sequential queries, `BlvdError` format, `CART_TIME_NOT_AVAILABLE`, `CART_MISSING_ITEM_TIME`, 30-minute
reservations); Rate Limiting (429, `Retry-After`, per-IP quota on the Client API).

**Checked against Boulevard's published schemas**: the 2026-06 Client API and Admin API GraphQL schemas (the
introspection the portal's API reference is built from). Every operation in [`src/boulevard.ts`](src/boulevard.ts)
was validated against them with graphql-js: names, arguments, input fields and selected fields, including
`Money` (minor units, currency "specified separately"), `CartAvailableBookableItem.staffVariants`,
`Cart.features.paymentInfoRequired`, `CartItem.lineTotal`, `AppointmentState`, `AppointmentCancellationReason` and
`Business.customBookingUrl`.

**Built and tested here against a stand-in only.** The stand-in ([`test/helpers.ts`](test/helpers.ts)) answers the
documented operations with the schema's shapes and computes times from weekly hours and each person's appointments
across a clock change; it is not Boulevard (no Precision Scheduling, add-ons or options).

### Verify against a real account (a sandbox business)

1. That a machine-to-machine app's client credentials token for the **Client API** books for a new client with
   `clientInformation` (the docs show the anonymous token for that; a client credentials token "without a
   blvd_client_id ... has no client identity — like an anonymous token").
2. The exact Admin API scope names for `appointment`, `node(Cart)`, `cancelAppointment` and
   `appointmentReschedule*`, and that `node(id)` returns a Client API cart id as an Admin `Cart` with `appointments`.
3. The `DateTime` format of `cartBookableTimes.startTime` (an offset is assumed and read either way) and that
   `cartBookableTimes` with `tz` lists the times of that date in `tz`.
4. Whether `lastName` is required (a one-word name sends `firstName` only), and the exact codes for a refused name or
   phone.
5. That `lineTotal` before a time is reserved is the price the client pays (taxes included), and whether
   `listPriceRange` is the price before tax.
6. That `cancelAppointment` with `CLIENT_CANCEL` and the Admin API does not charge the business's cancellation fee,
   and what it answers for an appointment that has started.
7. That `appointmentRescheduleAvailableTimes` keeps the same staff, and that `appointmentReschedule` keeps the id.
8. That `checkoutCart` with `paymentInfoRequired: false` books without any payment method, and which locations or
   services ask for a card (`CART_MISSING_ITEM_PAYMENT_METHOD`).
9. Rate limits: one availability call is two mutations the first time (a cart, an item), then one dates query and
   one times query per date with times. `cartBookableDates`/`Times` carry a custom fixed cost.

## Limits

- **Access**: Enterprise tier and Boulevard's onboarding; no public self-serve sandbox. Not tested on a real business.
- **Countries**: Boulevard serves the United States and Canada; the currency is USD or CAD, named by the business.
- **No card**: a business whose online booking requires a card on file books on its own page (`partner_link`); the
  Tokenization API that would take a card is out of scope (payment is out of appt/1's draft).
- **Booking questions, add-ons, options, guests (group booking), classes, packages and memberships** are not
  offered; a service with a required booking question goes to the business's page.
- **One location per connection.**
- **Service ids** are Boulevard's global ids (`urn:blvd:Service:<uuid>`, 53 characters); one longer than appt/1's 64
  characters would not be offered.
- **No webhooks**: the state is read when BizPlug asks.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `BOULEVARD_HOST` | default `https://dashboard.boulevard.io` | `https://sandbox.joinblvd.com` for sandbox businesses. Every business's client secret is sent here: https only (http on localhost in development mode). One deployment serves one environment. |

`node src/server.ts` runs the adapter alone; `../../server.mts` (and the [Dockerfile](../../Dockerfile)) serves it with
the other adapters under `/boulevard`.
