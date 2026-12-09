# bizplug-ownerrez

**Listed and running at `https://adapters.bizplug.ai/ownerrez`. Not yet tested against a live OwnerRez account: connect it on a test plug-in first.**

An open-source adapter that serves a host's [OwnerRez](https://www.ownerrez.com) properties, open nights, nightly
prices and stay totals to their [BizPlug](https://www.bizplug.ai) plug-in in ChatGPT and Claude. It speaks BizPlug's
[`stay/1`](https://github.com/msg2ai/bizplug-plugins/blob/main/integrations/stay-1.md) contract on one side and
OwnerRez's API v2 on the other. OwnerRez is a property management system (PMS) for vacation rentals.

Everything here is built from OwnerRez's published documentation (https://api.ownerrez.com/help/v2 and its OpenAPI
document, read 8 December 2026; the facts are in [docs/ownerrez-api-facts.md](docs/ownerrez-api-facts.md)) and tested
against a stand-in made from it. Read "Not verified against a live OwnerRez account" before a business relies on it.

MIT licence. No dependencies, no call to an AI. No guest data is kept or sent anywhere, and nothing is written to the
OwnerRez account. With a personal access token it needs no database; with OwnerRez's sign-in it keeps one thing, the
account's tokens, sealed in a store ("Sign in to OwnerRez instead").

## Try it

Node 22.18 or later, and nothing else: no install, no account, no database, no keys to make.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/vacation-rentals/ownerrez
npm run demo
```

The demo starts the adapter on your machine with a stand-in for OwnerRez, then plays BizPlug's part: it connects,
lists the properties, reads a calendar, gets a signed quote and the booking link. Every request is signed the way
BizPlug signs, and the adapter checks it the way it checks BizPlug. Nothing leaves your machine.

```
  ok    connect: "OwnerRez: 2 properties in USD". The token is 308 characters: the connection itself, sealed. The adapter kept no copy of it.
  ok    units: 2 (Gulf View 1204, Dune cottage)
  ok    calendar 310045: 21 of 21 days open, from 189.00 USD a night
  ok    quote 310045, 2027-01-19 to 2027-01-21: 591.36 USD, signed and verified; pay by partner_link
  ok    book (partner_link): redirect, http://127.0.0.1:56043/go/...
```

With a real OwnerRez account, still on your machine:

```bash
npm run dev                     # the adapter on http://127.0.0.1:8787, asking the real OwnerRez
npm run play -- email=<your OwnerRez email> token=<your personal access token>
```

The adapter is built on the [adapter kit](../../kit/README.md) next to it, which holds everything that is not about
OwnerRez: BizPlug's signature, the sealed tokens, the routes, the server.

## What it does

| stay/1 call | What the adapter does |
| --- | --- |
| `POST /v1/connect` | Lists the account's active properties with the email and personal access token, and answers a connection token with the two, the chosen properties and the booking page sealed inside it |
| `GET /v1/status` | How many properties are offered, reading the account again unless it was read in the last minute |
| `GET /v1/units` | One unit per active OwnerRez property (at most 50) |
| `GET /v1/calendar` | OwnerRez's calendar for one property: open nights, nightly rate, minimum stay, closed to arrival or departure |
| `POST /v1/quote` | OwnerRez's own price for the stay (a test quote, which is never saved), signed as a Vacation Rental Protocol v0.1 offer, with a link to the page where the guest books |
| `POST /v1/book`, `partner_link` | The offer's link, `https://<adapter>/go/<sealed link>`, which forwards to that page |
| `DELETE /v1/connect` | Ends the connection: its token and its booking links stop working |

`host_confirms` and `bizplug_checkout` are not offered (see "Not built, and why"), so the listing names the
capabilities `units`, `calendar` and `quote` only, as the Hostaway and Hospitable adapters do. The adapter makes
three kinds of call to OwnerRez and no other: `GET /v2/properties`, `GET /v2/calendar/{id}` and `POST /v2/quotes`
with `test: true`.

## Mapping

- **A unit is an OwnerRez property**, with the property's `id` as the unit id. `name` is `external_name` (the name
  guests see), else `name`; `max_guests`, `bedrooms` and `bathrooms` are the property's own; `url` is `public_url`
  when it is a public https address. A property without a name or `max_guests`, an inactive one and a snoozed one
  are not offered.
- **Which properties.** `GET /v2/properties?active=true&limit=100`, following `next_page_url` exactly as OwnerRez
  gives it (never `offset`, which OwnerRez refuses above 0 from 5 January 2027), at most 500; or exactly the property
  ids the business gave. The first 50 are offered. A next page on another address than OwnerRez's API is not
  followed, because the call carries the token.
