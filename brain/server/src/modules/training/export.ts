/**
 * Case-set export — a reviewed eval split becomes something the bench can run.
 *
 * The seam is a FILE, not an import: training writes a case set into
 * bench/casesets/ and the bench reads it like any other case source. Neither
 * module knows about the other, which is what lets each workflow stand alone
 * (docs/inprogress/ui-workflows.md#the-seams).
 *
 * Only REVIEWED items with a label are exported. An unreviewed item has no
 * `expect`, so there is nothing to score against — exporting it would create a
 * case that silently passes everything.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDataset, items } from './store.js';

const DIR = dirname(fileURLToPath(import.meta.url));
export const CASESETS_DIR = join(DIR, '..', 'bench', 'casesets');

/** obs ids carry a slash (session/turn); bench keys cases as capability/id. */
const slug = (s: string) => s.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '');

export interface ExportResult {
  file: string; name: string; cases: number; skippedUnreviewed: number;
  humanEdited: number; acceptedUnedited: number;
}

export function exportCaseSet(datasetId: string, name?: string): ExportResult {
  const ds = getDataset(datasetId);
  if (!ds) throw new Error(`no dataset ${datasetId}`);
  const all = items(datasetId, 'eval');
  const usable = all.filter((i) => i.reviewed && i.expect);

  const setName = slug(name || `${ds.name}${ds.sha ? `-${ds.sha}` : ''}`);
  const cases = usable.map((i) => ({
    id: slug(i.id), capability: i.tag, prompt: i.input.prompt,
    image: null, expect: i.expect as Record<string, unknown>,
  }));

  mkdirSync(CASESETS_DIR, { recursive: true });
  const file = join(CASESETS_DIR, `${setName}.json`);
  writeFileSync(file, JSON.stringify({
    caseSet: setName,
    source: { dataset: ds.id, name: ds.name, sha: ds.sha, frozen: ds.frozen },
    // Carried so a run can be read honestly later: a case set whose labels are
    // mostly unedited machine proposals cannot fairly judge the model those
    // proposals came from.
    labels: {
      humanEdited: usable.filter((i) => i.expectSource === 'human').length,
      acceptedUnedited: usable.filter((i) => i.expectSource === 'proposed').length,
    },
    cases,
  }, null, 1));

  return {
    file, name: setName, cases: cases.length,
    skippedUnreviewed: all.length - usable.length,
    humanEdited: usable.filter((i) => i.expectSource === 'human').length,
    acceptedUnedited: usable.filter((i) => i.expectSource === 'proposed').length,
  };
}
