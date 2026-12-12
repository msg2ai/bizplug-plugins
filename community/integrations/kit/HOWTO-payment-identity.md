# How to use `payment/1` and `identity/1`

Both contracts are **DRAFT**: BizPlug does not call them yet, and the listing check does not accept them. You can
build and test an adapter against the kit today; you cannot connect one to a plug-in yet. The contracts themselves
are [payment-1.md](contracts/payment-1.md) and [identity-1.md](contracts/identity-1.md).

You need Node 22.18 or later and nothing else: no install, no account, no database.

```bash
git clone https://github.com/msg2ai/bizplug-plugins
cd bizplug-plugins/community/integrations/kit
```

| You want to | Read |
| --- | --- |
| Connect a payment system to BizPlug plug-ins | [Part 1](#part-1-payment1) |
| Check what an agent may do for a person | [Part 2](#part-2-identity1), "Write an adapter" |
| Build an agent that proves something about its user | [Part 2](#part-2-identity1), "Build the agent's side" |
| Let a person sign in with the identity provider they already use | [Part 2](#part-2-identity1), "A sign-in page for a person" |

## Part 1: `payment/1`

An adapter sits between BizPlug and a business's own payment account. BizPlug asks it for a payment page, sends
the customer there, and asks for a signed receipt. The business is the merchant; no money and no card detail passes
through BizPlug or your adapter.

### Try the example

The example's payment system is a stand-in kept in memory, so nothing is charged.

```bash
node example/payment.ts --dev          # http://127.0.0.1:8787
```

In another terminal. In development mode the adapter accepts `BizPlug-Signature: test` in place of BizPlug's real
signature; on a server it never does.

```bash
call() { curl -s -H 'BizPlug-Signature: test' -H 'content-type: application/json' "$@"; }

# 1. A business connects its account. The answer's connection_token is the connection itself, sealed.
call -X POST localhost:8787/v1/connect -d '{"fields":{"key":"demo-test-key"}}'
TOKEN=<connection_token from the answer>

# 2. A payment page for one order: 45.00 USD, test mode.
call -H "authorization: Bearer $TOKEN" -X POST localhost:8787/v1/checkout -d '{
  "order_ref":"bpord_0001abcd","amount_minor":4500,"currency":"USD","mode":"test",
  "description":"Two flat whites","return_url":"http://localhost:3000/pay/done"}'
ID=<id from the answer>

# 3. The customer pays on the page. The stand-in's page is paid by adding ?pay=1 (on localhost only).
curl "<url from the answer>?pay=1"

# 4. The signed receipt: "state":"paid".
call -H "authorization: Bearer $TOKEN" localhost:8787/v1/checkout/$ID

# 5. Refund 10.00 of it: "state":"partly_refunded".
call -H "authorization: Bearer $TOKEN" -X POST localhost:8787/v1/checkout/$ID/refund \
  -d '{"refund_id":"bpref_0001abcd","amount_minor":1000}'
```

Run step 2 again: the same `id` comes back and nothing new is opened. Change its amount: `400`.

### Write an adapter

Copy [example/payment.ts](example/payment.ts) and replace the stand-in (`Till`) with calls to your payment
system's API. You write three functions; `createPaymentApp` does the rest.

```ts
import { bad, createKit, createPaymentApp, json, loadKitConfig, main, type AdapterModule, type PaymentMode } from "../kit/src/index.ts";

type Connection = { apiKey: string; mode: PaymentMode };   // what a business gives when it connects

export const acmepay: AdapterModule = {
  id: "acmepay",
  create(env, deps) {
    const cfg = loadKitConfig(env, { id: "acmepay", tokenPrefix: "acp" });
    const kit = createKit<Connection>(cfg, deps);
    const handle = createPaymentApp<Connection>(kit, {
      async connect(body) {
        // Check the key with your API, learn whether it is a test or a live key, then seal both into the token.
        const apiKey = String((body.fields as { api_key?: string })?.api_key ?? "");
        const mode: PaymentMode = apiKey.startsWith("test_") ? "test" : "live";
        return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), apiKey, mode }), label: `Acme Pay (${mode})` });
      },
      status: async (conn) => json(200, { ok: true, label: `Acme Pay (${conn.mode})`, billing: { state: "free" } }),

      // 1. Open a hosted payment page on the business's account.
      async open(conn, request) {
        if (request.mode !== conn.mode) throw bad(`This connection takes ${conn.mode} payments only.`);
        const session = await acme(conn).createSession({ amount: request.amount_minor, currency: request.currency, text: request.description, returnTo: request.return_url });
        return { reference: session.id, url: session.url, expiresAt: session.expiresAt };
      },

      // 2. Say what your payment system says now. Ask it every time; never answer from memory.
      async state(conn, checkout) {
        const s = await acme(conn).getSession(checkout.reference);
        return { state: s.status, amount_minor: s.amountPaid, currency: s.currency, mode: s.livemode ? "live" : "test", paid_at: s.paidAt, refunded_minor: s.amountRefunded };
      },

      // 3. Optional. Leave it out when your system cannot refund: the kit then answers 409.
      async refund(conn, checkout, amountMinor, refundId) {
        await acme(conn).refund(checkout.reference, amountMinor, { idempotencyKey: refundId });
      },
    });
    return { cfg, handle, contract: "payment/1" };
  },
};

if (import.meta.main) await main([acmepay]);
```

`acme(conn)` stands for your own client of your payment system's API.

What the kit does for you, so do not do it again:

- **One checkout per order.** `open` is called once per `order_ref`; a repeat gets the first answer.
- **Paid only for what was asked.** Report the amount, currency and mode your system actually took. The kit compares
  them with the checkout and answers `mismatch` when they differ. Do not compare them yourself and report `paid`.
- **The checkout id.** It carries your `reference` and what was asked, tagged for its connection. You store nothing.
- **Refund limits.** `refund` is called once per `refund_id`, only for a paid checkout, never for more than is left.
- **Signatures, tokens, errors, deadlines**, as for every contract.

What is yours to get right:

- Open the page on **the business's own account**, with the key from its connection. Never on an account of yours.
- `reference` is your system's id for the session: plain text, at most 200 characters.
- `url` is https (http only on localhost).
- Report `state: "paid"` only when your system says the money was taken, not when the customer returns.
- Pass `refundId` to your system as its idempotency key if it has one.

### Use a receipt

Whoever acts on a receipt checks four things. Anything else is not paid.

```ts
import { verifyJws } from "../kit/src/index.ts";

const { keys } = await (await fetch(`${adapterBaseUrl}/.well-known/jwks.json`)).json();
const v = verifyJws(answer.signature.jws, { keys });
const paid =
  v.ok &&
  v.payload.order_ref === order.ref &&
  v.payload.amount_minor === order.amountMinor && v.payload.currency === order.currency &&
  v.payload.mode === order.mode &&
  (v.payload.state === "paid" || v.payload.state === "partly_refunded");
```

The signature shows the adapter said so. It is not proof from the payment system: whoever runs the adapter is
trusted for "paid".

### Test

[test/payment.test.ts](test/payment.test.ts) runs the example in process with a clock you move by hand. Copy it
beside your adapter and swap the adapter in: `node --test test/*.test.ts`.

## Part 2: `identity/1`

A plug-in's tool may need something proven about the person an agent acts for ("over 21" to rent a car), and that
the person let this agent do it. The agent brings three signed documents; the adapter checks them against a
challenge made for that one request.

| Document | Signed by | Says |
| --- | --- | --- |
| Credential | An issuer the business trusts | What is true about the person, and which key is the person's |
| Delegation | The person | Which agent may use which tools, at which plug-in, until when, up to what amount |
| Presentation | The agent | "I answer this challenge, now" |

### Try the example

```bash
node example/identity-demo.ts
```

It plays an issuer, a person, an agent and BizPlug, each with its own key, against the example adapter in one
process:

```
  ok    the business connected: 1 trusted issuer
  ok    challenge: prove age_over_21 from https://id.example.org to book_car for 300.00 USD
  ok    verified: claims {"age_over_21":true}, signed by the adapter, good until 2027-03-01T12:05:00Z
  ok    the plug-in knows the person as YfBPC-9IE67I…, not by the issuer's own id
  ok    the same presentation a second time: unknown_challenge
  ok    900.00 USD with a 500.00 USD delegation: amount_not_allowed
  ok    another agent with a copy of the credential and the delegation: not_delegated
```

[example/identity-demo.ts](example/identity-demo.ts) is short and is the best thing to read next.

### Write an adapter

The kit does the checking, so that every adapter checks alike. An adapter is only how a business connects:

```ts
import { createIdentityApp, createKit, json, loadKitConfig, main, readIssuers, type AdapterModule, type IdentityConnection } from "../kit/src/index.ts";

export const identity: AdapterModule = {
  id: "acme-identity",
  create(env, deps) {
    const cfg = loadKitConfig(env, { id: "acme-identity", tokenPrefix: "idn" });
    const kit = createKit<IdentityConnection>(cfg, deps);
    const handle = createIdentityApp(kit, {
      async connect(body) {
        // The business names whom it trusts: [{ iss, keys, claims }]. Sealed into the token; nothing is stored.
        const issuers = readIssuers((body.fields as { issuers?: unknown })?.issuers);
        return json(200, { connection_token: kit.tokens.issue({ id: kit.tokens.newId(), issuers }), label: `${issuers.length} trusted issuers` });
      },
      status: async (conn) => json(200, { ok: true, label: `${conn.issuers.length} trusted issuers`, billing: { state: "free" } }),
    });
    return { cfg, handle, contract: "identity/1" };
  },
};

if (import.meta.main) await main([identity]);
```

That is all of [example/identity.ts](example/identity.ts). Two things to know before you run one for real:

- **Use a store every instance shares** (`STORE_URL`, [README: The store](README.md)). A challenge is remembered
  for 5 minutes, and "one try per challenge" holds only across instances that share the store.
- **A withdrawn credential or delegation is not detected.** Nothing is asked of the issuer at the check; each
  document's end time is the only limit. Tell the businesses you serve.

### The calls BizPlug's side makes

```ts
// Before a tool that needs proof:
const challenge = await bizplug.call("POST", "/v1/challenge", { token, body: {
  request_id: "bpreq_0001abcd",
  audience: "https://mcp.bizplug.ai/plugin/car-rental/acme",       // the plug-in's own address
  claims: ["age_over_21"],
  action: { name: "book_car", amount_minor: 30000, currency: "USD" },
} });
// → { nonce, audience, claims, action, issuers, expires_at }: handed to the agent as it is.

// With what the agent sends back:
const answer = await bizplug.call("POST", "/v1/verify", { token, body: { nonce, credential, delegation, presentation } });
// → { verified: true, result, signature } or { verified: false, reason }
```

A result is good for one request. Check its signature against the adapter's key set, and that `request_id`,
`audience` and `action` are the request you are about to make and `valid_until` has not passed. Anything else,
including no answer, is not verified: do not run the tool.

### Build the agent's side

[src/identity-holder.ts](src/identity-holder.ts) signs all three documents. Each key stays with its owner: the
issuer's with the issuer, the person's in the person's wallet, the agent's with the agent.

```ts
import { delegate, issueCredential, present } from "../kit/src/index.ts";

// The issuer, once: what is true about the person, bound to the person's key.
const credential = issueCredential(issuerKey, {
  iss: "https://id.example.org", sub: "person-8841", holder: personKey,
  claims: { age_over_21: true }, expires: Date.now() + 365 * 24 * 3600_000,
});

// The person, when they set the agent up: narrow, short, with a limit.
const delegation = delegate(personKey, {
  credential, agent: agentKey,
  audience: "https://mcp.bizplug.ai/plugin/car-rental/acme",
  actions: ["book_car"],
  maxAmount: { amount_minor: 50000, currency: "USD" },
  now: Date.now(), expires: Date.now() + 7 * 24 * 3600_000,     // 30 days at most
});

// The agent, for each challenge it is given:
const presentation = present(agentKey, { delegation, audience: challenge.audience, nonce: challenge.nonce, now: Date.now() });
// It sends back { nonce: challenge.nonce, credential, delegation, presentation }.
```

`holder` and `agent` take a key object; only its public part goes into the document.

When a check fails, `reason` says why:

| `reason` | Fix |
| --- | --- |
| `unknown_challenge` | The nonce is over 5 minutes old or was already tried. Ask for a new challenge; each allows one try. |
| `untrusted_issuer`, `bad_signature` | The business does not trust this credential's issuer or key. The challenge's `issuers` lists whom it trusts. |
| `claim_not_proven` | The credential does not say `true` for a claim asked, or the business does not trust the issuer for it. |
| `not_delegated` | The delegation is not signed by the person's key, is not for this credential, runs over 30 days, or the presentation is not signed by the agent key it names. |
| `wrong_audience` | The delegation or presentation names another plug-in. `aud` must equal the challenge's `audience`. |
| `action_not_allowed` | Add the tool's name to the delegation's `actions`. |
| `amount_not_allowed` | Over `max_amount`, another currency, or no `max_amount` at all. No limit means no spending. |
| `expired` | A document is past its `exp`, or the presentation was signed over 5 minutes ago. |
| `malformed` | A document is missing or is not the kind its place expects. |

### A sign-in page for a person

A person in ChatGPT or Claude carries no documents. They sign in on a page, at the provider where they already have
an account, and the plug-in is told who it was, with the profile fields it asked for
([identity-1.md §8](contracts/identity-1.md)). If the provider speaks OpenID Connect there is nothing to write: the
[OpenID Connect adapter](../identity/oidc/README.md) takes an issuer address, a client id and its secret. For
anything else (a member system, a wallet), an adapter adds two functions and its own page:

```ts
import { createIdentityApp, identitySessions } from "../kit/src/index.ts";

type Keep = { state: string };            // what your adapter needs again: sealed in the store until the session ends
type Proof = { code: string };            // what your page hands over when the person is done
const sessions = identitySessions<Keep, Proof>(kit);

const handle = createIdentityApp<Connection, Keep, Proof>(kit, {
  connect, status,
  session: {
    // POST /v1/session: where the person goes. The kit refuses a page that is not on your own host
    // (or the hosts you name in `hosts`, which are your listing's identity_hosts).
    open: async (conn, request, session) => ({ url: `${kit.base}/signin/${session.id}`, keep: { state: newState() } }),
    // POST /v1/session/token: ask your provider who it was, now. Return what it holds; the kit passes on only the
    // claims and the profile fields that were asked, and makes the subject.
    result: async (conn, request, keep, proof) => {
      const person = await provider.whoSignedIn(conn, proof.code);
      if (!person) return { refused: "provider_refused" };
      return { issuer: "https://members.acme.example", sub: person.id, claims: { member: person.active }, profile: { name: { given: person.first, family: person.last }, email: person.email, email_verified: person.emailChecked } };
    },
  },
  // Your page, and where your provider sends the person back. When they are done:
  //   const to = await sessions.finish(id, { code });   // or sessions.cancel(id) when they gave up
  //   redirect the browser to `to`: return_url with the kit's one-time code, or with error=access_denied
  pages,
});
```

[example/identity-signin.ts](example/identity-signin.ts) is a whole one, around a stand-in. What to keep in mind:

- **Keep nothing about the person.** Hand the kit a `proof` your provider can be asked about again (its own
  one-time code), not the person's details. `keep` and `proof` are sealed in the store for minutes.
- **The profile is a fixed list**: name, email, phone, address, locale. Whatever else you return is dropped, a field
  that was not asked is dropped, and only `true` is verified. There is no way to pass a birth date or a photo on.
- **One session, one code, one try.** `finish` answers once; `POST /v1/session/token` answers once per code.

`reason` at `POST /v1/session/token`: `unknown_session` (no such code, 2 minutes over, or used), and whatever your
`result` refused with: `provider_refused`, `malformed`, `untrusted_issuer`, `bad_signature`, `wrong_audience`,
`expired`, `wrong_session`, `claim_not_proven`. [test/identity-session.test.ts](test/identity-session.test.ts) covers the kit's part.

### Test

[test/identity.test.ts](test/identity.test.ts) covers each refusal above. `checkPresentation` is a pure function:
give it the issuers, a challenge, a nonce and the three documents, and it answers without a server.

## Both together

An agent booking a car uses both: `identity/1` first (may this agent book, for someone over 21, up to this
amount?), then `payment/1` for the page the person or their agent pays on. The contracts do not call each other,
and neither is wired into a plug-in yet.
