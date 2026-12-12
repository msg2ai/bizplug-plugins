# bizplug-apaleo

An open-source adapter that serves a property's [Apaleo](https://apaleo.com) room types, open nights, nightly rates
and Apaleo's own stay price to its [BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude. It speaks
BizPlug's [`stay/1` contract](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md) on one side
and Apaleo's Open API on the other. Apaleo is a cloud property management system (PMS) for hotels and apartment
operators.

**Not tested against a live Apaleo account.** Everything here is built from Apaleo's published documentation
(https://apaleo.dev and the OpenAPI files at https://api.apaleo.com/swagger, read 11 December 2026) and tested
against a stand-in made from it. Apaleo gives developers a free test account; this adapter has not been run on one
(no credentials were available to its author). Read "Not verified against a live Apaleo account" before a business
relies on it.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept, and none is sent to Apaleo: the
adapter only reads, and never asks for a guest.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/hospitality/apaleo
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Apaleo, then plays BizPlug's part: it connects,
lists the room types, reads a calendar, gets a signed quote and asks for the booking link. Every request is signed
the way BizPlug signs, and the adapter checks it the way it checks BizPlug. Nothing leaves your machine.

```
  ok    connect: "Apaleo: Hotel Munich (2 room types)". The token is 355 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    units: 2 (Double room, Family room)
  ok    calendar MUC-DBL: 21 of 21 days open, from 120.00 EUR a night
  ok    quote MUC-DBL, 2027-01-22 to 2027-01-24: 294.00 EUR, signed and verified; pay by partner_link
  ok    book (partner_link): redirect, http://127.0.0.1:.../go/...
```

With a real Apaleo client, still on your machine:

```bash
npm run dev                                     # the adapter on http://127.0.0.1:8787, asking the real Apaleo
npm run play -- client_id=<id> client_secret=<secret> property_id=<MUC> rate_plan_code=<FLEX> booking_url=https://<your site>/book
```

`play` ends with a connection token. The kit's conformance runner takes it:

```bash
node ../../kit/bin/conform.ts http://127.0.0.1:8787 --contract stay/1 --dev --insecure-local --token <the token> --write
```

The adapter is built on the [adapter kit](../../kit/README.md), which holds everything that is not about Apaleo:
BizPlug's signature, the sealed tokens, the routes, the server.

## What it does

| stay/1 call | What the adapter does |
| --- | --- |
| `POST /v1/connect` | Gets an access token for the client id and secret, lists the properties the client opens, reads the chosen property, its bedroom unit groups and the rate plans of the chosen code, and answers a connection token with the credentials sealed inside it. Nothing is stored |
| `GET /v1/status` | How many room types are offered, reading Apaleo again unless it was read in the last minute |
| `GET /v1/units` | One unit per bedroom unit group that has the chosen rate plan (at most 50): name, `maxPersons`, description as plain text |
| `GET /v1/calendar` | Per night: how many units Apaleo can still sell, the rate plan's rate and its restrictions, at most 62 days |
| `POST /v1/quote` | Asks Apaleo for its offers for the stay (`GET /booking/v1/offers`), takes the one of the chosen rate plan and signs its gross total |
| `POST /v1/book` | `partner_link` only: answers the quote's booking link. No reservation is made in Apaleo |
| `DELETE /v1/connect` | Ends the token on every instance |

### The Apaleo endpoints it calls

Every call is a GET (the token call is the one POST). The OpenAPI files are at `https://api.apaleo.com/swagger/<api>-v1/swagger.json`.

| Call | Used for | Scope client needs | Fine-grained client needs | Confirmed by |
| --- | --- | --- | --- | --- |
| `POST https://identity.apaleo.com/connect/token` | The access token: HTTP Basic with client id and secret, `grant_type=client_credentials`, no `scope`; answers `expires_in` 3600 | n/a | n/a | [OAuth 2.0: client credentials grant](https://apaleo.dev/guides/oauth-connection/simple-client.html) |
| `GET /inventory/v1/properties`, `GET /inventory/v1/properties/{id}` | The properties a client opens; the chosen property's name and currency | none | `core.properties.read` | [inventory OpenAPI](https://api.apaleo.com/swagger/inventory-v1/swagger.json) |
| `GET /inventory/v1/unit-groups` | The room types and `maxPersons` | `unitgroups.read` (or `setup.read`) | `core.unit_groups.read` | inventory OpenAPI |
| `GET /rateplan/v1/rate-plans` | The rate plan of the chosen code for each unit group, and its check-in and check-out times | `rateplans.read` (or `setup.read`) | `core.rate_plans.read` | [rateplan OpenAPI](https://api.apaleo.com/swagger/rateplan-v1/swagger.json), [Get rates](https://apaleo.dev/guides/business-cases/revenue-management/get-rates.html) |
| `GET /rateplan/v1/rate-plans/{id}/rates` | The calendar's nightly rate and restrictions | `rates.read` | `core.rates.read` | rateplan OpenAPI, Get rates |
| `GET /availability/v1/unit-groups` | The calendar's sold-out nights (`sellableCount`) | `availability.read` | `core.unit_groups_availability.read` | [availability OpenAPI](https://api.apaleo.com/swagger/availability-v1/swagger.json) |
| `GET /booking/v1/offers` | The quote: Apaleo's own offer and total for one stay | `offers.read` | `core.offers.read` | [booking OpenAPI](https://api.apaleo.com/swagger/booking-v1/swagger.json), [IBE: Get offers](https://apaleo.dev/guides/business-cases/ibe/get-offers.html) |

So the client needs read access to those and nothing else. It needs no `reservations.*`, no `guests`, no payment
and no write scope. Apaleo's rate limits ([Rate limiting](https://apaleo.dev/guides/api/rate-limiting.html)):
3,500 requests a minute on a live account, offers calls never throttled there, but only 5 a second and 200 a
minute on a development or trial account, where BizPlug's twenty calendars at once (two calls each) can be answered
429. The adapter passes a 429 on as a 503 with Apaleo's `Retry-After`.

## Mapping

| stay/1 | Apaleo |
| --- | --- |
| unit `id` | the unit group `id` (e.g. `MUC-DBL`), of type `BedRoom` only |
| unit `name`, `description` | the unit group's `name`, `description` (tags taken out; a per-language object is read as English or its first text) |
| unit `max_guests` | `maxPersons` |
| calendar `currency` | the property's `currencyCode` |
| calendar day `price` | the rate plan's rate `price.amount` for that night, in minor units: the price for the first occupancy, indicative only |
| calendar day `available` | true only when `sellableCount` is 1 or more, the rate exists and is not `closed`, and its price is above 0 |
| calendar day `min_nights`, `closed_to_arrival`, `closed_to_departure` | the rate's `minLengthOfStay` (when above 1), `closedOnArrival`, `closedOnDeparture` |
| quote `agent_total` | the offer's `totalGrossAmount.amount` in minor units |
| quote `breakdown` | the offer's time slices' `totalGrossAmount`, only when they are the stay's nights and add up to the total exactly |
| offer `rules` | the rate plan's `timeSliceDefinition.checkInTime`, `checkOutTime` |
| unavailable `reason` | `too_many_guests` (above `maxPersons`, or `UnitGroupCapacityExceeded`), `dates_unavailable` (`UnitGroupFullyBooked`, `BlockFullyBooked`, `RatesNotSet`), `restrictions_not_met` (`RatePlanRestrictionsViolated`, `RateRestrictionsViolated`) |

**The rate plan.** Apaleo prices a stay per unit group and rate plan, and a hotel has several (flexible,
non-refundable, packages, corporate). The adapter never picks the cheapest or the first: the business names one rate
plan **code** at connect (for example `FLEX`), and each unit group's rate plan of that code is quoted. A rate plan
that is not bookable, archived, not sold on the `Ibe` channel, not over night, a promo rate (it has promo codes) or
a company rate is not used. If Apaleo lists more than one such rate plan for one unit group, that unit group is left
out rather than guessed.

**The total.** `totalGrossAmount` is Apaleo's price of the stay with VAT. Apaleo's own booking-engine guide says it
**does not include city tax or additional fees, which Apaleo adds when the booking is made** ([IBE: Get offers](https://apaleo.dev/guides/business-cases/ibe/get-offers.html)),
and the OpenAPI file says an offer's `fees` are added on top of it and that mandatory `services` are booked with it.
A signed total binds the business, and BizPlug's checklist says to sign only the booking system's own total and
never add one up. So the adapter signs `totalGrossAmount` when the offer carries no `cityTaxes`, no `fees` and no
mandatory `services`, and answers `unknown` ("Apaleo adds city tax, fees or services to this offer's total") when it
carries any. That is honest, and it means a property that charges city tax (most of continental Europe) gets
calendars and units but no quotes until BizPlug's contract has a way to say "plus city tax payable at the
property"; see "Not built, and why".

**Children.** Apaleo prices a child by age (`childrenAges`; omitting it "may return inaccurate pricing"), and a
stay/1 quote carries only a count. A quote with children is `unknown`; a stay with more guests than the room sleeps
is signed unavailable without asking Apaleo.

An amount with more decimals than its currency has, or a currency whose minor unit is not stable across runtimes
(HUF, COP, IDR and others, [the kit's money rules](../../kit/README.md#security)), is never signed: the quote is
`unknown`, and a connection in such a currency is refused.

## How guests book

`partner_link` only. A quote carries a booking link on the adapter's own host (`/go/...`) that forwards to the
business's own booking page, with the stay filled into its placeholders: `{property_id}`, `{unit}` (the unit group
id), `{check_in}`, `{check_out}`, `{adults}`, `{children}`, `{guests}`. The page is required: Apaleo's API documents
no public booking-engine address to fall back on. The guest books and pays there, and the page must show what the
quote says. A link works for 24 hours and ends when the business disconnects.

## Connect a business

The business needs an Apaleo account (a free test account will do) and permission to register apps there.

1. In Apaleo: **Apps > Connected apps > Add a new app > Add custom app** ([Register an OAuth simple client](https://apaleo.dev/guides/oauth-connection/register-simple-client-app.html)).
   Give it a client code and a name (for example "BizPlug"), and choose:
   - **Personally identifiable information: Omit all.** The adapter needs no guest data, and this cannot be changed later.
   - **Client access: Fine-grained client** (recommended), with the permissions `core.properties.read`,
     `core.unit_groups.read`, `core.rate_plans.read`, `core.rates.read`, `core.unit_groups_availability.read` and
     `core.offers.read`, and **Property access** for the property (or properties) to offer. Or **Scope client**
     with the scopes `unitgroups.read`, `rateplans.read`, `rates.read`, `availability.read` and `offers.read`.
   - Save. The **client ID** is on the app's page; the **client secret** is shown once (add a new secret for another).
2. In the BizPlug portal, under Partner integrations: **Apaleo client ID** and **Apaleo client secret** (required);
   **Rate plan code** (required, for example `FLEX`: the code as Apaleo shows it, sold on the Ibe channel);
   **Your booking page** (required); **Apaleo property ID** only when the client opens several properties (the connect
   answer then lists them); **Apaleo unit group IDs** (optional, at most 50).
3. Press **Connect**. The adapter checks the client, the property, the currency, the unit groups and the rate plan
   with Apaleo before it answers. A refused scope or permission is named in the answer.

A client is given one account's properties. For several hotels, register one client for each account and connect
each, as Apaleo advises ("a separate simple client and separate credentials for each account").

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
| `CONNECTION_SECRET_KEY` | Required. 32 bytes, base64: seals the connection tokens, and so the Apaleo client secrets in them |
| `STORE_URL` | Not needed for one instance; for several, a shared store ([the store](../../kit/README.md#the-store)) |
| `APALEO_API_BASE` | Default `https://api.apaleo.com` |
| `APALEO_IDENTITY_BASE` | Default `https://identity.apaleo.com` |

The other variables every adapter reads are in the [kit's README](../../kit/README.md#deploy). Several adapters in
one process: `node server.mts` in `community/integrations`, where this one answers under `/apaleo`.

Each Apaleo call is given 2.5 seconds. A calendar makes two calls in parallel; a quote makes one (after the room
types and rate plans, read at most once a minute per connection, and a token that is cached).

## What it keeps

Nothing about a business or a guest is written anywhere.

- **Connections**: not kept. The client id and secret, the property, the rate plan code, the chosen unit groups and
  the booking page are in the connection token, sealed, and BizPlug holds the token.
- **Quotes and booking links**: not kept. A quote is in its signed offer, a link carries its own target.
- **In the store** (memory unless `STORE_URL` is set), under `apaleo:`: the ids of BizPlug's signatures already used
  (three minutes), the connections that were disconnected (for good), and Apaleo's access token for a client id and
  secret, **sealed**, for the hour it lives. The token is shared by every connection of that client and by every
  instance, so Apaleo is asked for one an hour, not one a call. A copy of the store shows neither the token nor the secret.
- **In memory only**, per connection: the property, its unit groups and their rate plans, for a minute.

## Tests

```bash
npm test               # 18 tests against a stand-in Apaleo; no network, no store, no install
npm run demo           # the adapter and BizPlug's part, on your machine
```

Against the demo, `node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract stay/1 --dev --insecure-local
--token <token> --write` answers `All 19 checks passed, 2 to look at, 2 skipped`: the offer's `offer_id` (the kit's,
not in the contract file) and the local `canonical_domain` are the two to look at, and there is no booking state to
read or connection to end for a link.

## Not verified against a live Apaleo account

No call has been made to Apaleo with a real client. The stand-in's answers are built from the OpenAPI files and the
examples on apaleo.dev. Not confirmed by them:

- the status the identity server answers for an unknown client id or a wrong secret (any 4xx is read as "not these
  credentials");
- whether a rate's `price.amount` is the gross price (with VAT) for the first occupancy, as the adapter assumes for
  the calendar, and what `includedServicesPrice` and `calculatedPrices` (two or more adults) add to it. Calendar
  prices are indicative; the quote is Apaleo's offer;
- that the date part of a rate's, a time slice's and an availability slice's `from` is the night's date as the
  hotel sees it (the adapter reads the date as written, in the property's own offset, never converting to UTC);
- that `includeUnavailable=true` returns, for each rate plan of the unit group, an offer with its validation
  messages and still its `totalGrossAmount` and time slices, and that a 204 with it means "no such offer at all"
  (read as `unknown`);
- that the validation codes that are not mapped (`RatePlanChannelNotSet`, `RatePlanSurchargesNotSet`,
  `IncludedServicesAmountExceededRateAmount`, `ServiceFullyBooked`, `RateDoesNotSatifyHurdles`) say nothing about the
  stay (read as `unknown`), and that the three groups that are mapped are right for every stay;
- whether `totalGrossAmount` already contains a mandatory service. The adapter does not rely on it: an offer with any
  `services`, `fees` or `cityTaxes` is not quoted;
- that the Ibe channel is the one the business's booking page sells through, and that the page's total for the same
  stay and rate plan equals `totalGrossAmount`;
- that a property's `name` is a plain string (the OpenAPI file) and not the per-language object some examples show
  (both are read);
- the page size and paging of `GET /inventory/v1/properties` (the adapter asks for 500 and reads one page);
- that one bookable rate plan per unit group carries a given code.

**Verify against a real account**, before a business relies on it:

- [ ] Connect with a fine-grained client that has only the six permissions above; check the label and the room types,
      and that a client without one of them gets a named refusal.
- [ ] Compare a 30-day calendar with Apaleo's own availability and rates for the rate plan: prices, closed nights,
      minimum stay, closed to arrival and departure, a sold-out night, a night with no rate.
- [ ] Quote a stay at a property **without** city tax or fees; compare the total with the booking engine's total for
      the same stay and rate plan. Then at a property with city tax: the quote must be `unknown`.
- [ ] Quote a stay that is sold out, below the minimum stay and closed to arrival: three different reasons.
- [ ] Open the booking link: it must reach the business's page with the stay filled in.
- [ ] Let the token run out (an hour) and delete the client's secret in Apaleo: `/v1/status` must answer 401.
- [ ] On a trial account (5 requests a second), the 20 calendars BizPlug asks for at once.

## Not built, and why

- **A reservation by API (`host_confirms` and `bizplug_checkout`).** `POST /booking/v1/bookings` is documented to
  create a reservation, takes the guest's personal details and a payment account or guarantee, and needs
  `reservations.create`. It is not a request the hotel accepts first and it is not a hold that ends by itself, so a
  reservation made that way and not paid would stay in the hotel's books. The adapter makes none, takes no guest
  data, and never charges anything. A business that wants BizPlug to book in Apaleo directly would need a reviewed
  design for it.
- **City tax and fees in the signed total.** The contract has no way to say "plus city tax", and the adapter does not
  add what Apaleo does not give as one total. A property whose offers carry them is quoted `unknown`. Summing
  `totalGrossAmount`, `fees[].totalAmount` and `cityTaxes[].totalGrossAmount` is possible (each is a gross amount in
  Apaleo's OpenAPI file) but is exactly the adding up the kit's checklist rules out until it is checked on a real
  account.
- **Children.** Apaleo needs their ages.
- **Other rate plans, promo and corporate codes, services (breakfast and the like).** One rate plan per stay.
- **`alternatives`** on an unavailable quote, and a refund schedule from `cancellationFee`.

## Publishing

This is a draft: the listing is in `listing/apaleo.json` and is not published as `community/integrations/apaleo.json`.
Run the adapter on a real or free Apaleo test account, tick the list above, deploy it at the listing's `base_url`,
and only then open the second pull request with the listing ([the guide](../../kit/GUIDE.md#step-9-deploy-and-list-it)).

## Licence

MIT, see [LICENSE](LICENSE). Apaleo is a trademark of its owner; this adapter is not made or endorsed by Apaleo.
