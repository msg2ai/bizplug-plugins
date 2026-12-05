# bizplug-cloudbeds

An open-source adapter that serves a property's [Cloudbeds](https://www.cloudbeds.com) room types, open nights,
nightly rates and Cloudbeds' own total with fees and taxes to its [BizPlug](https://www.bizplug.ai) plug-in in
ChatGPT and Claude. It speaks BizPlug's [`stay/1` contract](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md)
on one side and Cloudbeds' PMS API v1.3 on the other. Cloudbeds is a property management system (PMS) for hotels,
hostels, B&Bs and vacation rentals.

**Not tested against a live Cloudbeds account.** Everything here is built from Cloudbeds' published documentation
(developers.cloudbeds.com and its OpenAPI files) and tested against a stand-in made from it. Read "Not verified
against a live Cloudbeds account" before a business relies on it.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept, and none is sent to Cloudbeds:
the adapter only reads.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/hospitality/cloudbeds
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Cloudbeds, then plays BizPlug's part: it connects,
lists the room types, reads a calendar, gets a signed quote and asks for the booking link. Every request is signed
the way BizPlug signs, and the adapter checks it the way it checks BizPlug. Nothing leaves your machine.

```
  ok    connect: "Cloudbeds: Hotel Azul (2 room types)". The token is 231 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    units: 2 (Sea view double, Family suite)
  ok    calendar RT101: 21 of 21 days open, from 120.00 EUR a night
  ok    quote RT101, 2027-01-16 to 2027-01-18: 332.00 EUR, signed and verified; pay by partner_link
  ok    book (partner_link): redirect, http://127.0.0.1:.../go/...
```

With a real Cloudbeds key, still on your machine:

```bash
npm run dev                                     # the adapter on http://127.0.0.1:8787, asking the real Cloudbeds
npm run play -- api_key=<your cbat_ key>        # in another terminal: BizPlug's part (reads only)
```

`play` ends with a connection token. The kit's conformance runner takes it:

```bash
node ../../kit/bin/conform.ts http://127.0.0.1:8787 --contract stay/1 --dev --insecure-local --token <the token> --write
```

The adapter is built on the [adapter kit](../../kit/README.md), which holds everything that is not about Cloudbeds:
BizPlug's signature, the sealed tokens, the routes, the server.

## What it does

| stay/1 call | What the adapter does |
| --- | --- |
| `POST /v1/connect` | Checks the key by listing the properties it opens (`getHotels`), reads the chosen property (`getHotelDetails`) and its room types (`getRoomTypes`), and answers a connection token with the key sealed inside it. Nothing is stored |
| `GET /v1/status` | Answers how many room types are offered, reading Cloudbeds again unless it was read in the last minute |
| `GET /v1/units` | One unit per room type (at most 50): name, `maxGuests`, description as plain text, the https photos |
| `GET /v1/calendar` | The room type's base rate night by night (`getRatePlans` with `detailedRates=true`), at most 62 days |
| `POST /v1/quote` | Checks the nights, the minimum and maximum stay, closed to arrival and departure, then asks Cloudbeds for its fees, taxes and grand total (`getRoomsFeesAndTaxes`) and signs that total |
| `POST /v1/book` | `partner_link` only: answers the quote's booking link. No reservation is made in Cloudbeds |
| `DELETE /v1/connect` | Ends the token on every instance |

## Mapping

