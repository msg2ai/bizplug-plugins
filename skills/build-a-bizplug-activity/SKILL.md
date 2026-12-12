---
name: build-a-bizplug-activity
description: Build an activity for a BizPlug plug-in's card in ChatGPT and Claude (a poll, a scored check, a clip player, a timed build or the like) as an open-source folder in the bizplug-plugins repository. Use when someone wants customers to do something in the card beyond reading and asking, or asks to add, change or check a BizPlug activity. Writes activity.json and sample.json (and screen.js only when no ready-made screen fits), tries it in the local playground, runs the checker and takes the pictures. Opens a pull request only when asked.
---

# Build a BizPlug activity

An activity is a folder of plain files that names capabilities BizPlug runs (tally, score, media, job, share, handoff). It brings no server code. The full guide is `ACTIVITIES.md` in the repository (https://github.com/msg2ai/bizplug-plugins); read it first, then the example closest to what the person wants.

## Rules

- **No code where a ready-made screen fits.** Use `choices`, `bars`, `questions`, `score`, `player`, `form`, `steps-timer` and `note` first. Write a `custom` screen only for what they cannot show.
- **A game is its own work.** A game is one screen of kind `game` and a `game.js` (ACTIVITIES.md, A game): no tools, no data files, an empty `walk`. Give it its own name, characters, look and levels; never a copy of an existing game, even renamed. Start from `activities/firefly-maze`, `activities/cargo-drop` or `activities/comet-watch`.
- **Never invent.** Sample data is made up and says so (a made-up business name). Nothing in `sample.json` is a real person or a real business's private data.
- **Nothing is sent without a yes.** Only `handoff.send` sends a person's details, and the card shows them first.
- **No sensitive inputs.** No passwords, card, bank or ID numbers.
- **Sound and video only on a tap.**
- **Stay in your folder.** Add only `community/activities/<id>/`. Do not change the kit or other folders.
- **Ask before a pull request.** It makes the work public.

## Steps

1. **Understand the job.** Ask what the customer does and what they get, in one sentence each. Pick the closest example: `activities/quick-poll` (count choices), `activities/readiness-check` (score), `activities/watch-and-listen` (clips), `activities/build-mine` (a background job).
2. **Copy the template.** `cp -R activities/_template community/activities/<id>` and set `id` to the folder's name.
3. **Write the data files.** What does the business fill in? Keep it to a few columns, each with a plain label and an example.
4. **Write the tools.** One capability and operation each, at most 4. The `does` sentence is what the assistant chooses by: say what the tool returns or does, in 20 to 200 characters.
5. **Write the screens.** At most 6. Set `start` and `cover` (the screen the pictures show).
6. **Write `sample.json`.** Made-up rows for each data file and a `walk` with every tool, in the order a customer would use them.
7. **Try it.** `npx tsx activities/play.ts community/activities/<id>` and click through every screen. For a job with your own address: `--webhook https://...`.
8. **Check and take the pictures.** `npx tsx activities/preview.ts community/activities/<id>`, then `npx tsx activities/check-activity.ts community/activities/<id>`. Fix what it reports and look at both pictures yourself.
9. **Hand over.** Tell the person what the activity does, show the pictures and paste the check's output. Open a pull request only if they ask.
