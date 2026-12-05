# Jobber adapter (`quote/1`, DRAFT reference)

**Status: DRAFT, deployed but not started or listed.** This adapter is the reference for BizPlug's DRAFT [`quote/1`](../../kit/contracts/quote-1.md)
contract: a home-service business (cleaning, windows, lawn care, plumbing, HVAC, pest control...) connects its
[Jobber](https://getjobber.com) account; BizPlug's `quote` engine then shows the business's own services and prices,
gives the customer a signed estimate for the job they describe, and sends their request to Jobber for the business
to price and confirm. BizPlug's listing check knows `quote/1`, and a business can
connect a `quote/1` integration under Partner integrations in the BizPlug portal (plug-in 0.100.0), but the plug-in
does not read it yet when answering customers: it keeps using the business's published price list. This adapter is deployed
but not started or listed, and it has **not been run against a real Jobber
account**: everything below marked *to verify* must be checked with a Jobber developer account before a listing is
published. BizPlug has deployed it at `https://adapters.bizplug.ai/jobber`, but it is not started until BizPlug has its own Jobber app
(`JOBBER_CLIENT_ID` and `JOBBER_CLIENT_SECRET`). The listing still waits in `listing/` until the adapter has been
tested on a real Jobber account; a separate pull request then publishes it as `community/integrations/jobber.json`.
BizPlug is not affiliated with Jobber.

Industry folder: `home-services/` (BizPlug's `home-services` industry; the same adapter serves its `cleaning`,
`landscaping`, `pest-control`, `plumbing`, `electricians` and `hvac` plug-ins, which all run the `quote` engine).

```bash
npm run demo     # the adapter and a stand-in Jobber on your machine: OAuth, services, estimates, a request
npm test         # no network
npm run dev      # the adapter on 127.0.0.1 in development mode (point JOBBER_API_BASE at a stand-in or the real API)
```

Node 22.18 or later; no dependencies (TypeScript only for `npm run typecheck`).

## What it does

| quote/1 | Jobber |
| --- | --- |
| `connect` (redirect) | A settings page of the adapter's own (currency, time zone, postal codes served), then Jobber's OAuth 2.0 authorization code flow with PKCE (`/api/oauth/authorize`, `/api/oauth/token`) |
| `GET /v1/status` | `query { account { id name } }` and the services |
| `GET /v1/location` | The account's id and name, and the settings chosen at connect |
| `GET /v1/services` | `productOrServices` (all pages, up to 500), mapped as below |
| `POST /v1/estimate` | Worked out by the adapter from those prices (the kit's `priceEstimate`): Jobber has no estimate call. Signed, valid 10 minutes, never binding |
| `POST /v1/request` | `clients(searchTerm: <email>)`, else `clientCreate` (with the job's address as a property); then `requestCreate` with the job, the estimate, the customer's words, the answers, the preferred dates, contact and address in `requestDetails`, and an `assessment` at the wished time when `book_visit` is sent |
| `GET /v1/request/{id}` | `request(id)`: its `requestStatus`, quotes and jobs |
| `DELETE /v1/request/{id}` | `requestArchive`, only while the request is still new |
| `DELETE /v1/connect` | The tokens forgotten; `appDisconnect` tells Jobber (best effort) |

### Services: how a Jobber price list becomes a catalog

Jobber has one price per item (`defaultUnitCost`, before tax), `taxable`, `visible`, `durationMinutes`,
`quantityRange` and a product/service category, and no starting prices, unit names or add-ons. So the adapter reads
a few conventions the business can follow in **Settings > Products & Services**:

| In Jobber | In quote/1 |
| --- | --- |
| A service, visible | A service; products (materials) and hidden items are left out |
| Price 0, or a price the currency cannot carry exactly (1/10 of a cent) | `on_request`: the estimate answers "needs a visit" |
| Description starting "From" or "Starting at" | `from`: a starting price; the estimate's total is a lower bound |
| Quantities enabled (`quantityRange`), or a name ending "per <unit>" / "/ <unit>" ("Window cleaning per window") | `per_unit`, with Jobber's minimum and maximum quantity, and the unit from the name |
| Anything else | `fixed` |
| An item named "Add-on: <name>" | An add-on offered with every service, at its price once per line |

Ids: a Jobber id is a base64 global id (`gid://Jobber/ProductOrService/123`); the service id is `svc-123`, or a hash
of the id when it is not in that form. Prices are before tax (`prices_include_tax: false`); an estimate with a
taxable line says `taxes_extra: true` (the tax rate is set on the business's own quote in Jobber).

The currency is chosen when connecting (USD, CAD, GBP, AUD, NZD, EUR, ZAR): Jobber's API documents no account
currency (*to verify*).

### Requests: once per estimate

One signed estimate makes at most one Jobber request (the kit's `placeOnce`): a repeat answers the first request's
id, on any instance sharing the store. If the answer of `requestCreate` is lost (a timeout after Jobber made it), the
retry finds the request instead of making another: the request's **title** ends in `(BizPlug <reference>)`, a
reference derived from the signed offer, and the adapter lists the client's requests (`requests(filter: { clientId
})`) and matches it before creating anything. Jobber's `RequestCreateInput` has no custom fields, so the title (and
a "BizPlug / Reference" item in the request's details) carries it.

Before sending, the catalog is read again: a service gone or a price changed since the estimate answers `409
unavailable`, and nothing is sent.

The request's details (`requestDetails.form.sections`, label and answer text each): **Job** (each line, its estimate
and add-ons), **Estimate** (the total, "from" and "plus tax" as they apply, and that it is not a final price),
**In the customer's words**, **Answers**, **Preferred dates**, **Contact and address**, **BizPlug** (the reference).

### State mapping

| Jobber | quote/1 |
| --- | --- |
| A job, or a quote `approved`/`converted` | `accepted` |
| Request `archived` | `cancelled` when the customer withdrew it here, else `declined` |
| Request `completed` | `completed` |
| A quote `awaiting_response` / `changes_requested`, or request `converted` | `quoted` |
| Request `upcoming`, `today`, `overdue` (an assessment is booked) | `scheduled` |
| Request `unscheduled`, `assessment_completed`, or a draft quote | `reviewing` |
| Request `new` | `requested` (the only state that can be withdrawn) |

## Connecting (for a business, once listed)

1. In the BizPlug portal, open the plug-in, **Integrations**, **Partner integrations**, the Jobber listing, **Connect**.
2. The adapter's page asks for the currency of your Jobber prices, your time zone and, optionally, the postal codes
   you serve (`787*` for every code that starts with 787). Estimates for other postal codes answer "outside the
   service area".
3. Sign in to Jobber as an admin and approve the app's access.
4. Check the connection. Your services appear as Jobber lists them; follow the conventions above for starting
   prices, per-unit prices and add-ons.

Requests appear in Jobber under **Requests**, with a new client when the customer's email is not already one of
yours. You price them and confirm with the customer from Jobber, as usual.

## Verified from the docs, and to verify

Read from Jobber's Developer Center (developer.getjobber.com) and its GraphQL schema documentation; not yet run
against a live account.

**Verified from the docs**

- GraphQL endpoint `POST https://api.getjobber.com/api/graphql`, `Authorization: Bearer <access token>`, and the
  **required** `X-JOBBER-GRAPHQL-VERSION` header (dated versions, `2025-04-16` in Jobber's own examples, each
  supported for at least 12 months; responses warn when a version nears its end). `JOBBER_API_VERSION` sets it.
- OAuth 2.0 authorization code flow: `https://api.getjobber.com/api/oauth/authorize?response_type=code&client_id&redirect_uri&state&code_challenge&code_challenge_method=S256`
  (PKCE recommended, S256 only); token endpoint `POST /api/oauth/token`, form-encoded, with `client_id`,
  `client_secret`, `grant_type`, and `code` + `redirect_uri` + `code_verifier`, or `refresh_token`.
- Refresh Token Rotation: for apps created after 2 January 2024 each refresh returns a new refresh token and the
  previous one is invalidated at once. The adapter therefore keeps the newest pair in the store (sealed) and needs a
  durable store on a server; the refresh token sealed in the connection token is only a fallback for an app without
  rotation, or a store that lost the entry before the first renewal.
- A refresh token stops working when the admin disconnects the app in Jobber, `appDisconnect` is called, the account
  churns or is downgraded, the client secret is regenerated, or the app is re-authorized after a scope change: the
  adapter then answers 401 and the business connects again.
- The Marketplace's own "Connect" button starts the flow without `state` or PKCE: the adapter answers that the
  connection must start from BizPlug.
- Rate limits: 2,500 requests per 5 minutes per app and account; a query-cost bucket of 10,000 points restored at
  500 points a second, with `extensions.cost` (`requestedQueryCost`, `throttleStatus.currentlyAvailable`,
  `restoreRate`) on every answer. A `THROTTLED` error answers 503 with `retry-after` the seconds the bucket needs.
- `query { account { id name } }` works whatever the scopes.
- `ProductOrService` fields `id`, `name`, `description`, `category`, `defaultUnitCost`, `taxable`, `visible`,
  `durationMinutes`, `quantityRange`.

**To verify with a developer account** (from the community dump of the schema and the docs' type pages, not yet
exercised)

- `productOrServices(first, after)` is documented as deprecated in favour of `products`: switch to `products` once
  its filter is checked (the adapter filters services itself either way).
- `quantityRange { quantityEnabled minQuantity maxQuantity }` and the values of `category` (the adapter treats any
  value containing "product" as a product).
- `clients(searchTerm:)` matching an email address (if not, a returning customer gets a second client; nothing else
  goes wrong), `Client.emails { address }`.
- `clientCreate` input: `emails: [{ description: MAIN, primary, address }]`, `phones: [{ description: MOBILE,
  primary, number }]`, `properties: [{ address: { street1, street2, city, province, postalCode, country } }]`.
- `requestCreate(input: { clientId, title, requestDetails: { form: { sections: [{ label, items: [{ label,
  answerText }] }] } }, assessment: { instructions, schedule: { startAt: { date, time, timezone } } } })` and the
  `time` format (`HH:MM:SS` sent).
- `requests(filter: { clientId }, sort: [{ key: REQUESTED_AT, direction: DESCENDING }])`, `request(id)` with
  `requestStatus`, `quotes { nodes { quoteStatus } }`, `jobs`, `updatedAt`; the `RequestStatusTypeEnum` values as
  the API spells them (the mapping above compares them case-insensitively).
- `requestArchive(requestId)` and `appDisconnect` payload shapes.
- Whether the token answer includes `expires_in` (the adapter otherwise reads the access token's own `exp`, else
  60 minutes).
- The scopes the app needs: read clients, write clients, read and write requests, read products and services (set
  in the Developer Center; Jobber names them there).
- Jobber's answer to an unknown request id (the adapter answers 404 for any GraphQL error on that lookup).

**Jobber's side for a listing.** A Developer Center account is self-serve; an app in draft can be connected to the
developer's own (test) Jobber account. Connecting other businesses' accounts needs the app to be published in
Jobber's App Marketplace, which Jobber reviews (*to verify*: the review's requirements and time). The app's OAuth
callback URL must be the adapter's `<base_url>/oauth/callback`.

## Deploy

As every adapter in this folder ([kit/README.md](../../kit/README.md)): `ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY`,
`CONNECTION_SECRET_KEY`, and:

| Variable | Required | |
| --- | --- | --- |
| `JOBBER_CLIENT_ID`, `JOBBER_CLIENT_SECRET` | yes (on localhost a stand-in's are assumed) | The OAuth app from Jobber's Developer Center. Its callback URL is `<ADAPTER_BASE_URL>/oauth/callback` |
| `STORE_URL` | yes on a server | Jobber rotates refresh tokens: the newest must survive a restart. `file:./data/adapters.db` for one machine, `redis://` or `mongodb://` for several. The adapter refuses to start on a server without one |
| `JOBBER_API_VERSION` | no | Default `2025-04-16` |
| `JOBBER_API_BASE` | no | Default `https://api.getjobber.com/api` (https only, or http on localhost for a stand-in) |

The shared server ([server.mts](../../server.mts)) and its Dockerfile serve it with the other adapters; it can also run
alone (`npm start`).

## Not built

- BizPlug's checkout: a job is never paid in the chat (`host_confirms` only).
- A Jobber Quote draft beside the Request: `quoteCreate` needs a property and line items the business sets; the
  business converts the Request to a Quote in Jobber.
- Webhooks (`REQUEST_UPDATE`, `QUOTE_SENT`...): the state is read when BizPlug asks.
- Open assessment times: `book_visit` sends the customer's wished time and the business confirms it.
- A radius service area: only postal codes (no geocoding).
- Prices that depend on the answers to questions: Jobber has no such rules; the answers are passed on to the business.
