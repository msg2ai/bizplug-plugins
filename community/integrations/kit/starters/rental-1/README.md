# BizPlug adapter for Starter Rentals

> **Not connected to Starter Rentals yet.** This folder was made with the adapter kit's `new` command. It is a
> complete `rental/1` adapter that passes its tests, but it still talks to the kit's imaginary booking system. It
> serves Starter Rentals once `src/system.ts` calls Starter Rentals's real API. The steps are in the kit's
> [implementation guide](../../GUIDE.md). Take this note out when that is done.

An open-source adapter that serves a business's Starter Rentals branches, things to rent, availability by the hour
or the day, exact prices and bookings to its BizPlug plug-in, by BizPlug's
[`rental/1` contract](../../contracts/rental-1.md) (a DRAFT: BizPlug does not call it yet). It is built on the
[adapter kit](../../README.md): no database, no dependencies, nothing to build.

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo
```

That runs the adapter on your machine with a stand-in for Starter Rentals and plays BizPlug's part against it: it
connects, reads the branches, what can be rented and what is free, gets a signed quote, books it (twice, for one
booking), reads its state and cancels it. Every request is signed the way BizPlug signs it, and nothing leaves your
machine.

```bash
npm test        # what the adapter promises BizPlug, against the stand-in
npm run dev     # the adapter alone on http://127.0.0.1:8787, with nothing to set
```

## Make it yours

1. `src/system.ts`: the calls to Starter Rentals's API. Its top comment lists the imaginary API; replace each
   method's inside with your system's call, and keep what it answers.
2. `test/helpers.ts`: the stand-in. Make it answer as your system's documentation says, so the tests and the demo
   check your adapter against it.
3. `src/app.ts`: only where your system differs: how a business connects, which booking methods it offers
   (`METHODS`), its statuses (`STATES`) and reasons (`REASONS`), whether a rental may end at another branch.

## What a business enters

| Field | What it is |
| --- | --- |
| `api_key` | The API key of its Starter Rentals account. |

Write here where in Starter Rentals a business finds its key, and what the key must be allowed to do.

## What is kept, and where

| What | Where |
| --- | --- |
| The business's API key | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| A quote | Nowhere: it is in the signed offer. |
| A booking | In Starter Rentals, with a reference made from the offer. Its id here carries Starter Rentals's own id. |
| "This offer already became a booking" | The store, for 24 hours, under a name made from the offer. Nothing of the customer or the price. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says
when to give it a file, Redis or MongoDB.

## From Starter Rentals to `rental/1`

Fill this in as you write `src/system.ts`: for each call, which page of Starter Rentals's documentation it comes from.

| `rental/1` | Starter Rentals |
| --- | --- |
| `POST /v1/connect`, `GET /v1/status` | `GET /v1/shop`, `GET /v1/branches`, `GET /v1/items`, to check the key |
| `GET /v1/locations`, `GET /v1/resources` | The same three, read once a minute for each connection |
| `GET /v1/availability` | `GET /v1/availability` |
| `POST /v1/quote` | `POST /v1/quotes`: the total is Starter Rentals's own, never added up here |
| `POST /v1/book` | `GET /v1/bookings?reference=` (a booking an earlier try made), then `POST /v1/bookings`: an `option` for `host_confirms`, `confirmed` for `instant` |
| `GET /v1/book/{id}` | `GET /v1/bookings/{id}` |
| `DELETE /v1/book/{id}` | `POST /v1/bookings/{id}/cancel` |

Statuses: `option` is `requested`, `out` is `in_use`, `returned` is `completed`; `confirmed`, `declined`,
`cancelled` and `no_show` are themselves.

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). This
adapter adds one, for testing against another address than Starter Rentals's own: `STARTER_API_BASE`.

```bash
npm start
```

## Not verified

Say here, plainly, what was never run against a real Starter Rentals account. Until `src/system.ts` is rewritten
that is everything: only the stand-in in `test/helpers.ts` has answered this adapter.

## Licence

MIT. See `LICENSE`.
