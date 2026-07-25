# Monitoring results

One entry per run, **newest first**. Produced by the routine in
[README.md](README.md) from `collect.mjs` output — stored data only, no live
testing. The point of this file is the TREND: a later run should be able to read
the last few entries and tell whether anything moved.

## The run, step by step

1. `node docs/monitoring/collect.mjs --hours 24` → the window's numbers as JSON.
2. Score each number against the watchlist in [README.md](README.md); note what tripped.
3. Run the probe behind each tripped number:
   `probe.mjs suppressed-barges | dropped-speech | endpoint-lag | tts-delay | followup-chains`
   (`dropped-speech` needs the STT sidecar on :8078).
4. Pull evidence for anything still unexplained —
   `GET /api/observability/incident?dock&from&to&format=md`, and for hearing issues
   the clip at `GET /api/perception/utterance-audio/<dock>/<audioStartMs>`.
5. **Read every recorded feedback in the window** (`feedback.items` in the
   collect output; full dump at `GET /api/feedback/<id>`). Open the flagged
   turn in the Timeline, classify it against known-open issues or open a new
   investigation — a single feedback outweighs a page of healthy metrics.
6. Read the last 2-3 entries below and compare each metric against them.
7. Open 3 turns by hand in the Timeline — the slowest, a silent one, a random one —
   looking for anything nobody has listed yet.
8. `git log` the window; attribute any metric jump to a deploy.
9. Append a dated entry using the template below.

## Entry template

```markdown
## YYYY-MM-DD — <window, e.g. last 24h> · dock-<name>
**Verdict:** healthy | watch | degraded — one sentence.

| metric | value | vs last | note |
|---|---|---|---|
| turns / heard / sessions | | | |
| drops (voiced-fraction / min-utt / while-speaking) | | | |
| stt lag p50/p90 | | | |
| ranTurn / skip:not-addressed / skip:stale | | | |
| barge holds / self-motion skips / yielded | | | |
| silent / errored / unfinished turns | | | |
| firstSpeech p50/p90 | | | |
| cost total / per-turn / cache% | | | |
| feedback in window | | | count; each item classified below |

**Tripped thresholds:** …(or none)
**Feedback:** …each recorded feedback: reason → the turn you opened → known-open match or new issue (or "none in window")
**Investigated:** …what you opened, what the evidence showed
**Changes since last run:** …deploys, threshold edits, sideloads
**Carry forward:** …what the next run should check specifically
```

---

## 2026-07-24 — last 24h (partial day, run 15:41) · dock-redmi
**Verdict:** watch — the self-motion barge bug now MEETS THE BUG BAR (reproduced
in a second independent window, 71%→73%, within ±15%) and is unfixed; both
new echo gates had their first live firings (with the predicted content-barge
cost visibly possible), and the dropped-clip real-words rate ROSE to 24% despite
the two-tier floor. No user-facing errors. Window is the echo-gates build only
(last deploy 2ae5a60 landed 15:32 on the 23rd, nine minutes before the window).

| metric | value | vs last | note |
|---|---|---|---|
| turns / heard / sessions | 189 / 436 / 6 | 118 / 124 / 26 | much heavier real conversation; sessions collapsed 26→6 (longer-lived presence, not less use) |
| drops (voiced-fraction / min-utt / while-speaking) | 854 / 834 / 78 | 625 / 475 / 29 | scaled with the busier day, but see the words-rate rise below |
| stt lag p50/p90 | 262ms / 566ms | 239ms / 493ms | healthy |
| ranTurn / skip:not-addressed / skip:stale | 110 / 272 / 14 | 35 / 83 / 9 | stale = 3.2% of heard, under the 5% bar |
| barge holds / self-motion skips / yielded | 35 / 52 / 5 | 14 / 17 / 5 | **skips > holds again — the confirmed guard bug, unchanged** |
| silent / errored / unfinished turns | 2 / 3 / 0 | 3 / 0 / 1 | all 3 "errored" are explained aborts, see below |
| firstSpeech p50/p90 | 4.7s / 6.7s | 4.8s / 9.1s | p90 improved 2.4s — sentence streaming + stable prompt holding |
| cost total / per-turn / cache% | $0.96 / $0.0051 / **36%** | $0.67 / $0.0056 / 13% | cache >30% on a busy day — carry-forward #3 verified, prompt-stability fix confirmed working |

**Tripped thresholds:**
- `barge.skipSelfMotion (52) > holds (35)` — same confirmed bug, re-measured.
- `turnQuality.erroredTurns = 3` — investigated: NOT A BUG, miscount. All 3 are
  user-initiated aborts from the 07-23 stop tests, misclassified as failures
  (collector fixed same day, below).
- `hearing.dropsWhileSpeaking 78` (was 29) — part of the words-rate finding below.

