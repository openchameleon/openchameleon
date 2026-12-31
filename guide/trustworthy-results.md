# Results you can trust

> **Purpose:** what to check before you believe the result of an experiment, for somebody who runs their first ones and has no
> statistics background.
> **Scope:** what can make a result wrong, how to see it and what to do. The library puts users in arms and tells you who is in
> which; it does **no statistics**, keeps no counts and has no dashboard. Everything below that counts or compares happens in your
> analytics or your own code.
> **Status:** living. Each figure says where it comes from: **measured** (we ran it: the library's own assignment, built from
> this repository, or a simulation described beside it) or **derived** (calculated from the formula shown).

## Table of contents

- [Before you believe a result](#before-you-believe-a-result)
- [Check the split first](#check-the-split-first)
- [Changing the split of a live experiment](#changing-the-split-of-a-live-experiment)
- [Repeats, lost events and payload changes](#repeats-lost-events-and-payload-changes)
- [Several experiments at once](#several-experiments-at-once)
- [Who is counted](#who-is-counted)
- [The minutes around a change](#the-minutes-around-a-change)
- [When to stop](#when-to-stop)

## Before you believe a result

`onExposure` is called when a user is put in a variation and shown it, so the team can send it to its analytics. What the library
knows is narrower than "shown": it put the id in an arm and handed your code the payload. Whether the user's screen showed it is
up to your code.

```text
 getVariation(id) ──► onExposure ──► your analytics ──► joined with what users did ──► the result
        │                  │                │                        │
     who is counted     lost events      repeats               split check, length
```

1. Did you fix the length before you started, and has it passed? ([When to stop](#when-to-stop))
2. Do the arms hold the number of users the split says? ([Check the split first](#check-the-split-first))
3. Do you count users, not events? ([Repeats](#repeats-lost-events-and-payload-changes))
4. Are bots and staff left out in the same way in every arm? ([Who is counted](#who-is-counted))
5. Did anything change while it ran? ([The minutes around a change](#the-minutes-around-a-change))

## Check the split first

**What goes wrong.** You asked for 50/50 and got something else, by more than chance explains. That is called a **sample ratio
mismatch**. It means users are missing from one arm, and the missing ones are rarely a random sample: often they are the ones
with a slow phone or a crash. Then the two arms no longer hold the same kind of people, and the comparison means nothing.

**How to see it.** Count the **unique users** exposed in each arm. Compare with the split using a chi-square: for each arm, take
the difference between the count and the expected count, square it, divide by the expected count, and add up the arms.

```text
 chi-square = sum over arms of (observed - expected)² / expected        expected = all users × the arm's share
```

A healthy experiment gives a small number. **Treat more than 10.83 as a mismatch** when there are two arms.

Where 10.83 comes from (derived): with two arms the chi-square is the square of a normally distributed score, and a score is
further than 3.2905 from zero one time in 1,000; 3.2905² = 10.83. So a healthy experiment raises a false alarm one time in
1,000. For the same one in 1,000 use 13.82 with three arms and 16.27 with four.

**A split that passes and one that fails** (measured: ids `user-1` to `user-10000` through the library's assignment, seed
2903771455, 50/50; in the second line we threw away the event of each `slideshow` user whose number ends in 00 to 05, as a page
that crashes for 6 users in 100 would):

```text
              control   slideshow   expected each   chi-square                        verdict
 healthy        5,029       4,971           5,000   (29² + 29²)/5,000     =  0.34     passes
 events lost    5,029       4,669           4,849   (180² + 180²)/4,849   = 13.36     fails
```

A pass is not proof. Over the seeds 0 to 1,999 with 10,000 users each, that same loss went over 10.83 in 802 runs, 40 in 100,
and the healthy split did so in 3, where about 2 are expected (measured). A small loss needs many users to show.

**The query** reads a table `exposures(instance, experiment, variation, unit_id)` that holds the events you sent
([one to copy](send-exposures.md#to-a-table)). Run on SQLite with the failing counts above, it returns 13.36:

```sql
WITH asked(variation, share) AS (VALUES ('control', 0.5), ('slideshow', 0.5)),
seen AS (
  SELECT variation, COUNT(DISTINCT unit_id) AS users
  FROM exposures
  WHERE instance = 'paywall' AND experiment = 'paywall-2026'
  GROUP BY variation
),
total AS (SELECT SUM(users) AS users FROM seen)
SELECT SUM(
  (COALESCE(seen.users, 0) - total.users * asked.share) *
  (COALESCE(seen.users, 0) - total.users * asked.share) /
  (total.users * asked.share)
) AS chi_square
FROM asked
CROSS JOIN total
LEFT JOIN seen ON seen.variation = asked.variation
```

Leave an arm with a share of 0 out of the list. Check after the first day, so a broken experiment does not run for weeks, and
again at the end.

**Usual causes.**

- Your code sends the event, calls `getVariation`, or calls the `record()` of a peek at a later point in one arm than in the other.
- Your code peeks, and records in one arm and not in another: the users it skips are missing from that arm alone.
- One arm crashes, redirects or loads so slowly that users leave before the event is sent.
- A queue of yours drops events, or `onExposure` throws (look for `ON_EXPOSURE_FAILED` in the log).
- A cache or a CDN serves one arm's page to people for whom `getVariation` was never called.
- A filter removes users by something the variation changes, such as "has clicked".
- The query joins exposures to outcomes and keeps only users who have both. Start from the exposures.

**What to do.** Do not read the result. Find the cause and fix it, then start a new experiment: it draws a new seed, so the arms
are filled afresh.

## Changing the split of a live experiment

**What goes wrong.** You start at 90/10 to be careful, then want 50/50. `updateExperiment` refuses with `LIVE_CHANGE_REFUSED`,
and so does `openchameleon update`. Only a draft that has never been live, and was not created with `continueFrom`, may change its
split or its arms: moving the line between arms moves users, whose earlier visits were in the other arm. Payloads and labels
may still change. `continueFrom` does not help, because it copies the split.

**What to do.** Run a small first experiment, then create a new one with the full split and
[swap](../packages/openchameleon/README.md#manage-experiments) it in:

```text
 paywall-ramp   90 / 10    a few days: does anything break?
      │ swap (one write)
      ▼
 paywall-2026   50 / 50    a new seed: everyone is drawn again. This is the one you analyze.
```

```sh
npx openchameleon swap paywall paywall-ramp paywall-2026 --env production --operator alice
```

**What it does to users who were in the first** (measured: 10,000 ids, seed 17 at 90/10, then seed 2903771455 at 50/50):

| In the first experiment | Users | Then in `control` | Then in `slideshow` |
| ----------------------- | ----: | ----------------: | ------------------: |
| `control`               | 8,969 |             4,499 |               4,470 |
| `slideshow`             | 1,031 |               530 |                 501 |

About half of those who had the new page lose it. Decide beforehand whether that is acceptable. Do not add the two experiments'
numbers together. If the earlier experience could change how somebody behaves now, leave everyone who was in the first out of the
second's analysis: their arm in the second does not depend on it, so the split stays even, but you then measure newer users only.

**If nobody may be redrawn,** keep the split at 50/50 and raise, in your own code, the share of users you ask the experiment
about. Users already in stay in their arm, and new ones join both arms evenly. Use a hash of your own, never the arm:

```ts
import { createHash } from 'node:crypto'
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'classic', trialDays: 7 },
})

const RAMP_PERCENT = 10 // raise it to 50, then 100; never lower it

function inRamp(id: string): boolean {
  const hash = createHash('sha256').update(`paywall-ramp:${id}`).digest()
  return hash.readUInt32BE(0) % 100 < RAMP_PERCENT
}

export const paywallFor = (id: string) =>
  inRamp(id) ? paywall.getVariation(id).data : paywall.default
```

Of 10,000 ids, 1,005 are in at 10, 5,002 at 50 and all at 100, and each id in at 10 is still in at 50 (measured). The number
ships with your code, so it changes with a deploy.

## Repeats, lost events and payload changes

**What goes wrong.** An id put in an arm records one exposure, unless the code asked to look first; then the exposure is recorded by the function, or sent from the data, that came with the answer.
(That is `record()` and `exposure` of [`peekVariation`](usage.md#look-now-record-later).) `onExposure` is called for every `getVariation` that puts an id in an arm, and for the first `record()` of a peek that did. So a user who makes 40 requests gives 40 events. Counting events instead of users favors whichever arm makes people reload.

```text
 request 1 ─► event, key ["paywall","paywall-2026","slideshow","user-42"]
 request 2 ─► event, same key        40 requests: 40 events, 1 user
```

**What to do.** Count unique `unitId` per variation. To send less, drop repeats by `exposureKey`, as the recipe
[Drop repeated exposures](usage.md#drop-repeated-exposures) shows.

- **The key has no revision.** When you fix a payload, `revision` goes up and `exposureKey` stays the same. If you want to know
  who got the fixed version, drop repeats by the key **and** `revision`, or the new version's first event is thrown away as a
  repeat.
- **Nothing is retried.** The library calls your function once per call and keeps nothing. If `onExposure` throws or rejects, it
  logs `ON_EXPOSURE_FAILED`; if your sender loses the event, it is gone. It is sent again only if that user is served again, and
  only if your own code has not marked it as done.
- **So mark a repeat after sending, not before.** Measured with a sender whose first attempt fails and a user served three times:
  marking first delivered **no** event; marking after delivered one.
- Lost events are a cause of a [split mismatch](#check-the-split-first) when they are lost more in one arm than in another.

## Several experiments at once

**They are independent by themselves.** Every experiment has its own seed, so the arm a user gets in one says nothing about the
arm in another. Running the paywall and the onboarding experiments together is safe.

```text
 two 50/50 experiments, 10,000 ids (measured)

                      different seeds (normal)             the same seed (does not happen by chance)
                      B control    B new                   B control    B new
   A control              2,509    2,461                       4,970        0
   A new                  2,520    2,510                           0    5,030
```

On the left, each arm of A has the same mix of B, so B affects both of A's arms alike and cancels out in the comparison.

**What is not safe** is two experiments that change the same thing on one page: two tests of the same button, or one of the
price and one of the text that states it. A user can get a combination nobody designed, and the effect of one can depend on the
other. The library cannot see this: it does not know what a payload is for. (One instance holds one live experiment, so this
happens across instances.)

**Mutual exclusion and holdouts are not built in.** Mutual exclusion means that a user is in at most one of several experiments;
a holdout is a group that gets none of the new versions, not even those you have shipped, so that you can measure what they add up to. Both work with one more experiment whose arms are the
groups, and your code asks the others only for the ids in their group. Save this as `groups.json`, then `create` and `activate`
it on an instance called `traffic-groups`, as in the [usage guide](usage.md#7-create-and-activate-an-experiment):

```json
{
  "name": "groups-2026",
  "control": { "name": "holdout", "data": {} },
  "variations": [
    { "name": "paywall", "data": {} },
    { "name": "onboarding", "data": {} }
  ],
  "splits": [10, 45, 45]
}
```

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon

const groups = chameleon.getInstance('traffic-groups', { default: {} })
const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'classic', trialDays: 7 },
})

export function paywallFor(id: string) {
  if (groups.getVariation(id).variation !== 'paywall') return paywall.default
  return paywall.getVariation(id).data
}
```

We ran it with 10,000 ids and a `paywall` and an `onboarding` experiment behind the groups (measured): 980 were held out, 4,463
went to `paywall` (2,245 control, 2,218 new) and 4,557 to `onboarding` (2,217 and 2,340). No id was in both.

What it costs:

- **Time.** Each experiment gets 45 users in 100 instead of 100, so it needs about 2.2 times as long (derived: 1 / 0.45).
- **The groups are frozen while they are live,** like any split. To add a group or resize one you need a new experiment, which
  draws everyone again: stop the experiments behind it first.
- **One more event per call.** The groups experiment records its own exposures: 19,020 events for those 10,000 ids instead of
  9,020, when your code asks the groups once per id. Keep them: they say who is in the holdout.
- **The holdout says nothing while the experiments run.** Everyone else is in one experiment only, and half of them get its
  control, so two new versions worth 2 points each show as about 1 point and not 4 (derived). Compare once the winners are shipped to
  everyone outside the holdout. From the moment you ship one until you have compared,
  give the holdout the old payload in your own code: the code above gives it `paywall.default`, so a winner that you make the default would reach the holdout too.
- **Nothing enforces it.** A new experiment that your code asks about directly ignores the groups.
- **If the groups experiment is not live,** `variation` is `null`, and with the code above every experiment behind it goes dark.
- To run one of those experiments for everyone later, remove the condition only between experiments: doing it midway adds a
  different kind of user partway through.

**Targeting is not built in either.** There are no rules such as "only Germany". Decide before the call:

```ts
import type { Chameleon } from 'openchameleon'

declare const chameleon: Chameleon
declare const user: { id: string; country: string }

const paywall = chameleon.getInstance('paywall', {
  default: { layout: 'classic', trialDays: 7 },
})

export const view = user.country === 'DE' ? paywall.getVariation(user.id).data : paywall.default
```

The condition must not depend on the arm, and must not be something the experiment can change. Ask the experiment only where the
condition holds, and it records only those users, so the split still checks out.

## Who is counted

Everyone whose id reaches `getVariation` while an experiment is live, except a [forced view](usage.md#do-not-count-staff-and-test-accounts).
With [`peekVariation`](usage.md#look-now-record-later), only the users your code then records.
The library cannot tell a person from a program.

- **Bots.** Return the default before calling `getVariation` when your bot check matches. They rarely convert, so they pull every
  rate down and shrink the difference. Example (derived): 10,000 people per arm convert at 10 % and 11 %; add 2,000 bots to each
  and you read 8.3 % and 9.2 %, a difference of 0.8 points instead of 1.
- **Staff and test accounts.** Drop them in `onExposure`, as the [recipe](usage.md#do-not-count-staff-and-test-accounts) shows.
- **One person on two devices** is two ids, so two units, drawn separately: in a 50/50 test they get different arms half the time
  (2,517 of 5,000 pairs, measured). Use an account id where people are signed in. Otherwise the arms share some people, which
  tends to make a real difference look smaller.
- **Before and after login.** A change of id can change the arm. See
  [Keep one identity across login](usage.md#keep-one-identity-across-login).

**An email address must never be the id:** the id travels in every exposure. Hash it first, with a secret key (an HMAC). A plain
SHA-256 of an address can be found by anyone who hashes a list of likely addresses and compares.

```ts
import { createHmac } from 'node:crypto'

declare const idKey: string // a long random secret from your secret store

export const idForEmail = (email: string): string =>
  createHmac('sha256', idKey).update(email.trim().toLowerCase()).digest('hex')
```

- Use the same key and the same trimming and lower-casing everywhere you make an id, including where you list staff.
- Do not change the key while an experiment runs: every id changes, so everyone is drawn again.
- The result is still personal data: whoever has the key can match it to an address. Give it the care you give the address.

## The minutes around a change

**What goes wrong.** Each server re-reads the store on its own timer, so for up to about 33 seconds after a change (the default
30 second interval, its jitter and the refresh itself) servers disagree. The
[usage guide](usage.md#4-start-the-library) has the timeline.

```text
                 change                      every server has refreshed
 time ──────────────┼───────── ~33 s ───────────────┼──────────►
 visitor            │ old on one request,           │ new
                    │ new on the next               │
 data               │ one user can be exposed to    │ clean
                    │ both experiments of a swap    │
```

- After an activation or a deactivation a visitor can flicker between the default and an arm. The default records nothing, so
  the data does not show the flicker.
- After a swap or a deactivation, events of the old experiment can still arrive.

**What to do.** The time of each change is in the experiment's history (`openchameleon show <instance>`). Start counting a minute
after it. If seeing both versions could skew the result, leave out users whose first exposure falls inside that minute, in every
arm. In a two-week experiment 33 seconds is 0.003 % of the time (derived), so this rarely changes a number.

A server that cannot reach the store keeps its old copy for as long as that lasts. It logs `REFRESH_FAILED` at the first failed
refresh and `CONFIG_STALE` after ten in a row (about 5 minutes). If you have either line around a change, leave out the time until
`CONFIG_RECOVERED` (after a refused document there is no such line: use the time the file was repaired); [Watch it run](usage.md#9-watch-it-run) shows how to be told.

## When to stop

**Decide the length before you start, and write it down.** Then read the result once, at the end.

**What goes wrong otherwise.** If you look every day and stop when the difference looks real, you will often "find" one that is
not there. We simulated 10,000 experiments whose two arms were identical (10 % conversion, 1,000 users per arm per day, 14 days,
a two-proportion test at the usual 5 % level): judged once at the end, 5 in 100 showed a "winner"; judged every day and stopped
at the first, 22 in 100 did (measured by simulation).

**How long.** A rule of thumb for a yes-or-no outcome, to find a real difference 8 times in 10:

```text
 users per arm = 16 × p × (1 - p) / d²      p = the rate today, d = the smallest difference worth finding

 p = 10 %, d = 1 point:   16 × 0.10 × 0.90 / 0.01² = 14,400 users per arm            (derived)
 at 1,000 new users a day in all, 500 per arm: 29 days, so run 5 whole weeks
```

Run whole weeks, because weekdays and weekends differ. Half the difference needs four times the users.

**Which numbers to take where.** The library computes no statistics. From your analytics take, for each arm:

1. the unique users exposed (the denominator), from the events `onExposure` sent;
2. how many of those did the thing you are after, **after** their first exposure.

Put the two pairs into your analytics tool's experiment analysis or a two-proportion test calculator. Worked example (derived):
1,440 of 14,400 converted in control (10 %), 1,584 of 14,400 in the new arm (11 %).

```text
 pooled rate  p = (1,440 + 1,584) / 28,800 = 0.105
 spread       s = √(p × (1 - p) × (1/14,400 + 1/14,400)) = 0.00361
 score        z = (0.11 - 0.10) / s = 2.77          above 1.96: unlikely to be chance
```

For an average, such as money per user, you also need each arm's spread, and a different test. Also look at what you would not
want to get worse, such as errors or refunds. Then [ship the winner](usage.md#ship-a-winner).
