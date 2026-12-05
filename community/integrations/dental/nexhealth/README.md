# NexHealth adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed but not listed.** BizPlug's listing check knows [`appt/1`](../../kit/contracts/appt-1.md),
and a business can connect an `appt/1` integration under Partner integrations in the BizPlug portal (plug-in 0.100.0),
which the plug-in then uses when answering customers. This adapter is deployed but not listed, and nothing here has run against a real
NexHealth account: every test runs against a
stand-in built from NexHealth's published API reference. See [What is verified](#what-is-verified-and-what-is-not).

[NexHealth](https://www.nexhealth.com) is a patient experience platform for practices. Its **Synchronizer API**
(https://docs.nexhealth.com) reads and writes patients, appointments and schedules in the practice's own health record
system. NexHealth's
[supported systems page](https://docs.nexhealth.com/docs/supported-health-record-systems) lists 15: athenahealth,
Cloud9, Curve Hero, Denticon, Dentrix (G6.2+), Dentrix Ascend, Dentrix Enterprise, Dolphin, Eaglesoft (18+),
eClinicalWorks (v11.53+, cloud), Modernizing Medicine (ModMed), Open Dental (V17+), OrthoTrac, PracticeWorks and
NextGen Office. This adapter books one office (a NexHealth *location*) of one practice (an *institution*, named by its
subdomain) through it.

| Listing | Contract | Answers at | What a practice gets |
| --- | --- | --- | --- |
| [`listing/nexhealth.json`](listing/nexhealth.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/nexhealth` | Its NexHealth appointment types as services, its providers as staff, the real open times in the plug-in; appointments for its own patients made through NexHealth (for the office to confirm), new patients sent to its own booking page; state and cancelling |

**Fits:** dental practices (most of the systems above are dental: Dentrix, Eaglesoft, Open Dental, Denticon, Curve
Hero, Cloud9 and Dolphin and OrthoTrac for orthodontics) and medical practices on athenahealth, eClinicalWorks,
ModMed or NextGen Office. **Countries:** the systems are US products and the location fields are US-shaped (`state`,
`zip_code`); NexHealth's API docs do not state a country limit (unverified).

BizPlug runs this adapter at `https://adapters.bizplug.ai/nexhealth`. The listing still waits in `listing/` (not at the
top of `community/integrations/`) until the adapter has been tested on a real NexHealth account; a separate pull request
then publishes it as `community/integrations/nexhealth.json`. It passes the listing check as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/dental/nexhealth
npm run demo        # the adapter on 127.0.0.1 with a stand-in for NexHealth, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
```

Check it as BizPlug will (the stand-in practice, its key and ids are in [`test/helpers.ts`](test/helpers.ts)):

```bash
PORT=8931 npm run demo -- --keep
node ../../kit/bin/conform.ts http://127.0.0.1:8931 --contract appt/1 --dev --insecure-local --write \
  --field api_key=nexstandin0000000000000000000000 --field subdomain=bright-smiles --field location_id=4512 \
  --field booking_url=https://brightsmiles.example/book
```

Against the real NexHealth, on your machine (a sandbox key reaches the developer account's demo practice):

```bash
npm run dev                                                         # the adapter, talking to https://nexhealth.info
npm run play -- api_key=... subdomain=... location_id=...           # connect, location, services, staff, times, a quote
npm run play -- api_key=... subdomain=... location_id=... --book name="..." email=...   # also books and cancels
```

## What a practice needs, and how it connects

- **A NexHealth API key that reaches the practice.** NexHealth issues API keys to a *developer account* (Developer
  Portal, API Key page: one sandbox key and one production key per organization). A practice's institution is
  onboarded to that account with a sync of its health record system; the key then reaches the practice's subdomain.
  This is NexHealth's model, not a per-practice key: whoever holds the developer account (the practice itself, its IT
  provider, or the adapter's operator) gives the key. Production calls spend that account's NexHealth API credits.
- **The location's subdomain and id** (Developer Portal, or `GET /institutions`).
- **Appointment types marked bookable online** in NexHealth, and providers with working hours that take them.
- **NexHealth writing appointments into the practice's system** (`insert_appt_client` on the location). Without it,
  appointments would stay in NexHealth and the office would not see them: the adapter then offers only the booking page.
- **Optionally, the practice's online booking page**, for new patients (below).

`connect.kind: "fields"`:

| Field | | |
| --- | --- | --- |
| `api_key` | required | Exchanged for a bearer token at `POST /authenticates`; never leaves the sealed connection token. |
| `subdomain` | required | Lower case, as NexHealth checks it. |
| `location_id` | required | The office. One location per connection; a group connects each office. |
| `booking_url` | optional | `https` only. Where a new patient books (`partner_link`). |
| `appointment_types` | optional | NexHealth ids, separated by commas: only these are offered. |

Connecting signs in, reads `GET /locations/{id}`, the location's appointment types and providers, and refuses a
location that is inactive, has no known time zone, cannot be written to and has no booking page, or offers nothing
bookable online.

## Why patients the practice already has, and the booking page for new ones

`POST /appointments` books a `patient_id`. A new patient record (`POST /patients`) requires a **date of birth** and a
phone number (and NexHealth warns that Dentrix and Eaglesoft need the real gender); `appt/1` carries a name, an email
and an optional phone, never a date of birth. So:

- **`host_confirms`** books a patient the practice already has: `GET /patients` at the location (`email`,
  `location_strict=true`, `inactive=false`, `non_patient=false`), and exactly one record with the same email and the
  same name (case, accents and spacing ignored). No match, or two (a family sharing an email), answers `400` and
  makes nothing: the customer books on the page or calls. This follows NexHealth's own
  [AI receptionist sample](https://docs.nexhealth.com/docs/sample-app-ai-receptionist), which books callers it finds.
- **`partner_link`** sends the customer to the practice's own booking page, which asks what a new patient record needs.

An offer lists both when both are possible; BizPlug or the customer chooses.

## How NexHealth maps to appt/1

Every call sends `Nex-Api-Version: v3.0.0` and `User-Agent: BizPlug-NexHealth-Adapter/0.1` (NexHealth's Errors page:
Cloudflare refuses a client's default name with 403). `subdomain` (and `location_id` where the endpoint takes it)
always go in the query string. The bearer token from `POST /authenticates` (the raw key in `Authorization`, no
`Bearer`) lasts an hour; the adapter keeps it in memory only, for 50 minutes, and renews it once when NexHealth answers
401 or 403 (an expired token gets 403 "You don't have access").

| appt/1 | NexHealth |
| --- | --- |
| `GET /v1/location` | `GET /locations/{id}`: `name`, `street_address`, `street_address_2`, `city`, `zip_code`, `country_code`, `phone_number`, `tz`. No `hours`: NexHealth's working hours are per provider, not the office's opening hours |
| `GET /v1/services` | `GET /appointment_types?location_id`: `id`, `name`, `minutes`. **`price: null`**: NexHealth states no price. `bookable_online: false` for a type NexHealth does not book online. `staff_ids`: the providers whose working hours take the type |
| `GET /v1/staff` | `GET /providers?location_id&requestable=true&inactive=false`: `display_name` (else `name`), and the appointment types of their `availabilities` at this location |
| `GET /v1/availability` | `GET /available_slots?start_date&days&lids[]&appointment_type_id[&pids[]]` for the practice's local dates covering the days asked for; each slot's `time` (with its offset) is read again as an instant and given in the answer's time zone. Times offered by several providers are one slot with several `staff_ids` |
| `POST /v1/quote` | The same slots for that day and the next two: a signed offer (valid 10 minutes) when the time is open; else the three nearest open times |
| `POST /v1/appointment` `host_confirms` | Patient matched (above); the slot looked up again for its `provider_id` and `operatory_id`; `POST /appointments?location_id&notify_patient=true` with `patient_id`, `provider_id`, `operatory_id`, `start_time`, `end_time`, `appointment_type_id`, `note` (the customer's note, at most 128 characters as NexHealth allows, prefixed `BizPlug:`) and `referrer` (the adapter's address with the offer's key). Answers `requested` |
| `POST /v1/appointment` `partner_link` | Nothing is sent to NexHealth: a `/go` link (valid an hour) to the practice's booking page |
| `GET /v1/appointment/{id}` | `GET /appointments/{id}` (below) |
| `DELETE /v1/appointment/{id}` | `PATCH /appointments/{id}` with `{ "appt": { "cancelled": true } }` |

**One offer, one appointment.** The kit's `placeOnce` claims the offer first. When NexHealth's answer is lost, the
retry (after two minutes) first looks for the patient's appointments around that time (`GET /appointments` with
`patient_ids[]`) whose `referrer` carries the offer's key, and answers that one. A `400` from `POST /appointments`
("this time is no longer available") answers `409 unavailable` when the slots no longer show the time, else `400`;
nothing was made either way.

**States** (`GET /appointments/{id}`; the appointment id is NexHealth's, tagged for the connection):

| appt/1 | NexHealth appointment |
| --- | --- |
| `requested` | not `confirmed` (by the office), not ended |
| `confirmed` | `confirmed: true`, not ended |
| `completed` | `checked_out`, or ended (derived: NexHealth does not mark every visit done) |
| `no_show` | `patient_missed` (not every system reports it) |
| `cancelled` | `cancelled`, or no longer found (404) |

`declined` and `rescheduled` are never answered: NexHealth has no such state.

**A write is accepted, not yet in the practice's system.** NexHealth's
[write guide](https://docs.nexhealth.com/docs/how-a-write-reaches-the-ehr): a `201` means NexHealth accepted the
appointment; it is written into the health record system on the next sync (an `appointment_insertion` webhook says
`complete`, `failed` or `timed_out`). That is why the adapter answers `requested`, not `confirmed`, and why it uses
`host_confirms` and never `instant`. A failed insertion is not visible to this adapter (no webhooks): the state stays
`requested` until the office acts.

**Cancelling** is written back to every system except OrthoTrac and PracticeWorks (NexHealth's
[writes per system](https://docs.nexhealth.com/docs/testing-writes-per-system)); on those two it stays in NexHealth
and the office does not see it. A started or past appointment, or a refusal, answers `409`.

## What is verified, and what is not

**Read in NexHealth's official docs** (docs.nexhealth.com, the OpenAPI block of each reference page and the guides,
December 2026): `POST /authenticates` (raw key, `data.token`, one hour in sandbox and production); one base URL
`https://nexhealth.info` for sandbox and production keys; `Nex-Api-Version: v3.0.0` (same as v20240412); the
response envelope `{ code, description, error, data, count }`; `GET /locations/{id}` and its fields
(`tz`, `insert_appt_client`, `map_by_operatory`, `inactive`); `GET /appointment_types` (`minutes`,
`bookable_online`); `GET /providers` (`requestable`, `availabilities[].appointment_types`); `GET /available_slots` (its
parameters; `data[]` with `lid`, `pid`, `operatory_id`, `slots[]` with `time`, `end_time`, `provider_id`,
`operatory_id`, times in the practice's zone); `GET /patients` filters and the patient fields; the required fields
of `POST /patients` (date of birth and phone among them); `POST /appointments` (query, body, 128-character `note`,
`referrer`, the answer's `appt`); `GET /appointments` filters (`start`, `end`, `patient_ids[]`); `GET` and `PATCH
/appointments/{id}` (`cancelled: true`, `subdomain` in the query); the error messages (403 for an expired token or a
subdomain the key cannot reach, the "no longer available" 400, Cloudflare's 1010); rate limits (2,000 a minute per
key, 50 a second); the systems list and which writes reach which system.

**Built and tested here against a stand-in only** ([`test/helpers.ts`](test/helpers.ts)): it answers with the
documented shapes and refuses what the docs say NexHealth refuses; it is not NexHealth.

### Verify against a real account

1. `GET /locations/{id}` with only the bearer token (its page names no `subdomain`): that it answers for a location
   of the key's institutions.
2. `GET /patients` and `GET /appointments`: that `data` is the list itself (the reference) and not `data.patients`
   (an older guide example); both are read.
3. That `GET /patients?email=` matches the email exactly, and how it treats case.
4. That `referrer` keeps any string (the adapter sends a URL with the offer's key) and comes back on
   `GET /appointments`, so a lost answer is found.
5. That `available_slots` with `appointment_type_id` and no `pids[]` answers every requestable provider, and that one
   time is given once per provider with the default `overlapping_operatory_slots=false`.
6. That `end_time` is given on every slot; where it is not, the type's `minutes` are used.
7. What `notify_patient=true` sends a patient of a live practice (it sends nothing in the sandbox).
8. What `POST /appointments` answers on a location with `map_by_operatory: false` (no `operatory_id` sent when the slot
   has none).
9. That `confirmed`, `patient_missed` and `checked_out` change as the practice works, per system.
10. The practice's booking page address (NexHealth online booking or the practice's own site) and whether it takes a
    date or an appointment type in its address (none is passed today).

## Not built

- **New patient records** (needs a date of birth; appt/1 open point "questions the system asks").
- **Reschedule**: `PATCH` of `start_time` works only on Denticon, Dentrix, Dentrix Enterprise, Eaglesoft and Open
  Dental, and only once the appointment reached the system; not offered.
- **Webhooks** (`appointment_insertion`, `appointment_updated`): BizPlug reads the state when asked.
- **Several locations per connection**, guardians booking for dependents (`is_guardian`), procedure codes
  (`descriptor_ids`), insurance.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `NEXHEALTH_API_BASE` | default `https://nexhealth.info` | The Synchronizer API. Every key and every patient's details are sent here: https only (http on localhost in development mode). |

`node src/server.ts` runs the adapter alone; `../../server.mts` (and the [Dockerfile](../../Dockerfile)) serves it with
the other adapters under `/nexhealth`.
