/**
 * Try-out — "does my bot pass what I just labelled?"
 *
 * Appears as soon as a handful of eval items are labelled, because the payoff
 * has to arrive early or the labelling never gets done. Failures are listed
 * first: a passing case tells you nothing you did not already assume.
 */

import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/station';

interface TryCase { id: string; tag: string; prompt: string; pass: boolean; said: string; tools: string[]; failReasons: string[]; ms: number }
interface Result { model: string; total: number; passed: number; cases: TryCase[] }
interface ModelRow { name: string; cost: string; tier: string }

export function Tryout({ datasetId, onResult }: { datasetId: string; onResult?: (fails: number) => void }) {
  const [ready, setReady] = useState(0);
  const [models, setModels] = useState<ModelRow[]>([]);
  const [model, setModel] = useState('');
  const [res, setRes] = useState<Result | null>(null);
  const [running, setRunning] = useState(false);
  const [err, setErr] = useState('');

  const refresh = useCallback(async () => {
    if (!datasetId) return;
    const r = await api.get<{ runnable: number }>(`/training/datasets/${datasetId}/ready`).catch(() => null);
    setReady(r?.runnable ?? 0);
  }, [datasetId]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    void api.get<ModelRow[]>('/training/models').then((m) => { setModels(m); setModel((c) => c || m[0]?.name || ''); }).catch(() => {});
  }, []);

  const run = async () => {
    setRunning(true); setErr(''); setRes(null);
    const r = await api.post<Result & { error?: string }>(`/training/datasets/${datasetId}/tryout`, { model })
      .catch((e) => ({ error: String(e) } as Result & { error?: string }));
    if ((r as { error?: string }).error) setErr((r as { error?: string }).error!);
    else { setRes(r); onResult?.(r.total - r.passed); }
    setRunning(false);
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
          {running ? 'running…' : `run ${Math.min(ready, 25)} against it`}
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
