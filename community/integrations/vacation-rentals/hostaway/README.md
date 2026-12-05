# bizplug-hostaway

An open-source adapter that serves a host's [Hostaway](https://www.hostaway.com) listings, open nights, nightly
prices and stay totals to their [BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude. It speaks BizPlug's
[`stay/1`](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md) contract on one side and
Hostaway's public API on the other. Hostaway is a property management system (PMS) for vacation rentals.

**Not tested against a live Hostaway account.** Everything here is built from Hostaway's published documentation
(https://api.hostaway.com/documentation, read 5 December 2026; the facts and their anchors are in
[docs/hostaway-api-facts.md](docs/hostaway-api-facts.md)) and tested against a stand-in made from it. Read "Not
verified against a live Hostaway account" before a business relies on it.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept or sent anywhere.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/vacation-rentals/hostaway
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Hostaway, then plays BizPlug's part: it connects,
lists the listings, reads a calendar, gets a signed quote and the booking link. Every request is signed the way
BizPlug signs, and the adapter checks it the way it checks BizPlug. Nothing leaves your machine.

```
  ok    connect: "Hostaway: 2 listings in EUR". The token is 282 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    units: 2 (Villa Azul, Garden studio)
  ok    calendar 101: 21 of 21 days open, from 240.00 EUR a night
  ok    quote 101, 2027-01-16 to 2027-01-18: 594.00 EUR, signed and verified; pay by partner_link
  ok    book (partner_link): redirect, http://127.0.0.1:38791/go/...
```

With a real Hostaway account, still on your machine:

```bash
npm run dev                     # the adapter on http://127.0.0.1:8787, asking the real Hostaway
npm run play -- account_id=<your account id> api_key=<your API key> booking_url=https://<your site>/book
```

The adapter is built on the [adapter kit](../../kit/README.md) next to it, which holds everything that is not about
Hostaway: BizPlug's signature, the sealed tokens, the routes, the server.

## What it does

| stay/1 call | What the adapter does |
| --- | --- |
| `POST /v1/connect` | Gets an access token for the account id and API key, lists the account's active listings, and answers a connection token with the id, the key, the chosen listings and the booking page sealed inside it |
| `GET /v1/status` | How many listings are offered, reading the account again unless it was read in the last minute |
| `GET /v1/units` | One unit per active Hostaway listing (at most 50) |
| `GET /v1/calendar` | Hostaway's calendar for one listing: open days, nightly price, minimum stay, closed to arrival or departure |
| `POST /v1/quote` | Hostaway's own price for the stay (`priceDetails`), signed as a Vacation Rental Protocol v0.1 offer, with a link to the business's booking page |
| `POST /v1/book`, `partner_link` | The offer's link, `https://<adapter>/go/<sealed link>`, which forwards to the business's own booking page |
| `DELETE /v1/connect` | Ends the connection: its token and its booking links stop working |

`host_confirms` and `bizplug_checkout` are not offered (see "Not built, and why"), so the listing names the
capabilities `units`, `calendar` and `quote` only, as the Hospitable adapter does.

## Mapping

- **A unit is a Hostaway listing**, with the listing's `id` as the unit id. `name` is `externalListingName` (the
  documentation says it is the same as `name`), `max_guests` is `personCapacity`, `bedrooms` and `bathrooms` are
  `bedroomsNumber` and `bathroomsNumber`, and the description is `description` as plain text (#listing-object).
  A listing without a name or a `personCapacity` is not offered.
- **Which listings.** `GET /v1/listings?specialStatus[]=active` (archived ones are left out), in pages of 100, at most
  500; or exactly the listing ids the business gave. The first 50 are offered.
- **One currency per connection.** Each listing has its `currencyCode`. A listing whose currency cannot be passed on
  exactly is not offered (the kit's `priceable`: HUF, COP, IDR, PKR, RSD and some others), and listings in two
  currencies are refused at connect with a message asking for the ids of one.
- **Calendar** (`GET /v1/listings/{id}/calendar?startDate=&endDate=`, #retrieve-a-calendar). A day is open when
  `isAvailable` is 1 and `price` can be passed on exactly; `minimumStay` above 1 is `min_nights`;
  `closedOnArrival` and `closedOnDeparture` (1) are `closed_to_arrival` and `closed_to_departure`.
- **Quote.** The calendar is read first for the nights of the stay and the day of departure, because the
  documentation does not say what the price call answers for a stay the calendar forbids. A taken night is
  `dates_unavailable`; then closed to arrival on the first day, closed to departure on the last, the first day's
  `minimumStay` and `maximumStay`. More guests than `personCapacity` is `too_many_guests`. A night the calendar did
  not answer for is `unknown`. Then `POST /v1/listings/{id}/calendar/priceDetails` with `{ startingDate, endingDate,
  numberOfGuests, version: 2 }` (#calculate-reservation-price): its `totalPrice`, in the listing's currency, is the
  signed `agent_total`. A refusal of that call is `unknown`.
- **What the total is made of.** The components with `isIncludedInTotalPrice` 1 are shown as `adjustments` (all but
  `type: "price"`) only when, read exactly, they add up to `totalPrice`. The calendar's nightly prices are shown as
  `breakdown` only when they add up to the `price` components. Otherwise the total is signed without them. Hostaway's
  documentation example counts a damage deposit inside `totalPrice`; whatever Hostaway counts there is what is signed.
- **Rules**: `checkInTimeStart` and `checkOutTime` (hours, listing's local time) as `check_in_time` and
  `check_out_time`.
- **Guests**: Hostaway's price call takes one `numberOfGuests`: adults and children together.

## How guests book

Hostaway's API documents no hold and no request that the host accepts for a direct booking (see "Not built"). So
guests book on the business's own booking page, which is required at connect:

- The page may hold `{unit}` (the Hostaway listing id), `{check_in}`, `{check_out}`, `{adults}`, `{children}` and
  `{guests}`; a page without placeholders is opened as it is. It must be https, its host written out, no port, user
  name or password.
- The offer's link is `https://<adapter>/go/<sealed link>`. The link carries its own target, sealed, so only this
  adapter can make one; it forwards for 24 hours after the quote, only to the host the business saved, and never
  after the business disconnected.
- That the page there shows the signed total is the business's to make sure of.

## Connect a business

The listing (`listing/hostaway.json`) asks for:

| Field | |
| --- | --- |
| `account_id` | Required. The Hostaway account id (Hostaway's `client_id`, a number) |
| `api_key` | Required. The API key (Hostaway's `client_secret`). The documentation says it is made in the Hostaway dashboard; this README names Settings > Hostaway API, which was not checked against a live account |
| `booking_url` | Required. The business's own booking page, as above |
| `listing_ids` | Optional. Hostaway listing ids, separated by commas, at most 50. Empty offers every active listing. All offered listings must be in one currency |

BizPlug sends them once, signed, to `POST /v1/connect` and does not keep them. The adapter checks them with Hostaway
and answers a connection token that carries them, sealed (AES-256-GCM, with a key only the adapter has). BizPlug
stores the token and cannot read it.

## Deploy

As every adapter on the kit ([Deploy](../../kit/README.md#deploy)): `ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY`,
`CONNECTION_SECRET_KEY`, and `npm start`. Its own setting:

| Variable | |
| --- | --- |
| `HOSTAWAY_API_BASE` | Default `https://api.hostaway.com` (the paths add `/v1`) |
| `STORE_URL` | Not required. See "What it keeps" |

**Access tokens.** Hostaway asks integrations to make an access token once and reuse it until it ends or is refused
(#working-with-authorization-token). The adapter asks for one per account id and secret, keeps it sealed in the
store under a keyed name of the two, and every connection of that account and every instance sharing the store uses
it. It is replaced a day before it ends, and once when Hostaway refuses it (403 or 401); a token refused within a
minute of being made is not replaced again, and the business is told to connect again. Hostaway states no limit on
how many tokens an account may make, so a store that forgets them (memory, after a restart) only costs one more token
request. A durable store is therefore not required, unlike for Guesty.

Hostaway's rate limits are per account and per address (200 requests in 10 seconds, 400 for `priceDetails`;
[documentation](https://api.hostaway.com/documentation#rate-limits)). A 429 is passed on as 503 with the wait Hostaway gives in `X-RateLimit-Retry-After` (a Unix time).
A quote makes two calls (calendar, price), a calendar one; the listings are read at most once a minute per connection.

## What it keeps

- **Connections**: not kept. The account id, the API key, the chosen listings, the currency and the booking page are
  in the connection token, sealed.
- **In the store** (memory unless `STORE_URL` is set), under `hostaway:`: `token:<keyed name>`, Hostaway's access
  token for an account, sealed, until it ends; `jti:<hash>` for three minutes; `revoked:<connection id>` for good.
- **In memory only**, per connection: its listings, for a minute.
- Disconnecting does not revoke Hostaway's access token, because the account's other connections may use it. It ends
  by itself, or when the business makes a new API key in Hostaway.

## Tests

```bash
npm test               # 14 tests against a stand-in Hostaway; never calls Hostaway, needs no network and no install
npm run demo           # the adapter and BizPlug's part, on your machine
```

The kit's conformance runner, against `npm run demo -- --keep`:
`node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract stay/1 --dev --token <token> --insecure-local --write`
answers "All 19 checks passed, 3 to look at, 2 skipped" (the three are local-address warnings and the offer's
`offer_id`, the two skipped are a booking state and a revoke, which a `partner_link` adapter does not have).

## Not verified against a live Hostaway account

**Verify against a real account.** **No call was made to Hostaway.** Before a business relies on it, check with a real account (Hostaway has no public
sandbox that this README could confirm):

- [ ] Where a host finds the account id and makes the API key (assumed: Settings > Hostaway API), and whether any
      Hostaway plan lacks API access.
- [ ] `POST /v1/accessTokens` answers a token for the account id and key, and how long `expires_in` really is
      (the documentation says 24 months; its example is about 184 days).
- [ ] That an ended or revoked token answers 403 (or 401), and that no other 403 appears on the calls used here.
- [ ] That `GET /v1/listings?specialStatus[]=active` lists the listings a guest can book, and that `limit=100` is
      accepted (no default or maximum is documented).
- [ ] The calendar: that `endDate` is included, how many days one call may cover, that `price` is the nightly price
      in the listing's `currencyCode`, and that `closedOnArrival`/`closedOnDeparture` are 0, 1 or null.
- [ ] `priceDetails`: that `totalPrice` is what the guest pays, in the listing's currency (the answer names none),
      with what decimals; what it answers for a stay the calendar forbids; and whether a damage deposit belongs in the
      signed total for this business.
- [ ] That the business's booking page shows the same total for the same stay.
- [ ] Rate limits: that a 429 carries `X-RateLimit-Retry-After` as a Unix time.

## Not built, and why

- **`host_confirms`.** Hostaway's `POST /v1/reservations` makes a reservation, and the documentation shows no
  `status` for it on create; `pending` (request to book) and `inquiryPreapproved` are Airbnb only, `inquiry` "doesn't
  block the calendar", and there is no call to accept or decline a direct reservation (#reservation-statuses). A
  request made this way would be a confirmed booking in all but name. Not built until Hostaway documents a request
  the host accepts.
- **`bizplug_checkout`.** Hostaway documents no hold that ends by itself, and no way to record a payment taken
  elsewhere on a reservation made by API. Not built.
- **Hostaway's own booking engine link.** `attachObjects[]=bookingEngineUrls` exists on the listings call, but its
  form is not documented; the business's own page is used instead.
- **Photos, amenities, coupons, infants and pets.** BizPlug does not show photos yet, and `stay/1` has no place for
  the rest.

## Publishing

This code is meant for the public repository [msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins), in
`community/integrations/vacation-rentals/hostaway/`. BizPlug runs it at `https://adapters.bizplug.ai/hostaway`. Its listing is published as `community/integrations/hostaway.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. BizPlug is not affiliated with Hostaway.

## Licence

MIT. See `LICENSE`.
