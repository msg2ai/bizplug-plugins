# Checkfront adapter (DRAFT reference for `rental/1`)

**Status: DRAFT reference, deployed and listed.** A [`rental/1`](../../kit/contracts/rental-1.md) adapter for
[Checkfront](https://www.checkfront.com), built on the [kit](../../kit/README.md). BizPlug's listing check knows `rental/1`, and a business can connect a `rental/1` integration under Partner
integrations in the BizPlug portal (plug-in 0.100.0), but the plug-in does not read it yet when answering customers: it
keeps using the business's published rates. This adapter is deployed and listed, but nothing here has run against a real Checkfront account: every test runs
against a stand-in built from Checkfront's published API 3.0 reference (https://api.checkfront.com). See
[Verify against a real account](#verify-against-a-real-account).

Checkfront is booking software for rentals, tours and activities (bikes, boats, kayaks, equipment, rooms). This
adapter covers its **rentals**: items rented by the day or by the hour. Its tours and timeslots are `activity/1`'s
shape and are not served here.

| Listing (draft) | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/checkfront.json`](listing/checkfront.json) | `rental/1` | `<ADAPTER_BASE_URL>/checkfront` | Its Checkfront items rented by the day or the hour, availability for the customer's times, Checkfront's own total (taxes shown) signed, and bookings made in Checkfront for the business to confirm, their state and cancelling |

BizPlug runs this adapter at `https://adapters.bizplug.ai/checkfront`. Its listing is published as `community/integrations/checkfront.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes the listing check as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/rentals/checkfront
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Checkfront, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real Checkfront, on your machine (needs an account's API key and secret)
```

Conformance against the demo (stand-in):

```bash
PORT=8790 npm run demo -- --keep
node ../../kit/bin/conform.ts http://127.0.0.1:8790 --contract rental/1 --dev --insecure-local \
  --field host=velo --field api_key=3be98641f0745b6fe7dacc2df947adbc1da7312d \
  --field api_secret=4c4d598a5d940f08fdb435b69af986c70f2206dd --write --listing listing/checkfront.json
```

(Those are the stand-in's own key and secret, copied from Checkfront's documentation example; they open nothing.)

## What a business needs

- A **Checkfront account** with an active subscription ("Use of the API requires an active Checkfront subscription":
  Getting Started). Checkfront's plans and whether a trial reaches the API are not confirmed here.
- **Items** rented by the day (`unit` D) or by the hour (`unit` H), enabled (`status` A).
- A **token pair**: in Checkfront, Manage > Developer > New Application; open the new application to see its API key
  and API secret (Connecting to the API: Setting Up Your Application).
- A **booking form** where staff need fill in nothing beyond name, email, phone and note (Manage > Layout > Booking
  Form; see Connecting).

## Connecting a business

`connect.kind: "fields"`:

| Field | | |
| --- | --- | --- |
| `host` | required | The account's address: `yourcompany.checkfront.com`, `https://yourcompany.checkfront.com/` or only `yourcompany`. Only hosts under `checkfront.com` or `bookingplatform.app` are accepted (`CHECKFRONT_DOMAINS`): the key pair is sent there. |
| `api_key`, `api_secret` | required | The application's token pair, sent as HTTP Basic (key as user name, secret as password). Never leave the sealed connection token. |
| `resource_type` | optional | What the items are, for the assistant: `equipment` (default), `vehicle`, `desk`, `office`, `meeting_room`, `day_pass`, `venue`, `court`, `other`. |
| `quantity_param` | optional | The id of the booking parameter that counts how many are rented (Manage > Settings > Configure). Default `qty`. |
| `lead_minutes` | optional | The shortest time from now a rental can start. Default 60. |

At connect the adapter reads `GET /company`, `GET /item` and `GET /booking/form`. It refuses an account whose currency
cannot be stated exactly, whose time zone it does not know, that has no day or hour item, or whose booking form makes
staff fill in a field this adapter cannot (it names the fields). Nothing is stored: the connection is sealed in its
token.

## How Checkfront maps to the contract

Every call: `https://<host>/api/3.0/...`, `Authorization: Basic base64(key:secret)`, `Accept: application/json`; GET
parameters in the query, POST bodies form-encoded (Request Formatting). Redirects are never followed.

| rental/1 | Checkfront API 3.0 |
| --- | --- |
| `GET /v1/locations` | One location, id `main`: `GET /company` (`name`, `timezone`, `currency_id`, `address`, `city`, `postal_zip`, `country_id`, `phone`). API 3.0 has no branches |
| `GET /v1/resources` | `GET /item` (unrated): items with `status` A and `unit` D or H. `item_id` is the id; `summary` as plain text; `image[].url` (https) as `image_urls`; `stock` as `quantity` (left out when `unlimited`); one in stock is a `resource`, more a `category`. D: `spans: ["days"]`, 1,440 minutes; H: `spans: ["hours"]`, 60 minutes. **`rates` is empty**: an unrated item has no price in API 3.0, and `prices_include_tax` says nothing about rates that are not there |
| `GET /v1/availability` | `GET /item` rated: `item_id` (comma-separated), `start_date`/`end_date` (YYYYMMDD), for hour items `start_time`/`end_time` (local HH:MM), `param[<quantity_param>]`. Free when `rate.status` is `AVAILABLE` and `rate.available` ≥ the quantity; else `booked`. `quantity_available` is `rate.available` (not for unlimited items). No free windows |
| `POST /v1/quote` | `GET /item/{id}` rated as above (the SLIP), then `POST /booking/session` with `slip[]`: Checkfront's `sub_total`, `tax_total` (added: a tax line `included: false`), `tax_inc_total` (included: informational), `discount` and `total`. The rental line is the session line's `item_total`. Quoted only when every amount is exact in the currency's minor unit, the line equals `sub_total`, `discount` is 0, no other line costs anything, and `total` = `sub_total` + `tax_total`; else `unknown`. Then `POST /booking/session/end`: a quote holds nothing |
| `POST /v1/book` (`host_confirms`) | `GET /booking/index` (`customer_email`, `item_id`, `created_date=>`the quote's time) first: a booking an earlier attempt made is answered, not made twice. Else rated again and a new session; its `total` must be the one signed (or `409`, the session closed). `POST /booking/create` with `session_id` and `form[customer_name]`, `form[customer_email]`, `form[customer_phone]`, `form[note]` (the customer's note and "Booked through BizPlug."). Answers `requested` |
| `GET /v1/book/{id}` | `GET /booking/{code}` (the code sealed in the id); `status_id` mapped below. Checkfront's booking dates are not the hours rented, so `start`/`end` are left out |
| `DELETE /v1/book/{id}` | `POST /booking/{code}/update` with `status_id=STOP`. Already `STOP`/`VOID`: `cancelled` again. Once the booking's start date has come: `409` |

Day items are rented in **24-hour periods**: `[start, end)` is ceil(hours / 24) days counted from the start's local
date, and Checkfront's dates are inclusive (a one-day rental has `start_date` = `end_date`, as its rated example).
Hour items must be whole hours (`too_short` otherwise).

| rental/1 state | Checkfront `status_id` (the defaults) |
| --- | --- |
| `requested` | `PEND`, `WAIT`, and any custom status |
| `confirmed` | `HOLD`, `PART`, `PAID` |
| `cancelled` | `STOP`, `VOID` |

`instant` is not offered: Checkfront gives a new booking the status the account is set to give, and the business
confirms it there.

## What is verified, and what is not

**Read in the official docs** (api.checkfront.com, December 2026; API 3.0 is in maintenance mode, API 4 will replace
it): token pairs from Manage > Developer as HTTP Basic; the 301 to a `bookingplatform.app` address for moved
accounts; form-encoded POSTs; the response envelope and `request.status: "OK"`; 429 with `Retry-After`; `company`'s
fields; `booking/form`'s fields with `layout.staff.required`; `item` unrated and rated (`start_date`, `end_date`,
`start_time`, `end_time`, `item_id`, `param[...]`, `rate.status` `AVAILABLE`, `rate.available`, `rate.slip`,
`sub_total` as a decimal string); `booking/session` with `slip` and its totals and lines (`item_total`, opted-out
packages at 0.00); `booking/session/end`; `booking/create` with `session_id` and `form[...]`; `booking/index` with
`customer_email`, `item_id`, `created_date` and the `>` prefix; `booking/{code}/update` with `status_id` and the default
statuses; the `items` key of a rated list (the official PHP SDK's cart example).

**Not shown in the docs, assumed here (UNVERIFIED)** and answered so by the stand-in:

1. booking/create's answer: the code is read from `booking.code`, `booking.id`, `request.data.code` or
   `request.data.booking_id` (the PHP SDK only reads `request.status` and `request.data.url`).
2. `GET /booking/{code}`'s answer: a `booking` object with `code` and `status_id` (as booking/index), and a unix
   `start_date`.
3. Errors: `request.status` other than `OK` with `request.error.details` (the SDK's cart example), and 401 or 403 for a
   key pair Checkfront refuses (the FAQ gives messages, not status codes).
4. `rate.status` values other than `AVAILABLE` (the docs show only that one).
5. Unit codes: only `D` is shown; `H` for hourly items is assumed, and `start_time`/`end_time` sent as local `HH:MM`.
6. That `qty` is the quantity parameter of an account (it is in the rated example's `query.param`).
7. That `STOP` is the cancelled status (the docs list the default codes without names).

## Verify against a real account

1. Make a token pair (Manage > Developer > New Application) and connect with `npm run dev` and
   `node ../../kit/bin/play.ts` (or conform without `--write`): `GET /company`, `GET /item`, `GET /booking/form` answer.
2. A rated `GET /item/{id}?start_date=...&end_date=...&param[qty]=2` for a day item: the dates counted as this
   adapter counts them (24 hours = one day); `rate.status` values when sold out.
3. The same for an hour item: its `unit` code, and the `start_time`/`end_time` format Checkfront accepts.
4. `POST /booking/session` with the SLIP: `sub_total`, `tax_total`, `tax_inc_total`, `total` as strings, and which
   lines packages add.
5. `POST /booking/create` (on a test item): the exact answer, where the booking code is, the status a new booking
   gets, and that `form[note]` is kept.
6. `GET /booking/{code}`: its fields (`status_id`, `start_date`).
7. `POST /booking/{code}/update?status_id=STOP`: that it cancels and frees the item, and whether `notify` should be
   sent.
8. `GET /booking/index?customer_email=...&item_id=...&created_date=>...`: that the filters combine as documented.
9. Errors: the HTTP status and body for a wrong key pair, an unknown booking, and booking/create refused.

## Limits

- Day (`D`) and hour (`H`) items only; nightly items, timeslots, packages and parent/child item groups are left out.
- No extras (Checkfront's packages and add-ons have their own SLIPs), no discounts or promo codes (a session with a
  discount is not quoted), no deposits (API 3.0's item has no deposit field; the session's `deposit` is not read).
- One location: API 3.0 has no branches. No one-way rentals.
- `host_confirms` only; no `instant`, no `partner_link`.
- A booking form that requires more of staff than name, email, phone and note cannot be connected.
- No webhooks (Checkfront has them; `rental/1` has none yet).
- API 3.0 is in maintenance mode; API 4 (apiv4.checkfront.com) is not covered.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `CHECKFRONT_DOMAINS` | default `checkfront.com,bookingplatform.app` | The domains a business's Checkfront address may be under. Every key pair is sent to its address: https only. |

`node src/server.ts` runs it; in the folder's shared server it would answer under `<ADAPTER_BASE_URL>/checkfront`.
