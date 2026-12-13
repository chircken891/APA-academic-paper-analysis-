import assert from 'node:assert/strict';
import test from 'node:test';
import { freezeLocalReviewSourceScope, proposeLocalReviewSourceScope, validateReviewIssueSources } from '../../scripts/v3/reading-review-sources.mjs';

const page = (number, id = 'paper') => ({ source_id: id, locator: { kind: 'pdf-page', page: number } });
const sources = [{ id: 'paper', path: 'Clippings/paper.pdf' }];
const fingerprint = digit => 'sha256:' + digit.repeat(64);

test('a reused issue ID excludes the old receipt’s pages and leaves missing locations explicit', () => {
  const current = fingerprint('2');
  const scope = proposeLocalReviewSourceScope({ sources, receiptFingerprint: current, issues: [
    { id: 'issue-1', issue: { source_refs: [page(16), page(17)] } },
    { id: 'issue-2', issue: {} },
  ], resultsScope: [{ issue_id: 'issue-1', review_receipt_fingerprint: fingerprint('1'), source_refs: [page(1)] }] });
  const frozen = freezeLocalReviewSourceScope({ scope });
  assert.deepEqual(frozen.review_source_refs, [page(16), page(17)]);
  assert.equal(frozen.review_source_limits.length, 1);
  assert.equal(frozen.review_source_limits[0].issue_id, 'issue-2');
  assert.equal(frozen.review_source_limits[0].review_receipt_fingerprint, current);
  assert.match(frozen.review_source_limits[0].missing_source_location, /PDF/);
});

test('no accepted source location freezes an empty original page scope', () => {
  const scope = proposeLocalReviewSourceScope({ sources, receiptFingerprint: fingerprint('2'), issues: [
    { id: 'issue-1', issue: {} },
  ] });
  assert.deepEqual(freezeLocalReviewSourceScope({ scope }).review_source_refs, []);
});

test('review evidence specifies a physical page of exactly one registered PDF', () => {
  assert.doesNotThrow(() => validateReviewIssueSources([{ source_refs: [page(16), page(17)] }], sources));
  for (const source_refs of [[page(0)], [page(16, 'unregistered')], [page(17, 'single-page')], []]) {
    assert.throws(() => validateReviewIssueSources([{ source_refs }], [...sources, { id: 'single-page', path: 'Clippings/one.pdf', page: 16 }]),
      { code: 'READING_FIRST_REVIEW_SOURCE_LOCATION_INVALID', details: { field: 'issues.0.source_refs' } });
  }
});
