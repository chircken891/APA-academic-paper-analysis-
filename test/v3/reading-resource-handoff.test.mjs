import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';
import { captureReadingFirstPublicationSource } from '../../scripts/v3/reading-first-runtime.mjs';
import { supportsRevisionSubmission } from '../../scripts/lib/reading-profiles.mjs';

test('only explicit supported revision profiles enable versioned submissions', () => {
  assert.equal(supportsRevisionSubmission(undefined), false);
  for (const version of ['1.1', '1.2', '1.3']) assert.ok(supportsRevisionSubmission('reading-revision-' + version));
  for (const value of [null, '', 'reading-revision-1.4']) {
    assert.throws(() => supportsRevisionSubmission(value), {code: 'READING_REVISION_PROFILE_UNSUPPORTED'});
  }
});

for (const manifestDocx of [true, false]) test('handoff from verified receipts reports incomplete, duplicate and foreign resources together, DOCX=' + manifestDocx, async t => {
  const f = await reviewedReadingFirstFixture(t, {manifestDocx});
  const source = await captureReadingFirstPublicationSource({controller:f.controller, presentation:f.candidate});
  const {resolvePublicationResources, persistReadingResourceHandoff} = await import('../../scripts/v3/reading-resource-handoff.mjs');
  const input = {source, vaultRoot:f.root, run:f.runId};
  const a = await resolvePublicationResources(input);
  assert.deepEqual(a.resources.toSorted(order), f.resources.toSorted(order));
  const descriptor = await persistReadingResourceHandoff({...input, runRoot:f.root});
  const b = await resolvePublicationResources(input);
  assert.equal(b.metrics.reused, Number(manifestDocx));
  assert.equal(b.metrics.assembled, Number(!manifestDocx));
  t.diagnostic(JSON.stringify({cold:a.metrics,warm:b.metrics}));
  assert.deepEqual(b.resources, a.resources);
  const bad = [{...f.resources[0], source_path:f.figure.path}, f.resources[0], {...f.resources[1], path:'Figures/other.png'}];
  await assert.rejects(resolvePublicationResources({...input, resources:bad}), error => {
    const types = new Set(error.details.issues.map(row => row.kind));
    for (const kind of ['missing','duplicate','extra','source_mismatch']) assert.ok(types.has(kind), kind);
    return true;
  });
  const forged = JSON.parse(await readFile(descriptor.path));
  forged.resources[0].source_path = join(f.root, 'injected');
  await writeFile(descriptor.path, JSON.stringify(forged));
  await assert.rejects(resolvePublicationResources(input), {code:'RF_PUBLICATION_HANDOFF_CHANGED'});
  await assert.rejects(resolvePublicationResources({...input,source:structuredClone(source)}), /PUBLICATION_SOURCE_REQUIRED/);
});

function order(a,b) { return a.path.localeCompare(b.path); }

