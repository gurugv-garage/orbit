/**
 * THE SESSION NOTE JUDGE — keeping the robot's own condition out of the memory
 * note that crosses a session boundary.
 *
 * When a session closes, its transcript is compacted into one short note, and
 * that note is pasted into the system prompt of the NEXT session — the only
 * thing besides beliefs that carries across. It must describe the WORLD, never
 * the robot's own state of repair.
 *
 * The failure this exists for, observed live: during a stretch where the errand
 * tool was broken, the transcript filled with failures, and compaction honestly
 * wrote "Orbit's reminder tool is not working". That sentence then rode every
 * prompt of the next session, so hours later — bug fixed, tool verified — the
 * bot was still apologising mid-sentence ("my internal systems are telling me
 * conflicting things"). A passing fault had been written down as a permanent
 * fact about itself.
 *
 * TWO THINGS WERE TRIED FIRST AND BOTH FAILED, which is why this looks like
 * belt and braces:
 *
 *  1. Telling the summarizer not to write it. The very next compaction produced
 *     "Orbit has a persistent issue with its reminder system". The instruction
 *     is kept anyway — it costs nothing and reduces what reaches this step —
 *     but it cannot be relied on alone.
 *  2. Stripping it in code, with a regex for "self" words ANDed with a regex
 *     for "trouble" words. That is guessing meaning from vocabulary: it deleted
 *     "Guru's camera is broken" (a real fact about the world) and sailed past
 *     "I've been having a rough time with the thing you asked me to set up".
 *     See docs/stupid-hacks.md for why that shape of fix is banned.
 *
 * So a model reads the note and answers the question. This runs once, at
 * session close — cold path, nobody waiting — so a second LLM call is cheap
 * next to getting it wrong for the whole of the following session.
 */

export const NOTE_JUDGE_SYSTEM = [
  'A memory note was written at the end of a conversation with "orbit", a small desk robot. It',
  'will be shown to orbit at the start of its NEXT conversation. Your job is to cut it down.',
  '',
  'The bar is HIGH, because this note is not orbit\'s memory. Durable facts — names, preferences,',
  'relationships, anything still true next month — are stored as MEMORIES and recalled when they',
  'are relevant. Anything here that duplicates that kind of fact is waste, and it ages badly.',
  '',
  'KEEP only what a person would be annoyed to have to say again, and only if it still matters',
  'next time: something left unfinished, a promise or plan not yet carried out, the thread of what',
  'was actually going on.',
  '',
  'REMOVE everything else. In particular:',
  '  - anything about ORBIT ITSELF — which of its tools, senses or hardware were working, failing,',
  '    slow or confusing it, and how it felt about that. Those are momentary, they are usually',
  '    fixed by the next conversation, and orbit is told its live status separately. Carried',
  '    forward they make it apologise for problems it no longer has.',
  '  - durable facts that belong in memory rather than here.',
  '  - small talk, gestures, one-off commands already carried out.',
  '',
  'A fault in something that is NOT orbit is a fact about the world and may stay if it still',
  'matters: "Guru\'s car is in the garage", "the kitchen tap is broken".',
  '',
  'Do not reword, reorder or improve what remains — remove or keep, nothing else. Most notes should',
  'come back shorter, and an empty one is a perfectly good answer.',
  '',
  'Answer with JSON and nothing else:',
  '  {"note": "what is left"}',
  'or, if nothing meets the bar:',
  '  {"note": null}',
].join('\n');

export function noteJudgePrompt(note: string): string {
  return `${NOTE_JUDGE_SYSTEM}\n\n=== NOTE ===\n${note.trim()}\n\n=== JSON ===`;
}

/**
 * Read the judge's answer.
 *
 * `undefined` means "unreadable — keep the original". That is the deliberate
 * choice: a note carrying one stale sentence is a smaller loss than dropping a
 * session's memory because a model returned something odd. A definite
 * `{"note": null}` is honoured, because that is the judge saying nothing was
 * left worth carrying.
 */
export function parseJudgedNote(raw: string): string | null | undefined {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = text.indexOf('{');
  if (start < 0) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)); } catch { return undefined; }
  if (!parsed || typeof parsed !== 'object' || !('note' in parsed)) return undefined;
  const note = (parsed as { note: unknown }).note;
  if (note === null) return null;
  if (typeof note !== 'string') return undefined;
  const out = note.trim();
  return out.length > 0 ? out : null;
}
