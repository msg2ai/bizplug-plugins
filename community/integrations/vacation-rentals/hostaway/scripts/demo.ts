// The whole adapter on your machine in one command, with the tests' stand-in for Hostaway: no Hostaway account,
// no BizPlug account, no database, no keys to make. It connects, lists the listings, reads a calendar, gets a signed
// quote and the booking link to the business's page, each call signed the way BizPlug signs it.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
import { demo } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { ACCOUNT, BOOKING_URL, KEY, fakeHostaway } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.HOSTAWAY_API_BASE;
await demo(adapter, { fetch: fakeHostaway().fetch, fields: { account_id: ACCOUNT, api_key: KEY, booking_url: BOOKING_URL }, book: "partner_link" });