**Feedback (added same day, when the feedback step joined the routine):**
- fb-16b8b662 08:29 (brain-tool, s-jy3t / turn-505d4602): *"Too predictable,
  repetitive, doesn't use mood in speech, and verbally reads punctuation."*
  Persona/TTS quality, not a pipeline bug — no metric in this run would ever
  catch it, which is exactly why the feedback step now exists. Not matched to
  any known-open issue; candidates: persona prompt (repetitiveness, mood in
  speech) and the TTS text-normalization path (reading punctuation aloud).

**Investigated:**
- **Errored turns (3) are not failures.** turn-0b7ed7f0 14:45, turn-ad20219e
  15:14, turn-016a784e 15:22 (all 23rd afternoon, session s-4eyk) — these are the
  barge/stop test turns ("One. Two. Three…" counting with wait_ms) ended by
  `Request aborted`. User-initiated aborts are being counted as `state=failed`;
  a classification quirk, not an incident. Consider excluding `aborted` from
  `erroredTurns` in collect.mjs.
- **Self-motion suppressed barges: 38/52 (73%) had real speech within 8s**
  (`probe.mjs suppressed-barges`; was 71%). **UNDER BAR** — reproducible (two
  independent 24h windows) with a stable rate (71%→73%, well inside ±15%).
  Measurement is done; this is a fix item now, not a watch item. Same painful
  examples again ("Wait, I am interrupting you right now. Please pause."
  11:51:21; "Can you tell me what is your location now?" 07:47:23).
- **Both echo gates fired live for the first time — carry-forward #5 verified.**
  `skip:self-echo` ×11 (+2 resolving a barge hold), first firing 15:33 on the
  23rd — one minute after the gate deployed; `stt:withheld:low-density` ×2
  (07:27 conf 0.78 6 words/8.3s voiced; 07:32 conf 0.88 11 words/7.5s).
  **But the predicted cost looks real:** the 07:47–08:06 `skip:self-echo`
  firings coincide with suppressed-barge transcripts that read as genuine user
  speech, not echo — "Yeah, sure. That sounds interesting. Now I want you to
  first…" (08:05:28), "Can you tell me what is your location now?" (07:47:23).
  These may be swallowed content-barges ("it ignored me while it was talking").
  Needs a listen to the clips behind those events before judging.
- **Dropped-clip real-words rate ROSE: 201/855 (24%)** vs the 16% baseline at
  the old flat floor (`probe.mjs dropped-speech`, full sweep, 0 evicted). Both
  bands contribute: idle-floor drops (<10% voiced) with clear words ("Thank
  you", "Okay. That's okay.", "We have to get them.") and speaking-band drops —
  including **"Stopping." at 31% voiced while speaking=true (08:13:40)**: the
  carry-forward #6 intermittent stop-loss, caught organically. The candidate
  fix (drop the voiced floor to the idle value while a barge hold is active)
  now has a wild repro.
- **followup-chains: longest chain 8 turns** (07:41–07:43) — but the transcript
  is a coherent real conversation (naming the room, setting reminders), not the
  self-echo/noise shape. The followup window doing its job; no action.
- **collect.mjs doesn't report the new gates** — `selfEchoSkips` and
  `dropsLowDensity` are in the README watchlist but absent from the collector
  output; this run counted them by querying `/conv-events` directly. Collector
  needs the two counters added.

**Changes since last run:** none inside the window — 2ae5a60 (two echo gates)
landed 15:32 on the 23rd, window opened 15:41. Clean read of that build.

**Carry forward:**
1. **Fix the self-motion mute** — UNDER BAR (two runs, 71%→73%); stop
   re-measuring, fix it. Direction unchanged: scale the mute to the move, or
   bypass on strong onsets.
2. **Listen to the skip:self-echo clips** (07:47:40, 08:05:22, 08:06:06…) and
   count how many were real user speech vs echo — that number decides between
   the RCA's reject-vs-station-AEC options.
3. **Dropped-words rate 24% (was 16%)** — split by band next run (idle vs
   speaking floor) and decide if the idle 10% floor is still too high.
4. **Stop-loss now has a wild repro** ("Stopping." 31% voiced, 08:13:40) —
   build the barge-hold floor-drop fix.
5. Exclude user aborts from `erroredTurns`, and add `selfEchoSkips` +
   `dropsLowDensity` counters to collect.mjs.
6. Phone lane still dark in conv_events — still needs the app sideload.
7. Cache% verified healthy (36%); drop from active watch, keep the 0%-day trip.

## 2026-07-23 — last 24h · dock-redmi (baseline)
**Verdict:** watch — nothing broken, but this is the first run and two known-open
issues have their first numbers. Heavy dev/test traffic today, so treat volumes
as un-representative of a normal day.

| metric | value | vs last | note |
|---|---|---|---|
| turns / heard / sessions | 118 / 124 / 26 | — | baseline; a lot of it is my own testing |
| drops (voiced-fraction / min-utt / while-speaking) | 625 / 475 / 29 | — | high, but the day included deliberate noise trials |
| stt lag p50/p90 | 239ms / 493ms | — | healthy (<1s) |
| ranTurn / skip:not-addressed / skip:stale | 35 / 83 / 9 | — | skip-heavy is expected (room chatter, no tap) |
| barge holds / self-motion skips / yielded | 14 / 17 / 5 | — | **skips > holds — the known-open guard issue** |
| silent / errored / unfinished turns | 3 / 0 / 1 | — | clean |
| firstSpeech p50/p90 | 4.8s / 9.1s | — | p50 under the 5s bar; p90 is the known TTS-delay tail |
| cost total / per-turn / cache% | $0.67 / $0.0056 / 13% | — | 7-day range $0.09–$3.76; today mid-range |

**Tripped thresholds:**
- `barge.skipSelfMotion (17) > holds (14)` — more interruptions suppressed by the
  servo-noise guard than allowed to pause the reply.
- `cost.cachePct 13%` — below the >30% guide, but see note: the prompt-stability
  fix landed mid-window, and implicit caching needs rapid back-to-back turns.

**Investigated:**
- Self-motion skips → **CONFIRMED BUG.** `probe.mjs suppressed-barges`: **12 of
  17 (71%)** suppressed onsets had a real transcript within 8s, including
  "Wait, I am interrupting you right now. Please pause" (11:51:21) and
  "Actually hold on. I'm about to ask you something…" (12:05:51). Those people
  were talked over. Mechanism: the 1.8s mute re-arms with every gesture and the
  dock gestures throughout a reply, so the barge pause is effectively
  unavailable for much of any animated turn. Not fixed — see README known-open.
- Voiced-fraction drops: swept all 533 kept clips through STT earlier today; 86
  (16%) contained real words at the OLD flat 35% floor, incl. "I don't know if
  you hear me clearly now". Fixed same day by the two-tier floor (35% while
  speaking / 10% idle); re-sweep in a few days to confirm the drop rate falls.

