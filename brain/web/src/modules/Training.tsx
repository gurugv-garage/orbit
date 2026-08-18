/**
 * Test cases from real conversations — four steps, one grammar.
 *
 * Rules the last round of user feedback set, kept deliberately:
 *  - Picking WHAT TO FIX is not a step; it is a preset row inside choosing
 *    turns (it only sets filters).
 *  - Rows look the same everywhere: checkbox for bulk + per-row quick actions.
 *  - Adding never disables the rest of the list — only the row being added.
 *  - Status and "next" live in ONE place, a footer that never moves.
 *  - The set you are building is always visible and always removable-from
 *    (live "what you have" rail with ✕), and switchable from the header.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/station';
import { Sessions } from './Sessions';
import { Dataset } from './Dataset';
import { Review } from './Review';
import { Tryout } from './Tryout';
import { GOALS } from './goals';
import './training.css';

interface DatasetRow { id: string; name: string; createdAt: number; frozen: boolean; sha: string | null; typeId: string | null }
interface DsType { id: string; label: string; blurb: string; requirements: unknown[] }
interface Need { id: string; label: string; split: 'train' | 'eval'; have: number; need: number;
  find: { trigger?: string; outcome?: string; tool?: string; minWords?: number } }
interface Coverage { have: { train: number; eval: number }; rows: unknown[]; unreachable: string[] }
interface Candidate {
  id: string; prompt: string; tag: string; dupCount: number; inDataset: boolean;
  ts: number; sessionId: string; speech: string; calls: { name: string; args: unknown }[];
}
interface Item { id: string; split: 'train' | 'eval'; tag: string; addedAt: number; input: { prompt: string } }

const STEPS = [
  { n: 1, title: 'Your set', blurb: 'Everything you collect lives in one named set.' },
  { n: 2, title: 'Choose turns', blurb: 'Real conversations to test the bot against. Pick a preset or filter by hand.' },
  { n: 3, title: 'Say what should have happened', blurb: 'Was the bot right, or wrong?' },
  { n: 4, title: 'What your bot gets wrong', blurb: 'Run your cases and see the failures.' },
];

export function Training() {
  const [step, setStep] = useState(1);
  const [sets, setSets] = useState<DatasetRow[]>([]);
  const [dsId, setDsId] = useState('');
  const [newName, setNewName] = useState('');
  const [goal, setGoal] = useState('');
  const [cov, setCov] = useState<Coverage | null>(null);
  const [stats, setStats] = useState({ evalTotal: 0, labelled: 0 });
  const [recent, setRecent] = useState<Item[]>([]);
  const [cands, setCands] = useState<{ rows: Candidate[]; total: number }>({ rows: [], total: 0 });
  const [bySession, setBySession] = useState(true);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [selSess, setSelSess] = useState<Set<string>>(new Set());
  const [busySess, setBusySess] = useState<string | null>(null);
  const [openTurn, setOpenTurn] = useState<string | null>(null);
  const [types, setTypes] = useState<DsType[]>([]);
  const [newType, setNewType] = useState('pipeline-smoke');
  const [needs, setNeeds] = useState<Need[]>([]);
  const [status, setStatus] = useState('');
  const [version, setVersion] = useState(0);
  const [showAll, setShowAll] = useState(false);

  const [trigger, setTrigger] = useState('user');
  const [tool, setTool] = useState('');
  const [outcome, setOutcome] = useState('');
  const [search, setSearch] = useState('');
  const [minWords, setMinWords] = useState(0);

  const ds = sets.find((d) => d.id === dsId) ?? null;

  const loadSets = useCallback(async () => {
    setSets(await api.get<DatasetRow[]>('/training/datasets').catch(() => []));
  }, []);

  const loadState = useCallback(async (id: string) => {
    if (!id) { setCov(null); setStats({ evalTotal: 0, labelled: 0 }); setRecent([]); return; }
    const [c, rv, full] = await Promise.all([
      api.get<Coverage>(`/training/datasets/${id}/coverage`).catch(() => null),
      api.get<{ stats: { total: number; reviewed: number } }>(`/training/datasets/${id}/review`).catch(() => null),
      api.get<{ items: Item[] }>(`/training/datasets/${id}`).catch(() => null),
    ]);
    setCov(c);
    setStats({ evalTotal: rv?.stats.total ?? 0, labelled: rv?.stats.reviewed ?? 0 });
    setRecent((full?.items ?? []).sort((a, b) => b.addedAt - a.addedAt).slice(0, 8));
    setNeeds(await api.get<Need[]>(`/training/datasets/${id}/needs`).catch(() => []));
  }, []);

  const filterQuery = useMemo(() => new URLSearchParams({
    ...(trigger ? { trigger } : {}), ...(tool ? { tool } : {}), ...(outcome ? { outcome } : {}),
    ...(search ? { search } : {}), minWords: String(minWords),
  }).toString(), [trigger, tool, outcome, search, minWords]);

  const loadCands = useCallback(async () => {
    setCands(await api.get<{ rows: Candidate[]; total: number }>(
      `/training/candidates?${filterQuery}&hideDuplicates=1&limit=60${dsId ? `&dataset=${dsId}` : ''}`)
      .catch(() => ({ rows: [], total: 0 })));
  }, [filterQuery, dsId]);

  useEffect(() => { void loadSets(); void api.get<DsType[]>('/training/types').then(setTypes).catch(() => {}); }, [loadSets]);
  useEffect(() => { void loadState(dsId); }, [dsId, loadState]);
  useEffect(() => { if (step === 2) void loadCands(); }, [step, loadCands]);

  const create = async () => {
    const name = newName.trim() || `set-${new Date().toISOString().slice(0, 10)}`;
    const d = await api.post<DatasetRow>('/training/datasets', { name, typeId: newType || undefined }).catch(() => null);
    if (d) { setNewName(''); await loadSets(); setDsId(d.id); setStep(2); }
  };

  /** One click from "you still need N of X" to the turns that supply it. */
  const findFor = (n: Need) => {
    setGoal('');
    setTrigger(n.find.trigger ?? ''); setOutcome(n.find.outcome ?? '');
    setTool(n.find.tool ?? ''); setMinWords(n.find.minWords ?? 0);
  };

  const applyGoal = async (id: string) => {
    const g = GOALS.find((x) => x.id === id); if (!g) return;
    setGoal(id);
    setTrigger(g.filters.trigger ?? ''); setOutcome(g.filters.outcome ?? '');
    setTool(g.filters.tool ?? ''); setMinWords(g.filters.minWords ?? 0);
    if (dsId && !ds?.frozen) await api.post(`/training/datasets/${dsId}/targets`, { preset: g.preset }).catch(() => {});
  };

  const splitName = (s: 'train' | 'eval') => (s === 'eval' ? 'test cases' : 'examples');

  const addIds = async (ids: string[], split: 'train' | 'eval') => {
    if (!dsId || ds?.frozen || !ids.length) return;
    const r = await api.post<{ added: number; skippedDuplicate: number; skippedPresent: number }>(
      `/training/datasets/${dsId}/items`, { ids, split, tag: tool || undefined })
      .catch(() => ({ added: 0, skippedDuplicate: 0, skippedPresent: 0 }));
    setStatus(r.added > 0
      ? `✓ added ${r.added} as ${splitName(split)}`
        + (r.skippedDuplicate ? ` · ${r.skippedDuplicate} duplicates skipped` : '')
        + (r.skippedPresent ? ` · ${r.skippedPresent} already in` : '')
      : `nothing new — ${r.skippedPresent ? `all ${r.skippedPresent} already in this set` : 'only duplicates of what you have'}`);
    setSel(new Set());
    setVersion((v) => v + 1);   // sessions re-fetch and show their taken state
    await Promise.all([loadState(dsId), loadCands()]);
    setTimeout(() => setStatus(''), 7000);
  };

  const takeSession = async (sessionId: string, split: 'train' | 'eval') => {
    setBusySess(sessionId);
    const list = await api.get<{ rows: { id: string }[] }>(
      `/training/candidates?${filterQuery}&session=${encodeURIComponent(sessionId)}&limit=1000`).catch(() => ({ rows: [] }));
    await addIds(list.rows.map((r) => r.id), split);
    setBusySess(null);
  };

  const takeSelectedSessions = async (split: 'train' | 'eval') => {
    const all: string[] = [];
    for (const sid of selSess) {
      const list = await api.get<{ rows: { id: string }[] }>(
        `/training/candidates?${filterQuery}&session=${encodeURIComponent(sid)}&limit=1000`).catch(() => ({ rows: [] }));
      all.push(...list.rows.map((r) => r.id));
    }
    setSelSess(new Set());
    await addIds(all, split);
  };

  /** Remove everything this session contributed — the undo for take-all. */
  const removeSession = async (sessionId: string) => {
    const list = await api.get<{ rows: { id: string; inDataset: boolean }[] }>(
      `/training/candidates?${filterQuery}&session=${encodeURIComponent(sessionId)}&dataset=${dsId}&limit=1000`).catch(() => ({ rows: [] }));
    const ids = list.rows.filter((r) => r.inDataset).map((r) => r.id);
    if (!ids.length) return;
    await api.post(`/training/datasets/${dsId}/remove`, { ids }).catch(() => {});
    setStatus(`✓ removed ${ids.length} from this set`);
    setVersion((v) => v + 1);
    await Promise.all([loadState(dsId), loadCands()]);
    setTimeout(() => setStatus(''), 5000);
  };

  const removeItem = async (id: string) => {
    await api.post(`/training/datasets/${dsId}/remove`, { ids: [id] }).catch(() => {});
    setStatus('✓ removed');
    await Promise.all([loadState(dsId), loadCands()]);
    setTimeout(() => setStatus(''), 4000);
  };

  const canGo = (n: number) => (n === 1 ? true : n === 2 ? !!dsId : n === 3 ? stats.evalTotal > 0 : stats.labelled > 0);
  const nextLabel = step === 1 ? (dsId ? 'choose turns' : null)
    : step === 2 ? 'say what should have happened'
    : step === 3 ? 'what your bot gets wrong' : null;

  return (
    <section className="tw">
      <div className="tw-top">
        <div>
          <h2 className="title" style={{ margin: 0 }}>Test cases from real conversations</h2>
          <div className="tw-sub">
            {sets.length > 0 ? (
              <>
                set
                <select className="tw-setsel" value={dsId} onChange={(e) => setDsId(e.target.value)}>
                  {!dsId && <option value="">— pick —</option>}
                  {sets.map((s) => <option key={s.id} value={s.id}>{s.name}{s.frozen ? ' 🔒' : ''}</option>)}
                </select>
                {ds && <> · {stats.evalTotal} test case(s), {stats.labelled} labelled</>}
                <span className="tw-dot">·</span>
                <button className="be-link" onClick={() => setStep(1)}>manage sets</button>
              </>
            ) : 'no set yet'}
          </div>
        </div>
        <div className="tw-spacer" />
        <ol className="tw-steps">
          {STEPS.map((s) => (
            <li key={s.n}>
              <button className={`tw-step ${step === s.n ? 'on' : ''} ${canGo(s.n) ? '' : 'off'}`}
                disabled={!canGo(s.n)} onClick={() => setStep(s.n)}>
                <span className="tw-n">{s.n}</span> {s.title}
              </button>
            </li>
          ))}
        </ol>
      </div>

      <div className="tw-why">{STEPS[step - 1]!.blurb}</div>

      <div className="tw-body">
        {step === 1 && (
          <div className="tw-pane">
            {sets.length > 0 ? (
              <>
                <h4>your sets</h4>
                <ul className="tw-sets">
                  {sets.map((s) => (
                    <li key={s.id}>
                      <button className={`tw-setrow ${s.id === dsId ? 'on' : ''}`} onClick={() => { setDsId(s.id); setStep(2); }}>
                        <b>{s.name}</b>{s.frozen && <span className="tr-frozen">frozen</span>}
                        <span className="tr-dim">{new Date(s.createdAt).toISOString().slice(0, 10)}</span>
                      </button>
                      <button className="tr-btn sm" title="delete"
                        onClick={async () => { if (confirm(`Delete "${s.name}"?`)) { await api.del(`/training/datasets/${s.id}`); if (s.id === dsId) setDsId(''); await loadSets(); } }}>🗑</button>
                    </li>
                  ))}
                </ul>
                <h4>or start a new one</h4>
              </>
            ) : (
              <p className="tw-lead">Turn recorded conversations into test cases for your bot: pick turns that matter,
              say what it <i>should</i> have done, then run them and see what it gets wrong.</p>
            )}
            <h4>what kind of set?</h4>
            <ul className="tw-goals">
              {types.map((t) => (
                <li key={t.id}>
                  <button className={`tw-goal ${newType === t.id ? 'on' : ''}`} onClick={() => setNewType(t.id)}>
                    <b>{t.label}</b><span>{t.blurb}</span>
                  </button>
                </li>
              ))}
              <li>
                <button className={`tw-goal ${newType === '' ? 'on' : ''}`} onClick={() => setNewType('')}>
                  <b>blank</b><span>no declared composition — collect whatever you like</span>
                </button>
              </li>
            </ul>
            <div className="tw-row">
              <input className="tr-name" autoFocus value={newName} placeholder="name it, e.g. tool-discipline"
                onChange={(e) => setNewName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void create(); }} />
              <button className="tr-add" onClick={create}>create set</button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="tw-three">
            <aside className="tw-filters">
              <h4>what to fix</h4>
              <div className="tw-presets">
                {GOALS.map((x) => (
                  <button key={x.id} className={`tw-preset ${goal === x.id ? 'on' : ''}`} title={x.blurb}
                    onClick={() => void applyGoal(x.id)}>{x.label}</button>
                ))}
              </div>
              <h4>narrowing</h4>
              <label>who spoke</label>
              <select value={trigger} onChange={(e) => setTrigger(e.target.value)}>
                <option value="">anyone</option><option value="user">a person</option><option value="self">the bot itself</option>
              </select>
              <label>what happened</label>
              <select value={outcome} onChange={(e) => setOutcome(e.target.value)}>
                <option value="">anything</option><option value="tool">it used a tool</option>
                <option value="spoke">it spoke</option><option value="error">it errored</option>
              </select>
              <label>min words</label>
              <input type="number" min={0} value={minWords} onChange={(e) => setMinWords(Number(e.target.value))} />
              <label>contains</label>
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="words…" />
              <div className="tw-fnote">{cands.total.toLocaleString()} turns match</div>
            </aside>

            <div className="tw-list">
              <div className="tw-listhead">
                <button className="tr-btn sm" onClick={() => setBySession(!bySession)}>
                  {bySession ? 'grouped by conversation' : 'one turn at a time'}
                </button>
                <span className="tw-hint" title="test cases: you say what SHOULD have happened, then run the bot against them (step 3 → 4). examples: kept exactly as the bot did them, for training a model later — they are never judged.">
                  test cases = judged · examples = learned from ⓘ
                </span>
              </div>
              {bySession
                ? <Sessions query={`${filterQuery}&dataset=${dsId}&v=${version}`} onTake={takeSession} onRemove={removeSession} busySession={busySess}
                    selected={selSess} onToggle={(id) => setSelSess((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; })} />
                : (
                  <>
                    {cands.rows.map((c) => (
                      <div key={c.id} className={`tw-turn ${c.inDataset ? 'in' : ''}`}>
                        <div className="tw-turnline">
                          <input type="checkbox" disabled={c.inDataset} checked={sel.has(c.id)}
                            onChange={() => setSel((s) => { const n = new Set(s); n.has(c.id) ? n.delete(c.id) : n.add(c.id); return n; })} />
                          <span className="tw-turntext" title="click for full detail"
                            onClick={() => setOpenTurn(openTurn === c.id ? null : c.id)}>
                            {openTurn === c.id ? '▾ ' : '▸ '}{c.prompt}
                          </span>
                          <span className="tr-tag">{tool || c.tag}</span>
                          {c.dupCount > 1 && <span className="tr-dup">×{c.dupCount}</span>}
                          {c.inDataset ? (
                            <>
                              <span className="tr-in">in your set</span>
                              <button className="tw-x" title="remove from set" onClick={() => void removeItem(c.id)}>✕</button>
                            </>
                          ) : (
                            <>
                              <button className="tr-add sm" onClick={() => void addIds([c.id], 'eval')}>→ test case</button>
                              <button className="tr-btn sm" onClick={() => void addIds([c.id], 'train')}>→ example</button>
                            </>
                          )}
                        </div>
                        {openTurn === c.id && (
                          <div className="tw-turnopen">
                            <div className="tw-turnfull">“{c.prompt}”</div>
                            <div><b>bot said:</b> {c.speech || <i>(nothing)</i>}</div>
                            {c.calls.length > 0 && <div className="tr-dim">called: {c.calls.map((t) => t.name).join(', ')}</div>}
                            <div className="tr-dim">{new Date(c.ts).toISOString().slice(0, 16).replace('T', ' ')} · session {c.sessionId}</div>
                          </div>
                        )}
                      </div>
                    ))}
                    {!cands.rows.length && <div className="empty">No turns match these filters.</div>}
                  </>
                )}
            </div>

            <aside className="tw-got">
              <h4>{needs.length ? 'what this set still needs' : 'what you have'}</h4>
              {needs.map((n) => {
                const done = n.have >= n.need;
                return (
                  <div key={n.id} className={`tw-need ${done ? 'done' : ''}`}>
                    <span className="tw-neednum">{n.have}/{n.need}</span>
                    <span className="tw-needlbl">{n.label}</span>
                    {!done && <button className="be-link" onClick={() => findFor(n)}>find →</button>}
                    {done && <span className="tw-needok">✓</span>}
                  </div>
                );
              })}
              <div className="tw-big">
                <b>{stats.evalTotal}</b> test case{stats.evalTotal === 1 ? '' : 's'} · <b>{cov?.have.train ?? 0}</b> example{(cov?.have.train ?? 0) === 1 ? '' : 's'}
              </div>
              {(stats.evalTotal + (cov?.have.train ?? 0)) > 0 &&
                <button className="be-link tw-seeall" onClick={() => setShowAll(true)}>see everything in this set →</button>}
              {recent.length > 0 && (
                <ul className="tw-recent">
                  {recent.map((i) => (
                    <li key={i.id}>
                      <span className={`tw-chip ${i.split === 'eval' ? 'ev' : ''}`}>{i.split === 'eval' ? 'test' : 'ex'}</span>
                      <span className="tw-rtext" title={i.input.prompt} onClick={() => setShowAll(true)}>{i.input.prompt}</span>
                      {!ds?.frozen && <button className="tw-x" title="remove from set" onClick={() => void removeItem(i.id)}>✕</button>}
                    </li>
                  ))}
                </ul>
              )}
              {!recent.length && <div className="tr-dim">nothing yet — add turns from the list</div>}
              {!!cov?.unreachable.length && (
                <div className="tw-fnote">{cov.unreachable.length} tools have too few real examples to cover fully.</div>
              )}
            </aside>
          </div>
        )}

        {step === 3 && (
          <div className="tw-pane wide">
            <Review datasetId={dsId} frozen={!!ds?.frozen} onDecided={() => void loadState(dsId)} />
          </div>
        )}

        {step === 4 && (
          <div className="tw-pane wide">
            <Tryout datasetId={dsId} />
          </div>
        )}
      </div>

      {showAll && dsId && (
        <div className="tw-overlay" onClick={(e) => { if (e.target === e.currentTarget) setShowAll(false); }}>
          <div className="tw-overlay-box">
            <div className="tw-overlay-head">
              <b>everything in {ds?.name}</b>
              <div className="tw-spacer" />
              <button className="tr-btn" onClick={() => setShowAll(false)}>close</button>
            </div>
            <Dataset datasetId={dsId} frozen={!!ds?.frozen}
              onChanged={() => { void loadState(dsId); void loadCands(); setVersion((v) => v + 1); }} />
          </div>
        </div>
      )}

      {(status || nextLabel || step === 4 || (step === 2 && (selSess.size > 0 || sel.size > 0))) && (
      <div className="tw-foot">
        <span className="tw-status">{status}</span>
        {step === 2 && bySession && selSess.size > 0 && (
          <span className="tw-bulk">
            {selSess.size} conversation{selSess.size === 1 ? '' : 's'} selected →
            <button className="tr-add sm" onClick={() => void takeSelectedSessions('eval')}>test cases</button>
            <button className="tr-btn sm" onClick={() => void takeSelectedSessions('train')}>examples</button>
          </span>
        )}
        {step === 2 && !bySession && sel.size > 0 && (
          <span className="tw-bulk">
            {sel.size} selected →
            <button className="tr-add sm" onClick={() => void addIds([...sel], 'eval')}>test cases</button>
            <button className="tr-btn sm" onClick={() => void addIds([...sel], 'train')}>examples</button>
          </span>
        )}
        <div className="tw-spacer" />
        {nextLabel && (
          <button className="tr-add" disabled={!canGo(step + 1)} onClick={() => setStep(step + 1)}>
            next: {nextLabel} {!canGo(step + 1) && step === 2 ? '(add a test case first)' : !canGo(step + 1) && step === 3 ? '(label one first)' : ''}
          </button>
        )}
        {step === 4 && (
          <button className="tr-btn" onClick={() => setStep(2)}>collect more turns</button>
        )}
      </div>
      )}
    </section>
  );
}
