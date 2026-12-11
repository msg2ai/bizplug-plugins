# BizPlug adapter for OpenID Connect sign-in

An open-source adapter that lets a person sign in to a business's BizPlug plug-in **with the identity provider the
business already uses**, when that provider speaks OpenID Connect. The person signs in on the provider's own page,
never in a chat, and the plug-in is told who it was, with the profile fields it asked for and the person shared. It
follows BizPlug's [`identity/1` contract](../../kit/contracts/identity-1.md) (**DRAFT**, §8) and is built on the
[adapter kit](../../kit/README.md): no database, no dependencies, nothing to build.

A business connects with **its provider's issuer address, and the id and secret of a client it made there**. One
adapter serves any provider: there is no code here for a particular one.

**Not ready for a business. Four things are missing:**

- **BizPlug does not call `identity/1`.** No plug-in sends a customer to this adapter, and there is nowhere in the
  BizPlug portal to connect it. The contract is a draft that may still change.
- **The listing check does not accept `identity/1`,** nor the `identity_hosts` field a listing for this adapter
  needs. So there is no listing file here, not even a draft.
- **No sign-in was run with a real provider.** Every test and the demo use a stand-in provider written for them
  (`test/helpers.ts`). From two real providers only the public configuration and keys were read (Verified, and not).
- **It is deployed nowhere.**

## Try it

Node.js 22.18 or later. No account anywhere, no install, nothing to set:

```bash
npm run demo                                         # with a stand-in for a provider: nothing leaves your machine
npm run demo -- --issuer https://your-provider.example   # a real provider, read only: its configuration and keys
npm test                                             # what the adapter promises BizPlug, against the stand-in
npm run dev                                          # the adapter alone on http://127.0.0.1:8787
```

`--issuer` signs nobody in: that needs a client of yours at the provider, and a person.

## What a business enters

| Field | What it is |
| --- | --- |
| `issuer` | The provider's issuer address, exactly as the provider states it (`https://id.your-company.example/realms/main`). https, a public host name, no port. |
| `client_id` | The id of a client (an "application") the business made at its provider, of the kind that has a secret. |
| `client_secret` | That client's secret. |
| `claims` (optional) | Yes-or-no claims the business trusts its provider for, such as `member`: a claim of that name that the provider sends as `true`. Empty: none. |

At the provider, the business registers one redirect address for that client: **`<ADAPTER_BASE_URL>/callback`**.

The adapter reads `<issuer>/.well-known/openid-configuration` before it makes a connection, and refuses a provider
whose document names another issuer, has an address that is not public https, does not offer the authorization code
flow, says it does not take PKCE with S256, takes no client secret at its token endpoint, or signs ID tokens only
with algorithms this adapter does not read (it reads RS256, PS256, ES256 and EdDSA). The secret cannot be checked
when connecting: a wrong one shows at the first sign-in, as `provider_refused`.

## What happens at a sign-in

| Step | |
| --- | --- |
| `POST /v1/session` | BizPlug asks for a page. The adapter reads the provider's configuration again and answers `<base_url>/session/<id>`, on its own host, open for 10 minutes. |
| The page | Forwards the person's browser to the provider: authorization code flow with PKCE (S256), a state and a nonce made for this sign-in. Only the scopes for the fields asked are requested (below). |
| The provider's page | The person signs in and agrees, or not. What they are told there is the provider's own text. |
| `<base_url>/callback` | The provider sends the person back. The answer is taken only from the browser that opened the page (a cookie), for the state that was sent, and from this provider (RFC 9207, where the provider names itself). The person goes on to BizPlug's `return_url` with a one-time code of the adapter's own; when they said no, with `error=access_denied`. |
| `POST /v1/session/token` | BizPlug exchanges that code, once. Only now the adapter exchanges the provider's code at the provider's token endpoint with the client's secret, checks the ID token, reads UserInfo where the provider has it, and signs the result. |

**The ID token is checked** as OpenID Connect Core 1.0 §3.1.3.7 says: its signature against the provider's key set
(read at that moment), `iss` the connection's issuer, `aud` this client and no other, `azp` this client when
present, `exp` ahead, `iat` within the last 10 minutes, and `nonce` this sign-in's. A token that is not signed
(`none`), or signed with the client's secret (HS256), is refused. A UserInfo answer about another subject is not
used.

## What the plug-in is told

| Asked | Scope requested | From the provider's claims |
| --- | --- | --- |
| `name` | `profile` | `given_name`, `family_name`. A provider that holds one whole `name` only gives no name: it is not split by guessing. |
| `email` | `email` | `email`, and `email_verified` only when the provider says `true`. |
| `phone` | `phone` | `phone_number` when it reads as E.164 (an extension does not), and `phone_number_verified`. |
| `address` | `address` | `street_address` (first line, then the rest), `locality`, `region`, `postal_code`, `country` as the provider writes it. |
| `locale` | `profile` | `locale`, with `pt_PT` read as `pt-PT`. |