- **Self-echo loop → CONFIRMED BUG, unfixed.** 12:43:20 turn-b90ae163 (an idle
  `mood:curious.wonder` self-thought) began a chain of **4 turns / ~45s with zero
  human speech**: the dock's own TTS returned through the mic, transcribed as
  garbled text ("I just keep the movement around and put your own container."),
  and was admitted — first via the **busy queue** (`queue:busy` → `drain:ran`),
  then twice via the **followup window**. Every gate passed: the barge pause was
  suppressed by `barge:skip:self-motion` on all four onsets, the echoes committed
  just after `tts-end` so they met the 10% idle floor not the 35% speaking floor,
  and parakeet rated the first one **good**. The chain broke only on a window
  timeout. A `conv:idle reconnect` mid-loop split the session (unexamined).
  Ruled out as fixes, with numbers: text-similarity to the spoken line (0.40 /
  0.18 / 0.06 — AEC mangles the echo), confidence tier (good), voice fingerprint
  (0.53-0.66 today, not separable). Full trace + the three options:
  [rca/2026-07-23-self-echo-loop.md](../rca/2026-07-23-self-echo-loop.md).
  **Decision pending** — every option trades away something real.

**Changes since last run (all 2026-07-23):**
conv_events + Timeline + incident bundle; static system prompt (cache);
stale-frame pruning; two-tier voiced floor; dual silence floor (barge
endpointing); wordless-barge resume; tapOpen provenance; ⏹ stop badges.

Other probes this run: `endpoint-lag` 84% of barges endpoint DURING the reply
(the dual-floor fix holding; was ~64% before it); `tts-delay` p50 293ms, and
long replies at **-654ms** (speech starts BEFORE the model finishes — sentence
streaming working); `followup-chains` longest chain only 3 turns (healthy).

**Carry forward:**
1. ~~Measure self-motion skips that had words~~ — done: 71%, confirmed bug. Fix next.
2. Re-sweep dropped clips for real speech under the new two-tier floor
   (`probe.mjs dropped-speech`, needs the sidecar up).
3. Watch `cost.cachePct` over a normal conversational day now that the prompt is stable.
4. Phone lane is still dark in conv_events — needs the app sideload.
5. **Verify the two echo gates** shipped 2026-07-23 — both are UNPROVEN live:
   `low-density` never fired in testing (the voiced-fraction gate caught residue
   first), and `skip:self-echo` never fired either (nothing arrived as content
   while speaking). Watch for their first real firings, and for the cost:
   a lost content-barge shows up as "it ignored me while it was talking".
6. **Intermittent stop loss** — the same barge test failed at 15:23 (stop eaten
   by the 35% speaking floor → `timeout:no-words` → reply continued) and passed
   at 15:27. Not deterministic; needs repeated runs. Candidate fix (not built):
   drop the voiced floor to the idle value while a barge hold is active.
7. **Was it still speaking?** A stop landed while the trace said `conv:speaking`
   but the user in the room says the dock was silent — possibly a stale speaking
   mode from a lost `speech-status` frame. Needs the phone lane (sideload).
8. **Decide the remaining self-echo fix** (RCA above): reject utterances overlapping a TTS
   window (kills content barge-in) vs station-side echo cancellation against the
   TTS reference we already hold (preserves it, real work). Until then, watch for
   repeat loops: chains of turns where nobody spoke.
