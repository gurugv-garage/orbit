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

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/station';

interface Item {
  id: string; tag: string; split: string; reviewed: boolean;
  input: { prompt: string; sessionId: string; ts: number };
  target: { speech: string; tools: { name: string; args: unknown }[] } | null;
  expect: Record<string, unknown> | null;
}
interface Proposal { expect: Record<string, unknown>; because: string[] }

/** Expectations as sentences — JSON is an escape hatch, never the surface. */
function english(e: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(e)) {
    if (k === 'tool') out.push(v === 'any' ? 'must call some tool' : `must call ${String(v)}`);
    else if (k === 'noTool' && v) out.push('must not call any tool');
    else if (k === 'silent' && v) out.push('must stay silent');
    else if (k === 'maxSpeechChars') out.push(`reply under ${String(v)} characters`);
    else if (k === 'minSpeechChars') out.push(`reply at least ${String(v)} characters`);
    else if (k === 'moodTag' && v) out.push('opens with a [face:] mood tag');
    else if (k === 'keywords') out.push(`mentions ${(v as string[]).join(' or ')}`);
    else if (k === 'forbidKeywords') out.push(`never says ${(v as string[]).join(', ')}`);
    else if (k === 'noMove' && v) out.push('must not move');
    else out.push(`${k}: ${JSON.stringify(v)}`);
  }
  return out;
}
interface Stats { total: number; reviewed: number; pending: number; humanEdited: number; acceptedUnedited: number }
interface ExportResult { name: string; cases: number; skippedUnreviewed: number }

export function Review({ datasetId, frozen, onDecided }: { datasetId: string; frozen: boolean; onDecided?: () => void }) {
  const [queue, setQueue] = useState<{ item: Item; proposal: Proposal }[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [i, setI] = useState(0);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(false);
  const [err, setErr] = useState('');
  /** 'verdict' = was the bot right?  'correcting' = it was wrong, say what it should have done. */
  const [phase, setPhase] = useState<'verdict' | 'correcting'>('verdict');
  const [raw, setRaw] = useState(false);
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
    if (cur) { setDraft(JSON.stringify(cur.proposal.expect, null, 2)); setEditing(false); setErr(''); setPhase('verdict'); setRaw(false); }
  }, [cur]);

  /** Corrections: the recorded behaviour was WRONG, so the proposal — which is
   *  derived from it — is wrong too. These replace it rather than tweak it. */
  const corrections = useMemo(() => {
    if (!cur) return [] as { label: string; expect: Record<string, unknown> }[];
    const said = (cur.item.target?.speech ?? '').replace(/\[(?:face|mood)\s*:\s*[a-z_-]+\s*\]/gi, '').trim();
    const called = cur.item.target?.tools?.[0]?.name;
    const out: { label: string; expect: Record<string, unknown> }[] = [];
    if (!called) out.push({ label: `should have called ${cur.item.tag}`, expect: { tool: cur.item.tag, maxSpeechChars: 200 } });
    if (called) out.push({ label: 'should not have called a tool', expect: { noTool: true, maxSpeechChars: 200 } });
    out.push({ label: 'should have stayed silent', expect: { silent: true, noTool: true } });
    if (said) out.push({ label: `too long — cap at ${Math.max(80, Math.round(said.length / 2 / 10) * 10)}`,
      expect: { maxSpeechChars: Math.max(80, Math.round(said.length / 2 / 10) * 10) } });
    return out;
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
    if (r) { setStats(r.stats); onDecided?.(); }
    if (i + 1 >= queue.length) await load(); else setI(i + 1);
  }, [cur, draft, datasetId, i, queue.length, load, frozen]);

  // a/e/r/s — but never while the reviewer is typing in the editor
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) return;
      if (e.key === 'a') void decide('accept');
      else if (e.key === 'w') setPhase('correcting');
      else if (e.key === 'r') void decide('reject');
      else if (e.key === 's') setI((n) => Math.min(n + 1, queue.length - 1));
      else if (e.key === 'e') { setPhase('correcting'); setRaw(true); setEditing(true); setTimeout(() => document.querySelector<HTMLTextAreaElement>('.rv-edit')?.focus(), 0); }
      else if (phase === 'correcting' && /^[1-4]$/.test(e.key)) {
        const c = corrections[Number(e.key) - 1];
        if (c) { setDraft(JSON.stringify(c.expect, null, 2)); setEditing(true); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [decide, queue.length, phase, corrections]);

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
        <span className="rv-keys">[a] right · [w] wrong · [r] junk · [s] skip</span>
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
              <h5>{phase === 'verdict' ? 'was the bot right here?' : 'what should it have done?'}</h5>
              {phase === 'correcting' && (
                <div className="rv-fixes">
                  {corrections.map((c, n) => (
                    <button key={n} className="tr-btn sm" onClick={() => { setDraft(JSON.stringify(c.expect, null, 2)); setEditing(true); }}>
                      <span className="rv-num">{n + 1}</span> {c.label}
                    </button>
                  ))}
                </div>
              )}
              {!raw ? (
                <ul className="rv-eng">
                  {(() => { try { return english(JSON.parse(draft) as Record<string, unknown>); } catch { return ['(invalid — open edit raw)']; } })()
                    .map((li, n) => <li key={n}>{li}</li>)}
                </ul>
              ) : (
                <textarea className="rv-edit" rows={8} value={draft}
                  onFocus={() => setEditing(true)}
                  onChange={(e) => { setDraft(e.target.value); setEditing(true); }} />
              )}
              <button className="be-link rv-raw" onClick={() => setRaw(!raw)}>{raw ? 'show as sentences' : 'edit raw'}</button>
              {err && <div className="rv-err">{err}</div>}
              <ul className="rv-why">
                {cur.proposal.because.map((b, n) => <li key={n}>{b}</li>)}
              </ul>
              {!editing && <div className="tr-dim rv-hint">unedited — accepting as-is records the recorded model’s behaviour as truth</div>}
            </div>
          </div>

          <div className="rv-actions">
            {phase === 'verdict' ? (
              <>
                <button className="tr-add" disabled={frozen} onClick={() => void decide('accept')}>bot was right (a)</button>
                <button className="tr-btn rv-wrong" disabled={frozen} onClick={() => setPhase('correcting')}>bot was wrong (w)</button>
              </>
            ) : (
              <>
                <button className="tr-add" disabled={frozen} onClick={() => void decide('accept')}>save correction (a)</button>
                <button className="tr-btn" onClick={() => { setPhase('verdict'); setDraft(JSON.stringify(cur.proposal.expect, null, 2)); }}>back</button>
              </>
            )}
            <button className="tr-btn" disabled={frozen} onClick={() => void decide('reject')}>junk case (r)</button>
            <button className="tr-btn" onClick={() => setI(Math.min(i + 1, queue.length - 1))}>skip (s)</button>
            <span className="tr-dim">{i + 1} of {queue.length} loaded</span>
            {frozen && <span className="tr-frozen">dataset frozen — duplicate it to keep reviewing</span>}
          </div>
        </div>
      )}
    </div>
  );
}
