# Luma adapter (`track/1`, DRAFT)

**Status: DRAFT, not deployed or listed.** Built against the [`track/1`](../../kit/contracts/track-1.md) DRAFT
contract and the [kit](../../kit/README.md). Every test runs against a stand-in built from Luma's published API
reference; nothing here has run against a real Luma calendar yet. See [To verify](#to-verify-with-a-luma-plus-calendar).

[Luma](https://luma.com) is the event platform many startup hubs, accelerators, founder communities and innovation
councils run their events on. This adapter connects one Luma **calendar** to a BizPlug plug-in on the track engine,
first of all [Startup Ecosystem Hubs](../../../industries/startup-ecosystem-hubs.json), so that founders asking ChatGPT
or Claude what is on get the hub's own events, can check their registration, and can ask for a seat.

Luma's API: https://docs.luma.com/reference (base `https://public-api.luma.com`, header `x-luma-api-key`). It needs
a **Luma Plus** subscription, and a key acts on the one calendar it was made on.

| Listing | Contract | Answers at | What an organization gets |
| --- | --- | --- | --- |
| [`listing/luma.json`](listing/luma.json) | `track/1` | `<ADAPTER_BASE_URL>/luma` | Its upcoming public events, registration look-ups by event and email, and seat requests it approves or declines in Luma |

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/startup-ecosystem/luma
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Luma, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
npm run dev         # the adapter against the real Luma, on your machine (needs a calendar API key)
```

## Connecting a calendar

`connect.kind: "fields"`, one field:

| Field | | |
| --- | --- | --- |
| `api_key` | required | A **calendar** API key: in Luma, open the calendar, then Settings, Developer, API Keys. An organization's key is refused (it spans several calendars). It never leaves the sealed connection token. |

On connect the adapter calls `GET /v1/api-keys/get-self` and keeps the calendar's name for the label.

## What each call does

| track/1 | Luma | Notes |
| --- | --- | --- |
| `GET /v1/status` | `GET /v1/api-keys/get-self` | A key Luma stops accepting answers 401: connect again. |
| `GET /v1/organization` | (the calendar, cached) | No levels and no dues. One request kind, `event_seat`. `directory: false`, `events: true`. |
| `GET /v1/directory` | | 404: a Luma calendar has no member directory. |
| `GET /v1/events` | `GET /v1/calendars/events/list` | Events the calendar manages, `visibility: public`, not yet ended, soonest first, at most 10. External (listed, not managed) events are left out. Location: the full address, else the city, else "Online". |
| `POST /v1/lookup` | `GET /v1/events/guests/get?event_id&id=<email>` | `reference` = the event's ID (`evt-...`), its link without `https://` (`luma.com/pitch-night`) or its slug. Answers `kind: registration`, the guest's `approval_status` as `state` and the event's date as `due`. Anything else is the kit's `NOT_FOUND`. |
| `POST /v1/request` | `POST /v1/events/guests/add` with `approval_status: pending_approval` | `reference` must name an upcoming public event whose registration is open (`409 unavailable` when closed). The host approves or declines in Luma. |
| `GET /v1/request/{id}` | `GET /v1/events/guests/get` | `pending_approval` → `received`, `waitlist` and `invited` → `under_review`, `approved` → `approved`, `declined` → `declined`. |
| `DELETE /v1/request/{id}` | | `409 unavailable`: Luma's API has no call for a guest to cancel. The person cancels from Luma's email or writes to the host. |

## Privacy (track/1 §2)

- **No enumeration.** An unknown event, a private one, an email that is not a guest and too many tries all answer the
  same `NOT_FOUND`. Tries are counted before Luma is asked (the kit's `lookupLimits`).
- **Status only.** A lookup never answers a ticket, a payment, registration answers or a guest ID.
- **A request says nothing about the person.** Someone already on the guest list is not added again and their
  registration is left as it is; their request answers `received` and stays `received`. Someone Luma skips (they
  unsubscribed from the calendar) gets the same `received`.
- **No email in the request id.** The id holds the event ID and BizPlug's mark. The email a request was for is kept,
  sealed, in the kit's store for 180 days so its state can be read again; after that the request answers `closed`.

## What Luma's API does not do here

- **The person's message is not passed on.** `POST /v1/events/guests/add` has no field for it. The host sees a
  pending guest with their name and email.
- **No paid tickets.** The seat request uses the event's default ticket type. Paid tickets are bought on Luma.
- **No withdrawing** through the API, as above.

## Conformance

`kit/bin/conform.ts --contract track/1 --write` passes every check except `POST /v1/request`: the runner sends a
request without a `reference`, and this adapter needs one to know which event the seat is for. `track/1` has no way
yet for a request kind to say it needs a reference. A proposed addition, in a pull request of its own: a
`needs_reference` flag on `request_kinds` (with a `reference_label`), which the runner would fill from
`GET /v1/events` when the flag is set.

## To verify with a Luma Plus calendar

1. What `GET /v1/events/guests/get` answers for an email that is not a guest. The adapter takes a 404 or a 400 as "no
   guest"; Luma's reference does not say.
2. Whether a `session` guest is registered (taken here as `approved`).
3. That an event's `visibility` is `public` for events listed on the calendar's page, and what a members-only event
   answers.
4. That a guest added as `pending_approval` to an event that does not require approval still waits for the host.
5. Whether Luma emails the person when they are added as pending (`send_email` is left at Luma's default, true).
