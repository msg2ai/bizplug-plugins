# Dentally adapter (DRAFT reference for `appt/1`)

**Status: DRAFT reference, deployed and listed.** BizPlug's listing check knows [`appt/1`](../../kit/contracts/appt-1.md),
and a business can connect an `appt/1` integration under Partner integrations in the BizPlug portal (plug-in 0.100.0),
which the plug-in then uses when answering customers. This adapter is deployed and listed, but nothing here has run against a real
Dentally practice: every test runs against
a stand-in built from Dentally's published NexGen API description. See
[What is verified](#what-is-verified-and-what-is-not).

[Dentally](https://dentally.com) is cloud practice management software for dental practices: the diary, patients,
clinical notes, NHS and private treatment, payments. Its **NexGen API** (contract version `2026-01-01`) is documented
at https://docs.api.dentally.com, with an OpenAPI 3.0 description (`nexgen.json`) linked from its reference page.
Dentally's older v1 API (https://developer.dentally.co) now says not to build new integrations on it; this adapter
uses NexGen only.

| Listing | Contract | Answers at | What a practice gets |
| --- | --- | --- | --- |
| [`listing/dentally.json`](listing/dentally.json) (DRAFT) | `appt/1` | `<ADAPTER_BASE_URL>/dentally` | The appointment reasons it chooses as services, its practitioners as staff, the real free times from Dentally's diary in the plug-in, and appointment requests for its existing patients made in Dentally (as `Pending`, for the practice to confirm); state, moving and cancelling. Patients new to the practice go to its own booking page when it gives one |

**Who it fits.** Dental practices on Dentally. Dentally's NexGen API has a UK host and an APAC host
(`servers` in its OpenAPI description); its v1 documentation also names a Canadian host, which NexGen does not list
yet. Nothing in this adapter is specific to one country.

**Why the listing is in `listing/`.** BizPlug runs this adapter at `https://adapters.bizplug.ai/dentally`. Its listing is published as `community/integrations/dentally.json` (from the draft in `listing/`), so a business can connect it; it has not yet been tested on a real account, so connect it on a test plug-in first. It passes the listing check as it is.

## Try it

Node 22.18 or later, no install, no account, nothing leaves your machine:

```bash
cd community/integrations/dental/dentally
npm run demo        # the adapter on 127.0.0.1 with a stand-in for Dentally, BizPlug played against it over HTTP
npm test            # the adapter's tests, no network
```

`npm run demo` connects, reads the location, services and practitioners, four days of open times, gets a signed
offer, requests an appointment for a known patient (and the same offer again: the same appointment), reads its
state, moves it, cancels it; then shows a patient Dentally does not know being refused, and the same offer sent to
the practice's own booking page.

Against Dentally's sandbox (credentials from Dentally's Partnerships team), on your machine:

```bash
DENTALLY_API_BASE=https://api.sandbox.dentally.co/v2 npm run dev
npm run play -- practice_id=<uuid> client_id=... client_secret=... services="Examination=20"
npm run play -- practice_id=<uuid> client_id=... client_secret=... services="Examination=20" --book email=<a sandbox patient's email> name="<their name>"
```

`--book` puts a real appointment in that practice's diary, then cancels it (`--keep` leaves it).

## Connecting a Dentally practice

Dentally's API access is **not self-service** (docs: Authentication). Credentials, a client id and secret for the
OAuth 2.0 client-credentials grant, come one of two ways:

- **Partner**: the party running this adapter applies to Dentally's partnership program
  (https://www.dentally.com/en-gb/integrations/become-a-partner). Dentally issues one client id and secret per
  product, with a fixed set of scopes. A practice grants the product access to its data (a subscription), and
  Dentally's Partnerships team provisions it. The deployment then holds the credentials (`DENTALLY_CLIENT_ID`,
  `DENTALLY_CLIENT_SECRET`) and a practice connects with its practice id alone.
- **Practice Integration Program (PIP)**: Dentally issues credentials to a practice for its own systems. The practice
  enters its client id and secret when it connects (they are sealed in the connection token).

Either way every call names the practice in `X-Practice-Id`, and Dentally checks the credentials may act for it.
The scopes this adapter needs: `site:read`, `practitioner:read`, `practitioner:availability:read`,
`appointment:read`, `appointment:write`, `patient:read`.

`connect.kind: "fields"`:

| Field | | |
| --- | --- | --- |
| `practice_id` | required | The practice's UUID (`X-Practice-Id`). |
| `client_id`, `client_secret` | PIP only | Required when the deployment has no partner credentials. |
| `services` | required | The appointment reasons booked online, by name or id, each with its length: `Examination=20, Scale and polish=30` (5 to 120 minutes; at most 20). Dentally's appointment reasons have a name and no length, so the practice says how long each takes. Reasons not named are not offered. |
| `practitioners` | optional | Names or ids: only these. Empty: every active practitioner who has a name. |
| `site` | optional | A site's name or id: only its practitioners, and its address and opening hours as the location. |
| `booking_url` | optional | The practice's own online booking page, for patients Dentally does not know yet (`partner_link`). |

Connect asks Dentally for a token, then reads the practice, its active appointment reasons, sites and practitioners,
and refuses what it cannot match. Nothing is stored except Dentally's access token (below).

**Access tokens.** Dentally's tokens are JWTs valid 24 hours. The adapter keeps one per client id and secret, in
memory and sealed in the kit's store under a keyed name, renews it five minutes before it ends, and once more when
Dentally answers 401. Calls made together share one token request.

## How Dentally maps to appt/1

Every call sends `Authorization: Bearer <jwt>`, `X-Practice-Id` and `Dentally-API-Version: 2026-01-01`
([`src/dentally.ts`](src/dentally.ts)); lists are read with `limit=100` and `meta.cursor`, at most ten pages.

**Services**: the chosen appointment reasons that are still active (`GET /appointment_reasons?is_active=true`, read
again after a minute), each with the practice's length. `price` is `null`: Dentally prices treatments through fees
and fee schedules, not appointment reasons, so no exact price can be named. `methods` is `host_confirms` (and
`partner_link` with a booking page). `staff_ids` the practitioners offered.

**Staff** (capability `staff`): `GET /practitioners?is_active=true[&site_id=]`, those with a `name`, and `role` where
Dentally gives one (it does for dental care professionals such as hygienists).

**Location**: `GET /practice` (`id`, `name`, `time_zone`, `country_code`, address, contact details) and `GET /sites`:
the chosen site's (or the only site's) address, phone and weekly `opening_hours` (Sunday to Saturday, local `open_at`
and `close_at`, `null` when closed). With several sites and none chosen, the practice's address and no hours.

