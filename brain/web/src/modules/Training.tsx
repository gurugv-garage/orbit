/**
 * Test cases from real conversations — a five-step flow, not a dashboard.
 *
 * The previous version showed every control at once (mode chips, goal chips, a
 * dataset picker, targets, freeze) all shaped like filters, and left the order
 * to be inferred. There is exactly one path through this tool, so the screen
 * shows one step at a time and says what the step is for.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/station';
import { Sessions } from './Sessions';
import { Dataset } from './Dataset';
import { Review } from './Review';
import { Tryout } from './Tryout';
import { GOALS } from './goals';
import './training.css';

interface DatasetRow { id: string; name: string; createdAt: number; frozen: boolean; sha: string | null }
interface Coverage { have: { train: number; eval: number }; rows: { tag: string; targetCount: number; total: number; harvested: number; synthesised: number; available: number }[]; unreachable: string[] }
interface Candidate { id: string; prompt: string; tag: string; tools: string[]; dupCount: number; ts: number; triggerKind: string; inDataset: boolean }

const STEPS = [
  { n: 1, title: 'Your set', blurb: 'Everything you collect lives in one named set.' },
  { n: 2, title: 'What to fix', blurb: 'Pick the behaviour you want to test.' },
  { n: 3, title: 'Choose turns', blurb: 'Real conversations to test the bot against.' },
  { n: 4, title: 'Say what should have happened', blurb: 'Was the bot right, or wrong?' },
  { n: 5, title: 'What your bot gets wrong', blurb: 'Run your cases and see the failures.' },
];

export function Training() {
  const [step, setStep] = useState(1);
  const [sets, setSets] = useState<DatasetRow[]>([]);
  const [dsId, setDsId] = useState('');
  const [newName, setNewName] = useState('');
  const [goal, setGoal] = useState('tools');
  const [cov, setCov] = useState<Coverage | null>(null);
  const [stats, setStats] = useState({ evalTotal: 0, labelled: 0, runnable: 0 });
  const [cands, setCands] = useState<{ rows: Candidate[]; total: number }>({ rows: [], total: 0 });
  const [bySession, setBySession] = useState(true);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState('');

  const [trigger, setTrigger] = useState('user');
  const [tool, setTool] = useState('');
  const [outcome, setOutcome] = useState('tool');
  const [search, setSearch] = useState('');
  const [minWords, setMinWords] = useState(4);

  const ds = sets.find((d) => d.id === dsId) ?? null;
  const g = GOALS.find((x) => x.id === goal)!;

  const loadSets = useCallback(async () => {
    setSets(await api.get<DatasetRow[]>('/training/datasets').catch(() => []));
  }, []);

  const loadState = useCallback(async (id: string) => {
    if (!id) { setCov(null); setStats({ evalTotal: 0, labelled: 0, runnable: 0 }); return; }
    const [c, rv, rd] = await Promise.all([
      api.get<Coverage>(`/training/datasets/${id}/coverage`).catch(() => null),
      api.get<{ stats: { total: number; reviewed: number } }>(`/training/datasets/${id}/review`).catch(() => null),
      api.get<{ runnable: number }>(`/training/datasets/${id}/ready`).catch(() => null),
    ]);
    setCov(c);
    setStats({ evalTotal: rv?.stats.total ?? 0, labelled: rv?.stats.reviewed ?? 0, runnable: rd?.runnable ?? 0 });
  }, []);

  const filterQuery = useMemo(() => new URLSearchParams({
    ...(trigger ? { trigger } : {}), ...(tool ? { tool } : {}), ...(outcome ? { outcome } : {}),
    ...(search ? { search } : {}), minWords: String(minWords),
  }).toString(), [trigger, tool, outcome, search, minWords]);

  const loadCands = useCallback(async () => {
    setCands(await api.get<{ rows: Candidate[]; total: number }>(
      `/training/candidates?${filterQuery}&limit=60${dsId ? `&dataset=${dsId}` : ''}`).catch(() => ({ rows: [], total: 0 })));
  }, [filterQuery, dsId]);

  useEffect(() => { void loadSets(); }, [loadSets]);
  useEffect(() => { void loadState(dsId); }, [dsId, loadState]);
  useEffect(() => { if (step === 3 && !bySession) void loadCands(); }, [step, bySession, loadCands]);

  const create = async () => {
    const name = newName.trim() || `set-${new Date().toISOString().slice(0, 10)}`;
    const d = await api.post<DatasetRow>('/training/datasets', { name }).catch(() => null);
    if (d) { setNewName(''); await loadSets(); setDsId(d.id); setStep(2); }
  };

  const applyGoal = async (id: string) => {
    const gg = GOALS.find((x) => x.id === id); if (!gg) return;
    setGoal(id);
    setTrigger(gg.filters.trigger ?? ''); setOutcome(gg.filters.outcome ?? '');
    setTool(gg.filters.tool ?? ''); setMinWords(gg.filters.minWords ?? 0);
    if (dsId && !ds?.frozen) await api.post(`/training/datasets/${dsId}/targets`, { preset: gg.preset }).catch(() => {});
  };

  const addIds = async (ids: string[], split: 'train' | 'eval') => {
    if (!dsId || ds?.frozen || !ids.length) return;
    const r = await api.post<{ added: number; skippedDuplicate: number }>(
      `/training/datasets/${dsId}/items`, { ids, split, tag: tool || undefined }).catch(() => ({ added: 0, skippedDuplicate: 0 }));
    setBusy(`added ${r.added} to ${split === 'eval' ? 'test cases' : 'examples'}${r.skippedDuplicate ? ` · ${r.skippedDuplicate} near-duplicates skipped` : ''}`);
    setSel(new Set());
    await Promise.all([loadState(dsId), loadCands()]);
    setTimeout(() => setBusy(''), 6000);
  };

  const takeSession = async (sessionId: string, split: 'train' | 'eval') => {
    setBusy('adding…');
    const list = await api.get<{ rows: { id: string }[] }>(
      `/training/candidates?${filterQuery}&session=${encodeURIComponent(sessionId)}&limit=1000`).catch(() => ({ rows: [] }));
    await addIds(list.rows.map((r) => r.id), split);
  };

  const canGo = (n: number) => (n <= 2 ? !!dsId || n === 1 : n === 3 ? !!dsId : n === 4 ? stats.evalTotal > 0 : stats.labelled > 0);

  return (
    <section className="tw">
      <div className="tw-top">
        <div>
          <h2 className="title" style={{ margin: 0 }}>Test cases from real conversations</h2>
          <div className="tw-sub">
            {ds ? <>set <b>{ds.name}</b>{ds.frozen && <span className="tr-frozen">frozen</span>} · {stats.evalTotal} test case(s), {stats.labelled} labelled</>
                : 'no set yet'}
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
            {sets.length > 0 && (
              <>
                <h4>open an existing set</h4>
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
            )}
            {!sets.length && <p className="tw-lead">Turn recorded conversations into test cases for your bot: pick turns that matter, say what it <i>should</i> have done, then run them and see what it gets wrong.</p>}
            <div className="tw-row">
              <input className="tr-name" autoFocus value={newName} placeholder="name it, e.g. tool-discipline"
                onChange={(e) => setNewName(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void create(); }} />
              <button className="tr-add" onClick={create}>create set</button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="tw-pane">
            <h4>I want the bot to…</h4>
            <ul className="tw-goals">
              {GOALS.map((x) => (
                <li key={x.id}>
                  <button className={`tw-goal ${goal === x.id ? 'on' : ''}`} onClick={() => void applyGoal(x.id)}>
                    <b>{x.label}</b><span>{x.blurb}</span>
                  </button>
                </li>
              ))}
            </ul>
            <button className="tr-add" onClick={() => setStep(3)}>next: choose turns</button>
          </div>
        )}

        {step === 3 && (
          <div className="tw-three">
            <aside className="tw-filters">
              <h4>narrowing</h4>
              <div className="tr-dim tw-fnote">set by “{g.label}”. Change if you want.</div>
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
                <button className="tr-btn sm" onClick={() => setBySession(!bySession)}>{bySession ? 'grouped by conversation' : 'one turn at a time'}</button>
                {busy && <span className="tr-busy">{busy}</span>}
              </div>
              {bySession
                ? <Sessions busy={!!busy} query={filterQuery} onTake={takeSession} />
                : (
                  <>
                    {cands.rows.map((c) => (
                      <label key={c.id} className={`tw-turn ${c.inDataset ? 'in' : ''}`}>
                        <input type="checkbox" disabled={c.inDataset} checked={sel.has(c.id)}
                          onChange={() => setSel((s) => { const n = new Set(s); n.has(c.id) ? n.delete(c.id) : n.add(c.id); return n; })} />
                        <span className="tw-turntext">{c.prompt}</span>
                        <span className="tr-tag">{tool || c.tag}</span>
                        {c.dupCount > 1 && <span className="tr-dup">×{c.dupCount}</span>}
                        {c.inDataset && <span className="tr-in">already in</span>}
                      </label>
                    ))}
                    <div className="tw-addbar">
                      <button className="tr-add" disabled={!sel.size} onClick={() => void addIds([...sel], 'eval')}>
                        add {sel.size} as test cases
                      </button>
                      <button className="tr-btn" disabled={!sel.size} onClick={() => void addIds([...sel], 'train')}>
                        add as examples to learn from
                      </button>
                    </div>
                  </>
                )}
            </div>

            <aside className="tw-got">
              <h4>what you have</h4>
              <div className="tw-big"><b>{stats.evalTotal}</b> test cases</div>
              <div className="tw-big"><b>{cov?.have.train ?? 0}</b> examples</div>
              <button className="tr-add" disabled={!stats.evalTotal} onClick={() => setStep(4)}>next: say what should have happened</button>
              {!!cov?.unreachable.length && (
                <div className="tr-unreach">{cov.unreachable.length} tools have too few real examples to cover — those would need made-up ones.</div>
              )}
            </aside>
          </div>
        )}

        {step === 4 && (
          <div className="tw-pane wide">
            <Review datasetId={dsId} frozen={!!ds?.frozen} onDecided={() => void loadState(dsId)} />
            <div className="tw-row">
              <button className="tr-add" disabled={!stats.labelled} onClick={() => { void loadState(dsId); setStep(5); }}>
                next: see what your bot gets wrong
              </button>
              <button className="tr-btn" onClick={() => { void loadState(dsId); setStep(3); }}>back to choosing turns</button>
            </div>
          </div>
        )}

        {step === 5 && (
          <div className="tw-pane wide">
            <Tryout datasetId={dsId} />
            <div className="tw-row">
              <button className="tr-btn" onClick={() => setStep(4)}>label more</button>
              <button className="tr-btn" onClick={() => setStep(3)}>collect more turns</button>
            </div>
          </div>
        )}
      </div>

      {step > 1 && dsId && (
        <details className="tw-inspect">
          <summary>inspect everything in this set</summary>
          <Dataset datasetId={dsId} frozen={!!ds?.frozen} onChanged={() => void loadState(dsId)} />
        </details>
      )}
    </section>
  );
}