| stay/1 | Cloudbeds |
| --- | --- |
| unit `id` | `roomTypeID` |
| unit `name`, `description` | `roomTypeName`, `roomTypeDescription` (tags taken out) |
| unit `max_guests` | `maxGuests` |
| unit `photos` | `roomTypePhotos`, only the entries that are https addresses |
| calendar `currency` | `getHotelDetails` `data.propertyCurrency.currencyCode` |
| calendar day `price` | the base rate's `roomRateDetailed[].totalRate` for that date, in minor units |
| calendar day `available` | true only when `roomsAvailable` is 1 or more, `blocked` is false and the rate is above 0 |
| calendar day `min_nights`, `closed_to_arrival`, `closed_to_departure` | `minLos` (when above 1), `closedToArrival`, `closedToDeparture` |
| quote `agent_total` | `getRoomsFeesAndTaxes` `data.grandTotal` for `roomsTotal` = the sum of the stay's nightly `totalRate` |
| quote `breakdown` | the nightly `totalRate`s |
| quote `adjustments` | `fees[].totalFees` and `taxes[].totalTaxes`, only when the nights and these lines add up exactly to `grandTotal` |
| offer `rules` | `propertyPolicy.propertyCheckInTime` and `propertyCheckOutTime` |
| unavailable `reason` | `too_many_guests` (above `maxGuests`), `dates_unavailable` (a night not open), `closed_to_arrival`, `closed_to_departure`, `below_minimum_stay` and `above_maximum_stay` (the arrival night's `minLos` and `maxLos`) |

**The base rate.** Every Cloudbeds property has a base rate (BAR) per room type; other rate plans are the entries
of `getRatePlans` that carry a `ratePlanID` (Cloudbeds' booking-engine guide). The adapter reads and quotes the base
rate only, with the guests asked (`adults`, `children`), so `totalRate` includes Cloudbeds' extra-guest charges.

**A night priced 0 is closed.** Cloudbeds answers a night that nobody priced with a rate of 0 and no room, the same
as a sold-out night priced 0. Neither is offered. When Cloudbeds answers "No rate found" for a window, every day of
it is closed.

**The total.** `getRoomsFeesAndTaxes` is Cloudbeds' own call for "applicable fees and tax to a booking", given the
rooms total and the guests per room; its `grandTotal` is what is signed. Whether the property's rates include tax
is the property's own setting: when they do, the grand total is the rooms total and the tax lines say what is in it,
so the adapter signs the total with the nightly breakdown and leaves the lines out rather than count a tax twice. An
amount with more decimals than its currency has, or a currency whose minor unit is not stable across runtimes
(HUF, COP, IDR and others, [the kit's money rules](../../kit/README.md#security)), is never signed: the quote is
`unknown`, and a connection in such a currency is refused.

## How guests book

`partner_link` only. A quote carries a booking link on the adapter's own host (`/go/...`) that forwards to:

- the business's own booking page, when it gave one, with the stay filled into its placeholders: `{room_type_id}`
  (or `{unit}`), `{check_in}`, `{check_out}`, `{adults}`, `{children}`, `{guests}`;
- otherwise the property's Cloudbeds booking engine (`getHotelDetails` `propertyBookingUrl`), as Cloudbeds gives it,
  without the stay in it: the guest picks the dates again there.

A property with neither cannot connect. The guest books and pays there; the price shown there is the booking
engine's, and the signed total is Cloudbeds' own for the base rate. A link works for 24 hours and ends when the
business disconnects.

## Connect a business

The business needs a Cloudbeds property and a user with the "API and Integration" permission (Cloudbeds recommends
an administrator). Self-service API access may depend on the property's Cloudbeds plan.

1. In Cloudbeds: Account > Apps & Marketplace > API Credentials, **+ New Credentials** (any name and category, the
   redirect address may be `https://localhost`), then **Create** in the API Key column of that row. Choose the
   scopes `read:hotel`, `read:room` and `read:rate`, and log in again to approve them. The key starts with `cbat_`
   and is shown once.
2. In the BizPlug portal, under Partner integrations: **Cloudbeds API key** (required); **Cloudbeds property ID** only when
   the key opens several properties (an organization-wide key), and the connect answer then lists them;
   **Your booking page** (optional); **Cloudbeds room type IDs** (optional, at most 50).
3. Press **Connect**. The adapter checks the key, the property, the currency and the room types with Cloudbeds before
   it answers.

Cloudbeds ends a key that is not used for 30 days. A connection that BizPlug calls keeps it in use; a key that was
deleted, regenerated or whose user is no longer active makes the connection answer 401, and the business connects
again with a new key.

## Deploy

Node 22.18 or later. TypeScript runs as it is: there is nothing to install and nothing to build.

```bash
npm run keys           # prints ADAPTER_SIGNING_KEY and CONNECTION_SECRET_KEY; put them in your host's secret settings
npm start              # PORT, default 8787
```

| Variable | |
| --- | --- |
| `ADAPTER_BASE_URL` | Required. The public https address, exactly the listing's `base_url` |
| `ADAPTER_SIGNING_KEY` | Required. Signs the offers (Ed25519) |
| `CONNECTION_SECRET_KEY` | Required. 32 bytes, base64: seals the connection tokens, and so the Cloudbeds API keys in them |
| `STORE_URL` | Not needed for one instance; for several, a shared store ([the store](../../kit/README.md#the-store)) |
| `CLOUDBEDS_API_BASE` | Default `https://api.cloudbeds.com/api/v1.3` |

The other variables every adapter reads are in the [kit's README](../../kit/README.md#deploy). Several adapters in
one process: `node server.mts` in `community/integrations`, where this one answers under `/cloudbeds`.

Each Cloudbeds call is given 2.5 seconds. A calendar makes one call; a quote makes two in a row (the rates, then the
fees and taxes), after the property and its room types, which are read at most once a minute per connection.
Cloudbeds allows 10 requests a second and may block an address that goes over it: BizPlug's 20 calendars at once for
one business are 20 calls, so put the adapter behind a proxy with a rate limit of its own if many businesses use it.

## What it keeps

Nothing about a business or a guest is written anywhere.

- **Connections**: not kept. The API key, the property ID, the chosen room types and the booking page are in the
  connection token, sealed, and BizPlug holds the token.
- **Quotes and booking links**: not kept. A quote is in its signed offer, a link carries its own target.
- **In the store** (memory unless `STORE_URL` is set), under `cloudbeds:`: the ids of BizPlug's signatures already
  used (three minutes) and the connections that were disconnected (for good).
- **In memory only**, per connection: the property's name, currency and times and its room types, for a minute.

## Tests

```bash
npm test               # 16 tests against a stand-in Cloudbeds; no network, no store, no install
npm run demo           # the adapter and BizPlug's part, on your machine
```

Against the demo, `node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract stay/1 --dev --insecure-local
--token <token> --write` answers `All 19 checks passed, 2 to look at, 2 skipped`: the offer's `offer_id` (the kit's,
not in the contract file) and the local `canonical_domain` are the two to look at, and there is no booking state to
read or connection to end for a link.

## Not verified against a live Cloudbeds account

No call has been made to Cloudbeds with a real key. Cloudbeds gives partners a test property by email
(integrations@cloudbeds.com). The reference pages carry no example answers, so the stand-in's answers are built from
the documented fields. Not confirmed by the documentation:

- whether the per-day `totalRate` of `getRatePlans` with `adults` and `children` is the night's price for those
  guests, as the booking-engine guide describes it, and whether `roomRateDetailed` holds one entry per night;
- whether `endDate` of `getRatePlans` is included (the adapter asks for one day more and uses only the days asked);
- that the base rate is the `getRatePlans` entry without a `ratePlanID`;
- that `getRoomsFeesAndTaxes` with `roomsTotal` (the sum of the nights) and `roomsCount=1` answers the same total a
  guest pays on the booking engine for the base rate;
- what `roomTypePhotos` holds in `getRoomTypes` (an array of strings; only https addresses are used);
- the form of `propertyCheckInTime` and `propertyCheckOutTime` (read as `HH:MM`, `HH:MM:SS` or `H:MM AM`);
- that `propertyBookingUrl` is the property's public booking-engine page, and which addresses it has;
- the page size `getHotels` and `getRoomTypes` accept (the adapter asks for 100);
- how a refused scope is answered (a 4xx or `success: false`; both are read as a refusal).

**Verify against a real account**, before a business relies on it:

- [ ] Connect with a key that has only `read:hotel`, `read:room` and `read:rate`; check the label and the room types.
- [ ] Compare a 30-day calendar with Cloudbeds' own calendar for the base rate: prices, closed nights, `minLos`, CTA
      and CTD, a sold-out night and a night with no rate.
- [ ] Quote a stay with children and an extra adult; compare the total with the booking engine's total for the same
      stay and the base rate, with taxes inclusive and exclusive if you can.
- [ ] Open the booking link: it must reach the property's booking engine (or the business's page with the stay).
- [ ] An organization-wide key: the connect answer lists the properties, and `property_id` picks one.
- [ ] Delete the key in Cloudbeds: `/v1/status` must answer 401.

## Not built, and why

- **`host_confirms`: a request the host confirms.** `postReservation` takes no status: Cloudbeds answers
  `not_confirmed` or `confirmed`, and the documentation does not say what decides it. A reservation that may come
  back confirmed is not a request, so the adapter makes none. Turning a confirmed one back with `putReservation
  status=not_confirmed` is not documented as allowed.
- **`bizplug_checkout`: a hold BizPlug's checkout pays.** Cloudbeds has no reservation that ends by itself after a
  while; a `not_confirmed` reservation stays until someone cancels it. Making one and cancelling it
  (`putReservation status=canceled`) when the payment fails would leave reservations behind whenever a release
  does not arrive.
- **Rate plans other than the base rate**, and promo codes: the adapter quotes one price per stay.
- **Shared rooms told apart.** A dorm (`isPrivate: false`) is offered like any room type, with Cloudbeds' rate for
  it; how Cloudbeds prices a bed against a room was not checked.
- **`alternatives`** on an unavailable quote.

## Publishing

BizPlug runs this adapter at `https://adapters.bizplug.ai/cloudbeds`. The listing, [`listing/cloudbeds.json`](listing/cloudbeds.json), still
waits here until the adapter has been run against a real Cloudbeds property; a separate pull request then publishes it
as `community/integrations/cloudbeds.json`.

## Licence

MIT, see [LICENSE](LICENSE). Cloudbeds is a trademark of its owner; this adapter is not made or endorsed by
Cloudbeds.
