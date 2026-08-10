import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/station';
import { fmtDuration, relTime, useBots, useNow } from '../lib/useBots';

/**
 * Conductor tab — the per-bot conductor's governable surface
 * (docs/decision-traces/conductor-v1-design.md). One CONDUCTOR per bot governs a set of
 * CONDUCTED things, each either a TASK (a generic spawnable process, e.g. faceFollow) or a
 * BEHAVIOUR (a reaction hardcoded in-place at design time, e.g. wakeUp — woven into the brain).
 * Per bot: each conducted thing's LIVE state (off / running), its KIND, where a behaviour is
 * INSTRUMENTED in the code, and its TUNING variables — editable in real time. Reads
 * GET /api/conductor/:bot for the live state; writes the per-bot tunings back through the
 * config key `conductor` (POST /api/config), which the conductor reads on its next ~1Hz tick.
 *
 * (Distinct from the Tasks tab — that's the low-level running-process view; this is the
 * high-level "which standing intents are armed/running + their knobs".)
 */

interface ConductedView {
  name: string;
  kind: 'task' | 'behaviour';
  desired: 'off' | 'running';
  running: boolean;
  tunings: Record<string, unknown>;
  override: 'run' | 'off' | null;
  /** where a behaviour is hardcoded in the code (kind:'behaviour' only). */
  instrumentedAt: string | null;
  /** the packaged task this conducts (kind:'task' only). */
  taskName: string | null;
  /** the body-lease priority its motion runs at (kind:'task' only) — brain turn (60) and
   *  console (70) always outrank; between conducted tasks, higher briefly wins the body. */
  priority: number | null;
  /** the running instance's live status line (kind:'task', running only) — for
   *  `idle` this names the SLICE spending the cycle: "errands · raising …",
   *  "confirm · asking about …", "moods · bored.sigh". */
  status: string | null;
  /** per-thing activity time-log, newest first: lifecycle transitions + status changes. */
  history: Array<{ ts: number; text: string }>;
}

/** What each tuning knob MEANS, in plain words (shown under the input). Keyed by knob
 *  name — knob names are unique across the conducted things today. */
const KNOB_HELP: Record<string, string> = {
  // shared / faceFollow
  activateAfterMs: 'start only after the bot has been conversation-idle this long — for `idle` this also opens the window for memory consolidation',
  runForMs: 'faceFollow: how long a tracking window may run before it rests',
  idleNoFaceMs: 'faceFollow: nobody visible for this long → stop scanning and go still (a face reopens it instantly)',
  rescanCooldownMs: 'faceFollow: while the room stays empty, do a brief look-around this often',
  // wakeUp
  phrase: 'the wake phrase matched in speech (e.g. "hey orbit")',
  prompt: 'what the bot says when the wake phrase is heard',
  aliases: 'extra names it also wakes on, comma-separated',
  // idle — the moods slice
  bitMinMs: 'shortest pause between idle bits (actual gap is random between min and max; 3× longer in quiet hours)',
  bitMaxMs: 'longest pause between idle bits',
  speakMinGapMs: 'at most one SPOKEN idle line per this interval',
  speakIdleMinMs: 'never speak until this long after the last conversation',
  quietStartHour: 'quiet hours begin (local hour 0–23): only sleepy bits, never speaks. A due errand still gets through if someone spoke in the last 45 min',
  quietEndHour: 'quiet hours end (local hour 0–23). start = end disables quiet hours',
  attentionAfterMs: 'someone must be continuously visible this long before attention bits play (one per visit)',
  wBored: 'relative chance of bored bits — fidgets, sighs, slow looks, seeking company (0 disables)',
  wCurious: 'relative chance of curious bits — tilts, peeks, fly-watching, wondering aloud (0 disables)',
  wAttention: 'relative chance of attention bits when someone is around — perk, double-take, a spoken offer (0 disables)',
  wSleepy: 'relative chance of sleepy bits during quiet hours — droop, nod-off, stir (0 disables)',
  wFlavor: 'relative chance of rare flavor bits — existential musing, puzzlement, loneliness (keep tiny; 0 disables)',
  // idle — the errand + confirm slices
  errandAwakeMs: 'NOT how often errands are checked (that is every ~20s, always). This is the quiet-hours exception: at night a due errand is still raised if someone spoke this recently. Silence closes it, so it can never wake a sleeping house',
  confirmEnabled: 'ask about beliefs it is unsure of at all',
  confirmMaxConfidence: 'only ask about its OWN guesses thinner than this (0–1). Higher = checks more of what it inferred',
  confirmMinAgeMs: 'let a guess settle this long before asking — ordinary use often confirms it first',
};

