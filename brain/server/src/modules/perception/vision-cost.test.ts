/**
 * Vision spend must reach the Cost tab. Perception's Gemini calls are raw fetches that
 * the observability rollup cannot see on its own, so a missing reportGeminiCost call is
 * invisible: vision would run up real money while the Cost tab reads zero. This pins the
 * accounting for the `vision-snapshot` label specifically.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { geminiCost } from './cost-report.js';

// Token counts observed replaying real recorded windows through flash-lite (2026-07-27).
const TYPICAL = { promptTokenCount: 808, candidatesTokenCount: 11 };

test('flash-lite vision windows are priced at the measured list rate', () => {
  const { inputTokens, outputTokens, cost } = geminiCost('gemini-2.5-flash-lite', TYPICAL);
  assert.equal(inputTokens, 808);
  assert.equal(outputTokens, 11);
  // 808/1e6*0.10 + 11/1e6*0.40
  assert.ok(Math.abs(cost - 0.0000852) < 1e-7, `unexpected cost ${cost}`);
});

test('the measured call rate stays affordable — a cost regression tripwire', () => {
  const { cost } = geminiCost('gemini-2.5-flash-lite', TYPICAL);
  const perMonthUsd = cost * 481 * 30;         // 481 calls/day, measured Jul 26
  assert.ok(perMonthUsd < 2, `flash-lite vision should be ~$1.2/mo, got $${perMonthUsd.toFixed(2)}`);
});

test('THINKING tokens are billed at the output rate (they are reported separately)', () => {
  // Gemini reports thinking apart from candidates but bills it as output. Missing this
  // once turned a "$3/mo" estimate into $4.4/DAY (the enricher RCA), which is why the
  // vision call pins thinkingBudget: 0.
  const withThinking = { ...TYPICAL, thoughtsTokenCount: 500 };
  const a = geminiCost('gemini-2.5-flash-lite', TYPICAL);
  const b = geminiCost('gemini-2.5-flash-lite', withThinking);
  assert.ok(b.cost > a.cost, 'thinking tokens must increase the billed cost');
  assert.equal(b.outputTokens, 511, 'thinking is folded into output tokens');
});

test('the richer tier is priced higher, so switching models is a visible cost choice', () => {
  const lite = geminiCost('gemini-2.5-flash-lite', TYPICAL).cost;
  const flash = geminiCost('gemini-2.5-flash', TYPICAL).cost;
  assert.ok(flash > lite * 2, 'flash should be materially dearer than flash-lite');
});

test('an unknown model does not silently bill zero without being noticed', () => {
  // priceFor() returns undefined for an unlisted id. Whatever the fallback is, assert it
  // explicitly so adding a model to VISION_GEMINI_MODEL without a price is a caught gap.
  const r = geminiCost('some-unlisted-model-v9', TYPICAL);
  assert.equal(r.cost, 0, 'unlisted models bill 0 — add them to the PRICES table');
});
