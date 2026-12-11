// The whole adapter on your machine in one command, with the tests' stand-in for a host's booking system (made-up
// homes and prices): no account, no database, no keys to make. It connects, lists the homes, reads a calendar and
// gets a signed quote, each call signed the way BizPlug signs it. Nothing leaves this machine.
//   npm run demo              plays and exits
//   npm run demo -- --keep    then keeps serving on 127.0.0.1
import { demo } from "../../../kit/src/index.ts";
import { adapter } from "../src/app.ts";
import { API, KEY, fakeHost } from "../test/helpers.ts";

await demo(adapter, { fetch: fakeHost().fetch, fields: { api_base: API, api_key: KEY }, book: "partner_link" });
