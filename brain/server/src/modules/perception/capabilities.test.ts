/**
 * The capability registry is the single place that says "what can do this job, and what
 * does it need". These tests pin the two properties that make it worth having:
 *
 *  1. The console can DERIVE what a choice implies (a sidecar? a service? nothing?)
 *     instead of hardcoding `s.name === 'vision'` in four places.
 *  2. A new requirement kind — Ollama, llama.cpp, a remote GPU box — can be added
 *     without touching the code that reads requirements.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPABILITIES, capability, provider, providerReady, unmetRequirements,
  resolveProvider, needsProcess, providerSidecar, type Provider,
} from './capabilities.js';

test('every capability declares a default that actually exists', () => {
  for (const c of CAPABILITIES) {
    assert.ok(c.providers.length, `${c.id} has no providers`);
    assert.ok(c.providers.some((p) => p.id === c.defaultProvider),
      `${c.id} defaults to '${c.defaultProvider}', which is not one of its providers`);
  }
});

test('every declared fallback exists in the same capability', () => {
  // A fallback pointing at a missing provider is how you get a dead capability at
  // exactly the moment something else already went wrong.
  for (const c of CAPABILITIES) {
    for (const p of c.providers) {
      if (!p.fallback) continue;
      assert.ok(c.providers.some((q) => q.id === p.fallback),
        `${c.id}/${p.id} falls back to '${p.fallback}', which does not exist`);
    }
  }
});

test('the console can derive the sidecar a choice implies', () => {
  assert.equal(providerSidecar(provider('vision', 'qwen')!), 'vision');
  assert.equal(providerSidecar(provider('speech', 'whisper')!), 'speech');
  assert.equal(providerSidecar(provider('vision', 'gemini')!), undefined,
    'an API provider implies no sidecar — the console must not offer lifecycle buttons');
});

test('needsProcess separates "just an API call" from "something must be running"', () => {
  assert.equal(needsProcess(provider('vision', 'gemini')!), false);
  assert.equal(needsProcess(provider('vision', 'qwen')!), true);
});

test('a provider with an unmet env requirement falls back, with the reason', () => {
  const saved = process.env.GEMINI_API_KEY;
  const savedPaid = process.env.GEMINI_API_KEY_PAID_ACC;
  delete process.env.GEMINI_API_KEY; delete process.env.GEMINI_API_KEY_PAID_ACC;
  try {
    const r = resolveProvider('vision', 'gemini');
    assert.equal(r.effective, 'qwen', 'must fall back rather than run blind');
    assert.match(r.degraded ?? '', /GEMINI_API_KEY/, 'and say which key is missing');
  } finally {
    if (saved != null) process.env.GEMINI_API_KEY = saved;
    if (savedPaid != null) process.env.GEMINI_API_KEY_PAID_ACC = savedPaid;
  }
});

test('a satisfied provider resolves to itself, undegraded', () => {
  const saved = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-key';
  try {
    const r = resolveProvider('vision', 'gemini');
    assert.equal(r.effective, 'gemini');
    assert.equal(r.degraded, undefined);
  } finally {
    if (saved == null) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = saved;
  }
});

test('a stopped sidecar does NOT make a provider unusable', () => {
  // Deliberate: a sidecar being down is fixable runtime state the console reports with
  // start/stop buttons, not a reason to refuse the choice or silently pick something
  // else. Only genuinely unfixable-from-here requirements (a missing key) degrade.
  assert.equal(providerReady(provider('vision', 'qwen')!), true);
  assert.equal(resolveProvider('vision', 'qwen').effective, 'qwen');
});

test('an UNKNOWN requirement kind is tolerated, not fatal', () => {
  // The extensibility claim: adding `{type:'service'}` for Ollama/llama.cpp — or a kind
  // that does not exist yet — must not throw in code that reads requirements.
  const future: Provider = {
    id: 'ollama', label: 'ollama', note: 'local model server',
    requires: [
      { type: 'service', label: 'Ollama', healthUrl: 'http://127.0.0.1:11434/api/tags' },
      { type: 'platform', label: 'anything' },
    ],
  };
  assert.doesNotThrow(() => unmetRequirements(future));
  assert.equal(providerReady(future), true, 'unknown/unchecked kinds do not block');
  assert.equal(needsProcess(future), true, 'but they DO count as needing something running');
  assert.equal(providerSidecar(future), undefined, 'and are not one of our sidecars');
});

test('capability/provider lookups are total — a bad id returns undefined, not a throw', () => {
  assert.equal(capability('nope'), undefined);
  assert.equal(provider('vision', 'nope'), undefined);
  assert.equal(provider('nope', 'gemini'), undefined);
  assert.equal(resolveProvider('nope', 'whatever').effective, 'whatever');
});
