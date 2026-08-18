/**
 * Harvest — recorded traffic into a curated dataset.
 * Spec: docs/inprogress/training-harvest.md.
 *
 * Three panes: filters, candidates, coverage. The coverage pane is the point —
 * it is the instrument that says whether the target distribution is reachable
 * by harvesting at all, and it counts harvested and synthesised separately so
 * authored examples can never silently satisfy a quota for real traffic.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/station';
import { Review } from './Review';
import { Dataset } from './Dataset';
import { Tryout } from './Tryout';
import './training.css';

interface Candidate {
  id: string; sessionId: string; turnId: string; ts: number; bot: string | null;
  prompt: string; dedupKey: string; dupCount: number; tools: string[]; tag: string;
  speech: string; triggerKind: string; stepCount: number; hadError: boolean; inDataset: boolean;
}
interface Dataset { id: string; name: string; createdAt: number; frozen: boolean; sha: string | null; targets: Record<string, number> }
interface CoverageRow { tag: string; targetPct: number; targetCount: number; harvested: number; synthesised: number; total: number; available: number }
interface Coverage { datasetId: string; goal: { train: number; eval: number }; have: { train: number; eval: number }; rows: CoverageRow[]; unreachable: string[] }
interface HistRow { tag: string; count: number; pct: number }

const fmtTime = (ts: number) => new Date(ts).toISOString().slice(5, 16).replace('T', ' ');

export function Training() {
  const [datasets, setDatasets] = useState<Dataset[]>([]);
  const [dsId, setDsId] = useState<string>('');
  const [cands, setCands] = useState<{ rows: Candidate[]; total: number }>({ rows: [], total: 0 });
  const [cov, setCov] = useState<Coverage | null>(null);
  const [hist, setHist] = useState<HistRow[]>([]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [split, setSplit] = useState<'train' | 'eval'>('train');
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [bulkTag, setBulkTag] = useState('');
  const [mode, setMode] = useState<'harvest' | 'dataset' | 'review' | 'tryout'>('harvest');

  // filters
  const [trigger, setTrigger] = useState('user');
  const [tool, setTool] = useState('');
  const [outcome, setOutcome] = useState('');
  const [search, setSearch] = useState('');
  const [minWords, setMinWords] = useState(4);
  const [hideDups, setHideDups] = useState(true);
  const [limit] = useState(60);

  const ds = datasets.find((d) => d.id === dsId) ?? null;

  const loadDatasets = useCallback(async () => {
    const list = await api.get<Dataset[]>('/training/datasets').catch(() => []);
    setDatasets(list);
    setDsId((cur) => cur || list[0]?.id || '');
  }, []);

  const loadCoverage = useCallback(async (id: string) => {
    if (!id) { setCov(null); return; }
    setCov(await api.get<Coverage>(`/training/datasets/${id}/coverage`).catch(() => null));
  }, []);

  const loadCands = useCallback(async () => {
    const p = new URLSearchParams();
    if (trigger) p.set('trigger', trigger);
    if (tool) p.set('tool', tool);
    if (outcome) p.set('outcome', outcome);
    if (search) p.set('search', search);
    if (minWords) p.set('minWords', String(minWords));
    if (hideDups) p.set('hideDuplicates', '1');
    if (dsId) p.set('dataset', dsId);
    p.set('limit', String(limit));
    setCands(await api.get<{ rows: Candidate[]; total: number }>(`/training/candidates?${p}`).catch(() => ({ rows: [], total: 0 })));
  }, [trigger, tool, outcome, search, minWords, hideDups, dsId, limit]);

  useEffect(() => { void loadDatasets(); void api.get<HistRow[]>('/training/histogram').then(setHist).catch(() => {}); }, [loadDatasets]);
  useEffect(() => { void loadCands(); }, [loadCands]);
  useEffect(() => { void loadCoverage(dsId); }, [dsId, loadCoverage]);

  const add = async () => {
    if (!dsId || !sel.size) return;
    setBusy('adding…');
    const r = await api.post<{ added: number; skippedDuplicate: number; skippedPresent: number }>(
      // harvesting under a tool filter means "these are examples of that tool"
      `/training/datasets/${dsId}/items`, { ids: [...sel], split, tag: tool || undefined }).catch((e) => ({ added: 0, skippedDuplicate: 0, skippedPresent: 0, err: String(e) }));
    setBusy(`added ${r.added} → ${split}${tool ? ` as ${tool}` : ''}` +
      (r.skippedDuplicate ? ` · ${r.skippedDuplicate} near-duplicate${r.skippedDuplicate === 1 ? '' : 's'} skipped` : '') +
      (r.skippedPresent ? ` · ${r.skippedPresent} already present` : ''));
    setSel(new Set());
    await Promise.all([loadCands(), loadCoverage(dsId)]);
    setTimeout(() => setBusy(''), 6000);
  };

  const newDataset = async () => {
    const name = prompt('dataset name', `orbit-${new Date().toISOString().slice(0, 10)}`);
    if (!name) return;
    const d = await api.post<Dataset>('/training/datasets', { name }).catch(() => null);
    if (d) { await loadDatasets(); setDsId(d.id); }
  };

  // Production-shaped targets are reachable by construction, so the coverage
  // warning can never fire under them. 'balanced' is what training actually
  // wants (production is ~86% plain chat) and is what exposes which tools real
  // traffic cannot supply.
  const setPreset = async (preset: string) => {
    if (!preset || !dsId) return;
    await api.post(`/training/datasets/${dsId}/targets`, { preset }).catch(() => {});
    await Promise.all([loadDatasets(), loadCoverage(dsId)]);
    setBusy(`targets → ${preset}`);
    setTimeout(() => setBusy(''), 4000);
  };

  const doFreeze = async () => {
    if (!dsId || !confirm('Freeze this dataset? It becomes immutable — duplicate it to keep editing.')) return;
    await api.post(`/training/datasets/${dsId}/freeze`, {}).catch(() => {});
    await loadDatasets();
  };

  // The tag drives quota accounting, so a wrong auto-tag does not mislabel one
  // row — it makes the coverage meter wrong. Retag applies to selected rows
  // that are already in the dataset.
  const retag = async () => {
    if (!dsId || !bulkTag || !sel.size) return;
    const r = await api.post<{ patched: number }>(`/training/datasets/${dsId}/patch`, { ids: [...sel], tag: bulkTag })
      .catch(() => ({ patched: 0 }));
    setBusy(r.patched ? `retagged ${r.patched} → ${bulkTag}` : 'nothing retagged (select rows already in the dataset)');
    await Promise.all([loadCands(), loadCoverage(dsId)]);
    setTimeout(() => setBusy(''), 6000);
  };

  const toggle = (id: string) => setSel((s) => { const n = new Set(s); n.has(id) ? n.delete(id) : n.add(id); return n; });
  const allShown = cands.rows.filter((c) => !c.inDataset).map((c) => c.id);
  const selectAllShown = () => setSel((s) => (allShown.every((i) => s.has(i)) ? new Set() : new Set([...s, ...allShown])));

  const tools = useMemo(() => hist.map((h) => h.tag).filter((t) => t !== 'chat'), [hist]);
  const gap = (r: CoverageRow) => r.targetCount - r.total;

  return (
    <section className="tr">
      <div className="tr-bar">
        <h2 className="title" style={{ margin: 0 }}>Harvest</h2>
        <div className="tr-modes">
          <button className={`tr-chip ${mode === 'harvest' ? 'on' : ''}`} onClick={() => setMode('harvest')}>harvest</button>
          <button className={`tr-chip ${mode === 'dataset' ? 'on' : ''}`} onClick={() => setMode('dataset')}>dataset</button>
          <button className={`tr-chip ${mode === 'review' ? 'on' : ''}`} onClick={() => setMode('review')}>review eval</button>
          <button className={`tr-chip ${mode === 'tryout' ? 'on' : ''}`} onClick={() => setMode('tryout')}>try it out</button>
        </div>
        <div className="tr-spacer" />
        <label>dataset</label>
        <select value={dsId} onChange={(e) => setDsId(e.target.value)}>
          {!datasets.length && <option value="">— none —</option>}
          {datasets.map((d) => <option key={d.id} value={d.id}>{d.name}{d.frozen ? ' 🔒' : ''}</option>)}
        </select>
        <button className="tr-btn" onClick={newDataset}>+ new</button>
        {ds && !ds.frozen && (
          <>
            <label>targets</label>
            <select value="" onChange={(e) => void setPreset(e.target.value)}>
              <option value="">preset…</option>
              <option value="production">production-shaped</option>
              <option value="balanced">balanced (equal per tool)</option>
            </select>
            <button className="tr-btn" onClick={doFreeze}>freeze</button>
          </>
        )}
        {ds?.frozen && <span className="tr-frozen" title={`sha ${ds.sha}`}>frozen · {ds.sha}</span>}
      </div>

      {mode === 'tryout' ? <Tryout datasetId={dsId} />
      : mode === 'dataset' ? <Dataset datasetId={dsId} frozen={!!ds?.frozen} onChanged={() => { void loadCoverage(dsId); void loadCands(); }} />
      : mode === 'review' ? <Review datasetId={dsId} frozen={!!ds?.frozen} /> : (
      <>
      <div className="tr-cols">
        <aside className="tr-filters">
          <h4>filters</h4>
          <label>trigger</label>
          <select value={trigger} onChange={(e) => setTrigger(e.target.value)}>
            <option value="">any</option><option value="user">user</option>
            <option value="self">self</option><option value="perception">perception</option>
          </select>
          <label>tool called</label>
          <select value={tool} onChange={(e) => setTool(e.target.value)}>
            <option value="">any</option>
            {tools.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
          <label>outcome</label>
          <select value={outcome} onChange={(e) => setOutcome(e.target.value)}>
            <option value="">any</option><option value="tool">called a tool</option>
            <option value="spoke">spoke</option><option value="error">errored</option>
          </select>
          <label>min words</label>
          <input type="number" min={0} value={minWords} onChange={(e) => setMinWords(Number(e.target.value))} />
          <label className="tr-check">
            <input type="checkbox" checked={hideDups} onChange={(e) => setHideDups(e.target.checked)} /> hide near-duplicates
          </label>
          <label>search</label>
          <input value={search} placeholder="utterance contains…" onChange={(e) => setSearch(e.target.value)} />
          <div className="tr-note">{cands.total.toLocaleString()} match</div>
        </aside>

        <div className="tr-list">
          <div className="tr-list-head">
            <button className="tr-btn sm" onClick={selectAllShown}>
              {allShown.length && allShown.every((i) => sel.has(i)) ? 'clear' : `select ${allShown.length} shown`}
            </button>
            <span className="tr-dim">showing {cands.rows.length} of {cands.total.toLocaleString()}</span>
          </div>
          {cands.rows.map((c) => (
            <div key={c.id} className={`tr-row ${c.inDataset ? 'in' : ''} ${sel.has(c.id) ? 'sel' : ''}`}>
              <label className="tr-pick">
                <input type="checkbox" disabled={c.inDataset} checked={sel.has(c.id)} onChange={() => toggle(c.id)} />
              </label>
              <div className="tr-body" onClick={() => setOpen(open === c.id ? null : c.id)}>
                <div className="tr-line1">
                  {/* under a tool filter the item will be ADDED as that tool
                      (see add()), so show what you will get, not the auto-tag */}
                  <span className="tr-tag" title={tool && tool !== c.tag ? `auto-tagged ${c.tag}; will be added as ${tool}` : undefined}>
                    {tool || c.tag}{tool && tool !== c.tag ? ' *' : ''}
                  </span>
                  <span className="tr-prompt">{c.prompt}</span>
                </div>
                <div className="tr-line2">
                  {fmtTime(c.ts)} · {c.triggerKind}
                  {c.dupCount > 1 && <span className="tr-dup" title="times this utterance appears">×{c.dupCount}</span>}
                  {c.tools.length > 0 && <span className="tr-tools">{c.tools.join(', ')}</span>}
                  {c.hadError && <span className="tr-err">ERROR</span>}
                  {c.inDataset && <span className="tr-in">in dataset</span>}
                </div>
                {open === c.id && (
                  <div className="tr-detail">
                    <div><b>said:</b> {c.speech || <i>(nothing)</i>}</div>
                    <div className="tr-dim">session {c.sessionId} · turn {c.turnId} · {c.stepCount} step(s)</div>
                  </div>
                )}
              </div>
            </div>
          ))}
          {!cands.rows.length && <div className="empty">No candidates match these filters.</div>}
        </div>

        <aside className="tr-cov">
          <h4>coverage</h4>
          {!cov ? (
            <div className="tr-empty-cov">
              <p>No dataset selected. Coverage tracks what a dataset still needs against a target distribution.</p>
              <button className="tr-btn" onClick={newDataset}>+ create one</button>
            </div>
          ) : (
            <>
              <div className="tr-totals">
                <div><b>{cov.have.train}</b> / {cov.goal.train} <span className="tr-dim">train</span></div>
                <div><b>{cov.have.eval}</b> / {cov.goal.eval} <span className="tr-dim">eval</span>
                  {cov.have.eval < cov.goal.eval && <span className="tr-warnmark" title="eval labels must be reviewed, never auto-filled"> ⚠</span>}
                </div>
              </div>
              {cov.unreachable.length > 0 && (
                <div className="tr-unreach">
                  ⚠ <b>{cov.unreachable.length}</b> tag{cov.unreachable.length === 1 ? '' : 's'} cannot be
                  filled from real traffic — these need synthesised examples, which are counted separately below.
                  <span className="tr-dim"> {cov.unreachable.slice(0, 8).join(', ')}{cov.unreachable.length > 8 ? '…' : ''}</span>
                </div>
              )}
              <div className="tr-covhead"><span>tag</span><span>have / target</span></div>
              {cov.rows.filter((r) => r.targetCount > 0 || r.total > 0).map((r) => {
                const pct = r.targetCount ? Math.min(1, r.total / r.targetCount) : 1;
                const hpct = r.targetCount ? Math.min(1, r.harvested / r.targetCount) : 1;
                const short = r.targetCount > r.available;
                return (
                  <div key={r.tag} className="tr-covrow" title={`${r.available} available in recorded traffic`}>
                    <div className="tr-covtag">{r.tag}{short && <span className="tr-short" title="target exceeds what real traffic can supply">!</span>}</div>
                    <div className="tr-covbar">
                      <div className="tr-covbar-h" style={{ width: `${hpct * 100}%` }} />
                      <div className="tr-covbar-s" style={{ width: `${(pct - hpct) * 100}%` }} />
                    </div>
                    <div className="tr-covnum">{r.total}/{r.targetCount}{gap(r) > 0 && <span className="tr-gap"> −{gap(r)}</span>}</div>
                  </div>
                );
              })}
              <div className="tr-legend"><span className="k h" /> harvested <span className="k s" /> synthesised</div>
            </>
          )}
        </aside>
      </div>

      <div className="tr-foot">
        <span className="tr-selcount">{sel.size} selected</span>
        <label className="tr-split">
          <input type="radio" checked={split === 'train'} onChange={() => setSplit('train')} /> train
        </label>
        <label className="tr-split">
          <input type="radio" checked={split === 'eval'} onChange={() => setSplit('eval')} /> eval
        </label>
        <button className="tr-add" disabled={!sel.size || !dsId || !!ds?.frozen} onClick={add}>
          add {sel.size} → {split}
        </button>
        <span className="tr-dim">|</span>
        <label className="tr-split">retag as</label>
        <select value={bulkTag} onChange={(e) => setBulkTag(e.target.value)}>
          <option value="">—</option>
          {tools.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
        <button className="tr-btn sm" disabled={!bulkTag || !sel.size || !!ds?.frozen} onClick={retag}>
          retag {sel.size}
        </button>
        {split === 'eval' && <span className="tr-dim">eval items need review before they mean anything — labels are never auto-filled</span>}
        {busy && <span className="tr-busy">{busy}</span>}
      </div>
      </>
      )}
    </section>
  );
}
