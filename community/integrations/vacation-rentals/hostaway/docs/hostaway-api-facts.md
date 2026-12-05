# Hostaway Public API — facts for a single-account adapter

Source: the official reference, https://api.hostaway.com/documentation. It is a single page; anchors are given as `#anchor`.
I downloaded it on 2026-12-05. Its changelog runs to 2026-11-03.
- [V] means the fact is stated in that doc (anchor given).
- [?] means the doc does not confirm it. Do not rely on it without testing.

No API was called with credentials. Example values below are copied from the doc's own examples.

---

## 0. General conventions

- [V] Base URL is `https://api.hostaway.com/v1`. The API is REST with JSON request and response bodies, over HTTPS only. The current version is v1. (#introduction)
- [V] Booleans are integers 0 or 1. For example, `isAvailable: 0` and `instantBookable: 0`. (#introduction)
- [V] All time values are in UTC. The exceptions are the listing's `checkInTimeStart`, `checkInTimeEnd` and `checkOutTime`, which are in the listing's local timezone and are hours 0–23. (#introduction, #listing-object)
- [V] Country codes use ISO 3166-2. (#introduction)
- [V] Dates use `YYYY-MM-DD`, for example `"arrivalDate": "2017-07-15"`. The doc says "date in Y-m-d format" for listing availability params. Datetimes use `"YYYY-MM-DD HH:MM:SS"`, for example `"reservationDate": "2017-06-10 10:41:10"`. (#listing-object, #reservation-object, #retrieve-a-listings-list)
- [V] Money values are plain JSON numbers (float), not strings or minor units: `"price": 211.62`, `"totalPrice": 267`, `"cleaningFee": 40.32`. Money fields are typed `float` in the tables. (#listing-object, #reservation-object, #price-component-object)
- [V] Currency is a code string: `currencyCode` on a listing (`"USD"`) and `currency` on a reservation (`"USD"`). A currencies dictionary endpoint returns ISO 4217 codes, which suggests these codes are ISO 4217 too. That endpoint was not read in detail.
- [?] The doc does not say how many decimals are used or how values are rounded.

### Standard response envelope [V] (#standard-response)

```json
{
    "status": "success",
    "result": "Endpoint result goes here",
    "limit": null,
    "offset": null,
    "count": 1,
    "page": 1,
    "totalPages": 1
}
```

- `status` is `"success"` or `"fail"`.
- `result` holds the payload. On fail, the doc says it holds the error message string.
- The pagination fields (`limit`, `offset`, `count`, `page`, `totalPages`) appear on list responses. `count` is the number of all records that match the filters.

### Error format [V, but inconsistent in the doc]

Error examples in the doc use **two different keys** for the message:

- `{"status":"fail","message":"..."}`
  - 429 rate limit (#when-you-exceed-a-limit)
  - Listing create/update validation (#create-a-listing, #update-a-listing)
  - Review response (HTTP 403)
- `{"status":"fail","result":"..."}`
  - Add listing images errors (#error-responses)

An adapter should read `message ?? result`.

HTTP statuses the doc mentions:
- [V] 429: rate limited.
- [V] 403: "access denied". The doc says to treat it as an invalid or expired token (#working-with-authorization-token). 403 is also used for some validation failures: "Internal error. Please contact support@hostaway.com" (#listing-object), and review errors return HTTP 403 with status fail. **So 403 does not always mean a bad token.**
- [V] 400 is used for parameter validation on some newer endpoints (guest charges, from the changelog).
- [?] The doc gives no general table of status codes. It does not say whether 401 or 404 are returned for a bad token or a missing resource.

### Rate limits [V] (#rate-limits, changelog 2026-08-20)

**The guess in the task ("15/10s per IP, 20 per account") is outdated.** The current table:

| Limit | Window | Applies to | Key |
|---|---|---|---|
| 30 | 1 min | `POST /v1/conversations/{id}/messages` | per account ID |
| 400 | 10 s | `POST /v1/listings/{id}/calendar/priceDetails` | per account ID |
| 200 | 10 s | `POST /v1/reservations` | per account ID |
| 200 | 10 s | all other endpoints | per account ID |
| 200 | 10 s | all other endpoints | per IP address |

- [V] A per-endpoint limit replaces the general limit for that endpoint. The doc's own example is "Send conversation message counts against the 30 per minute counter only". The other calls count against both the account counter and the IP counter.
- [V] Windows are sliding, not reset on a fixed clock.
- [V] A 429 response has the body `{"status":"fail","message":"This error occurs because a server detects that your application has exceeded the rate limits ..."}` and these headers (on 429 only):
  - `X-RateLimit-Limit`
  - `X-RateLimit-Remaining`
  - `X-RateLimit-Retry-After`: a **Unix timestamp in seconds**, not a delay.
  - `X-RateLimit-Applied`: one of `endpoint`, `account`, `ip`, `provider`.
- [V] Advice from the doc: wait until Retry-After. On a second 429, use exponential backoff with jitter.

---

## 1. Authentication

### POST /v1/accessTokens [V] (#authentication)

Headers:
```
Content-type: application/x-www-form-urlencoded
Cache-control: no-cache
```

Body (form-encoded):
```
grant_type=client_credentials&client_id={Hostaway account ID}&client_secret={secret}&scope=general
```

| param | req | type | note |
|---|---|---|---|
| grant_type | yes | string | `client_credentials` |
| client_id | yes | int | Hostaway account ID |
| client_secret | yes | string | from the Hostaway dashboard |
| scope | yes | string | `general` |

Response. Note that this response is **not** wrapped in the status/result envelope:
```json
{
    "token_type": "Bearer",
    "expires_in": 15897600,
    "access_token": "yournewaccesstoken"
}
```

- [V] `token_type` is always `Bearer`.
- [V] `expires_in` is an int giving the TTL (in seconds, by inference).
- [V] `access_token` is a JWT.
- [V] "Time to live for the generated access token is 24 months." The sample `expires_in` of 15897600 s is about 184 days, so the sample and the text disagree. Store the actual `expires_in`, and also re-auth on 403.
- [V] The token becomes valid **1 second after** it is issued. Wait at least 1 s before using it.
- [V] The doc says not to generate a token per request. Store it, for example in the DB, and reuse it until it expires or a 403 comes back.
- [?] The doc does not state a maximum number of tokens per account or secret.

### Later calls [V] (all curl examples)

```
Authorization: Bearer {access_token}
Cache-control: no-cache
```
Add `Content-type: application/json` on JSON bodies, as in the create reservation example.

### Revoke: DELETE /v1/accessTokens?token={token} [V] (#revoke-authentication-token)

- [V] The token goes in the **query string** `token` param. The headers are `Content-type: application/x-www-form-urlencoded` and `Cache-control: no-cache`.
- [V] Response: `{"status":"success","result":[]}`.
- [V] A revoked token can no longer be used.

---

## 2. Listings

### GET /v1/listings [V] (#retrieve-a-listings-list)

Query params:

| param | type | note |
|---|---|---|
| limit | int | maximum number of items |
| offset | int | items to skip |
| sortOrder | string | `name`, `nameReversed`, `order`, `orderReversed`, `contactName`, `contactNameReversed`, `latestActivity`, `latestActivityDesc` |
| city | string | |
| match | string | search by listing name |
| country | string | |
| contactName | string | |
| propertyTypeId | int | |
| includeResources | int | `1` returns supplementary resources (amenities, bed types, images). Default `0`. |
| attachObjects[] | array | `bookingEngineUrls` |
| availabilityDateStart, availabilityDateEnd | string | Y-m-d |
| availabilityGuestNumber | int | person capacity |
| userId | int | |
| latestActivityStart, latestActivityEnd | date | |
| isBookingEngineActive | bool | |
| specialStatus[] | array | `active` / `archived`. Omitted means both. Use `?specialStatus[]=active` to exclude archived listings. |

- [V] Response: the standard envelope, with `result` = an array of Listing objects.
- [?] The doc states no maximum `limit` or default `limit` for listings. Other endpoints default to 100 and cap at 500, but that is not stated for listings.

### GET /v1/listings/{listingId} [V] (#retrieve-a-listing)

- [V] Params: `includeResources`, `attachObjects[]`.
- [V] **Without `includeResources=1`, `listingAmenities`, `listingBedTypes` and `listingImages` come back as empty arrays**, and `listingSettings` is null.
- [V] `result` is a Listing object.

### Listing object [V] (#listing-object)

The fields that matter for the adapter, with exact names from the doc's example:

```json
{
  "id": 40160,
  "propertyTypeId": 1,
  "name": "Beautiful and cozy apartment close to city center",
  "externalListingName": "Beautiful and cozy apartment close to city center",
  "internalListingName": "Property #3",
  "description": "In a classic Bremerhaven house ...",
  "houseRules": "Additional rules",
  "country": "Germany",
  "countryCode": "DE",
  "state": "Bremen",
  "city": "Bremerhaven",
  "street": "Schulstraße 7",
  "address": "Schulstraße 7, Bremerhaven, Bremen 27570, Germany",
  "publicAddress": "Bremerhaven, Bremen 27570, Germany",
  "zipcode": "27570",
  "price": 211.62,
  "starRating": 2.5,
  "averageReviewRating": 9.2,
  "weeklyDiscount": 0.71,
  "monthlyDiscount": 0.82,
  "refundableDamageDeposit": 15,
  "personCapacity": 6,
  "maxChildrenAllowed": null,
  "maxInfantsAllowed": null,
  "maxPetsAllowed": null,
  "lat": 53.5403,
  "lng": 8.58936,
  "checkInTimeStart": 12,
  "checkInTimeEnd": 21,
  "checkOutTime": 11,
  "cancellationPolicy": "strict",
  "squareMeters": 10,
  "specialStatus": null,
  "roomType": "entire_home",
  "bathroomType": "shared",
  "bedroomsNumber": 1,
  "bedsNumber": 1,
  "bathroomsNumber": 1,
  "guestBathroomsNumber": 2,
  "minNights": 1,
  "maxNights": 1125,
  "guestsIncluded": 3,
  "cleaningFee": 40.32,
  "priceForExtraPerson": 54.01,
  "instantBookable": 0,
  "language": "en",
  "currencyCode": "USD",
  "timeZoneName": "Europe/Berlin",
  "listingImages": [
    { "id": 877, "caption": "Kitche", "url": "https://s3-us-west-2.amazonaws.com/...", "sortOrder": 1 }
  ],
  "listingAmenities": [ { "id": 3449, "amenityId": 2 } ],
  "listingBedTypes": [ { "id": 1, "bedTypeId": 2, "quantity": 1 } ]
}
```

- [V] `name` and `externalListingName`: the table says externalListingName is "the same as name". `internalListingName` is optional.
- [V] Guest capacity is `personCapacity` (int). **There is no `maxGuests` field.**
- [V] `bathroomsNumber` is typed **int**.
- [V] `price` is the listing's base price (float). `minNights` and `maxNights` are ints.
- [V] `roomType` is one of `entire_home`, `private_room`, `shared_room`.
- [V] `specialStatus` is read-only: `archived` or `null`.
- [V] A Listing image object has `id`, `caption`, `vrboCaption`, `airbnbCaption`, `url`, `sortOrder`. There is no width or height. (#listing-image-object)
- [V] There is also `thumbnailUrl` (string).
- [V] **There is no `isActive` field on the Listing object.** Archived state is `specialStatus`. The closest filters are `specialStatus[]=active` and `isBookingEngineActive`.
- [V] The doc lists further read-only response fields that are not in its table: `averageNightlyPrice`, `bookingEngineLeadTime`, `insertedOn`, `listingUnits`, `listingFeeSetting`, `listingTags` and others. Their shapes are not documented.

---

## 3. Calendar

### GET /v1/listings/{listingId}/calendar?startDate=&endDate= [V] (#retrieve-a-calendar)

| param | type | note |
|---|---|---|
| startDate | date | the table marks it optional |
| endDate | date | the table marks it optional |
| includeResources | int | `1` fills `reservations[]` on each day. Without it, `reservations` is `[]`. |

- [V] Response: `result` is an array of Calendar day objects.
- [?] The doc does not say whether the endDate bound is inclusive, what the maximum range is, or what the default is when the params are omitted.

### Calendar day object [V] (#calendar-day-object)

```json
{
    "id": 46253,
    "date": "2017-07-15",
    "isAvailable": 0,
    "isProcessed": 1,
    "status": "reserved",
    "price": 225,
    "minimumStay": 1,
    "maximumStay": 1125,
    "closedOnArrival": null,
    "closedOnDeparture": null,
    "note": null,
    "countAvailableUnits": null,
    "availableUnitsToSell": null,
    "countPendingUnits": null,
    "countBlockingReservations": null,
    "countBlockedUnits": null,
    "desiredUnitsToSell": null,
    "reservations": []
}
```

- [V] `isAvailable` is a bool (0/1). `price` is a float. `minimumStay` and `maximumStay` are ints.
- [V] `closedOnArrival` and `closedOnDeparture` are bools and may be `null`.
- [V] Day `status` values (#calendar-day-statuses):
  - `available`
  - `blocked`
  - `mblocked` (deprecated)
  - `hardBlock` (reserved for future use)
  - `conflicted` (deprecated)
  - `reserved`
  - `pending`
  - `mreserved` (deprecated)
- [V] The doc says the full list is at `https://api.hostaway.com/dictionary/calendarDay`. That URL returned HTTP 200 without auth, but I did not read its body.
- [V] The multi-unit fields (`countAvailableUnits`, `availableUnitsToSell` and so on) apply only to multi-unit listings.

---

## 4. Price an exact stay

### POST /v1/listings/{listingId}/calendar/priceDetails [V] (#calculate-reservation-price)

- [V] This is "version 2", added 2022-11-01. The older GET (v1) is deprecated.
- [V] It has its own rate limit: 400 requests per 10 s per account.

JSON body:
```json
{"startingDate": "2022-11-01", "endingDate": "2022-11-03", "numberOfGuests": 2, "reservationCouponId": 1, "markup": 1, "version": 2}
```

| param | req | type | note |
|---|---|---|---|
| startingDate | yes | date | arrival |
| endingDate | yes | date | departure |
| numberOfGuests | yes | int | |
| markup | no | float | "must be more then 1.0" |
| reservationCouponId | no | int | |
| version | yes | int | **must be 2** |

- [?] The doc's curl example sends **no Content-type header**. Sending `application/json` is the safe assumption, but it is not stated.

Response [V]:
```json
{
  "status": "success",
  "result": {
    "totalPrice": 13520,
    "originalTotalPrice": 0,
    "selectedComponentsAmount": 0,
    "components": [
      {
        "id": null,
        "listingFeeSettingId": null,
        "type": "price",
        "name": "baseRate",
        "title": "Base rate",
        "alias": null,
        "quantity": null,
        "value": 12320,
        "total": 12320,
        "isIncludedInTotalPrice": 1,
        "isOverriddenByUser": 0,
        "isQuantitySelectable": 0,
        "isMandatory": null,
        "isDeleted": 0
      },
      { "type": "fee", "name": "cleaningFee", "title": "Cleaning fee", "value": 500, "total": 500, "isIncludedInTotalPrice": 1 },
      { "type": "tax", "name": "vat", "title": "VAT / GST", "value": 200, "total": 200, "isIncludedInTotalPrice": 1 },
      { "type": "fee", "name": "damageDeposit", "title": "Damage deposit", "value": 500, "total": 500, "isIncludedInTotalPrice": 1 }
    ],
    "extraComponents": [],
    "selectedComponents": []
  }
}
```

The last three components are abbreviated here. In the doc they carry the same full key set as the first.

- [V] A component's `type` is one of `price`, `tax`, `fee`, `discount`. The doc's example uses the `name` values `baseRate`, `cleaningFee`, `vat` and `damageDeposit`.
- [V] `isIncludedInTotalPrice` is 0 or 1. Only components with 1 are counted in `totalPrice`. (In the example, the damage deposit has 1.)
- [?] The response has **no currency field**. Use the listing's `currencyCode`.
- [?] The doc does not show what happens when dates are unavailable or minNights is violated: whether it fails or returns a price anyway.
- [V] There are related endpoints in the doc that I did not read in detail:
  - "Calculate reservation price with extras" (#calculate-reservation-price-with-extras)
  - "Set manual value for price component" (#set-manual-value-for-price-component)

---

## 5. Reservations

### POST /v1/reservations[?forceOverbooking=1&provider=xxx] [V] (#create-a-reservation)

- [V] Headers: `Content-type: application/json`, `Authorization: Bearer ...`, `Cache-control: no-cache`.
- [V] The body is a Reservation object.
- [V] It has its own rate limit: 200 requests per 10 s per account.

Query params [V]:
- `forceOverbooking` (int): "Ignore overbooking protection". The doc's examples always include `=1`. **Leave it out if Hostaway should refuse overlapping dates.**
  - [?] The doc does not show the exact error returned when overbooking protection rejects a request.
- `provider` (string, at most 50 characters; longer values are rejected): sets `reservation.source`.

Supported `channelId` on create [V] (changelog 2026-08-24):
- **only** `2000` (direct), `2002` (homeaway) and `2020` (partner);
- anything else, including 2017 wordpress, is rejected.

Example body from the doc (#create-a-reservation; the key fields):
```json
{
    "channelId": 2000,
    "listingMapId": 40160,
    "isManuallyChecked": 0,
    "isInitial": 0,
    "guestName": "Andrew Peterson",
    "guestFirstName": "Andrew",
    "guestLastName": "Peterson",
    "guestEmail": "mail@test.com",
    "guestCountry": "US",
    "numberOfGuests": 1,
    "adults": 1,
    "children": null,
    "infants": null,
    "pets": null,
    "arrivalDate": "2019-05-19",
    "departureDate": "2019-05-20",
    "phone": "+75125551212",
    "totalPrice": 267,
    "currency": "USD",
    "guestNote": null,
    "hostNote": null,
    "comment": null
}
```

- [V] The Reservation object table marks these as **required**: `listingMapId`, `channelId`, `arrivalDate`, `departureDate`. It also marks the server-generated fields `id`, `channelName`, `reservationId`, `hostawayReservationId` and `channelReservationId` as required. **Every guest field is marked "no"**, including `guestFirstName`, `guestLastName`, `guestEmail`, `numberOfGuests`, `adults`, `children`, `totalPrice` and `currency`.
- [?] The doc does not say which fields the server actually rejects when they are missing on create.
- [V] `listingMapId` is the listing `id`.
- [V] `couponName` (string) may be sent. It only decrements coupon usage and does not change the price.
- [V] The doc says to compute `totalPrice` with priceDetails and send that value.
- [V] "Create a reservation with price details" (#create-a-reservation-with-price-details) uses the same endpoint. It adds `financeField: [...]`, which is the `components` array from priceDetails passed through unchanged (finance component object: `listingFeeSettingId`, `type`, `name`, `title`, `alias`, `quantity`, `value`, `total`, `isIncludedInTotalPrice`, `isOverriddenByUser`, `isMandatory`, `isDeleted`). The doc's curl example for this variant sends `Content-type: text/plain`, which looks like an error in the doc. Send JSON.
- [V] Response: the created Reservation object (in `result`) or an error response.

**Can an adapter create an "inquiry" or "pending" reservation for the host to accept?** This is NOT confirmed by the doc.

- [?] **`status` does not appear in either create example**, and the create docs say nothing about setting it.
- [V] The Reservation object table lists `status` as "no / string", with the values `new`, `modified`, `cancelled`, `ownerStay`, `pending`, `awaitingPayment`, `declined`, `expired`, `inquiry`, `inquiryPreapproved`, `inquiryDenied`, `inquiryTimedout`, `inquiryNotPossible`. The doc does not say which of these are writable.
- [V] From the Reservation statuses table (#reservation-statuses):
  - `pending` is **"Airbnb only"** (request to book).
  - `inquiryPreapproved`, `inquiryDenied`, `awaitingPayment` and `declined` are Airbnb only.
  - `unconfirmed` is Vrbo only.
  - `inquiry` is "a guest question which doesn't block the calendar". It is not marked as channel-specific.
- [V] The doc has **no approve or decline endpoint** for direct reservations. The `/statuses/` endpoints it documents are `cancelled`, `cancelledDueToInvalidCreditCard` and `noShow`.
- Conclusion: a "host must accept" flow is not documented for channel 2000. Test on a sandbox account, or ask support@hostaway.com.

### GET /v1/reservations/{reservationId} [V] (#retrieve-a-reservation)

- [V] `result` is a Reservation object.
- [V] It always includes `cancellationPolicyDetails` and the channel cancellation codes.
- [V] `hostProxyEmail` is included by default.

Key fields from the Reservation object (#reservation-object):

```json
{
  "id": 13,
  "listingMapId": 40160,
  "channelId": 2001,
  "channelName": "airbnb",
  "source": "homeawayApi",
  "reservationId": "10450-40160-thread313906227-9586017324",
  "hostawayReservationId": 13,
  "reservationDate": "2017-06-10 10:41:10",
  "guestName": "Andrew Peterson",
  "guestFirstName": "Andrew",
  "guestLastName": "Peterson",
  "guestEmail": "mail@test.com",
  "numberOfGuests": 1,
  "adults": 1,
  "children": null,
  "arrivalDate": "2017-07-15",
  "departureDate": "2017-07-16",
  "nights": 1,
  "totalPrice": 267,
  "currency": "USD",
  "status": "new",
  "cancellationDate": null,
  "cancelledBy": null,
  "confirmationCode": "HMP2KQ4B44",
  "isPaid": null,
  "financeField": [ { "type": "fee", "name": "checkinFee", "title": "Checkin fee", "value": 1000, "total": 69 } ]
}
```

- [V] Status values and their meanings (#reservation-statuses):

  | status | meaning |
  |---|---|
  | `new` | blocks the calendar |
  | `modified` | blocks the calendar |
  | `cancelled` | does not block the calendar |
  | `ownerStay` | owner block |
  | `pending` | Airbnb only |
  | `awaitingPayment` | Airbnb only |
  | `declined` | Airbnb only |
  | `expired` | |
  | `unconfirmed` | Vrbo only |
  | `awaitingGuestVerification` | Airbnb only |
  | `inquiry` | does not block the calendar |
  | `inquiryPreapproved` | Airbnb only |
  | `inquiryDenied` | Airbnb only |
  | `inquiryTimedout` | |
  | `inquiryNotPossible` | |
  | `unknown` | |

  The guest-charges filter also lists `confirmed` and `intend`. Those statuses are not described in the statuses table.
- [V] `cancelledBy` is `guest` or `host`.

### GET /v1/reservations (list) [V] (#retrieve-a-reservations-list)

Not strictly needed by the adapter.

- [V] Params include `limit` (default 100), `afterId` (cursor; `offset` is deprecated), `listingId`, `channelId`, `arrivalStartDate`, `arrivalEndDate`, `departureStartDate`, `departureEndDate`, `dateType` with `startDate`/`endDate`, `guestEmail`, `includeResources` and `sortOrder`.
- [V] The default order is `updatedOn DESC`.

### Cancel: PUT /v1/reservations/{reservationId}/statuses/cancelled [V] (#cancel-a-reservation)

- [V] Headers: `Content-type: application/json` and the Bearer token.
- [V] Body: `{"cancelledBy": "guest"}`, where the value is `host` or `guest`.
- [V] Response: the cancelled Reservation object, or an error.

### Other endpoints seen, not needed

- [V] `PUT /v1/reservations/{id}?forceOverbooking=1`: update
- [V] `DELETE /v1/reservations/{id}`: delete
- [V] `PUT /v1/reservations/{id}/statuses/noShow`
- [V] `GET /v1/reservations/{id}/logs`

### Channel IDs [V] (#reservation-channels)

| ID | channel |
|---|---|
| 2018 | airbnbOfficial |
| 2002 | homeaway |
| 2005 | bookingcom |
| 2007 | expedia |
| 2009 | homeawayical |
| 2010 | vrboical |
| 2000 | direct |
| 2013 | bookingengine |
| 2015 | customIcal |
| 2016 | tripadvisorical |
| 2017 | wordpress |
| 2019 | marriott |
| 2020 | partner |
| 2021 | gds |
| 2022 | google |

- [?] The Reservation object example uses `channelId 2001` with `channelName "airbnb"`, but 2001 is not in this table.

---

## 6. Webhooks (FYI) [V] (#webhook-events)

- [V] Events: reservation created, reservation updated, new message.
- [V] Webhooks can be set up through the API or the dashboard (dashboard.hostaway.com/settings/integrations).
- [V] Delivery can be out of order.
- [V] Failed deliveries are retried 3 times within about 1 hour, for transient errors, 5xx and 429. Other 4xx responses are not retried. The acknowledgement timeout is 20 s.
- [V] An optional Basic-auth login and password can be configured.

---

## What I could NOT confirm or read

1. Any limit on how many access tokens an account or secret can hold. The doc does not mention one.
2. Which of 24 months and the sample `expires_in` (15897600 s, about 184 days) is right. Store the returned `expires_in`.
3. Whether `status` (`inquiry`, `pending`) can be set on create for channel 2000, and whether any approve or decline endpoint exists for direct bookings. Neither is documented.
4. Which create fields the server actually requires beyond `channelId`, `listingMapId`, `arrivalDate` and `departureDate`.
5. The error body and HTTP code when creating an overlapping reservation without `forceOverbooking`.
6. The priceDetails behaviour for unavailable dates or a minNights violation, the Content-type it requires, and the currency of its numbers. No currency field is returned.
7. The default and maximum `limit` for GET /v1/listings. Whether the calendar `endDate` is inclusive, and its maximum or default range.
8. A general table of HTTP status codes, for example whether 401 or 404 are used. The doc uses 403 both for an expired token and for some validation errors.
9. The body of the `https://api.hostaway.com/dictionary/calendarDay` dictionary. It was not read.
10. Decimal precision and rounding of money values.
11. The shapes of the sections I skimmed but did not read in detail: "Create a reservation with credit card validation", "Calculate reservation price with extras", Listing fee settings, and Coupons.
