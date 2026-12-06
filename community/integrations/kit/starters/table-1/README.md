# BizPlug adapter for Starter Tables

> **Not connected to Starter Tables yet.** This folder was made with the adapter kit's `new` command. It is a
> complete `table/1` adapter that passes its tests, but it still talks to the kit's imaginary reservation system. It
> serves Starter Tables once `src/system.ts` calls Starter Tables's real API. The steps are in the kit's
> [implementation guide](../../GUIDE.md). Take this note out when that is done.

An open-source adapter that serves a restaurant's Starter Tables open times to its BizPlug plug-in and sends the
reservation requests a customer makes in the chat to Starter Tables, by BizPlug's
[`table/1` contract](../../contracts/table-1.md) (a DRAFT: BizPlug calls it from plug-in version 0.102.0). It is built on the
[adapter kit](../../README.md): no database, no dependencies, nothing to build.

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo
```

That runs the adapter on your machine with a stand-in for Starter Tables and plays BizPlug's part against it: it
connects, reads the restaurant and a day's open times, gets a signed offer for one time, makes a reservation request
(twice, to show that one offer makes one booking), reads its state and cancels it. Every request is signed the way
BizPlug signs it, and nothing leaves your machine.

```bash
npm test          # what the adapter promises BizPlug, against the stand-in
npm run dev       # the adapter alone on http://127.0.0.1:8787, with nothing to set
```

## Make it yours

Three files, in this order:

1. `src/system.ts`: the calls to Starter Tables's API. Rewrite the insides of each method; keep what they answer.
2. `test/helpers.ts`: the stand-in. Make it answer as Starter Tables's documentation says, mistakes included.
3. `src/app.ts`: only where Starter Tables differs: how a restaurant connects, how a time or a state reads.

## What a restaurant enters

| Field | What it is |
| --- | --- |
| `api_key` | The API key of its Starter Tables account. |

Write here where in Starter Tables a restaurant finds its key, and what the key must be allowed to do.

## What is kept, and where

| What | Where |
| --- | --- |
| The restaurant's API key | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| An offered time | Nowhere: it is in the signed offer. |
| A reservation | In Starter Tables. Its id here carries Starter Tables's own booking id. |
| "This offer already became a reservation" | The store, for 24 hours, under a name made from the offer. Nothing of the customer. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says
when to give it a file, Redis or MongoDB.

## From Starter Tables to `table/1`

Fill this in as you write `src/system.ts`: for each call, which page of Starter Tables's documentation it comes from.

| `table/1` | Starter Tables |
| --- | --- |
| `POST /v1/connect`, `GET /v1/status`, `GET /v1/location` | `GET /v1/restaurant`, to check the key and read the time zone |
| `GET /v1/availability` | `GET /v1/restaurant` and `GET /v1/times?date=&party=`: local times made UTC here; `too_soon` from the notice |
| `POST /v1/quote` | The same two: the time asked for, or the nearest open ones |
| `POST /v1/reservation` | `POST /v1/bookings`: `pending` (`host_confirms`) or `confirmed` (`instant`); 409 when full |
| `GET /v1/reservation/{id}` | `GET /v1/bookings/{id}` |
| `DELETE /v1/reservation/{id}` | `DELETE /v1/bookings/{id}`; 409 once the party was seated |

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). This
adapter adds one, for testing against another address than Starter Tables's own: `STARTER_API_BASE`.

```bash
npm start
```

## Not verified

Say here, plainly, what was never run against a real Starter Tables account. Until `src/system.ts` is rewritten that
is everything: only the stand-in in `test/helpers.ts` has answered this adapter.

## Licence

MIT. See `LICENSE`.
