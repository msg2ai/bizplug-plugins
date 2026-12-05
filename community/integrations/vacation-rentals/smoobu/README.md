# bizplug-smoobu

An open-source adapter that serves a host's [Smoobu](https://www.smoobu.com) apartments, open nights, nightly rates
and prices to their [BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude. It speaks BizPlug's
[`stay/1`](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md) contract on one side and
Smoobu's API on the other. Smoobu is a property management system and channel manager for vacation rentals.

**Not tested against a live Smoobu account.** Everything here is built from Smoobu's published API documentation
(https://docs.smoobu.com/, read on 2026-12-05) and tested against a stand-in made from it. Read "Not verified"
before a business relies on it.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/vacation-rentals/smoobu
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Smoobu, then plays BizPlug's part: it connects,
lists the apartments, reads a calendar, gets a signed quote and sends a booking request. Every request is signed the
way BizPlug signs, every call to the stand-in carries Smoobu's HMAC signature, and nothing leaves your machine.

```
  ok    connect: "Smoobu: 2 apartments in EUR". The token is 172 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    units: 2 (Villa Azul, Garden studio)
  ok    calendar 101: 21 of 21 days open, from 240.00 EUR a night
  ok    quote 101, 2027-01-16 to 2027-01-18: 588.00 EUR, signed and verified; pay by host_confirms
  ok    book (host_confirms): requested, id OTA2HzU4ODAwH0VVUn0SlPiVszF642dZLBiGkZg
  ok    the same quote booked again answers the same booking: one quote, one booking
```

With a real Smoobu account, still on your machine:

```bash
npm run dev                                                      # the adapter on http://127.0.0.1:8787, asking the real Smoobu
npm run play -- api_key=<your key> api_secret=<its secret>       # in another terminal: BizPlug's part
```

`play` ends with a connection token. The kit's conformance runner and BizPlug's own test take it:

```bash
node ../../kit/bin/conform.ts http://127.0.0.1:8787 --contract stay/1 --dev --insecure-local --token <the token>
npx @bizplug/cli integration test http://127.0.0.1:8787 --insecure-local --token <the token>
```

Add `--write` (conform) or `--book --method host_confirms` (the CLI) only on an account where a test booking does no
harm: it makes a real booking in Smoobu.

## What a business needs

- A Smoobu account with API access. Smoobu's documentation asks integrators to contact Smoobu before they use the
  API; whether every plan includes it is not stated there.
- An **API key and its secret**: in Smoobu, Settings > Advanced > API Keys, then "Generate Secret". Smoobu shows the
  secret only once. Since 2026-10-31 Smoobu accepts only signed calls (HMAC), so the key alone is not enough.
- Apartments with a maximum occupancy and a currency, all offered ones in one currency.
- Optionally its own booking page, and the apartment ids to offer.

## How to connect

In the BizPlug portal, under Partner integrations, the business fills in:

| Field | What it is |
| --- | --- |
| `api_key` | The Smoobu API key. |
| `api_secret` | That key's secret. |
| `booking_url` (optional) | Its own booking page, `https`. It may hold `{apartment_id}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`; a page without placeholders is opened as it is. With it, a quote also offers a booking link there. |
| `apartment_ids` (optional) | Only these Smoobu apartment ids, separated by commas (at most 50). |

At connect the adapter asks Smoobu who the key belongs to (`GET /api/me`, whose `id` is the `customerId` Smoobu's
availability check needs) and reads the apartments. It refuses, with a sentence the business can act on: a key and
secret Smoobu does not accept, a named apartment that does not exist or cannot be offered, apartments in two
currencies, or an account with nothing to offer.

## What it does

| stay/1 call | Smoobu (docs.smoobu.com) |
| --- | --- |
| `POST /v1/connect` | `GET /api/me`, `GET /api/apartments`, then `GET /api/apartments/{id}` for each (ten at a time, at most 50). The key, its secret, the user id and the currency are sealed in the token. Nothing is stored |
| `GET /v1/status` | `GET /api/me` (at most once a minute per connection), so a key Smoobu stopped taking shows as 401 |
| `GET /v1/units` | The apartments: id, name, `rooms.maxOccupancy` as `max_guests`, `rooms.bedrooms`. Kept in memory five minutes |
| `GET /v1/calendar` | `GET /api/rates?apartments[]=&start_date=&end_date=`: a day is open only when `available` is 1 and `price` can be passed on exactly; `min_length_of_stay` above 1 is `min_nights` |
| `POST /v1/quote` | `POST /booking/checkApartmentAvailability` with the dates, the apartment, the `customerId` and `guests` (adults + children). Smoobu's `prices.<id>.price` is signed as the total |
| `POST /v1/book`, `partner_link` | The offer's link, `https://<adapter>/go/<sealed link>`, which forwards to the business's own page |
| `POST /v1/book`, `host_confirms` | The availability check again, then `POST /api/reservations` (see "How guests book") |
| `GET /v1/book/{id}` | `GET /api/reservations/{id}`: `type: "cancellation"` is `declined`, anything else `requested` |
| `DELETE /v1/connect` | Ends the connection: its token and its booking links stop working |

`bizplug_checkout` is not offered, and `confirm` and `DELETE /v1/book/{id}` answer 400 (see "Limits").

### Authentication

Every call carries Smoobu's four HMAC headers (docs: Authentication): `X-API-Key`, `X-Timestamp` (UTC, ISO 8601),
`X-Nonce` (a new UUID v4) and `X-Signature`, the base64 HMAC-SHA256, keyed with the secret, of the lines method,
path (with `/api`), the query sorted by name and RFC 3986 encoded (an empty line when there is none), timestamp,
nonce, the SHA-256 hex of the body (of the empty string on a GET) and the API key, joined by newlines with no
newline at the end. The query is sent exactly as it was signed. The legacy `Api-Key` header is never sent: Smoobu's
changelog ended it on 2026-10-31. A redirect is never followed.

### Prices and quotes

- **The total is Smoobu's own**, from the availability check: "price for the range and for the apartment". It is
  signed only when it is in the apartment's currency and passes into minor units exactly; otherwise the quote is
  `unknown`. The adapter never adds a total up from nightly rates. The offer carries no night-by-night breakdown and
  no adjustments, because Smoobu's answer gives none.
- **Signed `unavailable`** only in these cases: more guests than the apartment's maximum occupancy; one of Smoobu's
  documented error codes for the apartment (400 too many guests, 401 stay too short, 402 arrival day not available,
  403 arrival too soon, 404 gap between bookings too short); or Smoobu leaves the apartment out without a code and
  `/api/rates` shows one of the nights with `available: 0`. Anything else is `unknown`.
- **One currency per connection.** Each apartment's `currency` comes from `GET /api/apartments/{id}`. A currency
  whose minor unit is not the same in every runtime (HUF, COP, IDR, PKR, RSD and others) cannot be passed on, so
  such an apartment is not offered.

## How guests book

- **On the business's own site (`partner_link`).** Offered only when the business gave its booking page. The guest
  gets a link on the adapter's host that only this adapter can make; it forwards to that page for a day and stops
  when the business disconnects.
- **A request to the host (`host_confirms`).** Always offered. Smoobu has no booking request, enquiry or hold of its
  own in its API, so a request is made as a **Smoobu booking marked as not paid**: `POST /api/reservations` with the
  dates, the apartment, the guest's first and last name (the last word of the name is the last name), email and
  phone, adults and children, `price` set to the signed total, `priceStatus: 0` and a `notice` that says it came from
  the BizPlug plug-in, what was quoted, and that the host keeps the booking to accept the request or cancels it to
  decline. It blocks the nights in Smoobu at once (and so on the channels Smoobu syncs). The adapter first asks the
  availability check again and answers 409 when the stay was taken since the quote, because Smoobu does not document
  that it refuses a booking over taken nights. Nothing is paid in the chat.
- **One quote makes one booking.** Before it asks Smoobu, the adapter claims the quote in its store, and only one
  call can hold that claim; the same quote booked again answers the same id. When Smoobu refuses (a 4xx, the rate
  limit) the claim is given back. When it is not known whether Smoobu made the booking (no answer within 8 seconds,
  a 5xx, an answer without an id), the same quote is refused for two minutes, then may be sent again.

## What is kept, and where

| What | Where |
| --- | --- |
| The API key, its secret, the Smoobu user id, the currency, the booking page and the chosen apartment ids | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| The apartments | In this process's memory, five minutes per connection. |
| A quote | Nowhere: it is in the signed offer. |
| A booking | In Smoobu. Its id here carries Smoobu's reservation id and the signed total, tagged for the connection. |
| "This quote already became a booking" | The store, for 24 hours, under a name made from the quote. Nothing of the guest, the stay or the price. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

Without `STORE_URL` the store is this process's memory, which is right for one instance ([the kit's
README](../../kit/README.md#the-store)).

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../kit/README.md#deploy)):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). This adapter
adds one, for testing against another address than Smoobu's own (`https://login.smoobu.com`): `SMOOBU_API_BASE`.

```bash
npm start
```

## Tests

```bash
npm test
```

21 tests, no network: the connection, BizPlug's signature, Smoobu's HMAC signature (checked by the stand-in, which
signs on its own, and against the documentation's canonical string), units, calendar, quotes and their refusals, one
quote one booking, a stay taken since the quote, Smoobu's silence, a refusal, foreign tokens and booking ids, the
booking link, disconnecting and Smoobu's trouble.

## Verify against a real account

Run `npm run dev` and `npm run play -- api_key=... api_secret=...` against a test account, then check:

1. [ ] Connect succeeds with a key and secret, and fails with a wrong secret (a 401 from Smoobu).
2. [ ] `GET /api/me` answers the `id` that `checkApartmentAvailability` accepts as `customerId`.
3. [ ] `GET /api/apartments/{id}` gives `rooms.maxOccupancy`, `rooms.bedrooms` and `currency` for each apartment.
4. [ ] The calendar matches Smoobu's own calendar: `available` is 1 or 0, `price` is the nightly price in the
       apartment's currency in major units (a number, or text), and `end_date` is included.
5. [ ] The quote's total equals what Smoobu's booking tool asks for the same stay and guests, cleaning fee, extra
       guests and taxes included.
6. [ ] Each error code (400 to 404) appears for the stay it should, keyed by the apartment id.
7. [ ] The signed query for `apartments[]` is accepted (the `%5B%5D` encoding and the sort order).
8. [ ] `POST /api/reservations` with `priceStatus: 0`, the guest's names and the `notice` makes a booking the host
       sees as unpaid, with the notice, on the channel Smoobu picks by default (`channelId` 70).
9. [ ] Whether Smoobu refuses `POST /api/reservations` over taken nights, and with which status.
10. [ ] A booking the host cancels answers `type: "cancellation"` on `GET /api/reservations/{id}`.
11. [ ] A 429 carries `X-RateLimit-Retry-After` as a Unix time.

## Not verified

Nothing here has been run against a real Smoobu account. In particular, from the documentation only:

- **The HMAC scheme.** The documentation's only examples are in bash, and several endpoint examples still show the
  legacy `Api-Key` header. Its GET example signs `from=...&to=...` while its curl line sends `to` first; this adapter
  sends the query in the order it signs it.
- **What the availability price contains.** The documentation does not say whether `prices.<id>.price` includes
  cleaning fees, extra-guest charges or taxes. It is signed as the total the business asks.
- **Rates.** Whether `price` is in major units and whether `end_date` is included are read from the example, not
  stated.
- **Which plans include API access**, and whether Smoobu must enable it first ("contact us" in its documentation).
- **A booking over taken nights.** Not documented; the adapter checks availability first.

## Limits

- **No `bizplug_checkout`.** Smoobu's API has no hold that ends by itself: a booking made by API stays until someone
  cancels it, and a cancelled one stays in Smoobu as a cancellation. A hold for BizPlug's checkout would be a real
  booking that only a later call could undo.
- **A request blocks the nights at once**, as a real Smoobu booking, until the host cancels it. Hosts who do not want
  that should give a booking page and choose `partner_link` in the BizPlug portal.
- **No check-in times, rules, photos or descriptions** in the offer or the units: Smoobu's apartment endpoint as
  documented gives none of them.
- At most 50 apartments, one currency per connection. A connection reads each apartment once per five minutes, well
  within Smoobu's 700 calls a minute.

## Publishing

BizPlug runs this adapter at `https://adapters.bizplug.ai/smoobu`. Its listing is published as `community/integrations/smoobu.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first.

## Licence

MIT. See `LICENSE`.
