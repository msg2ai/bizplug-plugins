/**
 * Every adapter in this folder in one process: one port, one pair of keys and one store between them. An adapter's
 * code sits in its industry's folder, <industry>/<id>; each answers under its own id, so one address serves them all:
 *
 *   <ADAPTER_BASE_URL>/guesty   <ADAPTER_BASE_URL>/hospitable   <ADAPTER_BASE_URL>/lodgify          stay/1
 *   <ADAPTER_BASE_URL>/tilby    <ADAPTER_BASE_URL>/tilby-tables                                     order/1, table/1
 *   <ADAPTER_BASE_URL>/shopify  <ADAPTER_BASE_URL>/woocommerce                                      order/1
 *   <ADAPTER_BASE_URL>/calcom                                                                       appt/1
 *   <ADAPTER_BASE_URL>/jobber                                                                       quote/1
 *   <ADAPTER_BASE_URL>/bokun                                                                        activity/1
 *   <ADAPTER_BASE_URL>/booqable                                                                     rental/1
 *   <ADAPTER_BASE_URL>/wildapricot                                                                  track/1
 *
 * Every contract but stay/1 is a DRAFT (kit/contracts/README.md), not called by BizPlug yet. `GET /` lists what runs.
 *
 *   node server.mts --dev      on http://127.0.0.1:8787, with nothing to set
 *   node server.mts            with the variables in kit/README.md (Deploy); ADAPTERS=lodgify,guesty runs fewer
 *
 * An adapter that needs settings of its own to start (Jobber: JOBBER_CLIENT_ID, JOBBER_CLIENT_SECRET and a durable
 * STORE_URL) is skipped with a log line when they are missing, so it never stops the others; named in ADAPTERS, a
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
import { guesty } from "./vacation-rentals/guesty/src/app.ts";
import { hospitable } from "./vacation-rentals/hospitable/src/app.ts";
import { lodgify } from "./vacation-rentals/lodgify/src/app.ts";

await main([guesty, hospitable, lodgify, tilby, tilbyTables, shopify, woocommerce, calcom, jobber, bokun, booqable, wildapricot]);
