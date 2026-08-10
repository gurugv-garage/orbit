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
| _(example row — delete when a real one lands)_ `readErrandRequest` | `memory/errands.ts` | "did they ask me to do something later?" — two sentence shapes plus regexes for "aimed at the bot", "is this recurring", "which words are the time". Missed everything nobody enumerated, silently | none — removed 2026-08-10 |

**Currently: none.**
