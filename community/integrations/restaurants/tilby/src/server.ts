/**
 * Runs both Tilby adapters on node:http, each under its own id: <ADAPTER_BASE_URL>/tilby (order/1) and
 * <ADAPTER_BASE_URL>/tilby-tables (table/1). `npm start`, or `npm run dev` with nothing to set; PORT (default 8787).
 * ADAPTERS=tilby runs one of them.
 */
import { main } from "../../../kit/src/index.ts";
import { tilby } from "./orders.ts";
import { tilbyTables } from "./tables.ts";

if (import.meta.main) await main([tilby, tilbyTables]);