- **One currency per connection.** Each property has its `currency_code`. A property whose currency cannot be passed
  on exactly is not offered (the kit's `priceable`: HUF, COP, IDR, PKR, RSD and some others), and properties in two
  currencies are refused at connect with a message asking for the ids of one. A calendar that answers in another
  currency than the connection's is not passed on.
- **Calendar** (`GET /v2/calendar/{property_id}?from=&to=`, both dates included). OwnerRez answers nights. A night is
  open when its `status` is `available`, its rules do not say `is_stay_disallowed`, and `rate.amount` can be passed
  on exactly. `booked`, `blocked`, `gap`, `unavailable` and a night OwnerRez left out (it has no data past the
  booking window) are not open. `rules.min_nights` above 1 is `min_nights`; `is_arrival_disallowed` and
  `is_departure_disallowed` are `closed_to_arrival` and `closed_to_departure`. `rate.amount` is what OwnerRez prices
  a one-night direct booking of that night at, without fees and taxes: a guide, as `stay/1` says calendar prices are.
- **Quote.** The calendar is read first, from the day of arrival to the day of departure. A night that is not open
  is `dates_unavailable`; then `closed_to_arrival` on the first day, `closed_to_departure` on the day of departure,
  and the first night's `min_nights` and `max_nights`. More guests than `max_guests` is `too_many_guests`. A night
  OwnerRez left out is `unknown`. Then `POST /v2/quotes` with `{ property_id, arrival, departure, adults, children,
  test: true }`: OwnerRez prices the stay and checks its own rules, and saves nothing, so no guest and no quote
  appears in the account. A refusal of that call is `unknown`, and OwnerRez's message is not passed on.
- **The total.** OwnerRez's quote has `charges` and no total. The signed `agent_total` is the sum of those charges,
  each read exactly in minor units; one charge that cannot be read exactly, no rent, or a total of zero makes the
  quote `unknown`. Nothing is added from the calendar and nothing is rounded.
- **What the total is made of.** Every charge that is not `rent` is an `adjustment` under OwnerRez's own description
  (a discount is a negative one). The calendar's nightly rates are shown as `breakdown` only when they add up to the
  quote's rent; otherwise the total is signed without them.
- **Rules**: the property's `check_in` and `check_out` (hh:mm, its local time) as `check_in_time` and
  `check_out_time`.

## How guests book

Guests book and pay on a page of the business, never in the chat:

- **The business's own booking page** (`booking_url`), when it gave one. It may hold `{unit}` (the OwnerRez property
  id), `{check_in}`, `{check_out}`, `{adults}`, `{children}` and `{guests}`; a page without placeholders is opened as
  it is. It must be https, its host written out, no port, user name or password.
- **Else the property's own public website**, `public_url` in OwnerRez. A property without one is then not offered.
  The page is opened as OwnerRez gives it: the guest chooses the dates again there.
- The offer's link is `https://<adapter>/go/<sealed link>`. The link carries its own target, sealed, so only this
  adapter can make one; it forwards for 24 hours after the quote and never after the business disconnected.
- That the page there shows the signed total is the business's to make sure of.

## Connect a business

The listing (`listing/ownerrez.json`) asks for:

