# Stupid hacks

Phrase-matching that infers MEANING is a model's job, not code's
([CLAUDE.md](../CLAUDE.md) Conventions). Code owns mechanics — scheduling,
dedup, gates, clocks, storage. Writing one of these needs an **explicit
sign-off** and a row in this table.

Recognising a literal, specified value is NOT a hack: a wake word ("hey orbit")
*is* the spec, an error string from our own code is machine text, and so is a
marker this codebase emits and then reads back (`SELF_THOUGHT_PREFIX`, the
`[turn context]` block). The line is whether you are recognising a value or
guessing a meaning.

**This file lists what exists right now.** Delete the row when the hack goes —
a list that names something already deleted is worse than no list, because the
next person trusts it.

| Hack | Where | Guesses | Sign-off |
|---|---|---|---|
| `isStopIntent` | [stop-intent.ts](../brain/server/src/modules/brain/stop-intent.ts) | "did they just tell me to stop?" | **SIGNED OFF** — reflex latency, see below |

## `isStopIntent` — signed off, and NOT a precedent

**Signed off by the repo owner, 2026-08-10.** Keep it.

The reason is cost and latency together. This fires on a REFLEX path: the person
says "stop" while the bot is mid-reply, and the decision has to happen inside the
gap before the next sentence plays. A model call per utterance to answer "was
that a stop?" is expensive on every utterance — the overwhelming majority of
which are not stops — and too slow at the one moment it matters.

It is also **known best-effort by design**, and built for precision over recall:
it only fires when an utterance is PREDOMINANTLY stop words. "Wait, tell me a
joke instead" and "tell me about the bus stop" deliberately do NOT match — they
go to the busy queue and get answered at the next settle, which is the right
outcome. A missed stop costs one more sentence of speech; a false stop eats a
real reply. That asymmetry is what makes a narrow deterministic matcher
acceptable here and nowhere else.

**Do not treat this as a pattern to copy.** It is signed off because of the
reflex-latency constraint, not because phrase-matching is fine when it is
convenient. Anything that can afford a model call — anything off the
speak-interrupt path — must use one. If you are about to write a regex over
someone's words and reach for this file as precedent, you are almost certainly
in the other case.

## Removed

`isVisionIntent` — a keyword regex guessing "do they want me to look at the
camera?", consulted before the semantic check. **Removed 2026-08-10**, with
numbers: over 19 look-requests and 14 negatives, the regex alone caught 13/19
and semantic alone 16/19. The three it uniquely saved ("describe this" 0.389,
"take a picture" 0.330, "recognise this" 0.336) were a cluster the exemplars did
not name — adding three exemplars took semantic alone to **19/19 with zero false
positives**. The regex was covering a gap in the exemplar list, not a gap in the
method, and an exemplar generalises where a keyword list does not.
`npm run probe:vision-intent` re-runs that measurement.
