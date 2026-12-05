/**
 * Runs the Booqable adapter on node:http, at the root of ADAPTER_BASE_URL. `npm start`, or `npm run dev` with nothing
 * to set; PORT (default 8787). With the other adapters in one process: ../../server.mts (README: Deploy).
 */
import { main } from "../../../kit/src/index.ts";
import { booqable } from "./rental.ts";

if (import.meta.main) await main([booqable]);
