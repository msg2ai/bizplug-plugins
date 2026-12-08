# bizplug-channex

An open-source adapter that serves a property's [Channex](https://channex.io) room types, open nights and nightly
rates to its [BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude, and the total of a stay where the
business said its nightly rates are the whole price. It speaks BizPlug's
[`stay/1` contract](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md) on one side and
Channex's API v1 on the other. Channex is a channel manager: a hotel's or a rental's property management system
(PMS) sends it rates and rooms left, and Channex passes them on to booking channels. So one adapter reaches the
properties of every PMS that is connected to Channex.

**Not tested against a live Channex account.** Everything here is built from Channex's published documentation
(docs.channex.io and the OpenAPI definitions on its reference pages) and tested against a stand-in made from it.
Read "Not verified against a live Channex account" before a business relies on it.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept, and none is sent to Channex: the
adapter only reads.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/hospitality/channex
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Channex, then plays BizPlug's part: it connects (with
totals on and a booking page), lists the room types, reads a calendar, gets a signed quote and asks for the booking
link. Every request is signed the way BizPlug signs, and the adapter checks it the way it checks BizPlug. Nothing
leaves your machine.

```
  ok    connect: "Channex: Hotel Azul (2 room types)". The token is 380 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    units: 2 (Sea view double, Family suite)
  ok    calendar 6db77022-a078-49be-9270-cdb01d731730: 21 of 21 days open, from 120.00 EUR a night
  ok    quote 6db77022-a078-49be-9270-cdb01d731730, 2027-01-19 to 2027-01-21: 240.00 EUR, signed and verified; pay by partner_link
  ok    book (partner_link): redirect, http://127.0.0.1:.../go/...
```

With a real Channex key, still on your machine (Channex's sandbox is `https://staging.channex.io`, where an API key
needs no subscription):

```bash
CHANNEX_API_BASE=https://staging.channex.io/api/v1 npm run dev    # the adapter on http://127.0.0.1:8787, asking Channex's sandbox
npm run play -- api_key=<your key>                                # in another terminal: BizPlug's part (reads only)
```

Without `totals=nightly_rates` and a `booking_url`, `play` reports the quote as "the adapter cannot say": that is the
adapter's answer for a stay that can be had when no total is quoted (see "The total"). `play` ends with a connection
token. The kit's conformance runner takes it:

```bash
node ../../kit/bin/conform.ts http://127.0.0.1:8787 --contract stay/1 --dev --insecure-local --token <the token> --write
```

The adapter is built on the [adapter kit](../../kit/README.md), which holds everything that is not about Channex:
BizPlug's signature, the sealed tokens, the routes, the server.

## What it does

| stay/1 call | What the adapter does |
| --- | --- |
| `POST /v1/connect` | Checks the key by listing the properties it opens (`GET /properties`), reads the chosen property (`GET /properties/{id}`), its room types (`GET /room_types`) and its rate plans (`GET /rate_plans`), chooses one rate plan for each room type, and answers a connection token with the key sealed inside it. Nothing is stored |
| `GET /v1/status` | Answers how many room types are offered, reading Channex again unless it was read in the last minute |
| `GET /v1/units` | One unit per room type offered (at most 50): title, guests, description as plain text, the https photos |
| `GET /v1/calendar` | The room type's rate plan night by night (`GET /restrictions`), at most 62 days |
| `POST /v1/quote` | Checks the nights, the minimum and maximum stay, closed to arrival and departure, and signs "not available" with the reason when the stay cannot be had. For a stay that can be had: `unknown`, or, with totals on, the signed sum of Channex's nightly rates (see "The total") |
| `POST /v1/book` | `partner_link` only: answers the quote's booking link. No booking is made in Channex |
| `DELETE /v1/connect` | Ends the token on every instance |

## Mapping