| Field | |
| --- | --- |
| `email` | Required. The email address the business signs in to OwnerRez with |
| `token` | Required. A personal access token (`pt_...`), made in OwnerRez under Settings > Advanced Tools > Developer/API Settings (https://app.ownerrez.com/settings/api). OwnerRez shows it once |
| `booking_url` | Optional. The business's own booking page, as above |
| `property_ids` | Optional. OwnerRez property ids, separated by commas, at most 50. Empty offers every active property. All offered properties must be in one currency |

BizPlug sends them once, signed, to `POST /v1/connect` and does not keep them. The adapter checks them with OwnerRez
and answers a connection token that carries them, sealed (AES-256-GCM, with a key only the adapter has). BizPlug
stores the token and cannot read it.

**A personal access token is for a few accounts, not for many.** OwnerRez means it for an account's own use, and
lets one IP address use the tokens of **two accounts in 24 hours**. An adapter that many businesses share reaches
that limit with its third account. So this adapter, as it is, serves a deployment of one's own or the first one or
two businesses of a shared one. Serving more needs OwnerRez's sign-in, below.

### Sign in to OwnerRez instead (an OAuth app)

Built, and tested against a stand-in made from OwnerRez's documentation
(https://www.ownerrez.com/support/articles/api-oauth-app, read 9 December 2026). **Not yet run against OwnerRez
itself: that needs an app at OwnerRez**, which the operator of the adapter makes:

1. Write to partnerhelp@ownerrez.com about what the app does. OwnerRez asks for this first, and requires a
   partnership agreement for an app that reaches other people's accounts.
2. In OwnerRez, under Developer/API Settings, create an app with:
   - OAuth Redirect URL `<base_url>/oauth/callback` (for BizPlug's own: `https://adapters.bizplug.ai/ownerrez/oauth/callback`);
   - Webhook URL `<base_url>/webhook`, with a user name and a password of your choosing (16 characters or more);
   - OAuth API scope "Full". A test quote is a POST, and OwnerRez's "Read" scope is "GET requests only". The adapter
     still writes nothing: its only POST is the test quote, which OwnerRez prices and does not save;
   - Token expiration policy "Standard".
3. Set `OWNERREZ_CLIENT_ID` (`c_...`), `OWNERREZ_CLIENT_SECRET` (`s_...`, shown once), `OWNERREZ_WEBHOOK_USER` and
   `OWNERREZ_WEBHOOK_PASSWORD`, and a `STORE_URL` that survives a restart. The adapter refuses to start without one.
4. Change the listing's `connect` to `{ "kind": "redirect", "url": "<base_url>/connect" }`.

A deployment connects one way: with the client id set, the form with the email and token is closed.

What then happens when a business presses Connect:

- BizPlug sends its browser to `<base_url>/connect` with a signed `state`. The adapter checks it, and sends the
  browser on to `https://app.ownerrez.com/oauth/authorize` with a state of its own and a PKCE challenge.
- OwnerRez sends the browser back to `/oauth/callback` with a code. Only the browser that started is accepted, once.
  The adapter exchanges the code (the app's id and secret in HTTP Basic, the PKCE verifier), lists the account's
  properties, and sends the browser back to BizPlug with a one-time code of its own, which BizPlug exchanges for the
  connection token.
- No booking page or property ids are asked: every active property with a public website in OwnerRez is offered, in
  the one currency most of them are priced in, and a guest books on that public website.
- OwnerRez keeps one token for each app and account, and a new sign-in ends the one before. So the tokens are kept
  for the OwnerRez account, and a test plug-in and a live plug-in on the same account share them. They are ended at
  OwnerRez (`DELETE /oauth/access_token/<token>`) when the last of those connections is disconnected.
- A token lasts 30 days. It is renewed with its refresh token a day before it ends, or once when OwnerRez refuses
  it; a renewal replaces both. When the renewal is refused too, calls answer 401 and the business connects again.
- When the business removes the app in OwnerRez, OwnerRez posts `application_authorization_revoked` to `/webhook`
  with the webhook's user name and password. The adapter then drops the account's tokens. Every other notice is
  answered 204 and not read.

## Deploy

As every adapter on the kit ([Deploy](../../kit/README.md#deploy)): `ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY`,
`CONNECTION_SECRET_KEY`, and `npm start`. Its own settings:

| Variable | |
| --- | --- |
| `OWNERREZ_API_BASE` | Default `https://api.ownerrez.com` (the paths add `/v2`) |
| `OWNERREZ_USER_AGENT` | Default `BizPlug-OwnerRez-Adapter/0.1 (+https://www.bizplug.ai)`. OwnerRez refuses a call without a User-Agent |
| `OWNERREZ_CLIENT_ID`, `OWNERREZ_CLIENT_SECRET` | Both or neither. The OAuth app's client id (`c_...`) and secret: businesses then connect by signing in to OwnerRez. The User-Agent then ends in the client id, as OwnerRez asks |
| `OWNERREZ_WEBHOOK_USER`, `OWNERREZ_WEBHOOK_PASSWORD` | Both or neither. What OwnerRez sends with its notices to `<base_url>/webhook`, as set in the app. Unset, notices are refused (401) |
| `OWNERREZ_APP_BASE` | Default `https://app.ownerrez.com`, where a business signs in |
| `STORE_URL` | Not required with personal access tokens; required with `OWNERREZ_CLIENT_ID`. See "What it keeps" |

OwnerRez allows 300 requests in 5 minutes for each IP address and 1,000 for each token. A 429 is passed on as 503
with the wait OwnerRez gives in `Retry-After`. A quote makes two calls (calendar, test quote), a calendar one; the
properties are read at most once a minute per connection.

## What it keeps

- **Connections**: not kept. The email, the token, the chosen properties, the currency and the booking page are in
  the connection token, sealed.
- **In the store** (memory unless `STORE_URL` is set), under `ownerrez:`: `jti:<hash>` for three minutes;
  `revoked:<connection id>` for good. Nothing of the account.
- **In memory only**, per connection: its properties, for a minute.
- Disconnecting does not end the personal access token: it is the business's own, and the business deletes it in
  OwnerRez.
- **With OwnerRez's sign-in**, also in the store: `oauth:<OwnerRez user id>`, the account's access and refresh token
  and the ids of the connections that use them, sealed with the adapter's key for that entry, for 100 days after the
  last renewal (11 minutes for a sign-in nobody finished); and for the minutes of a sign-in, `state:`, `attempt:`,
  `returned:`, `code:`, `exchanged:` and `renewing:`. The connection token then carries the OwnerRez user id and the
  currency, and no token of OwnerRez's.

## Tests

```bash
npm test               # 16 tests against a stand-in OwnerRez; never calls OwnerRez, needs no network and no install
npm run demo           # the adapter and BizPlug's part, on your machine
```

Both conformance tests were run on 8 December 2026 against `npm run demo -- --keep`, so against the stand-in:

- BizPlug's public test, `npx @bizplug/cli integration test http://127.0.0.1:<port> --insecure-local --token <token>
  --listing listing/ownerrez.json --book` (version 0.5.3): "All 16 checks passed, 1 to look at" (the one is that the
  test signs with `test`, which only a development run accepts).
- The kit's runner, `node ../../kit/bin/conform.ts http://127.0.0.1:<port> --contract stay/1 --dev --token <token>
  --insecure-local --write --listing listing/ownerrez.json`: "All 19 checks passed, 3 to look at, 2 skipped" (the
  three are local-address warnings and the offer's `offer_id`, the two skipped are a booking state and a revoke,
  which a `partner_link` adapter does not have).

## Not verified against a live OwnerRez account

**No call was made to OwnerRez.** Before a business relies on it, check with a real account:

- [ ] That a personal access token lists the account's properties, and that `limit=100` and `active=true` are taken.
- [ ] That `POST /v2/quotes` with `test: true` needs no guest, saves nothing, and sends nobody an email.
- [ ] **That the charges of a test quote add up to what the guest pays** for the same stay on the business's own
      page, and whether a refundable security deposit or optional travel insurance ever appears among them.
- [ ] What a quote answers for a stay the rules forbid (assumed: 400 `validation_failed`), and for too many guests.
- [ ] The calendar: that `rate.amount` is in the property's `currency_code`, that a night past the booking window is
      left out, and that the rules are as read here (`is_departure_disallowed` on the day of departure).
- [ ] What `is_snoozed` means for a guest (the adapter does not offer a snoozed property).
- [ ] That `public_url` is the page where a guest books, and which parameters it or the business's own page takes
      for the dates.
- [ ] How the limit of two accounts for each IP address shows (which status and code), so that the adapter can say
      so at connect.
- [ ] Rate limits: that a 429 carries `Retry-After` in seconds.
- [ ] The sign-in, none of it run against OwnerRez: that the authorize page takes `redirect_uri` and PKCE as sent,
      that the token answer carries `user_id`, `refresh_token` and `expires_in`, that a "Full" token may make a test
      quote, how long a replaced refresh token still works, what `DELETE /oauth/access_token/<token>` answers, and
      that the revocation notice arrives as documented.

## Not built, and why

- **A booking page and chosen properties with the sign-in.** A `redirect` connection has no form, so a business
  that signs in cannot give its own booking page or a list of property ids: it gets every active property with a
  public website, in one currency.
- **OwnerRez's device sign-in and its `token_upgrade` grant.** Not needed for a business that connects in a browser.
- **`host_confirms`.** `POST /v2/guests` and `POST /v2/bookings` make a real booking that takes the nights at once.
  OwnerRez documents no request that the host accepts or declines, and it is not known which status such a booking
  gets or whether OwnerRez then emails the guest an agreement or a deposit request. A request made this way would
  be a booking in all but name. Not built.
- **`bizplug_checkout`.** OwnerRez's API cannot record a payment on a booking (the host would mark it paid by
  hand), and a quote's hold on the dates does not end after a set time of the adapter's choosing. Not built.
- **OwnerRez's own payment form.** A saved quote has `payment_form`, a page where the guest reviews the quote and
  books. Saving a quote needs a guest, and OwnerRez asks integrators not to make a guest for every price check, so a
  quote in the chat stays a test quote. Making the saved quote only when the guest opens the booking link would
  write to the account on a plain link, which a link preview can open. Not built.
- **Photos, amenities, descriptions, pets and infants.** The properties call carries no description; BizPlug does
  not show photos yet, and `stay/1` has no place for the rest.

## Publishing

This code is meant for the public repository [msg2ai/bizplug-plugins](https://github.com/msg2ai/bizplug-plugins), in
`community/integrations/vacation-rentals/ownerrez/`. BizPlug runs it at `https://adapters.bizplug.ai/ownerrez`, and
its listing is published as `community/integrations/ownerrez.json` (from the draft in `listing/`), so a business can
connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. A personal access
token limits a shared address to two OwnerRez accounts in 24 hours; the sign-in that lifts this is built and waits
for BizPlug's app at OwnerRez ("Sign in to OwnerRez instead"). BizPlug is not affiliated
with OwnerRez.

## Licence

MIT. See `LICENSE`.
