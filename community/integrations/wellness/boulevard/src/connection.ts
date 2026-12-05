/**
 * Connecting a Boulevard business (`connect.kind: "fields"`, stay/1 §10). The business installs a Boulevard app made
 * for it (Developer Portal: Manage Apps; a machine-to-machine app, `token_distribution: "offline"`, with the scopes
 * in the README) and gives its business id and that app's OAuth client id and secret. The adapter mints a Client API
 * token with them (which only works once the app is installed on the business), reads the business and its
 * locations, and seals everything into the connection token. Nothing is kept here: the token is the connection.
 */
import { AdapterError, bad, type FetchLike } from "../../../kit/src/index.ts";
import { BlvdError, BoulevardClient, type BlvdBusiness, type BlvdLocation, type Credentials, type Tokens } from "./boulevard.ts";
import { https, ID } from "./services.ts";

export type Connection = Credentials & {
  /** The one location this connection books at (`urn:blvd:Location:<uuid>`). */
  locationId: string;
  name: string;
  /** The location's IANA time zone (`Location.tz`). */
  timeZone: string;
  /** The currency the business's prices are in, when it said: Boulevard's `Money` is minor units of a currency it does not name. */
  currency?: string;
  /** The business's own booking page, for services that need a card: its `customBookingUrl`, or the one it gave. */
  bookingUrl?: string;
};

const text = (f: Record<string, unknown>, k: string) => (typeof f[k] === "string" ? (f[k] as string).trim() : "");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Boulevard's client secret is Base64 (Client Credentials M2M: "Your client secret, Base64-encoded"). */
const SECRET = /^[A-Za-z0-9+/_=.-]{16,512}$/;
/** Boulevard serves businesses in the United States and Canada (README: limits); prices are in their dollars. */
const CURRENCIES = new Set(["USD", "CAD"]);

/** A location id as Boulevard writes it in the 2026-06 APIs: `urn:blvd:Location:<uuid>`; a bare uuid is accepted. */
export const locationUrn = (v: string) => (UUID.test(v) ? `urn:blvd:Location:${v.toLowerCase()}` : v);

/** The fields of POST /v1/connect, checked, and the business and location they open. */
export async function connectBusiness(body: Record<string, unknown>, host: string, fetchImpl: FetchLike, now: () => number, tokens?: Tokens): Promise<{ conn: Connection; business: BlvdBusiness; location: BlvdLocation }> {
  const f = body.fields as Record<string, unknown> | undefined;
  if (!f || typeof f !== "object" || Array.isArray(f)) throw bad("fields is required.");
  const businessId = text(f, "business_id");
  if (!UUID.test(businessId)) throw bad("business_id is your Boulevard business id, a UUID (Developer Portal, or your Boulevard contact).");
  const clientId = text(f, "client_id");
  if (!UUID.test(clientId)) throw bad("client_id is your Boulevard app's OAuth client id, a UUID (Developer Portal: OAuth Credentials).");
  const clientSecret = text(f, "client_secret");
  if (!SECRET.test(clientSecret)) throw bad("client_secret is your Boulevard app's OAuth client secret, as the Developer Portal shows it.");
  const wantedLocation = text(f, "location_id");
  if (wantedLocation && !ID.test(locationUrn(wantedLocation))) throw bad("location_id must be a Boulevard location id.");
  const currency = text(f, "currency").toUpperCase();
  if (currency && !CURRENCIES.has(currency)) throw bad("currency must be USD or CAD: the currency your Boulevard prices are in.");
  const givenUrl = text(f, "booking_url");
  if (givenUrl && !https(givenUrl)) throw bad("booking_url must be an https address.");

  const client = new BoulevardClient(host, { businessId, clientId, clientSecret }, fetchImpl, now, tokens);
  let business: BlvdBusiness;
  try {
    business = await client.business();
  } catch (e) {
    if (e instanceof AdapterError && e.code === "unauthorized") throw bad("Boulevard refused these credentials, or the app is not installed on this business.");
    if (e instanceof BlvdError) throw bad(`Boulevard did not answer for this business (${e.code}).`);
    throw e;
  }
  const locations = (business.locations?.edges ?? []).map((e) => e?.node).filter((l): l is BlvdLocation => Boolean(l && typeof l.id === "string" && typeof l.tz === "string"));
  let location: BlvdLocation | undefined;
  if (wantedLocation) {
    location = locations.find((l) => l.id === locationUrn(wantedLocation));
    if (!location) throw bad("location_id is not a location of this Boulevard business.");
  } else if (locations.length === 1) {
    location = locations[0];
  } else {
    throw bad(locations.length ? `This business has ${locations.length} locations: give location_id, one connection per location.` : "This Boulevard business has no location.");
  }
  if (!ID.test(location.id)) throw bad("This location's id cannot be used here.");
  const bookingUrl = https(givenUrl) ?? https(business.customBookingUrl) ?? undefined;
  return {
    conn: {
      businessId,
      clientId,
      clientSecret,
      locationId: location.id,
      name: (location.name || business.name || "Boulevard").slice(0, 80),
      timeZone: location.tz,
      ...(currency ? { currency } : {}),
      ...(bookingUrl ? { bookingUrl } : {}),
    },
    business,
    location,
  };
}