| stay/1 | Channex |
| --- | --- |
| unit `id` | the room type's `id` |
| unit `name`, `description` | the room type's `title`, `content.description` (tags taken out) |
| unit `max_guests` | `occ_adults` + `occ_children` (adult bed spaces plus child-only bed spaces) |
| unit `photos` | `content.photos[].url`, only the https addresses |
| calendar `currency` | the `currency` of the rate plans offered (one for the connection) |
| calendar day `price` | the rate plan's `rate` for that date, in minor units |
| calendar day `available` | true only when `availability` is 1 or more, `stop_sell` is false and `rate` is above 0 |
| calendar day `min_nights`, `closed_to_arrival`, `closed_to_departure` | the larger of `min_stay_arrival` and `min_stay_through` (when above 1), `closed_to_arrival`, `closed_to_departure` |
| quote `agent_total` | with totals on: the sum of the stay's nightly `rate`s. Otherwise none |
| quote `breakdown` | the nightly `rate`s |
| unavailable `reason` | `too_many_guests` (more adults than `occ_adults`, or more guests than both bed spaces), `dates_unavailable` (a night not open), `closed_to_arrival`, `closed_to_departure`, `below_minimum_stay` (the arrival night's `min_stay_arrival`, or a stayed night's `min_stay_through`) and `above_maximum_stay` (the arrival night's `max_stay`; 0 is no maximum) |

**Which rate plan.** A Channex room type can have several rate plans; a stay/1 unit has one price. With **Channex
rate plan IDs** given, those are offered, one for each room type. Without, a room type is offered when exactly one of
its rate plans is the property's own and sold per room, or when exactly one of those follows no parent rate plan.
A room type where neither holds is left out rather than guessed at, and a property where no room type can be
offered is refused at connect with that reason. Never read: a rate plan sold per person (`sell_mode: per_person`,
where the price depends on the number of guests), a rate plan a channel made for its own mapping, and a dorm
(`room_kind: dorm`, beds in a shared room).

**One call for the whole property.** `GET /restrictions` answers the rate, the rooms left and the restrictions of
every rate plan of a property for a range of dates. BizPlug asks for up to 20 calendars at the same moment: for the
same days they share one reading, kept for ten seconds. A quote always reads again.

**A night without a price is closed.** A night whose rate is 0, whose `availability` is 0 or whose `stop_sell` is
true is not offered; nor is a night Channex has no state for. A property the key no longer reaches answers
`/restrictions` with an empty `data` rather than an error (Channex's documentation): its calendar then shows every
day closed, and `/v1/status` shows the refused key or property.

### The total

Channex has no call that prices a stay for a business's own API key. It holds a rate for each rate plan and night:
what the property's PMS sent it to sell at. The total a guest pays is worked out by the PMS, or by the channel that
takes the booking, and may add things Channex does not hold (a cleaning fee, a tax, a discount for a longer stay).
The adapter kit's rule is that a total is the booking system's own or it is not signed, because a signed total
binds the business. So:

- **By default no total is signed.** A stay that cannot be had is signed "not available" with the reason. A stay
  that can be had answers `unknown`, and BizPlug falls back to what the business published itself, or offers to ask
  the host. The plug-in still has the room types, the open nights and the nightly rates.
- **With `totals: nightly_rates`**, which the business chooses when it connects, the total is the sum of Channex's
  nightly rates for the stay. This is the one place where this adapter adds amounts up, on the business's own word
  that its nightly rates in Channex are the whole price. Even then no total is signed, and the quote is `unknown`,
  when Channex shows something that comes on top of the rate:
  - the rate plan's tax set has a tax or a fee that is not included in the rate (`is_inclusive: false`, also on a
    tax inside another). No tax is ever worked out here;
  - the stay has a child and the rate plan's `children_fee` is not 0;
  - a night's rate has more decimals than its currency, or the currency's minor unit is not stable across runtimes
    (HUF, COP, IDR and others, [the kit's money rules](../../kit/README.md#security)): a connection in such a
    currency is refused.

That the business's booking page shows the same total is the business's to make sure of.

## How guests book

`partner_link` only, and only on a quote with a total. The quote carries a booking link on the adapter's own host
(`/go/...`) that forwards to the business's own booking page, with the stay filled into its placeholders:
`{room_type_id}` (or `{unit}`), `{rate_plan_id}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}`,
`{guests}`. Channex gives no booking page of its own to an API key, so a connection with totals on needs
**Your booking page**. The guest books and pays there. A link works for 24 hours and ends when the business
disconnects. Without a total there is no link: the plug-in offers to ask the host.

## Connect a business

The business needs a Channex account that can make an API key (Channex gives API keys to accounts with an active
subscription, and to the billing account's owner), with its property's room types and rate plans set up.

1. In Channex: the organisation's page > **API Keys** > **Create new API Key**. Give the key access to the property
   to offer ("Access to all properties", or only that property). The key is shown once.
2. In the BizPlug portal, under Partner integrations: **Channex API key** (required); **Channex property ID** only
   when the key opens several properties, and the connect answer then names some of them; **Your booking page**
   (optional, needed for totals); **Quote the total of a stay** (`none` by default, or `nightly_rates`);
   **Channex rate plan IDs** (optional, at most 25).
3. Press **Connect**. The adapter checks the key, the property, the rate plans and their currency with Channex
   before it answers.

A key that was withdrawn in Channex makes the connection answer 401, and the business connects again with a new key.
Channex recommends an IP allow-list for a key: a key with one works only when the adapter's host calls from an
address on it.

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
| `CONNECTION_SECRET_KEY` | Required. 32 bytes, base64: seals the connection tokens, and so the Channex API keys in them |
| `STORE_URL` | Not needed for one instance; for several, a shared store ([the store](../../kit/README.md#the-store)) |
| `CHANNEX_API_BASE` | Default `https://app.channex.io/api/v1`. Channex's sandbox is `https://staging.channex.io/api/v1` |

The other variables every adapter reads are in the [kit's README](../../kit/README.md#deploy). Several adapters in
one process: `node server.mts` in `community/integrations`, where this one answers under `/channex`. This adapter
needs no setting of BizPlug's own with Channex: each business brings its key.

Each Channex call is given 2.4 seconds. A calendar makes one call; a quote makes one, and with totals on a second at
the same moment for the rate plan's tax set (kept for a minute), after the property, its room types and its rate
plans, which are read at the same moment and at most once a minute per connection (a property with more than 100
room types or rate plans takes a call more for each further 100, 300 at most). Channex's planned limits are 600
requests a minute for one API key and 300 a minute for one endpoint.

## What it keeps

Nothing about a business or a guest is written anywhere.

- **Connections**: not kept. The API key, the property ID, the rate plans named, the booking page and the choice
  about totals are in the connection token, sealed, and BizPlug holds the token.
- **Quotes and booking links**: not kept. A quote is in its signed offer, a link carries its own target.
- **In the store** (memory unless `STORE_URL` is set), under `channex:`: the ids of BizPlug's signatures already used
  (three minutes) and the connections that were disconnected (for good).
- **In memory only**, per connection: the property's title, its room types and its rate plans, and whether a tax
  set's taxes are all in the rate, for a minute; the nights of a calendar range, for ten seconds.

## Tests

```bash
npm test               # 17 tests against a stand-in Channex; no network, no store, no install
npm run demo           # the adapter and BizPlug's part, on your machine
```

Against the demo, `node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract stay/1 --dev --insecure-local
--token <token> --write --listing listing/channex.json` answers `All 19 checks passed, 4 to look at, 2 skipped`: the
four to look at are the listing's deployed address against the local one, the offer's `offer_id` (the kit's, not in
the contract file), the local `canonical_domain`, and the offer's `rules`, which this adapter does not give; there is
no booking state to read or connection to end for a link.

## Not verified against a live Channex account

No call has been made to Channex with a real key, on staging or in production. Channex's sandbox
(`staging.channex.io`) is open to sign up to. The newer reference pages carry OpenAPI definitions and no example
answers; "Taxes and Tax Sets" is an older page with examples only. The stand-in's answers are built from both. Not
confirmed by the documentation:

- which form `relationships.parent_rate_plan` and `relationships.channel` take in the list of rate plans (documented
  as present only when set; the adapter reads `data.id`), and whether `GET /rate_plans` has more kinds of rate plan
  a business would not want offered;
- that a rate plan sold per room has one `rate` for a night whatever the number of guests up to `occ_adults` (the
  documentation says "one price regardless of guest count"), and what `children_fee` adds to a rate plan sold per
  room (the adapter signs no total for a stay with a child unless it is 0);
- which night's `max_stay` and `min_stay_arrival` apply to a stay (the adapter uses the arrival night's), and how
  the property's `min_stay_type` setting (`both`, `arrival`, `through`) fills the two minimums (the adapter applies
  both);
- that `occ_adults` + `occ_children` is the most guests a room type takes, and that no more adults than `occ_adults`
  may stay;
- that `availability` in `/restrictions` is what may still be sold on the property's own site (it is the room
  type's, after Channex's own availability rules);
- the form of `GET /tax_sets/{id}` beyond its documented example (`attributes.taxes[]` with `is_inclusive` and a
  nested `taxes`), and that a fee the property charges is always in the rate plan's tax set;
- how a key without access to a property is answered on `GET /properties/{id}`, `/room_types` and `/rate_plans`
  (a 4xx is read as a refusal; an empty list as a property with nothing to offer);
- the `Retry-After` of a 429 while the limits on the "API Rate Limits" page are still "planned";
- whether a key limited to some properties lists only those in `GET /properties`.

**Verify against a real account**, before a business relies on it:

- [ ] Connect on staging with a key for one property; check the label, the room types and which rate plan was
      chosen for each.
- [ ] Compare a 30-day calendar with Channex's own inventory table for that rate plan: rates, closed nights, the
      minimum stays, CTA and CTD, a sold-out night, a stop-sell night and a night with a rate of 0.
- [ ] A property with a derived rate plan, a per-person rate plan and a channel's own rate plan: only the property's
      own per-room plan is offered.
- [ ] With totals on: quote a stay on a rate plan without a tax set, one with inclusive taxes only, and one with a
      tax on top; the first two must match what the property charges, the third must answer `unknown`.
- [ ] Open the booking link: it must reach the business's page with the stay filled in.
- [ ] A key for several properties: the connect answer names them, and `property_id` picks one.
- [ ] Withdraw the key in Channex: `/v1/status` must answer 401.

## Not built, and why

- **`host_confirms` and `bizplug_checkout`: a booking made in Channex.** Channex's Booking CRS API
  (`POST /api/v1/bookings`) creates a booking, but its page calls it "Beta" and "Experimental", it needs the Booking
  CRS app installed on the property, and it is described for keeping Channex in step with a PMS and for bookings
  taken offline. It has no request a host accepts or declines and no hold that ends by itself, so neither method
  could keep its promise. The listing has no `book` capability.
- **Channex's Shopping API** (`/api/v1/meta/<channel>/...`), which does price a stay: it is for a certified channel
  with its own channel name, has a yearly fee, and Channex asks to be contacted before integrating. With it BizPlug
  would be a channel of Channex's, not an adapter a business connects with its own key. It would be another adapter.
- **Rate plans sold per person**, dorms, and more than one rate plan for a room type: a unit has one price.
- **Taxes and fees on top of the rate**: not worked out; the quote is `unknown`.
- **Offer `rules`** (check-in and check-out times, refunds): they are in Channex's hotel policy and cancellation
  policies, which the adapter does not read.
- **`alternatives`** on an unavailable quote.

## Publishing

This code is meant for the public repository [msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins), in
`community/integrations/hospitality/channex/`. It is not deployed and not listed: a business cannot connect it yet.
Its draft listing is in `listing/`, and names `https://adapters.bizplug.ai/channex`, where BizPlug would run it. The
listing is published as `community/integrations/channex.json` by a pull request of its own, once the adapter is
deployed and has been run against a real Channex account.

## Licence

MIT, see [LICENSE](LICENSE). Channex is a trademark of its owner; this adapter is not made or endorsed by Channex.
