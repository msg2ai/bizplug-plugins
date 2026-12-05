/**
 * Runs the Mindbody adapter on node:http: `npm start` at ADAPTER_BASE_URL, or `npm run dev` with MINDBODY_API_KEY set;
 * PORT (default 8787).
 */
import { main } from "../../../kit/src/index.ts";
import { mindbody } from "./app.ts";

if (import.meta.main) await main([mindbody]);
