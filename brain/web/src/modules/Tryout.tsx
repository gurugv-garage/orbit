/**
 * Try-out — "does my bot pass what I just labelled?"
 *
 * Appears as soon as a handful of eval items are labelled, because the payoff
 * has to arrive early or the labelling never gets done. Failures are listed
 * first: a passing case tells you nothing you did not already assume.
 */

import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/station';

/** Run state OUTSIDE the component: navigating steps unmounts this screen, and
 *  a result that dies on unmount reads as "the tool lost my progress" — which
 *  it did. Keyed by dataset so switching sets keeps each set's last run. */
const RUNS = new Map<string, { running: boolean; res: Result | null; err: string }>();

interface TryCase { id: string; tag: string; prompt: string; pass: boolean; said: string; tools: string[]; failReasons: string[]; ms: number }
interface Result { model: string; total: number; passed: number; cases: TryCase[] }
interface ModelRow { name: string; cost: string; tier: string }

export function Tryout({ datasetId, onResult }: { datasetId: string; onResult?: (fails: number) => void }) {
  const [ready, setReady] = useState(0);
  const [models, setModels] = useState<ModelRow[]>([]);
  const [model, setModel] = useState('');
  const prev = RUNS.get(datasetId);
  const [res, setRes] = useState<Result | null>(prev?.res ?? null);
  const [running, setRunning] = useState(prev?.running ?? false);
  const [err, setErr] = useState(prev?.err ?? '');

  const refresh = useCallback(async () => {
    if (!datasetId) return;
    const r = await api.get<{ runnable: number }>(`/training/datasets/${datasetId}/ready`).catch(() => null);
    setReady(r?.runnable ?? 0);
  }, [datasetId]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    void api.get<ModelRow[]>('/training/models').then((m) => { setModels(m); setModel((c) => c || m[0]?.name || ''); }).catch(() => {});
  }, []);

  // re-sync when coming back mid-run: poll the cache until the run lands
  useEffect(() => {
    const cur = RUNS.get(datasetId);
    setRes(cur?.res ?? null); setRunning(cur?.running ?? false); setErr(cur?.err ?? '');
    if (!cur?.running) return;
    const t = setInterval(() => {
      const c = RUNS.get(datasetId);
      if (c && !c.running) { setRes(c.res); setErr(c.err); setRunning(false); clearInterval(t); }
    }, 500);
    return () => clearInterval(t);
  }, [datasetId]);

  const run = async () => {
    RUNS.set(datasetId, { running: true, res: null, err: '' });
    setRunning(true); setErr(''); setRes(null);
    const r = await api.post<Result & { error?: string }>(`/training/datasets/${datasetId}/tryout`, { model })
      .catch((e) => ({ error: String(e) } as Result & { error?: string }));
    const entry = (r as { error?: string }).error
      ? { running: false, res: null, err: (r as { error?: string }).error! }
      : { running: false, res: r as Result, err: '' };
    RUNS.set(datasetId, entry);          // lands even if this screen is unmounted
    setRes(entry.res); setErr(entry.err); setRunning(false);
    if (entry.res) onResult?.(entry.res.total - entry.res.passed);
  };

  if (!datasetId) return <div className="empty">Pick a dataset first.</div>;

  return (
    <div className="ty">
      <div className="ty-head">
        <b>{ready}</b> labelled case{ready === 1 ? '' : 's'} ready
        <select value={model} onChange={(e) => setModel(e.target.value)}>
          {models.map((m) => <option key={m.name} value={m.name}>{m.name}</option>)}
        </select>
        <button className="tr-add" disabled={!ready || running} onClick={() => void run()}>
          {running ? 'running… (safe to look around, the result will be here)' : `run ${Math.min(ready, 25)} against it`}
        </button>
        {!ready && <span className="tr-dim">label a few eval items in <b>review</b> first — even 10 is enough to be worth running</span>}
        {err && <span className="rv-err">{err}</span>}
      </div>

      {res && (
        <>
          <div className={res.passed === res.total ? 'rv-ok' : 'tr-unreach'}>
            <b>{res.model}</b> passed <b>{res.passed}</b> of <b>{res.total}</b>.
            {res.passed === res.total
              ? ' Nothing here catches it — these cases are too easy to tell models apart, so harvest harder ones.'
              : ` ${res.total - res.passed} failing case${res.total - res.passed === 1 ? '' : 's'} below — that is your bot getting it wrong on real turns.`}
          </div>
          {res.cases.map((c) => (
            <div key={c.id} className={`ty-case ${c.pass ? 'ok' : 'no'}`}>
              <div className="ty-line">
                <span className={c.pass ? 'ty-pass' : 'ty-fail'}>{c.pass ? 'PASS' : 'FAIL'}</span>
                <span className="tr-tag">{c.tag}</span>
                <span className="ty-prompt">{c.prompt}</span>
                <span className="tr-dim">{(c.ms / 1000).toFixed(1)}s</span>
              </div>
              {!c.pass && (
                <div className="ty-detail">
                  <div className="ty-said">said: {c.said || <i>(nothing)</i>}</div>
                  {c.tools.length > 0 && <div className="tr-dim">called: {c.tools.join(', ')}</div>}
                  <div className="be-fail">✗ {c.failReasons.join(' · ')}</div>
                </div>
              )}
            </div>
          ))}
        </>
      )}
    </div>
  );
}
