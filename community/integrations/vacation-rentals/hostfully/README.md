# bizplug-hostfully

An open-source adapter that serves a property manager's [Hostfully](https://www.hostfully.com) properties, open
nights, nightly prices and quotes to their [BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude. It speaks
BizPlug's [`stay/1`](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md) contract on one side
and Hostfully's API v3.3 on the other. Hostfully is a property management platform for vacation rentals.

**Not tested against a live Hostfully account.** Everything here is built from Hostfully's published API
documentation (https://dev.hostfully.com, read on 2026-12-11) and tested against a stand-in made from it. Read
"Limits" and "Not verified" before a business relies on it.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/vacation-rentals/hostfully
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Hostfully, then plays BizPlug's part: it connects,
lists the properties, reads a calendar, gets a signed quote and sends a booking request. Every request is signed the
way BizPlug signs, and nothing leaves your machine.

```
  ok    connect: "Hostfully: Casa Azul (2 properties)". The token is 182 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    units: 2 (Villa Azul, Garden studio)
  ok    calendar 6b0c8f2e-...: 21 of 21 days open, from 240.00 EUR a night
  ok    quote 6b0c8f2e-..., 2027-01-22 to 2027-01-24: 594.00 EUR, signed and verified; pay by host_confirms
  ok    book (host_confirms): requested, id bGVhZC0xMDAx...
  ok    the same quote booked again answers the same booking: one quote, one booking
```

With a real Hostfully account, still on your machine (use a sandbox or test agency first):

```bash
npm run dev                                                      # the adapter on http://127.0.0.1:8787, asking the real Hostfully
npm run play -- agency_uid=<your agency UID> api_key=<your key>  # in another terminal: BizPlug's part
```

`play` ends with a connection token. The kit's conformance runner and BizPlug's own test take it:

```bash
node ../../kit/bin/conform.ts http://127.0.0.1:8787 --contract stay/1 --dev --insecure-local --token <the token>
npx @bizplug/cli integration test http://127.0.0.1:8787 --insecure-local --token <the token>
```

Add `--write` (conform) or `--book --method host_confirms` (the CLI) only on an account where a test request does no
harm: it creates a real lead in Hostfully.

## Limits

Read these first.

- **Hostfully's documentation says an integration partner must not build on an agency API key**: "If you're an
  integration be careful to not to develop your integration against the provided agency Api Key. API behaves
  differently for Integration Partners than it does for Premium Customers" (dev.hostfully.com, Authentication). This
  adapter uses exactly that: the **agency API key of a business's own Premium account** (Agency Settings in
  Hostfully). It is not a Hostfully partner integration and has no OAuth connection to Hostfully. The business gives
  its own key, the key is sealed in its own connection token, and the business can revoke it in Agency Settings at any
  time. Hostfully's partner programme (an OAuth flow, partner Basic-auth secrets, a listing on its Integration Zone,
  production access granted by Hostfully) is a different thing that this repository does not do. Whether Hostfully's
  terms allow a business to hand its key to a third-party service is for the business to check with Hostfully.
- **A business needs API access in its Hostfully subscription.** Hostfully ties the key to "Premium" accounts.
- **There is no `bizplug_checkout`.** Hostfully's API has no hold that ends by itself (its inquiry hold lasts 24
  hours by default and is set in the agency's settings, not by the caller) and no way to record a payment that BizPlug
  took. A guest therefore books in one of two ways: on the business's own page, or by a request the host accepts. Nothing
  is ever charged by this adapter; `POST /v1/book/{id}/confirm` and `DELETE /v1/book/{id}` answer 400.
- **One currency per connection**, the agency's. A property priced in another currency is left out, and so is a
  currency whose minor unit differs between runtimes (HUF, COP, IDR and others).
- **Hotels and unit types are not offered.** Hostfully's multi-unit properties are booked by unit; only active single
  properties (`businessType` other than `HOTEL` and `UNIT_TYPE`) are listed, at most 50.
- **The offer has no night-by-night breakdown and no rules.** Hostfully's quote answers rent, fees and taxes in
  shapes this adapter cannot check against the total, so it signs the total only.

## What a business needs

- A Hostfully **Premium** account with API access.
- Its **agency UID** and **API key**, both in Agency Settings in Hostfully.
- Active properties that say their maximum number of guests, priced in the agency's currency.
- Optionally its own booking page.

## How to connect

In the BizPlug portal, under Partner integrations, the business fills in:

| Field | What it is |
| --- | --- |
| `agency_uid` | The UID of its Hostfully agency. |
| `api_key` | The agency's API key. |
| `booking_url` (optional) | Its own booking page, `https`. It may hold `{property_id}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`; a page without placeholders is opened as it is. With it, a quote also offers a booking link there. |

At connect the adapter reads the agency and its properties. It refuses, with a sentence the business can act on: a
UID and key Hostfully does not accept, a booking page that is not a public `https` address, a currency that cannot be
passed on safely, or an agency with nothing to offer.

