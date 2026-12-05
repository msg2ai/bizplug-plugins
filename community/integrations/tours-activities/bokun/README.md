# Bókun adapter (DRAFT reference for `activity/1`)

**Status: DRAFT reference, deployed and listed.** This is the first adapter for products sold for a **date and a start
time, per ticket type, with limited places** (tours, excursions, museum and attraction tickets, shows), built to
prove the [`activity/1`](../../kit/contracts/activity-1.md) DRAFT contract and the [kit](../../kit/README.md) against
a real booking system's documented API. BizPlug's listing check knows `activity/1`, and a business can connect an `activity/1` integration under Partner
integrations in the BizPlug portal (plug-in 0.100.0), but the plug-in does not read it yet when answering customers: it
keeps using the business's published dates and prices. This adapter is deployed and listed, but nothing here has run against a real Bókun account: every test runs against a stand-in built from the
published OCTO specification and Bókun's OCTO guide. See [To verify](#to-verify-with-a-test-account).

[Bókun](https://www.bokun.io) (Tripadvisor) is a booking system for tour operators and attractions. The adapter talks
to it through its **OCTO API** (https://docs.octo.travel, the open standard for tours, activities and attractions;
Bókun's guide: https://bokun.dev, "Bókun OCTO API"). Because the calls are plain OCTO, the same code reaches other
OCTO supplier systems (Ventrata, Peek Pro, Zaui, Xola...) by pointing `BOKUN_OCTO_API` elsewhere ([Other OCTO
systems](#other-octo-systems)).

**Industry folder.** `tours-activities/` holds adapters for `activity/1`: the plug-in industries BizPlug books for
one date (tour-operators, travel, theme-parks, museums, sports-teams, cruise-lines, wedding-services,
bars-nightlife, casinos' shows) and the dated side of events. One folder for all of them, because they connect the
same booking systems.

| Listing (draft) | Contract | Answers at | What a business gets |
| --- | --- | --- | --- |
| [`listing/bokun.json`](listing/bokun.json) | `activity/1` | `<ADAPTER_BASE_URL>/bokun` | Its Bókun experiences, start times and places left in the plug-in, signed ticket prices, bookings made in Bókun (confirmed at once, or for the operator to confirm), its state and cancelling |

BizPlug runs this adapter at `https://adapters.bizplug.ai/bokun`. Its listing is published as `community/integrations/bokun.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes BizPlug's listing check (`integrations/integration-listing-check.ts`),
which knows `activity/1` and its `instant` checkout, as it is.

## Why Bókun, and why OCTO

The reference had to be **buildable now**: credentials a business makes itself, and public docs detailed enough
for a faithful stand-in. Of the systems surveyed (Bókun, Checkfront, FareHarbor, Rezdy, Peek Pro, Xola, Ventrata,
TrekkSoft, Regiondo, GetYourGuide and Viator supplier APIs, Eventbrite, Ticket Tailor, Humanitix, Tiqets, Musement,
Italian and Middle Eastern ticketing), Bókun is the one with the widest reach where a business makes its own key
with no partner approval (Settings, Connectivity, API keys, OCTO token). OCTO gives integer minor-unit money,
capacity per start time, a hold-then-confirm booking with a client `uuid` documented as an idempotency key, and a
public specification. **Runner-up: Rezdy** (self-serve staging account, `POST /bookings/quote`, `seatsAvailable`;
decimal prices, its own API). Checkfront sells API access through sales only, FareHarbor, Peek and Ventrata in
production need reseller approval, GetYourGuide and Viator call the supplier (the wrong direction), Eventbrite and
Humanitix have no order-creation API.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/tours-activities/bokun
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Bókun's OCTO API, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real Bókun, on your machine (needs a supplier's OCTO token)
```

`npm run demo` connects, reads the location and products, a week of start times, gets a signed quote, books it (and
books it again: the same booking), reads its state and cancels it. Every request carries a signature made with the
development key, which the adapter checks as it will check BizPlug's.

### Getting test credentials (for an engineer)

None of these needs a partnership; none is used by the tests.

1. **Bókun.** Sign up at https://www.bokun.io (14-day trial, no card). Create an experience with start times and
   pricing categories, then Settings, Connectivity (or Connections), API keys: create a key and turn the OCTO token
   on. Whether the trial includes API keys is not confirmed (secondary sources say every paid plan does). Bókun also
   has a test host, `https://api.bokuntest.com/octo/v1`; how to get an account there is not documented: ask Bókun.
   Then `BOKUN_OCTO_API=https://api.bokuntest.com/octo/v1 npm run dev` (or the default production address with a
   trial account), connect with the token, and play BizPlug's part with `node ../../kit/bin/play.ts`.
2. **Ventrata's test supplier** (another OCTO system): self sign-up at https://dashboard.ventrata.com/octo/signup
   gives an endpoint and a key for the fictional supplier "EdinExplore". `BOKUN_OCTO_API=<that endpoint>
   OCTO_ENV=test npm run dev`. Test sales take no places and are not invoiced.
3. **The OCTO Self-Certification Tool** (https://certify.octo.travel, free account) gives a mock OCTO endpoint and
   token.

## Connecting a business

`connect.kind: "fields"`:

| Field | | |
| --- | --- | --- |
| `octo_token` | required | The supplier's OCTO token from Bókun. Bókun lets a token be scoped to one vendor as `<token>/<vendorId>`, which lifts its limit of 100 products on lists (Bókun has no paging). Sent as given; never leaves the sealed connection token. |
| `booking_url` | optional | The business's own booking page, with `{product}`, `{option}`, `{date}`, `{time}` (local `HH:MM`) and `{tickets}`. Adds `partner_link` to every offer, through the adapter's own `/go/` link. |

The adapter checks the token with `GET /supplier` and `GET /products`, keeps the supplier's name, phone and website,
the products' currency and the first product's time zone, and seals them with the token. Nothing is stored.

## How Bókun (OCTO) maps to the contract

Every call sends `Authorization: Bearer <token>` and `Octo-Capabilities: octo/pricing,octo/content`.

| activity/1 | OCTO |
| --- | --- |
| `GET /v1/location` | `GET /supplier` at connect (`name`, `contact.website`, `contact.telephone`); `timezone` the first product's `timeZone`; `methods` from the products' `instantConfirmation` and the booking page |
| product, id `<productId>:<optionId>` | each product's options (Bókun: an experience and its rates); a product with one option takes its title, several give `Product - Option`. Products in another currency than the first are left out |
| `description`, `image_urls`, `duration_minutes`, `meeting_point` | content capability: `description` (else `shortDescription`) as plain text; `media[]` of an `image/*` type, not the `LOGO`, https only, at most 5; `durationMinutesFrom`; the `locations[]` entry of type `START` (else `REDEMPTION`): `title`, `place.postalAddress`, `latitude`/`longitude` |
| `timed` | `availabilityType: "START_TIME"` (`OPENING_HOURS`: a day ticket or pass, no start) |
| ticket categories | the option's `units`: `id`, `title` (else `internalName`, else its `type`), `restrictions.minAge`/`maxAge`, price `pricingFrom` |
| `min_tickets`, `max_tickets` | the option's `restrictions.minUnits`/`maxUnits`; a unit's `minQuantity`/`maxQuantity` also limit a quote |
| `cancellation` | the option's `cancellationCutoffAmount`/`Unit`: free cancellation (100 %) up to then; Bókun's 9999 days means never: no free cancellation |
| money | pricing capability: `retail`, an integer in minor units, passed on only when `currencyPrecision` is the currency's (kit `money.ts`); never rounded |
| `GET /v1/availability` | `POST /availability` with `productId`, `optionId`, `localDateStart`, `localDateEnd`, `currency`: one slot per entry; `localDateTimeStart` (local, with its UTC offset) gives `date`, `local_time` and the UTC `start`; `vacancies` gives `remaining` (`FREESALE`: `null`); `SOLD_OUT` and `CLOSED` are not available; `utcCutoffAt` passed is `too_soon`; `unitPricing[]` gives the prices per start (seasons). OCTO's availability id stays inside the adapter |
| `POST /v1/quote` | `POST /availability` for the date with the tickets as `units`: the start asked must be there, available, with `vacancies` for every ticket; each unit's `unitPricing.retail` × quantity, and OCTO's `pricing` for the whole selection must equal their sum, or the answer is `unknown`. `includedTaxes` become informational `taxes`. The offer keeps, sealed, the availability id and the total |
| `POST /v1/book` (`instant`, `host_confirms`) | The tickets are priced again for that availability (a price changed or places gone: `409`, nothing sent). `POST /bookings` with `uuid` (made from the offer and the connection), `productId`, `optionId`, `availabilityId`, one `unitItems` entry per ticket, `notes`, `expirationMinutes: 30`: a hold (`ON_HOLD`). Then `POST /bookings/{uuid}/confirm` with `contact` (`fullName`, `emailAddress`, `phoneNumber`, `notes`), `resellerReference: "BIZPLUG-<offer key>"` and `emailReceipt: true`. `CONFIRMED` answers `confirmed` with Bókun's confirmation code (`supplierReference`) as `reference`; `PENDING` (a product without `instantConfirmation`) answers `requested` |
| `partner_link` | the business's booking page, filled in, behind the adapter's `/go/` link; nothing is booked |
| `GET /v1/book/{id}` | `GET /bookings/{uuid}` (the uuid is sealed in the id, tagged for the connection) |
| `DELETE /v1/book/{id}` | `POST /bookings/{uuid}/cancel` with a reason and no `force`: Bókun cancels only a fully refundable booking (before its cut-off); `cancellable: false`, a refusal or a redeemed booking answer `409`. `cancellation.refund: "FULL"` gives `refund` as the booking's `pricing.retail` |

| activity/1 state | OCTO `status` |
| --- | --- |
| `requested` | `ON_HOLD` (a hold not confirmed yet), `PENDING` |
| `confirmed` | `CONFIRMED` |
| `completed` | `REDEEMED` |
| `declined` | `REJECTED` |
| `cancelled` | `CANCELLED`, `EXPIRED` |

**One offer, one booking.** The kit's `placeOnce` claims the offer, so a repeated `POST /v1/book` answers what the
first answered, on any instance. Under it, the OCTO `uuid` is the same for every attempt with one offer: before
reserving, the adapter looks it up (`GET /bookings/{uuid}`). A hold whose answer was lost is found `ON_HOLD` and
confirmed; a confirmation whose answer was lost is found `CONFIRMED`. A hold that ran out before it was confirmed
answers `409`: the customer asks for a new quote.

**Time zones.** OCTO gives local date-times with their offset and each product's IANA `timeZone`. `date` and
`local_time` are taken as OCTO wrote them, `start` is the same instant in UTC: no conversion is made twice, also
across a clock change (tested for Rome on 28 March 2027) and for Asia/Dubai.

## What is verified, and what is not

**Read in the official docs** (December 2026): OCTO's authentication (`Authorization: Bearer`, an invalid token
answers 403), headers (`Octo-Capabilities`), error shape (`error`, `errorMessage`, the field named), suppliers
(`GET /supplier`), products, options and units with their fields, the pricing capability (integers in minor units,
`currencyPrecision`, `unitPricing` with `unitId`, `pricing`, `includedTaxes`), the content capability (`title`,
`description`, `media` with `src`/`type`/`rel`, `locations` with `types` and `place`, `durationMinutesFrom`),
availability (`localDateTimeStart`, `utcCutoffAt`, `allDay`, `status` values, `vacancies`, `capacity`), bookings
(reserve with `uuid` "acts like an idempotency key", `expirationMinutes`, `notes`, `unitItems`; confirm with
`contact` and `resellerReference`; the booking's `status` values, `supplierReference`, `cancellable`,
`cancellation.refund`); Bókun's guide: the token from Settings, Connectivity, API keys with OCTO on, the
`/<vendorId>` scoping and the 100-item limit, the base addresses, `supplierReference` as Bókun's confirmation code,
cancellation only when fully refundable unless `force`, the 9999-day cut-off meaning never, the full name split at
its last space.

**Built and tested here against a stand-in only** (`test/helpers.ts`): it answers in the documented shapes and
refuses what OCTO refuses; it is not Bókun.

### To verify with a test account

1. How to get a `api.bokuntest.com` account, and whether a trial account's key works on the production address.
2. The auth header: Bókun's page writes `Authentication: Bearer`, OCTO writes `Authorization: Bearer` (sent here).
3. Whether a repeated `POST /bookings` with the same `uuid` answers the existing booking (OCTO says it prevents
   double booking, not what it answers); the adapter looks the uuid up first in any case.
4. Whether `GET /bookings/{unknown uuid}` answers 400 `INVALID_BOOKING_UUID` (read as "none") or 404 (also read so).
5. Whether Bókun sends `pricing` for the whole selection on `POST /availability` with `units`, and `includedTaxes`;
   and whether prices are VAT-inclusive for every supplier (`prices_include_tax: true` is assumed).
6. Whether `emailReceipt: true` on confirm makes Bókun email the customer, and whether Bókun keeps `notes`.
7. Which Bókun product types answer `START_TIME` and which `OPENING_HOURS` ("Date only" and "Pass" products), and
   whether an all-day availability is marked `allDay`.
8. Bókun's rate limit on OCTO (its REST API: 400 a minute per vendor, then 429 with `Retry-After`, read here).
9. Whether Bókun's pickup places and per-traveller questions (required for some experiences) are needed to
   confirm: the adapter sends none (`activity/1` has none yet).

## Not built

- `bizplug_checkout` (a hold BizPlug's checkout pays, then confirm): OCTO's hold is there, the contract leaves it
  out for now.
- Extras (Bókun's extras are not in OCTO core), pickups (OCTO `pickups` capability), promo codes, per-traveller
  answers, webhooks (OCTO `notifications`; Bókun's own webhooks are for apps).
- More than one currency per connection; more than 100 products without a vendor-scoped token.

## Other OCTO systems

The client is plain OCTO: `BOKUN_OCTO_API` set to another supplier system's OCTO address (and `OCTO_ENV=test` for
Ventrata's test supplier) runs the same adapter against it. Messages and the listing say Bókun; a listing per system
(its own id and labels) is a small change once one is verified. Ventrata, Peek Pro and others issue production keys
only to resellers they have approved.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `BOKUN_OCTO_API` | default `https://api.bokun.io/octo/v1` | The OCTO API. Every business's token is sent here: https only. |
| `OCTO_ENV` | optional, `test` or `live` | Sent as `Octo-Env` (Ventrata). Bókun reads none. |

`node src/server.ts` runs it; in the folder's shared server it would answer under `<ADAPTER_BASE_URL>/bokun`.
