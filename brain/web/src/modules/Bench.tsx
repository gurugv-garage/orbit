/**
 * Benchmarks — a RUN comparison view.
 *
 * A run is one model against the suite: one model, one run, one file. Columns
 * are runs, picked across every stored run, so the same model benched twice
 * sits beside itself and different models sit side by side.
 *
 * Within a run each case is attempted N times; a cell is the fraction of those
 * attempts that passed (1/2, 0/1) — never a percentage, because at n=2 "50%"
 * reads like a measurement when it is one pass and one fail. Pin a column to a
 * single attempt with its header dropdown.
 *
 * Case sets drift between runs (a text-only model skips the vision cases; the
 * suite grows). Cells a run never executed show NA, and the banner above the
 * table names them — a blank must never imply a failure.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/station';
import { useStationEvents } from '../lib/useStation';
import './bench.css';

interface IndexEntry { file: string; snapshot: string; ts: string; note?: string | null }
interface Latency { p50: number; p90: number; firstEventP50: number }
interface Quality { score: number | null; notes: string }
interface RunRow { pass: boolean; ms: number; output: string; toolCalls: { name: string; args: string }[]; error: string | null; failReasons?: string[] }
interface CaseResult {
  id: string; capability: string; prompt: string; image: string | null;
  n: number; passRate: number; latency: Latency; objective: Record<string, string>;
  runs: RunRow[]; quality?: Quality;
}
interface ModelResult {
  name: string; model: string; api: string; vision: boolean; tier: string; cost: string;
  issues: string[]; cases: CaseResult[];
}
interface Snapshot { run: { snapshot: string; ts: string; host: string; note: string | null; systemPrompt: string; caseSet?: string }; models: ModelResult[] }
interface ModelSpec { name: string; tier: string; cost: string }
type Progress =
  | { kind: 'start'; total: number; models: string[]; caseIds: string[] }
  | { kind: 'case'; model: string; caseId: string; passRate: number }
  | { kind: 'grading'; model: string }
  | { kind: 'done'; file: string }
  | { kind: 'error'; message: string };

/** One table column = one run (one model), optionally pinned to a single attempt. */
interface Col { key: string; file: string; runId: string; ts: string; model: ModelResult; attempt: number | null; caseSet: string }
interface RowKey { capability: string; id: string; prompt: string; image: string | null }

const fmtMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`);
const passColor = (r: number) => `hsl(${Math.round(r * 125)}, 60%, 45%)`;
const qColor = (q: number | null) => (q == null ? 'var(--dim)' : `hsl(${Math.round(((q - 1) / 4) * 125)}, 55%, 48%)`);
const ckey = (c: { capability: string; id: string }) => `${c.capability}/${c.id}`;
const passed = (c: CaseResult) => c.runs.filter((r) => r.pass).length;
const MAX_COLS = 8;

export function Bench() {
  const [index, setIndex] = useState<IndexEntry[]>([]);
  const [snaps, setSnaps] = useState<Record<string, Snapshot>>({});
  const [sel, setSel] = useState<string[]>([]);
  const [attemptSel, setAttemptSel] = useState<Record<string, number | null>>({});
  const [models, setModels] = useState<ModelSpec[]>([]);
  const [pick, setPick] = useState<Set<string>>(new Set());
  const [run, setRun] = useState<{ active: boolean; done: number; total: number; phase: string }>(
    { active: false, done: 0, total: 0, phase: '' });
  const [showPrompt, setShowPrompt] = useState(false);
  const [caseSets, setCaseSets] = useState<string[]>(['built-in']);
  const [caseSet, setCaseSet] = useState('built-in');

  /** Load the index AND every snapshot: columns are chosen across snapshots, and
   *  the index alone does not say which models a snapshot contains. */
  const loadAll = useCallback(async () => {
    const idx = await api.get<IndexEntry[]>('/bench/results/index.json').catch(() => []);
    setIndex(idx);
    const loaded = await Promise.all(idx.map(async (i) =>
      [i.file, await api.get<Snapshot>(`/bench/results/${i.file}`).catch(() => null)] as const));
    const map: Record<string, Snapshot> = {};
    for (const [file, s] of loaded) if (s) map[file] = s;
    setSnaps(map);
    // Default: every stored run, newest first — side-by-side comparison up front.
    setSel(idx.filter((i) => map[i.file]).map((i) => i.file).slice(0, MAX_COLS));
  }, []);

  useEffect(() => {
    void loadAll();
    void api.get<ModelSpec[]>('/bench/models').then((m) => { setModels(m); setPick(new Set(m.map((x) => x.name))); }).catch(() => {});
    void api.get<string[]>('/bench/casesets').then(setCaseSets).catch(() => {});
  }, [loadAll]);

  useStationEvents('station', useCallback((e) => {
    if (e.kind !== 'bench') return;
    const p = e.payload as Progress;
    if (p.kind === 'start') setRun({ active: true, done: 0, total: p.total, phase: 'running' });
    else if (p.kind === 'case') setRun((r) => ({ ...r, done: r.done + 1, phase: `${p.model}: ${p.caseId}` }));
    else if (p.kind === 'grading') setRun((r) => ({ ...r, phase: `grading ${p.model}…` }));
    else if (p.kind === 'done') { setRun({ active: false, done: 0, total: 0, phase: '' }); void loadAll(); }
    else if (p.kind === 'error') setRun({ active: false, done: 0, total: 0, phase: `error: ${p.message}` });
  }, [loadAll]));

  const start = async () => {
    setRun({ active: true, done: 0, total: 0, phase: 'starting…' });
    await api.post('/bench/run', { models: [...pick], caseSet }).catch((err) => setRun({ active: false, done: 0, total: 0, phase: String(err) }));
  };

  const cols: Col[] = useMemo(() => sel.flatMap((file) => {
    const s = snaps[file]; const m = s?.models[0];   // one run = one model
    return m && s ? [{ key: file, file, runId: s.run.snapshot, ts: s.run.ts, model: m,
      attempt: attemptSel[file] ?? null, caseSet: s.run.caseSet ?? 'built-in' }] : [];
  }), [sel, snaps, attemptSel]);

  const available = useMemo(() => index.flatMap((i) => {
    const m = snaps[i.file]?.models[0];
    return m ? [{ key: i.file, label: m.name, runId: i.snapshot, ts: i.ts }] : [];
  }), [index, snaps]);

  const toggle = (k: string) => setSel((s) => (s.includes(k) ? s.filter((x) => x !== k) : (s.length >= MAX_COLS ? s : [...s, k])));

  const caseSetsDiffer = useMemo(() => new Set(cols.map((c) => c.caseSet)).size > 1, [cols]);

  const promptsDiffer = useMemo(() => {
    const set = new Set(cols.map((c) => snaps[c.file]?.run.systemPrompt ?? ''));
    return set.size > 1;
  }, [cols, snaps]);

  return (
    <section className="bench">
      <div className="be-bar">
        <h2 className="title" style={{ margin: 0 }}>Benchmarks</h2>
        <div className="be-spacer" />
        {!run.active && (
          <>
            <div className="be-models">
              {models.map((m) => (
                <button key={m.name} className={`be-chip ${pick.has(m.name) ? 'on' : ''}`}
                  onClick={() => setPick((s) => { const n = new Set(s); if (n.has(m.name)) n.delete(m.name); else n.add(m.name); return n; })}>
                  {m.name}
                </button>
              ))}
            </div>
            <select className="be-caseset" value={caseSet} onChange={(e) => setCaseSet(e.target.value)}
              title="which case set the run is scored against">
              {caseSets.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <button className="be-run" disabled={pick.size === 0} onClick={start}>▶ run {pick.size} model{pick.size === 1 ? '' : 's'}</button>
          </>
        )}
        {run.active && (
          <div className="be-prog">
            <div className="be-prog-bar"><div style={{ width: run.total ? `${(run.done / run.total) * 100}%` : '8%' }} /></div>
            <span className="be-prog-txt">{run.phase}{run.total ? ` · ${run.done}/${run.total}` : ''}</span>
          </div>
        )}
      </div>

      <div className="be-sub be-compare">
        <label>runs</label>
        <div className="be-colpick">
          {available.map((a) => (
            <button key={a.key} className={`be-chip ${sel.includes(a.key) ? 'on' : ''}`}
              title={`${a.label} — run ${a.runId} · ${a.ts.slice(0, 16).replace('T', ' ')}`}
              onClick={() => toggle(a.key)}>
              {a.label}<span className="be-chip-sub">{a.ts.slice(0, 10)}</span>
            </button>
          ))}
        </div>
        {sel.length >= MAX_COLS && <span className="be-meta">max {MAX_COLS} runs</span>}
        {cols[0] && <button className="be-link" onClick={() => setShowPrompt((v) => !v)}>{showPrompt ? 'hide' : 'show'} system prompt</button>}
      </div>

      {caseSetsDiffer && (
        <div className="be-warn">
          ⚠ these runs were scored against <b>different case sets</b> ({[...new Set(cols.map((c) => c.caseSet))].join(', ')}) —
          the totals are not comparable, only the rows both actually ran.
        </div>
      )}
      {promptsDiffer && (
        <div className="be-warn">
          ⚠ these columns did not all use the same system prompt — cross-column comparison is not like-for-like.
        </div>
      )}
      {showPrompt && cols[0] && <pre className="be-prompt">{snaps[cols[0].file]?.run.systemPrompt}</pre>}

      {cols.length === 0 ? <div className="empty">No snapshots yet — pick model(s) and hit run.</div>
        : <Matrix cols={cols}
            setAttempt={(k, v) => setAttemptSel((r) => ({ ...r, [k]: v }))} />}
    </section>
  );
}

function Matrix({ cols, setAttempt }: {
  cols: Col[]; setAttempt: (k: string, v: number | null) => void;
}) {
  /** Union of every case any selected column ran, in capability order. */
  const order = useMemo(() => {
    const seen = new Set<string>(); const rows: RowKey[] = [];
    for (const col of cols) for (const c of col.model.cases) {
      if (seen.has(ckey(c))) continue;
      seen.add(ckey(c)); rows.push({ capability: c.capability, id: c.id, prompt: c.prompt, image: c.image });
    }
    return rows.sort((a, b) => a.capability.localeCompare(b.capability));
  }, [cols]);

  /** Cases some column ran and another did not — the NA cells, named. */
  const gaps = useMemo(() => {
    if (cols.length < 2) return [] as { row: RowKey; missing: string[] }[];
    const out: { row: RowKey; missing: string[] }[] = [];
    for (const row of order) {
      const missing = cols.filter((c) => !c.model.cases.some((x) => ckey(x) === ckey(row))).map((c) => c.model.name);
      if (missing.length) out.push({ row, missing });
    }
    return out;
  }, [order, cols]);

  const summary = (col: Col) => {
    if (col.attempt == null) {
      const p = col.model.cases.reduce((a, c) => a + passed(c), 0);
      const t = col.model.cases.reduce((a, c) => a + (c.runs.length || c.n), 0);
      return { p, t };
    }
    const withAttempt = col.model.cases.filter((c) => c.runs[col.attempt!]);
    return { p: withAttempt.filter((c) => c.runs[col.attempt!]!.pass).length, t: withAttempt.length };
  };

  const maxAttempts = (col: Col) => col.model.cases.reduce((a, c) => Math.max(a, c.runs.length), 0);

  let lastCap = '';
  return (
    <>
      {gaps.length > 0 && (
        <div className="be-warn">
          ⚠ these runs did not use the same case set — <b>{gaps.length}</b> case
          {gaps.length === 1 ? '' : 's'} shown as <b>NA</b> were never run by at least one column
          (most often: a text-only model skips the vision cases, or the suite changed between runs).
          <span className="be-warn-list"> {gaps.slice(0, 6).map((g) => `${ckey(g.row)} — NA for ${g.missing.join(', ')}`).join(' · ')}{gaps.length > 6 ? ` · +${gaps.length - 6} more` : ''}</span>
        </div>
      )}
      <table className="be-matrix">
        <thead>
          <tr>
            <th className="be-th-case">case</th>
            {cols.map((col) => {
              const s = summary(col); const n = maxAttempts(col);
              const rate = s.t ? s.p / s.t : 0;
              return (
                <th key={col.key}>
                  <div className="be-mname">{col.model.name}{col.model.vision && <span title="vision"> 👁</span>}</div>
                  <div className="be-msnap" title={`run ${col.runId} · ${col.ts.slice(0, 16).replace('T', ' ')}`}>
                    {col.ts.slice(0, 10)} · {col.caseSet}
                  </div>
                  <div className="be-msum">
                    <span style={{ color: passColor(rate) }}>{s.p}/{s.t}</span>
                    <span className="be-pct">{s.t ? `${Math.round(rate * 100)}%` : '—'}</span>
                  </div>
                  {n > 1 && (
                    <select className="be-runsel" value={col.attempt == null ? 'all' : String(col.attempt)}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setAttempt(col.key, e.target.value === 'all' ? null : Number(e.target.value))}>
                      <option value="all">all {n} attempts</option>
                      {Array.from({ length: n }, (_, i) => <option key={i} value={i}>attempt {i + 1}</option>)}
                    </select>
                  )}
                  <div className="be-mcost">{col.model.cost || col.model.tier}</div>
                  {col.model.issues.length > 0 && <div className="be-issues" title={col.model.issues.join('\n')}>⚠ {col.model.issues.length}</div>}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {order.map((row) => {
            const cells = cols.map((col) => col.model.cases.find((c) => ckey(c) === ckey(row)));
            const scores = cells.map((c, i) => {
              if (!c) return -1;
              const col = cols[i]!;
              if (col.attempt == null) return (c.runs.length ? passed(c) / c.runs.length : 0);
              const r = c.runs[col.attempt]; return r ? (r.pass ? 1 : 0) : -1;
            });
            const best = Math.max(...scores);
            const head = row.capability !== lastCap ? (lastCap = row.capability) : null;
            return <Row key={ckey(row)} row={row} cells={cells} cols={cols} best={best} capHead={head} />;
          })}
        </tbody>
      </table>
    </>
  );
}

function Row({ row, cells, cols, best, capHead }: {
  row: RowKey; cells: (CaseResult | undefined)[]; cols: Col[]; best: number; capHead: string | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {capHead && <tr className="be-cap"><td colSpan={cols.length + 1}>{capHead}</td></tr>}
      <tr className={`be-row ${open ? 'open' : ''}`} onClick={() => setOpen((v) => !v)}>
        <td className="be-case">
          <span className="be-tw">{open ? '▾' : '▸'}</span>
          <b>{row.id}</b>
          <div className="be-prompt-s">{row.prompt}</div>
        </td>
        {cells.map((c, i) => {
          const col = cols[i]!;
          if (!c) {
            return <td key={col.key} className="be-na"
              title={`${col.model.name} — this run never executed this case, so there is no result (not a failure)`}>NA</td>;
          }
          if (col.attempt != null) {
            const r = c.runs[col.attempt];
            if (!r) {
              return <td key={col.key} className="be-na"
                title={`${col.model.name} has no attempt ${col.attempt + 1} for this case`}>NA</td>;
            }
            return (
              <td key={col.key} className={r.pass && best === 1 ? 'be-win' : ''}>
                <div className="be-badges">
                  <span className="be-pass" style={{ color: passColor(r.pass ? 1 : 0) }}>{r.error ? 'ERR' : r.pass ? 'PASS' : 'fail'}</span>
                </div>
                <div className="be-lat">{fmtMs(r.ms)}</div>
              </td>
            );
          }
          const n = c.runs.length || c.n;
          const p = passed(c);
          const rate = n ? p / n : 0;
          const win = Math.abs(rate - best) < 1e-9 && p > 0;
          return (
            <td key={col.key} className={win ? 'be-win' : ''}>
              <div className="be-badges">
                <span className="be-pass" style={{ color: passColor(rate) }}>{p}/{n}</span>
                {c.quality?.score != null && <span className="be-q" style={{ background: qColor(c.quality.score) }}>★{c.quality.score}</span>}
              </div>
              <div className="be-lat">{fmtMs(c.latency.p50)}</div>
            </td>
          );
        })}
      </tr>
      {open && (
        <tr className="be-detail">
          <td colSpan={cols.length + 1}>
            {row.image && <img className="be-frame" src={`/api/bench/images/${row.image}`} alt={row.image} />}
            <div className="be-grid">
              {cols.map((col, i) => {
                const c = cells[i];
                if (!c) {
                  return (
                    <div key={col.key} className="be-mdetail">
                      <div className="be-mdh">{col.model.name} · <span className="be-na-in">NA</span></div>
                      <div className="be-na-why">Run <b>{col.runId}</b> did not include this case. Nothing was executed, so there is no result — it is not a failure.</div>
                    </div>
                  );
                }
                const shown = col.attempt == null ? c.runs.map((r, j) => [r, j] as const)
                  : (c.runs[col.attempt] ? [[c.runs[col.attempt]!, col.attempt] as const] : []);
                return (
                  <div key={col.key} className="be-mdetail">
                    <div className="be-mdh">{col.model.name} · {passed(c)}/{c.runs.length || c.n}
                      <span className="be-mdh-snap">{col.runId}</span>
                      {c.quality && <span className="be-qn" style={{ borderColor: qColor(c.quality.score) }}>★{c.quality.score ?? '—'} {c.quality.notes}</span>}
                    </div>
                    {shown.map(([r, j]) => (
                      <div key={j} className={`be-run-row ${r.error ? 'err' : r.pass ? 'ok' : 'no'}`}>
                        <span className="be-runno">attempt {j + 1}</span>
                        <span className="be-verdict">{r.error ? 'ERR' : r.pass ? 'PASS' : 'fail'}</span>
                        <span className="be-rms">{fmtMs(r.ms)}</span>
                        {r.toolCalls.length > 0 && <div className="be-tools">▶ {r.toolCalls.map((t) => `${t.name}${t.args !== '{}' ? ' ' + t.args : ''}`).join(' , ')}</div>}
                        {r.output && <div className="be-out">{r.output}</div>}
                        {r.failReasons?.length ? <div className="be-fail">✗ {r.failReasons.join(' · ')}</div> : null}
                        {r.error && <div className="be-fail">{r.error}</div>}
                      </div>
                    ))}
                  </div>
                );
              })}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}
