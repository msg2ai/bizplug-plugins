# BizPlug adapter for Starter Tours

> **Not connected to Starter Tours yet.** This folder was made with the adapter kit's `new` command. It is a complete
> `activity/1` adapter that passes its tests, but it still talks to the kit's imaginary booking system. It serves
> Starter Tours once `src/system.ts` calls Starter Tours's real API. The steps are in the kit's
> [implementation guide](../../GUIDE.md). Take this note out when that is done.

An open-source adapter that serves a tour operator's or attraction's Starter Tours tours, start times and places left
to its BizPlug plug-in, with signed ticket prices and bookings made in Starter Tours, by BizPlug's
[`activity/1` contract](../../contracts/activity-1.md). That contract is a **DRAFT**: BizPlug does not call it yet. It is
built on the [adapter kit](../../README.md): no database, no dependencies, nothing to build.

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo
```

That runs the adapter on your machine with a stand-in for Starter Tours and plays BizPlug's part against it over
HTTP: it connects, reads the location, the products and a week of start times, gets a signed quote, books it (twice:
one booking), reads its state and cancels it. Every request is signed the way BizPlug signs it.

```bash
npm test         # what the adapter promises BizPlug, against the stand-in
npm run dev      # the adapter alone on http://127.0.0.1:8787, with nothing to set
```

## Make it yours

1. `src/system.ts`: the calls to Starter Tours's API. Keep what each method answers; change how it asks.
2. `test/helpers.ts`: the stand-in. Make it answer as Starter Tours's documentation says, mistakes included.
3. `src/app.ts`: only where Starter Tours differs: how a business connects, which tours are booked at once or as a
   request, how its booking states read in `activity/1`'s words.

Then `npm test` and `npm run demo` again.

## What a business enters

| Field | What it is |
| --- | --- |
| `api_key` | The API key of its Starter Tours account. |
| `booking_url` (optional) | Its own booking page, `https`. With it, a quote also offers a booking link there. |

Write here where in Starter Tours a business finds its key, and what the key must be allowed to do.

## What is kept, and where

| What | Where |
| --- | --- |
| The business's API key and booking page | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| A quote | Nowhere: it is in the signed offer. |
| A booking | In Starter Tours. Its id here carries Starter Tours's own id. |
| "This quote already became a booking" | The store, for 24 hours, under a name made from the quote. Nothing of the customer or the price. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says when
to give it a file, Redis or MongoDB.

## From Starter Tours to `activity/1`

Fill this in as you write `src/system.ts`: for each call, which page of Starter Tours's documentation it comes from.

| `activity/1` | Starter Tours |
| --- | --- |
| `POST /v1/connect` | `GET /v1/company` and `GET /v1/tours`, to check the key |
| `GET /v1/status`, `/v1/location`, `/v1/products` | The same two, read once a minute for each connection |
| `GET /v1/availability` | `GET /v1/tours/{id}/departures` |
| `POST /v1/quote` | The same departures for the one date: each ticket at the departure's price, else the tour's |
| `POST /v1/book` | `GET /v1/bookings?external_ref=` (a booking whose answer was lost), then `POST /v1/bookings` |
| `GET /v1/book/{id}` | `GET /v1/bookings/{id}`: `pending` is `requested`; the other states keep their names |
| `DELETE /v1/book/{id}` | `POST /v1/bookings/{id}/cancel`: 409 past the cut-off |

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). This adapter
adds one, for testing against another address than Starter Tours's own: `STARTER_API_BASE`.

```bash
npm start
```

## Not verified

Say here, plainly, what was never run against a real Starter Tours account. Until `src/system.ts` is rewritten that
is everything: only the stand-in in `test/helpers.ts` has answered this adapter.

## Licence

MIT. See `LICENSE`.
