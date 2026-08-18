/**
 * Review — turning harvested eval items into usable cases.
 *
 * The proposal shown here is DERIVED FROM WHAT THE RECORDED MODEL DID, which
 * makes accepting it unedited equivalent to labeling your eval set with the
 * teacher's own behaviour: the teacher then scores 100% by construction and a
 * model that fixes its mistakes is marked wrong. The screen therefore (a) shows
 * WHY each assertion was proposed so it can be judged, and (b) keeps a running
 * count of unedited acceptances, so the problem is visible instead of silent.
 *
 * Keyboard-first because the queue is hundreds long and a mouse-driven one does
 * not get finished — and a half-labeled eval set biases everything downstream.
 */

import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/station';

interface Item {
  id: string; tag: string; split: string; reviewed: boolean;
  input: { prompt: string; sessionId: string; ts: number };
  target: { speech: string; tools: { name: string; args: unknown }[] } | null;
  expect: Record<string, unknown> | null;
}
interface Proposal { expect: Record<string, unknown>; because: string[] }
interface Stats { total: number; reviewed: number; pending: number; humanEdited: number; acceptedUnedited: number }
interface ExportResult { name: string; cases: number; skippedUnreviewed: number }

export function Review({ datasetId, frozen }: { datasetId: string; frozen: boolean }) {
  const [queue, setQueue] = useState<{ item: Item; proposal: Proposal }[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [i, setI] = useState(0);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState('');
  const [exported, setExported] = useState('');

  const load = useCallback(async () => {
    if (!datasetId) return;
    const r = await api.get<{ stats: Stats; queue: { item: Item; proposal: Proposal }[] }>(
      `/training/datasets/${datasetId}/review`).catch(() => null);
    if (r) { setQueue(r.queue); setStats(r.stats); setI(0); }
  }, [datasetId]);

  useEffect(() => { void load(); }, [load]);

  const cur = queue[i];
  useEffect(() => {
    if (cur) { setDraft(JSON.stringify(cur.proposal.expect, null, 2)); setEditing(false); setErr(''); }
  }, [cur]);

  const decide = useCallback(async (verdict: 'accept' | 'reject') => {
    if (!cur || frozen) return;
    let expect: Record<string, unknown> | null = null;
    if (verdict === 'accept') {
      try { expect = JSON.parse(draft) as Record<string, unknown>; }
      catch (e) { setErr(`not valid JSON: ${String(e)}`); return; }
    }
    const r = await api.post<{ edited: boolean; stats: Stats }>(
      `/training/datasets/${datasetId}/review`, { id: cur.item.id, verdict, expect }).catch(() => null);
    if (r) setStats(r.stats);
    if (i + 1 >= queue.length) await load(); else setI(i + 1);
  }, [cur, draft, datasetId, i, queue.length, load, frozen]);

  // a/e/r/s — but never while the reviewer is typing in the editor
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) return;
      if (e.key === 'a') void decide('accept');
      else if (e.key === 'r') void decide('reject');
      else if (e.key === 's') setI((n) => Math.min(n + 1, queue.length - 1));
      else if (e.key === 'e') { setEditing(true); setTimeout(() => document.querySelector<HTMLTextAreaElement>('.rv-edit')?.focus(), 0); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [decide, queue.length]);

  if (!datasetId) return <div className="empty">Pick a dataset first.</div>;
  if (!stats) return <div className="empty">Loading…</div>;

  return (
    <div className="rv">
      <div className="rv-head">
        <b>{stats.reviewed}</b> / {stats.total} reviewed
        <span className="tr-dim"> · {stats.pending} pending</span>
        <div className="tr-spacer" />
        <button className="tr-btn" disabled={!stats.reviewed} title="write the reviewed items out as a case set the bench can run"
          onClick={async () => {
            const r = await api.post<ExportResult>(`/training/datasets/${datasetId}/export`, {}).catch(() => null);
            setExported(r ? `→ case set "${r.name}": ${r.cases} case(s)${r.skippedUnreviewed ? `, ${r.skippedUnreviewed} unreviewed skipped` : ''}` : 'export failed');
            setTimeout(() => setExported(''), 9000);
          }}>export as case set</button>
        <span className="rv-keys">[a]ccept [e]dit [r]eject [s]kip</span>
      </div>

      {exported && <div className="rv-ok">{exported} — pick it in Benchmarks to run a model against it.</div>}
      {stats.reviewed > 0 && (
        <div className={stats.acceptedUnedited > stats.humanEdited ? 'tr-unreach' : 'rv-ok'}>
          {stats.humanEdited} edited by hand · {stats.acceptedUnedited} accepted unedited.
          {stats.acceptedUnedited > stats.humanEdited
            ? ' ⚠ Most labels are still the machine’s own proposal, derived from what the recorded model did — that is teacher-labeled eval data, and it scores the teacher 100% by construction.'
            : ' Labels are mostly yours, so the eval set can disagree with the recorded model.'}
        </div>
      )}

      {!cur ? <div className="empty">Nothing pending — harvest some turns into the eval split.</div> : (
        <div className="rv-card">
          <div className="rv-prompt">“{cur.item.input.prompt}”</div>
          <div className="tr-dim rv-meta">
            {cur.item.tag} · session {cur.item.input.sessionId} · {new Date(cur.item.input.ts).toISOString().slice(0, 16).replace('T', ' ')}
          </div>

          <div className="rv-cols">
            <div>
              <h5>what the recorded model did</h5>
              <div className="rv-said">{cur.item.target?.speech || <i>(said nothing)</i>}</div>
              {cur.item.target?.tools.length
                ? cur.item.target.tools.map((t, n) => (
                    <div key={n} className="rv-call">▶ {t.name}({JSON.stringify(t.args).slice(0, 90)})</div>))
                : <div className="tr-dim">no tool call</div>}
            </div>
            <div>
              <h5>expect — what SHOULD happen</h5>
              <textarea className="rv-edit" rows={8} value={draft}
                onFocus={() => setEditing(true)}
                onChange={(e) => { setDraft(e.target.value); setEditing(true); }} />
              {err && <div className="rv-err">{err}</div>}
              <ul className="rv-why">
                {cur.proposal.because.map((b, n) => <li key={n}>{b}</li>)}
              </ul>
              {!editing && <div className="tr-dim rv-hint">unedited — accepting as-is records the recorded model’s behaviour as truth</div>}
            </div>
          </div>

          <div className="rv-actions">
            <button className="tr-add" disabled={frozen} onClick={() => void decide('accept')}>accept (a)</button>
            <button className="tr-btn" disabled={frozen} onClick={() => void decide('reject')}>reject (r)</button>
            <button className="tr-btn" onClick={() => setI(Math.min(i + 1, queue.length - 1))}>skip (s)</button>
            <span className="tr-dim">{i + 1} of {queue.length} loaded</span>
            {frozen && <span className="tr-frozen">dataset frozen — duplicate it to keep reviewing</span>}
          </div>
        </div>
      )}
    </div>
  );
}