**Availability**: `GET /practitioners/availabilities?date_from=&date_to=&practitioner_ids[]=` for the practitioners
offered (or the one asked for). Dentally answers free slots per practitioner (`start_time`, `finish_time`,
`practitioner_id`); the adapter cuts each into starts of the service's length, from the slot's start, keeping those
where the whole appointment fits. The local days asked for are read as exact UTC instants (23 or 25 hours on the
nights clocks change), Dentally is asked by the practice's own dates, at most a week per call (its limit) and not
before today; nothing before now is offered. A time free with several practitioners lists them all in `staff_ids`.

**Quote**: the open times of the day asked for and the next; a signed offer when the start is one of them, valid
10 minutes, for the practitioner asked for or the first one free (`appointment.staff`).

**Appointment** (`POST /v1/appointment`):

| Method | Dentally |
| --- | --- |
| `host_confirms` | The patient is looked up with `GET /patients/search?email_address=` (a prefix match): the stored email must be the same (case ignored), the patient active and not `is_appointment_booking_prevented`; when a family shares the email, the first name (or preferred name) decides. Then `POST /appointments` with `patient_id`, `practitioner_id` (the offer's), `start_time`, `duration_minutes` (the service's), `reason_id` and `notes` (the customer's note, the phone they gave, and a mark with the offer's key). Dentally makes it `Pending`: in the diary, holding the time, for the practice to confirm. The answer is `requested` |
| `partner_link` | Nothing is sent to Dentally: a `/go` link (valid an hour) to the practice's booking page |

**A patient Dentally does not know** is refused (400) with a message saying so: Dentally's `POST /patients` requires a
date of birth, a title and an NHS ethnicity code, which BizPlug does not have and should not ask for in a chat. With a
`booking_url`, every offer also allows `partner_link`, so the same offer can be sent to the practice's page.

