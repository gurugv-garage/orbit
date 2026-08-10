import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/station';
import { useBots, useNow, relTime } from '../lib/useBots';

/**
 * Memory — the bot's belief store (docs/inprogress/memory-v2.md). The console
 * over /api/perception/memory*.
 *
 * v2's model IS this page's information architecture. Four things the old flat
 * list couldn't show, each answering a question that used to need trace
 * archaeology:
 *
 *   • BOTH AXES with a trajectory — confidence (is it true) and importance
 *     (does it matter) are separate columns, with the delta since the last op
 *     and a sparkline from the op log. Reinforcement is in-place, so without
 *     this a belief's numbers just silently change.
 *   • "WHAT WOULD A TURN SEE?" — runs the real ranker and shows the per-term
 *     score breakdown with the passive-slice cut marked. "Why didn't X surface?"
 *     is a query away instead of an obs dig.
 *   • THE OPS LOG — every write the store made, including the automatic ones
 *     (extractor admissions AND rejections, curator applies, backfills, purges).
 *   • CURATOR + MAINTENANCE — a dry-run's decisions with the model's reasons and
 *     the guards' refusals, applied only on approval; plus what the last tick did.
 */

type BeliefType = 'person' | 'preference' | 'fact' | 'event' | 'place' | 'trait';
type Derivation = 'observed' | 'derived';
type Status = 'active' | 'revised' | 'forgotten';
const TYPES: BeliefType[] = ['person', 'preference', 'fact', 'event', 'place', 'trait'];

interface ScoreParts { relevance: number; importance: number; recency: number; observed: number; hints: number }
interface Belief {
  id: string; type: BeliefType; subject: string; claim: string;
  confidence: number; importance: number; derivation: Derivation; status: Status;
  createdAt: number; validFrom: number; validTo: number | null; supersedes: string | null;
  lastRecalledAt: number | null; mediaRef: string | null; embedModel: string | null;
  score?: number; parts?: ScoreParts;
}
interface BeliefView {
  count: number; subjects: string[]; beliefs: Belief[];
  coverage: { embedded: number; total: number }; embedModel: string;
  ranked: boolean; embeddedQuery?: boolean; passiveCut?: { topK: number; minScore: number };
}
interface LineageEdge { sourceKind: string; sourceId: string }
interface Op {
  ts: number; beliefId: string; op: string; actor: string;
  confBefore: number | null; confAfter: number | null;
  impBefore: number | null; impAfter: number | null; note: string;
}
interface Errand {
  id: string; claim: string; subject: string; window: string; dueAt: number;
  repeat: string | null; due: boolean; validTo: number | null;
  times: number; lastAt: number | null;
  occurrences: Array<{ at: number; outcome: string; note: string }>;
}
interface VectorInfo { model: string | null; dim: number; norm: number; preview: number[] }
interface Detail { belief: Belief; vector: VectorInfo | null; lineage: LineageEdge[]; ops: Op[] }

/** The stored vector as a heat strip — 64 of its dimensions, blue for negative,
 *  green for positive. Not analysis, just proof: you can see at a glance that a
 *  belief really is embedded, and that two similar claims look alike. */
function VectorStrip({ v }: { v: VectorInfo }) {
  const max = Math.max(...v.preview.map((x) => Math.abs(x))) || 1;
  return (
    <div className="mem-vec">
      <div className="mem-vec-strip">
        {v.preview.map((x, i) => (
          <span key={i} style={{
            background: x >= 0 ? 'var(--good)' : 'var(--accent)',
            opacity: Math.max(0.08, Math.abs(x) / max),
          }} />
        ))}
      </div>
      <div className="mem-vec-meta dim mono">
        {v.model} · {v.dim}d · ‖v‖ {v.norm.toFixed(3)} · showing {v.preview.length}
      </div>
    </div>
  );
}
interface CuratorDecision { action: string; ids: string[]; claim?: string; reason?: string }
interface CuratorRun {
  dry: boolean;
  plan: { decisions: CuratorDecision[]; refusals: Array<{ decision: CuratorDecision; why: string }> };
  applied?: { forgotten: number; merged: number; kept: number; refused: number };
}
/** /memory/sweep answers with proposals across many batches, NOT a single plan. */
interface SweepRun {
  dry: boolean; batches: number; forgotten: number; merged: number; refused: number;
  proposals: CuratorDecision[];
}
/** Normalize a sweep into the shape the curator panel renders. */
const sweepAsRun = (s: SweepRun): CuratorRun => ({
  dry: s.dry,
  plan: { decisions: s.proposals, refusals: [] },
  applied: s.dry ? undefined : { forgotten: s.forgotten, merged: s.merged, kept: 0, refused: s.refused },
});
interface Tick {
  backfilled: number; purged: number; opsTrimmed: number; deferred: string | null;
  curated: { forgotten: number; merged: number; refused: number } | null;
  integrity: { orphanLineage: number; danglingSupersedes: number; mixedEmbedModels: number };
  ms: number;
}

const TYPE_TONE: Record<BeliefType, string> = {
  person: 'var(--accent-2)', preference: 'var(--good)', fact: 'var(--accent)',
  event: 'var(--warn)', place: 'var(--accent)', trait: 'var(--accent-2)',
};

/** Axis trajectory from this belief's ops, oldest→newest (for the sparkline). */
function trail(ops: Op[], pick: (o: Op) => number | null): number[] {
  const pts = ops.slice().reverse().map(pick).filter((n): n is number => n != null);
  return pts;
}

/** A tiny inline sparkline — no chart lib for six points. */
function Spark({ points, tone }: { points: number[]; tone: string }) {
  if (points.length < 2) return null;
  const w = 34, h = 12;
  const d = points.map((p, i) => `${(i / (points.length - 1)) * w},${h - Math.max(0, Math.min(1, p)) * h}`).join(' ');
  return <svg className="mem-spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
    <polyline points={d} fill="none" stroke={tone} strokeWidth="1.2" />
  </svg>;
}

/** The signed change of an axis on its most recent op, if it moved. */
function delta(ops: Op[], before: (o: Op) => number | null, after: (o: Op) => number | null): number | null {
  for (const o of ops) {
    const b = before(o), a = after(o);
    if (b != null && a != null && Math.abs(a - b) > 0.001) return a - b;
  }
  return null;
}

