# OwnerRez API v2: facts for this adapter

Sources, all read on 2026-12-08:

- the reference, https://api.ownerrez.com/help/v2, and its OpenAPI document, https://api.ownerrez.com/openapi/v2.json (names in `code` below are its schemas and paths);
- the map for tools, https://api.ownerrez.com/llms.txt;
- the notes of an earlier reading of the developer change log, for the dated changes.

- [V] means the fact is stated there.
- [?] means it is not confirmed. Do not rely on it without testing.

The OAuth pages were read on 2026-12-09. No call was made to OwnerRez with credentials.

## General

- [V] Base address `https://api.ownerrez.com`; paths under `/v2`. JSON in and out.
- [V] Every call needs a `User-Agent`; the error code for a call without one is `user_agent_required`.
- [V] Amounts are JSON decimals (`125.00`), never integer cents, with two decimals whatever the currency (also for
  JPY). They are in the currency of the property; only bookings and properties carry `currency_code`.
- [V] An amount of zero is left out rather than sent as `0`. A missing amount is zero, a missing collection is empty.
- [V] Ids are integers. Enum sets grow: read them as open text.
- [V] Dates of a stay are property-local `yyyy-MM-dd`.
- [V] An error is `{ messages[], code, doc_url, status, status_code }`. `code` is stable; `messages` is prose. Codes
  include `invalid_token` (401), `permission_denied`, `ip_blocked`, `account_locked`, `account_closed` (403),
  `validation_failed`, `unknown_parameter`, `offset_not_supported`, `invalid_cursor` (400), `not_found` (404),
  `conflict` (409), `rate_limited` (429), `internal_error` (500), `temporary_failure` (503).
- [V] Rate limits: 300 requests in 5 minutes for each IP address, and 1,000 in 5 minutes for each access token. Over
  either, 429 with `Retry-After` in seconds.

## Authentication

- [V] **Personal access token** (`pt_...`): HTTP Basic, the account's email as the user name and the token as the
  password. Made at https://app.ownerrez.com/settings/api (Settings > Advanced Tools > Developer/API Settings) and
  shown once. It reaches only its own account, and **only two accounts for each IP address in 24 hours**.
