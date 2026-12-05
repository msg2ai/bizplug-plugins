/**
 * Runs the Bókun adapter (activity/1, DRAFT) on node:http: `npm start`, or `npm run dev` with nothing to set; PORT
 * (default 8787). It answers under <ADAPTER_BASE_URL>/bokun when served with others (../../server.mts).
 */
import { main } from "../../../kit/src/index.ts";
import { bokun } from "./app.ts";

if (import.meta.main) await main([bokun]);
