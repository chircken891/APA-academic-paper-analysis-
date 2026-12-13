import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as queue from '../../scripts/v3/reading-first-publication-queue.mjs';
import { readRegisteredCommit } from '../../scripts/v3/phase22-active-version.mjs';
import { applyBilingualPublication } from '../../scripts/v3/phase22-publication.mjs';
import { captureReadingFirstPublicationSource, createReadingFirstRunControl } from '../../scripts/v3/reading-first-runtime.mjs';
import { persistReadingResourceHandoff } from '../../scripts/v3/reading-resource-handoff.mjs';
import { previewReadingRuntimeSnapshot } from '../../scripts/v3/reading-runtime-snapshot.mjs';
import { applyReadingFirstFixture, readingFirstPublicationFixture } from './helpers/reading-first-publication-fixtures.mjs';
import { reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';

const checkout = fileURLToPath(new URL('../../', import.meta.url));
const run = 'reuse-figure', companion = 'reuse-companion';
const paper = 'pap_' + 'b'.repeat(32), otherPaper = 'pap_' + 'c'.repeat(32);
const changingDoc = 'docs/apa-v3/08-astra-workflow-adaptation.md';
const changingTool = 'scripts/v3/research-map-canvas.mjs';

function report(result, started) {
  const counts = {}, phase_ms = {};
  let reused = 0, assembled = 0;
  for (const row of result.preparation_metrics.stages) {
    counts[row.phase] = (counts[row.phase] ?? 0) + 1;
    phase_ms[row.phase] = (phase_ms[row.phase] ?? 0) + (row.elapsed_ms ?? 0);
    if (row.phase === 'resource_handoff') {
      reused += row.reused;
      assembled += row.assembled;
      phase_ms.resource_handoff += row.resources_ms;
    }
  }
  return { wall_ms: performance.now() - started, peak_rss_kb: process.resourceUsage().maxRSS,
    preparation_rss_bytes: result.preparation_metrics.observed_peak_rss_bytes, counts, phase_ms, reused, assembled,
    members: result.members?.map(row => ({ run: row.run, status: row.status, error: row.error?.code,
      last_comparison: row.previous_preparation })) ?? [] };
}

test('发布准备计算复用矩阵保留审批、资源及既有正文校验', { timeout: 180_000 }, async t => {
  const temp = await realpath(tmpdir());
  const scratch = await mkdtemp(join(temp, 'apa-publication-reuse-'));
  assert.equal(dirname(scratch), temp);
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const vaultRoot = join(scratch, 'vault'), captureRoot = join(vaultRoot, 'Eval', 'apa-v3', 'runs');
  await mkdir(captureRoot, { recursive: true });
  const seed = await readingFirstPublicationFixture(t, { vaultRoot, runId: 'reuse-seed', generation: 'reuse-base' });
  assert.equal((await applyBilingualPublication(applyReadingFirstFixture(seed))).status, 'committed');
  const createRunControl = args => createReadingFirstRunControl({ ...args, configuredSetup: { ...args.configuredSetup,
    knowledge_registry: { policy: 'current-shared-nodes-1.0', vault_root: vaultRoot } } });
  const first = await reviewedReadingFirstFixture(t, { artifactRoot: join(captureRoot, run), runId: run, paperId: paper,
    createRunControl, translationLanguage: null, manifestDocx: true, title: { en: 'A synthetic figure study', 'zh-CN': '合成图件研究' } });
  const second = await reviewedReadingFirstFixture(t, { artifactRoot: join(captureRoot, companion), runId: companion,
    paperId: otherPaper, currentRegistryRoot: vaultRoot, sourceText: 'A second synthetic original.',
    title: { en: 'A second synthetic study', 'zh-CN': '第二项合成研究' } });
  const sources = new Map();
  for (const member of [first, second]) sources.set(member.runId,
    await captureReadingFirstPublicationSource({ controller: member.controller, presentation: member.candidate }));
  const evidenceMode = 'synthetic';
  const options = { vaultRoot, runs: [run, companion], evidenceMode, captureSource: async ({ run: id }) => sources.get(id) };
  const metrics = {};
  async function prepare(label, api = queue, overrides = {}) {
    const start = performance.now();
    const result = await api.prepareReadingFirstPublicationQueue({ ...options, ...overrides });
    metrics[label] = report(result, start);
    return result;
  }
  const noCommit = async () => {
    const registered = await readRegisteredCommit({ vaultRoot });
    assert.equal(registered.generation_id, 'reuse-base');
  };

  const cold = await prepare('cold');
  assert.equal(cold.proposal?.entries.length, 2, JSON.stringify(cold.members));
  assert.equal(metrics.cold.assembled, 2);
  assert.equal(metrics.cold.reused, 0);
  const handoff = await persistReadingResourceHandoff({ source: sources.get(run), vaultRoot, run, runRoot: first.root });
  const warm = await prepare('warm');
  assert.equal(metrics.warm.reused, 1);
  assert.equal(metrics.warm.assembled, 1); // The older candidate has no Results resource manifest.
  assert.deepEqual(warm.proposal, cold.proposal);
  assert.equal(warm.proposal_sha256, cold.proposal_sha256);

  const shared = join(vaultRoot, seed.candidate.supportNotes[0].path);
  const edit = '\nSynthetic manually added baseline material.\n';
  await appendFile(shared, edit);
  const sharedChange = await prepare('same_generation_shared_edit');
  assert.equal(sharedChange.proposal?.entries.length, 2, JSON.stringify(sharedChange.members));
  assert.notEqual(sharedChange.proposal_sha256, warm.proposal_sha256);
  assert.equal(metrics.same_generation_shared_edit.reused, 1);
  assert.ok(sharedChange.members.some(row => row.previous_preparation?.changed?.includes('output_inventory')));
  assert.ok((await readFile(shared, 'utf8')).endsWith(edit));
  await noCommit();

  const firstFigure = await readFile(first.figure.path);
  await appendFile(first.figure.path, Buffer.from([1]));
  try {
    const imageChange = await prepare('single_changed_figure');
    assert.deepEqual(imageChange.proposal.entries.map(row => row.input.run), [companion]);
    assert.ok(imageChange.members[0].error.code, JSON.stringify(imageChange.members));
    assert.equal(imageChange.proposal.entries[0].original.summary.hashes.output_inventory_hash,
      sharedChange.proposal.entries[1].original.summary.hashes.output_inventory_hash);
    await noCommit();
  } finally {
    await writeFile(first.figure.path, firstFigure);
  }

  let progressId, boundaries = 0;
  const interruption = performance.now();
  await assert.rejects(queue.prepareReadingFirstPublicationQueue({ ...options, onPreparation(event) {
    progressId = event.preparation_id;
    boundaries++;
    if (event.phase === 'discover' && event.run_id === companion) throw new Error('simulated interruption');
  } }), /simulated interruption/);
  const [running] = await queue.readReadingFirstPreparationProgress({ vaultRoot, preparationId: progressId });
  metrics.preparation_interrupted = { wall_ms: performance.now() - interruption, peak_rss_kb: process.resourceUsage().maxRSS,
    boundaries, phase: running.phase, status: running.status, members_saved: running.members.length };
  assert.ok(running.members.some(row => row.run === run && row.basis?.candidate));
  const resumed = await prepare('resumed_preparation');
  assert.equal(resumed.proposal_sha256, sharedChange.proposal_sha256);
  assert.equal(metrics.resumed_preparation.reused, 1);

  const handoffBytes = await readFile(handoff.path);
  const fake = JSON.parse(handoffBytes);
  fake.resources.find(row => row.path === first.presentationCatalog.visuals[0].path).source_path += '.invented';
  await writeFile(handoff.path, JSON.stringify(fake));
  try {
    const forged = await prepare('forged_cache');
    assert.deepEqual(forged.proposal.entries.map(row => row.input.run), [companion]);
    assert.equal(forged.members[0].error.code, 'RF_PUBLICATION_HANDOFF_CHANGED');
  } finally {
    await writeFile(handoff.path, handoffBytes);
  }

  const snapshotCode = join(scratch, 'snapshot-code');
  for (const path of ['scripts', 'Schema', 'prompts', 'docs/apa-v3']) await mkdir(join(snapshotCode, path), { recursive: true });
  await writeFile(join(snapshotCode, 'package.json'), '{"type":"module"}');
  await writeFile(join(snapshotCode, changingDoc), 'Synthetic snapshot documentation.\n');
  const beforeDoc = previewReadingRuntimeSnapshot({ repoRoot: vaultRoot, codeRoot: snapshotCode });
  await appendFile(join(snapshotCode, changingDoc), 'A documentation-only update.\n');
  const afterDoc = previewReadingRuntimeSnapshot({ repoRoot: vaultRoot, codeRoot: snapshotCode });
  assert.notEqual(afterDoc.snapshot_hash, beforeDoc.snapshot_hash);
  assert.deepEqual(afterDoc.files.filter((row, i) => row.sha256 !== beforeDoc.files[i]?.sha256).map(row => row.path), [changingDoc]);

  const code = join(scratch, 'publisher');
  await mkdir(code);
  await Promise.all(['scripts', 'Schema', 'prompts', 'docs', 'Templates', 'package.json'].map(path =>
    cp(join(checkout, path), join(code, path), { recursive: true })));
  await symlink(join(checkout, 'node_modules'), join(code, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const publisher = await import(pathToFileURL(join(code, 'scripts', 'v3', 'reading-first-publication-queue.mjs')).href);
  const codeBaseline = await prepare('detached_publisher_baseline', publisher);
  await appendFile(join(code, changingDoc), '\nSynthetic snapshot-only documentation update.\n');
  const onlyDoc = await prepare('snapshot_doc_only', publisher);
  metrics.snapshot_doc_only.changed_snapshot_file = changingDoc;
  assert.equal(onlyDoc.proposal_sha256, codeBaseline.proposal_sha256);
  await publisher.approveReadingFirstPublicationQueue({ vaultRoot, proposal: onlyDoc.proposal,
    expectedProposalSha256: onlyDoc.proposal_sha256, authorization: { authorization_id: 'reuse-publisher-approval', user_reply: '全部发布' } });
  const toolPath = join(code, changingTool), toolBytes = await readFile(toolPath);
  await appendFile(toolPath, '\n// Synthetic publication-tool update.\n');
  const toolChange = await prepare('changed_publication_tool_discovery', publisher);
  assert.ok(toolChange.proposal === undefined && toolChange.members.every(row => row.status === 'queued'));
  const exactEntries = onlyDoc.proposal.entries.map(row => row.input);
  const explicit = { runs: undefined, entries: exactEntries };
  const changedExact = await prepare('changed_publication_tool_exact', publisher, explicit);
  const changedHashes = changedExact.proposal.entries[0].original.summary.hashes;
  assert.notDeepEqual(changedHashes, onlyDoc.proposal.entries[0].original.summary.hashes);
  const started = performance.now(), execution = [];
  const refused = await publisher.drainReadingFirstPublicationQueue({ ...options, onPreparation(stage) { execution.push(stage); } });
  metrics.changed_publication_tool_drain = { wall_ms: performance.now() - started, peak_rss_kb: process.resourceUsage().maxRSS,
    status: refused.status, error: refused.error?.code, stages: execution };
  assert.equal(refused.status, 'awaiting_reapproval', JSON.stringify(refused.error));
  assert.equal(refused.error.code, 'RF_ONE_STEP_PUBLICATION_TOOLS_CHANGED');
  assert.deepEqual(refused.result.summary.hashes, changedHashes);
  assert.equal(refused.published.length, 0);
  await noCommit();

  await writeFile(toolPath, toolBytes);
  const replacement = await prepare('renewed_head', publisher, { runs: undefined, entries: exactEntries.slice(0, 1) });
  await publisher.approveReadingFirstPublicationQueue({ vaultRoot, proposal: replacement.proposal,
    expectedProposalSha256: replacement.proposal_sha256, authorization: { authorization_id: 'reuse-publisher-renewal', user_reply: '发布' } });
  const released = [], committing = performance.now();
  const committed = await publisher.drainReadingFirstPublicationQueue({ ...options, onPreparation(stage) { released.push(stage); } });
  metrics.approved_publication_drain = { wall_ms: performance.now() - committing, peak_rss_kb: process.resourceUsage().maxRSS,
    status: committed.status, stages: released };
  assert.equal(committed.status, 'complete', JSON.stringify(committed.error));
  assert.equal(committed.published.length, 2);
  assert.equal(released.filter(row => row.phase === 'apply').length, 2);
  assert.equal(released.filter(row => row.phase === 'verify_commit').length, 2);
  t.diagnostic(JSON.stringify(metrics));
});
