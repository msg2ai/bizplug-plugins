// The whole adapter on your machine in one command, with the tests' stand-in for Cloudbeds: no Cloudbeds account,
// no BizPlug account, no database, no keys to make. It connects, lists the room types, reads a calendar and gets a
// signed quote with a booking link, each call signed the way BizPlug signs it. Nothing leaves this machine.
//   npm run demo                                                  plays and exits
//   npm run demo -- --keep                                        then keeps serving on 127.0.0.1
//   npm run demo -- booking_url='https://hotel.example/book?in={check_in}&out={check_out}'   with a booking page of your own
import { demo } from "../../../kit/src/index.ts";
import { cloudbeds } from "../src/app.ts";
import { API, KEY, fakeCloudbeds } from "../test/helpers.ts";

// The stand-in answers at Cloudbeds' own address, whatever this shell has set.
process.env.CLOUDBEDS_API_BASE = API;
await demo(cloudbeds, { fetch: fakeCloudbeds().fetch, fields: { api_key: KEY }, book: "partner_link" });