## What it does

All paths are under `/api/v3.3`. The key is sent in the `X-HOSTFULLY-APIKEY` header
([Authentication](https://dev.hostfully.com/reference/authentication.md)); a redirect is never followed.

| stay/1 call | Hostfully |
| --- | --- |
| `POST /v1/connect` | [`GET /agencies/{uid}`](https://dev.hostfully.com/reference/getagency.md) (name, `currencyCode`) and [`GET /properties?agencyUid=&_limit=50&_cursor=`](https://dev.hostfully.com/reference/findbyagencyuid.md), at most two pages. The agency UID, the key and the booking page are sealed in the token. Nothing is stored |
| `GET /v1/status`, `GET /v1/units` | The same two, read once a minute for each connection, in memory. A unit is a property: `uid`, `name`, `availability.maxGuests` as `max_guests`, `bedrooms` |
| `GET /v1/calendar` | [`GET /property-calendar/{propertyUid}?from=&to=`](https://dev.hostfully.com/reference/findbypropertyuid.md). A day is open when `availability.unavailable` is false and `pricing.value` in the agency's currency passes into minor units exactly. `minimumStayLength` above 1 is `min_nights`; `availableForCheckIn: false` is `closed_to_arrival`; `availableForCheckOut: false` is `closed_to_departure` |
| `POST /v1/quote` | [`POST /quotes`](https://dev.hostfully.com/reference/calculatequote.md) with `agencyUid`, `propertyUid`, `checkInDate`, `checkOutDate`, `guests` (adults + children) and `childrenCount`, and the property's calendar, asked at the same time. `quote.totalAmount` is signed as the total |
| `POST /v1/book`, `partner_link` | The offer's link, `https://<adapter>/go/<sealed link>`, which forwards to the business's own page |
| `POST /v1/book`, `host_confirms` | The calendar again, then [`POST /leads`](https://dev.hostfully.com/reference/createlead.md) (see "How guests book") |
| `GET /v1/book/{id}` | [`GET /leads/{uid}`](https://dev.hostfully.com/reference/findlead.md): `BOOKED` is `confirmed`; `DECLINED`, `CANCELLED`, `CLOSED`, `IGNORED`, `DUPLICATE` are `declined`; `NEW`, `PENDING`, `PENDING_APPROVED`, `ON_HOLD` are `requested`; any other status is a 503, never a guess |
| `DELETE /v1/connect` | Ends the connection: its token and its booking links stop working |

### Prices and quotes

- **The total is Hostfully's own**: `quote.totalAmount`. It is signed only when `quote.currency` is the agency's
  currency and the amount passes into minor units exactly (never rounded); otherwise the quote is `unknown`. The
  adapter never adds a total up from nightly prices, fees or taxes.
- **A total that includes the security deposit is not signed** (`includeSecurityDepositInTotal: true`): the quote is
  `unknown`, because a refundable deposit is not part of what a guest pays for the stay.
- **Hostfully's quote documentation does not say whether it refuses a stay that is taken**, so the adapter asks the
  property's calendar as well and signs `unavailable` itself, with these reasons: `too_many_guests` (more than
  `maxGuests`), `dates_unavailable` (a night with `unavailable: true`), `closed_to_arrival`, `closed_to_departure`,
  `below_minimum_stay` and `above_maximum_stay` (the check-in day's `minimumStayLength` and `maximumStayLength`).
  BizPlug does not enforce these yet, so the quote must. When the calendar does not cover the stay, the quote is
  `unknown`.

## How guests book

- **On the business's own site (`partner_link`).** Offered only when the business gave its booking page. The guest
  gets a link on the adapter's host that only this adapter can make; it forwards to that page for a day and stops
  when the business disconnects.
- **A request to the host (`host_confirms`).** Always offered. The adapter reads the calendar again (answering 409 when
  a night was taken since the quote), then creates a Hostfully **lead with `status: "PENDING"`** (Hostfully's booking
  request, which "can be accepted or declined by the property manager": [Leads flow](https://dev.hostfully.com/reference/leads-flow.md))
  with the dates, the guest's first and last name (the last word of the name is the last name), email, phone, the
  numbers of adults and children, and a note saying it came from the BizPlug plug-in, what was quoted, and that
  nothing was paid. The host accepts or declines it in Hostfully. A pending lead blocks the calendar in Hostfully.
  Nothing is paid in the chat, and nothing is charged.
- **One quote makes one request.** Before it asks Hostfully, the adapter claims the quote in its store, and only one
  call can hold that claim; the same quote booked again answers the same id. When Hostfully refuses (a 4xx, the rate
  limit) the claim is given back. When it is not known whether Hostfully made the lead (no answer in time, a 5xx, an
  answer without a lead UID), the same quote is refused for two minutes, then may be sent again.

## What is kept, and where

| What | Where |
| --- | --- |
| The agency UID, the API key and the booking page | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| The agency and its properties | In this process's memory, one minute per connection. |
| A quote | Nowhere: it is in the signed offer. |
| A booking request | In Hostfully, as a lead. Its id here carries the lead UID and the signed total, tagged for the connection. |
| The guest's name, email and phone | Sent to Hostfully with the lead and nowhere else: not stored, logged or put in an error. |
| "This quote already became a request" | The store, for 24 hours, under a name made from the quote. Nothing of the guest, the stay or the price. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

Without `STORE_URL` the store is this process's memory, which is right for one instance ([the kit's
README](../../kit/README.md#the-store)).

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../kit/README.md#deploy)):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). This adapter
adds one: `HOSTFULLY_API_BASE`, Hostfully's address. It defaults to `https://api.hostfully.com`; set it to
`https://sandbox-api.hostfully.com` to test against Hostfully's sandbox (see "Not verified").

```bash
npm start
```

## Tests

```bash
npm test
```

24 tests, no network: the connection, BizPlug's signature, units and paging, calendar, quotes and their refusals (a
taken night, no arrival, no departure, minimum and maximum stay, a deposit in the total, another currency, an amount
that is not exact), one quote one request, a stay taken since the quote, Hostfully's silence, a refusal, lead
statuses, foreign tokens and booking ids, the booking link, disconnecting and Hostfully's trouble. The stand-in in
`test/helpers.ts` uses Hostfully's documented field names.

## Verify against a real account

Run `npm run dev` and `npm run play -- agency_uid=... api_key=...` against a test agency (Hostfully's sandbox, then a
real one with a test property), then check:

1. [ ] Connect succeeds with the agency UID and key, and fails with a wrong key (401) and with another agency's UID.
2. [ ] The production API host (see "Not verified"), and that the key works on it.
3. [ ] `GET /properties` lists the agency's properties with `availability.maxGuests`, `pricing.currency` and
       `businessType`; a multi-unit property (`HOTEL`, `UNIT_TYPE`, `UNIT`, `SUB_UNIT`) appears as expected.
4. [ ] The calendar matches Hostfully's own: `unavailable`, `pricing.value` (a nightly price in major units),
       `minimumStayLength` and whether the `to` day is included.
5. [ ] The quote's `totalAmount` equals what Hostfully's own booking flow asks for the same stay, fees and taxes
       included, and whether `guests` counts children or only adults.
6. [ ] Whether `POST /quotes` refuses a stay that is taken or below the minimum stay, and with which status.
7. [ ] Whether `includeSecurityDepositInTotal` and `totalAmount` mean what this adapter assumes.
8. [ ] A `POST /leads` with `status: "PENDING"` creates a booking request (type `BOOKING_REQUEST`) that the host sees
       in the Hostfully inbox and can accept (`POST /leads/{uid}/accept-booking-request`) or decline, with the note and
       guest details, without charging or e-mailing the guest anything unexpected.
9. [ ] Whether Hostfully refuses a lead over taken nights, and with which status (the adapter expects 409).
10. [ ] That `GET /leads/{uid}` answers `BOOKED` after the host accepts and `DECLINED` after it declines.
11. [ ] A 429 and its `Retry-After`: Hostfully says to pause for an hour; the adapter passes on at most 10 minutes.

## Not verified

Nothing here has been run against a real Hostfully account or sandbox: no credentials were available. In particular,
from the documentation only:

- **The production host.** The v3.3 reference names only `https://sandbox-api.hostfully.com`. `https://api.hostfully.com`
  is taken from Hostfully's help-centre examples (`https://api.hostfully.com/v3/...`) and has not been confirmed for
  v3.3.
- **What `guests` in the quote request means**: everyone, with `childrenCount` the children among them, is assumed.
  If Hostfully means adults only, quotes with children are wrong.
- **Whether the quote and the calendar agree** on a taken stay, and whether `totalAmount` contains cleaning fees,
  taxes and extra-guest charges (the schema suggests the whole price, but says so nowhere).
- **Whether the calendar's `to` day is included.** The adapter asks one day past the last day it needs, so either way
  works.
- **Which lead status is a booking request.** The leads flow lists the types (`INQUIRY`, `BOOKING_REQUEST`,
  `BOOKING`) and the statuses, but not which status makes which type on creation. `PENDING` is assumed to make a
  `BOOKING_REQUEST`; if Hostfully reads it differently, the lead would arrive as another kind of record.
- **That the agency key may create leads**, and that its behaviour matches the documented schema. Hostfully warns
  that the API "behaves differently for Integration Partners than it does for Premium Customers".
- **Rates and paging**: 10,000 calls an hour for each calling client, and `_limit`/`_cursor` paging as described.
- **The TypeScript types** were not run through `tsc` (it was not installed where this was built); the tests run the
  code as it is, with Node's own type stripping.

## Licence

MIT. See `LICENSE`.
