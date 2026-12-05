# ServiceM8 adapter (`quote/1`, DRAFT reference)

**Status: DRAFT, deployed and listed.** This adapter serves BizPlug's DRAFT [`quote/1`](../../kit/contracts/quote-1.md)
contract for a home-service business (plumbing, electrical, HVAC, cleaning, pest control...) that runs on
[ServiceM8](https://www.servicem8.com). BizPlug's `quote` engine then shows the business's own price list, gives the
customer a signed estimate for the job they describe, and sends their request to ServiceM8 as a new job in the
**Quote** stage, for the business to price, send its own quote and confirm. BizPlug's listing check knows `quote/1`, and a business can
connect a `quote/1` integration under Partner integrations in the BizPlug portal (plug-in 0.100.0), but the plug-in
does not read it yet when answering customers: it keeps using the business's published price list. This adapter is deployed
and listed, but it has **not been run against a real ServiceM8 account**: it was written from ServiceM8's published API
reference, and everything under [Not verified](#not-verified) should be checked on a test plug-in.
BizPlug runs it at `https://adapters.bizplug.ai/servicem8`; its listing is published as `community/integrations/servicem8.json` (from the draft in `listing/`), so a business can connect it, but it has not yet been tested on a real ServiceM8 account, so connect it on a test plug-in first. BizPlug
is not affiliated with ServiceM8.

ServiceM8 is sold in Australia, New Zealand, the United Kingdom and the United States.

```bash
npm run demo     # the adapter and a stand-in ServiceM8 on your machine: connect, services, estimates, a request
npm test         # no network
npm run dev      # the adapter alone on 127.0.0.1 in development mode (SERVICEM8_API_BASE points it elsewhere)
```

Node 22.18 or later; no dependencies (TypeScript only for `npm run typecheck`).

## What a business needs, and how it connects

- A ServiceM8 account, and an **API key**: in ServiceM8, **Settings > API Keys** (ServiceM8: "You do not need a
  ServiceM8 Developer account to use API keys"). The key is sent in the `X-API-Key` header on every call.
- Its services in the **Price List** (ServiceM8's materials), each with a price, as below.
- Optionally the postal codes it serves. ServiceM8 has no service area the API returns, so the business types them
  when connecting; an estimate for another postal code answers `outside_service_area`.

| Field | What it is |
| --- | --- |
| `api_key` | The ServiceM8 API key. Checked with ServiceM8 (`GET /vendor.json` and `GET /material.json`) before a token is issued. |
| `postal_codes` | Optional. Codes or beginnings ending in `*` (`2000*`, `SW1*`), separated by commas. Empty: no area is checked. |

Connecting is refused, with the reason, when the key is not accepted, when the account's currency cannot be passed
on exactly (HUF and the other currencies the kit's `priceable` refuses), when it has no valid time zone, or when its
price list has no service.

## What it does

All calls go to `https://api.servicem8.com/api_1.0` with `X-API-Key` (ServiceM8 API reference, developer.servicem8.com/reference):

| quote/1 | ServiceM8 |
| --- | --- |
| `POST /v1/connect` | `GET /vendor.json` (the account: `uuid`, `name`, `currency`, `timezone_name`, `website`) and `GET /material.json?$filter=active eq 1&cursor=-1` |
| `GET /v1/status`, `/v1/location`, `/v1/services` | The same two calls, read at most once a minute for each connection |
| `POST /v1/estimate` | Worked out by the adapter from those prices (the kit's `priceEstimate`): ServiceM8 has no estimate call. Signed, valid 10 minutes, never binding |
| `POST /v1/request` | `GET /job/{uuid}.json` (was it made already?), the price list again (still offered, same price), `GET /companycontact.json?$filter=email eq '<email>' and active eq 1`, else `POST /company.json` and `POST /companycontact.json` (type `BILLING`); then `POST /job.json` (status `Quote`); then `POST /jobcontact.json` (type `JOB`) and `POST /jobmaterial.json` for each estimated line and add-on |
| `GET /v1/request/{id}` | `GET /job/{uuid}.json` |
| `DELETE /v1/request/{id}` | `DELETE /job/{uuid}.json`, which in ServiceM8 archives the job (`active` 0); only while no quote was sent and nothing is scheduled |

`GET /v1/location` answers the account's uuid, name, currency, time zone and website, the postal codes given at
connect, `methods: ["host_confirms"]` and `visits: true`. ServiceM8's account record has its address only as one
billing-address text and no phone, so neither is passed on.

### Services: how a ServiceM8 price list becomes a catalog

A ServiceM8 material has a name, a description, one price (text, in the account's currency), whether that price
includes tax (`price_includes_taxes`) and whether it is counted stock (`item_is_inventoried`). It has no starting
price, unit name, quantity range or add-on, so the adapter reads a few conventions the business can follow in its
price list:

| In ServiceM8 | In quote/1 |
| --- | --- |
| An active material that is not counted stock | A service, id = the material's uuid. Stock items and inactive ones are left out |
| A price of 0, empty, or with more decimals than the currency has | `on_request`: the estimate answers "needs a visit" |
| A price on the other tax basis than most priced materials | `on_request`: one answer says once whether prices include tax, and a price is never converted |
| Description starting "From" or "Starting at" | `from`: a starting price; the estimate's total is a lower bound |
| A name ending "per <unit>" or "/ <unit>" ("Window cleaning per window") | `per_unit`, with that unit |
| Anything else | `fixed` |
| A material named "Add-on: <name>" | An add-on offered with every service, at its price once per line |

`prices_include_tax` is what most priced materials say. ServiceM8 gives a tax rate per material only as a uuid, so
`taxable` is left out and an estimate never states a tax amount.

### Requests: once per estimate

One signed estimate makes at most one ServiceM8 job (the kit's `placeOnce`): a repeat answers the first request's
id. The job's uuid is not ServiceM8's choice: the adapter gives it in `POST /job.json` ("UUID is optional for record
creation"), made from the signed offer. So when ServiceM8's answer is lost (a timeout after it made the job), the
retry two minutes later finds the job with `GET /job/{uuid}.json` and makes no second one. Before sending, the price
list is read again: a service gone or a price changed since the estimate answers `409 unavailable`, and nothing is
sent.

The job carries everything in `job_description`: each line and its add-ons, the estimate ("from 262.00 USD before
tax, shown in the chat as an estimate, not a final price"), the customer's words, the answers to the business's
questions, the preferred dates, a wished assessment visit time, and a BizPlug reference (also in
`purchase_order_number`). `job_address` is the job's address on one line. The customer is the job's contact and the
client's billing contact; a client whose contact already has the customer's email is reused. Once the job exists,
its contact and its lines are added as well as they go: a part that fails does not fail the request, because the
business sees the job and its description either way.

A wished visit time (`book_visit`) is written into the job for the business to confirm; no schedule entry is made,
because a ServiceM8 job activity needs a staff member the customer cannot choose.

### State mapping

| ServiceM8 job | quote/1 |
| --- | --- |
| `Quote`, no quote sent, nothing scheduled | `requested` |
| `Quote`, `job_is_scheduled_until_stamp` set | `scheduled` |
| `Quote`, `quote_sent` 1 | `quoted` |
| `Work Order` | `accepted`, or `scheduled` when a visit is scheduled |
| `Completed` | `completed` |
| `Unsuccessful` | `declined` |
| Archived (`active` 0) | `cancelled` when the customer withdrew it here, else `declined` |

The business's own quote total is not passed on: ServiceM8's `total_invoice_amount` is not documented as the quote's
total, nor whether it includes tax. `updated_at` is left out: ServiceM8's `edit_date` has no time zone.

## What is kept, and where

| What | Where |
| --- | --- |
| The business's API key and postal codes | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. |
| An estimate | Nowhere: it is in the signed offer. |
| A request | In ServiceM8, as a job. Its id here carries the job's uuid, tagged for this connection. |
| "This estimate already became a request" | The store, for 24 hours. |
| "The customer withdrew this request here" | The store, for 400 days, to tell `cancelled` from `declined`. |
| A signature that was used, a connection that was disconnected | The store: a signature for about 3 minutes, a disconnection for good. |

## Deploy

As every adapter on the kit ([the kit's README](../../kit/README.md), Deploy): `ADAPTER_BASE_URL`,
`ADAPTER_SIGNING_KEY`, `CONNECTION_SECRET_KEY` (`npm run keys`), and `STORE_URL` when more than one instance runs
or when "withdrawn here" must survive a restart. `SERVICEM8_API_BASE` points the adapter at another address than
`https://api.servicem8.com/api_1.0` (a stand-in); outside your machine it must be https.

ServiceM8 allows 180 requests a minute and 20,000 a day per account; a 429 answers `503` with a retry after 60
seconds. A request makes about 6 to 10 calls.

## Verify against a real account

Run `npm run dev`, then the conformance runner
(`node ../../kit/bin/conform.ts http://127.0.0.1:8787 --contract quote/1 --dev --insecure-local --field api_key=<key>`),
first without `--write`. On a test account only, with `--write`:

- [ ] `GET /vendor.json` with `X-API-Key` answers an array with the account, and `currency` and `timezone_name` are filled.
- [ ] `GET /material.json?$filter=active eq 1&cursor=-1` answers the price list; `price` is decimal text; `cursor` and `$filter` work together; `x-next-cursor` comes after 1,000.
- [ ] A material's `price_includes_taxes` matches what the price list shows; labour and service items have `item_is_inventoried` 0.
- [ ] `GET /companycontact.json?$filter=email eq '<email>' and active eq 1` finds a client by email.
- [ ] `POST /job.json` with a `uuid` of the adapter's own makes the job with that uuid and answers it in `x-record-uuid`; a second `POST` with the same uuid is refused or changes nothing.
- [ ] The job appears in the Quote stage with its address, description, client, job contact and lines; `price` (ex-tax) or `displayed_amount` with `displayed_amount_is_tax_inclusive` sets the line price as listed.
- [ ] `quote_sent` turns 1 when the business sends its quote; `job_is_scheduled_until_stamp` is set once a visit is scheduled, and empty or `0000-00-00 00:00:00` before.
- [ ] `DELETE /job/{uuid}.json` archives the job and `GET /job/{uuid}.json` still answers it with `active` 0.
- [ ] A revoked key answers 401.

## Not verified

Written from ServiceM8's API reference (developer.servicem8.com, read 2026-12-05) only; no sandbox is documented,
and no real account has answered this adapter. In particular:

- That a job may be created with a `uuid` the caller chooses, and what a second create with the same uuid does
  (the reference says a uuid is optional for record creation).
- How `$filter` and `cursor` combine on `material.json`, and how an email with a `'` must be escaped in `$filter`.
- The format of `job_is_scheduled_until_stamp` when nothing is scheduled, and that it is set by a scheduled visit.
- That `displayed_amount` with `displayed_amount_is_tax_inclusive` "1" sets a tax-inclusive line price.
- That a client contact's `is_primary_contact` "1" and type `BILLING` behave as documented.
- How ServiceM8 shows the job to the business (a new job in Quote with no staff assigned), and whether creating
  jobs by API has a cost on the account (the OAuth scope `create_jobs` says "creating jobs may incur account
  charges").

## Limits

- An estimate is the business's price list worked out, never its confirmed price; ServiceM8 prices nothing itself.
- No starting prices, units, quantity ranges or add-ons beyond the naming conventions above; no questions (the
  price list has none), so `questions` is never sent.
- No tax amounts; no business quote total in the request state.
- Visit times are wishes written into the job, not scheduled.
- Only API keys: ServiceM8's OAuth (for public add-ons, which need partner registration) is not used.

## Licence

MIT. See `LICENSE`.
