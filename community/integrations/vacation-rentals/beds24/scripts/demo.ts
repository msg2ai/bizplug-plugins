// The whole adapter on your machine in one command, with the tests' stand-in for Beds24: no Beds24 account, no
// BizPlug account, no database, no keys to make. It connects with an invite code, lists the rooms, reads a calendar,
// gets a signed quote and sends a booking request, each call signed the way BizPlug signs it. Nothing leaves this machine.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
//   npm run demo -- booking_url='https://casa-azul.example/book?in={check_in}'     with a booking page: a link too
import { demo } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { CODE, fakeBeds24 } from "../test/helpers.ts";

// The stand-in answers at the API's usual address, whatever this shell has set.
delete process.env.BEDS24_API_BASE;
await demo(adapter, { fetch: fakeBeds24().fetch, fields: { invite_code: CODE }, book: "host_confirms" });
