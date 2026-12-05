/**
 * Runs the Open Dental adapter on node:http: `npm start` at ADAPTER_BASE_URL, or `npm run dev` with
 * OPENDENTAL_DEVELOPER_KEY set; PORT (default 8787). With the other adapters in one process: ../../server.mts.
 */
import { main } from "../../../kit/src/index.ts";
import { opendental } from "./app.ts";

if (import.meta.main) await main([opendental]);
