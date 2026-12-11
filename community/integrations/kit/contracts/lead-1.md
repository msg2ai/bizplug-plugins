# Lead contract `lead/1` — DRAFT

**Status: DRAFT, not served.** BizPlug does not call `lead/1` yet, the listing check does not accept it, and
BizPlug's conformance test does not cover it. This is the reference a first adapter is built against
([Twenty](../../mcp-servers/twenty/README.md), over Twenty's own MCP server and run against a stand-in only, and
[example/lead.ts](../example/lead.ts), whose system is a stand-in); it may change in any way until it is published.

Machine-readable: [`lead-1.openapi.json`](lead-1.openapi.json) (OpenAPI 3.1). Where this page and that file
disagree, this page wins.

`lead/1` hands a **lead** to a business's own system: a person who asked the business for something in a chat, as
that person's record with one message on it. It is for a system BizPlug has no code for. BizPlug already sends a
plug-in's requests to some systems itself, through destinations a business sets up in the portal (Twenty, HubSpot,
Notion, Trello, Airtable); a business on one of those needs no adapter. The system behind an adapter is usually a
CRM, and may as well be a help desk: the contract names a person, a message and a reference back, and nothing only
a CRM has.

- **One lead id, one lead.** However often a lead is sent, the person gets one record and one message.
- **No duplicates, and nothing overwritten.** A person whose email the system already holds keeps their record,
  with every field as the business has it; the message is added to it.
- **Nothing is read back.** No call looks a person up, lists records or says what the system holds about anybody.
  A plug-in can never be used to find out who is in a business's system.
- **Only after the person said yes.** A lead is sent once the customer confirmed, in the chat, what is sent and to
  whom. It carries the statement they agreed to.

It follows [`stay/1`](../../../../integrations/stay-1.md): the same headers (`BizPlug-Contract: lead/1`), the sealed
connection token, the connect flow, the error format and the limits. BizPlug's signature is required on **every**
call, whatever the adapter's `REQUIRE_SIGNED_READS` says: a lead carries a person's name and email.

There are **no signed offers**. An offer is how an adapter states a price or a time so that nobody can change it on
the way to the booking; a lead has no price, no time and no stock, and nothing an adapter said earlier is relied on
when it is sent.

## 1. Scope

| Call | Used for |
| --- | --- |
| `POST /v1/connect`, `POST /v1/connect/token`, `DELETE /v1/connect` | As stay/1 §10: the business connects its own system |
| `GET /v1/status` | The **Test** button and the billing state |
| `POST /v1/lead` | One lead: the person, the message, and what they agreed to (§3) |

There is no call that answers a lead's state, a person or a list. What the business does with a lead happens in
its own system.

## 2. What an adapter must do

1. **Find before it makes.** The person's record is looked for by email, whatever the case of its letters, before
   one is made. An adapter does not rely on the system's own "create or update" for this unless the system
   documents what it matches on.
2. **Never change a record that was there.** A matched record keeps its name, phone, company and every other
   field. What the lead says that differs is in the message, where the business reads it.
3. **Keep the message plain.** The person's words reach the system as text: never as HTML, as markup the system
   would draw (a link, a picture), or as a field of the record.
4. **Ask for the narrowest access.** The connection should be able to read and make a person's record and add a
   message, and nothing else, where the system offers such a role. The adapter's page says which.
5. **Say nothing more than §4.** An answer and an error never carry a name, an email or any field of a record.

## 3. `POST /v1/lead`

```json
{ "lead_id": "bplead_0001abcd",
  "customer": { "name": "Sara Khan", "email": "sara@newco.example", "phone": "+974 3300 4400" },
  "company": "NewCo",
  "source": "Harbour Dental plug-in in ChatGPT: asked for a call back",
  "message": "I would like a quote for two implants.\nMornings are best.",
  "consent": { "statement": "Send my name, email, phone and message to Harbour Dental so they can contact me.",
               "confirmed_at": "2027-03-01T12:00:00Z" } }
```

| Field | |
| --- | --- |
| `lead_id` | BizPlug's own id for the lead: 8 to 64 letters, digits, `_` or `-`. |
| `customer` | As order/1: `name` (at most 120 characters) and `email` (200) required, `phone` (40) optional. The person's own, as they gave them. |
| `company` | Optional: the organisation the person named, at most 120 characters. |
| `source` | One line, at most 120 characters: which plug-in, where, and what the person asked for. |
| `message` | What the person wrote, plain text, at most 2,000 characters; line breaks kept. |
| `consent.statement` | What the person agreed to in the chat, at most 300 characters. |
| `consent.confirmed_at` | When they confirmed, an ISO date-time with its offset. Within the last 24 hours. |

A field that is not in this table is `400 invalid_request`, and so is a text longer than its limit: nothing is cut,
because what reaches the business must be what the person confirmed. Tags and control characters are taken out of
every text.

**One lead id, one lead**, for 24 hours, on whichever instance it is sent (the kit's `placeOnce`): a repeat answers
what the first answered and writes nothing. The same `lead_id` with another person or message is `400`.

## 4. The answer

```json
{ "state": "received", "lead_id": "bplead_0001abcd", "reference": "7f3c…", "record": "created" }
```

| Field | |
| --- | --- |
| `state` | `received`: the system has the message. What the business does next is its own. |
| `reference` | The system's own reference for the person's record: at most 128 letters, digits, `.`, `_`, `:` or `-`. For the business, to find the record. |
| `record` | `created`: the system had nobody with this email, and a record was made. `matched`: it had one; the message was added and the record was not changed. |

`record` is for the business's own log of what its plug-in sent. **BizPlug never shows it to the customer or gives
it to the assistant**: `matched` says that the business knew this email, and that is the business's to know. See §6.

Errors are stay/1's. `401 unauthorized` when the system refuses the saved access (the business connects again),
`503 upstream_unavailable` when the system did not answer or did not say what it did: the lead may be sent again
with the same `lead_id`, at once when the adapter is certain that nothing was made and after about two minutes
otherwise.

## 5. What is kept

The contract needs nothing of a lead stored outside the business's system. The kit keeps, for 24 hours and under a
name made from the lead id with the adapter's own key, the answer (the reference and `created` or `matched`) and a
hash that tells a repeat from another lead. No name, email or message.

## 6. Open points (before publishing)

- **`record` is a small look into the system.** Whoever can send leads on a connection learns, one written lead at
  a time, whether an email was known. Only BizPlug can (its signature and the connection token), every try leaves
  a message the business sees, and BizPlug keeps the answer from the chat. Whether BizPlug needs `record` at all,
  or the answer should be `received` and a reference alone, is to be decided with BizPlug's side.
- BizPlug's side: `lead/1` in the listing check, which tools send a lead (the request tools of every engine, beside
  the contract the engine sells by, or a tool of its own), and the confirmation the customer sees before one is sent.
- A limit on leads per connection and hour, and whether the adapter or BizPlug holds it.
- A help desk as the system: whether `reference` should then be the conversation's or the person's.
- More than one message for one person on one lead id (a follow-up) is not in this draft: a new lead id is a new
  message on the same record.
