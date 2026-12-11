// The whole adapter on your machine in one command, with the tests' stand-in for Mews: no Mews account, no BizPlug
// account, no database, no keys to make. It connects, lists the room types, reads a calendar and gets a signed quote
// with a booking link, each call signed the way BizPlug signs it. Nothing leaves this machine.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
//   npm run demo -- booking_url='https://hotel.example/book?in={check_in}&out={check_out}'   with a booking page of your own
import { demo } from "../../../kit/src/index.ts";
import { mews } from "../src/app.ts";
import { API, CLIENT_TOKEN, ENGINE, KEY, fakeMews } from "../test/helpers.ts";

// The stand-in answers at Mews's own address, whatever this shell has set.
process.env.MEWS_API_BASE = API;
process.env.MEWS_CLIENT_TOKEN = CLIENT_TOKEN;
await demo(mews, { fetch: fakeMews().fetch, fields: { access_token: KEY, booking_url: ENGINE }, book: "partner_link" });
