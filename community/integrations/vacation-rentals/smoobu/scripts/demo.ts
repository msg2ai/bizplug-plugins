// The whole adapter on your machine in one command, with the tests' stand-in for Smoobu: no account anywhere,
// no database, no keys to make. It connects, lists the apartments, reads a calendar, gets a signed quote and sends a
// booking request, each call signed the way BizPlug signs it. Nothing leaves this machine.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
//   npm run demo -- booking_url=https://casa-azul.example/book    with a booking page: a booking link is offered too
import { demo } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { KEY, SECRET, fakeSmoobu } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.SMOOBU_API_BASE;
await demo(adapter, { fetch: fakeSmoobu().fetch, fields: { api_key: KEY, api_secret: SECRET }, book: "host_confirms" });
