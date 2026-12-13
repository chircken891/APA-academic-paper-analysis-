import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareReadingFirstPublication } from '../../scripts/v3/reading-first-publication.mjs';
import { approveAndDrainReadingFirstPublicationQueue, prepareReadingFirstPublicationQueue } from '../../scripts/v3/reading-first-publication-queue.mjs';
import { authorizeReadingFirstContinuation, captureReadingFirstPublicationSource, createReadingFirstReviewRequest,
  createReadingFirstRevisionRequests, createReadingFirstRunControl, fingerprintReadingFirst, getReadingFirstState, inspectReadingFirstContinuation,
  registerReadingFirstUserRevision, renderReadingFirstNotes, snapshotReadingFirstRuntime } from '../../scripts/v3/reading-first-runtime.mjs';
import { materializeConfiguredReadingCandidate } from '../../scripts/v3/configured-reading.mjs';
import { commitOwnedArtifact } from '../../scripts/v3/owned-artifact-store.mjs';
import { advanceReviewIssueLedger, unresolvedMinorIssueDisclosures, unresolvedReviewIssues } from '../../scripts/v3/reading-review-issue-ledger.mjs';
import { reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';

const repairScope = { status: 'located', section_ids: ['findings'], knowledge_ids: [], visual_ids: [], editor_fields: [] };
const denominator = { severity: 'material', kind: 'statistical-interpretation', repair_owner: 'writer',
  detail: 'The fitted denominator is unsupported.', evidence_location: 'Fig. 8E and caption, physical pp. 16–17',
  completion_condition: 'Report the fit without claiming an effective sample size.', repair_scope: repairScope };
const labels = { severity: 'minor', kind: 'figure-interpretation', repair_owner: 'writer',
  detail: 'Report the ns labels above P4, P5 and P6.', evidence_location: 'Fig. 8G, physical p. 16',
  impact: 'Identifies the three lines. The count of significant comparisons stays seven.',
  completion_condition: 'Report the three line IDs visible in Fig. 8G.', repair_scope: repairScope };

const decision = ({ issue_id, review_receipt_fingerprint }, evidence_location, finding) => ({
  issue_id, review_receipt_fingerprint, status: 'resolved', evidence_location, finding, issue_ids: [],
});

test('a deferred minor finding stays open and later closes against its original receipt', () => {
  const original = advanceReviewIssueLedger([], { review: { issues: [denominator, labels] }, receiptFingerprint: 'round-three', round: 3 });
  const denominatorDecision = decision(original[0], denominator.evidence_location, 'The revised paragraph leaves the denominator open.');
  const partial = advanceReviewIssueLedger(original, { review: { issues: [], issue_outcomes: [denominatorDecision] },
    receiptFingerprint: 'round-four', round: 4 });
  assert.equal(partial[0].status, 'resolved');
  assert.equal(partial[0].verifications[0].verifier_receipt_fingerprint, 'round-four');
  assert.equal(partial[1], original[1]);
  assert.deepEqual(unresolvedMinorIssueDisclosures(partial).map(row => [row.issue_id, row.impact]), [['issue-2', labels.impact]]);
  const labelsDecision = decision(original[1], labels.evidence_location, 'The corrected bilingual paragraph names P4, P5 and P6.');
  const complete = advanceReviewIssueLedger(partial, { review: { issues: [], issue_outcomes: [labelsDecision] },
    receiptFingerprint: 'round-five', round: 5 });
  assert.deepEqual(complete.map(row => [row.issue_id, row.status, row.verifications[0].verifier_receipt_fingerprint]),
    [['issue-1', 'resolved', 'round-four'], ['issue-2', 'resolved', 'round-five']]);
  assert.deepEqual(unresolvedMinorIssueDisclosures(complete), []);
});

test('a linked update uses its own round identity and an independent error stays open', () => {
  const original = advanceReviewIssueLedger([], { review: { issues: [denominator, labels] }, receiptFingerprint: 'first', round: 1 });
  const newDenominator = { ...denominator, detail: 'An independent comparison in this paragraph misstates its denominator.' };
  const locatedLabels = { ...labels, evidence_location: 'Fig. 8G, physical p. 16, center-right labels', impact: 'The missing labels make three lines hard to identify.' };
  const followup = { issues: [newDenominator, locatedLabels], new_issue_ids: ['issue-1'], issue_outcomes: [
    decision(original[0], denominator.evidence_location, 'Baseline fit qualified.'),
    { ...decision(original[1], labels.evidence_location, 'The labels still need to be copied.'), status: 'unresolved', issue_ids: ['issue-2'] },
  ] };
  const partial = advanceReviewIssueLedger(original, { review: followup, receiptFingerprint: 'second', round: 2 });
  assert.deepEqual(partial.map(row => [row.review_receipt_fingerprint, row.issue_id, row.status]),
    [['first', 'issue-1', 'resolved'], ['first', 'issue-2', 'pending'], ['second', 'issue-1', 'pending']]);
  assert.deepEqual(unresolvedMinorIssueDisclosures(partial).map(row => [row.review_receipt_fingerprint, row.issue_id,
    row.evidence_location, row.impact]), [['second', 'issue-2', locatedLabels.evidence_location, locatedLabels.impact]]);
  const next = advanceReviewIssueLedger(partial, { review: { issues: [], issue_outcomes: [
    decision(partial[1].pending_references[0], labels.evidence_location, 'All three labels match.'),
  ] }, receiptFingerprint: 'third', round: 3 });
  assert.equal(next[1].status, 'resolved');
  assert.deepEqual(next[1].verifications.map(row => [row.review_receipt_fingerprint, row.verifier_receipt_fingerprint]),
    [['first', 'second'], ['second', 'third']]);
  assert.equal(next[2].status, 'pending');
});

test('7→1 and 10→3 keep original issue counts across splits, merges and rollovers', () => {
  for (const [total,open] of [[7,1],[10,3]]) {
    const issues = Array.from({length:total},(_,index)=>({...denominator,detail:'Check comparator '+(index+1)}));
    const first = advanceReviewIssueLedger([],{review:{issues},receiptFingerprint:'first-'+total,round:1});
    const partial = issues.slice(-open).map((issue,index)=>({...issue,detail:'Still open '+(index+1)})).reverse();
    // The first unresolved original can split into two current checks.
    if (open===3) partial.push({...partial[0],detail:'Check another panel of the same original comparison.'});
    const verified = first.map((row,index)=>{
      const verdict = decision(row,'Registered comparison panel','The relevant comparison was checked.');
      if (index<total-open) return verdict;
      const id = 'issue-'+(total-index);
      const issue_ids = open===3 && index>=total-2 ? [id,'issue-4'] : [id];
      return {...verdict,status:'unresolved',issue_ids};
    });
    const second = advanceReviewIssueLedger(first,{review:{issues:partial,issue_outcomes:verified},
      receiptFingerprint:'second-'+total,round:2});
    assert.equal(second.length,total);
    const pending = unresolvedReviewIssues(second,'material');
    assert.equal(pending.length,open);
    const transfers = [...new Map(pending.flatMap(row=>row.pending_references).map(ref=>[ref.issue_id,ref])).values()];
    assert.equal(transfers.every(row=>row.review_receipt_fingerprint==='second-'+total),true);
    const third = advanceReviewIssueLedger(second,{review:{issues:[],issue_outcomes:transfers.map(
      row=>decision(row,'Same source','The remaining comparison matches the source.'))},receiptFingerprint:'third-'+total,round:3});
    assert.equal(third.length,total);
    assert.equal(unresolvedReviewIssues(third,'material').length,0);
  }
});

async function repairParagraphs(fixture, views, additions) {
  const { controller } = fixture;
  const [writer] = createReadingFirstRevisionRequests({ controller });
  const source = structuredClone(views.find(view => view.language === 'en'));
  source.sections.find(section => section.id === 'findings').paragraphs[0] += additions.en;
  await fixture.complete(writer, source);
  const [translation] = createReadingFirstRevisionRequests({ controller });
  const translated = structuredClone(views.find(view => view.language === 'zh-CN'));
  translated.sections.find(section => section.id === 'findings').paragraphs[0] += additions['zh-CN'];
  await fixture.complete(translation, translated);
  return [source, translated];
}

async function reviewedDenominatorFixture(t, withCandidates = false) {
  const vaultRoot = await mkdtemp(join(tmpdir(), 'apa-fig8-review-'));
  t.after(() => rm(vaultRoot, { recursive: true, force: true }));
  const candidateRoot = join(vaultRoot, 'candidate');
  let runControl;
  const fixture = await reviewedReadingFirstFixture(t, { instructionProfile: 'configured-reading-2.4', completeReview: false,
    controlOptions: { presentationMode: 'writer' },
    ...(withCandidates ? { currentRegistryRoot: vaultRoot } : {}),
    createRunControl(options) {
      runControl = createReadingFirstRunControl({ ...options, configuredSetup: { ...options.configuredSetup,
        paths: { ...options.configuredSetup.paths, candidateRoot }, revision_submission_profile: 'reading-revision-1.1' } });
      return runControl;
    } });
  const { controller, handoff, resources } = fixture;
  const prepared = { runControl, paths: runControl.reading_first_binding.configured_setup.paths };
  const materialize = async candidateRevision => (await materializeConfiguredReadingCandidate({ controller, handoff, resources,
    prepared, candidateRevision })).candidate;
  if (withCandidates) await materialize(1);
  const initial = await fixture.complete(fixture.reviewRequest, { ...fixture.review, issues: [denominator, labels] });
  const options = { vaultRoot, evidenceMode: 'synthetic', resources };
  await assert.rejects(prepareReadingFirstPublication({ ...options, controller, presentation: fixture.candidate }),
    { code: 'READING_FIRST_PUBLICATION_NOT_READY' });
  const revisedViews = await repairParagraphs(fixture, fixture.views, { en: ' The effective denominator is unspecified.', 'zh-CN': ' 有效分母未说明。' });
  const candidate = withCandidates ? await materialize(2) : renderReadingFirstNotes({ controller, ...fixture.renderOptions });
  const local = createReadingFirstReviewRequest({ controller, presentation: candidate });
  const issue = { issue_id: 'issue-1', review_receipt_fingerprint: fingerprintReadingFirst(initial.receipt) };
  const accepted = await fixture.complete(local, { ...fixture.review, issue_outcomes: [
    decision(issue, denominator.evidence_location, 'Both notes leave the effective denominator unspecified.'),
  ] });
  const state = getReadingFirstState(controller);
  assert.equal(state.status, 'reading_complete');
  assert.equal(state.review_issue_ledger[0].status, 'resolved');
  assert.equal(state.review_issue_ledger[0].verifications[0].verifier_receipt_fingerprint, fingerprintReadingFirst(accepted.receipt));
  return { fixture, controller, vaultRoot, candidate, fixtureOptions: options, revisedViews, materialize, issue };
}

test('formal preparation blocks the denominator and publishes the same deferred minor disclosure it presented for approval', async t => {
  const { fixture, controller, vaultRoot, candidate, issue } = await reviewedDenominatorFixture(t);
  const publication = await captureReadingFirstPublicationSource({ controller, presentation: candidate });
  const queue = { vaultRoot, evidenceMode: 'synthetic', captureSource: () => publication };
  const { proposal, proposal_sha256 } = await prepareReadingFirstPublicationQueue({ ...queue,
    entries: [{ run: fixture.runId, runRoot: fixture.artifactRoot, resources: fixture.resources }] });
  const disclosed = proposal.entries[0].original.summary.unresolved_minor_issues;
  assert.deepEqual(disclosed, [{ ...issue, issue_id: 'issue-2', review_round: 1, kind: labels.kind, severity: 'minor',
    detail: labels.detail, evidence_location: labels.evidence_location, repair_owner: labels.repair_owner, impact: labels.impact, status: 'pending' }]);
  let shown;
  const result = await approveAndDrainReadingFirstPublicationQueue({ ...queue, proposal, expectedProposalSha256: proposal_sha256,
    authorization: { authorization_id: 'fig-eight-synthetic', user_reply: '发布' }, onPrepared: summary => { shown = summary; } });
  assert.equal(result.status, 'complete', JSON.stringify(result.error));
  const [committed] = result.published;
  assert.deepEqual(shown.unresolved_minor_issues, disclosed);
  assert.deepEqual(committed.unresolved_minor_issues, disclosed);
  const checked = JSON.parse(await readFile(committed.verification_path, 'utf8'));
  assert.deepEqual(checked.unresolved_minor_issues, disclosed);
  assert.match(await readFile(committed.result_path, 'utf8'), /P4, P5 and P6/);
  const queueCli = fileURLToPath(new URL('../../scripts/v3/reading-first-publication-queue-cli.mjs', import.meta.url));
  const status = JSON.parse(execFileSync(process.execPath, [queueCli, 'status', '--vault-root', vaultRoot, '--run', fixture.runId], { encoding: 'utf8' }));
  assert.deepEqual(status.entry.unresolved_minor_issues, disclosed);
});

test('an authorized follow-up repairs the minor row and files both verification decisions against the right receipts', async t => {
  const { fixture, controller, fixtureOptions, revisedViews, materialize, issue } = await reviewedDenominatorFixture(t, true);
  const outstanding = { ...issue, issue_id: 'issue-2' };
  const request = { revision_id: 'fig-eight-labels', request: labels.detail, scientific: true, repair_owner: 'writer',
    target_entries: ['findings'], repair_scope: repairScope, review_issue_refs: [outstanding] };
  await registerReadingFirstUserRevision({ controller, request });
  const checkpoint = snapshotReadingFirstRuntime(controller);
  const artifactPath = 'checkpoint.json';
  const binding = { runId: fixture.runId, actorId: 'controller', role: 'control', artifactPath, revision: '1' };
  const checkpointReceipt = await commitOwnedArtifact({ artifactRoot: fixture.artifactRoot, dispatchContext: fixture.broker.dispatchContext,
    capability: fixture.broker.issueCapability(binding), artifact: { artifact_id: 'checkpoint', path: artifactPath,
      content: Buffer.from(JSON.stringify(checkpoint)) }, expectedRevision: '1' });
  const plan = await inspectReadingFirstContinuation({ controller, checkpointReceipt, maxAdditionalReviewRounds: 1 });
  assert.equal(plan.can_continue, true, JSON.stringify(plan));
  await authorizeReadingFirstContinuation({ controller, checkpointReceipt, authorization: { authorization_id: 'fix-fig-eight-labels',
    reason: 'Resolve the remaining minor Figure 8 labels.', checkpoint_fingerprint: plan.checkpoint_fingerprint, issue_ids: plan.issue_ids,
    ...(plan.review_source_scope === undefined ? {} : { review_source_scope: plan.review_source_scope }),
    max_additional_calls: plan.recommended_additional_calls, max_additional_review_rounds: 1 } });
  await repairParagraphs(fixture, revisedViews, { en: ' The ns labels are above P4, P5 and P6.', 'zh-CN': ' ns 标记位于 P4、P5 和 P6 上方。' });
  const candidate = await materialize(3);
  for (const note of candidate.notes) assert.match(note.content, /P4.*P5.*P6/u);
  const local = createReadingFirstReviewRequest({ controller, presentation: candidate });
  const verified = await fixture.complete(local, { ...fixture.review, issue_outcomes: [
    decision(outstanding, labels.evidence_location, 'Both notes list P4, P5 and P6.'),
  ] });
  const [first, second] = getReadingFirstState(controller).review_issue_ledger;
  assert.deepEqual([first.status, second.status], ['resolved', 'resolved']);
  assert.notEqual(first.verifications[0].verifier_receipt_fingerprint, second.verifications[0].verifier_receipt_fingerprint);
  assert.equal(second.verifications[0].verifier_receipt_fingerprint, fingerprintReadingFirst(verified.receipt));
  const result = await prepareReadingFirstPublication({ ...fixtureOptions, controller, presentation: candidate });
  assert.equal(result.review.reviewManifest.provenance_limits.unresolved_minor_issues, undefined);
});
