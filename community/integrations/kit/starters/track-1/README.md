# BizPlug adapter for Starter Members

> **Not connected to Starter Members yet.** This folder was made with the adapter kit's `new` command. It is a
> complete `track/1` adapter that passes its tests, but it still talks to the kit's imaginary membership system. It
> serves Starter Members once `src/system.ts` calls Starter Members's real API. The steps are in the kit's
> [implementation guide](../../GUIDE.md). Take this note out when that is done.

An open-source adapter that serves an organization's Starter Members member directory, membership look-ups and
requests (a membership application, an enquiry) to its BizPlug plug-in, by BizPlug's
[`track/1` contract](../../contracts/track-1.md) (a DRAFT: BizPlug does not call it yet). It is built on the
[adapter kit](../../README.md): no database, no dependencies, nothing to build.

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo
```

That runs the adapter on your machine with a stand-in for Starter Members and plays BizPlug's part against it: it
connects, reads the organization and the directory, looks a membership up (and with a wrong email), sends an
application, sends it again (the same one), reads its state and withdraws it. Every request is signed the way
BizPlug signs it, and nothing leaves your machine.

```bash
npm test        # what the adapter promises BizPlug, against the stand-in
npm run dev     # the adapter alone on http://127.0.0.1:8787, with nothing to set
```

## Make it yours

1. `src/system.ts`: the calls to Starter Members's API. Rewrite each method's insides; keep what it answers.
2. `test/helpers.ts`: the stand-in. Make it answer as Starter Members's documentation says, mistakes included.
3. `src/app.ts`: only where Starter Members differs: how an organization connects, which members and fields the
   directory may show, its words for a membership's and a request's state.

## What an organization enters

| Field | What it is |
| --- | --- |
| `api_key` | The API key of its Starter Members account. |

Write here where in Starter Members an organization finds its key, and what the key must be allowed to do.

## Privacy (track/1 §2)

- **Directory:** only members who agreed to be listed, and only the fields they marked public. A website that is
  not `https`, an email that is not an address: left out. A listing's id is opaque, never the member number.
- **Lookup:** the member number and the email on record. It answers the state, the level and the renewal date,
  nothing else. An unknown number, another email and too many tries (5 per number, about 120 per connection, per
  15 minutes) all answer the kit's `NOT_FOUND`, byte for byte.
- **Requests:** always answered `received`, whoever sends them; a state never shows an email or a phone number.

## What is kept, and where

| What | Where |
| --- | --- |
| The organization's API key | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| A request | In Starter Members. Its id here carries Starter Members's own id, tagged for the connection. |
| "This request id already became an application" | The store, for 24 hours, under a name made from it. |
| How often a number was looked up | The store, for 15 minutes, under a name made from the number. |
| The organization and its directory | This process's memory, for a minute. |

Without `STORE_URL` the store is this process's memory, which is right for one instance. The kit's README says
when to give it a file, Redis or MongoDB.

## From Starter Members to `track/1`

Fill this in as you write `src/system.ts`: for each call, which page of Starter Members's documentation it comes from.

| `track/1` | Starter Members |
| --- | --- |
| `POST /v1/connect`, `GET /v1/status`, `GET /v1/organization` | `GET /v1/organization` (read once a minute) |
| `GET /v1/directory` | `GET /v1/members`: `listed` and `public` only (read once a minute) |
| `POST /v1/lookup` | `GET /v1/members/{number}` |
| `POST /v1/request` | `POST /v1/applications` |
| `GET /v1/request/{id}` | `GET /v1/applications/{id}` |
| `DELETE /v1/request/{id}` | `POST /v1/applications/{id}/withdraw` |

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). This
adapter adds one, for testing against another address than Starter Members's own: `STARTER_API_BASE`.

```bash
npm start
```

## Not verified

Say here, plainly, what was never run against a real Starter Members account. Until `src/system.ts` is rewritten
that is everything: only the stand-in in `test/helpers.ts` has answered this adapter.

## Licence

MIT. See `LICENSE`.
