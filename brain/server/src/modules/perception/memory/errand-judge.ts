/**
 * THE ERRAND JUDGE — deciding whether a person just asked for something to be
 * done later, and if so what and when.
 *
 * This replaces a pile of regexes (`readErrandRequest`, `DIRECTED`,
 * `FIRST_PERSON`, `TIME_PHRASE`, …) that tried to answer the same question by
 * matching phrasings — see docs/stupid-hacks.md §1 for what that cost. In an
 * LLM system "did they ask me to do something later?" is JUDGMENT and belongs
 * to a model; code owns MECHANICS. So:
 *
 *   the model decides   → is there an errand, what is the job, when is it due
 *   code decides        → scheduling maths, dedup, valid_to, the clock, delivery
 *
 * WHY A SEPARATE CALL, rather than trusting the in-turn model's `errand` tool.
 * Measured live, the conversing model sets it most of the time and the rest of
 * the time says "You got it!" and calls nothing — a promise that silently never
 * happens. Making the judgement its own guaranteed step is what makes the write
 * reliable: the tool still exists and still works, it is simply no longer the
 * only writer. (Dedup means both firing produces one row, not two.)
 *
 * It runs AFTER the turn, so it costs the reply no latency — an errand is for
 * later by definition — and it is shown BOTH sides of the exchange. The bot's
 * own "I'll remind you to water the plants this evening" is then evidence the
 * judge weighs, rather than another pattern someone had to enumerate.
 */

/** The windows an errand may be scheduled into (mirrors errands.ts WINDOWS). */
const WINDOW_LIST = 'soon, later today, this evening, tonight, tomorrow morning, tomorrow, in a few days, next week';

export const ERRAND_JUDGE_SYSTEM = [
  'You read ONE exchange between a person and "orbit" (a small desk robot) and decide a single',
  'question: did the person ask orbit to DO SOMETHING LATER?',
  '',
  'An ERRAND is anything with a time on it — not only a reminder:',
  '  "remind me to water the plants this evening"',
  '  "check the news in ten minutes and tell me"',
  '  "every morning ask me what I am working on"',
  '  "the plants need watering this evening, set that up"',
  '  "wake me at 7:20am"',
  '',
  'MOST EXCHANGES ARE NOT ERRANDS. Questions, chat, one-off commands to do something NOW,',
  'someone describing their own plans ("I am going to call mum in ten minutes"), or the robot',
  'merely mentioning time — none of those are errands. When in doubt answer null: a missed',
  'errand can be asked for again, an invented one is a robot nagging about something nobody',
  'wanted.',
  '',
  'The ROBOT\'S REPLY is evidence, not the decision. If orbit answered "I\'ll remind you to X',
  'this evening" that is a strong sign a commitment was made — but only if the person actually',
  'asked for one.',
  '',
  'WRITE THE JOB AS THE PERSON FRAMED IT, in plain words, from orbit\'s side ("call mum",',
  '"check the stock market and tell guru"). KEEP the finding-out part when there is one:',
  '"check the football score and tell guru" — NOT "tell guru the score". Those are different',
  'jobs and only one of them requires going and looking.',
  '',
  'Answer with JSON and nothing else:',
  '  {"errand": null}',
  'or',
  '  {"errand": {"claim": "...", "minutes": 30}}',
  '',
  'Timing — give exactly ONE of these, whichever the person actually expressed:',
  `  "when":    a rough window, one of: ${WINDOW_LIST}`,
  '  "minutes": a delay in minutes, when they said one ("in ten minutes" -> 10, "in an hour" -> 60)',
  '  "at":      a clock time in 24h "HH:MM", when they named one ("7:20pm" -> "19:20")',
  'A number they SAID always beats a rough window — "in seven minutes" is 7, never "soon".',
  '',
  'Optional fields:',
  '  "repeat":  "daily" or "weekly" when they asked for something recurring; omit otherwise',
  '  "subject": who it is for, lowercase first name, when it is clear',
].join('\n');

/** What the judge decided. */
export interface JudgedErrand {
  claim: string;
  when?: string;
  minutes?: number;
  /** 24h "HH:MM" */
  at?: string;
  repeat?: 'daily' | 'weekly' | null;
  subject?: string;
}

/** The one exchange the judge reads. */
export function errandJudgePrompt(utterance: string, reply: string, nowLocal: string): string {
  return `${ERRAND_JUDGE_SYSTEM}\n\n=== NOW ===\n${nowLocal}\n\n`
    + `=== PERSON ===\n${utterance.trim()}\n\n=== ORBIT REPLIED ===\n${reply.trim() || '(said nothing)'}\n\n=== JSON ===`;
}

/**
 * Parse the judge's answer. Anything malformed, or any claim too thin to be a
 * job, is treated as "no errand" — the quiet answer is always the safe one.
 */
export function parseErrandJudgment(raw: string): JudgedErrand | null {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const start = text.indexOf('{');
  if (start < 0) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1)); } catch { return null; }
  const e = (parsed as { errand?: unknown } | null)?.errand;
  if (!e || typeof e !== 'object') return null;
  const o = e as Record<string, unknown>;
  const claim = typeof o.claim === 'string' ? o.claim.trim() : '';
  if (claim.length < 3) return null;

  const out: JudgedErrand = { claim };
  if (typeof o.subject === 'string' && o.subject.trim()) out.subject = o.subject.trim().toLowerCase();
  if (o.repeat === 'daily' || o.repeat === 'weekly') out.repeat = o.repeat;

  // exactly one timing field, in the order of how specific it is
  const mins = typeof o.minutes === 'number' && Number.isFinite(o.minutes) ? o.minutes : null;
  if (mins != null && mins > 0) out.minutes = Math.min(Math.round(mins), 24 * 60);
  else if (typeof o.at === 'string' && /^\d{1,2}:\d{2}$/.test(o.at.trim())) out.at = o.at.trim();
  else if (typeof o.when === 'string' && o.when.trim()) out.when = o.when.trim().toLowerCase();
  else out.when = 'soon';       // it decided there IS an errand but not when — do not lose it
  return out;
}
