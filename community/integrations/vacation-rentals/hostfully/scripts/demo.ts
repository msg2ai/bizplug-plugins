// The whole adapter on your machine in one command, with the tests' stand-in for Hostfully: no account anywhere,
// no database, no keys to make. It connects, lists the properties, reads a calendar, gets a signed quote and sends a
// booking request, each call signed the way BizPlug signs it. Nothing leaves this machine.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
//   npm run demo -- booking_url=https://casa-azul.example/book    with a booking page: a booking link is offered too
import { demo } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { AGENCY, KEY, fakePms } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.HOSTFULLY_API_BASE;
await demo(adapter, { fetch: fakePms().fetch, fields: { agency_uid: AGENCY, api_key: KEY }, book: "host_confirms" });
