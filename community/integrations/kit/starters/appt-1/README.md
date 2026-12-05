# BizPlug adapter for Starter Calendar

> **Not connected to Starter Calendar yet.** This folder was made with the adapter kit's `new` command. It is a
> complete `appt/1` adapter that passes its tests, but it still talks to the kit's imaginary scheduling system. It
> serves Starter Calendar once `src/system.ts` calls Starter Calendar's real API. The steps are in the kit's
> [implementation guide](../../GUIDE.md). Take this note out when that is done.

An open-source adapter that serves a business's Starter Calendar services, real open times and appointments to its
BizPlug plug-in, by BizPlug's [`appt/1` contract](../../contracts/appt-1.md). That contract is a **DRAFT**: BizPlug
does not call it yet, and it may still change. The adapter is built on the [adapter kit](../../README.md): no
database, no dependencies, nothing to build.

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo
```

That runs the adapter on your machine with a stand-in for Starter Calendar and plays BizPlug's part against it: it
connects, reads the business, its services and open times, gets a signed offer, makes an appointment (twice, to show
one offer makes one), reads its state, moves it and cancels it. Every request is signed the way BizPlug signs it, and
nothing leaves your machine.

```bash
npm test          # what the adapter promises BizPlug, against the stand-in
npm run dev       # the adapter alone on http://127.0.0.1:8787, with nothing to set
```

## Make it yours

1. `src/system.ts`: the calls to Starter Calendar's API. Rewrite the inside of each method; keep what it answers.
2. `test/helpers.ts`: the stand-in. Make it answer as Starter Calendar's documentation says, then run `npm test`.
3. `src/app.ts`: only where Starter Calendar differs: how a service is booked (`methodsOf`), how it is paid
   (`paymentOf`), and its appointment statuses (`STATE`).

## What a business enters

| Field | What it is |
| --- | --- |
| `api_key` | The API key of its Starter Calendar account. |

Write here where in Starter Calendar a business finds its key, and what the key must be allowed to do.

## What is kept, and where

| What | Where |
| --- | --- |
| The business's API key and time zone | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| An offer | Nowhere: it is in its signature. |
| An appointment | In Starter Calendar, marked with the offer it came from. Its id here carries Starter Calendar's own id, tagged for the connection. |
| "This offer already became an appointment" | The store, for 24 hours, under a name made from the offer. Nothing of the customer. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says
when to give it a file, Redis or MongoDB.

## From Starter Calendar to `appt/1`

Fill this in as you write `src/system.ts`: for each call, which page of Starter Calendar's documentation it comes from.

| `appt/1` | Starter Calendar |
| --- | --- |
| `POST /v1/connect`, `GET /v1/status` | `GET /v1/business` and `GET /v1/services`, to check the key |
| `GET /v1/location` | `GET /v1/business` |
| `GET /v1/services` | `GET /v1/services`: `page` is `partner_link`, `confirm` is `host_confirms`, else `instant` |
| `GET /v1/availability`, `POST /v1/quote` | `GET /v1/services/{id}/times`, for the local days asked, as UTC instants |
| `POST /v1/appointment` | `POST /v1/appointments`, with the offer as `ref` so a retry never makes a second one |
| `GET /v1/appointment/{id}` | `GET /v1/appointments/{id}`: `pending` is `requested`, `done` is `completed`, `missed` is `no_show` |
| `DELETE /v1/appointment/{id}` | `DELETE /v1/appointments/{id}` |
| `POST /v1/appointment/{id}/reschedule` | `POST /v1/appointments/{id}/move`: the appointment keeps its id |

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). This
adapter adds one, for testing against another address than Starter Calendar's own: `STARTER_API_BASE`.

```bash
npm start
```

## Not verified

Say here, plainly, what was never run against a real Starter Calendar account. Until `src/system.ts` is rewritten
that is everything: only the stand-in in `test/helpers.ts` has answered this adapter.

## Licence

MIT. See `LICENSE`.