Nothing else is passed on. The `profile` scope lets a provider send a birth date, a picture and more: the adapter
reads the five fields above and drops the rest, and the kit drops anything that is not on the contract's list. A field
that was not asked is not requested and not returned. A field the person refuses on the provider's page, or the
provider does not hold, is absent, and the sign-in still succeeds. A scope the provider says it does not support is
not requested.

Whether a person can refuse one field and share another is the provider's doing. Many providers show no such choice
for a client the organization made itself: then every field asked is shared.

`subject` is a name made with the adapter's own key from the issuer, the client id, the provider's `sub` and the
plug-in's address. The same person at the same plug-in is the same subject, also after the business connects again.
Another plug-in, or another business with its own client, gets another subject for the same person, so two
businesses cannot match a person by it. The provider's own `sub` never leaves the adapter. An email, once shared, can
be matched by anybody who has it.

This adapter checks no agent's documents: `POST /v1/challenge` and `POST /v1/verify` answer `404`.

## What is kept, and where

| What | Where |
| --- | --- |
| The issuer, the client id, the client's secret, the claim names | Sealed inside the connection token, which BizPlug holds. The adapter keeps no copy. The secret is sent to the provider's token endpoint, as its document names it, and nowhere else; it is never logged. |
| A sign-in in progress: what was asked, the provider's addresses, the state, the nonce, the PKCE verifier | The store, sealed, for 10 minutes at most, under a name only this adapter can make. Gone when the person is sent back. |
| The provider's one-time code, between the person's return and BizPlug's call | The store, sealed, for 2 minutes at most. Gone when it is exchanged. |
| The person's name, email or anything else about them | **Nowhere.** They are asked of the provider when BizPlug exchanges its code, and are in that answer only. No ID token, access token or result is stored. |
| "This session ended", "this code was used", a signature that was used, a connection that was disconnected | The store: marks without content, which end by themselves (a disconnection stays). |

Without `STORE_URL` the store is this process's memory, which is right for one instance. With more than one
instance they must share a store (the kit's README says how): a sign-in starts on one and may end on another.

## Addresses from outside

The issuer is typed by a business, and every other address comes from the issuer's own document. Each must be https
on a public host name, with no port, user or password. No redirect is followed, an answer is read for 5 seconds and
256 KB at most, and an error's text is never passed on or logged. **A host name is not resolved here:** a name that
points at a private address is not caught by this adapter, so a deployment that can reach private addresses must
stop that at its own network.

## Deploy

Three variables, as for every adapter built on the kit ([the kit's README](../../kit/README.md), Deploy):
`ADAPTER_BASE_URL`, `ADAPTER_SIGNING_KEY` and `CONNECTION_SECRET_KEY` (`npm run keys` prints new ones). The adapter
reads nothing else of its own. A listing for it would name its own host in `identity_hosts`.

```bash
npm start
```

## Verified, and not

Run on 11 December 2026:

- **Against the stand-in provider** (`npm test`, `npm run demo`): connecting, the sign-in from the page to the
  signed result, each profile field, a refused field, a person who says no, and each refusal: a wrong nonce, another
  client's token, an expired token, a bad signature, an unsigned token, a code used twice, an expired session, a
  provider that will not take its own code. The stand-in was written from the same specifications as the adapter, by
  the same author: it shows the adapter does what it was meant to, not that a real provider agrees.
- **Against two real providers, read only**, with `npm run demo -- --issuer`, a made-up client and nobody signed in:
  `https://accounts.google.com` (its configuration read, 2 keys published), and
  `https://login.microsoftonline.com/common/v2.0`, which was refused as it should be: its document names a pattern
  (`{tenantid}`), not the issuer that was asked. A tenant's own issuer was not tried.

Never run:

- **A sign-in at any real provider.** Not the redirect, not a real token endpoint, not a real ID token's signature
  (a real provider's keys were read, never used), not a real UserInfo answer.
- **A real consent page**, so what a person is shown, and whether they can refuse one field, is unknown for every
  provider.
- **With BizPlug.** BizPlug does not call `identity/1`; its side here is the kit's caller.
- **From a deployed adapter,** with more than one instance, or with a store other than memory.
- **Providers that leave the standard:** one that needs `client_secret_jwt` or `private_key_jwt`, one that encrypts
  ID tokens, one that signs UserInfo, one whose issuer differs per tenant. Each is refused or ignored as described
  above, against the stand-in only.

Specifications read on 11 December 2026: [OpenID Connect Core 1.0](https://openid.net/specs/openid-connect-core-1_0.html),
[OpenID Connect Discovery 1.0](https://openid.net/specs/openid-connect-discovery-1_0.html),
[RFC 6749](https://www.rfc-editor.org/rfc/rfc6749) §2.3.1, [RFC 7636](https://www.rfc-editor.org/rfc/rfc7636) (PKCE),
[RFC 7518](https://www.rfc-editor.org/rfc/rfc7518) §3 and [RFC 9207](https://www.rfc-editor.org/rfc/rfc9207).
`src/system.ts` says which section each check follows.

## Licence

MIT. See `LICENSE`.
