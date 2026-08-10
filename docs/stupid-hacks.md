# Stupid hacks

Phrase-matching that infers MEANING is a model's job, not code's
([CLAUDE.md](../CLAUDE.md) Conventions). Code owns mechanics — scheduling,
dedup, gates, clocks, storage. Writing one of these needs an **explicit
sign-off** and a row in this table. Recognising a literal, specified value is
not a hack (a wake word *is* the spec; an error string from our own code is
machine text).

**This file lists what exists right now.** Delete the row when the hack goes.

| Hack | Where | Guesses | Sign-off |
|---|---|---|---|
| `stripSelfCondition` | [session.ts](../brain/server/src/modules/brain/session.ts) | "is this memory note about the robot's own health?" — a `SELF` regex ANDed with a `TROUBLE` regex, filtering the note carried into the next session's prompt | none |
