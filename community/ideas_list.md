# Ideas for activities: add-ons for BizPlug plug-ins

Ideas for new **activities**, the add-ons a customer uses inside a plug-in's card in ChatGPT and Claude, beyond reading and asking. Each one is described as an add-on a business could turn on in its plug-in, with the kit capabilities it would use. [ACTIVITIES.md](../ACTIVITIES.md) explains what an activity is and how to build one.

**Status: these are ideas.** None of them is built yet, and none is offered on BizPlug's hosted plug-ins. Capabilities marked *proposed* are not in this kit yet. If you want to build one, open an issue or a pull request and say which; you can try any of them on your own computer with the kit's playground (`activities/play.ts`).

## What the kit has today

| Capability | What it does                                                                       |
| ---------- | ---------------------------------------------------------------------------------- |
| `data`     | The rows of one of the activity's data files, as the business filled them in.     |
| `tally`    | Counts choices: one per chat session, totals on request.                           |
| `score`    | Adds answers up by weight: a score from 0 to 100, its band and the weakest points. |
| `media`    | The business's own clips: video, audio or a YouTube address, with chapters.        |
| `job`      | A background task with named steps and a status the card follows.                  |
| `share`    | A page for one result, to pass on. Not indexed, gone after 7 days.                 |
| `handoff`  | Sends a result to the business, once the person has seen it and said yes.          |

Two capabilities are *proposed* for BizPlug's own activities first: `mail` (email the person their own result, after they have seen it and pressed Send) and `claim` (keep a result for a few days under a one-time code the person enters somewhere else, signed in). The ideas that need them say so.

---

## 1. Visible to AI: how well an assistant can read your website

**What a customer does.** Gives their website's address and watches a short check run: can an AI assistant find the business's name, address, contact details, opening hours, prices, services and answers to common questions on the home page? They get a score out of 100, what is missing, and where to start.

**Who it suits.** Agencies, web designers, consultants, chambers and anyone who helps small businesses online: a plug-in offers it to its own visitors.

**How to build it.** A `job` with the page-reader runner ([page-reader.ts](../activities/page-reader.ts) already reads one home page and says where each fact came from), then a `score` over what it found, with bands such as *Hard to find*, *On the way* and *Easy to find*. `share` for a page to pass on, `handoff` to send the result to the business that offers the check, and the *proposed* `mail` to email the person their result.

**Good to know.** It reads one public page, once, and only where the site's robots.txt allows it. It judges what the page states, never the business itself.

## 2. Build-and-claim for members of a chamber or association

**What a customer does.** A member of a chamber or association, in the chamber's own plug-in, gives their website and sees a preview of their own plug-in card in seconds. They get a one-time code, sign in where the chamber's members sign up, and their own plug-in starts from the preview.

**Who it suits.** Chambers of commerce, business associations, startup hubs and franchise networks that want many members to have a plug-in.

**How to build it.** The same steps as [Build mine](../activities/build-mine/) (`job` with the page-reader, a `custom` preview screen), then the *proposed* `claim` for the code. The chamber's member list (`data`) can say who may use it.

## 3. Right for me: a finder

**What a customer does.** Answers four to eight short questions (who it is for, budget band, when, what matters most) and gets the option that fits best, from the business's own list, with why it fits. One tap sends the answers to the business.

**Who it suits.** Hotels (which room), gyms and studios (which membership), software (which plan), agencies and clinics (which service), tour operators (which trip).

**How to build it.** `score` with the business's questions and weights, and bands that each name one of the business's own options (`data`). `handoff` sends the answers and the result, after the person said yes. A `custom` screen can show the chosen option with its picture.

**Good to know.** The result only points to options the business published, with the prices it published. It never makes up a price or a promise.

## 4. Saved checklist

**What a customer does.** Ticks off a list of steps (first visit, moving in, getting ready for an event, getting a plug-in live) and finds their ticks again the next time, with how much is left.

**Who it suits.** Clinics (before your first appointment), property managers (move-in), event organisers (before the day), schools and clubs (joining), and any business with an onboarding.

**How to build it.** [Step by step](../activities/step-by-step/) already lists steps with links and minutes, and keeps the ticks in the card. A saved list needs the ticks kept per person: with the *proposed* `claim`, a code links the list to someone who signs in; without it, `handoff` can send the business where the person stopped.

## 5. Check with the business's own system

**What a customer does.** Asks for something only the business's own system knows, and watches it happen step by step: the status of a repair, a trip built from their dates, a quote from the business's own price rules, a listing checked against a standard.

**Who it suits.** Repair shops, travel agencies and tour operators, installers, property managers, and any business with its own booking or tracking system.

**How to build it.** A `job` with the `webhook` runner: BizPlug posts `{ activity, job, input }` to an https address the business sets, and what that address answers is the result. The card follows the job's named steps, and `share` or `handoff` take it further.

**Good to know.** The `webhook` runner is in the kit and the playground (`--webhook <https address>`), but does not run on hosted plug-ins yet.

## 6. A short course

**What a customer does.** Watches a few short clips, ticks the steps that go with them, and takes a short quiz at the end, with a score and a page to share.

**Who it suits.** Clinics and wellness studios (aftercare, exercises), chambers and associations (member training), software (getting started), schools and clubs, and anyone who teaches.

**How to build it.** [Watch and listen](../activities/watch-and-listen/) (`media`) for the clips, [Step by step](../activities/step-by-step/) (`data`) for the steps, and [Readiness check](../activities/readiness-check/) (`score`) for the quiz, in one activity or as three that follow each other, with `share` for the result.

## 7. Tell me when: a waitlist

**What a customer does.** For something sold out or not open yet (an event, a class, a date, a product), leaves their email and gets a confirmation, with a code they can use later to see where they are.

**Who it suits.** Event organisers, venues, restaurants, studios, shops with limited stock, and anyone who launches something.

**How to build it.** `handoff` sends the request to the business, after the person said yes. The *proposed* `mail` sends the person a confirmation, and the *proposed* `claim` gives them a code. `tally` can show how many are waiting, without names.

**Good to know.** It never promises a place. The business confirms, as with every request a plug-in sends.

## 8. Results for the business

Not an add-on a customer sees, but one that makes every other add-on more useful: the business sees what its activities collected. Poll totals over time, the spread of scores from a check, which steps people stop at, how many builds became codes and how many codes became sign-ups. It belongs with the rest of a plug-in's numbers, where the business already looks. Activities already keep totals (`tally`) and results (`score`, `job`), so it needs no new capability.

---

## Pieces that would open up more ideas

- **The `webhook` runner on hosted plug-ins**, so idea 5, and activities others build, can run for real businesses.
- **Turning activities on and filling them in from the client portal**, not only in a profile file.
- **Activities in the card's languages**, like the rest of the card.
- **A rule for contributed screens.** An activity's own `screen.js` is code that runs in the card. BizPlug's own activities use it; activities from others would need ready-made screens only, or a safe way to run their own.

Want to take one on? Open an issue that names the idea, or a pull request with your activity in `community/activities/<id>/` (see [ACTIVITIES.md](../ACTIVITIES.md)). Everything here is published under the repository's [MIT License](https://github.com/msg2ai/bizplug-plugins/blob/main/LICENSE).