One offer makes one appointment (the kit's `placeOnce`). When Dentally's answer is lost, the retry after two minutes
first lists the patient's appointments at that time (`GET /appointments?patient_id=&start_time_from=&start_time_to=`)
and answers the one whose notes carry the offer's mark. A refusal (`422`, such as a time no longer in the
practitioner's free time) answers `409 unavailable` when the time is no longer open, else `400`; nothing was made.

**State** (`GET /appointments/{id}`; the appointment id is Dentally's, tagged for the connection):

| appt/1 | Dentally `state` |
| --- | --- |
| `requested` | `Pending` |
| `confirmed` | `Confirmed`, `Arrived`, `In surgery` |
| `completed` | `Completed` |
| `no_show` | `Did not attend` |
| `cancelled` | `Cancelled`, or no longer found (404, also past Dentally's 90-day history limit) |

Dentally has no "declined": a practice that turns a request down cancels it, and it reads `cancelled`.

**Cancel**: `POST /appointments/{id}/cancel` with a `cancellation_reason_id`: the practice's active reason of type
`cancelled` whose name mentions the patient, else its first of that type. Only `Pending` and `Confirmed`
appointments that have not started are cancelled; others answer `409`. Already cancelled answers `cancelled`.

**Reschedule** (capability `reschedule`): `PATCH /appointments/{id}` with `start_time`. Dentally moves an appointment
in time but not to another practitioner, so the new time must be free for the appointment's own practitioner (an
offer for another one answers 400). The id stays the same (`previous_id` is the same id). A repeat answers the same.

## What is verified, and what is not

**Read in Dentally's official docs** (docs.api.dentally.com, December 2026: the Authentication, Getting started,
Conventions, Pagination, Errors, Rate limiting and Versioning pages, and `nexgen.json` for 2026-01-01): the
client-credentials token request and answer (`grant_type`, `client_id`, `client_secret`, `audience`; 24-hour JWT),
audiences per environment and region, the three headers, scopes per operation, cursor pagination, Problem Details
errors, 10 requests a second per product and practice plus hourly quotas, the 90-day history limit, and every path,
parameter and field name used here (practice, sites, practitioners, availabilities with its one-week range,
appointment reasons, cancellation reasons and their `type`, patient search and its prefix match, appointment
create/get/list/update/cancel, appointment states). That new appointments are created `Pending`, that
`duration_minutes` is at most 120, and that `POST /patients` requires `date_of_birth`, `title` and `ethnicity`, are
from the same description.

**Not read, or not stated by Dentally** (to verify against a sandbox practice):

1. What `GET /practitioners/availabilities` returns: free gaps of any length (read so here) or fixed-length slots
   (its example shows one-hour slots back to back), and whether it already allows for the appointment length. Cutting
   from each slot's start may offer fewer starts than the diary allows.
2. In which time zone `date_from` and `date_to` are read (assumed the practice's).
3. That a `Pending` appointment holds the time against other bookings, and that practices use `Pending` versus
   `Confirmed` as "requested" versus "confirmed" (in Dentally the patient's confirmation may also set it).
4. That `notes` given at creation come back in `GET /appointments` (the lost-answer search depends on it), and how
   long notes may be.
5. Whether `GET /patients/search` shows `email_address` with `patient:read` alone (its description says visibility
   depends on scopes).
6. Which status Dentally answers for a time no longer free (documented as 422; read as "taken" only after the free
   times say so).
7. Whether `PATCH` keeps the appointment's state, and whether a moved `Confirmed` appointment needs confirming again.
8. Whether the practice's minimum appointment length (mentioned for `duration_minutes`, not exposed) refuses short
   services.
9. The APAC sandbox's API base (only its audience, `https://api.apac-sandbox.apac.dentally.com`, is documented).
10. How long partner onboarding and a practice's subscription take, and whether one product may hold these scopes.

**Built and tested here against a stand-in only.** The stand-in ([`test/helpers.ts`](test/helpers.ts)) answers with
the documented shapes and errors, computes free time from a weekly rota and the appointments it holds (with the UK
clocks changing in the tests' week), checks the token, practice access and API version on every call; it is not
Dentally.

### To verify against a real Dentally account

1. Sandbox credentials with the six scopes above; `npm run play` connects and lists reasons and practitioners.
2. Availability for a practitioner with a known diary: compare the starts with Dentally's own diary and online booking.
3. `--book` for a sandbox patient: the appointment appears `Pending` with the notes, practitioner and reason; confirm it
   in Dentally and read `confirmed`; cancel it and read the cancellation reason used.
4. A lost answer: after a booking, `GET /appointments?patient_id=...` shows the notes with the mark.
5. A time taken meanwhile: the status and body Dentally answers.
6. Reschedule a `Pending` and a `Confirmed` appointment: the state afterwards.
7. Rate-limit headers under a week of availability for many practitioners.

## Not built

- **New patients**: Dentally's patient record needs a date of birth, title and ethnicity code; new patients use the
  practice's own page (`partner_link`) or call.
- **Prices**: fees and fee schedules are not tied to appointment reasons.
- **Rooms** (`room_id`), several sites under one connection (one site, or all practitioners), and treatment-plan
  appointments.
- **Webhooks**: BizPlug reads the state when asked.

## Deploy

As every adapter ([kit/README.md: Deploy](../../kit/README.md#deploy)), plus:

| Variable | | |
| --- | --- | --- |
| `DENTALLY_API_BASE` | default `https://api.dentally.co/v2` | The NexGen API, ending in `/v2`: `https://api.apac.dentally.com/v2` for APAC practices, `https://api.sandbox.dentally.co/v2` for the UK sandbox. One deployment serves one region. Client secrets are sent here: https only (http on localhost in development mode). |
| `DENTALLY_AUDIENCE` | default the API's origin | The `audience` of the token request, when it is not the API's origin. |
| `DENTALLY_CLIENT_ID`, `DENTALLY_CLIENT_SECRET` | optional | A partner product's credentials: practices then connect with their practice id alone. |

A store that survives restarts (`STORE_URL`) keeps Dentally's access tokens between them; without one each restart
asks for new ones. `node src/server.ts` runs the adapter alone.