/**
 * Which SLICE of a conducted thing each knob steers, so `idle` reads as the
 * three jobs it owns rather than as fourteen numbers in a row. Order here is the
 * order the sections render, which is also the priority order the idle task
 * spends its time in.
 */
const KNOB_SECTIONS: Array<{
  id: string; title: string; blurb: string; keys: string[];
  /** restrict to one conducted thing (a keyless explainer would otherwise show on every card) */
  only?: string[];
  /** render even with no matching knobs — for a slice whose policy is deliberately fixed */
  keyless?: boolean;
}> = [
  {
    id: 'window', title: 'when it runs',
    blurb: 'how long the room must be quiet first. Any turn — or the bot listening — stops it immediately, so real work always wins.',
    keys: ['activateAfterMs', 'runForMs', 'idleNoFaceMs', 'rescanCooldownMs'],
  },
  {
    id: 'quiet', title: 'quiet hours',
    blurb: 'the sleeping-house rule, applied to every slice below: moods go sleepy and never speak.',
    keys: ['quietStartHour', 'quietEndHour'],
  },
  {
    id: 'errands', title: 'errands (own clock)',
    blurb: 'errands do NOT wait for the idle window — they are checked every ~20s and fire whenever the bot is not '
      + 'mid-sentence. Quiet hours only GATE them: at night one is still raised if a voice was heard this recently.',
    keys: ['errandAwakeMs'],
  },
  {
    id: 'confirm', title: '1 · confirm',
    blurb: 'asking about a belief it is unsure of. Rare by construction: each one is asked about at most once, ever.',
    keys: ['confirmEnabled', 'confirmMaxConfidence', 'confirmMinAgeMs'],
  },
  {
    id: 'moods-cadence', title: '2 · moods — cadence',
    blurb: 'the fidgets and sighs. Last on purpose, so filler is what yields as real work appears.',
    keys: ['bitMinMs', 'bitMaxMs', 'speakMinGapMs', 'speakIdleMinMs', 'attentionAfterMs', 'freshEventMaxMs'],
  },
  {
    id: 'moods-mix', title: '2 · moods — the mix',
    blurb: 'relative chance of each mood. Set one to 0 to switch that flavour off entirely.',
    keys: ['wBored', 'wCurious', 'wAttention', 'wSleepy', 'wFlavor'],
  },
  {
    id: 'consolidation', title: '3 · consolidation', only: ['idle'], keyless: true,
    blurb: 'memory upkeep — embedding backfill, expiry, the curator — runs in the background whenever this rule says '
      + 'running, so "when it runs" above is its only schedule. Its batch sizes and the once-a-day curator interval are '
      + 'fixed engineering choices with measurements behind them, not household settings, so they are not knobs.',
    keys: [],
  },
  {
    id: 'wake', title: 'the wake phrase',
    blurb: 'what it listens for, and what it says back.',
    keys: ['phrase', 'prompt', 'aliases'],
  },
];

