# SimplyBook.me adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed but not listed, so not connectable yet.** BizPlug's listing check accepts
[`appt/1`](../../kit/contracts/appt-1.md), and from plug-in 0.100.0 a business can connect an `appt/1` integration
under Partner integrations and the plug-in uses it when answering customers; but this adapter, though deployed, is not listed, and nothing here has run against a real SimplyBook.me account: every test and the demo run against a stand-in
built from SimplyBook.me's published API documentation. See [What is verified](#what-is-verified-and-what-is-not).

[SimplyBook.me](https://simplybook.me) is online booking software for service businesses (salons, clinics, fitness,
tutoring, consulting and many more). A company has services, performers ("providers": people, rooms, equipment) and a
booking site at `<company login>.simplybook.me`. Its developer API is JSON-RPC 2.0:
https://simplybook.me/en/api/developer-api/tab/doc_api, with response examples at
https://help.simplybook.me/index.php/Company_public_service_methods.

| Listing | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/simplybook.json`](listing/simplybook.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/simplybook` | Its SimplyBook.me services and performers, the real open times in the plug-in, bookings made in SimplyBook.me (at once, or for the business to approve), paid services on its own booking site; state, moving, and cancelling when the business allows it |

BizPlug runs this adapter at `https://adapters.bizplug.ai/simplybook`. The listing still waits in `listing/` (not at the
top of `community/integrations/`) until the adapter has been tested on a real SimplyBook.me account; a separate pull
request then publishes it as `community/integrations/simplybook.json`. It passes BizPlug's listing check
(`integrations/integration-listing-check.ts`) as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/appointments/simplybook
npm run demo        # the adapter on 127.0.0.1 with the stand-in, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run demo -- --keep    # then, in another terminal:
node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract appt/1 --dev . --insecure-local --write \
  --field company_login=studiogent --field api_key=0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef \
  --field secret_key=fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210 \
  --field user_login=admin@studio.example --field user_api_key=api_user_key_4f2a9c7d1e8b
```

(Those values are the stand-in's own, in `test/helpers.ts`; they open nothing real.)

Against a real account: `npm run dev`, then `npm run play -- company_login=... api_key=... secret_key=...`
(`scripts/play.ts`; `--book attendee=<your email>` also books the first open time and cancels it again).

## What a business needs, and how it connects

1. A SimplyBook.me company, with the **API** Custom Feature turned on (admin: Custom Features / Plugins > API).
   Which plans include it was not confirmed.
2. On that feature's settings page: the **API key** and the **API secret key**.
3. Optional: a user's **login** and an **API User Key** (Settings > API User Keys, it starts with `api_user_key_`).
   Only with these can a customer cancel through BizPlug, because SimplyBook.me's public API has no cancel call.
   A user's password is never accepted here.

The connect form (`connect.kind: "fields"`) asks for `company_login`, `api_key`, `secret_key`, and optionally
`user_login` with `user_api_key`, and `time_zone`. The adapter asks SimplyBook.me for a token with them
(`getToken`, and `getUserToken` when a user was given), reads the company, its services and its Custom Features,
and refuses with a sentence the business can act on when something is wrong. Everything is sealed into the
connection token; the adapter keeps no copy. The secret key cannot be checked at connect (SimplyBook.me only uses it
for signatures on bookings), so a wrong one shows at the first state read as a 401 "connect again".

Tokens SimplyBook.me hands out are kept in memory for 20 minutes per set of credentials and asked for again at once
when SimplyBook.me answers "Access denied" (-32600). How long its tokens really last is not documented.

## How SimplyBook.me maps to appt/1

| appt/1 | SimplyBook.me |
| --- | --- |
| `GET /v1/location` | `getCompanyInfo`: name, address (`address1`, `address2`, `city`, `country_id`), `phone`, `web`, `timezone`. `booking_url` is `https://<login>.simplybook.me`. No `hours`: SimplyBook.me gives a work calendar per date, not weekly hours, and the contract says hours are for showing only. |
| time zone | `getCompanyInfo.timezone`, written `"Europe London"` in the documented example: read as `Europe/London`. The connect field `time_zone` overrides it. |
| `GET /v1/services` | `getEventList(true, false, -1)`: visible services, classes left out. Inactive (`is_active: "0"`) or non-public ones are not offered. `duration` is `duration_minutes`. Recurring services (`is_recurring: "1"`) are listed with `bookable_online: false`: a booking there is a series. |
| `price` | `price` and `currency` (`"300.0000"`, `"UAH"`), read exactly in minor units. A price of `0` or none is `null` (SimplyBook.me does not say "free" apart from "no price set"). |
| `methods` | With the **Accept payments** Custom Feature (`paid_events`) a service with a price is paid when booking, so it is `partner_link` (the company's booking site, `payment: "on_booking_page"`). Else with **Approve booking** (`approve_booking`) it is `host_confirms`; else `instant`. At the quote, a service whose **Additional fields** include a required question without a default goes to `partner_link`: BizPlug cannot answer it. |
| `GET /v1/staff`, `staff_ids` | `getUnitList(true)` and each service's `unit_map` (its performers; none means any). |
| `GET /v1/availability` | `getStartTimeMatrix(from, to, eventId, unitId or null, 1)` for the company dates that cover the local days asked; each `H:i:s` is the company's local time and is turned into UTC. A time that does not exist on a spring-forward night is dropped. Without `staff`, `unitId` is null (the documented "Any employee" flow). |
| `POST /v1/quote` | The same open times for the day asked: a signed offer when the time is one of them, else `not_open` with the three nearest. |
| `POST /v1/appointment` | `book(eventId, unitId, date, time, { name, email, phone }, {}, 1)` in the company's time. Without a chosen performer, `getAvailableUnits` picks the first free one of the service's. `require_fields` (`getCompanyParam`) decides whether a phone is required. The answer's `bookings[0]` gives the booking id and `hash`. `partner_link`: `https://<login>.simplybook.me/v2/#book/service/<id>/count/1/`, through the adapter's `/go/` link. |
| appointment id | `kit.refs.mint` over SimplyBook.me's booking id, its `hash`, the service and the performer: no record kept. |
| `GET /v1/appointment/{id}` | `getBookingDetails(id, md5(id . hash . secret))`. `-32080` (not found) reads as `cancelled`; `-32085` (signature) as 401. |
| `DELETE /v1/appointment/{id}` | The admin service's `cancelBooking(id)`, with the user's token. Without a user's key: `409`, the customer contacts the business. |
| `POST .../reschedule` | `rescheduleBook(id, sign, startDate, startTime, endDate, endTime, {}, 0)`: the same booking, the same performer, the same id. `null` from SimplyBook.me ("parameters not valid") is a 409. |

### States

| SimplyBook.me | appt/1 |
| --- | --- |
| booking not found (-32080) | `cancelled` |
| `is_confirmed` `"0"`, or `approve_status` `cancelled` | `cancelled` |
| `approve_status` `new` (Approve booking) | `requested` |
| otherwise, ended | `completed` |
| otherwise | `confirmed` |

`declined` and `no_show` are never answered: what the public API gives does not tell them apart.

### One offer, one booking

`placeOnce` makes a repeat answer the first booking. SimplyBook.me's public API cannot search bookings, so after an
attempt whose answer was lost the adapter checks the time: still open means nothing was made and it books; no longer
open means it may be that lost booking, and it answers 503 until the offer expires instead of booking again. (A
performer with a quantity above 1 still shows the time open after one booking: there a lost answer could, in theory,
be booked twice. Not handled.)

## What is verified, and what is not

Verified: only against the stand-in in `test/helpers.ts`, written from the documentation above: 14 tests, the demo,
and the kit's conformance runner (`--contract appt/1 --write`: all 27 checks passed, 2 warnings about running on
127.0.0.1).