function Axis({ label, value, d, tone, points }: {
  label: string; value: number; d: number | null; tone: string; points: number[];
}) {
  return (
    <span className="mem-axis" title={`${label} ${value.toFixed(2)}`}>
      <span className="mem-axis-label">{label}</span>
      <span className="mem-axis-val">{value.toFixed(2)}</span>
      {d != null && (
        <span className={`mem-axis-d ${d > 0 ? 'up' : 'down'}`}>{d > 0 ? '▲' : '▼'}{Math.abs(d).toFixed(2).slice(1)}</span>
      )}
      <Spark points={points} tone={tone} />
    </span>
  );
}

export function Memory() {
  const bots = useBots();
  const now = useNow(15000);

  const [bot, setBot] = useState('');
  const [data, setData] = useState<BeliefView | null>(null);
  const [sel, setSel] = useState<Detail | null>(null);
  const [tab, setTab] = useState<'beliefs' | 'errands' | 'ops' | 'curator'>('beliefs');
  const [errands, setErrands] = useState<Errand[]>([]);

  // filters / the ranker preview query
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<BeliefType | ''>('');
  const [subjectFilter, setSubjectFilter] = useState('');
  const [includeInactive, setIncludeInactive] = useState(false);

  // ops stream
  const [ops, setOps] = useState<Op[]>([]);
  const [opFilter, setOpFilter] = useState('');
  const [actorFilter, setActorFilter] = useState('');

  // curator + maintenance
  const [run, setRun] = useState<CuratorRun | null>(null);
  const [busy, setBusy] = useState('');
  const [tick, setTick] = useState<Tick | null>(null);

  const [adding, setAdding] = useState(false);
  const [add, setAdd] = useState<{ claim: string; type: BeliefType; subject: string }>(
    { claim: '', type: 'fact', subject: '' });
  const [editing, setEditing] = useState(false);
  const [edit, setEdit] = useState<{ claim: string; subject: string }>({ claim: '', subject: '' });

  useEffect(() => { if (!bot && bots.length) setBot(bots[0]!.name); }, [bots, bot]);

  const load = useCallback(async (d = bot, q = query) => {
    if (!d) return;
    const u = new URL('/api/perception/memory', location.origin);
    u.searchParams.set('bot', d);
    if (q.trim()) u.searchParams.set('q', q.trim());
    if (typeFilter) u.searchParams.set('type', typeFilter);
    if (subjectFilter) u.searchParams.set('subject', subjectFilter);
    if (includeInactive) u.searchParams.set('inactive', '1');
    try {
      const r = await fetch(u.toString());
      if (r.ok) setData(await r.json() as BeliefView);
    } catch { /* station down */ }
  }, [bot, query, typeFilter, subjectFilter, includeInactive]);   // eslint-disable-line react-hooks/exhaustive-deps

  const loadErrands = useCallback(async () => {
    if (!bot) return;
    try {
      const r = await fetch(`/api/perception/memory/errands?bot=${encodeURIComponent(bot)}`);
      if (r.ok) setErrands(((await r.json()) as { errands: Errand[] }).errands);
    } catch { /* station down */ }
  }, [bot]);

  const loadOps = useCallback(async () => {
    if (!bot) return;
    const u = new URL('/api/perception/memory/ops', location.origin);
    u.searchParams.set('bot', bot);
    u.searchParams.set('limit', '150');
    if (opFilter) u.searchParams.set('op', opFilter);
    if (actorFilter) u.searchParams.set('actor', actorFilter);
    try {
      const r = await fetch(u.toString());
      if (r.ok) setOps(((await r.json()) as { ops: Op[] }).ops);
    } catch { /* ignore */ }
  }, [bot, opFilter, actorFilter]);

  // Re-load on filter/bot changes immediately, but DEBOUNCE the free-text query:
  // it drives a ranked request (and, on the remote embedder, a billed embed call),
  // so firing per keystroke was one of each per character typed.
  useEffect(() => { void load(); }, [bot, typeFilter, subjectFilter, includeInactive]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const t = setTimeout(() => { void load(); }, 350);
    return () => clearTimeout(t);
  }, [query]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (tab === 'ops') void loadOps(); }, [tab, loadOps]);
  // the errand count drives the tab badge, so it loads regardless of which tab is open
  useEffect(() => { void loadErrands(); }, [loadErrands, data]);
  useEffect(() => { setSel(null); setRun(null); setTick(null); }, [bot]);

  const inspect = async (id: string) => {
    setEditing(false);
    try {
      const r = await fetch(`/api/perception/memory/item/${encodeURIComponent(id)}?bot=${encodeURIComponent(bot)}`);
      if (r.ok) setSel(await r.json() as Detail);
    } catch { /* ignore */ }
  };

  const submitAdd = async () => {
    if (!add.claim.trim() || !bot) return;
    await api.post('/perception/memory', {
      bot, claim: add.claim.trim(), type: add.type, subject: add.subject.trim() || undefined,
    });
    setAdd({ claim: '', type: 'fact', subject: '' });
    setAdding(false);
    void load();
  };

  const submitEdit = async () => {
    if (!sel) return;
    const patch: Record<string, unknown> = { bot };
    if (edit.claim.trim() && edit.claim.trim() !== sel.belief.claim) patch.claim = edit.claim.trim();
    if (edit.subject.trim() !== sel.belief.subject) patch.subject = edit.subject.trim();
    const r = await api.patch<{ ok: boolean; id: string | null }>(
      `/perception/memory/item/${encodeURIComponent(sel.belief.id)}`, patch);
    setEditing(false);
    await load();
    if (r.id) void inspect(r.id); else setSel(null);
  };

  const forget = async (id: string) => {
    await fetch(`/api/perception/memory/item/${encodeURIComponent(id)}?bot=${encodeURIComponent(bot)}`, { method: 'DELETE' });
    setSel(null);
    void load();
  };

  const reinforce = async (id: string) => {
    await api.post(`/perception/memory/item/${encodeURIComponent(id)}/reinforce`, { bot });
    void inspect(id); void load();
  };

  const curate = async (dry: boolean) => {
    if (!bot) return;
    setBusy(dry ? 'dry-run' : 'applying');
    try {
      setRun(await api.post<CuratorRun>(`/perception/memory/curate?bot=${encodeURIComponent(bot)}&dry=${dry ? 1 : 0}`, {}));
      if (!dry) void load();
    } finally { setBusy(''); }
  };

  const maintain = async () => {
    if (!bot) return;
    setBusy('maintaining');
    try {
      setTick(await api.post<Tick>(`/perception/memory/maintain?bot=${encodeURIComponent(bot)}&force=1`, {}));
      void load();
    } finally { setBusy(''); }
  };

  const rows = data?.beliefs ?? [];
  const subjects = useMemo(() => data?.subjects ?? [], [data]);
  const cut = data?.passiveCut;

  return (
    <section className="mem">
      <style>{CSS}</style>

      <header className="mem-head">
        <div>
          <h2 className="title">Memory</h2>
          <p className="subtitle">What the bot believes — two axes: how sure it is, and how much it matters.</p>
        </div>
        <label className="mem-botpick">
          <span>bot</span>
          <select value={bot} onChange={(e) => setBot(e.target.value)}>
            {bots.length === 0 && <option value="">no bots</option>}
            {bots.map((d) => <option key={d.name} value={d.name}>{d.name}</option>)}
          </select>
        </label>
      </header>

      {/* maintenance strip — the store's health at a glance */}
      <div className="mem-strip">
        <span className="mem-stat"><b>{data?.count ?? 0}</b> beliefs</span>
        <span className="mem-stat" title={`semantically searchable under ${data?.embedModel ?? '—'}`}>
          <b>{data?.coverage.embedded ?? 0}</b>/{data?.coverage.total ?? 0} embedded
          <span className="dim mono"> {data?.embedModel}</span>
        </span>
        {tick && (
          <span className="mem-stat">
            last tick: backfilled <b>{tick.backfilled}</b>, purged <b>{tick.purged}</b>
            {tick.curated ? `, curator −${tick.curated.forgotten}/⊕${tick.curated.merged}` : ''}
            {tick.deferred ? <span className="warn"> · {tick.deferred}</span> : ''}
          </span>
        )}
        <span className="mem-strip-sep" />
        <button className="mini" disabled={!!busy} onClick={() => void maintain()}>
          {busy === 'maintaining' ? '…' : 'run maintenance'}
        </button>
      </div>

      <div className="mem-tabs">
        {(['beliefs', 'errands', 'ops', 'curator'] as const).map((t) => (
          <button key={t} className={`mem-tab ${tab === t ? 'on' : ''}`} onClick={() => setTab(t)}>
            {t === 'ops' ? 'operations log' : t}
            {t === 'errands' && errands.length > 0 && (
              <span className={`mem-badge ${errands.some((e) => e.due) ? 'due' : ''}`}>
                {errands.filter((e) => e.due).length || errands.length}
              </span>
            )}
          </button>
        ))}
      </div>

      {tab === 'beliefs' && <>
        <div className="mem-bar">
          <input className="mem-search" value={query}
            placeholder="what would a turn see? — type what someone might say, e.g. “what's special about today”"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') void load(bot, query); }} />
          {query && <button className="mem-ghost" onClick={() => { setQuery(''); void load(bot, ''); }}>clear</button>}
          <button className="mem-add-btn" onClick={() => setAdding((v) => !v)}>{adding ? '×' : '+ remember'}</button>
        </div>

        {data?.ranked && (
          <div className="mem-ranknote">
            ranked by relevance × importance × recency × provenance
            {data.embeddedQuery === false && query && <span className="warn"> · query not embedded (embedder down) — ranking without relevance</span>}
            {cut && <span className="dim"> · the passive slice takes the top {cut.topK} above {cut.minScore}</span>}
          </div>
        )}

        <div className="mem-chips">
          <button className={`mem-chip ${!typeFilter ? 'on' : ''}`} onClick={() => setTypeFilter('')}>all</button>
          {TYPES.map((t) => (
            <button key={t} className={`mem-chip ${typeFilter === t ? 'on' : ''}`}
              style={typeFilter === t ? { color: TYPE_TONE[t], borderColor: TYPE_TONE[t] } : undefined}
              onClick={() => setTypeFilter((p) => (p === t ? '' : t))}>{t}</button>
          ))}
          <span className="mem-chip-sep" />
          <button className={`mem-chip ${includeInactive ? 'on' : ''}`} onClick={() => setIncludeInactive((v) => !v)}>
            history
          </button>
        </div>

        {subjects.length > 0 && (
          <div className="mem-subjects">
            <span className="mem-subjects-label">about</span>
            {subjects.map((s) => (
              <button key={s} className={`mem-subj ${subjectFilter === s ? 'on' : ''}`}
                onClick={() => setSubjectFilter((p) => (p === s ? '' : s))}>{s}</button>
            ))}
          </div>
        )}

        {adding && (
          <div className="mem-form">
            <input className="mem-form-claim" autoFocus placeholder="the belief, in the third person — e.g. “guru prefers tea”"
              value={add.claim} onChange={(e) => setAdd({ ...add, claim: e.target.value })}
              onKeyDown={(e) => { if (e.key === 'Enter') void submitAdd(); }} />
            <select value={add.type} onChange={(e) => setAdd({ ...add, type: e.target.value as BeliefType })}>
              {TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <input className="mem-form-sm" placeholder="subject" value={add.subject}
              onChange={(e) => setAdd({ ...add, subject: e.target.value })} />
            <button className="primary" disabled={!add.claim.trim()} onClick={() => void submitAdd()}>remember</button>
            <span className="dim mem-form-note">stored as told — conf 0.95</span>
          </div>
        )}

        <div className="mem-body">
          <div className="mem-list">
            {rows.length === 0
              ? <div className="empty">{bot ? 'nothing here yet' : 'pick a bot'}</div>
              : rows.map((m, i) => {
                const belowCut = data?.ranked && cut && m.score != null && m.score < cut.minScore;
                const cutHere = data?.ranked && cut && i === cut.topK && rows.length > cut.topK;
                return (
                  <div key={m.id}>
                    {cutHere && <div className="mem-cut"><span>passive slice ends — a turn sees the {cut.topK} above this</span></div>}
                    <button className={`mem-row ${sel?.belief.id === m.id ? 'sel' : ''} st-${m.status} ${belowCut ? 'below' : ''}`}
                      onClick={() => void inspect(m.id)}>
                      <span className="mem-pill" style={{ color: TYPE_TONE[m.type], borderColor: TYPE_TONE[m.type] }}>{m.type}</span>
                      <span className={`mem-src ${m.derivation}`}>{m.derivation === 'observed' ? 'told' : 'noticed'}</span>
                      {errands.some((e) => e.id === m.id) && (
                        <span className={`mem-errand-dot ${errands.find((e) => e.id === m.id)?.due ? 'due' : ''}`}
                          title={errands.find((e) => e.id === m.id)?.due ? 'errand — due now' : 'errand — waiting for its window'}>⏰</span>
                      )}
                      {m.mediaRef
                        ? <img className="mem-thumb" alt="evidence"
                            src={`/api/perception/memory/media/${encodeURIComponent(bot)}/${m.mediaRef}`} />
                        : <span className="mem-thumb mem-thumb-none" aria-hidden="true" />}
                      <span className="mem-claim">{m.claim}</span>
                      {m.subject && <span className="mem-subj-tag">{m.subject}</span>}
                      <span className={`mem-status st-${m.status}`}>{m.status}</span>
                      <span className="mem-when" title={
                        `learned ${new Date(m.createdAt).toLocaleString()}`
                        + `\neffective from ${new Date(m.validFrom).toLocaleString()}`
                        + (m.validTo ? `\nvalid until ${new Date(m.validTo).toLocaleString()}` : '\nstill valid')
                        + (m.lastRecalledAt ? `\nlast recalled ${new Date(m.lastRecalledAt).toLocaleString()}` : '\nnever recalled')}>
                        {relTime(m.validFrom, now)}{m.validTo ? ` → ${relTime(m.validTo, now)}` : ''}
                      </span>
                      <span className="mem-axes">
                        <span className="mem-mini-axis" title={`confidence ${m.confidence.toFixed(2)}`}>
                          <span className="mem-mini-bar conf" style={{ width: `${Math.round(m.confidence * 100)}%` }} /></span>
                        <span className="mem-mini-axis" title={`importance ${m.importance.toFixed(2)}`}>
                          <span className="mem-mini-bar imp" style={{ width: `${Math.round(m.importance * 100)}%` }} /></span>
                      </span>
                      {m.score != null && <span className="mem-score mono" title={m.parts
                        ? `relevance ${m.parts.relevance.toFixed(2)} · importance ${m.parts.importance.toFixed(2)} · recency ${m.parts.recency.toFixed(2)} · told ${m.parts.observed.toFixed(2)} · hints ${m.parts.hints.toFixed(2)}`
                        : ''}>{m.score.toFixed(2)}</span>}
                    </button>
                    {sel?.belief.id === m.id && (
                      <div className="mem-expand">
                        <div className="mem-expand-claim">{m.claim}</div>
                        <dl className="mem-expand-kv">
                          <dt>id</dt><dd className="mono">{m.id.slice(0, 8)}</dd>
                          <dt>kind</dt><dd>{m.type}{m.subject ? ` · ${m.subject}` : ''}</dd>
                          <dt>source</dt><dd>{m.derivation === 'observed' ? 'someone told it' : 'worked out from perception'}</dd>
                          <dt>status</dt><dd className={`st-${m.status}`}>{m.status}</dd>
                          <dt>confidence</dt><dd>{m.confidence.toFixed(2)}</dd>
                          <dt>importance</dt><dd>{m.importance.toFixed(2)}</dd>
                          <dt>learned</dt><dd>{new Date(m.createdAt).toLocaleString()}</dd>
                          <dt>in effect</dt><dd>
                            {new Date(m.validFrom).toLocaleString()}
                            {m.validTo ? ` → ${new Date(m.validTo).toLocaleString()}` : ' → still current'}
                          </dd>
                          <dt>recalled</dt><dd>{m.lastRecalledAt ? new Date(m.lastRecalledAt).toLocaleString() : 'never'}</dd>
                          <dt>embedded</dt><dd>{m.embedModel
                            ? <span className="mono">{m.embedModel}</span>
                            : <span className="dim">queued</span>}</dd>
                          {m.supersedes && <><dt>supersedes</dt><dd className="mono">{m.supersedes.slice(0, 8)}</dd></>}
                          {m.mediaRef && <><dt>image</dt><dd className="mono">{m.mediaRef}</dd></>}
                        </dl>
                        {sel.vector && <VectorStrip v={sel.vector} />}
                      </div>
                    )}
                    {sel?.belief.id === m.id && m.parts && (
                      <div className="mem-parts">
                        {(['relevance', 'importance', 'recency', 'observed', 'hints'] as const).map((k) => (
                          <span key={k} className="mem-part">
                            <span className="mem-part-k">{k === 'observed' ? 'told' : k}</span>
                            <span className="mem-part-bar"><span style={{ width: `${Math.round((m.parts![k] / (m.score || 1)) * 100)}%` }} /></span>
                            <span className="mem-part-v mono">{m.parts![k].toFixed(2)}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
          </div>

          {sel ? (
            <aside className="mem-detail">
              <div className="mem-detail-top">
                <span className="mem-detail-eyebrow">why I believe this</span>
                <div className="mem-detail-actions">
                  {sel.belief.status === 'active' && <>
                    <button className="mini" onClick={() => { setEdit({ claim: sel.belief.claim, subject: sel.belief.subject }); setEditing(true); }}>✎ revise</button>
                    <button className="mini" title="more evidence: confidence up, importance nudged" onClick={() => void reinforce(sel.belief.id)}>+ reinforce</button>
                  </>}
                  <button className="mini ghost" onClick={() => setSel(null)}>×</button>
                </div>
              </div>

              <blockquote className="mem-quote">“{sel.belief.claim}”</blockquote>

              {sel.belief.mediaRef && (
                <img className="mem-media" alt="what the bot saw when it formed this belief"
                  src={`/api/perception/memory/media/${encodeURIComponent(bot)}/${sel.belief.mediaRef}`} />
              )}

              <div className="mem-axes-full">
                <Axis label="confidence" value={sel.belief.confidence} tone="var(--accent)"
                  d={delta(sel.ops, (o) => o.confBefore, (o) => o.confAfter)}
                  points={trail(sel.ops, (o) => o.confAfter)} />
                <Axis label="importance" value={sel.belief.importance} tone="var(--good)"
                  d={delta(sel.ops, (o) => o.impBefore, (o) => o.impAfter)}
                  points={trail(sel.ops, (o) => o.impAfter)} />
              </div>

              <dl className="mem-kv">
                <dt>kind</dt><dd>{sel.belief.type}{sel.belief.subject ? ` · ${sel.belief.subject}` : ''}</dd>
                <dt>source</dt><dd>{sel.belief.derivation === 'observed' ? 'someone told it' : 'worked out from perception'}</dd>
                <dt>status</dt><dd className={`st-${sel.belief.status}`}>{sel.belief.status}</dd>
                <dt>learned</dt><dd title={new Date(sel.belief.createdAt).toLocaleString()}>{relTime(sel.belief.createdAt, now)}</dd>
                <dt>in effect</dt><dd title={new Date(sel.belief.validFrom).toLocaleString()}>
                  from {relTime(sel.belief.validFrom, now)}
                  {sel.belief.validTo
                    ? <> until <span className="warn">{relTime(sel.belief.validTo, now)}</span></>
                    : <span className="dim"> · still current</span>}
                </dd>
                <dt>recalled</dt><dd>{sel.belief.lastRecalledAt ? relTime(sel.belief.lastRecalledAt, now) : <span className="dim">never</span>}</dd>
                <dt>id</dt><dd className="mono mem-id" title={sel.belief.id}>{sel.belief.id}</dd>
                {sel.belief.supersedes && (
                  <><dt>supersedes</dt>
                    <dd><button className="mem-link mono" onClick={() => void inspect(sel.belief.supersedes!)}>
                      {sel.belief.supersedes.slice(0, 8)}…</button></dd></>
                )}
              </dl>

              <div className="mem-detail-eyebrow">embedding</div>
              {sel.vector
                ? <VectorStrip v={sel.vector} />
                : <div className="dim mem-lin-empty">not embedded yet — queued for the next maintenance tick</div>}

              <div className="mem-detail-eyebrow">lineage</div>
              {sel.lineage.length === 0
                ? <div className="dim mem-lin-empty">told directly — no perception source</div>
                : <ul className="mem-lin">{sel.lineage.map((e, i) => {
                  // a folded belief is inspectable in place; a snapshot opens the
                  // Studio at the moment it came from
                  if (e.sourceKind === 'belief') {
                    return <li key={i}><button className="mem-link mono"
                      title="open the belief this was folded from (it is forgotten, but its history remains)"
                      onClick={() => { setIncludeInactive(true); void inspect(e.sourceId); }}>
                      belief:{e.sourceId.slice(0, 8)}…</button></li>;
                  }
                  if (e.sourceKind === 'snapshot') {
                    const at = e.sourceId.split('@')[1] ?? '';
                    return <li key={i}><a className="mem-link mono" href={`/#perception?at=${encodeURIComponent(at)}`}
                      title="open the Perception Studio around this moment">{e.sourceId}</a></li>;
                  }
                  return <li key={i} className="mono">{e.sourceKind}<span className="dim">:</span>{e.sourceId}</li>;
                })}</ul>}

              <div className="mem-detail-eyebrow">history</div>
              <ul className="mem-ops-mini">
                {sel.ops.map((o, i) => (
                  <li key={i}>
                    <span className={`mem-op op-${o.op}`}>{o.op}</span>
                    <span className="dim mono">{o.actor}</span>
                    <span className="dim">{relTime(o.ts, now)}</span>
                    {o.note && <span className="mem-op-note">{o.note}</span>}
                  </li>
                ))}
              </ul>

              {editing && (
                <div className="mem-edit">
                  <textarea className="mem-edit-claim" value={edit.claim}
                    onChange={(e) => setEdit({ ...edit, claim: e.target.value })} />
                  <div className="row">
                    <input className="mem-form-sm" placeholder="subject" value={edit.subject}
                      onChange={(e) => setEdit({ ...edit, subject: e.target.value })} />
                    <button className="primary" onClick={() => void submitEdit()}>save (supersede)</button>
                    <button className="mini ghost" onClick={() => setEditing(false)}>cancel</button>
                  </div>
                </div>
              )}

              {sel.belief.status === 'active' && !editing && (
                <button className="mem-forget" onClick={() => void forget(sel.belief.id)}>forget this</button>
              )}
            </aside>
          ) : (
            <aside className="mem-detail mem-detail-empty">
              <div className="dim">select a belief to see its axes, evidence, and history</div>
            </aside>
          )}
        </div>
      </>}

      {tab === 'errands' && (
        <div className="mem-errands">
          <p className="dim mem-cur-intro">
            Things someone asked the bot to do later — a row, not a process. Not only reminders:
            "check the news in ten minutes and tell me" is an errand too. The stored words are the
            JOB; when the time comes they are handed back to the model, which decides then how to
            carry it out. Timing is a coarse window and it fires at the next moment nobody is
            mid-sentence, so it waits out a conversation rather than interrupting. Cancelling
            removes it completely, history included.
          </p>
          {errands.length === 0
            ? <div className="empty">nothing pending</div>
            : <div className="mem-list">{errands.map((e) => (
              <div key={e.id} className={`mem-errand ${e.due ? 'due' : ''}`}>
                <div className="mem-errand-top">
                  <span className="mem-errand-when">{e.due ? 'DUE NOW' : e.window}</span>
                  <span className="mem-errand-claim">{e.claim}</span>
                  {e.repeat && <span className="mem-pill">{e.repeat}</span>}
                  {e.subject && <span className="mem-subj-tag">{e.subject}</span>}
                  <span className="mem-chip-sep" />
                  <button className="mini ghost" title="cancel it and everything about it"
                    onClick={() => { void fetch(`/api/perception/memory/errands/${encodeURIComponent(e.id)}?bot=${encodeURIComponent(bot)}`,
                      { method: 'DELETE' }).then(() => { void loadErrands(); void load(); }); }}>clear</button>
                </div>
                <div className="mem-errand-meta dim">
                  {e.due ? 'window opened ' : 'opens '}{relTime(e.dueAt, now)}
                  {e.times > 0
                    ? ` · raised ${e.times}×, last ${relTime(e.lastAt!, now)}`
                    : ' · never raised yet'}
                  {e.validTo ? ` · expires ${relTime(e.validTo, now)}` : ' · no expiry (recurring)'}
                  <span className="mono"> · {e.id.slice(0, 8)}</span>
                </div>
                {e.occurrences.length > 0 && (
                  <div className="mem-errand-occ">
                    {e.occurrences.map((o, i) => (
                      <span key={i} className="mem-occ" title={new Date(o.at).toLocaleString()}>
                        {relTime(o.at, now)}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            ))}</div>}
        </div>
      )}

      {tab === 'ops' && (
        <div className="mem-ops-wrap">
          <div className="mem-chips">
            <button className={`mem-chip ${!opFilter ? 'on' : ''}`} onClick={() => setOpFilter('')}>all ops</button>
            {['remember', 'revise', 'reinforce', 'forget', 'merge', 'purge', 'migrate'].map((o) => (
              <button key={o} className={`mem-chip ${opFilter === o ? 'on' : ''}`}
                onClick={() => setOpFilter((p) => (p === o ? '' : o))}>{o}</button>
            ))}
            <span className="mem-chip-sep" />
            <input className="mem-form-sm" placeholder="actor" value={actorFilter}
              onChange={(e) => setActorFilter(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void loadOps(); }} />
            <button className="mini" onClick={() => void loadOps()}>refresh</button>
          </div>
          <table className="mem-ops">
            <tbody>
              {ops.length === 0 && <tr><td className="dim">no operations recorded</td></tr>}
              {ops.map((o, i) => (
                <tr key={i} className={o.note.startsWith('rejected:') ? 'rejected' : ''}>
                  <td className="dim nowrap">{relTime(o.ts, now)}</td>
                  <td><span className={`mem-op op-${o.op}`}>{o.op}</span></td>
                  <td className="mono dim nowrap">{o.actor}</td>
                  <td className="mono">
                    {o.beliefId !== '-'
                      ? <button className="mem-link mono" onClick={() => { setTab('beliefs'); void inspect(o.beliefId); }}>{o.beliefId.slice(0, 8)}</button>
                      : <span className="dim">—</span>}
                  </td>
                  <td className="mem-op-axes mono dim">
                    {o.confBefore != null && o.confAfter != null && o.confBefore !== o.confAfter
                      && <span>conf {o.confBefore.toFixed(2)}→{o.confAfter.toFixed(2)}</span>}
                    {o.impBefore != null && o.impAfter != null && o.impBefore !== o.impAfter
                      && <span> imp {o.impBefore.toFixed(2)}→{o.impAfter.toFixed(2)}</span>}
                  </td>
                  <td className="mem-op-note">{o.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {tab === 'curator' && (
        <div className="mem-curator">
          <p className="dim mem-cur-intro">
            The curator reads every belief and proposes what to forget or merge. It runs DRY first —
            nothing changes until you apply it. Beliefs someone told the bot can be merged but never
            auto-forgotten, and a single pass can never forget more than 40% of the store.
          </p>
          <div className="row">
            <button className="primary" disabled={!!busy || !bot} onClick={() => void curate(true)}>
              {busy === 'dry-run' ? 'thinking…' : 'dry run'}
            </button>
            <button className="mini" disabled={!run || !!busy || !run.plan.decisions.length}
              onClick={() => void curate(false)}>
              {busy === 'applying' ? 'applying…' : `apply ${run?.plan.decisions.length ?? 0} decision${run?.plan.decisions.length === 1 ? '' : 's'}`}
            </button>
            <button className="mini ghost" disabled={!!busy || !bot} title="retire derived beliefs the admission gate would refuse today"
              onClick={() => { setBusy('pruning'); void api.post(`/perception/memory/prune?bot=${encodeURIComponent(bot)}&dry=0`, {})
                .then(() => load()).finally(() => setBusy('')); }}>
              {busy === 'pruning' ? 'pruning…' : 'prune below gate'}
            </button>
            <button className="mini ghost" disabled={!!busy || !bot} title="run the curator over the WHOLE store, not just one batch"
              onClick={() => { setBusy('sweeping'); void api.post<SweepRun>(`/perception/memory/sweep?bot=${encodeURIComponent(bot)}&dry=1`, {})
                .then((r) => setRun(sweepAsRun(r))).then(() => load()).finally(() => setBusy('')); }}>
              {busy === 'sweeping' ? 'sweeping…' : 'sweep (dry)'}
            </button>
          </div>

          {run && <>
            {run.applied && <div className="mem-applied">
              applied — forgot {run.applied.forgotten}, merged {run.applied.merged}, kept {run.applied.kept}
            </div>}
            <div className="mem-detail-eyebrow">proposed</div>
            {run.plan.decisions.length === 0
              ? <div className="dim">nothing proposed — the store looks tidy</div>
              : <ul className="mem-decisions">{run.plan.decisions.map((d, i) => (
                <li key={i}>
                  <span className={`mem-op op-${d.action}`}>{d.action}</span>
                  <span className="mono dim">{d.ids.map((x) => x.slice(0, 8)).join(' + ')}</span>
                  {d.claim && <span className="mem-dec-claim">→ “{d.claim}”</span>}
                  {d.reason && <span className="dim mem-dec-why">{d.reason}</span>}
                </li>
              ))}</ul>}

            {run.plan.refusals.length > 0 && <>
              <div className="mem-detail-eyebrow">refused by the guards</div>
              <ul className="mem-decisions refused">{run.plan.refusals.map((r, i) => (
                <li key={i}>
                  <span className={`mem-op op-${r.decision.action}`}>{r.decision.action}</span>
                  <span className="mono dim">{r.decision.ids.map((x) => x.slice(0, 8)).join(' + ')}</span>
                  <span className="mem-dec-why bad">{r.why}</span>
                </li>
              ))}</ul>
            </>}
          </>}
        </div>
      )}
    </section>
  );
}

const CSS = `
.mem-badge { display: inline-block; margin-left: 6px; font-size: 10px; padding: 0 6px;
  border-radius: 20px; background: var(--panel-2); color: var(--dim); border: 1px solid var(--line); }
.mem-badge.due { color: var(--warn); border-color: #f5a52355; background: #f5a52318; }
.mem-errand-dot { flex: none; font-size: 11px; opacity: .5; }
.mem-errand-dot.due { opacity: 1; }

.mem-errands { display: flex; flex-direction: column; gap: 10px; max-width: 900px; }
.mem-errand { padding: 10px 14px; border: 1px solid var(--line); border-left: 3px solid var(--line);
  border-radius: var(--radius); background: linear-gradient(180deg, var(--panel), var(--bg-2));
  display: flex; flex-direction: column; gap: 5px; }
.mem-errand.due { border-left-color: var(--warn); }
.mem-errand-top { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.mem-errand-when { font-size: 10px; text-transform: uppercase; letter-spacing: .08em; color: var(--dim); }
.mem-errand.due .mem-errand-when { color: var(--warn); }
.mem-errand-claim { color: var(--fg); flex: 1; min-width: 0; }
.mem-errand-meta { font-size: 11px; }
.mem-errand-occ { display: flex; gap: 6px; flex-wrap: wrap; }
.mem-occ { font-size: 10px; color: var(--dim); padding: 1px 7px; border-radius: 20px;
  border: 1px solid var(--line); }

.mem-expand { padding: 10px 16px 12px; border-left: 3px solid var(--accent);
  background: var(--bg-2); border-radius: 0 0 var(--radius) var(--radius); display: flex;
  flex-direction: column; gap: 10px; }
.mem-expand-claim { font-size: 14px; line-height: 1.5; color: var(--fg); }
.mem-expand-kv { display: grid; grid-template-columns: 86px 1fr; gap: 3px 12px; margin: 0; font-size: 11px; }
.mem-expand-kv dt { color: var(--dim); }
.mem-expand-kv dd { margin: 0; color: var(--fg); }
.mem-id { font-size: 10px; word-break: break-all; }

.mem-vec { display: flex; flex-direction: column; gap: 4px; }
.mem-vec-strip { display: flex; gap: 1px; height: 22px; align-items: stretch; }
.mem-vec-strip span { flex: 1; border-radius: 1px; }
.mem-vec-meta { font-size: 10px; }

.mem-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.mem-botpick { display: flex; flex-direction: column; gap: 4px; font-size: 10px; color: var(--dim);
  text-transform: uppercase; letter-spacing: .1em; }
.mem-botpick select { min-width: 160px; }

.mem-strip { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; margin: 10px 0 4px;
  padding: 8px 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-2);
  font-size: 12px; color: var(--dim); }
.mem-stat b { color: var(--fg); font-weight: 600; }
.mem-strip-sep { flex: 1; }
.mem-strip .warn { color: var(--warn); }

.mem-tabs { display: flex; gap: 4px; margin: 12px 0 10px; border-bottom: 1px solid var(--line); }
.mem-tab { background: transparent; border: none; border-bottom: 2px solid transparent; border-radius: 0;
  padding: 6px 12px; color: var(--dim); cursor: pointer; font-size: 13px; }
.mem-tab.on { color: var(--fg); border-bottom-color: var(--accent); box-shadow: none; }

.mem-bar { display: flex; gap: 8px; align-items: center; margin: 6px 0 8px; }
.mem-search { flex: 1; }
.mem-ghost { background: transparent; }
.mem-add-btn { background: var(--panel-2); white-space: nowrap; }
.mem-ranknote { font-size: 11px; color: var(--dim); margin-bottom: 10px; }
.mem-ranknote .warn { color: var(--warn); }

.mem-chips { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-bottom: 10px; }
.mem-chip { font-size: 12px; padding: 3px 11px; border-radius: 20px; color: var(--dim);
  background: transparent; border: 1px solid var(--line); cursor: pointer; transition: color .15s, border-color .15s; }
.mem-chip:hover { color: var(--fg); box-shadow: none; }
.mem-chip.on { color: var(--fg); border-color: var(--accent); background: #5db8ff10; box-shadow: none; }
.mem-chip-sep { flex: 1; }

.mem-subjects { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; margin-bottom: 14px; }
.mem-subjects-label { font-size: 10px; color: var(--dim); text-transform: uppercase; letter-spacing: .1em; }
.mem-subj { font-size: 11px; padding: 2px 9px; border-radius: 20px; color: var(--accent-2);
  background: transparent; border: 1px solid #8f7bff33; cursor: pointer; }
.mem-subj.on { background: #8f7bff1c; box-shadow: none; }

.mem-form { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-bottom: 14px;
  padding: 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-2); }
.mem-form-claim { flex: 1; min-width: 220px; }
.mem-form-sm { width: 110px; }
.mem-form-note { font-size: 11px; }

.mem-body { display: grid; grid-template-columns: 1fr 360px; gap: 16px; align-items: start; }
@media (max-width: 900px) { .mem-body { grid-template-columns: 1fr; } }

.mem-list { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.mem-row { display: flex; align-items: center; gap: 10px; width: 100%; text-align: left;
  padding: 10px 14px; border: 1px solid var(--line); border-left: 3px solid transparent;
  border-radius: var(--radius); background: linear-gradient(180deg, var(--panel), var(--bg-2));
  cursor: pointer; transition: transform .12s, border-color .12s, box-shadow .12s; }
.mem-row:hover { transform: translateY(-1px); border-color: #5db8ff44; box-shadow: var(--glow); }
.mem-row.sel { border-left-color: var(--accent); background: var(--panel-2); box-shadow: none; }
.mem-row.st-forgotten, .mem-row.st-revised { opacity: .55; }
.mem-row.below { opacity: .5; }

.mem-cut { display: flex; align-items: center; gap: 8px; margin: 10px 0 4px; font-size: 10px;
  color: var(--dim); text-transform: uppercase; letter-spacing: .1em; }
.mem-cut::before, .mem-cut::after { content: ''; flex: 1; height: 1px; background: var(--line); }

.mem-pill { flex: none; font-size: 10px; padding: 1px 8px; border-radius: 20px; border: 1px solid var(--line); }
.mem-src { flex: none; font-size: 9px; text-transform: uppercase; letter-spacing: .06em; }
.mem-src.observed { color: var(--good); }
.mem-src.derived { color: var(--dim); }
.mem-claim { flex: 1; min-width: 0; color: var(--fg); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mem-cam { flex: none; font-size: 11px; }
.mem-subj-tag { flex: none; font-size: 11px; color: var(--accent-2); }
.mem-status { flex: none; font-size: 9px; text-transform: uppercase; letter-spacing: .06em; }
.mem-status.revised { color: var(--warn); }
.mem-status.forgotten { color: var(--bad); }
.mem-score { flex: none; font-size: 11px; color: var(--accent); width: 30px; text-align: right; }

.mem-axes { flex: none; display: flex; flex-direction: column; gap: 2px; width: 40px; }
.mem-mini-axis { height: 3px; border-radius: 3px; background: #ffffff10; overflow: hidden; }
.mem-mini-bar { display: block; height: 100%; border-radius: 3px; }
.mem-mini-bar.conf { background: var(--accent); }
.mem-mini-bar.imp { background: var(--good); }

.mem-parts { display: flex; gap: 10px; flex-wrap: wrap; padding: 8px 14px 10px; }
.mem-part { display: flex; align-items: center; gap: 5px; font-size: 10px; color: var(--dim); }
.mem-part-bar { width: 40px; height: 3px; background: #ffffff10; border-radius: 3px; overflow: hidden; }
.mem-part-bar span { display: block; height: 100%; background: var(--accent); }
.mem-part-v { color: var(--fg); }

.mem-detail { position: sticky; top: 0; border: 1px solid var(--line); border-radius: var(--radius);
  background: linear-gradient(180deg, var(--panel), var(--bg-2)); padding: 16px 18px; display: flex;
  flex-direction: column; gap: 10px; max-height: calc(100vh - 40px); overflow-y: auto; }
.mem-detail-empty { align-items: center; justify-content: center; min-height: 120px; text-align: center; }
.mem-detail-top { display: flex; align-items: center; justify-content: space-between; }
.mem-detail-actions { display: flex; gap: 6px; }
.mem-detail-eyebrow { font-size: 10px; color: var(--dim); text-transform: uppercase; letter-spacing: .12em; }
.mem-quote { margin: 0; font-size: 16px; line-height: 1.5; color: var(--fg); font-weight: 500; }
.mem-media { width: 100%; border-radius: 8px; border: 1px solid var(--line); }

.mem-axes-full { display: flex; gap: 16px; flex-wrap: wrap; }
.mem-axis { display: flex; align-items: center; gap: 5px; font-size: 11px; }
.mem-axis-label { color: var(--dim); }
.mem-axis-val { color: var(--fg); font-weight: 600; }
.mem-axis-d.up { color: var(--good); }
.mem-axis-d.down { color: var(--warn); }
.mem-spark { display: block; }

.mem-kv { display: grid; grid-template-columns: 78px 1fr; gap: 4px 10px; margin: 0; font-size: 12px; }
.mem-kv dt { color: var(--dim); }
.mem-kv dd { margin: 0; color: var(--fg); }
.mem-kv dd.st-revised { color: var(--warn); }
.mem-kv dd.st-forgotten { color: var(--bad); }
.mem-link { background: none; border: none; padding: 0; color: var(--accent); cursor: pointer; text-decoration: underline; }

.mem-lin { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.mem-lin li { font-size: 11px; color: var(--accent-2); padding-left: 10px; border-left: 2px solid #8f7bff44;
  word-break: break-all; }
.mem-lin-empty { font-size: 12px; }

.mem-ops-mini { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 3px; }
.mem-ops-mini li { display: flex; gap: 6px; align-items: baseline; font-size: 11px; flex-wrap: wrap; }
.mem-op { font-size: 9px; text-transform: uppercase; letter-spacing: .06em; padding: 1px 6px;
  border-radius: 20px; border: 1px solid var(--line); color: var(--dim); }
.mem-op.op-remember { color: var(--good); border-color: #4ade8044; }
.mem-op.op-revise, .mem-op.op-merge { color: var(--warn); border-color: #f5a52344; }
.mem-op.op-forget, .mem-op.op-purge { color: var(--bad); border-color: #ff6b8144; }
.mem-op.op-reinforce { color: var(--accent); border-color: #5db8ff44; }
.mem-op-note { color: var(--dim); }

.mem-ops-wrap { display: flex; flex-direction: column; gap: 8px; }
.mem-ops { width: 100%; border-collapse: collapse; font-size: 12px; }
.mem-ops td { padding: 5px 8px; border-bottom: 1px solid var(--line); vertical-align: baseline; }
.mem-ops tr.rejected .mem-op-note { color: var(--warn); }
.mem-ops .nowrap { white-space: nowrap; }
.mem-op-axes span { margin-right: 6px; }

.mem-curator { display: flex; flex-direction: column; gap: 12px; max-width: 900px; }
.mem-cur-intro { font-size: 12px; line-height: 1.6; margin: 0; }
.mem-applied { font-size: 12px; color: var(--good); }
.mem-decisions { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.mem-decisions li { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; font-size: 12px;
  padding: 6px 10px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-2); }
.mem-decisions.refused li { border-color: #ff6b8133; }
.mem-dec-claim { color: var(--fg); }
.mem-dec-why { font-size: 11px; }
.mem-dec-why.bad { color: var(--bad); }

.mem-forget { align-self: flex-start; background: transparent; color: var(--bad); border-color: #ff6b8155;
  font-size: 12px; padding: 5px 12px; }
.mem-forget:hover { border-color: var(--bad); box-shadow: 0 0 12px #ff6b8133; }

.mini { font-size: 11px; padding: 3px 10px; border-radius: 6px; }
.mini.ghost { background: transparent; }
`;