export function Conductor() {
  const bots = useBots();
  const [bot, setBot] = useState<string>('');
  const [views, setViews] = useState<ConductedView[]>([]);
  // the full `conductor` config json { bot: { name: {tunings} } } — we edit + POST it.
  const [cfg, setCfg] = useState<Record<string, Record<string, Record<string, unknown>>>>({});
  const [flash, setFlash] = useState<string | null>(null);

  // pick the first bot once the roster loads.
  useEffect(() => { if (!bot && bots.length) setBot(bots[0]!.name); }, [bots, bot]);

  const refresh = useCallback(() => {
    if (!bot) return;
    api.get<{ conducted: ConductedView[] }>(`/conductor/${encodeURIComponent(bot)}`)
      .then((r) => setViews(r.conducted ?? [])).catch(() => setViews([]));
    api.get<{ entries: Array<{ key: string; value: unknown }> }>('/config')
      .then((r) => {
        const o = r.entries.find((e) => e.key === 'conductor')?.value;
        setCfg((o && typeof o === 'object' ? o : {}) as typeof cfg);
      }).catch(() => {});
  }, [bot]);

  useEffect(() => { refresh(); const t = setInterval(refresh, 2000); return () => clearInterval(t); }, [refresh]);

  // write a single tuning for (bot, name) → merge into the conductor config + POST.
  const setTuning = async (name: string, key: string, value: unknown) => {
    const next = { ...cfg, [bot]: { ...(cfg[bot] ?? {}), [name]: { ...((cfg[bot] ?? {})[name] ?? {}), [key]: value } } };
    setCfg(next);
    try {
      await api.post('/config', { conductor: next });
      setFlash(`saved ${name}.${key}`); setTimeout(() => setFlash(null), 1500);
      refresh();
    } catch { setFlash('save failed'); }
  };

  return (
    <div className="view">
      <h2 className="title">Conductor</h2>
      <p className="subtitle">
        The per-bot <b>conductor</b> governs a set of conducted things — <b>tasks</b> (spawned
        processes) and <b>behaviours</b> (reactions hardcoded in-place) — by tunable rules
        (<code>docs/decision-traces/conductor-v1-design.md</code>). Edits apply live (next ~1 s tick).
      </p>

      <div className="row" style={{ gap: 12, alignItems: 'center', marginBottom: 12 }}>
        <label className="muted">Bot</label>
        <select value={bot} onChange={(e) => setBot(e.target.value)}>
          {bots.map((d) => <option key={d.name} value={d.name}>{d.name}</option>)}
        </select>
        {flash && <span className="muted" style={{ fontSize: 12 }}>{flash}</span>}
      </div>

      {views.length === 0 && <p className="muted">Nothing conducted (bot offline, or the conductor hasn't ticked yet).</p>}

      <div className="cards">
        {views.map((c) => <ConductedCard key={c.name} bot={bot} c={c} onTune={setTuning} onChanged={refresh} />)}
      </div>
    </div>
  );
}

function StatePill({ c }: { c: ConductedView }) {
  // RUNNING (green, actually running) / ARMING (amber, rule wants it but not up yet) /
  // ENABLED (blue, enabled — the rule just isn't met yet, e.g. not idle long enough) /
  // OFF (grey, disabled in tunings or pinned off). "OFF" used to cover ENABLED too,
  // which read as "won't run" when it really meant "waiting for its moment".
  const enabled = c.tunings.enabled !== false && c.override !== 'off';
  const [bg, label, title] = c.running ? ['#2e7d32', 'RUNNING', 'actually running right now']
    : c.desired === 'running' ? ['#b8860b', 'ARMING', 'rule satisfied — starting']
    : enabled ? ['#1d4e89', 'ENABLED', 'enabled — will start by itself when its rule is met (e.g. idle long enough)']
    : ['#444', 'OFF', 'disabled (tunings) or pinned off'];
  return <span title={title} style={{ background: bg, color: '#fff', borderRadius: 6, padding: '2px 8px', fontSize: 11, fontWeight: 700 }}>{label}</span>;
}

function KindTag({ c }: { c: ConductedView }) {
  // a clear task/behaviour badge — the two are governed the same but built differently.
  const isTask = c.kind === 'task';
  const [bg, label] = isTask ? ['#1d4e89', '⚙ TASK'] : ['#5a3e85', '✦ BEHAVIOUR'];
  return <span title={isTask ? 'a spawned process' : 'a reaction hardcoded in-place'}
    style={{ background: bg, color: '#fff', borderRadius: 6, padding: '2px 8px', fontSize: 10, fontWeight: 700 }}>{label}</span>;
}

/**
 * WHICH SLICE is running right now. The idle task reports its status as
 * "<slice> · <detail>"; this splits that back apart so the console answers the
 * two questions a person actually has — is it in idle mode, and what is it
 * doing — instead of showing one dim line of mono text they have to decode.
 */
const SLICES: Record<string, { label: string; icon: string; bg: string; hint: string }> = {
  confirm: { label: 'CONFIRM', icon: '❓', bg: '#1d4e89', hint: 'asking about a belief it is unsure of' },
  moods: { label: 'MOODS', icon: '🎭', bg: '#5a3e85', hint: 'filler — the fidgets that make it look alive' },
  idle: { label: 'WAITING', icon: '○', bg: '#444', hint: 'nothing eligible this cycle' },
};

function IdleNow({ c }: { c: ConductedView }) {
  if (!c.running) {
    return (
      <div style={{ marginTop: 8, padding: '8px 10px', borderRadius: 6, background: '#1a1a1a', border: '1px solid #333' }}>
        <div className="muted" style={{ fontSize: 12 }}>
          <b>not in idle mode</b> — {c.desired === 'running' ? 'starting…'
            : c.tunings.enabled === false || c.override === 'off' ? 'switched off'
            : 'the bot is talking, listening, or has not been quiet long enough'}
        </div>
      </div>
    );
  }
  const raw = (c.status ?? '').trim();
  const cut = raw.indexOf(' · ');
  const head = cut > 0 ? raw.slice(0, cut) : raw;
  const slice = SLICES[head];
  const detail = slice ? (cut > 0 ? raw.slice(cut + 3) : slice.hint) : raw;
  return (
    <div style={{ marginTop: 8, padding: '8px 10px', borderRadius: 6, background: '#12261a', border: '1px solid #2e7d32' }}>
      <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span style={{ color: '#7fd77f', fontSize: 12, fontWeight: 700, letterSpacing: '.04em' }}>◉ IN IDLE MODE</span>
        {slice && (
          <span title={slice.hint} style={{ background: slice.bg, color: '#fff', borderRadius: 6, padding: '2px 8px', fontSize: 10, fontWeight: 700 }}>
            {slice.icon} {slice.label}
          </span>
        )}
      </div>
      <div className="mono" style={{ fontSize: 11, marginTop: 4, color: '#cfe8cf', wordBreak: 'break-word' }}>
        {detail || 'starting up…'}
      </div>
      {/* consolidation has no status line of its own — it runs station-side in the
          same window, so say so rather than leaving it invisible. */}
      <div className="muted" style={{ fontSize: 10, marginTop: 4 }}>memory consolidation is also allowed while this window is open</div>
    </div>
  );
}

function ConductedCard({ bot, c, onTune, onChanged }: {
  bot: string; c: ConductedView; onTune: (name: string, key: string, value: unknown) => void; onChanged: () => void;
}) {
  const now = useNow(); // live tick so the time-log's relative labels don't go stale
  const enabled = c.tunings.enabled !== false;
  const act = async (action: 'run' | 'stop' | 'auto') => {
    try { await api.post(`/conductor/${encodeURIComponent(bot)}/${encodeURIComponent(c.name)}/${action}`, {}); onChanged(); } catch { /* */ }
  };
  return (
    <div className="card" style={{ minWidth: 300 }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <h3 style={{ margin: 0 }}>{c.name}</h3>
          <KindTag c={c} />
        </div>
        <StatePill c={c} />
      </div>
      {/* What `idle` OWNS. It replaced three separate things (moods, consolidation,
          and errands raised from inside the moods loop) that raced for the same
          quiet moments; the order below is the order it spends them in, and the
          point is that filler yields first as real work appears. */}
      {c.name === 'idle' && (
        <div className="muted" style={{ fontSize: 11, marginTop: 6, lineHeight: 1.5 }}>
          what the bot does when left alone, in priority order: <b>confirm</b> (a belief it is
          unsure of, asked as a question) → <b>moods</b> (filler, yields first).
          {' '}Its window also gates memory consolidation.
          {' '}<b>Errands are not run from here</b> — checking one is a cheap query, so they run on
          their own ~20s clock and fire whether or not the bot is idle.
        </div>
      )}
      {/* where it lives in the code — a behaviour is hardcoded in-place; a task is a process. */}
      {c.kind === 'behaviour' && c.instrumentedAt && (
        <div className="muted mono" style={{ fontSize: 10, marginTop: 6, wordBreak: 'break-word' }}>
          instrumented: {c.instrumentedAt}
        </div>
      )}
      {c.kind === 'task' && c.taskName && (
        <div className="muted mono" style={{ fontSize: 10, marginTop: 6 }}
          title="body priority: who drives the body when two things want it — higher briefly wins; a brain turn (60) or the console (70) always preempts">
          task: {c.taskName}{c.priority != null && <> · body&nbsp;@{c.priority}</>}
        </div>
      )}
      {c.name === 'idle' && <IdleNow c={c} />}
      {/* the live status line — what the thing is DOING right now (per-behaviour widget v1). */}
      {c.name !== 'idle' && c.running && c.status && (
        <div className="mono" style={{ fontSize: 11, marginTop: 6, color: '#7fd77f', wordBreak: 'break-word' }}>
          ◉ {c.status}
        </div>
      )}
      {/* the activity time-log — what's been happening (bits performed, track/search/yield
          phases, start/stop transitions), newest first. `?? []` guards a version-skewed
          station response without the history field. */}
      {(c.history ?? []).length > 0 && (
        <div style={{ marginTop: 6, maxHeight: 96, overflowY: 'auto', borderTop: '1px solid #333', paddingTop: 4 }}>
          {(c.history ?? []).slice(0, 12).map((e, i) => (
            <div key={`${e.ts}-${i}`} className="mono muted" style={{ fontSize: 10, lineHeight: 1.5, wordBreak: 'break-word', opacity: i === 0 ? 1 : 0.7 }}>
              <span style={{ color: '#888', marginRight: 6 }}>{relTime(e.ts, now)}</span>{e.text}
            </div>
          ))}
        </div>
      )}
      {/* manual override — RUN NOW forces it on regardless of the rule; STOP forces off;
          AUTO returns to the rule. The current pin (if any) is shown. */}
      <div className="row" style={{ gap: 6, alignItems: 'center', marginTop: 10 }}>
        <button onClick={() => act('run')} style={{ fontSize: 12 }}>▶ Run now</button>
        <button onClick={() => act('stop')} style={{ fontSize: 12 }}>■ Stop</button>
        <button onClick={() => act('auto')} style={{ fontSize: 12 }} disabled={!c.override}>↺ Auto</button>
        {c.override && <span className="muted" style={{ fontSize: 11 }}>pinned: {c.override === 'run' ? 'ON' : 'OFF'}</span>}
      </div>
      <label className="row" style={{ gap: 8, alignItems: 'center', marginTop: 10 }}>
        <input type="checkbox" checked={enabled} onChange={(e) => onTune(c.name, 'enabled', e.target.checked)} />
        <span>enabled</span>
      </label>
      <Knobs c={c} onTune={onTune} />
    </div>
  );
}

/**
 * The tuning knobs, grouped by what they steer. A flat list was fine when a
 * conducted thing did one job; `idle` does three, and an undifferentiated column
 * of numbers gives no clue which of them changes what. Anything the sections
 * don't claim still renders, under "other" — a new knob must never vanish
 * because nobody added it here.
 */
function Knobs({ c, onTune }: { c: ConductedView; onTune: (name: string, k: string, value: unknown) => void }) {
  const entries = Object.entries(c.tunings).filter(([k]) => k !== 'enabled');
  const claimed = new Set(KNOB_SECTIONS.flatMap((s) => s.keys));
  const sections = KNOB_SECTIONS
    .filter((sec) => !sec.only || sec.only.includes(c.name))
    .map((sec) => ({ ...sec, items: entries.filter(([k]) => sec.keys.includes(k)) }))
    .filter((sec) => sec.items.length > 0 || sec.keyless);
  const leftovers = entries.filter(([k]) => !claimed.has(k));

  return (
    <div style={{ marginTop: 8 }}>
      {sections.map((sec) => (
        <section key={sec.id} style={{ marginTop: 12 }}>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: '#9ab' }}>
            {sec.title}
          </div>
          <div className="muted" style={{ fontSize: 11, lineHeight: 1.5, margin: '2px 0 6px' }}>{sec.blurb}</div>
          {sec.items.map(([k, v]) => <Knob key={k} name={c.name} k={k} v={v} onTune={onTune} />)}
        </section>
      ))}
      {leftovers.length > 0 && (
        <section style={{ marginTop: 12 }}>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: '#9ab' }}>other</div>
          {leftovers.map(([k, v]) => <Knob key={k} name={c.name} k={k} v={v} onTune={onTune} />)}
        </section>
      )}
    </div>
  );
}

