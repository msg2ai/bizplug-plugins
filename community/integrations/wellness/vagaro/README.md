# Vagaro adapter (DRAFT reference for `appt/1`, read-only)

**Status: DRAFT reference; BizPlug runs it at `https://adapters.bizplug.ai/vagaro` and its listing is published as
`community/integrations/vagaro.json` (from the draft in `listing/`), so a business can connect it. Connect it on a test
plug-in first:** nothing here has run against a real Vagaro business: Vagaro's API is enabled per business on request, and this adapter was built from Vagaro's **public**
developer documentation alone (https://docs.vagaro.com), with a stand-in for its API. See
[What is verified](#what-is-verified-and-what-is-not).

[Vagaro](https://www.vagaro.com) is salon, spa and fitness software: hair and nail salons, barbers, spas, med spas and
studios book their services and staff in it, and customers book on the business's Vagaro page
(`https://www.vagaro.com/<business>`).

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/vagaro.json`](listing/vagaro.json) | `appt/1` | `<ADAPTER_BASE_URL>/vagaro` | Its Vagaro location, services (length, price), staff and **real open times** in its plug-in; the customer books the chosen time on the business's own Vagaro page (`partner_link`) |

**Why read-only.** Vagaro's public API has no call that makes, moves or cancels an appointment
([What Vagaro's API offers](#what-vagaros-api-offers)). It does search open times, so the plug-in can show real open
times and hand the customer to the business's own booking page, where Vagaro books it, with the card or deposit the
business asks for. The listing's `checkout` is `["partner_link"]` and there is no `reschedule` capability. If Vagaro
adds appointment creation, `instant` belongs in `book()` (src/app.ts).

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/wellness/vagaro
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Vagaro, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter alone on http://127.0.0.1:8787
```

## What Vagaro's API offers

Vagaro's "Public API's" (Enterprise Business API, v2): https://docs.vagaro.com/public/reference/api-introduction. Its
introduction lists five areas: employee management, locations, appointments (**retrieve** details), customers and
employees. Its changelog (https://docs.vagaro.com/public/reference/changelog-1) has "Searching Appointment
Availability" since September 9, 2025 and "Retrieving services" since July 21, 2025. No page documents creating,
rescheduling or cancelling an appointment, nor a location's time zone or opening hours (only
[update-working-hours](https://docs.vagaro.com/public/reference/update-working-hours), which writes an employee's).

Every call this adapter makes, all `POST` under `https://api.vagaro.com/{region}/api/v2`:

| Call | Used for | Documentation |
| --- | --- | --- |
| `/merchants/generate-access-token` `{ clientId, clientSecretKey, scope }` | an access token (`expires_in` 3600 in Vagaro's example), sent as the `accessToken` header on every other call | https://docs.vagaro.com/public/reference/generate-access-token |
| `/locations?pageNumber=&pageSize=` `{ businessId? }` | connect (which location), `/v1/location` (name, address, phone, website, `vagaroListingUrl`) | https://docs.vagaro.com/public/reference/retrieve-locations |
| `/services?pageNumber=&pageSize=` `{ businessId }` | `/v1/services`, and the service behind every other call | https://docs.vagaro.com/public/reference/retrieve-services |
| `/employees` `{ businessId, serviceProviderId }` | `/v1/staff`: one call per person who performs an offered service | https://docs.vagaro.com/public/reference/retrieve-employee |
| `/appointments/availability` `{ businessId, appointmentDate, bookingItems: [{ serviceId, serviceProviderIds? }] }` | `/v1/availability` and `/v1/quote`: one call per local day | https://docs.vagaro.com/public/reference/search-availability |

`region` is the subdomain of the business's Vagaro login (`us04`): https://docs.vagaro.com/public/reference/basics.
Every call above needs the scope `read access` (each page: "Required scope is "read access""), which is the only
scope the adapter asks for. Errors are `{ status, responseCode, message }`: 401 an expired or refused token
(`responseCode` 1034), 429 a rate limit (1038). No other Vagaro address is called.

## What a business needs

1. **API access enabled on its Vagaro account.** Vagaro's APIs are not on by default: the business asks Vagaro for
   them (Vagaro's announcement of its APIs and webhooks points to its Enterprise Sales Team: https://www.vagaro.com/en-au/pro/updates/webhooks). Which plans qualify,
   and how long approval takes, Vagaro's public pages do not say.
2. **Its client ID and client secret**, the client credentials "found within your Vagaro Developer Settings"
   (generate-access-token page); in the Vagaro web app that is Settings, Developers, APIs & Webhooks (as integrators
   describe it; Vagaro's public docs show no screenshot of it). They are the business's own: the operator of this adapter needs no
   Vagaro key, so the adapter declares no `needs`.
3. **Its region** (the login subdomain, `us04`) and **its time zone** (`America/New_York`): Vagaro's API answers open
   times as a local `"HH:MM"` on a date and states no time zone, so the business says which.
4. **A booking page**: its Vagaro listing (`vagaroListingUrl`, read at connect), or the address it gives in
   `booking_url`. A location not listed on Vagaro must give one.

## Connecting

`connect.kind: "fields"`:

| Field | Required | Checked |
| --- | --- | --- |
| `region` | yes | 2 to 3 letters and 1 to 3 digits (`us04`): it goes into the API path |
| `client_id`, `client_secret` | yes | printable, 4 to 512 characters; then a token is generated with them (refused: 400 "Vagaro refused this client ID and secret") |
| `timezone` | yes | an IANA zone this runtime knows |
| `business_id` | when the credentials open several locations | one of the locations `retrieve-locations` answers |
| `booking_url` | no | `https`, public host; default the location's `vagaroListingUrl` |

At connect the adapter generates a token, reads the locations (one, or the one named), and reads its services: a
location with no service that someone performs is refused. The connection token (prefix `vag_`) seals the region,
client ID and secret, business ID, name, time zone and booking page; nothing is stored anywhere else. Access tokens
are kept in memory until five minutes before Vagaro says they run out, and minted again once when Vagaro answers 401.
Credentials Vagaro no longer takes answer `401 unauthorized`: the business connects again.

## How Vagaro maps to appt/1

- **Ids.** appt/1 ids are `[A-Za-z0-9._:-]{1,64}`; Vagaro's are Base64-like (`GHvXsVLGaU~pX~fB~7w==`). An id that
  fits is used as it is, another as `h.` and 24 characters of its SHA-256. Ids are only matched against what Vagaro
  answers, never decoded.
- **Location.** `name`, `address` (`streetAddress`, `city`, `postalCode`, `countryCode`), `phone` (`businessPhone` as
  Vagaro has it), `website`, `booking_url`, the business's `timezone`, `methods: ["partner_link"]`. No `hours`.
- **Services.** Every `type: "Service"` (add-ons are left out) with at least one performer whose `durationMinutes` is
  5 to 720. `duration_minutes` is the length most performers give it (the shorter of equals); `category` is
  `parentServiceTitle` when it differs from the name; `staff_ids` its performers. `price` is a number only when
  `showOnlineStatus` shows the price (`...AndPrice`), `showPriceAsStartingPoint` is false, and every performer charges
  the same: `priceWithTax` (the price as the customer pays it; `price` when absent) in minor units of its `currency`.
  Otherwise `null`: BizPlug never names a price Vagaro does not state exactly. `bookable_online: true`, `methods:
  ["partner_link"]`.
- **Staff.** `retrieve-employee` for each performer of an offered service (at most 100, five at a time, read again
  every ten minutes): active (`isActive`) people booked online (`isOnlineBookingActive`), named `employeeFirstName
  employeeLastName`. Nothing else Vagaro answers about a person (email, phone, address, birthday) leaves the adapter.
- **Availability.** `search-availability` takes one `appointmentDate`, so the adapter asks once per local day of the
  range (five at a time), with `serviceProviderIds: [<person>]` when `staff` is given. Each `"HH:MM"` of `timeSlot` is
  read in the business's zone (a time that does not exist there, on the night clocks go forward, is left out), never
  before now, and shown in the zone asked. Times are merged across performers, with `staff_ids` those free. The
  slot's length is the service's, or the chosen person's own `durationMinutes`.
- **Quote.** The same search for the local day of the time asked: a signed offer when it is open, else `not_open`
  with the three nearest open times that day. With `staff`, the offer names the person (`serviceProvider` from the
  search) and that person's price. `booking.methods: ["partner_link"]`.
- **Appointment.** `partner_link` only: `{ state: "redirect", url }`, a link through this adapter's `/go/` (one hour)
  to the booking page; nothing is sent to Vagaro, and BizPlug sends no customer. The same offer answers the same
  again. Vagaro's public booking page takes no documented date or service parameters, so the link opens the
  business's page, not the chosen time: the customer picks the service and time there.
- **State and cancelling.** Nothing is made through this adapter, so no appointment id opens: `GET` and `DELETE
  /v1/appointment/{id}` answer `404 not_found`. The customer manages the booking with Vagaro.

## What is verified, and what is not

Verified: the adapter's tests (`npm test`) against a stand-in that answers with the shapes and example values of
Vagaro's documentation pages, and the kit's conformance check (`node ../../kit/bin/conform.ts`, 22 checks passed with
`--write`) against `npm run demo -- --keep`.

Not verified, because no Vagaro business with API access was available:

- Every answer of the real API. Where an answer is not in the documented form the call fails (`503`), and BizPlug
  falls back to the business's published hours.
- The values of `showOnlineStatus` beyond the documented examples (`ServiceAndPrice`, `ServiceOnly`,
  `AddOnAndPrice`): any value containing "Price" shows the price.
- Whether `search-availability` leaves out times already passed today (the adapter does in any case), and whether
  `timeSlot` steps match the booking page's.
- Whether services hidden from online booking appear in `retrieve-services`: the documentation does not say, and the
  answer has no "bookable online" field.
- The rate limit's size (Vagaro documents only the 429 answer).

## Limits

- One location per connection; a business with several connects each.
- No hours: Vagaro's API has none to read.
- No booking, moving or cancelling through BizPlug: the customer finishes on Vagaro.
- At most 200 services, 100 staff, 500 slots (appt/1's limits); a 14-day range is up to 16 Vagaro calls.

## Deploy

As every kit adapter (the kit's README: Deploy). Served with the others by `community/integrations/server.mts` under
`/vagaro`. Its one setting of its own: `VAGARO_API_BASE` (default `https://api.vagaro.com`; tests and the demo point
it at the stand-in).
