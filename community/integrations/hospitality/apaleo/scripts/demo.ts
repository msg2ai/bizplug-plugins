// The whole adapter on your machine in one command, with the tests' stand-in for Apaleo: no Apaleo account,
// no BizPlug account, no database, no keys to make. It connects, lists the room types, reads a calendar, gets a signed
// quote and the booking link to the business's page, each call signed the way BizPlug signs it.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
import { demo } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { FIELDS, fakeApaleo } from "../test/helpers.ts";

// The stand-in answers at the APIs' usual addresses, whatever this shell has set.
delete process.env.APALEO_API_BASE;
delete process.env.APALEO_IDENTITY_BASE;
await demo(adapter, { fetch: fakeApaleo().fetch, fields: FIELDS, book: "partner_link" });