function Knob({ name, k, v, onTune }: { name: string; k: string; v: unknown; onTune: (name: string, k: string, value: unknown) => void }) {
  const [draft, setDraft] = useState(String(v ?? ''));
  useEffect(() => { setDraft(String(v ?? '')); }, [v]);
  const isNum = typeof v === 'number';
  const isBool = typeof v === 'boolean';
  const commit = () => {
    const value: unknown = isNum ? Number(draft) : draft;
    if (isNum && Number.isNaN(value as number)) return;
    if (value !== v) onTune(name, k, value);
  };
  const isMs = isNum && k.endsWith('Ms');
  const help = KNOB_HELP[k];
  // A boolean knob is a checkbox. Through the text input it would round-trip as
  // the STRING "true", which is truthy either way it is set — a switch that
  // cannot be switched off.
  if (isBool) {
    return (
      <label className="row" style={{ gap: 8, alignItems: 'center', margin: '6px 0' }} title={help}>
        <input type="checkbox" checked={v} onChange={(e) => onTune(name, k, e.target.checked)} />
        <span className="muted mono" style={{ fontSize: 11 }}>{k}</span>
      </label>
    );
  }
  return (
    <div style={{ margin: '6px 0' }}>
      <div className="row" style={{ gap: 8, alignItems: 'center' }}>
        <label className="muted mono" style={{ fontSize: 11, minWidth: 130 }} title={help}>{k}{isMs ? ' (ms)' : ''}</label>
        <input
          value={draft} onChange={(e) => setDraft(e.target.value)}
          onBlur={commit} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }}
          style={{ width: 160 }}
        />
        {/* humanized duration so nobody mentally divides by 60000 */}
        {isMs && <span className="muted mono" style={{ fontSize: 11 }}>= {fmtDuration(Number(draft) || 0)}</span>}
      </div>
      {help && <div className="muted" style={{ fontSize: 10, marginLeft: 138, marginTop: 1, maxWidth: 340, lineHeight: 1.4 }}>{help}</div>}
    </div>
  );
}