- [V] **OAuth app** (https://www.ownerrez.com/support/articles/api-oauth-app and
  https://api.ownerrez.com/help/v2/oauth/PostOAuthToken, read 2026-12-09): `Authorization: Bearer at_...`.
  - Made under Developer/API Settings, after writing to partnerhelp@ownerrez.com; "Partnership agreements are
    required for apps accessing other OwnerRez users' accounts". The app has a redirect URL and a webhook URL (both
    https), a scope and a token expiration policy. The client id starts with `c_`, the secret with `s_` (shown once).
  - Authorize at `https://app.ownerrez.com/oauth/authorize`: `response_type=code`, `client_id`, optional
    `redirect_uri` (scheme, host and path must match the app's), `state`, optional `code_challenge` with
    `code_challenge_method=S256`. No scope parameter: the scope is the app's.
  - Back with `code` (good for 10 minutes) and `state`, or with `error` (`access_denied`, `redirect_uri_mismatch`)
    and an optional `error_description`.
  - Token: `POST https://api.ownerrez.com/oauth/access_token` (`/oauth/token` works the same), a form, the app in
    HTTP Basic (client id and secret). `grant_type=authorization_code` with `code`, `redirect_uri` (exactly as sent)
    and `code_verifier`; `grant_type=refresh_token` with `refresh_token`. The answer has `access_token`,
    `token_type`, `scope`, `user_id`; on the "Standard" policy also `refresh_token` and `expires_in` (2592000, 30
    days). A refused grant is 400 `{ error, error_description }`; refused app credentials are 401.
  - "a refresh rotates both the access and refresh tokens"; an expired access token can still be refreshed.
    "Issuing a token revokes any token this app already held for the same user".
  - An expired token answers 401 with `WWW-Authenticate: Bearer error="token_expired"`.
  - Revoke: `DELETE https://api.ownerrez.com/oauth/access_token/<token>`, the app in HTTP Basic; its refresh token
    ends with it. When the user revokes, the app's webhook URL gets a POST with the webhook's user name and password
    in HTTP Basic: `{ id, action: "application_authorization_revoked", user_id }`.
  - Scope "Read" is "GET requests only"; "Full" is every endpoint.
  - User-Agent "should contain your app name and client id": `My Awesome App/1.0 (c_51234234)`.
  - The limit of two accounts for each IP address is stated for personal access tokens only.
- [?] Whether a "Read" token may make a test quote (`POST /v2/quotes` with `test: true` writes nothing). The adapter's
  README asks for "Full".
- [?] How long a replaced refresh token still works, and what the revoke call answers.

## Properties: `GET /v2/properties`

- [V] Parameters used: `active` (default true), `limit` (default 20, at most 100). Also documented: `cursor`,
  `include_rules`, `offset` (deprecated).
- [V] Answer `{ count, items[], limit, next_page_url, offset }`. Follow `next_page_url` as given. From 2027-01-05 an
  `offset` above 0, an unknown query parameter and a cursor that does not fit answer 400.
- [V] `PropertyViewModel`, the fields read: `id`, `name` (internal), `external_name` (what guests see), `active`,
  `is_snoozed`, `max_guests`, `bedrooms`, `bathrooms` (full and half together), `currency_code`, `check_in` and
  `check_out` (hh:mm), `public_url` ("the public property website URL"). Also there: `max_adults`, `max_children`,
  `max_pets`, `time_zone` (IANA), `thumbnail_url*`, `key`.
- [?] What `is_snoozed` means for a guest. The adapter does not offer a snoozed property.
- [?] Whether `public_url` is always the page where a guest can book, and which query parameters it takes for dates.

## Calendar: `GET /v2/calendar/{property_id}?from=&to=`

- [V] `from` and `to` are required, property-local and both included; the range may not exceed 366 days.
- [V] Answer `CalendarPropertyModel`: `{ property_id, currency_code, days[] }`. Each entry is one **night** (the date
  through the following morning). Nights without data are left out (past the booking window, before history); with
  none, `days` is left out.
- [V] `CalendarDayModel`: `date`, `status` (`available`, `booked`, `blocked`, `gap`, `unavailable`: anything but
  `available` cannot be sold), `rate { amount, rent, is_spot_rate }`, `rules { min_nights, max_nights,
  is_arrival_disallowed, is_departure_disallowed, is_stay_disallowed, is_gap_required }` (left out when nothing
  restricts), `booking_id`, `is_arrival`, `is_departure`, `gap_type`.
- [V] `rate.amount` is "rent plus the rate adjusters that apply to a one-night direct booking of this night, made
  today"; it excludes surcharges, discounts and tax.
- [V] `is_departure_disallowed` is on the date a stay would leave on. `is_stay_disallowed`: the night cannot be part
  of any stay, even when its status is `available`.

## Quote: `POST /v2/quotes`

- [V] `QuoteEditModel`, the fields sent: `property_id`, `arrival`, `departure`, `adults`, `children`, `test`.
  `test: true` prices and checks the quote and saves nothing. Without it a `guest_id` is required (since 2026-10-21).
  `validate_rules` and `generate_charges` default to true.
- [V] `QuoteViewModel` has `charges[]` and **no total**. `QuoteChargeModel`: `type` (`rent`, `surcharge`, `tax`,
  `tax_other`, `surcharge_other`), `description`, `amount`, `rate`, `rate_is_percent`, `is_taxable`, `position`.
- [V] A saved quote (not a test) has `payment_form`: "the URL of the public payment form for this quote. Send the
  guest here to review the quote and complete the booking. Null for a test quote."
- [?] That the charges of a test quote add up to what the guest pays on the business's own page for the same stay,
  and whether a refundable security deposit or optional travel insurance ever appears among them.
- [?] What a quote answers for a stay the rules forbid (the example for 400 is `validation_failed`).

## Bookings (not used)

- [V] `POST /v2/guests`, then `POST /v2/bookings` makes a booking. No call records a payment on it.
- [?] Which status such a booking gets, and whether OwnerRez then emails the guest an agreement or a deposit request.
