# Activities

Things a customer does in a BizPlug card: a poll, a check with a score, a clip to watch, a build against the clock. How they work and how to build one: [ACTIVITIES.md](../ACTIVITIES.md).

```
npx tsx activities/play.ts activities/quick-poll          # try one at http://localhost:4173
npx tsx activities/play.ts activities/build-mine --live   # reads a real website
npx tsx activities/check-activity.ts activities/quick-poll
```

Start your own from [\_template/](_template/), in `community/activities/<id>/`.
