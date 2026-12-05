# bizplug-beds24

An open-source adapter that serves a business's [Beds24](https://beds24.com) rooms, open nights, daily prices and
stay prices to its [BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude. It speaks BizPlug's
[`stay/1`](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md) contract on one side and
Beds24's [API V2](https://wiki.beds24.com/index.php/API_V2.0) on the other. Beds24 is a property management system
and channel manager for hotels, guest houses, hostels and vacation rentals.

**Not tested against a live Beds24 account.** Everything here is built from Beds24's published documentation (its
OpenAPI file, https://beds24.com/api/v2/apiV2.yaml, and its wiki) and tested against a stand-in made from them.
Beds24 has no sandbox. Read "Not verified against a live Beds24 account" before a business relies on it.

MIT licence. No database, no dependencies, no call to an AI. No guest data is kept.

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/vacation-rentals/beds24
npm run demo
```

The demo starts the adapter on your machine with a stand-in for Beds24, then plays BizPlug's part: it connects with
an invite code, lists the rooms, reads a calendar, gets a signed quote and sends a booking request. Every request is
signed the way BizPlug signs, and the adapter checks it the way it checks BizPlug. Nothing leaves your machine.

```
  ok    connect: "Beds24: 2 room types in EUR". The token is 194 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    quote 501, 2027-01-16 to 2027-01-18: 594.00 EUR, signed and verified; pay by host_confirms
  ok    book (host_confirms): requested, id NzAwMUiyDddNsLluQypCG3GEue8
  ok    the same quote booked again answers the same booking: one quote, one booking
```

With a real Beds24 account, still on your machine:

```bash
npm run dev                                         # the adapter on http://127.0.0.1:8787, asking the real Beds24
npm run play -- invite_code=<a new invite code>     # in another terminal: BizPlug's part. Add --book host_confirms to send a real booking request
```

`play` ends with a connection token. The kit's conformance runner and BizPlug's own test take it:

```bash
node ../../kit/bin/conform.ts http://127.0.0.1:8787 --contract stay/1 --dev --token <the token>
npx @bizplug/cli integration test http://127.0.0.1:8787 --insecure-local --token <the token>
```

The adapter is built on the [adapter kit](../../kit/README.md) next to it, which holds everything that is not about
Beds24: BizPlug's signature, the sealed tokens, the routes, the server.

## What it does

| stay/1 call | What the adapter does |
| --- | --- |
| `POST /v1/connect` | Exchanges the business's invite code for a refresh token (`GET /authentication/setup`), reads what the code may do (`GET /authentication/details`) and the account's rooms (`GET /properties?includeAllRooms=true`), and answers a connection token with the refresh token sealed inside it. When anything is refused, the refresh token is deleted at Beds24 again |
| `GET /v1/status` | Answers how many room types are offered, reading the account again unless it was read in the last five minutes |
| `GET /v1/units` | One unit per Beds24 room type (at most 50), named by the room type, and by its property when the account has several. `max_guests` is the room's `maxPeople` |
| `GET /v1/calendar` | `GET /inventory/rooms/calendar` for one room type, with free units, minimum stay, restrictions and prices. A day is open with a free unit (`numAvail` 1 or more), no blackout and a `price1` |
| `POST /v1/quote` | Checks the stay against the calendar (free every night, minimum stay, arrival and departure allowed), then asks Beds24's own price for it (`GET /inventory/rooms/offers`) and signs that price |
| `POST /v1/book` | `partner_link`: the business's own booking page. `host_confirms`: a Beds24 booking with the status `request` (`POST /bookings`), which the host confirms or cancels in Beds24 |
| `GET /v1/book/{id}` | `GET /bookings?id=...`: `request` and `new` are `requested`, `confirmed` is `confirmed`, `cancelled` and `black` are `declined` |
| `POST /v1/book/{id}/confirm`, `DELETE /v1/book/{id}` | Answer 400: a request is not a hold, and the host answers it in Beds24 |
| `DELETE /v1/connect` | Ends the token, and deletes the refresh token at Beds24 (`DELETE /authentication/token`) |

## Mapping

| stay/1 | Beds24 |
| --- | --- |
| unit `id` | The room type's `id` (a number, as text) |
| unit `name` | `name`, or `<property name>: <room name>` when the code opens several properties |
| `max_guests` | `maxPeople`. A room without it is left out |
| calendar `currency` | The property's `currency`. Every room offered must be in one currency, else connect asks for `room_ids` |
| day `available` and `price` | `numAvail` of 1 or more, `override` not `blackout`, and `price1` (the room's first daily price), in minor units |
| day `min_nights` | `minStay` above 1 |
| `closed_to_arrival`, `closed_to_departure` | `override` `noCheckIn`, `noCheckOut` or `noCheckInOrCheckOut` |
| quote `agent_total` | The `price` of Beds24's offer 1 for the stay, or of its only offer. With several offers and none of them offer 1, the quote is `unknown` |
| offer `rules` | `check_in_time` from the property's `checkInStart`, `check_out_time` from `checkOutEnd` |
| unavailable reasons | `too_many_guests`, `dates_unavailable`, `below_minimum_stay`, `closed_to_arrival`, `closed_to_departure` |

Amounts are read with the kit's `toMinor`: a price with more decimals than its currency has, or in a currency whose
minor unit is not the same in every runtime (HUF, COP, IDR, PKR, RSD and others), is never passed on. That day has no
price, and that quote answers `unknown`. Beds24 gives no breakdown of a stay's price, so the offer has none: nothing
is added up here.

## How guests book

- **On the business's own booking page** (`partner_link`), when it gave one. The guest is sent through a link on
  the adapter's own host (`/go/...`), which only this adapter can make and which ends when the business disconnects.
- **As a booking request** (`host_confirms`), when the invite code allows making bookings (`write:bookings`). The
  adapter makes a Beds24 booking with the status `request`, Beds24's own status for a booking that waits for the
  host, with the guest's name, email and phone, the signed total as its `price` (Beds24 does not price a booking made
  by API) and a note that nothing was paid. Beds24 checks the room is free first (`checkAvailability`). The host
  confirms or cancels it in Beds24. Nothing is held or paid before that.
- **Not in a BizPlug checkout** (`bizplug_checkout`): Beds24 has no hold that ends by itself, so the adapter does
  not offer one.

One quote makes at most one booking request, however often BizPlug sends it, on any number of instances.

## Connect a business

**You need**

- A Beds24 account, and its rooms with daily prices set (Beds24's inventory calls answer nothing for a room without
  a price).
- Rooms priced in one currency, or the room ids of the ones that are.

**In Beds24**

1. Open Settings > Marketplace > API (https://beds24.com/control3.php?pagetype=apiv2) and make an invite code.
2. Give it the scopes `read:properties` and `read:inventory` (required), and `read:bookings` and `write:bookings`
   for booking requests. Without `write:bookings` guests can only book on your own page. Tick "Allow linked
   properties" if the rooms are in linked properties.
3. Copy the code. It works once, within 24 hours.

**In the BizPlug portal**

1. **Beds24 invite code** (required).
2. **Your booking page** (optional): where guests book and pay on your own site. It may use `{room_id}`,
   `{property_id}`, `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`.
3. **Beds24 room IDs** (optional): only these room types, separated by commas, at most 50.
4. Press **Connect**. The adapter exchanges the code and checks the rooms with Beds24 before it answers.

A connection that is not used for 30 days ends at Beds24 (its refresh token expires). Connect again with a new
invite code then.

## Deploy

As every adapter on the kit ([Deploy](../../kit/README.md#deploy)): `ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and
`CONNECTION_SECRET_KEY`, and `npm start`. This adapter reads one more variable:

| Variable | | |
| --- | --- | --- |
| `BEDS24_API_BASE` | optional | Beds24's API V2, `https://beds24.com/api/v2` by default. https only, outside your own machine |

`STORE_URL` is optional. Without a durable store a restart only means each connection asks Beds24 for a new access
token once, which costs that account a few credits.

## What it keeps

| What | Where |
| --- | --- |
| The refresh token, the chosen rooms, the booking page | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy |
| Beds24's access token for a refresh token | The store, sealed, under a name made from the refresh token with the adapter's key, until it ends (about a day) |
| A quote | Nowhere: it is in the signed offer |
| A booking request | In Beds24. Its id here carries Beds24's booking id, tagged for the connection |
| "This quote already became a booking request" | The store, for 24 hours, under a name made from the quote. Nothing of the guest, the stay or the price |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good |

## Tests

```bash
npm test
```

18 tests against a stand-in for Beds24 (`test/helpers.ts`) made from its OpenAPI file, with its real paths, field
names and answers. They need no network and no account. The demo and the kit's conformance runner pass against the
same stand-in (`node ../../kit/bin/conform.ts <its address> --contract stay/1 --dev --token <its token> --write`:
20 checks passed, 0 failed).

## Not verified against a live Beds24 account

Built from the documentation only. These points are not documented exactly, or not at all, and must be checked on a
real account before a business relies on the adapter:

- **The id of a new booking.** The documentation says the answer to `POST /bookings` holds it in `new`, without an
  example. The adapter reads `new.id`. If it is elsewhere, every request answers 503 after Beds24 made the booking
  (the quote is then held for two minutes, so it is not booked twice).
- **The offer's `price`.** The adapter takes it as the total of the stay, with Beds24's fees and taxes, as Beds24's
  own booking page would charge it. The documentation does not say whether it includes cleaning fees or taxes.
- **Which offer is the standard one.** The adapter takes offer 1, or the only offer Beds24 gives for the stay.
- **`price1`** as the calendar's nightly price, and whether a calendar run's `to` date is included (the adapter
  reads it as included).
- **The refresh token stays the same** when it is used: `GET /authentication/token` answers no new one in the
  documentation. If it changed, connections would end after the first renewal.
- **`expiresIn`:** the text says 24 hours, the examples say 86400 and 3600 seconds. The adapter uses what Beds24
  answers.
- **A refusal of a booking for a room that is not free:** the adapter reads an answer with no new id and an error
  that speaks of availability as "taken since the quote" (409). The exact words are not documented.
- **A refused token:** 401, and 403 for one that ended, are renewed once. The bodies of 401, 403 and 429 are not
  documented. The credit limit's headers are spelled two ways in the documentation; both are read.
- **Status names** of a booking that waits for the host: the adapter uses `request`.

**Verify against a real account**

1. Make an invite code with the four scopes, `npm run dev`, `npm run play -- invite_code=<code>`: the label, the
   room types and their guest numbers are the ones in Beds24.
2. Compare a calendar with Beds24's own calendar: open nights, prices, minimum stays, blocked days.
3. Quote a stay and compare the total with what Beds24's booking page charges for it, cleaning and taxes included.
4. `--book host_confirms` on a date nobody needs: the booking appears in Beds24 with the status Request, the guest,
   the price and the note; the adapter answered `requested` with an id. Confirm it in Beds24 and check
   `GET /v1/book/{id}` says `confirmed`; then cancel it.
5. Quote and book a night that is taken: the adapter answers 409.
6. Disconnect: the refresh token is gone in Beds24's API settings.
7. Watch the credits: a calendar costs one call, a quote two.

## Not built, and why

- **`bizplug_checkout`:** Beds24 has no hold that ends by itself, and a booking left open would block the room.
- **Several rooms of one type:** a room type with several units is one unit here, booked one room at a time, as
  `stay/1` has no field for a number of rooms.
- **Long-life tokens:** they are read only, and requests need `write:bookings`.
- **Photos, descriptions and amenities:** not read, to keep each account's credits for calendars and quotes.

## Publishing

BizPlug runs this adapter at `https://adapters.bizplug.ai/beds24`. Its listing is published as `community/integrations/beds24.json` (from the draft in
`listing/`), so a business can connect it; it has not yet been run against a real Beds24 account, so connect it on a
test plug-in first. BizPlug is not affiliated with Beds24.

## Licence

MIT. See [LICENSE](LICENSE).
