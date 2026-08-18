/**
 * Dataset — what is actually IN the set you are building.
 *
 * Harvest greys out rows it has already taken, which tells you an item is gone
 * but not where it went or what the set now looks like. This is the answer to
 * "where is my dataset": every item, what split it is in, how it was tagged,
 * whether it has a label yet, and what that label says.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/station';

interface Item {
  id: string; split: 'train' | 'eval'; tag: string; provenance: string;
  input: { prompt: string; sessionId: string; ts: number };
  target: { speech: string; tools: { name: string; args: unknown }[] } | null;
  expect: Record<string, unknown> | null;
  expectSource: string | null; reviewed: boolean; addedAt: number;
}
interface Full { id: string; name: string; frozen: boolean; sha: string | null; items: Item[] }

export function Dataset({ datasetId, frozen, onChanged }: {
  datasetId: string; frozen: boolean; onChanged: () => void;
}) {
  const [ds, setDs] = useState<Full | null>(null);
  const [split, setSplit] = useState<'all' | 'train' | 'eval'>('all');
  const [tag, setTag] = useState('');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState('');

  const load = useCallback(async () => {
    if (!datasetId) { setDs(null); return; }
    setDs(await api.get<Full>(`/training/datasets/${datasetId}`).catch(() => null));
    setSel(new Set());
  }, [datasetId]);
  useEffect(() => { void load(); }, [load]);

  const items = useMemo(() => (ds?.items ?? []).filter(
    (i) => (split === 'all' || i.split === split) && (!tag || i.tag === tag)), [ds, split, tag]);
  const tags = useMemo(() => [...new Set((ds?.items ?? []).map((i) => i.tag))].sort(), [ds]);
  const counts = useMemo(() => {
    const all = ds?.items ?? [];
    const ev = all.filter((i) => i.split === 'eval');
    return {
      train: all.filter((i) => i.split === 'train').length,
      eval: ev.length,
      labelled: ev.filter((i) => i.reviewed).length,
      byHand: ev.filter((i) => i.expectSource === 'human').length,
    };
  }, [ds]);

  const act = async (path: string, body: Record<string, unknown>, label: string) => {
    if (!sel.size) return;
    const r = await api.post<{ removed?: number; patched?: number }>(
      `/training/datasets/${datasetId}/${path}`, { ids: [...sel], ...body }).catch(() => null);
    setBusy(r ? `${label} ${r.removed ?? r.patched ?? 0}` : 'failed');
    await load(); onChanged();
    setTimeout(() => setBusy(''), 5000);
  };

  if (!datasetId) return <div className="empty">Pick or create a dataset first.</div>;
  if (!ds) return <div className="empty">Loading…</div>;
  if (!ds.items.length) {
    return <div className="empty">
      <b>{ds.name}</b> is empty. Go to <b>harvest</b>, filter for turns you want, select them and add.
    </div>;
  }

  return (
    <div className="ds">
      <div className="ds-head">
        <b>{ds.name}</b>{ds.frozen && <span className="tr-frozen">frozen · {ds.sha}</span>}
        <span className="ds-counts">
          <b>{counts.train}</b> train · <b>{counts.eval}</b> eval
          {counts.eval > 0 && <> · <b>{counts.labelled}</b> labelled ({counts.byHand} by hand)</>}
        </span>
        <div className="tr-spacer" />
        <select value={split} onChange={(e) => setSplit(e.target.value as 'all' | 'train' | 'eval')}>
          <option value="all">both splits</option><option value="train">train</option><option value="eval">eval</option>
        </select>
        <select value={tag} onChange={(e) => setTag(e.target.value)}>
          <option value="">every tag</option>
          {tags.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
      </div>

      <table className="ds-tbl">
        <thead>
          <tr>
            <th><input type="checkbox" checked={!!items.length && items.every((i) => sel.has(i.id))}
              onChange={(e) => setSel(e.target.checked ? new Set(items.map((i) => i.id)) : new Set())} /></th>
            <th>utterance</th><th>tag</th><th>split</th><th>label</th><th>source</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => (
            <tr key={i.id} className={sel.has(i.id) ? 'sel' : ''}>
              <td><input type="checkbox" checked={sel.has(i.id)}
                onChange={() => setSel((s) => { const n = new Set(s); n.has(i.id) ? n.delete(i.id) : n.add(i.id); return n; })} /></td>
              <td className="ds-utt" title={i.target?.speech ?? ''}>{i.input.prompt}</td>
              <td><span className="tr-tag">{i.tag}</span></td>
              <td className={i.split === 'eval' ? 'ds-eval' : ''}>{i.split}</td>
              <td className="ds-lab">
                {i.split === 'train'
                  ? <span className="tr-dim">target: {i.target?.tools.length ? i.target.tools.map((t) => t.name).join(', ') : 'speech only'}</span>
                  : i.reviewed
                    ? <code>{JSON.stringify(i.expect)}</code>
                    : <span className="ds-pending">needs review</span>}
              </td>
              <td className="tr-dim">{i.split === 'eval' && i.reviewed ? (i.expectSource ?? '—') : i.provenance}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="ds-foot">
        <span>{sel.size} selected</span>
        <button className="tr-btn" disabled={!sel.size || frozen} onClick={() => void act('remove', {}, 'removed')}>remove</button>
        <button className="tr-btn" disabled={!sel.size || frozen} onClick={() => void act('patch', { split: 'eval' }, 'moved to eval:')}>→ eval</button>
        <button className="tr-btn" disabled={!sel.size || frozen} onClick={() => void act('patch', { split: 'train' }, 'moved to train:')}>→ train</button>
        <span className="tr-dim">showing {items.length} of {ds.items.length}</span>
        {busy && <span className="tr-busy">{busy}</span>}
      </div>
    </div>
  );
}
