# Identity contract `identity/1` — DRAFT

**Status: DRAFT 0.2.0, not served.** BizPlug does not call `identity/1` yet, the listing check does not accept it, and
BizPlug's conformance test does not cover it. This is the reference a first adapter is built against
([example/identity.ts](../example/identity.ts) for an agent's proof, [example/identity-signin.ts](../example/identity-signin.ts)
and the [OpenID Connect adapter](../../identity/oidc/) for a sign-in page); it may change in any way until it is
published.

Draft 0.2.0 (11 December 2026) adds the sign-in page for a person (§8): `POST /v1/session`,
`POST /v1/session/token`, `profile` in the result and `identity_hosts` in the listing. Nothing of draft 0.1.0 changed:
an adapter built on it answers as before.

Machine-readable: [`identity-1.openapi.json`](identity-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

`identity/1` tells a plug-in who it is dealing with, in two ways that end in the same signed result:

- **An agent with no screen and no person reading along** brings three signed documents, and the adapter says whether
  they hold for one request: may this agent do this, for a person about whom this is true? (§2 to §7)
- **A person in a chat** proves who they are on a page behind the adapter, at their own identity provider, never in
  the chat. The result then also carries the profile fields that were asked and that the person shared. (§8)

An adapter serves one of the two or both.

It follows [`stay/1`](../../../../integrations/stay-1.md): the same headers (`BizPlug-Contract: identity/1`), the
sealed connection token, the connect flow with a form (`POST /v1/connect`), the error format and the limits, with
these differences:

- BizPlug's signature is required on **every** call, whatever the adapter's `REQUIRE_SIGNED_READS` says.
- There are **no offers and no bookings**. The one signed answer is a **result**: who was verified, for which
  request, until when.
- The kit does the checking itself (`createIdentityApp`, `checkPresentation`), so every adapter checks alike. An
  adapter gives how a business connects and, for a sign-in page, the page and who signed in on it.

## 1. Scope

| Call | Used for |
| --- | --- |
| `POST /v1/connect`, `DELETE /v1/connect` | A business names the issuers it trusts, each with its keys and the claims it is trusted for (§2) |
| `GET /v1/status` | The **Test** button and the billing state |
| `POST /v1/challenge` | Before a tool that needs proof: what is needed, and a nonce for one try (§4) |
| `POST /v1/verify` | The agent's three documents against that challenge; a signed result, or a reason (§5) |
| `POST /v1/session` | A sign-in page for one person and one request (§8.1). `404` from an adapter that has no page |
| `POST /v1/session/token` | The one-time code the page gave, for a signed result with `profile`, or a reason (§8.3) |

`POST /v1/challenge` and `POST /v1/verify` answer `404` for a connection that trusts no issuer (an adapter that only
has a sign-in page).

## 2. Connecting: the business decides whom to trust

`fields.issuers` is a list of 1 to 5 issuers, as JSON:

```json
[{ "iss": "https://id.example.org", "keys": [{ "kty": "OKP", "crv": "Ed25519", "x": "…" }], "claims": ["age_over_21", "member"] }]
```

`iss` is the issuer's https address, `keys` 1 to 3 Ed25519 public keys (JWK), and `claims` the claim names this
business trusts that issuer for. An issuer is trusted for nothing else: a claim it signs outside that list is not
proven. The list travels sealed inside the connection token; to change it, the business connects again. Keys are
not fetched from the issuer's address in this draft.

A claim's name is lower-case letters, digits and `_` (`age_over_21`). **Every claim is yes or no.** A credential
never needs to carry a birth date, a document number or a name for this contract, and the adapter never returns one.

## 3. The three documents

Each is a compact JWS, EdDSA (Ed25519), with a `typ` header that says which it is. One never stands in for another.

| Document | `typ` | Signed by | Says |
| --- | --- | --- | --- |
| Credential | `identity-credential+jwt` | An issuer | What is true about a person, and which key is the person's |
| Delegation | `identity-delegation+jwt` | The person's key | Which agent key may do which things, at which plug-in, until when, up to what amount |
| Presentation | `identity-presentation+jwt` | The agent's key | "I answer this challenge, now, with this delegation" |

**Credential** payload: `iss`, `sub` (the issuer's own id for the person), `claims` (an object of claim name to
`true` or `false`), `cnf.jwk` (the person's public key), `exp`, optionally `nbf`.

**Delegation** payload: `credential_hash` (base64url SHA-256 of the credential's text), `cnf.jwk` (the agent's
public key), `aud` (the plug-in's address), `actions` (tool names), optionally `max_amount`
(`{ "amount_minor", "currency" }`), `iat`, `exp`. It runs at most 30 days from `iat` to `exp`.

**Presentation** payload: `nonce` (from the challenge), `aud`, `delegation_hash` (base64url SHA-256 of the
delegation's text), `iat`.

`src/identity-holder.ts` makes all three (`issueCredential`, `delegate`, `present`), for agent builders and tests.
An adapter never holds an issuer's, a person's or an agent's private key.

## 4. `POST /v1/challenge`

```json
{ "request_id": "bpreq_0001abcd", "audience": "https://mcp.bizplug.ai/plugin/car-rental/acme",
  "claims": ["age_over_21"], "action": { "name": "book_car", "amount_minor": 30000, "currency": "USD" } }
```

`audience` is the plug-in's https address, `claims` at most 10 claim names, `action.name` the tool about to be
called, and `amount_minor` with `currency` what it would spend, when it spends. `400` when no trusted issuer can
prove one of the claims.

```json
{ "nonce": "…", "audience": "…", "claims": ["age_over_21"], "action": { … },
  "issuers": ["https://id.example.org"], "expires_at": "2027-03-01T12:05:00Z" }
```

The agent is given this answer, so it knows what to bring and from whom. A challenge waits 5 minutes.

## 5. `POST /v1/verify`

```json
{ "nonce": "…", "credential": "<jws>", "delegation": "<jws>", "presentation": "<jws>" }
```

Verified only when all of this holds:

1. The credential is signed by a key of an issuer the business trusts, and its time has not run out.
2. The delegation is signed by the key the credential names, names this credential, is within its time, and its
   `aud` is the challenge's `audience`.
3. The delegation's `actions` include the challenge's `action.name`. When the action spends, the delegation has a
   `max_amount` in the same currency that is not less. **No limit written down is no permission to spend.**
4. The presentation is signed by the key the delegation names, names this delegation, carries this nonce and this
   audience, and was signed within the challenge's 5 minutes.
5. Every claim asked is one the issuer is trusted for, and the credential says `true` for it.

```json
{ "verified": true,
  "result": { "kind": "identity_result", "contract": "identity/1", "node_id": "<listing id>",
    "request_id": "bpreq_0001abcd", "audience": "…", "action": { … },
    "subject": "…", "issuer": "https://id.example.org", "agent": "<thumbprint>",
    "claims": { "age_over_21": true }, "verified_at": "…", "valid_until": "…" },
  "signature": { "jws": "<the result, signed with the adapter's key>" } }
```

Otherwise `200` with `{ "verified": false, "reason": "…" }` and no signature:

| `reason` | Meaning |
| --- | --- |
| `unknown_challenge` | No such nonce for this connection, its time is up, or it was already tried |
| `malformed` | A document is missing, is not a JWS of its kind, or lacks a field |
| `untrusted_issuer` | The credential's issuer is not one the business trusts |
| `bad_signature` | The credential is not signed by that issuer's key |
| `expired` | The credential, the delegation or the presentation is outside its time |
| `claim_not_proven` | A claim asked is not `true` on the credential, or the issuer is not trusted for it |
| `not_delegated` | The chain does not hold: the person did not sign this delegation for this credential, the agent did not sign this presentation for this delegation, or the delegation runs longer than 30 days |
| `wrong_audience` | The delegation or the presentation is for another plug-in |
| `action_not_allowed` | The delegation does not allow this tool |
| `amount_not_allowed` | The amount is over the delegation's limit, in another currency, or there is no limit |

**One try per challenge, right or wrong.** A second `verify` with the same nonce answers `unknown_challenge`, on any
instance that shares the store, so a presentation cannot be used twice and a nonce cannot be tested against guesses.

## 6. What a caller does with a result

A result is good for one request. Whoever acts on it checks the signature against the adapter's key set
(`/.well-known/jwks.json`), and that `request_id`, `audience` and `action` are the request it is about to make,
and that `valid_until` (5 minutes after `verified_at`) has not passed. Anything else, including an adapter that
does not answer, is **not verified**: the tool that needed proof is not run.

## 7. What is shared and kept

- `subject` is a name the adapter derives for one person at one plug-in. The same person at the same plug-in is the
  same subject; at another plug-in, another. The issuer's own `sub` never leaves the adapter.
- `agent` is the thumbprint of the agent's key. It says which key asked. It does not say who runs the agent.
- Only the claims that were asked come back, each as `true`.
- The adapter stores, for 5 minutes each, a challenge and the fact that it was tried. It stores no credential, no
  delegation and no result.

## 8. A person signs in on a page

A person carries no documents. They sign in where they already have an account (an OpenID Connect provider, a
member system, a wallet), on that provider's page, and the adapter tells BizPlug who it was. BizPlug stays the
authorization server towards ChatGPT and Claude; the adapter's page takes the place of a password box.

```
BizPlug   POST /v1/session  ->  { id, url, expires_at }
person    opens url (a host in the listing's identity_hosts), signs in at the provider, agrees to what is asked
adapter   sends the person to return_url?code=<one-time code>     (or ?error=access_denied)
BizPlug   POST /v1/session/token { code }  ->  a signed result with profile, or a reason
```

### 8.1 `POST /v1/session`

```json
{ "request_id": "bpreq_0001abcd", "audience": "https://mcp.bizplug.ai/plugin/car-rental/acme",
  "claims": ["member"], "profile": ["name", "email"],
  "return_url": "https://www.bizplug.ai/oauth/return?state=…" }
```

`request_id` and `audience` are as in §4. `claims` (at most 10, may be empty) are yes-or-no claims that must be
proven; `400` when the connection's provider cannot prove one. `profile` lists the profile fields asked (§8.4), and
may be empty: then the result says who signed in and nothing about them. `return_url` is the https address the page
sends the person to afterwards, signed in or not; it carries no `code` and no `error` of its own.

```json
{ "id": "…", "url": "https://signin.partner.example/session/…", "expires_at": "2027-03-01T12:10:00Z" }
```

`url` is an https address **on a host the listing names in `identity_hosts`** (§8.6). The page waits 10 minutes.
Nothing about the person is sent in this call, and nothing is known yet.

### 8.2 The page

The page is the adapter's own. It shows or forwards to the identity provider's sign-in; the person agrees there to
what is shared. When they are done the adapter sends their browser to `return_url` with `code` added, a one-time
code of the adapter's own (32 characters), valid 2 minutes. When they give up, or the provider says no, it sends them
to `return_url` with `error=access_denied` and no code. A person is sent back once per session.

### 8.3 `POST /v1/session/token`

```json
{ "code": "…" }
```

```json
{ "verified": true,
  "result": { "kind": "identity_result", "contract": "identity/1", "node_id": "<listing id>",
    "request_id": "bpreq_0001abcd", "audience": "…",
    "subject": "…", "issuer": "https://id.example.org", "claims": { "member": true },
    "profile": { "name": { "given": "Ana", "family": "Li" }, "email": "ana@example.org", "email_verified": true },
    "verified_at": "…", "valid_until": "…" },
  "signature": { "jws": "<the result, signed with the adapter's key>" } }
```

The result is §5's, without `action` and `agent` (nobody acts for the person) and with `profile`. `subject` is §7's:
one person at one plug-in. Only the claims asked come back, each as `true`.

Otherwise `200` with `{ "verified": false, "reason": "…" }` and no signature:

| `reason` | Meaning |
| --- | --- |
| `unknown_session` | No such code for this connection, its 2 minutes are up, or it was already exchanged |
| `provider_refused` | The identity provider would not confirm the sign-in |
| `malformed` | What the provider answered is not what a sign-in gives, or lacks a field |
| `untrusted_issuer` | The provider's answer is from another issuer than the connection's |
| `bad_signature` | The provider's answer is not signed with the provider's key |
| `wrong_audience` | The provider's answer was made for somebody else, not for this connection |
| `expired` | The provider's answer is outside its time |
| `wrong_session` | The provider's answer belongs to another sign-in than this session's |
| `claim_not_proven` | A claim asked is not `true` for this person |

**One try per code, right or wrong**, on any instance that shares the store. A code opens with no other
connection's token.

### 8.4 Profile information

A fixed list. Nothing else about a person is ever in a result: **no birth date, no document number, no photo**. A
business that needs "over 21" asks for a claim, not a date.

| Field asked | In `profile` | Shape |
| --- | --- | --- |
| `name` | `name` | `{ "given", "family" }`, plain text, at most 100 characters each; either may be missing |
| `email` | `email`, `email_verified` | An address, and `true` or `false` |
| `phone` | `phone`, `phone_verified` | E.164 (`+14255550100`), and `true` or `false` |
| `address` | `address` | `{ "line1", "line2", "city", "region", "postal_code", "country" }`, plain text, only the parts held |
| `locale` | `locale` | A language tag (`pt-PT`) |

- **Asked field by field.** Only a field listed in the request's `profile` can be in the result.
- **A field the person refuses is absent**, and so is one the provider does not hold or that does not read as its
  kind. `profile` is always there, and is `{}` when nothing is shared. An absent field is not an error.
- **Verified or not is said.** `email_verified` and `phone_verified` are `true` only when the provider says so.
  A name and an address are what the provider holds, nothing more.
- **Text, never markup.** Every value is plain text from outside: a caller draws it as text, never as HTML or a link.
- **For filling a form, not for sending one.** The values are for showing to the person, who can change them
  before anything goes to the business.

### 8.5 What a caller does with it

As §6: the signature against the adapter's key set, `request_id` and `audience` its own, `valid_until` not passed
(5 minutes after `verified_at`). It sends a person only to a `url` on a host in the listing's `identity_hosts`, and
takes a `code` only on the return of the sign-in it started, in the browser that started it. Anything else,
including an adapter that does not answer, is **not signed in**.

The signature shows the adapter said so, not that it is true: whoever runs the adapter is trusted for who signed in.

### 8.6 The listing: `identity_hosts`

A listing for an adapter with a sign-in page names `identity_hosts`: 1 to 5 host names, the only hosts its page may
be on (as `booking_hosts` for a booking page). **The listing check does not know this field yet**, as it does not
know `identity/1`. The kit refuses to answer a page on any other host than the ones the adapter names (by default
its own).

### 8.7 What is kept

For a session's 10 minutes and a code's 2, sealed in the store: what was asked, and whatever the adapter needs to
ask its provider who signed in. An adapter should keep nothing about the person there: who they are is asked of
the provider at `POST /v1/session/token`, and is in the answer only. No result and no profile is stored.

## 9. Not in this draft

- **Revocation.** Nothing is asked of the issuer or the person at `verify`: a credential or a delegation that was
  withdrawn still verifies until its `exp`. Short delegations are the only limit, and 30 days is the most.
- **Profile for agents.** A result from `POST /v1/verify` carries claims only. Sharing some fields of a credential
  and not others needs selective disclosure, which this contract's own documents do not have.
- **Consent wording.** What the person is told before they share is the identity provider's page. The contract does
  not fix its text.
- **Signing out, and a sign-in that lasts.** A result is good for one request; how long the caller's own session
  lasts is the caller's.
- **Standard credential formats.** The three documents are this contract's own. Credentials a wallet already holds
  (SD-JWT VC over OpenID4VP) are not read.
- **Who runs the agent.** Nothing here identifies the agent's operator.
- **Spending over several requests.** `max_amount` limits one action, not a total.
