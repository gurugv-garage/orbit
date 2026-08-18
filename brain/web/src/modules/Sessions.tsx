/**
 * Sessions — judge a whole evening at once.
 *
 * Test bursts are flagged with their reason rather than hidden: it is a
 * judgement about your own history, and you were there.
 */

import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/station';

export interface SessionGroup {
  sessionId: string; from: number; to: number; count: number; distinct: number;
  tags: string[]; repeatRatio: number; looksLikeTest: boolean; why: string | null; sample: string[];
}

const when = (ts: number) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ');

export function Sessions({ query, onTake, busy }: {
  query: string; onTake: (sessionId: string, split: 'train' | 'eval') => void; busy: boolean;
}) {
  const [rows, setRows] = useState<SessionGroup[]>([]);
  const [hideTests, setHideTests] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRows(await api.get<SessionGroup[]>(`/training/sessions?${query}`).catch(() => []));
  }, [query]);
  useEffect(() => { void load(); }, [load]);

  const shown = hideTests ? rows.filter((r) => !r.looksLikeTest) : rows;
  const tests = rows.filter((r) => r.looksLikeTest).length;

  return (
    <div className="ss">
      <div className="ss-head">
        <b>{rows.length}</b> session{rows.length === 1 ? '' : 's'}
        {tests > 0 && (
          <label className="tr-check">
            <input type="checkbox" checked={hideTests} onChange={(e) => setHideTests(e.target.checked)} />
            hide {tests} that look like testing
          </label>
        )}
      </div>
      {shown.map((s) => (
        <div key={s.sessionId} className={`ss-row ${s.looksLikeTest ? 'test' : ''}`}>
          <div className="ss-line" onClick={() => setOpen(open === s.sessionId ? null : s.sessionId)}>
            <span className="ss-when">{when(s.from)}</span>
            <b>{s.count}</b><span className="tr-dim">turns · {s.distinct} distinct</span>
            {s.looksLikeTest && <span className="ss-flag" title={s.why ?? ''}>looks like testing</span>}
            <span className="ss-tags">{s.tags.join(' · ')}</span>
            <div className="tr-spacer" />
            <button className="tr-btn sm" disabled={busy} onClick={(e) => { e.stopPropagation(); onTake(s.sessionId, 'train'); }}>take all → train</button>
            <button className="tr-btn sm" disabled={busy} onClick={(e) => { e.stopPropagation(); onTake(s.sessionId, 'eval'); }}>→ eval</button>
          </div>
          {s.why && <div className="ss-why">{s.why}</div>}
          {open === s.sessionId && (
            <ul className="ss-sample">{s.sample.map((p, i) => <li key={i}>{p}</li>)}</ul>
          )}
        </div>
      ))}
      {!shown.length && <div className="empty">No sessions match.</div>}
    </div>
  );
}
