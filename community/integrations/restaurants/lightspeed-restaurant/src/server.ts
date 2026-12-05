/** Runs the adapter on node:http. `npm start`, or `npm run dev` with LIGHTSPEED_RESTAURANT_CLIENT_ID and _SECRET set (README: Deploy); PORT (default 8787). */
import { main } from "../../../kit/src/index.ts";
import { adapter } from "./app.ts";

if (import.meta.main) await main([adapter]);
