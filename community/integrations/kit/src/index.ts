/**
 * The BizPlug adapter kit: everything a stay/1 adapter needs that is not about its booking system, and the same for
 * the DRAFT contracts (contracts/README.md): order/1, table/1, appt/1, quote/1, activity/1, rental/1 and track/1.
 *
 *   createKit        sealed connection tokens, offers, booking links and booking ids; BizPlug's signature; the store;
 *                    a stay, a calendar range and a guest read as stay/1 defines them
 *   toMinor ...      money in stay/1's minor units, or null where a currency cannot be passed on safely
 *   createStayApp    stay/1's routes, limits and error format around the adapter's own functions
 *   createOrderApp   the same for order/1 (DRAFT): menu, signed basket quote, order (order.ts)
 *   createTableApp   the same for table/1 (DRAFT): open times, signed slot offer, reservation request (table.ts)
 *   createQuoteApp   the same for quote/1 (DRAFT): services, signed estimate, job request; priceEstimate (quote.ts)
 *   createApptApp    the same for appt/1 (DRAFT): services, open times, signed slot offer, appointment (appt.ts)
 *   createActivityApp  activity/1 (DRAFT): dated activities, signed ticket offer, booking (activity.ts)
 *   createRentalApp  rental/1 (DRAFT): time-range rentals, signed rental offer, booking (rental.ts)
 *   createTrackApp   track/1 (DRAFT): directory, verified record lookup, request and its state; no offer (track.ts)
 *   createIdentityApp  identity/1 (DRAFT): a challenge, and an agent's credential, delegation and presentation checked
 *                    against it (identity.ts); issueCredential, delegate, present for the other side (identity-holder.ts)
 *                    and a sign-in page for a person: a one-time code for a signed result with the profile fields
 *                    asked (identity-session.ts: identitySessions, cleanProfile, PROFILE_FIELDS)
 *   createPaymentApp  payment/1 (DRAFT): a payment page on the business's own account, a signed receipt, a refund
 *                    (payment.ts)
 *   createLeadApp    lead/1 (DRAFT): a person who asked for something, handed to the business's own system as their
 *                    record with one message, once per lead id; nothing read back (lead.ts)
 *   parseHours ...   pickup hours a business types, local time in its zone (hours.ts)
 *   contractOffers   signed offers of every contract after stay/1 (OFFER_CONTRACTS); placeOnce: one offer makes one
 *                    order (offers.ts, once.ts); local times across daylight-saving changes (zone.ts)
 *   McpClient        for an adapter whose business system is an MCP server: tools listed and called over Streamable
 *                    HTTP, with or without the handshake, no redirect followed, answers capped (mcp.ts)
 *   KIT_VERSION      which kit this copy is (CHANGELOG.md)
 *   run, main        node:http, one adapter or several in one process; `--dev` for a try-out with nothing to set
 *
 * No dependencies: node:crypto, node:http and, only when STORE_URL asks for it, node:sqlite, node:net or the
 * `mongodb` package.
 */
