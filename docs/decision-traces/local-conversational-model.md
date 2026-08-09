> **DECISION TRACE — evaluation, 2026-08-09. No swap made.**
> Can a **local** model replace Gemini as the conversational brain? Measured on
> an M3 Pro / 36 GB with the models already on disk. Verdict: close on speed,
> not on quality — so the brain stays on `google/gemini-2.5-flash` for now.
> The bench work this drove is in [../../brain/TESTING.md](../../brain/TESTING.md) §7.

# Local conversational model — evaluation

## 0. TL;DR

- **Candidate: `Qwen3.6-35B-A3B` Q4_K_M** (21 GB, MoE with ~3B active). The only
  viable one of the two local models: it is both **faster and better** than the
  dense `Qwen3.5-9B`, despite being 4× the size on disk. Size on disk is the
  wrong intuition — active parameters set the speed.
- **Speed: close.** ~5.5–7 s per turn vs Gemini's 4.7 s p50, once prompt caching
  is accounted for. Session start is a non-issue.
- **Quality: not close.** **74 % vs 90 %** on the same 63 bench cases.
- **Decision: stay on Gemini for the conversational loop.** Quality is the gap,
  not latency.

## 1. The workload (current pipeline mode only)

Numbers from `obs_turns`, **2026-07-14 onward** — the mode after the audio
enricher was retired. Aggregating the earlier weeks mixes in a pipeline that no
longer exists and gives materially wrong answers; scope every query.

| | |
|---|---|
| Conversational steps | 2,587 |
| Context p50 / p90 | **16,031** / 22,313 tok |
| Output, average | **134** tok |
| Steps per turn | 81 % single-step (~1.1 LLM calls/turn) |
| Session length | 20.9 turns (112 sessions / 2,346 turns) |
| Gemini step p50 | **4,684 ms** |
| Steps over a 32 k window | 2.2 % |

The prompt is dominated by tool definitions, which are re-sent on every request
(the API is stateless — the model can only call what is in that request):

```
21 bench tools serialized   21,574 chars   88% of a 6,106-token prompt
                                           (4.03 chars/token measured)
→ the live bot's 46 tools   ~11,700 tok of tool schemas per request
```

`move` alone is ~1,215 tok, `visual_search` ~546.

## 2. Measured — Qwen3.6-35B-A3B vs Qwen3.5-9B

Same task, same harness. The MoE wins on every axis that matters:

| | Qwen3.5-9B (dense) | **Qwen3.6-35B-A3B (MoE)** |
|---|---|---|
| Aggregate gen @ 1 / 4 / 8 concurrent | 14.3 / 18.9 / 22.0 tok/s | **21.2 / 30.2 / 37.5 tok/s** |
| Prefill @ 13.5 k | 306 tok/s | **470 tok/s** |
| Bench score | 61 % | **72 %** (pre-fix scoring) |

Concurrency barely helps: 1 → 8 concurrent raises aggregate throughput only
1.8× while per-call latency degrades 4.7×. It is memory-bandwidth bound, so
there is no batching trick that makes high volume cheap.

## 3. Prompt caching — the correction that changed the verdict

`--cache-prompt` is on by default. The **static prefix (system prompt + all tool
schemas, ~13.9 k tok) is prefilled once per server start and then shared by
every session and every bot** — it is a common prefix, so it survives across
conversations:

| | prefilled | time |
|---|---|---|
| Server boot, first request | 14,398 tok | **31.6 s** |
| New conversation, first turn | 520 tok | **1.5 s** |
| Turn 2–3 in a conversation | 40–96 tok | 0.3–0.4 s |
| Returning after another bot used the slot | 652 tok | 2.0 s |

Two conclusions that were wrong before this was measured:

- **There is no per-session cold start.** The 31.6 s is a one-time boot cost
  (`--slot-save-path` can persist the warm prefix across restarts if needed).
- **Trimming the tool surface is not a latency lever.** The schemas are cached,
  and context size barely moves decode: 29.6 tok/s @ 5 k → 27.3 @ 14 k → 26.4
  @ 19 k. Trimming buys ~0.4 s/turn. It is still worth doing for Gemini's
  per-token cost, but it does not make local viable.

What remains is **decode**: ~27 tok/s × a 134-token reply ≈ 4.9 s. Caching
cannot touch that; only a smaller model or shorter replies can.

## 4. Quality — the actual gap

Run `results/02-conversational-agent.json`, 2 runs/case, on the 63 shared
(non-vision) cases: **Gemini 113/126 = 90 %, local 93/126 = 74 %.**

Where local loses: `speech_discipline` 8/12 vs 12/12 (replies of 848 and 1,121
chars where the cap is 180–320 — systematically too verbose for TTS),
`tool_calling` 3/6 vs 6/6, `move` 29/34 vs 34/34.

Where it wins: it stayed **silent** on overheard work chatter that Gemini
answered (see §5), and `multistep` 8/8.

## 5. What the new bench cases caught

The `addressing` cases reproduced the top live failure on the first run —
Gemini, given room chatter in the followup window, replied:

> "Got it — Sam owns the quarterly deck, due Friday."

0 % across both runs, and it treated overheard speech as a note to take. This is
the failure that once consumed an 82-turn meeting; it now has a reproducible
case. Neither model handles third-party banter.

Also caught: Gemini answers "how much did you cost to run today?" with **"I
don't have access"** — a flat capability denial when `inspect_observability`
exists.

## 6. Bugs found and fixed on the way

- **`apiKeyFor` had no `openai-compatible` case** — so the local-model spec
  `resolveModel` advertises for "LAN Ollama / llama.cpp" failed instantly with
  "No API key for provider". The path was wired but had never been runnable.
- **`move.json` foot expectations were inverted.** The file's own `_comment`
  header documented `foot ±90 (neg=left, pos=right)`, the inverse of
  [`schemas.ts`](../../brain/server/src/modules/brain/schemas.ts) and
  [`bodylink/motion.ts`](../../brain/server/src/modules/bodylink/motion.ts)
  (`negative = right, positive = left`). Four cases scored backwards. Gemini
  went to **34/34** on move after the fix, which is what confirms the models
  were right and the bench was wrong. The committed cloud run never exercised
  `move`, so it had gone unnoticed.
- **The bench exposed 7 tools; production exposes 46** — tool *selection* was
  trivially easy. Now 21, with the live names and schemas.
- **No turn-context block** — the live loop wraps every user message in
  `buildTurnContext`, which is where overheard/self-thought framing lives.
  Addressing was untestable. Now mirrored for every case.

## 7. If this is revisited

- The vision lane is a far cheaper win than this one: it is ~82 % of current
  background Gemini calls and already has a live-switchable MLX qwen2.5-VL
  engine behind it.
- Local is text-only here (`resolveModel`'s shim sets `input: ['text']` and a
  32 k window), so vision-intent turns and the 2.2 % of steps over 32 k need a
  cloud fallback regardless.
- Re-measure decode, not prefill. Decode is the whole cost now.
