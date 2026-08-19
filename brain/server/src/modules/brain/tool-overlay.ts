/**
 * Voice overlay for silent tool-first turns — the head-latency gap narration
 * can't cover: 13% of user turns open with a pure tool call and say NOTHING
 * until it returns (firstSpeech p50 5.2s, p90 23s measured 2026-08-18). A short
 * canned line fills that silence — ONCE per turn, only when the model hasn't
 * spoken yet, and only for tools with no feedback of their own.
 *
 * The lines array IS the classification: tools that already show themselves
 * (body motion, face expression, camera UI) are simply ABSENT — absent/empty ⇒
 * stay silent. Hard-coded on purpose (code owns mechanics; an LLM-generated
 * filler would add the very TTFT this exists to hide). Pure module, no session
 * state — the once-per-turn gate lives with the caller.
 *
 * Known interaction, intended: the overlay ships through #speak, so it counts as
 * "text this step" for the speech-gate — an auto-timing [move] in the SAME step
 * waits for the line's TTS to finish instead of firing immediately. That is the
 * gate's normal words-then-motion pacing applied to real audible words.
 */

/** toolName → 2-3 short spoken lines; picked uniformly at random.
 *  Absent tool (or empty list) = the tool announces itself already → silence.
 *  Deliberately absent: inline_mood / set_face / set_face_style (face changes),
 *  move / move_rover / set_zoom (the body visibly acts),
 *  capture_still (camera UI), keep_quiet / nope (silence is the point),
 *  confirm (its own UI surface). */
export const OVERLAY_LINES: Record<string, string[]> = {
  remind: ['On it — setting that reminder.', 'Okay, noting that down.', 'Setting it now.'],
  errand: ['On it.', 'Let me set that up.', 'Okay, give me a moment.'],
  cancel_errand: ['Okay, cancelling that.', 'Let me take that off the list.'],
  list_errands: ['Let me check my errands.', 'One sec, looking at the list.'],
  remember: ['Got it, remembering that.', 'Noting that down.', 'Okay, filing that away.'],
  forget_memory: ['Okay, forgetting that.', 'Alright, letting that one go.'],
  recall_memory: ['Let me think back…', 'Hmm, one sec — remembering…', 'Let me dig that up.'],
  recollect_face: ['Let me see who that is…', 'One sec, taking a look…'],
  visual_search: ['Let me look around…', 'One sec, having a look…', 'Let me see if I can spot it.'],
  take_photo: ['Okay, taking a photo.', 'One sec — snapping that.', 'Let me get a shot of that.'],
  identify_faces: ['Let me see who that is…', 'Taking a look…'],
  force_get_current: ['Let me take a look.', 'One sec, checking.'],
  get_date_time: ['Let me check the time.', 'One sec.'],
  web_search: ['Let me look that up…', 'Searching…', 'One sec, checking online.'],
  invoke_skill: ['On it…', 'Let me get that going.'],
  run_task: ['Let me get that started.', 'Okay, kicking that off.'],
  write_task: ['Let me set that up.', 'Okay, putting that together.'],
  list_tasks: ['Let me check what’s running.', 'One sec, looking at my tasks.'],
  send_to_slack: ['Sending that off…', 'On it — posting now.'],
  send_to_whatsapp: ['Sending that off…', 'On it — messaging now.'],
  explain_turn: ['Let me retrace that…', 'One sec, thinking back over it.'],
  read_file: ['Let me check that…', 'One sec, reading.'],
  write_file: ['Working on it…', 'One sec, writing that.'],
  edit_file: ['Working on it…', 'One sec, making the change.'],
  run_command: ['Working on it…', 'One sec, running that.'],
  web_fetch: ['Let me pull that up…', 'One sec, fetching it.'],
};

/** PROBE tools: the model may call these while still DECIDING whether an
 *  overheard utterance (followup-window / busy-drain) concerns it at all — its
 *  correct outcome may be silence, so the overlay must not speak first. On an
 *  addressed turn they overlay normally. Committed tools (remind, web_search,
 *  send_to_*…) mean the model has decided to act, so the overlay is safe even
 *  on an overheard turn. */
export const PROBE_TOOLS: ReadonlySet<string> = new Set([
  'recall_memory', 'recollect_face', 'identify_faces', 'force_get_current',
  'get_date_time', 'list_tasks', 'list_errands', 'read_file',
]);

/** A random overlay line for this tool, or undefined ⇒ stay silent. */
export function overlayLineFor(toolName: string): string | undefined {
  const lines = OVERLAY_LINES[toolName];
  if (!lines || lines.length === 0) return undefined;
  return lines[Math.floor(Math.random() * lines.length)];
}
