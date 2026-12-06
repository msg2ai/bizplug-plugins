# resOS adapter (DRAFT reference for `table/1`)

**Status: DRAFT reference; deployed and listed, not yet tested on a real account.** This adapter serves a restaurant's [resOS](https://resos.com) table
reservations to its BizPlug plug-in by the [`table/1`](../../kit/contracts/table-1.md) DRAFT contract, built on the
[adapter kit](../../kit/README.md). From plug-in version 0.102.0 a restaurant connects `table/1` in the BizPlug portal
as a second partner integration beside its `order/1` one (Integrations, Table reservation systems), and its plug-in then
takes reservation requests through it. Nothing here has run against a real resOS restaurant yet: every test runs against a stand-in built from resOS's published
OpenAPI file, so connect it on a test plug-in first. See [Verify against a real account](#verify-against-a-real-account).

resOS is a table reservation system for restaurants, cafés and bars. Its REST API is documented in one OpenAPI file,
https://resos.com/openapi.json ("Resos REST API" 1.2, base `https://api.resos.com/v1`), read for this adapter in
December 2026.

| Listing | Contract | Answers at | What a restaurant gets |
| --- | --- | --- | --- |
| [`resos.json`](listing/resos.json) | `table/1` | `<ADAPTER_BASE_URL>/resos` | Open times worked out from its resOS opening hours and bookings, a signed offer for one time, and reservations sent to resOS as requests it confirms (or confirmed at once, if it chooses) |

BizPlug runs this adapter at `https://adapters.bizplug.ai/resos`. Its listing is published as
`community/integrations/resos.json` (from the draft in `listing/`), so a restaurant can connect it.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/restaurants/resos
npm run demo        # the adapter on 127.0.0.1 with a stand-in for resOS, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real resOS, on your machine (needs a restaurant's API key)
```

`npm run demo` connects, reads the restaurant and a day's open times, gets a signed offer, makes a reservation (twice:
one offer makes one booking), reads its state and cancels it. `npm run demo -- --keep` keeps serving and prints a
connection token for the conformance runner.

## What a restaurant needs

- A resOS account with the **REST API add-on active on a paid plan**. Without it resOS answers 403
  (`api_addon_inactive`) and connecting says so.
- **Opening hours** set in resOS. A restaurant without any cannot connect: there would be no time to offer.
- Seating areas marked **bookable online** in resOS, when it wants guests to choose an area or wants party sizes
  checked against its tables.

## Connecting

`connect.kind: "fields"`. The adapter checks the key with `GET /healthcheck` (which names the restaurant's id), reads
the opening hours, and seals the key with the settings into the connection token. Nothing is stored.

| Field | | |
| --- | --- | --- |
| `api_key` | required | From resOS: **Settings, API integration**. Sent as HTTP Basic, the key as the username and an empty password, as resOS documents. Never leaves the sealed connection token. |
| `time_zone` | required | The restaurant's IANA zone (`Europe/Copenhagen`). resOS's opening hours are local minutes and its API names no zone. |
| `confirmation` | optional | `request` (default): bookings arrive with `status: "request"`, for the restaurant to confirm in resOS; the method is `host_confirms`. `approved`: bookings are made confirmed; the method is `instant`. |
| `currency` | optional | Default `EUR`. table/1's location needs a currency and resOS's API has none. Nothing is charged. |
| `restaurant_name` | optional | Empty: the `restaurant.name` resOS embeds in the most recent booking, else "resOS restaurant". The API has no restaurant endpoint. |
| `lead_minutes` | optional | Default 60: the shortest notice for a table. |

## How resOS maps to `table/1`

**Availability** (`GET /openingHours`, `GET /tables`, both kept five minutes; `GET /bookings` of the day's hours on
every call). resOS's own `GET /bookingFlow/times` would be the natural source, but its documented answer is "an array
of objects" with no fields named, so the adapter does not read it and works the times out from what is documented:

- **Which hours apply to a date**: the special hours (`special: true`) that cover it (`range` `single` on `date`;
  `period` from `date` to `endDate`; `interval` within that span on weekday `day`) replace the weekday's regular
  hours (`day` 1 = Monday ... 7 = Sunday). A special hour with `isOpen: false` closes the day. Hours with a `mode`
  other than `restaurant` (a webshop's) and deleted ones are ignored.
- **The times**: one every `seating.interval` minutes (30 when it is not set) from `open` while a seating still fits
  before `close`; `close` above 1440 runs past midnight. Each time names its opening hour as the `shift`.
- **Full**: the bookings that hold a place (`request`, `approved`, `confirm`, `arrived`, `seated`, `left`,
  `closed`; not `declined`, `canceled`, `deleted`, `no_show` or `waitlist`) are counted against the hour's
  `maxGuests` and `maxBookings` (the bookings with that `openingHourId`, or with none and inside the hours), and
  against `maxGuestsInterval` and `maxBookingsInterval` (those starting in that seating interval). With
  `onlyCountOnlineBookings`, only bookings from `website`, `google`, `facebook`, `instagram` and `api` count.
- **party_too_large**: no table or table combination (`seatsMax`) in an area that is `bookable` and `bookableOnline`
  seats the party. With no seats listed, no size is refused here.
- **too_soon**: before now plus `lead_minutes`.
- **Duration**: `durationByPeople` for the party when `useDurationByPeople`, else `seating.duration`; left out when
  neither is set.
- **Areas**: the areas bookable online, offered as `areas`; a chosen one goes to resOS as `areaId`.

This is indicative, as table/1 says: resOS checks its tables again when the booking is made (`forceInsert` is never
sent), and a booking it refuses answers `409 unavailable`.

**Quote** (`POST /v1/quote`): the time as availability shows it now; a signed offer (10 minutes) with the local time,
the duration, the opening hour and the method, or `unavailable` with the reason and up to three open times nearby.

**Reservation** (`POST /v1/reservation`): `POST /bookings` with `people`, `dateTime` (UTC, `YYYY-MM-DD HH:mm`, which
takes precedence over a local date and time), `guest` (name, email, phone; email notifications on, SMS off),
`status` (`request` or `approved`, as connected), `source: "api"`, `comment` (the customer's note), `areaId`,
`openingHourId`, `duration`, and `metadata: { externalId: "bizplug-<offer key>", source: "BizPlug" }`. The time is
checked again first. One offer makes one booking: the kit's `placeOnce` claims the offer, and a booking an earlier
attempt made (its answer lost) is found by `GET /bookings?customQuery=metadata.externalId:<mark>` before anything is
sent. A `422` from resOS (no table, a blocked date, or a restaurant no longer taking online bookings) answers `409
unavailable` and makes nothing.

| table/1 state | resOS booking `status` |
| --- | --- |
| `requested` | `request`, `confirm` (awaiting the guest), `waitlist` |
| `confirmed` | `approved` |
| `seated` | `arrived`, `seated` |
| `completed` | `left`, `closed` |
| `no_show` | `no_show` |
| `declined` | `declined` |
| `cancelled` | `canceled`, `deleted` |

`DELETE /v1/reservation/{id}` sends `PUT /bookings/{id}/cancel` while the booking is requested or confirmed; again is
the same answer; seated, completed, no-show or declined answers `409`.

**Errors and limits.** 401 and 403 answer `unauthorized` (connect again; or the add-on ended). resOS allows 60 calls a
minute, per IP address today (so every restaurant one deployment serves shares it) and per key on its new backend, with
daily and hourly write quotas there too: a 429 answers `upstream_unavailable` with resOS's `Retry-After`. Errors are
read as plain text (today) or as `{ error, code }` (the new backend).

## What is verified, and what is not

**Read in resOS's OpenAPI file** (December 2026): the base URL, HTTP Basic with the key as username, `/healthcheck`,
`/openingHours` and its fields (minutes, `day` 1-7, `special`, `range`, `date`, `endDate`, `isOpen`, `mode`,
the limits, `seating`, `durationByPeople`, `areas`), `/tables` and its areas, tables and combinations, `/bookings` with
`fromDateTime`, `toDateTime`, `skip`, `limit` (100 at most), `sort` and `customQuery`, `POST /bookings` and its body
and `422` answers, `GET /bookings/{id}`, `PUT /bookings/{id}/cancel`, the booking statuses, sources and fields, the
rate limits, the error forms and the REST API add-on.

**Not documented, worked out here, to verify:**

1. What `GET /bookingFlow/times` answers. If it names times and their availability, it should replace the derivation
   above (it would also see table assignment, which the adapter does not).
2. That special hours replace the weekday's regular hours for their dates (read so here), and what an `interval`
   special hour's weekdays are written as (read here as `day`).
3. The last bookable time: here a seating interval before `close`. And the step when `seating` is not set (30 here).
4. Whether `onlyCountOnlineBookings` counts the sources listed above, and whether `maxGuestsInterval` counts bookings
   starting in the interval (read so) or those overlapping it.
5. That `customQuery=metadata.externalId:<mark>` filters on a nested metadata field (the documented examples filter
   `guest.phone`). The adapter also checks the mark on what comes back, so a filter that is ignored cannot match the
   wrong booking; it only costs the retry check.
6. The form of a booking's `dateTime` in answers (read as ISO with or without `Z`, or `YYYY-MM-DD HH:mm`, all as UTC).
7. That `status: "approved"` from the API is accepted for a restaurant that confirms by hand in its own booking page.

## Verify against a real account

With a resOS restaurant that has the REST API add-on (a test restaurant, never one taking real guests):

1. `npm run dev`, then connect with the real key and zone:
   `node ../../kit/bin/conform.ts http://127.0.0.1:8787/resos --contract table/1 --dev --insecure-local --field api_key=<key> --field time_zone=Europe/Copenhagen`
   (no `--write` first).
2. Compare `GET /v1/availability` for a few days, a closed day and a special day with resOS's own booking page for the
   same party sizes; call `GET /bookingFlow/times` by hand and record its answer (point 1 above).
3. Then `--write` on the test restaurant: check the booking in resOS (status, time in the restaurant's zone, the
   guest, the comment, the area, the metadata), that the guest's email arrives or not, and that the cancel shows.
4. Make the same reservation call twice, and once with the network cut after sending: one booking each time.
5. Book a time until resOS refuses (a full seating, a too-large party) and check the `409`.
6. Watch the rate-limit headers during a busy minute.

## Limits

- No deposit, card guarantee or prepayment (resOS's `payment`): table/1 has no money in this draft.
- No custom fields (a restaurant may require some in its own booking page; the API does not demand them).
- No webhooks: resOS documents them as not live yet. A restaurant's decision is seen when BizPlug asks for the state.
- Waitlist bookings are not made; a waitlisted booking reads as `requested`.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `RESOS_API_BASE` | default `https://api.resos.com/v1` | resOS's API. Every restaurant's key is sent here: https only. |

`node src/server.ts` runs the adapter under its id.
