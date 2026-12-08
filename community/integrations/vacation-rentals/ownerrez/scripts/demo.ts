// The whole adapter on your machine in one command, with the tests' stand-in for OwnerRez: no OwnerRez account,
// no BizPlug account, no database, no keys to make. It connects, lists the properties, reads a calendar, gets a
// signed quote and the booking link to the business's page, each call signed the way BizPlug signs it.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
import { demo } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { BOOKING_URL, EMAIL, TOKEN, fakeOwnerRez } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.OWNERREZ_API_BASE;
await demo(adapter, { fetch: fakeOwnerRez().fetch, fields: { email: EMAIL, token: TOKEN, booking_url: BOOKING_URL }, book: "partner_link" });