Written from the documentation, **not verified** on a real account:

- The response of `getBookingDetails` is not documented. The adapter reads `start_date_time`, `end_date_time`,
  `is_confirmed` (or `is_confirm`) and `approve_status` from it, by analogy with the `book` response.
- `getCompanyInfo.timezone`'s exact form ("Europe London" in the example) and how multi-word zones are written.
- That `getStartTimeMatrix` with `unitId` null gives the times of any performer when the Any Employee feature is off.
- That `getEventList`'s `unit_map` is an object keyed by performer id (the docs' JavaScript example reads it as a list;
  both are accepted).
- `getPluginStatuses` answering a map of names to booleans; the Custom Feature names `approve_booking`, `paid_events`,
  `event_field` come from the documented identifier list.
- Which JSON-RPC error codes `book` answers for a time that was taken (any refusal is checked against the open times).
- That `rescheduleBook` keeps the booking's id and hash, and its answer's form.
- The booking site's deep link `/v2/#book/service/<id>/count/1/`.
- How long tokens last, the rate limits, and which plans include the API.
- Accounts on another API host than `user-api.simplybook.me` (the docs mention a `getServiceUrl(companyLogin)` call).

### To verify against a real SimplyBook.me account

1. Turn on the API Custom Feature; note the API key and secret key; create an API User Key for a user.
2. `npm run dev`, then `npm run play -- company_login=... api_key=... secret_key=...`: compare the company name,
   time zone, services, durations and prices with the admin.
3. Compare a week of open times for one service (and with `staff=`) with the booking site, including a day after a
   clock change.
4. Turn Accept payments, Approve booking and Additional fields on and off: check `methods` follow.
5. `--book attendee=<your email>`: check the booking in the admin (time, performer, client), and the state the
   adapter reads (`getBookingDetails` fields).
6. With Approve booking on: book, check `requested`; approve in the admin, check `confirmed`; cancel one, check
   `cancelled`.
7. Reschedule a booking through the adapter; check SimplyBook.me kept the same booking id and the hash still signs.
8. With `user_login` and `user_api_key`: cancel through the adapter; without them: check 409.
9. Open the `partner_link` URL: it should open the service on the booking site.
10. Let a token sit for an hour, call again: the adapter should renew it.
11. Write what you found in this README and correct `src/system.ts` and `test/helpers.ts` together.

## Limits

- One location per connection; classes, group bookings (count above 1), recurring series and products are not
  offered.
- The customer's note is not passed to SimplyBook.me: the public `book` call has no free-text field (only the
  business's own additional fields).
- No `hours` in the location answer.
- Cancelling needs a user's API User Key; without one customers cancel by contacting the business.
- A moved appointment keeps its performer.
- One API host per deployment (`SIMPLYBOOK_API_BASE`), and one booking-site domain (`SIMPLYBOOK_SITE_DOMAIN`,
  default `simplybook.me`).

## Deploy

As every adapter on the kit ([its README](../../kit/README.md#deploy)): `ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY`,
`CONNECTION_SECRET_KEY`, and a `STORE_URL` when more than one instance runs. Its own settings:

| Variable | Default | |
| --- | --- | --- |
| `SIMPLYBOOK_API_BASE` | `https://user-api.simplybook.me` | The JSON-RPC host: `/login`, `/` and `/admin/` are under it. https only outside your machine. |
| `SIMPLYBOOK_SITE_DOMAIN` | `simplybook.me` | The domain of a company's booking site, for `booking_url` and `partner_link`. |

`npm start` in this folder, or with the other adapters in one process: `node server.mts` in `community/integrations`.
