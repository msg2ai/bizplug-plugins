# Payment contract `payment/1` — DRAFT

**Status: DRAFT, not served.** BizPlug does not call `payment/1` yet, the listing check does not accept it, and
BizPlug's conformance test does not cover it. BizPlug's checkout today is its own code for a few payment providers.
This is the reference a first adapter is built against ([example/payment.ts](../example/payment.ts), whose payment
system is a stand-in); it may change in any way until it is published.

Machine-readable: [`payment-1.openapi.json`](payment-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

`payment/1` puts a business's own payment system behind one set of calls, so a payment system BizPlug has no code
for (one the business hosts itself, a regional gateway) can take a plug-in's payments.

- **The business is the merchant**, on its own account. No money passes through BizPlug or the adapter.
- **The customer pays on the payment system's own page.** No card detail is typed in a chat, sent to BizPlug or
  seen by the adapter.
- **Paid is what the payment system says**, asked at the moment of the question, for the amount, the currency and
  the mode the checkout was opened with. Nobody's claim to have paid changes anything.

It follows [`stay/1`](../../../../integrations/stay-1.md): the same headers (`BizPlug-Contract: payment/1`), the
sealed connection token, the connect flow, the error format and the limits. BizPlug's signature is required on
**every** call, whatever the adapter's `REQUIRE_SIGNED_READS` says.

## 1. Scope

| Call | Used for |
| --- | --- |
| `POST /v1/connect`, `POST /v1/connect/token`, `DELETE /v1/connect` | As stay/1 §10: the business connects its own account |
| `GET /v1/status` | The **Test** button and the billing state |
| `POST /v1/checkout` | A payment page for one order (§3) |
| `GET /v1/checkout/{id}` | A signed receipt: what the payment system says now (§4) |
| `POST /v1/checkout/{id}/refund` | Refund all or part of a paid checkout (§6); `409 unavailable` when the adapter cannot |

## 2. Money and modes

An amount is a whole number of the currency's minor unit (`4500` with `USD` is 45.00), for the currencies stay/1
§1.1 passes on (`kit/src/money.ts`); any other currency is `400`.

Every checkout is `test` or `live`, said by BizPlug in the request. An adapter refuses a mode its connection cannot
take, and a receipt is never `paid` by a payment made in the other mode.

## 3. `POST /v1/checkout`

```json
{ "order_ref": "bpord_0001abcd", "amount_minor": 4500, "currency": "USD", "mode": "test",
  "description": "Two flat whites", "return_url": "https://www.bizplug.ai/pay/bpord_0001abcd" }
```

`order_ref` is BizPlug's reference for the order (8 to 64 letters, digits, `_` or `-`), `description` one line of
plain text the payment page shows (at most 120 characters), and `return_url` the https address the page sends the
customer to afterwards, paid or not. No name, email or other detail of the customer is sent.

```json
{ "id": "…", "url": "https://pay.example/s/…", "expires_at": "2027-03-01T12:30:00Z",
  "order_ref": "bpord_0001abcd", "amount_minor": 4500, "currency": "USD", "mode": "test", "state": "open" }
```

**One order, one checkout.** The same `order_ref` asked again answers the same `id` and `url`, for 24 hours, and
opens nothing new. The same `order_ref` with another amount, currency or mode is `400`.

`id` carries what was asked and the payment system's own reference, tagged for the connection: the adapter stores
nothing about a checkout, the id cannot be changed, and it opens with no other connection's token (`404`).

## 4. `GET /v1/checkout/{id}`

```json
{ "receipt": { "kind": "payment_receipt", "contract": "payment/1", "node_id": "<listing id>",
    "checkout_id": "…", "order_ref": "bpord_0001abcd", "amount_minor": 4500, "currency": "USD", "mode": "test",
    "state": "paid", "refunded_minor": 0, "paid_at": "2027-03-01T12:04:10Z", "checked_at": "2027-03-01T12:04:12Z" },
  "signature": { "jws": "<the receipt, signed with the adapter's key>" } }
```

The adapter asks the payment system on every call; it never answers from memory. `amount_minor`, `currency` and
`mode` are the checkout's own, as opened.

| `state` | Meaning |
| --- | --- |
| `open` | The page is open and nothing was paid |
| `paid` | The payment system says the checkout's own amount was paid, in its currency and mode |
| `partly_refunded` | Paid, and part of it was refunded (`refunded_minor`) |
| `refunded` | Paid, and all of it was refunded |
| `expired` | The page closed unpaid |
| `cancelled` | The payment system no longer has it, or the customer gave up |
| `mismatch` | The payment system says paid, but for another amount, currency or mode. **Not paid.** |

## 5. What a caller does with a receipt

Whoever acts on a receipt checks the signature against the adapter's key set (`/.well-known/jwks.json`), and that
`order_ref`, `amount_minor`, `currency` and `mode` are the order's own. Only `paid` and `partly_refunded` mean the
business holds the money. Anything else, including an adapter that does not answer, is **not paid**.

The signature shows the adapter said so, not that it is true: whoever runs the adapter is trusted for "paid". The
payment system does not sign anything here.

## 6. `POST /v1/checkout/{id}/refund`

```json
{ "refund_id": "bpref_0001abcd", "amount_minor": 1000 }
```

`refund_id` is BizPlug's id for the refund; without `amount_minor`, all that is left is refunded. The answer is the
receipt (§4) after the refund.

- Only a `paid` or `partly_refunded` checkout is refunded (`409 unavailable` otherwise), and never more than what
  is left (`400`).
- **One refund id, one refund**, for 24 hours: a repeat answers the receipt and refunds nothing more; the same id
  with another amount is `400`.

## 7. Listing

As a stay/1 listing with `"contract": "payment/1"`, `"spans": ["payments"]`, `"capabilities"` from `checkout`
(required) and `refund`, and **`payment_hosts`**: one to five host names a payment page may be on. A caller uses the
`url` of §3 only when it is https on one of them. A payment listing has no `checkout` and no `booking_hosts`: it books
nothing.

```json
{ "contract": "payment/1", "spans": ["payments"], "capabilities": ["checkout", "refund"],
  "payment_hosts": ["pay.example"] }
```

BizPlug's side of this (the listing check, and a checkout provider that calls §3, §4 and §6 in `test` mode only,
used when the business has connected no other payment account) was in review at BizPlug on 11 December 2026 and is
not released. Until it is, the listing check in this repository refuses a `payment/1` listing.

## 8. Not in this draft

- **A notice when a payment is made.** Nothing is pushed to BizPlug: a receipt is asked for.
- **Proof from the payment system itself.** See §5.
- **Saved cards, subscriptions, authorising now and charging later, payouts and disputes.**
- **An order's lines and the customer's details.** A checkout is an amount and one line of text.
