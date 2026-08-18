/**
 * Harvest candidates — obs turns projected into dataset shape.
 *
 * Read-only over `obs_turns`. Two things this does beyond a plain query:
 *
 *  - TAGGING. Each candidate gets one tag (the first real tool called, else
 *    'chat') because that tag is what the coverage meter counts. A wrong tag
 *    does not mislabel one row, it makes the whole meter wrong.
 *  - DEDUP. Real traffic repeats heavily — 4,155 user turns collapse to 3,328
 *    distinct, with "yeah" appearing 101 times. Bulk-adding raw traffic without
 *    collapsing fills quotas with duplicates that teach nothing.
 */

import { orbitDb } from '../../core/db.js';
import type { Candidate } from './types.js';

/** Synthetic obs event: an inline [face:] tag shipped as if it were a tool. */
const SYNTHETIC_TOOLS = new Set(['inline_mood']);

/** Tools that accompany a turn rather than being its point. `set_face` fires
 *  alongside almost anything, so taking tools[0] blindly makes it swallow the
 *  meaningful call: a turn that computed AND set a face would be tagged
 *  set_face, and filtering by `compute` to fill that quota would add items that
 *  never move it. They are still real tools and still selectable as a filter —
 *  they just lose the tie for the PRIMARY tag. */
const DECORATIVE_TOOLS = new Set(['set_face']);

export interface CandidateFilter {
  from?: number;
  to?: number;
  sessionId?: string;
  bot?: string;
  triggerKind?: string;
  /** only turns that called this tool. */
  tool?: string;
  /** 'spoke' | 'tool' | 'error' */
  outcome?: string;
  /** substring match over the trigger text. */
  search?: string;
  /** collapse repeats to the first occurrence. */
  hideDuplicates?: boolean;
  minWords?: number;
  limit?: number;
  offset?: number;
}

/** Normalised prompt text — the duplicate key. */
export function dedupKey(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

interface TurnDetail {
  steps?: { tools?: { toolName?: string; args?: unknown }[]; text?: string; rawText?: string }[];
}

/**
 * What the model actually said.
 *
 * NOT `turn.speech` — that is a list of TTS timing records ({startedAt,
 * endedAt}) with no text in it, and reading it yields "" for every turn, which
 * makes every proposed eval label assert silence and every training target
 * carry no assistant text. The words live on the steps. `rawText` keeps the
 * leading [face:] mood tag, which the bench asserts on, so prefer it.
 */
function speechText(detail: TurnDetail): string {
  return (detail.steps ?? [])
    .map((s) => s.rawText ?? s.text ?? '')
    .filter(Boolean)
    .join(' ')
    .trim();
}

function toolsOf(detail: TurnDetail): string[] {
  return callsOf(detail).map((c) => c.name);
}

/** Tool calls with their arguments — what the live model actually did. Items
 *  copy this at add time so a frozen dataset does not depend on obs retention. */
export function callsOf(detail: TurnDetail): { name: string; args: unknown }[] {
  const out: { name: string; args: unknown }[] = [];
  for (const s of detail.steps ?? []) {
    for (const t of s.tools ?? []) {
      const n = t.toolName;
      if (n && !SYNTHETIC_TOOLS.has(n)) out.push({ name: n, args: t.args ?? {} });
    }
  }
  return out;
}

/** The quota tag: first non-decorative tool, else first tool, else 'chat'. */
export function tagOf(tools: string[]): string {
  return tools.find((t) => !DECORATIVE_TOOLS.has(t)) ?? tools[0] ?? 'chat';
}

/** Candidates matching a filter, newest first, with dup counts + membership. */
export function listCandidates(f: CandidateFilter, datasetId?: string): { rows: Candidate[]; total: number } {
  const db = orbitDb();
  const where: string[] = ['trigger_text is not null', "trim(trigger_text) != ''"];
  const args: unknown[] = [];
  if (f.from) { where.push('started_at >= ?'); args.push(f.from); }
  if (f.to) { where.push('started_at <= ?'); args.push(f.to); }
  if (f.sessionId) { where.push('session_id = ?'); args.push(f.sessionId); }
  if (f.triggerKind) { where.push('trigger_kind = ?'); args.push(f.triggerKind); }
  if (f.search) { where.push('lower(trigger_text) like ?'); args.push(`%${f.search.toLowerCase()}%`); }
  if (f.outcome === 'error') where.push('had_error = 1');

  const sql = `select session_id, turn_id, source, trigger_kind, trigger_text,
                      started_at, step_count, had_error, detail
                 from obs_turns where ${where.join(' and ')} order by started_at desc`;
  const raw = db.prepare(sql).all(...args) as Array<Record<string, unknown>>;

  const member = new Set<string>();
  if (datasetId) {
    for (const r of db.prepare('select id from training_items where dataset_id = ?').all(datasetId) as { id: string }[]) {
      member.add(r.id);
    }
  }

  // dup counts computed over the WHOLE filtered set, before paging, so the
  // badge means "how often does this get said" not "…on this page".
  const counts = new Map<string, number>();
  const projected = raw.map((r) => {
    let detail: TurnDetail = {};
    try { detail = JSON.parse(String(r.detail ?? '{}')) as TurnDetail; } catch { /* keep {} */ }
    const prompt = String(r.trigger_text ?? '').trim();
    const key = dedupKey(prompt);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const tools = toolsOf(detail);
    return {
      id: `${r.session_id}/${r.turn_id}`,
      sessionId: String(r.session_id), turnId: String(r.turn_id),
      ts: Number(r.started_at), bot: (r.source as string) ?? null,
      prompt, dedupKey: key, dupCount: 0, tools, calls: callsOf(detail), tag: tagOf(tools),
      speech: speechText(detail),
      triggerKind: String(r.trigger_kind ?? ''),
      stepCount: Number(r.step_count ?? 0), hadError: !!r.had_error,
      inDataset: member.has(`${r.session_id}/${r.turn_id}`),
    } satisfies Candidate;
  });

  let rows = projected.map((c) => ({ ...c, dupCount: counts.get(c.dedupKey) ?? 1 }));
  if (f.tool) rows = rows.filter((c) => c.tools.includes(f.tool!));
  if (f.outcome === 'tool') rows = rows.filter((c) => c.tools.length > 0);
  if (f.outcome === 'spoke') rows = rows.filter((c) => c.speech.trim().length > 0);
  if (f.minWords) rows = rows.filter((c) => c.prompt.split(/\s+/).length >= f.minWords!);
  if (f.hideDuplicates) {
    const seen = new Set<string>();
    rows = rows.filter((c) => (seen.has(c.dedupKey) ? false : (seen.add(c.dedupKey), true)));
  }

  const total = rows.length;
  const offset = f.offset ?? 0;
  return { rows: rows.slice(offset, offset + (f.limit ?? 100)), total };
}

/** Production tag histogram — the measured default for coverage targets. */
export function productionHistogram(): { tag: string; count: number; pct: number }[] {
  const { rows } = listCandidates({ limit: 1e9 });
  const counts = new Map<string, number>();
  for (const c of rows) counts.set(c.tag, (counts.get(c.tag) ?? 0) + 1);
  const total = rows.length || 1;
  return [...counts.entries()]
    .map(([tag, count]) => ({ tag, count, pct: count / total }))
    .sort((a, b) => b.count - a.count);
}
