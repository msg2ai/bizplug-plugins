/**
 * Every adapter in this folder in one process: one port, one pair of keys and one store between them. An adapter's
 * code sits in its industry's folder, <industry>/<id>; each answers under its own id, so one address serves them all:
 *
 *   under <ADAPTER_BASE_URL>/<id>, by contract:
 *   stay/1      /guesty, /hospitable, /lodgify, /smoobu, /beds24, /hostaway, /cloudbeds, /channex, /ownerrez, /hostfully, /apaleo, /mews, /direct-api
 *   order/1     /tilby, /shopify, /woocommerce, /foodics, /loyverse, /clover, /lightspeed-restaurant, /square, /bigcommerce, /odoo
 *   table/1     /tilby-tables, /resos
 *   appt/1      /calcom, /simplybook, /acuity, /calendly, /zoho-bookings, /hubspot-meetings, /mindbody, /zenoti, /boulevard, /vagaro, /nexhealth, /opendental, /dentally
 *   quote/1     /jobber, /servicem8
 *   activity/1  /bokun, /rezdy
 *   rental/1    /booqable, /checkfront
 *   track/1     /wildapricot, /airtable-members, /google-sheets-members, /pitchbook
 *   market/1    /kalshi
 *
 * Every contract but stay/1 is a DRAFT (kit/contracts/README.md). BizPlug calls stay/1, order/1 and appt/1 when a
 * business has connected an adapter (plug-in 0.100.0); the others can be connected, not called yet. `GET /` lists what runs.
 *
 *   node server.mts --dev      on http://127.0.0.1:8787, with nothing to set
 *   node server.mts            with the variables in kit/README.md (Deploy); ADAPTERS=lodgify,guesty runs fewer
 *
 * An adapter that needs settings of its own to start (Jobber: JOBBER_CLIENT_ID, JOBBER_CLIENT_SECRET and a durable
 * STORE_URL; Square: SQUARE_APPLICATION_ID, SQUARE_APPLICATION_SECRET and a durable STORE_URL; Google Sheets:
 * GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET; Open Dental: OPENDENTAL_DEVELOPER_KEY; Mindbody: MINDBODY_API_KEY; each README
 * names its own) is skipped with a log line when they are missing, so it never stops the others; named in ADAPTERS, a
 * missing setting stops the start instead (kit/src/server.ts: `needs`).
 *
 * An adapter alone, at the root of its own address, is `node <industry>/<id>/src/server.ts`.
 */
import { main } from "./kit/src/index.ts";
import { calcom } from "./appointments/calcom/src/app.ts";
import { wildapricot } from "./associations/wildapricot/src/app.ts";
import { jobber } from "./home-services/jobber/src/app.ts";
import { booqable } from "./rentals/booqable/src/rental.ts";
import { tilby } from "./restaurants/tilby/src/orders.ts";
import { tilbyTables } from "./restaurants/tilby/src/tables.ts";
import { shopify } from "./retail/shopify/src/orders.ts";
import { woocommerce } from "./retail/woocommerce/src/orders.ts";
import { bokun } from "./tours-activities/bokun/src/app.ts";
import { adapter as kalshi } from "./markets/kalshi/src/app.ts";
import { guesty } from "./vacation-rentals/guesty/src/app.ts";
import { hospitable } from "./vacation-rentals/hospitable/src/app.ts";
import { lodgify } from "./vacation-rentals/lodgify/src/app.ts";
import { adapter as smoobu } from "./vacation-rentals/smoobu/src/app.ts";
import { adapter as beds24 } from "./vacation-rentals/beds24/src/app.ts";
import { adapter as hostaway } from "./vacation-rentals/hostaway/src/app.ts";
import { cloudbeds } from "./hospitality/cloudbeds/src/app.ts";
import { channex } from "./hospitality/channex/src/app.ts";
import { adapter as ownerrez } from "./vacation-rentals/ownerrez/src/app.ts";
import { adapter as hostfully } from "./vacation-rentals/hostfully/src/app.ts";
import { adapter as apaleo } from "./hospitality/apaleo/src/app.ts";
import { mews } from "./hospitality/mews/src/app.ts";
import { adapter as directApi } from "./vacation-rentals/direct-api/src/app.ts";
import { foodics } from "./restaurants/foodics/src/orders.ts";
import { adapter as loyverse } from "./restaurants/loyverse/src/app.ts";
import { adapter as clover } from "./restaurants/clover/src/app.ts";
import { adapter as lightspeedRestaurant } from "./restaurants/lightspeed-restaurant/src/app.ts";
import { adapter as square } from "./restaurants/square/src/app.ts";
import { bigcommerce } from "./retail/bigcommerce/src/orders.ts";
import { odoo } from "./retail/odoo/src/orders.ts";
import { adapter as resos } from "./restaurants/resos/src/app.ts";
import { simplybook } from "./appointments/simplybook/src/app.ts";
import { acuity } from "./appointments/acuity/src/app.ts";
import { calendly } from "./appointments/calendly/src/app.ts";
import { zohoBookings } from "./appointments/zoho-bookings/src/app.ts";
import { hubspotMeetings } from "./appointments/hubspot-meetings/src/app.ts";
import { mindbody } from "./wellness/mindbody/src/app.ts";
import { zenoti } from "./wellness/zenoti/src/app.ts";
import { boulevard } from "./wellness/boulevard/src/app.ts";
import { vagaro } from "./wellness/vagaro/src/app.ts";
import { nexhealth } from "./dental/nexhealth/src/app.ts";
import { opendental } from "./dental/opendental/src/app.ts";
import { dentally } from "./dental/dentally/src/app.ts";
import { adapter as servicem8 } from "./home-services/servicem8/src/app.ts";
import { adapter as rezdy } from "./tours-activities/rezdy/src/app.ts";
import { checkfront } from "./rentals/checkfront/src/app.ts";
import { airtable as airtableMembers } from "./associations/airtable-members/src/app.ts";
import { googleSheets as googleSheetsMembers } from "./associations/google-sheets-members/src/app.ts";
import { adapter as pitchbook } from "./startup-ecosystem/pitchbook/src/app.ts";

await main([
  guesty,
  hospitable,
  lodgify,
  smoobu,
  beds24,
  hostaway,
  cloudbeds,
  channex,
  ownerrez,
  hostfully,
  apaleo,
  mews,
  directApi,
  tilby,
  tilbyTables,
  shopify,
  woocommerce,
  foodics,
  loyverse,
  clover,
  lightspeedRestaurant,
  square,
  bigcommerce,
  odoo,
  resos,
  kalshi,
  calcom,
  simplybook,
  acuity,
  calendly,
  zohoBookings,
  hubspotMeetings,
  mindbody,
  zenoti,
  boulevard,
  vagaro,
  nexhealth,
  opendental,
  dentally,
  jobber,
  servicem8,
  bokun,
  rezdy,
  booqable,
  checkfront,
  wildapricot,
  airtableMembers,
  googleSheetsMembers,
  pitchbook,
]);
