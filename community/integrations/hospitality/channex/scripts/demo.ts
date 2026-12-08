// The whole adapter on your machine in one command, with the tests' stand-in for Channex: no Channex account, no
// BizPlug account, no database, no keys to make. It connects, lists the room types, reads a calendar and gets a
// signed quote with a booking link, each call signed the way BizPlug signs it. Nothing leaves this machine.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
import { demo } from "../../../kit/src/index.ts";
import { channex } from "../src/app.ts";
import { API, BOOKING_PAGE, KEY, fakeChannex } from "../test/helpers.ts";

// The stand-in answers at Channex's own address, whatever this shell has set.
process.env.CHANNEX_API_BASE = API;
await demo(channex, { fetch: fakeChannex().fetch, fields: { api_key: KEY, booking_url: BOOKING_PAGE, totals: "nightly_rates" }, book: "partner_link" });
