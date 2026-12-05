/**
 * Runs the BigCommerce adapter on node:http, at the root of its own address. `npm start`, or `npm run dev` with
 * nothing to set; PORT (default 8787). To serve it beside the other adapters, see ../../../server.mts.
 */
import { main } from "../../../kit/src/index.ts";
import { bigcommerce } from "./orders.ts";

if (import.meta.main) await main([bigcommerce]);
