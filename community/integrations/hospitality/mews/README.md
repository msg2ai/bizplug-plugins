# bizplug-mews

An open-source adapter that serves a property's [Mews](https://www.mews.com) room types, open nights, nightly rates and
Mews's own price for a stay (with the city tax it lists) to its [BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and
Claude. It speaks BizPlug's [`stay/1` contract](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md)
on one side and Mews's [Connector API](https://docs.mews.com/connector-api) on the other. Mews is a cloud property
management system (PMS) for hotels, hostels and serviced apartments.

**Tested against Mews's public demo environment, not against a production hotel.** Everything here is built from Mews's
published documentation and was run against the demo environment (`https://api.mews-demo.com`) with the public demo
tokens that Mews documents on its [Environments](https://docs.mews.com/connector-api/guidelines/environments.md) page;
the same checks run on a stand-in made from that documentation. No production ClientToken exists for BizPlug's app yet:
Mews issues one only after its [certification process](https://docs.mews.com/connector-api/your-journey.md). Read "Not
verified" before a business relies on this.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept, and none is sent to Mews: the
adapter only reads, and creates no reservation and no customer in Mews.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/hospitality/mews
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Mews, then plays BizPlug's part: it connects, lists the
room types, reads a calendar, gets a signed quote and asks for the booking link. Every request is signed the way BizPlug
signs, and the adapter checks it the way it checks BizPlug. Nothing leaves your machine.

```
  ok    connect: "Mews: Hotel Azul (2 room types)". The token is 295 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    units: 2 (Sea view double, Family suite)
  ok    calendar aaaaaaaa-0001-...: 21 of 21 days open, from 120.00 EUR a night
  ok    quote aaaaaaaa-0001-..., 2027-01-22 to 2027-01-24: 280.00 EUR, signed and verified; pay by partner_link
  ok    book (partner_link): redirect, http://127.0.0.1:.../go/...
```

Against Mews's demo environment, still on your machine. The demo's tokens are public: copy one ClientToken and the
AccessToken beside it from the [Environments](https://docs.mews.com/connector-api/guidelines/environments.md) page (a
gross-pricing property and a net-pricing one), and give them as variables, not files:

```bash
MEWS_API_BASE=https://api.mews-demo.com MEWS_CLIENT_TOKEN=<demo ClientToken> npm run dev    # the adapter on http://127.0.0.1:8787
# in another terminal: BizPlug's part (reads only)
npm run play -- access_token=<demo AccessToken> booking_url=https://app.mews.com/distributor/<any id> service_id=<an accommodation service>
```

`play` ends with a connection token. The kit's conformance runner takes it:

```bash
node ../../kit/bin/conform.ts http://127.0.0.1:8787 --contract stay/1 --dev --insecure-local --token <the token> --write
```

The demo environment is one shared, public property that everyone's tests write to: its room types come and go, and its
130 or so resource categories include meeting rooms and test data. The demo's tokens are shared too, so they can answer
`429` when someone else is busy, and its first calls can take many seconds. Use the optional fields below (`service_id`,
`rate_id`, `room_type_ids`) to pick what to test.

The adapter is built on the [adapter kit](../../kit/README.md), which holds everything that is not about Mews: BizPlug's
signature, the sealed tokens, the routes, the server.

## What it does

| stay/1 call | What the adapter does |
| --- | --- |
| `POST /v1/connect` | Checks the access token by reading the property (`configuration/get`) and its bookable services (`services/getAll`), then the chosen service's resource categories (`resourceCategories/getAll`), age categories (`ageCategories/getAll`) and rate (`rates/getAll`), and answers a connection token with the access token sealed inside it. Nothing is stored |
| `GET /v1/status` | Answers how many room types are offered, reading Mews again unless it was read in the last minute |
| `GET /v1/units` | One unit per resource category that is a place to stay (at most 50): name, capacity, description as plain text |
| `GET /v1/calendar` | Per night: free in Mews (`services/getAvailability`) and priced by the rate (`rates/getPricing`), at most 62 days |
| `POST /v1/quote` | Checks the guests and the nights, then asks Mews to price the stay (`reservations/price`) and signs Mews's total |
| `POST /v1/book` | `partner_link` only: answers the quote's booking link. No reservation is made in Mews |
| `DELETE /v1/connect` | Ends the token on every instance |

Every Mews call is an HTTP `POST` to `<PlatformAddress>/api/connector/v1/<Resource>/<Action>` with `ClientToken`,
`AccessToken` and `Client` in the JSON body ([Requests](https://docs.mews.com/connector-api/guidelines/requests.md),
[Authentication](https://docs.mews.com/connector-api/guidelines/authentication.md)). The pages for each call:
[configuration/get](https://docs.mews.com/connector-api/operations/configuration.md),
[services/getAll and services/getAvailability](https://docs.mews.com/connector-api/operations/services.md),
[resourceCategories/getAll](https://docs.mews.com/connector-api/operations/resourcecategories.md),
[ageCategories/getAll](https://docs.mews.com/connector-api/operations/agecategories.md),
[rates/getAll and rates/getPricing](https://docs.mews.com/connector-api/operations/rates.md),
[reservations/price](https://docs.mews.com/connector-api/operations/reservations.md#price-reservations).

## Mapping

| stay/1 | Mews |
| --- | --- |
| unit `id` | resource category `Id` |
| unit `name`, `description` | `Names`, `Descriptions` (US English, then any English, then the first language; tags taken out) |
| unit `max_guests` | `Capacity` + `ExtraCapacity` |
| which categories are units | `Type` is not one of `Office`, `MeetingRoom`, `ParkingSpot`, `Desk`, `TeamArea`, `Membership`; or the ids in `room_type_ids` among them |
| calendar `currency` | `configuration/get` `Enterprise.Currencies[]` with `IsDefault` |
| calendar day `available` | `services/getAvailability` `CategoryAvailabilities[].Availabilities[]` is 1 or more, and the night has a price |
| calendar day `price` | `rates/getPricing` `CategoryPrices[].AmountPrices[].GrossValue` of the connection's rate, in minor units |
| quote `agent_total` | `reservations/price` `TotalAmount.GrossValue` plus the `GrossValue` of every `AdditionalExpenses[].Amount` |
| quote `adjustments` | the `AdditionalExpenses` (`CityTax` is "City tax"), when there are any |
| quote `breakdown` | the nightly `GrossValue`s, only when every night is priced and they add up to `TotalAmount` exactly |
| offer `rules` | the service's `StartOffset` and `EndOffset` as check-in and check-out time |
| unavailable `reason` | `too_many_guests` (more than `Capacity` + `ExtraCapacity`) or `dates_unavailable` (a night with no free resource) |

**Time.** Mews counts a night as a time unit that starts at the property's local midnight, written in UTC
(`TimeZoneIdentifier` of the enterprise; [Time units](https://docs.mews.com/connector-api/concepts/time-units.md)). The
adapter turns each date into that instant, also across a clock change, and a stay's check-in and check-out into the
service's own times (`StartOffset`, `EndOffset`) in the same zone.

**The rate.** Every price is read for one public rate: the one the business names (`rate_id`), or else the service's
default public rate (`IsDefault`, enabled, public). Mews has no filter for the default rate and answers the newest first,
so a property with hundreds of availability-block rates takes several pages (the adapter reads at most 10 of 100); give
`rate_id` to skip that.

**The total.** `reservations/price` is Mews's own price for the exact stay, rate, category and guests: no customer and no
reservation is needed. The documentation says the price a customer pays is `TotalAmount` plus the sum of the
`AdditionalExpenses`, which are things such as a city tax that are not in the total; that sum is what is signed, and it is
the only addition the adapter makes. Taxes are in `GrossValue` whether the property shows prices gross or net (`Pricing`
of the enterprise), so the signed total always includes tax. The adults are priced as the service's `Adult` age category
and the children as its `Child` category with the highest age limit. An amount with more decimals than its currency has,
a currency whose minor unit is not stable across runtimes (HUF, COP, IDR and others, [the kit's money
rules](../../kit/README.md#security)), a total of 0, or an answer in another currency than the property's is never
signed: the quote is `unknown`, and a connection in such a currency is refused.

## How guests book

`partner_link` only. A quote carries a booking link on the adapter's own host (`/go/...`) that forwards to the business's
booking page, given when it connects:

- **The Mews Booking Engine** (`https://app.mews.com/distributor/<Booking Engine configuration ID>`): the stay goes into
  its deeplink parameters `mewsStart`, `mewsEnd`, `mewsAdultCount` and `mewsChildCount`
  ([Deeplinks](https://docs.mews.com/booking-engine-guide/booking-engine-standalone/deeplinks.md)). The Booking Engine
  configuration ID is not the enterprise ID; Mews's [FAQ](https://docs.mews.com/booking-engine-guide/faq.md#where-can-i-get-configuration-id)
  says where to find it.
- **A page of the business's own**, with the stay in its placeholders: `{room_type_id}` (or `{unit}`), `{check_in}`,
  `{check_out}`, `{adults}`, `{children}`, `{guests}`.

The guest books and pays there. The Connector API does not give a booking page's address, so it is the one thing the
business gives besides its access token. A link works for 24 hours and ends when the business disconnects.

## Connect a business

The business needs a Mews property whose operator has connected the integration, and so has an access token for it (Mews
issues one `AccessToken` per property for each integration:
[Authentication](https://docs.mews.com/connector-api/guidelines/authentication.md)).

In the BizPlug portal, under Partner integrations:

| Field | |
| --- | --- |
| **Mews access token** | Required. The property's `AccessToken` |
| **Your booking page** | Required. The Mews Booking Engine link, or a page of your own |
| **Mews service ID** | Only when the property has several accommodation services (bookable, counted in days): the one to offer. The connect answer lists them |
| **Mews rate ID** | The public rate to read prices for. Empty: the property's default public rate |
| **Mews resource category IDs** | Only these room types, separated by commas, at most 30. Empty offers every place to stay of the service (the first 50) |

A portfolio access token (several properties in one token) is refused: give the token of one property.

The ClientToken is not the business's: it belongs to the integration, is the same for every business, and is the operator's
setting (`MEWS_CLIENT_TOKEN`, below).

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
| `CONNECTION_SECRET_KEY` | Required. 32 bytes, base64: seals the connection tokens, and so the Mews access tokens in them |
| `MEWS_CLIENT_TOKEN` | Required. The integration's ClientToken, for the environment in `MEWS_API_BASE`. Production tokens come from Mews after certification; a demo ClientToken is public and works only on the demo environment. Served with other adapters in one process, this adapter is skipped while it is not set |
| `MEWS_API_BASE` | Default `https://api.mews.com`. `https://api.mews-demo.com` for the demo environment |
| `MEWS_CLIENT_NAME` | Default `BizPlug-Mews-Adapter 0.1.0`: the `Client` (name and version of the application) sent with every call |
| `STORE_URL` | Not needed for one instance; for several, a shared store ([the store](../../kit/README.md#the-store)) |

The other variables every adapter reads are in the [kit's README](../../kit/README.md#deploy). Several adapters in one
process: `node server.mts` in `community/integrations`, where this one answers under `/mews` once it is registered there.

**Limits.** Mews allows 200 requests per AccessToken within 30 seconds, as a sliding window, and answers `429` when it is
passed, with a `Retry-After` header ([Requests](https://docs.mews.com/connector-api/guidelines/requests.md#request-limits)).
The adapter does not retry: a `429` becomes a 503 to BizPlug with the same `Retry-After` (30 seconds when Mews leaves it
out, as the documentation says it may). A calendar makes two calls (availability and pricing), a quote three
(availability, the rate's nights and the price), after the property, its services, categories and age categories, which
are read at most once a minute per connection; BizPlug's 20 calendars at once for one business are 40 calls. Each call is
given 3.5 seconds (6 while connecting).

## What it keeps

Nothing about a business or a guest is written anywhere.

- **Connections**: not kept. The access token, the service, the rate, the chosen categories and the booking page are in
  the connection token, sealed, and BizPlug holds the token. The ClientToken is not in it: it is in the environment.
- **Quotes and booking links**: not kept. A quote is in its signed offer, a link carries its own target.
- **In the store** (memory unless `STORE_URL` is set), under `mews:`: the ids of BizPlug's signatures already used (three
  minutes) and the connections that were disconnected (for good).
- **In memory only**, per connection: the property, its service, categories and age categories, for a minute.

## Tests

```bash
npm test               # 22 tests against a stand-in Mews; no network, no store, no install
npm run demo           # the adapter and BizPlug's part, on your machine
```

Against the demo, `node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract stay/1 --dev --insecure-local
--token <token> --write` answers `All 19 checks passed, 3 to look at, 2 skipped`: the offer's `offer_id` (the kit's, not in
the contract file), the local `canonical_domain` and the listing's address (not this machine) are the three to look at,
and there is no booking state to read or connection to end for a link.

### Tested against Mews's demo environment

On 11 December 2026 the adapter, started with `MEWS_API_BASE=https://api.mews-demo.com` and the demo's ClientToken, was
played by the kit's `play` and checked by the conformance runner against the gross-pricing demo property (GBP,
`Europe/Budapest`), with reads and `reservations/price` calls only (no reservation, no customer):

- **Connect** with the demo's accommodation service named, and no `rate_id`, found the property's default public rate by
  paging through 704 rates.
- **Calendar** and **quote** for a suite and a double room, including a stay across the night the clocks change
  (28 March 2027): availability and pricing answered for the right dates. A quote for 2 adults and 2 nights was 582.40 GBP:
  Mews's `TotalAmount` of 580.00 plus a `CityTax` of 2.40, with the two nights of 290.00 as the breakdown and the city tax
  as the adjustment. Check-in and check-out were 15:00 and 11:46, the demo service's own offsets. A stay for 6 guests in a
  room for 5 was `unavailable` (`too_many_guests`).
- **Conformance**: `All 19 checks passed, 3 to look at, 2 skipped`.
- The net-pricing demo property (USD, `America/New_York`) connected, listed 17 room types and answered its calendar; the
  unit that the test took had no availability, so no priced quote was seen there.
- **Not seen on the demo**: a stay where a child costs something (the demo's rate priced two children like none, so the
  child category was sent but not told apart), a restricted rate, a refusal from `reservations/price`.

## Not verified

No production property has been tested, and BizPlug has no production ClientToken. Not confirmed by the documentation or
by the demo environment:

- **Restrictions are not read.** Minimum and maximum stay, closed to arrival and closed to departure
  (`restrictions/getAll`) are not evaluated, so the calendar and the quote can show a stay that Mews's Booking Engine then
  refuses. Whether `reservations/price` refuses a stay that breaks one was not seen; when it answers a 4xx the quote is
  `unknown`.
- **What `Availabilities` counts.** The adapter reads `services/getAvailability` (the version without a date) as "free
  resources of the category, adjustments included", as the documentation says, and offers a night when it is 1 or more. It
  was not compared with Mews Operations' own availability report.
- **The price for the guests.** The calendar price is `rates/getPricing` for the rate's default occupancy; the quote is
  `reservations/price` for the guests asked. How Mews prices an extra adult, a child or a bed in a dorm
  (`Dorm` and `Bed` categories are offered like any other) was not checked on a real property.
- **Which age category a child is.** Children are priced as the `Child` category with the highest `MaximalAge`; a property
  with age groups of its own (several child bands, a teen band) may price them differently.
- **`AdditionalExpenses`.** The adapter signs `TotalAmount` plus all of them, as the documentation describes the price the
  customer pays. Whether every expense type Mews can return (a city tax that is included, a discount) is paid at the
  hotel or on the booking page was not checked; the labels are the order item types, such as "City tax".
- **Which currency.** The property's default currency (`IsDefault`) is the one currency of a connection. A rate in another
  currency, or a property that charges in several, is not offered in them.
- **The Booking Engine link.** `mewsStart`, `mewsEnd`, `mewsAdultCount` and `mewsChildCount` are the documented deeplink
  parameters. They were not opened in a browser, and the room is not preselected (`mewsRoom` with `mewsRoute=rates` is
  documented, but that it takes a resource category ID was not checked).
- **Names in other languages.** Names and descriptions are taken in US English, else any English, else the first language
  Mews lists; a property that names its categories only in another language shows them in it.
- **Time limits against a cold property.** The first call to the demo's rates took about 30 seconds once; the adapter gives
  a call 3.5 seconds (6 while connecting) and answers 503 after that.
- **The `Retry-After` of a `429`.** The demo answered `429` without the header when its shared token was busy; the
  adapter then waits 30 seconds, a guess.

**Verify against a real property**, before a business relies on it:

- [ ] Connect with the property's access token and the integration's ClientToken; check the label, the room types, the rate.
- [ ] Compare a 30-day calendar with Mews's own availability and prices for the rate, with a sold-out night, a night under
      a minimum stay and one closed to arrival.
- [ ] Quote a stay with a child and an extra adult; compare the total with the Booking Engine's total for the same stay,
      with a city tax included and excluded if you can, and with the property showing gross and net prices.
- [ ] Open the booking link: it must reach the Booking Engine with the dates and guests filled in.
- [ ] Disconnect the integration in Mews: `/v1/status` must answer 401.

## Not built, and why

- **`host_confirms`: a request the host confirms.** `reservations/add` needs a customer (`customers/add`), which writes a
  guest's name and email into the hotel's own records, and Mews sends a confirmation email unless told not to
  (`SendConfirmationEmail`). A reservation in the state `Enquired` or `Optional` is documented, but whether a hotel reads
  it as a request, who gets the email and how it is withdrawn was not checked, and the shared public demo property is no
  place to try it. The adapter makes none.
- **`bizplug_checkout`: a hold BizPlug's checkout pays.** An `Optional` reservation has a release time (`ReleasedUtc`), but
  paying for it needs the payment recorded in Mews, which is a payment integration of its own.
- **Restrictions** (`restrictions/getAll`): conditions with rate groups, days, hours and exceptions; see Not verified.
- **Photos.** Mews gives images by id (`resourceCategoryImageAssignments`, `images/getUrls`); units are offered without.
- **Portfolio access tokens and several properties in one connection.** One access token is one property.
- **Rates other than the one named**, vouchers, products (a breakfast) and availability blocks.

## Publishing

This is a draft: its listing is `listing/mews.json`, and it is not offered to businesses (there is no
`community/integrations/mews.json`). Once the adapter is deployed with a production ClientToken and has run against a
real property, the listing is published as `community/integrations/mews.json`.

## Licence

MIT, see [LICENSE](LICENSE). Mews is a trademark of its owner; this adapter is not made or endorsed by Mews.
