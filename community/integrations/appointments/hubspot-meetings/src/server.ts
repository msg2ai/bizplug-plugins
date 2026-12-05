/**
 * Runs the HubSpot Meetings adapter on node:http: `npm start` at ADAPTER_BASE_URL, or `npm run dev` with nothing to
 * set; PORT (default 8787). With the other adapters in one process: ../../server.mts.
 */
import { main } from "../../../kit/src/index.ts";
import { hubspotMeetings } from "./app.ts";

if (import.meta.main) await main([hubspotMeetings]);
