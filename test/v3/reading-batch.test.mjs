import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runReadingIntake, readIntakeMarker } from '../../scripts/v3/reading-intake.mjs';
import { simulatePreparse } from './helpers/preparse-fixture.mjs';
import { fixtureKnowledgeHandoff, fixtureReviewDelivery } from './helpers/review-delivery.mjs';
import { prepareReadingBatch, readReadingBatchStatus } from '../../scripts/v3/reading-batch.mjs';
import { writeBatchCheckpoint } from '../../scripts/v3/reading-batch-summary.mjs';
import { captureReadingFirstPublicationSource, createReadingFirstRunControl } from '../../scripts/v3/reading-first-runtime.mjs';
import { readingFirstViewsFingerprint } from '../../scripts/v3/reading-first-editor.mjs';
import { publishReadingFirstCandidate } from '../../scripts/v3/reading-first-publish.mjs';
import { approveReadingFirstPublicationQueue, drainReadingFirstPublicationQueue, prepareReadingFirstPublicationQueue,
  readReadingFirstPublicationQueue } from '../../scripts/v3/reading-first-publication-queue.mjs';
import { originalLanguageFixture, originalLanguageFixtureViews, reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';
import { copyFrozenReading22, copyFrozenReading23, freezeLegacyCompaction, freezeReadingRevision } from './helpers/frozen-configured-reading.mjs';
import { createReadingSession, executeReadingExternalAction, nextReadingAction, recordReadingEvent, resumeReadingSession } from '../../scripts/v3/reading-session.mjs';

const CODE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const dependencyRoot = fileURLToPath(new URL('../', import.meta.resolve('ajv/package.json')));
const dispatch = { tool: 'Agent', model_argument: 'model', effort_argument: 'effort', instruction_argument: 'prompt',
  task_name_argument: 'description', fresh_context: null, result_handle: { source: 'text', pattern: '"agent_id":"([^"]+)"' } };

async function fixture(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, 'apa-reading-batch-'));
  t.after(async () => {
    assert.equal(await realpath(root), root);
    assert.equal(dirname(root), parent);
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(join(root, 'config'));
  await mkdir(join(root, 'Clippings'));
  const parser = join(root, 'mineru');
  const bin = join(parser, 'venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, process.platform === 'win32' ? 'python.exe' : 'python'), 'fixture');
  await writeFile(join(parser, 'config.yaml'), 'fixture');
  const choice = { mode: 'explicit', model: 'test-model', reasoning_effort: 'high' };
  const config = {
    schema_version: 'apa-local-config-1.0',
    models: { science: choice, overrides: {}, roles: Object.fromEntries(
      ['english-writer', 'chinese-writer', 'translation', 'reading-editor', 'independent-verifier'].map(role => [role, choice])) },
    paths: { runs: 'runs', parse: 'parse', candidates: 'candidates' },
    parser: { runtime_home: parser },
    reading: { source_language: 'en', presentation_mode: 'reading-editor' },
    writing_skills: Object.fromEntries(['nature-writing', 'nature-polishing', 'nature-shared', 'humanizer', 'humanizer-zh', 'stss'].map(key => [key, { enabled: false }])),
    host: { name: 'test-host', dispatch },
  };
  await writeFile(join(root, 'config', 'apa.local.json'), JSON.stringify(config));
  const paths = [join(root, 'Clippings', 'one.pdf'), join(root, 'Clippings', '两篇', '第二 篇.pdf')];
  await mkdir(dirname(paths[1]));
  await writeFile(paths[0], 'synthetic one');
  await writeFile(paths[1], 'synthetic two');
  return { root, paths, input: { batchId: 'batch-1', defaults: { authorizationId: 'user-approval', maxTotalCalls: 14,
    sessionContext: { model: 'test-model', effort: 'high' } } } };
}

const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const runtimeEvidence = ({ hostProfile, evidence }) => ({ kind: 'runtime-evidence', hostProfile, evidence });
const continuePause = ({ run_id, boundary_id, pause_id }) => ({
  pauseReply: { run_id, boundary_id, pause_id, mode: 'relayed', user_reply: '继续' },
});
const intakeCLI = (root, action, input) => JSON.parse(execFileSync(process.execPath, [
  join(CODE_ROOT, 'scripts', 'v3', 'reading-intake-cli.mjs'), action, '--vault-root', root, '--input', '-',
], { input: JSON.stringify(input), encoding: 'utf8' }));
const batchStatus = (root, batchId) => JSON.parse(execFileSync(process.execPath, [
  join(CODE_ROOT, 'scripts', 'v3', 'reading-batch-cli.mjs'), 'status', '--root', root, '--batch', batchId,
], { encoding: 'utf8' })).papers;

async function verifiedMember(root, marker, language = 'en', extra) {
  const request = { vaultRoot: root, batchId: marker.batch_id, sessionID: marker.origin.sessionID };
  const status = await runReadingIntake('status', request);
  for (const row of status.papers) {
    if (row.status === 'prepared') await simulatePreparse(await readIntakeMarker(root, row.run_root), { language });
  }
  const result = await runReadingIntake('next', { ...request, ...(extra ? { authorizations: { [marker.run_id]: extra } } : {}) });
  assert.equal(result.ready, true, JSON.stringify(result));
  return runReadingIntake('claim', { vaultRoot: root, runRoot: marker.run_root, sessionID: 'member-' + marker.run_id });
}

async function startBatchMember(t, root, row, { externalWriter } = {}) {
  const marker = JSON.parse(await readFile(join(row.run_root, 'reading-batch-run.json')));
  const config = JSON.parse(await readFile(join(root, 'config', 'apa.local.json')));
  const model = marker.options.sessionContext.model;
  const hostProfile = { schema_version: 'apa-host-profile-1.0', host: 'test-host', detected_at: '2026-12-04T00:00:00Z',
    session: { model, reasoning_effort: 'high' }, models: [{ model, reasoning_efforts: ['high'] }], dispatch,
    sources: { session: 'system-context', models: 'tool-schema', dispatch: 'tool-schema' } };
  const observedTool = { status: 'pass', source: 'tool-declaration', reference: 'synthetic', method: 'fixture', observation: 'fixture' };
  const evidence = { current_host: { name: hostProfile.host, reference: 'fixture' },
    dispatch: { source: 'tool-schema', tool: dispatch.tool, reference: 'fixture' },
    fresh_context: { source: 'host-docs', reference: 'fixture', blank_context: true },
    file_read: { status: 'pass', reference: 'fixture' }, input: { status: 'pass', reference: 'fixture' },
    results_tools: { python: { ...observedTool, path: join(config.parser.runtime_home, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python') },
      libraries: { ...observedTool, names: ['fitz'] }, visual_read: observedTool, file_read: observedTool } };
  if (externalWriter) evidence.external_api = { 'english-writer': { status: 'pass', source: 'observed', reference: 'fixture',
    provider: externalWriter.provider, model: externalWriter.model, reasoning_effort: externalWriter.reasoning_effort,
    capabilities: ['independent_context', 'file_read', 'owned_write'] } };
  const roles = ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration'];
  const intake = await verifiedMember(root, marker, 'en', externalWriter ? { messageID: 'fixture-api-approval',
    externalApiAuthorization: { authorization_id: 'fixture-api-approval', roles: ['english-writer'],
      max_tasks: 1, max_requests: 2, max_tokens: 4096 } } : undefined);
  const session = await createReadingSession({ ...intake, hostProfile, evidence });
  const template = await reviewedReadingFirstFixture(t, { instructionProfile: 'configured-reading-2.4', figurePath: 'Figures/' + row.run_id + '/figure.png' });
  const presentation = originalLanguageFixture(template.presentationCatalog, 'en');
  const source = marker.sources[0];
  const vaultPath = marker.source_locations[0].vault_path;
  presentation.source_pdf = vaultPath;
  presentation.sources = marker.sources.map((row,index) => ({id:row.id,path:marker.source_locations[index].vault_path,
    kind:index ? 'supplementary' : 'main'}));
  presentation.bibliography.first_author = 'Author' + source.sha256.slice(7,13);
  const resourceRoot = join(row.run_root, 'resources', 'results');
  await mkdir(resourceRoot, { recursive: true });
  await mkdir(join(row.run_root, 'native'), { recursive: true });
  const image = Buffer.from('synthetic figure');
  const imagePath = join(resourceRoot, 'figure.png');
  await writeFile(imagePath, image);
  const locator = { kind: 'pdf-page', page: 1 };
  presentation.visuals = presentation.visuals.map(visual => ({ ...visual, source_id: source.id, locator }));
  const views = originalLanguageFixtureViews(template.views, template.presentationCatalog, 'en');
  template.editor.views_fingerprint = readingFirstViewsFingerprint(views);
  const resources = presentation.visuals.map(visual => ({ id: visual.id, path: visual.path, source_id: source.id,
    source_path: imagePath, sha256: sha(image), byte_length: image.length, parent: source, locator }));
  const manifest = Buffer.from(JSON.stringify({ version: 'reading-resources-1.0', resources }));
  await writeFile(join(row.run_root, 'native', 'results-resources.json'), manifest);
  const resource_manifest = { path: join(row.run_root, 'science', 'results-resources.json'), resources_root: resourceRoot,
    sha256: sha(manifest), byte_length: manifest.length };
  const accept = async (action, value, native = action.role) => {
    assert.equal(action.action, 'dispatch', JSON.stringify(action));
    const raw_result_text = JSON.stringify({ agent_id: 'batch-host-' + action.action_id });
    const source_reference = join(root, action.action_id + '.txt');
    await writeFile(source_reference, raw_result_text);
    const observation = { action_id: action.action_id, run_id: action.run_id, input_fingerprint: action.input_fingerprint, port: action.port,
      tool_call: { name: action.host_action, arguments: action.arguments }, raw_result_text,
      evidence: { kind: 'raw', capture: 'direct', source_reference, sha256: sha(raw_result_text).slice(7) } };
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(row.run_root, 'native', native + '.json'), JSON.stringify(value));
    return recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  };
  const sciencePauses = [];
  const finishScience = async () => {
    for (const role of roles) {
      let action = await nextReadingAction(session);
      if (action.kind === 'compaction-reminder') {
        sciencePauses.push(action);
        action = await nextReadingAction(session, continuePause(action));
      }
      assert.equal(action.role, role, JSON.stringify(action));
      const content = template.handoff.science.find(item => item.receipt.role === role)?.content ?? {};
      await accept(action, { role, text: 'synthetic',
        ...(role === 'evidence' ? {source_abstract: {status: 'reported', text: 'Synthetic abstract.', source: {source_id: source.id, locator}}} : {}),
        ...(content.method_steps ? { method_steps: content.method_steps } : {}),
        ...(content.result_modules ? { result_modules: content.result_modules } : {}),
        ...(role === 'results' ? { resource_manifest } : {}),
        ...(role === 'integration' ? { presentation, visual_handoff: { resource_manifest },
          knowledge_handoff: fixtureKnowledgeHandoff(presentation) } : {}),
      });
    }
    return nextReadingAction(session);
  };
  return { session, hostProfile, evidence, finishScience, accept, template, views, sciencePauses };
}

async function pauseAtReview(member, writer) {
  const next = () => nextReadingAction(member.session);
  await member.accept(writer, member.views[0], 'en');
  await member.accept(await next(), member.views[1], 'zh-CN');
  await member.accept(await next(), member.template.editor, 'presentation');
  await recordReadingEvent(member.session, { kind: 'render-assets', renderOptions: {} });
  return next();
}

test('batch status tracks distinct persisted pauses, preflight recovery and termination', async t => {
  const { root, paths, input } = await fixture(t);
  await symlink(dependencyRoot, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const batch = await prepareReadingBatch({ vaultRoot: root, ...input, pdfPaths: paths });
  const [firstRun, secondRun] = batch.papers;
  const member = await startBatchMember(t, root, firstRun);
  const pause = await pauseAtReview(member, await member.finishScience());
  assert.equal(pause.boundary_id, 'before-review');
  assert.deepEqual(member.sciencePauses.map(row => row.boundary_id), ['methods-results-accepted']);
  const status = () => batchStatus(root, input.batchId)[0];
  const before = status();
  assert.deepEqual(before.pending_decision, { action: 'await-user', kind: 'compaction-reminder', code: null,
    action_id: pause.action_id, boundary_id: pause.boundary_id, pause_id: pause.pause_id });
  assert.equal(before.budget.total_used, 9);
  const runtime = await recordReadingEvent(member.session, runtimeEvidence(member));
  assert.equal(runtime.status, 'pass');
  const after = status();
  assert.deepEqual(after.pending_decision, before.pending_decision);
  assert.deepEqual(after.budget, before.budget);
  assert.equal((await recordReadingEvent(member.session, {
    ...runtimeEvidence(member), evidence: { ...member.evidence, input: { status: 'blocked', reference: 'fixture source unavailable' } },
  })).status, 'blocked');
  const blocked = status();
  assert.equal(blocked.next_action, 'provide-input');
  assert.equal(blocked.pending_decision.kind, 'runtime-evidence');
  assert.deepEqual(blocked.budget, before.budget);

  const restored = await resumeReadingSession({ runRoot: firstRun.run_root });
  assert.deepEqual(status(), blocked);
  assert.equal((await recordReadingEvent(restored, runtimeEvidence(member))).status, 'pass');
  assert.deepEqual(status().pending_decision, before.pending_decision);
  assert.deepEqual(status().budget, before.budget);

  const second = await startBatchMember(t, root, secondRun);
  const reviewPause = await pauseAtReview(second, await second.finishScience());
  assert.equal(reviewPause.boundary_id, 'before-review');
  assert.deepEqual(second.sciencePauses.map(row => row.boundary_id), ['methods-results-accepted']);
  assert.equal(new Set([member.sciencePauses[0], pause, second.sciencePauses[0], reviewPause].map(row => row.pause_id)).size, 4);
  assert.equal((await nextReadingAction(restored, continuePause(reviewPause))).reply_error, 'READING_SESSION_COMPACTION_REPLY_MISMATCH');
  const [stillPaused, preReview] = batchStatus(root, input.batchId);
  assert.equal(stillPaused.pending_decision.pause_id, pause.pause_id);
  assert.equal(preReview.pending_decision.boundary_id, reviewPause.boundary_id);
  assert.equal(preReview.pending_decision.pause_id, reviewPause.pause_id);
  assert.notEqual(preReview.pending_decision.pause_id, stillPaused.pending_decision.pause_id);
  assert.equal(preReview.budget.total_used, 9);

  const firstReview = await nextReadingAction(restored, continuePause(pause));
  assert.equal(firstReview.action, 'dispatch');
  assert.equal(firstReview.action_id, pause.action_id);
  const [firstAfterReply, secondAfterReply] = batchStatus(root, input.batchId);
  assert.equal(firstAfterReply.action_id, firstReview.action_id);
  assert.equal(firstAfterReply.pending_decision, null);
  assert.equal(firstAfterReply.budget.total_used, 10);
  assert.deepEqual(secondAfterReply, preReview);

  await recordReadingEvent(second.session, { kind: 'terminate', authorization_id: 'fixture-terminate', user_reply: '终止' });
  const [firstAfterTermination, terminated] = batchStatus(root, input.batchId);
  assert.deepEqual(firstAfterTermination, firstAfterReply);
  assert.equal(terminated.status, 'terminated');
  assert.equal(terminated.next_action, null);
  assert.equal(terminated.pending_decision, null);
  assert.equal(terminated.task, null);
  assert.deepEqual(terminated.budget, preReview.budget);
});

test('OpenCode Go 批次额度不能通过分次补充授权复制到不同成员', async t => {
  const { root, paths, input } = await fixture(t);
  await symlink(dependencyRoot, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const setupPath = join(root, 'config', 'apa.local.json');
  const config = JSON.parse(await readFile(setupPath));
  const externalWriter = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash',
    reasoning_effort: 'high', credential_env: 'APA_BATCH_FIXTURE_TOKEN' };
  config.models.roles['english-writer'] = externalWriter;
  await writeFile(setupPath, JSON.stringify(config));
  const origin = { sessionID: 'coordinator', activationMessageID: 'activation' };
  const externalApiAuthorization = { authorization_id: 'grant-1', roles: ['english-writer'],
    max_tasks: 1, max_requests: 2, max_tokens: 4096 };
  const request = { vaultRoot: root, ...input, origin, pdfPaths: paths };
  await assert.rejects(prepareReadingBatch({ ...request, defaults: { ...input.defaults, externalApiAuthorization } }),
    /EXTERNAL_PER_PAPER_REQUIRED/);
  const batch = await prepareReadingBatch(request);
  for (const row of batch.papers) await simulatePreparse(await readIntakeMarker(root, row.run_root));
  const target = { vaultRoot: root, batchId: batch.batch_id, sessionID: origin.sessionID };
  const authorize = (index, approval) => runReadingIntake('next', { ...target, authorizations: {
    [batch.papers[index].run_id]: { messageID: approval.authorization_id, externalApiAuthorization: approval },
  } });
  const first = await authorize(0, externalApiAuthorization);
  assert.deepEqual(first.papers.map(row => row.status), ['verified', 'authorization-required']);
  await assert.rejects(authorize(1, externalApiAuthorization), /EXTERNAL_PER_PAPER_REQUIRED/);
  const second = await authorize(1, { ...externalApiAuthorization, authorization_id: 'grant-2' });
  assert.deepEqual(second.papers.map(row => row.status), ['verified', 'verified']);
});

test('external Writer completion clears its batch action and the successor can be reported', async t => {
  const { root, paths, input } = await fixture(t);
  await symlink(dependencyRoot, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const setupPath = join(root, 'config', 'apa.local.json');
  const config = JSON.parse(await readFile(setupPath));
  const externalWriter = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash',
    reasoning_effort: 'high', credential_env: 'APA_BATCH_FIXTURE_TOKEN' };
  config.models.roles['english-writer'] = externalWriter;
  await writeFile(setupPath, JSON.stringify(config));
  const batch = await prepareReadingBatch({ vaultRoot: root, ...input, pdfPaths: [paths[0]] });
  const member = await startBatchMember(t, root, batch.papers[0], { externalWriter });
  const writer = await member.finishScience();
  assert.equal(writer.port, externalWriter.provider);
  const status = () => batchStatus(root, input.batchId)[0];
  assert.equal(status().action_id, writer.action_id);
  assert.equal(status().budget.issued_unconfirmed, 1);
  t.mock.method(globalThis, 'fetch', async (_url, { body }) => {
    assert.equal(JSON.parse(body).model, externalWriter.model);
    return new Response(JSON.stringify({ id: 'fixture-batch-writer', model: externalWriter.model, choices: [{
      message: { role: 'assistant', content: null, tool_calls: [{ id: 'fixture-submit', type: 'function', function: {
        name: 'submit_owned_json', arguments: JSON.stringify({ json: JSON.stringify(member.views[0]) }),
      } }] }, finish_reason: 'tool_calls',
    }] }), { status: 200 });
  });
  const oldToken = process.env.APA_BATCH_FIXTURE_TOKEN;
  process.env.APA_BATCH_FIXTURE_TOKEN = ['oc', 'sk', 'fixture-batch-token'].join('_');
  t.after(() => {
    if (oldToken === undefined) delete process.env.APA_BATCH_FIXTURE_TOKEN;
    else process.env.APA_BATCH_FIXTURE_TOKEN = oldToken;
  });
  const accepted = await executeReadingExternalAction(member.session, { actionId: writer.action_id });
  assert.equal(accepted.status, 'observed', JSON.stringify(accepted));
  assert.ok(accepted.result.receipt);
  const completed = status();
  assert.equal(completed.action_id, undefined);
  assert.equal(completed.pending_decision, null);
  assert.equal(completed.budget.total_used, 7);
  assert.equal(completed.budget.issued_unconfirmed, 0);

  const translation = await nextReadingAction(member.session);
  assert.equal(translation.action, 'dispatch');
  assert.equal(translation.summary.task.id, 'zh-CN');
  const successor = await nextReadingAction(member.session);
  assert.equal(successor.action, 'reconcile');
  assert.equal(successor.action_id, translation.action_id);
  const pending = status();
  assert.equal(pending.pending_decision.action_id, successor.action_id);
  assert.equal(pending.budget.total_used, 8);
  assert.equal((await executeReadingExternalAction(member.session, { actionId: writer.action_id })).status, 'observed');
  assert.deepEqual(status(), pending);
});

test('batch status reports the original queue request when publication requires reapproval', async t => {
  const { root, paths, input } = await fixture(t);
  const batch = await prepareReadingBatch({ vaultRoot: root, ...input, pdfPaths: paths });
  const [row] = batch.papers;
  const template = await reviewedReadingFirstFixture(t, { runId: row.run_id, currentRegistryRoot: root });
  const source = await captureReadingFirstPublicationSource({ controller: template.controller, presentation: template.candidate });
  const options = { vaultRoot: root, evidenceMode: 'synthetic', captureSource: async () => source };
  const prepared = await prepareReadingFirstPublicationQueue({ ...options, entries: [
    { run: row.run_id, runRoot: template.artifactRoot, resources: template.resources },
  ] });
  const authorization = { authorization_id: 'fixture-original-approval', user_reply: '发布' };
  const approved = await approveReadingFirstPublicationQueue({ vaultRoot: root, proposal: prepared.proposal,
    expectedProposalSha256: prepared.proposal_sha256, authorization });
  const target = join(root, template.candidate.notes[0].path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, template.candidate.notes[0].content);
  const blocked = await drainReadingFirstPublicationQueue(options);
  assert.equal(blocked.status, 'awaiting_reapproval', JSON.stringify(blocked));
  const [entry] = (await readReadingFirstPublicationQueue({ vaultRoot: root })).entries;
  const [waiting, other] = batchStatus(root, input.batchId);
  assert.equal(waiting.stage, 'publication');
  assert.equal(waiting.next_action, 'await-user');
  assert.equal(waiting.status, 'awaiting_reapproval');
  assert.deepEqual(waiting.pending_decision, { action: 'await-user', kind: 'publication-reapproval', code: blocked.error.code,
    authorization_id: authorization.authorization_id, approval_sha256: entry.approval_sha256 });
  assert.equal(waiting.publication_queue.position, 1);
  assert.equal(waiting.budget.total_used, 0);
  assert.equal(other.status, 'prepared');
  assert.equal(other.budget.total_used, 0);
  assert.equal(other.pending_decision, null);
  const original = JSON.parse(await readFile(approved.approval_request_paths[0]));
  assert.deepEqual(original.authorization, authorization);
  assert.equal(original.proposal.entries[0].input.run, row.run_id);
});

for (const location of ['defaults', 'paper'])
test(`batch rejects retired 2.3 from ${location} without preparing a run`, async t => {
  const { root, paths, input } = await fixture(t);
  const request = { vaultRoot: root, ...input, papers: [{ pdf: paths[0] }] };
  if (location === 'defaults') request.defaults = { ...request.defaults, instructionProfile: 'configured-reading-2.3' };
  else request.papers[0].instructionProfile = 'configured-reading-2.3';
  const batch = await prepareReadingBatch(request);
  assert.equal(batch.papers[0].status, 'preparation_failed');
  assert.equal(batch.papers[0].error.code, 'READING_BINDING_RETIRED');
  assert.equal(batch.papers[0].error.details.replacement, 'configured-reading-2.4');
  assert.equal(batch.papers[0].startup_prompt, undefined);
  assert.equal(batch.snapshot_hash, null);
  await assert.rejects(stat(join(root, 'runs')), { code: 'ENOENT' });
});

test('Eval retention freezes one vault choice for all batch members and defaults to preview', async t => {
  for (const mode of ['automatic', 'preview']) {
    const { root, paths, input } = await fixture(t);
    if (mode === 'automatic') await writeFile(join(root, 'AGENTS.md'), '- 本库启用 APA 新运行发布后 Eval 自动回收。\n');
    const batch = await prepareReadingBatch({ vaultRoot: root, ...input, pdfPaths: paths });
    await writeFile(join(root, 'AGENTS.md'), 'changed after preparation');
    assert.equal(batch.papers.length, 2);
    for (const paper of batch.papers) {
      const marker = JSON.parse(await readFile(join(paper.run_root, 'reading-batch-run.json')));
      assert.deepEqual(marker.eval_retention, { profile: 'reading-eval-retention-1.0', mode });
    }
  }
});

test('missing writing guide identifies the setting and leaves single and batch preparation retryable', async t => {
  const { root, paths, input } = await fixture(t);
  const file = join(root, 'config', 'apa.local.json');
  const config = JSON.parse(await readFile(file));
  config.writing_skills.stss = { enabled: true, path: 'old/SKILL.md' };
  await writeFile(file, JSON.stringify(config, null, 2) + '\n');
  const single = { vaultRoot: root, paper: { pdf: paths[0], runId: 'solo' }, defaults: input.defaults };
  const blocked = await runReadingIntake('prepare-single', single);
  assert.equal(blocked.status, 'setup-required');
  assert.equal(blocked.code, 'APA_SKILL_UNAVAILABLE');
  assert.equal(blocked.key, 'writing_skills.stss');
  const request = { vaultRoot: root, ...input, pdfPaths: paths };
  const batch = await prepareReadingBatch(request);
  assert.equal(batch.papers.length, 2);
  for (const row of batch.papers) {
    assert.equal(row.error.details.key, blocked.key);
    assert.equal(row.error.details.path, join(root, 'old', 'SKILL.md'));
  }
  await assert.rejects(stat(join(root, '.runtime', 'apa-reading-batches', 'batch-1.json')), { code: 'ENOENT' });
  config.writing_skills.stss.path = 'stable.md';
  await writeFile(join(root, 'stable.md'), 'guide');
  await writeFile(file, JSON.stringify(config, null, 2) + '\n');
  assert.equal((await runReadingIntake('prepare-single', single)).run_id, 'solo');
  assert.ok((await prepareReadingBatch(request)).papers.every(row => row.status === 'prepared'));
});

test('batch refuses duplicate bytes on the affected member and preserves input order', async t => {
  const { root, paths, input } = await fixture(t);
  await writeFile(paths[1], await readFile(paths[0]));
  const batch = await prepareReadingBatch({ vaultRoot: root, ...input, pdfPaths: paths });
  assert.deepEqual(batch.papers.map(row => row.status), ['prepared', 'preparation_failed']);
  assert.equal(batch.papers[1].error.code, 'READING_BATCH_DUPLICATE_SOURCE');
  await assert.rejects(readFile(join(root, 'Clippings', 'two.pdf')), { code: 'ENOENT' });
});

test('batch freezes shared DOCX once per member and keeps different bytes from equal filenames', async t => {
  const {root, paths, input} = await fixture(t);
  const shared = join(root, 'Clippings', 'supp.docx');
  const second = join(dirname(paths[1]), 'supp.docx');
  await writeFile(shared, 'shared fixture');
  await writeFile(second, 'different fixture');
  const batch = await prepareReadingBatch({vaultRoot: root, ...input, papers: [
    {pdf: paths[0], supplements: [shared, shared], sourceMessageId: 'message-1'},
    {pdf: paths[1], supplements: [shared, second], sourceMessageId: 'message-1'},
  ]});
  assert.deepEqual(batch.papers.map(row => row.status), ['prepared', 'prepared']);
  const markers = await Promise.all(batch.papers.map(row => readFile(join(row.run_root, 'reading-batch-run.json'), 'utf8').then(JSON.parse)));
  assert.deepEqual(markers.map(row => row.sources.length), [2, 3]);
  assert.ok(markers.every(row => row.source_message_id === 'message-1'));
  assert.equal(markers[0].sources[1].sha256, markers[1].sources[1].sha256);
  assert.notEqual(markers[1].sources[1].sha256, markers[1].sources[2].sha256);
});

test('batch prepares separate run roots with one code snapshot and bounded body-free status', async t => {
  const { root, paths, input } = await fixture(t);
  const initialSource = await stat(paths[1], { bigint: true });
  const batch = await prepareReadingBatch({ vaultRoot: root, ...input, pdfPaths: paths });
  assert.equal(batch.papers.length, 2);
  assert.notEqual(batch.papers[0].run_root, batch.papers[1].run_root);
  assert.ok(batch.papers.every(row => row.snapshot_hash === batch.snapshot_hash));
  assert.deepEqual(batch.papers.map(row => row.source_paths), paths.map(path => [path]));
  const second = JSON.parse(await readFile(join(batch.papers[1].run_root, 'reading-batch-run.json')));
  assert.equal(second.revision_submission_profile, 'reading-revision-1.4');
  assert.equal(second.source_grouping.basis, 'explicit');
  assert.equal(batch.papers[1].startup_prompt, undefined);
  assert.equal(second.options.instructionProfile, 'configured-reading-2.4');
  assert.equal(second.language_handoff, 'source-only-1.0');
  assert.equal(second.source_access, 'read-only-original-1.0');
  assert.deepEqual(second.source_locations[0].file_identity,
    { dev: String(initialSource.dev), ino: String(initialSource.ino), mtime_ns: String(initialSource.mtimeNs) });
  const finalSource = await stat(paths[1], { bigint: true });
  assert.deepEqual([finalSource.dev, finalSource.ino, finalSource.size, finalSource.mtimeNs],
    [initialSource.dev, initialSource.ino, initialSource.size, initialSource.mtimeNs]);
  assert.ok(batch.papers.every(row => !row.startup_prompt));
  for (const row of batch.papers) {
    const control = join(row.run_root, 'control');
    await mkdir(control, { recursive: true });
    // A status implementation opening the main checkpoint would fail on this directory.
    await mkdir(join(control, 'science-state.json'));
  }
  const status = await readReadingBatchStatus({ vaultRoot: root, batchId: input.batchId });
  assert.ok(status.papers.every(row => row.status === 'prepared' && Buffer.byteLength(JSON.stringify(row)) <= 8192));
  const run = batch.papers[0];
  await writeBatchCheckpoint(run.run_root, { runId: run.run_id, stage: 'reading', status: 'awaiting',
    action: 'await-user', kind: '审核😀'.repeat(3000), code: '\u0000'.repeat(3000), task: '复核'.repeat(3000) });
  const publication = join(root, 'Eval', 'apa-v3', 'runs', run.run_id, 'publication');
  await mkdir(publication, { recursive: true });
  const raw = { path: 'Raw/本次写入.pdf', title: '追溯文献', doi: '10.1000/example', trace_reason: '证据缺口'.repeat(3000),
    notes: ['Wiki/sources/论文.md'] };
  await writeFile(join(publication, 'VERIFICATION.json'), JSON.stringify({ status: 'passed', publication_sources: { raw_supplements: [raw] } }));
  const published = await readReadingBatchStatus({ vaultRoot: root, batchId: input.batchId });
  assert.equal(published.papers[0].raw_supplement_count, 1);
  assert.equal(published.papers[0].status, 'published');
  assert.equal(published.papers[1].status, 'prepared');
  assert.deepEqual(published.raw_supplements, [{ run_id: run.run_id, ...raw }]);
  assert.ok(published.papers.every(row => Buffer.byteLength(JSON.stringify(row)) <= 8192));
  await writeFile(join(run.run_root, 'reading-batch-checkpoint.json'), '坏'.repeat(8192));
  const damaged = await readReadingBatchStatus({ vaultRoot: root, batchId: input.batchId });
  assert.equal(damaged.papers[0].status, 'status_unavailable');
  assert.equal(damaged.papers[1].status, 'prepared');
});

test('native API batch freezes the selection, authorized supplement and optional hard ceiling before the new session', async t => {
  const { root, paths, input } = await fixture(t);
  await symlink(dependencyRoot, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const setupPath = join(root, 'config', 'apa.local.json');
  const configuration = JSON.parse(await readFile(setupPath));
  const role = { mode: 'host-api', provider: 'fixture-provider', model: 'api-model' };
  configuration.models.overrides.evidence = role;
  await writeFile(setupPath, JSON.stringify(configuration));
  const hostProfile = {
    schema_version: 'apa-host-profile-1.0', host: 'test-host', detected_at: '2026-11-08T00:00:00Z',
    session: { model: 'test-model', reasoning_effort: 'high' }, models: [{ model: 'test-model', reasoning_efforts: ['high'] }],
    dispatch, sources: { session: 'system-context', models: 'tool-schema', dispatch: 'tool-schema' },
    role_model_routes: [{ provider: role.provider, model: role.model, arguments: { model: 'fixture-provider/api-model' },
      proof: { source: 'registered-mapping', reference: 'fixture registry', revision: '1' },
      service: { reference: 'fixture catalog', credential: 'host-login' },
      limits: { scope: 'task-lifetime', reference: 'fixture limit contract', requests_argument: 'request_limit' } }],
    tool_requirements: { dispatch: { tool: dispatch.tool, reference: 'fixture schema', required_arguments: ['description', 'prompt', 'model'] } }
  };
  const hostApiAuthorization = { authorization_id: 'fixture-approval', roles: ['evidence'], read_paths: paths, max_requests: 2 };
  const batch = await prepareReadingBatch({ vaultRoot: root, ...input,
    papers: [{ pdf: paths[0], supplements: [paths[1]], hostProfile, hostApiAuthorization, sourceLanguage: 'en' }] });
  const row = batch.papers[0];
  assert.equal(row.status, 'prepared', JSON.stringify(row.error));
  const marker = JSON.parse(await readFile(join(row.run_root, 'reading-batch-run.json')));
  assert.equal(marker.role_model_policy.roles.evidence.host_api.arguments.model, 'fixture-provider/api-model');
  assert.deepEqual(marker.options.hostApiAuthorization, hostApiAuthorization);
  const intake = await verifiedMember(root, marker);
  const driftedProfile = structuredClone(hostProfile);
  driftedProfile.role_model_routes[0].arguments.model = 'fixture-provider/wrong-mapping';
  const observedTool = { status: 'pass', source: 'tool-declaration', reference: 'fixture', method: 'fixture', observation: 'fixture' };
  const evidence = { current_host: { name: hostProfile.host, reference: 'fixture' }, dispatch: { source: 'tool-schema', tool: dispatch.tool, reference: 'fixture' },
    fresh_context: { source: 'host-docs', reference: 'fixture', blank_context: true }, file_read: { status: 'pass', reference: 'fixture' },
    input: { status: 'pass', reference: 'fixture' },
    results_tools: { python: { ...observedTool, path: join(configuration.parser.runtime_home, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python') },
      libraries: { ...observedTool, names: ['fitz'] }, visual_read: observedTool, file_read: observedTool },
    host_api: { evidence: { status: 'pass', source: 'tool-declaration', reference: 'fixture', provider: role.provider, model: role.model,
      capabilities: ['independent_context', 'file_read', 'owned_write', 'visual_read'] } } };
  const options = { ...intake, hostProfile: driftedProfile, evidence };
  await assert.rejects(() => createReadingSession({ ...options, hostApiAuthorization: { ...hostApiAuthorization, read_paths: [paths[0]] } }),
    /READING_BATCH_RUN_OPTIONS_CHANGED/);
  const session = await createReadingSession(options);
  const paused = await nextReadingAction(session);
  assert.equal(paused.kind, 'runtime-evidence');
  assert.equal(paused.summary.budget.total_used, 0);
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile, evidence });
  const action = await nextReadingAction(session);
  assert.equal(action.action, 'dispatch', JSON.stringify(action));
  assert.equal(action.arguments.model, 'fixture-provider/api-model');
  assert.equal(action.arguments.request_limit, 2);
  assert.equal(action.summary.budget.total_used, 1);
});

test('a source unavailable for one paper leaves other runs ready', async t => {
  const { root, paths, input } = await fixture(t);
  const result = await prepareReadingBatch({ vaultRoot: root, ...input, pdfPaths: [join(root, 'missing.pdf'), paths[1]] });
  assert.equal(result.papers[0].status, 'preparation_failed');
  assert.equal(result.papers[1].status, 'prepared');
  const status = await readReadingBatchStatus({ vaultRoot: root, batchId: input.batchId });
  assert.deepEqual(status.papers.map(row => row.status), ['preparation_failed', 'prepared']);
});

test('batch reports an external PDF needing user placement and creates no source copy', async t => {
  const { root, paths, input } = await fixture(t);
  const external = join(root, '库外 原件.pdf');
  await writeFile(external, 'external PDF');
  const result = await prepareReadingBatch({ vaultRoot: root, ...input, pdfPaths: [external, paths[1]] });
  const [unplaced, prepared] = result.papers;
  assert.equal(unplaced.status, 'preparation_failed');
  assert.equal(unplaced.error.code, 'RF_CLIPPINGS_ORIGINAL_REQUIRED');
  assert.equal(prepared.status, 'prepared', JSON.stringify(prepared.error));
  assert.equal(await readFile(external, 'utf8'), 'external PDF');
  await assert.rejects(stat(join(root, 'Clippings', '库外 原件.pdf')), { code: 'ENOENT' });
  await assert.rejects(stat(unplaced.run_root), { code: 'ENOENT' });
});

test('batch checks the committed source fingerprint and isolates members affected by moved originals', async t => {
  const { root, paths, input } = await fixture(t);
  const original = 'Clippings/intake/source.pdf';
  const template = await reviewedReadingFirstFixture(t);
  const presentation = { ...template.presentationCatalog, source_pdf: original,
    sources: [{ id: template.source.id, path: original, kind: 'main' }] };
  const published = await reviewedReadingFirstFixture(t, { currentRegistryRoot: root, presentation, translationLanguage: null,
    artifactRoot: join(root, 'Clippings', 'intake'),
    createRunControl: args => createReadingFirstRunControl({ ...args, configuredSetup: {
      ...args.configuredSetup, source_policy: 'clippings-originals-1.0',
      source_locations: args.scientificInput.sources.map(source => ({
        source_id: source.id, path: source.path, vault_path: original,
        original_path: source.path, sha256: source.sha256, byte_length: source.byte_length,
      })),
    } }),
  });
  const source = await captureReadingFirstPublicationSource({ controller: published.controller, presentation: published.candidate });
  const result = await publishReadingFirstCandidate({ source, vaultRoot: root, resources: published.resources,
    evidenceMode: 'synthetic', generation: 'batch-duplicate-fixture',
    authorization: { authorization_id: 'batch-test', user_reply: '发布' }, onPrepared() {} });
  assert.equal(result.status, 'committed');
  await writeFile(paths[1], await readFile(join(root, original)));
  const batch = await prepareReadingBatch({ vaultRoot: root, ...input, pdfPaths: paths });
  assert.equal(batch.papers[0].status, 'prepared');
  assert.equal(batch.papers[1].error.code, 'READING_BATCH_DUPLICATE_SOURCE');
  assert.equal(batch.papers[1].error.details.existing, original);
  const independent = join(root, 'Clippings', 'independent.pdf');
  await writeFile(independent, 'Independent fixture');
  const withAttachment = await prepareReadingBatch({vaultRoot: root, ...input, batchId: 'registered-attachment',
    papers: [{pdf: paths[0], supplements: [paths[1]]}, {pdf: independent}]});
  assert.deepEqual(withAttachment.papers.map(row => row.status), ['prepared', 'prepared']);
  assert.ok(withAttachment.papers[0].source_paths.includes(paths[1]));
  const moved = 'Clippings/intake/renamed.pdf';
  await rename(join(root, original), join(root, moved));
  const afterMove = await prepareReadingBatch({ vaultRoot: root, ...input, batchId: 'moved-original',
    pdfPaths: [paths[0], join(root, moved)] });
  assert.equal(afterMove.papers[0].status, 'prepared', JSON.stringify(afterMove.papers[0]));
  const movedMember = afterMove.papers[1];
  assert.equal(movedMember.error.code, 'READING_INTAKE_IDENTITY_UNRESOLVED');
  assert.equal(movedMember.error.details.source, join(root, moved));
  assert.equal(movedMember.error.details.existing, original);
  assert.equal(movedMember.error.details.matches[0].availability, 'missing');
  await assert.rejects(stat(movedMember.run_root), { code: 'ENOENT' });
});

for (const preparation of ['2.4', '2.4 four durable pauses', '2.4 legacy pause', '2.3', '2.2']) test(`batch CLI freezes ${preparation} against checkout and parameter changes`, async t => {
  const version = preparation.slice(0, 3);
  const fourDurable = preparation === '2.4 four durable pauses';
  const legacyPause = preparation !== '2.4' && !fourDurable;
  const historic = version === '2.2';
  const { root, paths, input } = await fixture(t);
  const checkout = join(root, 'checkout');
  await mkdir(join(checkout, 'docs'), { recursive: true });
  for (const path of ['scripts', 'Schema', 'prompts', 'docs/apa-v3', 'Templates/apa-v3', 'package.json']) {
    await cp(join(CODE_ROOT, path), join(checkout, path), { recursive: true });
  }
  await symlink(dependencyRoot, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const execCli = (base, script, ...args) => JSON.parse(execFileSync(process.execPath, [join(base, 'scripts', 'v3', script), ...args],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const cli = (...args) => execCli(checkout, ...args);
  const manifest = join(root, 'batch-input.json');
  const expectedProfile = 'configured-reading-' + version;
  const preparer = historic ? await copyFrozenReading22(join(root, 'legacy-checkout'))
    : version === '2.3' ? await copyFrozenReading23(join(root, 'legacy-checkout')) : checkout;
  if (preparation === '2.4 legacy pause') {
    await freezeLegacyCompaction(checkout);
    await freezeReadingRevision(checkout, 'reading-revision-1.1');
  } else if (fourDurable) {
    await freezeLegacyCompaction(checkout, 'boundary-reminders-3.0');
    await freezeReadingRevision(checkout, 'reading-revision-1.2');
  }
  await writeFile(manifest, JSON.stringify({ schema_version: 'reading-batch-request-1.0', ...input,
    ...(version === '2.3' ? { defaults: { ...input.defaults, instructionProfile: expectedProfile } } : {}),
    papers: [{ pdf: paths[0] }, { pdf: paths[1], maxTotalCalls: 10 }] }));
  const batch = execCli(preparer, 'reading-batch-cli.mjs', 'prepare', '--root', root, '--manifest', manifest);
  assert.deepEqual(batch.papers.map(row => row.budget.max_total_calls), [14, 10]);
  const first = batch.papers[0];
  const frozen = JSON.parse(await readFile(join(first.run_root, 'reading-batch-run.json')));
  assert.equal(frozen.options.instructionProfile, expectedProfile);
  const defaultRun = JSON.parse(await readFile(join(batch.papers[1].run_root, 'reading-batch-run.json')));
  assert.equal(defaultRun.options.instructionProfile, expectedProfile);
  const configuration = JSON.parse(await readFile(join(root, 'config', 'apa.local.json')));
  const hostProfile = { schema_version: 'apa-host-profile-1.0', host: 'test-host', detected_at: '2026-11-08T00:00:00Z',
    session: { model: 'test-model', reasoning_effort: 'high' }, models: [{ model: 'test-model', reasoning_efforts: ['high'] }],
    dispatch, sources: { session: 'system-context', models: 'tool-schema', dispatch: 'tool-schema' } };
  const observedTool = { status: 'pass', source: 'tool-declaration', reference: 'fixture', method: 'fixture', observation: 'fixture' };
  const evidence = { current_host: { name: hostProfile.host, reference: 'fixture' },
    dispatch: { source: 'tool-schema', tool: 'Agent', reference: 'fixture' },
    fresh_context: { source: 'host-docs', reference: 'fixture', blank_context: true },
    file_read: { status: 'pass', reference: 'fixture' }, input: { status: 'pass', reference: 'fixture' },
    results_tools: { python: { ...observedTool, path: join(configuration.parser.runtime_home, 'venv',
      process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python') },
    libraries: { ...observedTool, names: ['fitz'] }, visual_read: observedTool, file_read: observedTool } };
  const sessionInput = { repoRoot: root, runId: first.run_id, ...frozen.options, sourceLanguage: 'zh-CN', hostProfile, evidence,
    scientificInput: { profile: 'reading-first-1.0', identity: { run_id: first.run_id, paper_id: 'pap_' + 'a'.repeat(32) },
      sources: frozen.sources, context: 'synthetic', role_artifacts: ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration'] } };
  if (frozen.intake_profile) Object.assign(sessionInput, await verifiedMember(root, frozen, 'zh-CN'));
  await writeFile(join(checkout, 'scripts', 'v3', 'reading-session.mjs'), 'throw new Error("live checkout session loaded");\n');
  const createPath = join(root, 'create-input.json');
  const exportDir = join(first.run_root, 'host', 'export');
  const create = () => cli('reading-session-cli.mjs', 'create', '--input', createPath, '--export-dir', exportDir);
  await writeFile(createPath, JSON.stringify({ ...sessionInput, maxCalls: 4 }));
  assert.throws(create, error => error.stderr.includes('READING_BATCH_RUN_OPTIONS_CHANGED'));
  await writeFile(createPath, JSON.stringify({ ...sessionInput, instructionProfile: historic ? 'configured-reading-2.3' : 'configured-reading-2.2' }));
  assert.throws(create, error => error.stderr.includes('READING_BATCH_RUN_OPTIONS_CHANGED'));
  const { instructionProfile: omitted, ...inheritedInput } = sessionInput;
  await writeFile(createPath, JSON.stringify(inheritedInput));
  const action = create();
  assert.equal(action.action, 'dispatch', action.preflight?.reasons.join(', '));
  const getStatus = () => JSON.parse(execFileSync(process.execPath, [
    join(CODE_ROOT, 'scripts', 'v3', 'reading-batch-cli.mjs'), 'status', '--root', root, '--batch', input.batchId,
  ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const status = getStatus();
  assert.equal(status.papers[0].stage, 'science');
  assert.equal(status.papers[0].budget.total_used, 1);
  assert.equal(status.papers[0].budget.issued_unconfirmed, 1);
  assert.equal(status.papers[1].status, frozen.intake_profile ? 'verified' : 'prepared');
  const eventPath = join(root, 'event-input.json');
  const receiptPath = join(root, 'synthetic-host-result.json');
  await writeFile(receiptPath, JSON.stringify({ agent_id: 'synthetic-host-task' }));
  await writeFile(eventPath, JSON.stringify({ kind: 'host_observation', action_id: action.action_id, observation: {
    action_id: action.action_id, run_id: action.run_id, input_fingerprint: action.input_fingerprint, port: action.port,
    tool_call: { name: action.host_action, arguments: action.arguments },
  } }));
  cli('reading-session-cli.mjs', 'event', '--run-root', first.run_root, '--input', eventPath, '--raw-result', receiptPath, '--export-dir', exportDir);
  assert.equal(getStatus().papers[0].budget.observed_calls, 1);
  assert.equal(getStatus().papers[0].budget.issued_unconfirmed, 0);
  await writeFile(eventPath, JSON.stringify({ kind: 'runtime-evidence', hostProfile, evidence: {} }));
  cli('reading-session-cli.mjs', 'event', '--run-root', first.run_root, '--input', eventPath);
  assert.equal(getStatus().papers[0].pending_decision.kind, 'runtime-evidence');
  assert.equal(getStatus().papers[0].budget.total_used, 1);
  const science = JSON.parse(await readFile(join(first.run_root, 'control', 'science-state.json')));
  const binding = science.data.prepared.runControl.reading_first_binding;
  assert.equal(binding.source_language, 'zh-CN');
  assert.equal(binding.configured_setup.instruction_profile, expectedProfile);
  assert.equal(binding.configured_setup.revision_submission_profile, frozen.revision_submission_profile);
  if (version === '2.4') assert.equal(frozen.revision_submission_profile,
    legacyPause ? 'reading-revision-1.1' : fourDurable ? 'reading-revision-1.2' : 'reading-revision-1.4');
  assert.equal(binding.compaction_policy.profile, legacyPause ? 'boundary-reminders-2.0'
    : fourDurable ? 'boundary-reminders-3.0' : 'boundary-reminders-4.0');
  if (preparation === '2.4 legacy pause' || fourDurable) {
    const runtimePath = join(root, 'runtime-input.json');
    await writeFile(runtimePath, JSON.stringify({ kind: 'runtime-evidence', hostProfile, evidence }));
    await mkdir(join(first.run_root, 'native'), { recursive: true });
    await writeFile(join(first.run_root, 'native', 'evidence.json'), JSON.stringify({ role: 'evidence', text: 'synthetic',
      result_modules: [{ id: 'result-one', sources: [{source_id: frozen.sources[0].id, locator: {kind: 'pdf-page', page: 1}}] }],
      source_abstract: {status: 'reported', text: 'Synthetic abstract.', source: {source_id: frozen.sources[0].id, locator: {kind: 'pdf-page', page: 1}}} }));
    await writeFile(eventPath, JSON.stringify({ kind: 'result', action_id: action.action_id, observation: {
      action_id: action.action_id, run_id: action.run_id, input_fingerprint: action.input_fingerprint, port: action.port,
      tool_call: { name: action.host_action, arguments: action.arguments },
    } }));
    cli('reading-session-cli.mjs', 'event', '--run-root', first.run_root, '--input', eventPath, '--raw-result', receiptPath,
      '--runtime-input', runtimePath, '--export-dir', exportDir);
    const next = (...args) => execCli(CODE_ROOT, 'reading-session-cli.mjs', 'next', '--run-root', first.run_root,
      '--runtime-input', runtimePath, '--export-dir', exportDir, ...args);
    const reminder = next();
    assert.equal(reminder.boundary_id, 'evidence-accepted');
    assert.equal(next().boundary_id, reminder.boundary_id);
    let continued;
    if (fourDurable) {
      assert.ok(reminder.pause_id);
      assert.equal(next().pause_id, reminder.pause_id);
      const replyPath = join(root, 'frozen-batch-reply.json');
      await writeFile(replyPath, JSON.stringify(continuePause(reminder).pauseReply));
      continued = next('--pause-reply', replyPath);
    } else {
      assert.equal(reminder.pause_id, undefined);
      continued = next('--ack-compaction-boundary', reminder.boundary_id);
    }
    assert.equal(continued.action, 'dispatch');
    assert.equal(continued.role, 'methods');
    assert.equal(continued.summary.budget.total_used, 2);
  }
  const editorProfile = historic ? 'reading-editor-1.4' : 'reading-editor-1.5';
  const handoffProfile = version === '2.4' ? 'science-index-1.1' : 'science-index-1.0';
  assert.equal(binding.presentation_profile, editorProfile);
  assert.equal(binding.handoff_profile, handoffProfile);
  assert.equal(binding.configured_setup.frozen_support.science_index.metadata.profile, handoffProfile);
  if (historic) assert.equal(binding.configured_setup.source_access, undefined);
  else {
    assert.equal(binding.configured_setup.source_access, 'read-only-original-1.0');
    assert.deepEqual(binding.configured_setup.source_locations, frozen.source_locations);
    const source = await stat(frozen.sources[0].path);
    await utimes(frozen.sources[0].path, source.atime, new Date(source.mtimeMs + 3000));
    assert.throws(() => cli('reading-session-cli.mjs', 'next', '--run-root', first.run_root, '--export-dir', exportDir),
      error => error.stderr.includes('READING_FIRST_SOURCE_CHANGED'));
  }
  const sciencePrompt = 'science-configured-' + version + '.md';
  const snapshot = binding.configured_setup.runtime_binding;
  assert.ok(snapshot.files.some(row => row.path === 'prompts/v3/' + sciencePrompt));
  assert.ok(snapshot.files.some(row => row.path === 'prompts/v3/' + handoffProfile + '.md'));
  assert.equal(binding.configured_setup.language_handoff, version === '2.4' ? 'source-only-1.0' : undefined);
  assert.deepEqual(binding.configured_setup.prompt_files.map(file => basename(file.path)),
    [sciencePrompt, `reading-configured-${version}.md`, `${editorProfile}.md`, ...(version === '2.4' ? ['source-only-1.0.md'] : [])]);
  assert.equal(binding.configured_setup.prompt_files[0].path, join(snapshot.repo_root, 'prompts', 'v3', sciencePrompt));
  assert.equal(binding.configured_setup.runtime_binding.fingerprint, frozen.snapshot_fingerprint);
});

test('分组消息中的两篇经独立会话收件、批准和发布，统筹逐篇回读文件核验', { timeout: 180_000 }, async t => {
  const {readingIntent} = await import('../../scripts/opencode-apa-plugin/session.mjs');
  const {createBridge} = await import('../../scripts/opencode-apa-plugin/bridge.mjs');
  const {root,paths,input} = await fixture(t);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(dependencyRoot,join(root,'node_modules'),linkType);
  await symlink(join(CODE_ROOT,'scripts'),join(root,'scripts'),linkType);
  const appendix = join(root,'Clippings','appendix.docx');
  await writeFile(appendix,'synthetic supplemental bytes');
  const {papers} = readingIntent({text:`用 APA 阅读\n第一篇\n附件：“${appendix}”\n主文：“${paths[0]}”\n第二篇\n主文：“${paths[1]}”`});
  assert.deepEqual(papers,[{pdf:paths[0],supplements:[appendix]},{pdf:paths[1],supplements:[]}]);
  const prepared = await prepareReadingBatch({vaultRoot:root,...input,papers});
  const bridge = createBridge({directory:root,options:{nodePath:process.execPath}});
  const status = () => bridge.invoke({operation:'batch-status',host:{sessionID:'synthetic-coordinator'},binding:{kind:'main',activationConfirmed:true,batchId:input.batchId,sessionID:'synthetic-coordinator'}});
  const options = {vaultRoot:root,evidenceMode:'synthetic'};
  const proposals = [];
  for (const row of prepared.papers) {
    assert.equal(row.status,'prepared',JSON.stringify(row.error));
    const member = await startBatchMember(t,root,row);
    const next = args => nextReadingAction(member.session,args);
    const reviewPause = await pauseAtReview(member, await member.finishScience());
    assert.deepEqual([...member.sciencePauses.map(pause => pause.boundary_id), reviewPause.boundary_id],
      ['methods-results-accepted','before-review']);
    const review = await next(continuePause(reviewPause));
    const packet = JSON.parse((await readFile(review.arguments.prompt,'utf8')).split('\n\n').at(-1));
    await member.accept(review,{...member.template.review,...fixtureReviewDelivery(packet)},'review');
    assert.equal((await next()).status,'reading_complete');
    const marker = JSON.parse(await readFile(join(row.run_root,'reading-batch-run.json')));
    const {resources:images} = JSON.parse(await readFile(join(row.run_root,'science','results-resources.json')));
    const resources = [...marker.sources.map((source,i)=>({path:marker.source_locations[i].vault_path,
      source_path:source.path,sha256:source.sha256,byte_length:source.byte_length})),
      ...images.map(({path,source_path,sha256,byte_length})=>({path,source_path,sha256,byte_length}))];
    const proposal = await prepareReadingFirstPublicationQueue({...options,entries:[{run:row.run_id,runRoot:row.run_root,resources}]});
    assert.equal(proposal.business_writes,0);
    proposals.push(proposal);
  }
  for (const [i,item] of proposals.entries()) {
    const before = await status();
    assert.equal(before.publication_complete,false);
    assert.equal(before.papers[i].verification,null);
    await approveReadingFirstPublicationQueue({vaultRoot:root,proposal:item.proposal,expectedProposalSha256:item.proposal_sha256,
      authorization:{authorization_id:'member-approval-'+i,user_reply:'发布'}});
    const result = await drainReadingFirstPublicationQueue(options);
    assert.equal(result.status,'complete',JSON.stringify(result));
    const verified = (await status()).papers[i].verification;
    const receipt = JSON.parse(await readFile(join(root,verified.path)));
    assert.equal(verified.generation,receipt.generation);
    assert.equal(verified.transaction_id,receipt.transaction_id);
    for (const file of receipt.verified_files) assert.equal(sha(await readFile(join(root,file.path))),file.sha256);
  }
  const complete = await status();
  assert.equal(complete.publication_complete,true);
  assert.equal(new Set(complete.papers.map(row=>row.verification.transaction_id)).size,2);
  const [firstReceipt,secondReceipt] = complete.papers.map(row=>join(root,row.verification.path));
  await writeFile(secondReceipt,await readFile(firstReceipt));
  const mismatched = await status();
  assert.equal(mismatched.publication_complete,false);
  assert.equal(mismatched.papers[1].verification,null);
});

test('统筹状态第九篇可按分页游标查回', async t => {
  const {createBridge} = await import('../../scripts/opencode-apa-plugin/bridge.mjs');
  const {root,paths,input} = await fixture(t);
  await symlink(join(CODE_ROOT,'scripts'),join(root,'scripts'),process.platform === 'win32' ? 'junction':'dir');
  for (let i=2;i<9;i++) {
    const path=join(root,'Clippings','member-'+i+'.pdf');
    await writeFile(path,'Synthetic member '+i);
    paths.push(path);
  }
  const batch=await prepareReadingBatch({vaultRoot:root,...input,pdfPaths:paths});
  const bridge=createBridge({directory:root,options:{nodePath:process.execPath}});
  const rows=[];
  let offset=0;
  do {
    const page=await bridge.invoke({operation:'batch-status',host:{sessionID:'synthetic-coordinator'},binding:{kind:'main',activationConfirmed:true,batchId:input.batchId,sessionID:'synthetic-coordinator'},args:{offset}});
    assert.equal(page.paper_count,9);
    assert.ok(page.papers.length>0 && page.papers.length<=8);
    assert.ok(page.papers.every(row=>Buffer.byteLength(JSON.stringify(row))<=8192));
    rows.push(...page.papers.map(row=>row.run_id));
    offset=page.next_offset;
  } while(offset!==undefined);
  assert.deepEqual(rows,batch.papers.map(row=>row.run_id));
});

test('intake only releases the whole verified group and keeps the single reader in its original session', async t => {
  const { root, paths, input } = await fixture(t);
  await symlink(dependencyRoot, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const origin = { sessionID: 'host-origin', activationMessageID: 'activation' };
  const batch = await prepareReadingBatch({ vaultRoot: root, ...input, origin, pdfPaths: paths });
  const request = { vaultRoot: root, batchId: input.batchId, sessionID: origin.sessionID };
  const [one, two] = await Promise.all(batch.papers.map(row => readIntakeMarker(root, row.run_root)));
  const calls = [];
  await simulatePreparse(one, { calls });
  const status = await runReadingIntake('status', request);
  assert.equal(status.complete, false);
  assert.equal(status.papers[0].status, 'result-pending-verification');
  assert.equal(status.papers[1].status, 'prepared');
  const waiting = await runReadingIntake('next', request);
  assert.ok(waiting.papers.every(item => !item.startup_prompt));
  const member = { vaultRoot: root, runRoot: one.run_root, sessionID: 'member' };
  await assert.rejects(runReadingIntake('claim', member), /READING_INTAKE_NOT_READY/);
  await simulatePreparse(two, { language: 'zh-CN', calls });
  const done = await runReadingIntake('next', request);
  assert.deepEqual(done.papers.map(row => row.sourceLanguage), ['en', 'zh-CN']);
  assert.ok(done.papers.every(row => row.startup_prompt.includes(row.run_id)));
  const claimed = await runReadingIntake('claim', member);
  assert.equal(claimed.authorizationId, input.defaults.authorizationId);
  await assert.rejects(runReadingIntake('claim', { ...member, sessionID: 'intruder' }), /OWNER_CONFLICT/);
  assert.deepEqual(calls, paths);
  const solo = await runReadingIntake('prepare-single', { vaultRoot: root, paper: { pdf: paths[0], supplements: [paths[1]], runId: 'solo' }, defaults: input.defaults, origin });
  assert.equal(solo.batch_id, undefined);
  await simulatePreparse(await readIntakeMarker(root, solo.run_root), { calls });
  const original = { vaultRoot: root, runRoot: solo.run_root, sessionID: origin.sessionID };
  const ready = await runReadingIntake('next', original);
  assert.equal(ready.status, 'verified', JSON.stringify(ready));
  assert.equal(ready.startup_prompt, undefined);
  assert.equal((await runReadingIntake('claim', original)).scientificInput.sources.length, 2);
  await assert.rejects(runReadingIntake('claim', { ...original, sessionID: 'member' }), /OWNER_INVALID/);
  assert.equal(calls.length, 4);
});

test('partial preparation, lost wake acknowledgements and termination preserve member identities', async t => {
  const { root, input, paths } = await fixture(t);
  await symlink(dependencyRoot, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const origin = { sessionID: 'coordinator', activationMessageID: 'message' };
  const params = { vaultRoot: root, ...input, origin, pdfPaths: paths };
  const batch = await prepareReadingBatch(params);
  const location = join(root, '.runtime', 'apa-reading-batches', input.batchId + '.json');
  const partial = structuredClone(batch);
  partial.papers[1].status = 'preparing';
  await writeFile(location, JSON.stringify(partial));
  const restored = await prepareReadingBatch(params);
  assert.deepEqual(restored, batch);
  await assert.rejects(prepareReadingBatch({ ...params, defaults: { ...params.defaults, maxTotalCalls: 15 } }), /ALREADY_EXISTS/);
  const [a,b] = await Promise.all(batch.papers.map(row => readIntakeMarker(root, row.run_root)));
  const target = { vaultRoot: root, sessionID: origin.sessionID, batchId: batch.batch_id };
  await simulatePreparse(a, { failure: true });
  await simulatePreparse(b);
  const { locateReadingFirstPublicationRuns, inspectReadingFirstPublicationRun } =
    await import('../../scripts/v3/reading-first-publication-discovery.mjs');
  const { locations } = await locateReadingFirstPublicationRuns({ root, batchId: batch.batch_id });
  const discovery = await Promise.all(locations.map(location =>
    inspectReadingFirstPublicationRun({ root, location, queue: { entries: [] } })));
  assert.deepEqual(discovery.map(row => [row.status, row.parse_status]), [
    ['not_ready', 'parse-failed'], ['not_ready', 'result-pending-verification'],
  ]);
  const pending = await runReadingIntake('start', target);
  assert.equal(pending.complete, true);
  assert.equal(pending.ready, false);
  const expected = sha(JSON.stringify([root, origin, batch.batch_id, [[a.run_id, 1], [b.run_id, 1]]])).slice(7);
  assert.equal(pending.event_id, expected);
  const event = { ...target, event_id: expected };
  const attempts = await Promise.all([runReadingIntake('wake', event), runReadingIntake('wake', event)]);
  assert.deepEqual(attempts.map(item => item.deliver).sort(), [false, true]);
  for (const attempt of attempts) {
    assert.equal(attempt.delivery.delivery, 'delivering');
    assert.strictEqual(attempt.delivery, attempt.wake);
  }
  const fromCLI = intakeCLI(root, 'wake', event);
  assert.equal(fromCLI.deliver, false);
  assert.deepEqual(fromCLI.delivery, fromCLI.wake);
  assert.equal(fromCLI.delivery.delivery, 'delivering');
  await runReadingIntake('ack', { ...event, delivery: 'unknown' });
  assert.equal((await runReadingIntake('wake', event)).deliver, false);
  const eligible = await runReadingIntake('next', target);
  assert.equal(eligible.papers[0].status, 'parse-failed');
  assert.deepEqual(eligible.papers.map(item => Boolean(item.startup_prompt)), [false,true]);
  await runReadingIntake('ack', { ...event, delivery: 'advanced' });
  assert.equal((await runReadingIntake('ack', { ...event, delivery: 'accepted' })).delivery.delivery, 'advanced');
  const close = runRoot => runReadingIntake('close', { vaultRoot: root, sessionID: origin.sessionID, runRoot,
    approval: { authorization_id: 'termination', user_reply: '明确终止本篇阅读' } });
  assert.equal((await close(a.run_root)).snapshot_status, 'referenced');
  assert.equal((await close(a.run_root)).snapshot_status, 'referenced');
  assert.equal((await runReadingIntake('claim', { vaultRoot: root, sessionID: 'member', runRoot: b.run_root })).runId, b.run_id);
  assert.equal((await close(b.run_root)).snapshot_status, 'removed');
  assert.equal((await runReadingIntake('status', target)).papers.every(row => row.status === 'stopped'), true);
});

async function prepareSingleWake(t) {
  const { root, input, paths } = await fixture(t);
  await symlink(dependencyRoot, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const origin = { sessionID: 'prepared-origin', activationMessageID: 'original-message' };
  const result = await runReadingIntake('prepare-single', { vaultRoot: root, defaults: input.defaults, origin,
    paper: { runId: 'legacy-single', pdf: paths[0] } });
  const target = { vaultRoot: root, sessionID: origin.sessionID, runRoot: result.run_root };
  assert.equal(result.batch_id, undefined);
  assert.equal(result.papers[0].attempt, 1);
  // Existing single receipts serialized the absent batch ID as null in the hash input.
  const event_id = sha(JSON.stringify([root, origin, null, [['legacy-single', 1]]])).slice(7);
  assert.equal(result.event_id, event_id);
  const eventPath = join(result.run_root, 'control', 'intake-event-' + event_id);
  const pending = { event_id, origin, vault_root: root, members: [{ run_id: 'legacy-single', attempt: 1 }],
    delivery: 'pending', at: '2026-12-13T00:00:00.000Z' };
  await writeFile(eventPath + '.pending.json', JSON.stringify(pending));
  const previous = await runReadingIntake('status', target);
  assert.deepEqual(previous.delivery, pending);
  assert.strictEqual(previous.delivery, previous.wake);
  await simulatePreparse(await readIntakeMarker(root, result.run_root));
  assert.equal((await runReadingIntake('next', target)).status, 'verified');
  return { root, target, event: { ...target, event_id }, eventPath };
}

test('an existing single receipt keeps its event ID and all acknowledgements return the effective record', async t => {
  const { root, target, event } = await prepareSingleWake(t);
  const claim = await runReadingIntake('wake', event);
  assert.equal(claim.deliver, true);
  const accept = { ...event, delivery: 'accepted', messageID: 'first-message' };
  await t.test('CLI and direct acknowledgements agree and preserve the first receipt', () => {
    const accepted = intakeCLI(root, 'ack', accept);
    assert.deepEqual(accepted.delivery, accepted.wake);
    assert.equal(accepted.delivery.delivery, 'accepted');
    assert.equal(accepted.delivery.messageID, 'first-message');
  });
  const accepted = (await runReadingIntake('status', target)).delivery;
  const duplicate = await runReadingIntake('ack', { ...accept, messageID: 'late-message' });
  assert.deepEqual(duplicate.delivery, accepted);
  assert.strictEqual(duplicate.delivery, duplicate.wake);
  for (const delivery of ['unknown', 'failed', 'advanced']) {
    await t.test('late acceptance preserves ' + delivery, async () => {
      const recorded = await runReadingIntake('ack', { ...event, delivery, reason: 'fixture-' + delivery });
      assert.equal(recorded.delivery.delivery, delivery);
      assert.strictEqual(recorded.delivery, recorded.wake);
      const late = await runReadingIntake('ack', accept);
      assert.deepEqual(late.delivery, recorded.delivery);
      assert.strictEqual(late.delivery, late.wake);
      assert.equal((await runReadingIntake('wake', event)).deliver, false);
    });
  }
  const lateCancel = await runReadingIntake('ack', { ...event, delivery: 'cancelled' });
  assert.equal(lateCancel.status, 'verified');
  assert.equal(lateCancel.ready, true);
  assert.equal(lateCancel.delivery.delivery, 'advanced');
  assert.strictEqual(lateCancel.delivery, lateCancel.wake);
});

test('cancelling a verified single intake is immediately visible and closing preserves its original stop rules', async t => {
  const { root, target, event, eventPath } = await prepareSingleWake(t);
  const cancel = { ...event, delivery: 'cancelled', messageID: 'user-cancelled' };
  await assert.rejects(runReadingIntake('ack', { ...cancel, sessionID: 'other-session' }), { code: 'READING_INTAKE_OWNER_INVALID' });
  const cancelled = await runReadingIntake('ack', cancel);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.ready, false);
  assert.equal(cancelled.delivery.delivery, 'cancelled');
  assert.strictEqual(cancelled.delivery, cancelled.wake);
  assert.deepEqual(await runReadingIntake('status', target), cancelled);
  const reopened = intakeCLI(root, 'wake', event);
  assert.equal(reopened.deliver, false);
  assert.deepEqual(reopened.delivery, cancelled.delivery);
  assert.deepEqual(reopened.wake, cancelled.wake);
  const approval = { authorization_id: 'termination', user_reply: '明确终止本篇阅读' };
  const closed = await runReadingIntake('close', { ...target, approval });
  assert.equal(closed.terminal, 'terminated');
  assert.equal((await runReadingIntake('status', target)).status, 'stopped');
  assert.equal((await runReadingIntake('wake', event)).deliver, false);
  assert.deepEqual(JSON.parse(await readFile(eventPath + '.cancelled.json')), JSON.parse(JSON.stringify(cancelled.delivery)));
});

test('direct session creation requires a verified, intact single intake and owner', async t => {
  const { root, paths, input } = await fixture(t);
  await symlink(dependencyRoot, join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const origin = { sessionID: 'single', activationMessageID: 'start' };
  const params = { vaultRoot: root, origin, defaults: input.defaults, paper: { runId: 'solo', pdf: paths[0] } };
  const unbound = { repoRoot: root, runId: 'solo', ...input.defaults, scientificInput: { sources: [] }, sourceLanguage: 'en' };
  await assert.rejects(createReadingSession(unbound), /READING_INTAKE_REQUIRED/);
  const solo = await runReadingIntake('prepare-single', params);
  assert.equal((await runReadingIntake('prepare-single', params)).run_id, solo.run_id);
  await assert.rejects(createReadingSession({ ...unbound, intakeSessionID: origin.sessionID }), /READING_INTAKE_NOT_READY/);
  const request = { vaultRoot: root, runRoot: solo.run_root, sessionID: origin.sessionID };
  const marker = await readIntakeMarker(root, solo.run_root);
  await simulatePreparse(marker);
  const cli = join(CODE_ROOT, 'scripts/v3/reading-session-cli.mjs');
  const result = JSON.parse(execFileSync(process.execPath, [cli, 'resume', '--run-root', solo.run_root, '--session-id', origin.sessionID]));
  assert.equal(result.status, 'verified');
  const claim = await runReadingIntake('claim', request);
  await assert.rejects(createReadingSession({ ...claim, sciencePayloads: {} }), /READING_INTAKE_HANDOFF_CHANGED/);
  const file = join(solo.run_root, 'control/reading-intake.json');
  const { intake_profile, ...downgrade } = marker;
  await writeFile(file, JSON.stringify(downgrade));
  await assert.rejects(createReadingSession(claim), /READING_INTAKE_RECORD_INVALID/);
});