export { KIT_VERSION } from "./version.ts";
export { b64u, fromB64u } from "./b64.ts";
export { AdapterError, bad, type ErrorCode } from "./errors.ts";
export { loadPrivateKey, publicJwk, signJws, thumbprint, verifyJws, type Jwk, type Jwks, type JwsResult } from "./jws.ts";
export { MAC_BYTES, Vault, type Purpose } from "./vault.ts";
export { MemoryKv, getJson, scoped, setJson, type Kv } from "./store.ts";
export { STORE_PREFIX, openStore } from "./stores.ts";
export { BIZPLUG_ISSUER, BIZPLUG_KEYS_URL, isLocalHost, loadKitConfig, serviceUrl, type AdapterIdentity, type Env, type KitConfig } from "./config.ts";
export { KEYS_MAX_AGE_MS, SignatureVerifier, type FetchLike } from "./signature.ts";
export { asMinor, fromMinor, minorDigits, priceable, toMinor } from "./money.ts";
export { CALENDAR_DAYS, DAY_MS, MAX_UNITS, UNIT_ID, dayNumber, isoDay, isoSeconds, publicHttps, readCalendar, readGuest, readStay, type CalendarRange, type Guest, type Stay } from "./stay.ts";
export { MAX_BOOKING_ID, MAX_TOKEN, createKit, type Conn, type Kit, type KitDeps, type SignedOffer } from "./kit.ts";
export { READ_DEADLINE_MS, WRITE_DEADLINE_MS, cap, createContractApp, createStayApp, errorResponse, json, page, plain, within, type ContractRoutes, type Handler, type StayAdapter } from "./app.ts";
export { readCustomer, readNote, type Customer } from "./customer.ts";
export { OFFER_CONTRACTS, canonical, contractOffers, type OfferKind, type SignedContractOffer } from "./offers.ts";
export { CLAIM_MS, RETRY_MS, placeOnce, type OnceOptions } from "./once.ts";
export { WEEKDAYS, addDays, hhmm, isTimeZone, localDateTime, localDay, localParts, localTime, validTimeZone, validZone, zonedTime, zonedToUtc, type Weekday } from "./zone.ts";
export { MAX_AHEAD_MS, MAX_LINES, MAX_OPTIONS, MAX_QUANTITY, MENU_ID, ORDER_METHODS, createOrderApp, dateTime, readBasket, readMethod, readOrderExtras, unknownOrder, type Basket, type BasketLine, type DeliveryAddress, type Fulfilment, type OrderAdapter, type OrderMethod } from "./order.ts";
export { DAYS, isOpen, local, parseHours, toUtc, weekday, type Day, type Hours } from "./hours.ts";
export { MAX_DAYS_AHEAD, MAX_PARTY, TABLE_METHODS, createTableApp, readAvailability, readTableRequest, type TableAdapter, type TableRequest } from "./table.ts";
export { APPT_DAYS_AHEAD, APPT_METHODS, APPT_STATES, MAX_DURATION, MAX_RANGE_DAYS, MIN_DURATION, createApptApp, rangeDays, readApptAvailability, readApptCustomer, readApptMethod, readApptRequest, unknownAppointment, type ApptAdapter, type ApptAvailability, type ApptCustomer, type ApptMethod, type ApptRequest, type ApptState } from "./appt.ts";
export { JOB_STATES, MAX_ADD_ONS, MAX_ANSWERS, MAX_DAYS_AHEAD_QUOTE, MAX_DESCRIPTION, MAX_JOB_LINES, MAX_JOB_QUANTITY, MAX_PREFERRED_DATES, PRICE_MODELS, QUOTE_METHODS, SERVICE_ID, createQuoteApp, estimateBody, inServiceArea, needsVisitBody, priceEstimate, quoteOffers, readEstimate, readJobRequest, readPostalCode, readQuoteMethod, unknownJob, type EstimateLine, type EstimateProblem, type EstimateRequest, type JobAddress, type JobLine, type JobRequestExtras, type JobState, type PriceModel, type Priced, type QuoteAdapter, type QuoteAddOn, type QuoteService, type SignedQuoteOffer } from "./quote.ts";
export { ACTIVITY_DAYS_AHEAD, ACTIVITY_ID, ACTIVITY_METHODS, ACTIVITY_RANGE_DAYS, ACTIVITY_STATES, MAX_ACTIVITY_EXTRAS, MAX_EXTRA_QUANTITY, MAX_TICKETS, MAX_TICKET_LINES, activityOffers, createActivityApp, readActivityMethod, readActivityRange, readActivityRequest, ticketCount, type ActivityAdapter, type ActivityMethod, type ActivityRange, type ActivityRequest, type ActivityState, type ExtraLine, type TicketLine } from "./activity.ts";
export { MAX_RENTAL_EXTRAS, MAX_RENTAL_AHEAD_DAYS, MAX_RENTAL_DAYS, MAX_RENTAL_QUANTITY, MAX_WINDOW_DAYS, RATE_UNITS, RENTAL_METHODS, RENTAL_SPANS, RESOURCE_ID, UNIT_MS, billableUnits, cheapestRate, createRentalApp, freeWindows, overlaps, readRange, readRentalAvailability, readRentalMethod, readRentalRequest, rentalOffers, rentalRequest, unknownRental, type AvailabilityQuery, type Range, type Rate, type RateUnit, type RentalAdapter, type RentalMethod, type RentalRequest, type SignedRentalOffer } from "./rental.ts";
export { DIRECTORY_MAX_PAGE, DIRECTORY_PAGE, LOOKUPS_PER_CONNECTION, LOOKUPS_PER_REFERENCE, LOOKUP_WINDOW_MS, NOT_FOUND, REFERENCE, REQUEST_ID, REQUEST_STATES, TRACK_ID, TRACK_METHODS, VERIFIERS, createTrackApp, lookupLimits, readDirectoryQuery, readLookup, readTrackRequest, requestKey, sameText, type DirectoryQuery, type Lookup, type RequestState, type TrackAdapter, type TrackRequest, type Verifier } from "./track.ts";
export { ACTION_NAME, CHALLENGE_MS, CLAIM_NAME, CREDENTIAL_TYP, DELEGATION_TYP, MAX_CLAIMS, MAX_DELEGATION_S, MAX_ISSUERS, PRESENTATION_TYP, RESULT_MS, checkPresentation, createIdentityApp, hashOf, readChallenge, readIssuers, type Action, type Challenge, type IdentityAdapter, type IdentityConnection, type IdentitySessionAdapter, type Outcome, type Refusal, type TrustedIssuer, type Verified } from "./identity.ts";
export { ADDRESS_PARTS, PROFILE_FIELDS, SESSION_CODE_MS, SESSION_ID, SESSION_MS, SESSION_REFUSALS, cleanProfile, identitySessions, pageOnHosts, readSession, type IdentitySessions, type Profile, type ProfileField, type SessionRefusal, type SessionRequest, type SignedIn } from "./identity-session.ts";
export { MAX_REFERENCE, ORDER_REF, PAYMENT_MODES, PAYMENT_STATES, REFUND_ID, createPaymentApp, readCheckout, readRefund, receiptState, type Checkout, type CheckoutRequest, type PaymentAdapter, type PaymentMode, type PaymentState, type Reported } from "./payment.ts";
export { LEAD_CONSENT_MS, LEAD_ID, LEAD_RECORDS, LEAD_REFERENCE, MAX_LEAD_CONSENT, MAX_LEAD_MESSAGE, MAX_LEAD_SOURCE, createLeadApp, leadMark, readLead, type Lead, type LeadAdapter, type LeadRecord } from "./lead.ts";
export { delegate, issueCredential, present } from "./identity-holder.ts";
export { MCP_LEGACY, MCP_MAX_BYTES, MCP_MAX_PAGES, MCP_MAX_TOOLS, MCP_MODERN, MCP_READ_MS, MCP_TOOL_NAME, MCP_WRITE_MS, McpClient, McpRefused, McpToolError, type McpOptions, type McpResult, type McpState, type McpTool } from "./mcp.ts";
export { listener, main, missingNeeds, mount, run, type AdapterModule, type Running } from "./server.ts";
export { DEV_DIR, DEV_KEYS_FILE, devEnv, devKeys, type DevKeys } from "./dev.ts";
export { demo } from "./demo.ts";
export { createCaller, payloadOf, type Answer, type CallOptions, type Caller, type CallerOptions } from "./caller.ts";
