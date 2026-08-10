# idle — the behaviour, and how to live-test it

What the bot does when it is left alone, and how to verify it end-to-end on a real
bot. Mirrors [facefollow-live-test.md](facefollow-live-test.md).

`idle` is ONE conducted thing ([conducted.ts](../../brain/server/src/modules/conductor/conducted.ts))
that gates WHEN, plus the `idle` task
([task.ts](../../brain/server/src/tasks/packaged/idle/task.ts)) that decides WHAT.
It absorbed what used to be three separate things — `moods`, `consolidation`, and
errands raised from inside the moods loop — which raced each other for the same
quiet moments.

> **Renamed from `idle-moods`.** Moods are one slice of the job now, not the whole
> job, and the console shows this name to a person.

## What it owns, in the order it spends time

1. **confirm** — a belief the bot worked out itself and is not sure of, raised as a
   plain question. Rare by construction: each belief is asked about **at most once,
   ever** ([errands.ts](../../brain/server/src/modules/perception/memory/errands.ts)
   `confirmCandidates` / `markAsked`).
2. **moods** — the fidgets, sighs and slow looks that make it look alive. Last on
   purpose, so filler is what yields as real work appears. The pure picker
   ([picker.ts](../../brain/server/src/tasks/packaged/idle/picker.ts)) chooses WHICH.
3. **consolidation** — memory upkeep (embedding backfill, expiry, the curator) runs
   station-side whenever this rule says `running`. It has no schedule of its own;
   the idle window IS its schedule.

### Errands are NOT run from here (and used to be)

An **errand** is anything someone asked the bot to do later, in their own words —
"remind me to call mum", "check the stock market in ten minutes and tell me",
"every morning ask what I'm working on". A reminder is the simplest kind, not the
category. The model records one with the `errand` tool; at trigger time the stored
words are handed back and it decides then how to carry them out.

Errands live on their own clock —
[errand-runner.ts](../../brain/server/src/modules/perception/memory/errand-runner.ts),
every ~20 s, station-side — and fire whether or not the bot is idle.

They started as the first slice of this loop, and it did not work. Checking whether
an errand is due is one indexed sqlite read, but inside this task it inherited the
task's whole cost model: the conductor starts `idle` only after five minutes of
quiet and kills it the instant anyone speaks, and the loop then sleeps 3–8 minutes
between cycles. Measured live, the task was started and killed within seconds, over
and over — so a due errand could sit unraised indefinitely, and did. A thing someone
asked for is not idle filler. Quietness now only **gates** delivery; it never
schedules it.

Quiet hours still apply, with one exception: at night an errand is still raised if a
voice was heard within `errandAwakeMs` (default 45 min). That cannot wake a sleeping
house — silence closes it — and it delivers the 10pm "remind me to go to sleep" while
the person who asked is still up. (`errandAwakeMs` is **not** a poll interval; that
is fixed at ~20 s.)

## Ground truth surfaces

- `GET /api/conductor/<bot>` — the `idle` entry: `desired` / `running` / live
  `status` (`moods · bored.sigh`, `confirm · asking about "…"`) + tunings. Same view
  in the console **Conductor tab**, where the card shows an **IN IDLE MODE** banner
  with a chip for the active slice, and groups its knobs by the slice they steer.
- Task log: `.data/brain/<bot>/tasks/<instanceId>/task.log` — one
  `[idle] slice=moods ts=… bit=<id> speak=<bool> …` line per performed bit,
  `[idle] slice=confirm asked "…"`; `preempted mid-bit` / `body busy — skipped a bit`
  on contention. (Instance id from `GET /api/brain/<bot>/instances`.)
- Station log: `[cond] <bot> idle: off→running (start)` transitions, `[errand] <bot>:
  raised "…"` from the errand clock, `[lease]` lines (a bit holds at **35**, a brain
  turn at 60), `[wake]`/turn lines for spoken bits.
- `GET /api/bodylink/holder?bot=<bot>` — who drives the body right now.
- `GET /api/perception/memory/errands?bot=<bot>` — the errand list with `due`.

## Flows

**A. First bit.** Idle the bot ≥ `activateAfterMs` (default 5 min; drop it in the
Conductor tab to speed up). Expect `[cond] … idle: off→running`, then within
`bitMinMs..bitMaxMs` (3–8 min default; 3× sparser in quiet hours — drop them for
testing) an `[idle] slice=moods` line and visible motion. The picker never repeats
the same bit twice in a row.

**B. Preemption mid-bit.** Talk to the bot during a bit: the conductor stops the task
within ~1 s (conversation → `idle` off); if the turn starts mid-step the log shows
`preempted mid-bit — abandoning` and the body frees ≤ 1 lease TTL (1.5 s). The body
must never fight the brain gesture. **This is the behaviour to check when asking
"does idle yield to real work?"** — it should, immediately and always.

**C. Spoken bit.** Tunings: `speakMinGapMs: 0`, `speakIdleMinMs: 0`, then **Stop →
Run now** (tunings are a snapshot at task start). Expect `speak=true`, then a fresh
LLM-authored line (an autonomous self-turn — check the Brain view). A second spoken
bit within 5 min is refused (`think` returns `rate-floored`). Restore the tunings.

**D. Quiet hours.** Set `quietStartHour` to the current hour (+ `quietEndHour` past
it), Stop → Run. Only `sleepy.*` bits appear, all `speak=false`. Restore.

**E. Attention.** Sit in view ≥ `attentionAfterMs` (default 3 min) without talking:
`attention.*` bits join the pool. Only ONE plays per presence stretch (leave and
return to re-arm). Walk away: no `attention.*` bits.

**F. Errands, end to end.** Scripted, because the natural window is 30 minutes:

```bash
cd brain/server
npm run validate:errand-raise          # sets one by voice, brings its window
                                       # forward, waits for the bot to say it
```
Expect `✓ the errand was raised and retired` + `✓ the bot actually said it: "…"`,
and `[errand] <bot>: raised …` in the station log. Note the harness waits for the
errand's schedule to STOP MOVING before backdating it — an utterance can write the
errand twice (the model's `errand` tool during the turn, then the post-turn judge
correcting the timing in place), and backdating between the two silently
reschedules it.
`npm run validate:errands` covers the setting half (windows, "in 7 minutes",
recurring, update-in-place).

**G. Confirm.** Needs a derived belief below `confirmMaxConfidence` (0.75) and older
than `confirmMinAgeMs` (20 min). Expect one question, once — asking marks it, so it
is never asked again. `confirmEnabled: false` switches the slice off.

**H. Kill/heal.** `kill -9` the idle process: the body frees ≤ 1 TTL, the conductor's
idempotent reconcile restarts it next tick (new instance). The errand clock is
unaffected — it is station-side, not a task.

## Notes

- The conductor's standing tasks count against `brainTaskMax` (default 4).
- Mood thoughts ride `coalesceKey mood:<bot>` + 60 s expiry — a line queued as a
  conversation starts goes stale and is never spoken late.
- Weights (`wBored` … `wFlavor`) are per-mood multipliers; `0` disables a mood live
  (next task start).
- Consolidation reads the idle rule **past the phone gate**: the task is phone-gated
  (everything it does needs a voice), but memory upkeep does not need a mouth.
