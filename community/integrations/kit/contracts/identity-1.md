# Agent identity contract `identity/1` — DRAFT

**Status: DRAFT, not served.** BizPlug does not call `identity/1` yet, the listing check does not accept it, and
BizPlug's conformance test does not cover it. This is the reference a first adapter is built against
([example/identity.ts](../example/identity.ts)); it may change in any way until it is published.

Machine-readable: [`identity-1.openapi.json`](identity-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

`identity/1` answers one question for a plug-in: **may this agent do this, for a person about whom this is true?**
An agent that acts for a person brings three signed documents, and the adapter says whether they hold for one
request. It is for an agent with no screen and no person reading along. A person in a chat proves who they are on a
page, never in the chat; that is not part of this draft (§8).

It follows [`stay/1`](../../../../integrations/stay-1.md): the same headers (`BizPlug-Contract: identity/1`), the
sealed connection token, the connect flow with a form (`POST /v1/connect`), the error format and the limits, with
these differences:

- BizPlug's signature is required on **every** call, whatever the adapter's `REQUIRE_SIGNED_READS` says.
- There are **no offers and no bookings**. The one signed answer is a **result**: who was verified, for which
  request, until when.
- The kit does the checking itself (`createIdentityApp`, `checkPresentation`), so every adapter checks alike. An
  adapter gives only how a business connects.

## 1. Scope

| Call | Used for |
| --- | --- |
| `POST /v1/connect`, `DELETE /v1/connect` | A business names the issuers it trusts, each with its keys and the claims it is trusted for (§2) |
| `GET /v1/status` | The **Test** button and the billing state |
| `POST /v1/challenge` | Before a tool that needs proof: what is needed, and a nonce for one try (§4) |
| `POST /v1/verify` | The agent's three documents against that challenge; a signed result, or a reason (§5) |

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

## 8. Not in this draft

- **Revocation.** Nothing is asked of the issuer or the person at `verify`: a credential or a delegation that was
  withdrawn still verifies until its `exp`. Short delegations are the only limit, and 30 days is the most.
- **A person in a chat.** A page where a person proves a claim themselves, for ChatGPT, Claude and for an agent
  that has nothing to present.
- **Standard credential formats.** The three documents are this contract's own. Credentials a wallet already holds
  (SD-JWT VC over OpenID4VP) are not read.
- **Who runs the agent.** Nothing here identifies the agent's operator.
- **Spending over several requests.** `max_amount` limits one action, not a total.
