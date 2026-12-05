/**
 * Runs the Wild Apricot adapter on node:http at ADAPTER_BASE_URL. `npm start`, or `npm run dev` with nothing to set;
 * PORT (default 8787).
 */
import { main } from "../../../kit/src/index.ts";
import { wildapricot } from "./app.ts";

if (import.meta.main) await main([wildapricot]);
