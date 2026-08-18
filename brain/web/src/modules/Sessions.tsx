/**
 * Sessions — judge a whole conversation at once.
 *
 * Same row grammar as single turns: a checkbox for bulk, plus per-row quick
 * actions. Adding disables ONLY the row being added (with "adding…" on it),
 * never the rest of the list.
 */

import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/station';

export interface SessionGroup {
  sessionId: string; from: number; to: number; count: number; taken: number; distinct: number;
  tags: string[]; repeatRatio: number; looksLikeTest: boolean; why: string | null; sample: string[];
}

const when = (ts: number) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ');

export function Sessions({ query, onTake, onRemove, busySession, selected, onToggle }: {
  query: string;
  onTake: (sessionId: string, split: 'train' | 'eval') => void;
  onRemove: (sessionId: string) => void;
  busySession: string | null;
  selected: Set<string>;
  onToggle: (sessionId: string) => void;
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
        <b>{rows.length}</b> conversation{rows.length === 1 ? '' : 's'}
        {tests > 0 && (
          <label className="tr-check">
            <input type="checkbox" checked={hideTests} onChange={(e) => setHideTests(e.target.checked)} />
            hide {tests} that look like testing
          </label>
        )}
      </div>
      {shown.map((s) => {
        const adding = busySession === s.sessionId;
        const allIn = s.taken >= s.count;
        return (
          <div key={s.sessionId} className={`ss-row ${s.looksLikeTest ? 'test' : ''}`}>
            <div className="ss-line">
              <input type="checkbox" checked={selected.has(s.sessionId)} onChange={() => onToggle(s.sessionId)} />
              <span className="ss-click" onClick={() => setOpen(open === s.sessionId ? null : s.sessionId)}>
                <span className="ss-when">{when(s.from)}</span>
                <b>{s.count}</b><span className="tr-dim"> turns · {s.distinct} distinct</span>
                {s.looksLikeTest && <span className="ss-flag" title={s.why ?? ''}>looks like testing</span>}
                {s.taken > 0 && !allIn && (
                  <>
                    <span className="ss-taken">{s.taken} of {s.count} in</span>
                    <button className="tw-x" title={`remove its ${s.taken} from the set`}
                      onClick={(e) => { e.stopPropagation(); onRemove(s.sessionId); }}>✕</button>
                  </>
                )}
                <span className="ss-tags">{s.tags.join(' · ')}</span>
              </span>
              {allIn ? (
                <>
                  <span className="ss-allin">✓ in your set</span>
                  <button className="tw-x" title="remove this conversation from the set" onClick={() => onRemove(s.sessionId)}>✕</button>
                </>
              ) : (
                <>
                  <button className="tr-add sm" disabled={adding} onClick={() => onTake(s.sessionId, 'eval')}>
                    {adding ? 'adding…' : '→ test cases'}
                  </button>
                  <button className="tr-btn sm" disabled={adding} onClick={() => onTake(s.sessionId, 'train')}>
                    {adding ? '…' : '→ examples'}
                  </button>
                </>
              )}
            </div>
            {s.why && <div className="ss-why">{s.why}</div>}
            {open === s.sessionId && <ul className="ss-sample">{s.sample.map((p, i) => <li key={i}>{p}</li>)}</ul>}
          </div>
        );
      })}
      {!shown.length && <div className="empty">No conversations match.</div>}
    </div>
  );
}
