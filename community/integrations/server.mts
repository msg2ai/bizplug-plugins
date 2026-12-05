/**
 * Every adapter in this folder in one process: one port, one pair of keys and one store between them. An adapter's
 * code sits in its industry's folder, <industry>/<id>; each answers under its own id, so one address serves them all:
 *
 *   <ADAPTER_BASE_URL>/guesty   <ADAPTER_BASE_URL>/hospitable   <ADAPTER_BASE_URL>/lodgify
 *
 *   node server.mts --dev      on http://127.0.0.1:8787, with nothing to set
 *   node server.mts            with the variables in kit/README.md (Deploy); ADAPTERS=lodgify,guesty runs fewer
 *
 * An adapter alone, at the root of its own address, is `node <industry>/<id>/src/server.ts`.
 */
import { main } from "./kit/src/index.ts";
import { guesty } from "./vacation-rentals/guesty/src/app.ts";
import { hospitable } from "./vacation-rentals/hospitable/src/app.ts";
import { lodgify } from "./vacation-rentals/lodgify/src/app.ts";

await main([guesty, hospitable, lodgify]);
