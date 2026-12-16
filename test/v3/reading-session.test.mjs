import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { copyFile, cp, mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm, symlink, unlink } from 'node:fs/promises';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { inspectReadingFirstPublicationSource } from '../../scripts/v3/reading-first-runtime.mjs';
import * as readingRuntime from '../../scripts/v3/reading-first-runtime.mjs';
import { createOwnedArtifactBroker, commitOwnedArtifact, readOwnedArtifact } from '../../scripts/v3/owned-artifact-store.mjs';
import { readingFirstViewsFingerprint } from '../../scripts/v3/reading-first-editor.mjs';
import { buildReadingSessionTasks } from '../../scripts/v3/reading-session-tasks.mjs';
import { createReadingSession, resumeReadingSession, nextReadingAction as nextAction, recordReadingEvent, executeReadingExternalAction } from '../../scripts/v3/reading-session.mjs';
import { readReadingSessionExecution } from '../../scripts/v3/reading-session-cli.mjs';
import { originalLanguageFixture, originalLanguageFixtureViews, reviewedReadingFirstFixture, syntheticThresholdStages } from './helpers/reading-first-publication-source-fixtures.mjs';
import { applyReadingFirstFixture, readingFirstPublicationFixture } from './helpers/reading-first-publication-fixtures.mjs';
import { applyBilingualPublication } from '../../scripts/v3/phase22-publication.mjs';
import { publishReadingFirstCandidate } from '../../scripts/v3/reading-first-publish.mjs';
import { prepareReadingFirstPublication } from '../../scripts/v3/reading-first-publication.mjs';
import { readingFirstIndexFixture } from './helpers/reading-first-index-fixtures.mjs';
import { writeTranslationProgress } from '../../scripts/v3/reading-translation-progress.mjs';
import { createFrozenReading22, createFrozenReading23, createFrozenRevision11Reading24,
  createFixtureReadingV12, createPreIntakeFixtureReading, freezeLegacyIntake, freezeReadingRevision, freezeLegacyCompaction } from './helpers/frozen-configured-reading.mjs';
import { claimFixtureReading } from './helpers/preparse-fixture.mjs';
import { executeOpenCodeGoRole, OPENCODE_GO_ENDPOINT } from '../../scripts/v3/opencode-go-executor.mjs';
import { executeOpenCodeGoResultsTool, normalizeOpenCodeGoVisualAssignment } from '../../scripts/v3/opencode-go-results.mjs';
import { fixtureReviewDelivery, fixtureKnowledgeHandoff, fixtureRelatedOutcomes } from './helpers/review-delivery.mjs';
import { validateReadingRoleDraft } from '../../scripts/v3/reading-first-runtime.mjs';
import { runRoleTool } from '../../scripts/opencode-apa-plugin/roles-tools.mjs';
import { createRoles } from '../../scripts/opencode-apa-plugin/roles.mjs';
import { hostFixture } from '../../scripts/opencode-apa-plugin/test/host-fixture.mjs';
import { createBridge } from '../../scripts/opencode-apa-plugin/bridge.mjs';
import { collectRuntimeEvidence } from '../../scripts/opencode-apa-plugin/bridge-preflight.mjs';
import { deriveRoleScope } from '../../scripts/opencode-apa-plugin/roles-materials.mjs';
import { approveAndDrainReadingFirstPublicationQueue, drainReadingFirstPublicationQueue, prepareReadingFirstPublicationQueue } from '../../scripts/v3/reading-first-publication-queue.mjs';
import { readCommittedReadingFirstKnowledgeRegistry } from '../../scripts/v3/reading-first-knowledge-registry.mjs';
import { readRegisteredCommit } from '../../scripts/v3/phase22-active-version.mjs';

const fixtureInventory = [{ id: 'held-out-performance', sources: [{ source_id: 'paper', locator: { kind: 'pdf-page', page: 1 } }] }];
const fixtureEvidence = { result_modules: fixtureInventory, source_abstract: { status: 'reported', text: 'Synthetic abstract.', source: fixtureInventory[0].sources[0] } };
const createFixtureReading = async options => createReadingSession(await claimFixtureReading(options));
function fixtureResolvedIssues(packet) {
  return (packet.review_issue_refs ?? []).map(ref => ({
    review_receipt_fingerprint: ref.review_receipt_fingerprint, issue_id: ref.issue_id,
    evidence_location: ref.evidence_location, finding: ref.completion_condition, status: 'resolved', issue_ids: [],
    ...fixtureRelatedOutcomes(packet,ref),
    ...(ref.requirements?.length ? {requirement_outcomes:ref.requirements.map(row=>({
      requirement_id:row.requirement_id,status:'resolved',finding:row.completion_condition,evidence_location:ref.evidence_location,
      ...(packet.evidence_baseline ? (() => {
        const target=packet.review_read_targets.find(entry=>entry.issue_id===ref.issue_id
          && entry.review_receipt_fingerprint===ref.review_receipt_fingerprint && entry.requirement_ids.includes(row.requirement_id));
        return {target_id:target.target_id,content_fingerprint:target.content_ref.sha256};
      })() : {}),
    }))} : {}),
  }));
}
function fixtureCropFallbacks(packet) {
  const records = packet.review_crop_assignments?.map(scope => ({ ...scope,
    prior_review_evidence: 'The accepted review identified the affected comparison and its supplied figure.' }));
  return records?.length ? { review_crop_fallbacks: records } : {};
}
const continuationCapability = () => ({ status: 'detected', method: 'ContinueTask target prompt', scope: 'current-session',
  evidence: [{ source: 'tool-schema', reference: 'synthetic ContinueTask schema' }], limitations: [],
  continuation: { tool: 'ContinueTask', handle_argument: 'target', instruction_argument: 'prompt', same_context: true, original_host_accessible: true } });

test('new 2.4 science dispatch binds the actual original language and rejects early translation', async t => {
  const f = await configuredFixture(t, { systemTemp: true });
  const session = await createFixtureReading({ ...f.options, sourceLanguage: 'zh-CN' });
  const action = await nextAction(session);
  const instruction = await readFile(action.arguments.prompt, 'utf8');
  assert.match(instruction, /Original paper language: zh-CN/);
  assert.match(instruction, /Translation alone produces the other language/);
  const event = { action_id: action.action_id, observation: observe(action) };
  await recordReadingEvent(session, { ...event, kind: 'host_observation' });
  const native = join(f.root, 'runs', 'run', 'native', 'evidence.json');
  await mkdir(join(f.root, 'runs', 'run', 'native'), { recursive: true });
  await writeFile(native, JSON.stringify({ role: 'evidence', ...fixtureEvidence, abstract: { en: 'Early translation', 'zh-CN': '原文' } }));
  await assert.rejects(() => recordReadingEvent(session, { ...event, kind: 'result' }), { code: 'SCIENCE_CONTENT_INVALID' });
  await writeFile(native, JSON.stringify({ role: 'evidence', ...fixtureEvidence, abstract: { 'zh-CN': '原文' }, registered_match: { title: { en: 'Registered', 'zh-CN': '已登记' } } }));
  const receipt = await recordReadingEvent(session, { ...event, kind: 'result' });
  assert.equal(receipt.role, 'evidence');
});

// 2.2 accepts only host receipts whose raw text is captured in an absolute evidence file.
const receiptRoot = mkdtempSync(join(tmpdir(), 'apa-session-receipts-'));
after(() => rmSync(receiptRoot, { recursive: true, force: true }));
const withEvidence = observation => {
  const sha256 = createHash('sha256').update(observation.raw_result_text, 'utf8').digest('hex'), path = join(receiptRoot, sha256 + '.txt');
  writeFileSync(path, observation.raw_result_text);
  return { ...observation, evidence: { kind: 'raw', capture: 'direct', sha256, source_reference: path } };
};
const observe = (action, handle = 'host-' + action.action_id) => withEvidence({ action_id: action.action_id, run_id: action.run_id, input_fingerprint: action.input_fingerprint, port: action.port,
  ...(action.host_action === 'subagent' ? {parent_session_id:'ses_postrun'} : {}),
  tool_call: { name: action.host_action, arguments: action.arguments }, raw_result_text: JSON.stringify({ agent_id: handle }) });

async function configureNativeApiRoles(f, roles, { inheritedDefault = false } = {}) {
  const choice = { mode: 'host-api', provider: 'fixture-provider', model: 'model-a', reasoning_effort: 'high' };
  const modelVariant = 'fixture-provider/model-a-high';
  const path = join(f.root, 'config', 'apa.local.json');
  const config = JSON.parse(await readFile(path));
  if (inheritedDefault) {
    f.profile.dispatch.model_argument = null;
    f.profile.dispatch.effort_argument = null;
    config.host.dispatch = f.profile.dispatch;
    config.models.science = { mode: 'follow-main' };
    for (const role of Object.keys(config.models.roles)) config.models.roles[role] = { mode: 'follow-main' };
  }
  for (const role of roles) {
    const target = Object.hasOwn(config.models.roles, role) ? config.models.roles : config.models.overrides;
    target[role] = choice;
  }
  await writeFile(path, JSON.stringify(config));
  f.profile.role_model_routes = [{
    provider: choice.provider, model: choice.model, reasoning_effort: choice.reasoning_effort,
    arguments: inheritedDefault ? { role: modelVariant } : { model: modelVariant },
    proof: { source: 'registered-mapping', reference: 'fixture model mapping', revision: 'v1',
      ...(inheritedDefault ? { selector_argument: 'role' } : {}) },
    service: { reference: 'fixture catalog', credential: 'host-login' },
    result_model: { source: 'host-execution-metadata', reference: 'fixture tool metadata', path: ['host', 'inference_model'], value: modelVariant }
  }];
  f.profile.tool_requirements = { dispatch: { tool: f.profile.dispatch.tool, reference: 'fixture tool schema',
    required_arguments: ['description', 'prompt', ...(inheritedDefault ? [] : ['model'])] } };
  f.evidence.host_api = Object.fromEntries(roles.map(role => [role, { status: 'pass', source: 'tool-declaration', reference: 'fixture role tools',
    provider: choice.provider, model: choice.model, reasoning_effort: choice.reasoning_effort, capabilities: ['independent_context', 'file_read', 'owned_write',
      ...(role === 'results' ? ['visual_read', 'resource_process'] : []), ...(role === 'translation' ? ['translation_progress'] : [])] }]));
  f.options.hostApiAuthorization = { authorization_id: 'fixture-materials', roles, read_paths: f.options.scientificInput.sources.map(source => source.path) };
  return modelVariant;
}

test('native API Evidence observes real handles and keeps rejected, unknown and conflicting attempts on the original action', async t => {
  for (const routeCase of ['verified', 'unknown', 'conflict', 'rejected']) await t.test(routeCase, async t => {
    const f = await configuredFixture(t, { systemTemp: true });
    const modelVariant = await configureNativeApiRoles(f, ['evidence'], { inheritedDefault: routeCase === 'verified' });
    f.evidence.host_api.evidence.capabilities.push('visual_read');
    f.profile.capabilities = { task_continuation: continuationCapability() };
    f.profile.capabilities.task_continuation.continuation.requires_same_parent_session = true;
    f.evidence.current_host.session_id = 'source-parent';
    const session = await createFixtureReading(f.options);
    const action = await nextAction(session);
    assert.equal(action.action, 'dispatch', JSON.stringify(action));
    assert.equal(action.port, 'current-collaboration');
    assert.equal(action.host_action, f.profile.dispatch.tool);
    assert.equal(action.arguments[routeCase === 'verified' ? 'role' : 'model'], modelVariant);
    assert.equal(Object.hasOwn(action.arguments, 'effort'), false);
    const runRoot = join(f.root, 'runs', 'run');
    const statePath = join(runRoot, 'control', 'science-state.json');
    if (routeCase === 'unknown') {
      const { evidence, ...sameTask } = observe(action, 'real-host-task');
      await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation: {
        ...sameTask, status: 'outcome_unknown', raw_result_text: ''
      } });
      const pending = await nextAction(session);
      assert.equal(pending.action, 'reconcile');
      assert.equal(pending.action_id, action.action_id);
      assert.equal(JSON.parse(await readFile(statePath)).data.executionLedger.length, 1);
    }
    const host = routeCase === 'verified' ? { inference_model: modelVariant } : routeCase === 'conflict' ? { inference_model: 'other-provider/model' } : {};
    const observation = withEvidence({ ...observe(action), raw_result_text: JSON.stringify({ agent_id: 'real-host-task', host }),
      parent_session_id: 'source-parent', ...(routeCase === 'rejected' ? { status: 'rejected' } : {}) });
    const event = { kind: 'host_observation', action_id: action.action_id, observation };
    const checked = await recordReadingEvent(session, event);
    assert.equal(checked.model_identity, routeCase === 'rejected' ? 'unknown' : routeCase);
    assert.equal(checked.agent_id, 'real-host-task');
    const saved = JSON.parse(await readFile(statePath)).data;
    assert.equal(saved.executionLedger.length, 1);
    assert.equal(saved.executionLedger[0].status, 'observed');
    const stopped = await resumeReadingSession({ runRoot });
    const otherEvidence = { ...f.evidence, current_host: { ...f.evidence.current_host, session_id: 'other-parent' } };
    await recordReadingEvent(stopped, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: otherEvidence });
    if (routeCase === 'conflict' || routeCase === 'rejected') {
      const code = routeCase === 'conflict' ? 'HOST_ROLE_MODEL_IDENTITY_CONFLICT' : 'HOST_ROLE_DISPATCH_REJECTED';
      assert.equal((await nextAction(stopped)).code, code);
      await assert.rejects(() => recordReadingEvent(stopped, { ...event, kind: 'result' }), error => error.message === code);
    } else {
      const matching = await recordReadingEvent(stopped, { kind: 'continuation-intent', action_id: action.action_id,
        execution_id: 'moved-session', message: 'Finish the assigned original task.' });
      assert.equal(matching.code, 'HOST_CONTINUATION_PARENT_SESSION_MISMATCH');
      assert.equal(matching.original_parent_session_id, 'source-parent');
      assert.equal(JSON.parse(await readFile(statePath)).data.executionLedger.length, 1);
      if (routeCase === 'verified') {
        await recordReadingEvent(stopped, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
        await recordReadingEvent(stopped, { kind: 'continuation-intent', action_id: action.action_id,
          execution_id: 'reserved-session', message: 'Finish the assigned original task.' });
        await recordReadingEvent(stopped, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: otherEvidence });
        const held = await nextAction(stopped);
        assert.equal(held.code, 'HOST_CONTINUATION_PARENT_SESSION_MISMATCH');
        assert.equal(held.original_parent_session_id, 'source-parent');
        assert.equal(held.summary.budget.total_used, 1);
        await recordReadingEvent(stopped, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
        const continued = await nextAction(stopped);
        assert.equal(continued.kind, 'continuation');
        assert.equal(continued.host_handle, 'real-host-task');
        assert.equal(continued.summary.budget.total_used, 2);
        await recordReadingEvent(stopped, { kind: 'continuation-receipt', execution_id: continued.execution_id, observation: withEvidence({
          execution_id: continued.execution_id, action_id: continued.action_id, agent_id: continued.host_handle,
          tool_call: { name: continued.host_action, arguments: continued.arguments }, raw_result_text: 'continued', status: 'observed'
        }) });
      }
      await mkdir(join(runRoot, 'native'), { recursive: true });
      await writeFile(join(runRoot, 'native', 'evidence.json'), JSON.stringify({ role: 'evidence', ...fixtureEvidence }));
      assert.equal((await recordReadingEvent(stopped, { ...event, kind: 'result' })).role, 'evidence');
    }
  });
});

test('native API Evidence with assigned visual sources waits for matching tools without charging an execution', async t => {
  const f = await configuredFixture(t, { systemTemp: true });
  const modelVariant = await configureNativeApiRoles(f, ['evidence']);
  const session = await createFixtureReading(f.options);
  const blocked = await nextAction(session);
  assert.equal(blocked.kind, 'runtime-evidence');
  assert.match(blocked.preflight.reasons.join(' '), /visual_read/);
  assert.equal(blocked.summary.budget.total_used, 0);
  f.evidence.host_api.evidence.capabilities.push('visual_read');
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const action = await nextAction(session);
  assert.equal(action.action, 'dispatch');
  assert.equal(action.arguments.model, modelVariant);
  assert.equal(action.summary.budget.total_used, 1);
});

function syntheticOpenCodeGo(t, handler) {
  const credentialEnv = 'APA_SYNTHETIC_TOKEN';
  const prior = process.env[credentialEnv];
  process.env[credentialEnv] = ['oc', 'sk', 'fixture-token-12345678'].join('_');
  t.after(() => {
    if (prior === undefined) delete process.env[credentialEnv];
    else process.env[credentialEnv] = prior;
  });
  let count = 0;
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, OPENCODE_GO_ENDPOINT);
    const body = JSON.parse(options.body), index = ++count;
    const { name, args } = handler(body, index);
    return Response.json({ id: 'fixture-completion-' + index, model: body.model, choices: [{
      message: { role: 'assistant', content: null, tool_calls: [
        { id: 'fixture-call-' + index, type: 'function', function: { name, arguments: JSON.stringify(args) } }
      ] }, finish_reason: 'tool_calls',
    }] });
  });
}

const configuredSessionTemplate = async t => {
  const fixture = await reviewedReadingFirstFixture(t, {
    figurePath: 'Figures/run/figure.png', controlOptions: { presentationProfile: 'reading-editor-1.4' },
  });
  return { ...fixture, presentationCatalog: { ...fixture.presentationCatalog, source_pdf: 'Clippings/paper.pdf' } };
};

test('external Evidence uses the frozen route, assigned text and owned acceptance in a fresh CLI process', async t => {
  const f = await configuredFixture(t, { systemTemp: true });
  const runRoot = join(f.root, 'runs', 'run'), parseRoot = join(f.root, 'parse', 'run');
  await mkdir(parseRoot, { recursive: true });
  const inputPath = join(parseRoot, 'synthetic.md'), inputText = 'Synthetic assigned text with fixture measurement 54.';
  await writeFile(inputPath, inputText);
  const configPath = join(f.root, 'config', 'apa.local.json');
  const nativeConfigBytes = await readFile(configPath);
  const config = JSON.parse(nativeConfigBytes);
  const choice = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoning_effort: 'max', credential_env: 'APA_SYNTHETIC_TOKEN' };
  config.models.science = choice;
  config.models.overrides = Object.fromEntries(['methods', 'results', 'interpretation', 'scientific-reading', 'integration'].map(role => [role, config.models.roles['english-writer']]));
  await writeFile(configPath, JSON.stringify(config));
  const evidence = { ...f.evidence, external_api: { evidence: { status: 'pass', source: 'observed', reference: 'fixture capability evidence',
    provider: choice.provider, model: choice.model, reasoning_effort: choice.reasoning_effort, capabilities: ['independent_context', 'file_read', 'owned_write'] } } };
  const authorization = { authorization_id: 'fixture-owner-approval', roles: ['evidence'], max_tasks: 1, max_requests: 2, max_tokens: 4096 };
  const session = await createPreIntakeFixtureReading({ ...f.options, evidence, externalApiAuthorization: authorization,
    sciencePayloads: { evidence: { external_api_parser_files: ['synthetic.md'] } } });
  const action = await nextAction(session);
  assert.equal(action.port, 'opencode-go');
  assert.equal(action.host_action, 'apa.opencode-go.execute');
  assert.deepEqual(action.arguments.execution, authorization);
  assert.equal(action.arguments.reasoning_effort, 'max');
  assert.deepEqual(action.arguments.read_paths, [{ path: inputPath, sha256: 'sha256:' + createHash('sha256').update(inputText).digest('hex'), byte_length: Buffer.byteLength(inputText) }]);
  const { request } = JSON.parse(await readFile(join(runRoot, 'control', 'science-state.json'), 'utf8')).data.entries.evidence;
  assert.equal(request.packet.endpoint.value, OPENCODE_GO_ENDPOINT);
  let requests = 0;
  const expectedNative = { role: 'evidence', ...fixtureEvidence, source_excerpt: inputText };
  const returned = await executeOpenCodeGoRole({ runRoot, taskId: action.action_id, role: 'evidence',
    route: { model: choice.model, reasoning_effort: choice.reasoning_effort, external_api: { provider: choice.provider, credential_env: choice.credential_env } },
    instruction: request.instruction_file, readPaths: action.arguments.read_paths, outputPath: request.packet.host_action_scope.output_path,
    maxRequests: authorization.max_requests, maxTokens: authorization.max_tokens, env: { APA_SYNTHETIC_TOKEN: ['oc', 'sk', 'fixture-token-12345678'].join('_') },
    fetch: async (url, options) => {
      requests++;
      assert.equal(url, OPENCODE_GO_ENDPOINT);
      const body = JSON.parse(options.body);
      assert.equal(body.model, choice.model);
      assert.equal(body.reasoning_effort, 'max');
      assert.equal(body.max_tokens, 4096);
      if (requests === 2) assert.ok(body.messages.some(row => row.role === 'tool' && row.content.includes(inputText)));
      const call = requests === 1 ? { name: 'read_assigned_text', arguments: JSON.stringify({ path: inputPath }) }
        : { name: 'submit_owned_json', arguments: JSON.stringify({ json: JSON.stringify(expectedNative) }) };
      return new Response(JSON.stringify({ id: 'fixture-response-' + requests, model: choice.model,
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'fixture-tool-' + requests, type: 'function', function: call }] }, finish_reason: 'tool_calls' }] }), { status: 200 });
    } });
  assert.equal(returned.status, 'observed', JSON.stringify(returned));
  assert.equal(requests, 2);
  await writeFile(configPath, nativeConfigBytes);
  const runtimePath = join(runRoot, 'runtime-evidence.json');
  await writeFile(runtimePath, JSON.stringify({ kind: 'runtime-evidence', hostProfile: f.profile, evidence }));
  const cli = fileURLToPath(new URL('../../scripts/v3/reading-session-cli.mjs', import.meta.url));
  const executed = await promisify(execFile)(process.execPath, [cli, 'execute-external', '--run-root', runRoot, '--action-id', action.action_id,
    '--runtime-input', runtimePath], { env: { ...process.env, APA_SYNTHETIC_TOKEN: '' } });
  const accepted = JSON.parse(executed.stdout);
  assert.equal(accepted.status, 'observed');
  assert.equal(accepted.result.role, 'evidence');
  const owned = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: accepted.result.artifact_id });
  assert.deepEqual(JSON.parse(owned.bytes), expectedNative);
  const state = JSON.parse(await readFile(join(runRoot, 'control', 'science-state.json'), 'utf8')).data;
  assert.equal(state.entries.evidence.observation.observed_model, choice.model);
  assert.equal(state.executionLedger.length, 1);
  assert.equal(state.executionLedger[0].status, 'observed');
});

test('external Evidence and Methods inspect only their assigned source and return owned artifacts', async t => {
  const python = await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3',
    ['-c', 'import sys, fitz; print(sys.executable)']).catch(() => null);
  if (!python) return t.skip('synthetic image fixture requires Python and fitz');
  const f = await configuredFixture(t, { systemTemp: true });
  const runRoot = join(f.root, 'runs', 'run'), parseRoot = join(f.root, 'parse', 'run');
  await mkdir(parseRoot, { recursive: true });
  await writeFile(join(parseRoot, 'synthetic.md'), 'Synthetic source with an assigned PDF page.');
  const configPath = join(f.root, 'config', 'apa.local.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.parser.python = python.stdout.trim();
  const roles = ['evidence', 'methods'];
  const choice = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoning_effort: 'high',
    credential_env: 'APA_SYNTHETIC_TOKEN', capabilities: { efforts: ['high', 'max'], reasoning_supported: true, image_input: true } };
  for (const role of roles) config.models.overrides[role] = choice;
  await writeFile(configPath, JSON.stringify(config));
  const source = f.options.scientificInput.sources[0];
  await promisify(execFile)(config.parser.python, ['-c',
    'import sys, fitz; d=fitz.open(); p=d.new_page(width=100, height=100); p.insert_text((20, 30), "Synthetic panel"); d.save(sys.argv[1])',
    source.path]);
  const bytes = await readFile(source.path);
  source.sha256 = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  source.byte_length = bytes.length;
  f.evidence.results_tools.python.path = config.parser.python;
  f.evidence.external_api = Object.fromEntries(roles.map(role => [role, {
    status: 'pass', source: 'observed', reference: 'synthetic visual read', provider: choice.provider,
    model: choice.model, reasoning_effort: choice.reasoning_effort, capabilities: ['independent_context', 'file_read', 'owned_write', 'visual_read'],
  }]));
  const session = await createPreIntakeFixtureReading({ ...f.options,
    sciencePayloads: {
      evidence: { external_api_parser_files: ['synthetic.md'], external_api_visual_source_ids: [source.id] },
      methods: { external_api_visual_source_ids: [source.id] },
    },
    externalApiAuthorization: { authorization_id: 'visual-read-test', roles, max_tasks: 2, max_requests: 4, max_tokens: 4096 },
  });
  let activeRole;
  const transport = syntheticOpenCodeGo(t, (body, index) => {
    const step = (index - 1) % 4;
    const names = body.tools.map(entry => entry.function.name);
    const crop = { source_id: source.id, page: 1, rect: [10, 10, 90, 60] };
    assert.ok(names.includes('inspect_assigned_visual'));
    assert.ok(!names.includes('produce_results_resources') && !names.includes('finalize_results_resources'));
    if (step === 0) return { name: 'inspect_assigned_visual', args: { ...crop, source_id: 'not-assigned' } };
    if (step === 1) {
      assert.equal(JSON.parse(body.messages.at(-1).content).error, 'OPENCODE_GO_RESULTS_SOURCE_NOT_ASSIGNED');
      return { name: 'produce_results_resources', args: { ...crop, id: 'forbidden', filename: 'forbidden.png' } };
    }
    if (step === 2) {
      assert.equal(JSON.parse(body.messages.at(-1).content).error, 'OPENCODE_GO_TOOL_UNSUPPORTED');
      return { name: 'inspect_assigned_visual', args: crop };
    }
    assert.match(body.messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, /^data:image\/png;base64,/);
    return { name: 'submit_owned_json', args: { json: JSON.stringify({ role: activeRole, ...(activeRole === 'evidence' ? fixtureEvidence : {}) }) } };
  });
  for (const role of roles) {
    activeRole = role;
    const action = await nextReadingAction(session);
    assert.equal(action.role, role, JSON.stringify(action));
    assert.equal(action.port, 'opencode-go');
    const accepted = await executeReadingExternalAction(session, { actionId: action.action_id });
    assert.equal(accepted.status, 'observed', JSON.stringify(accepted));
    const owned = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: accepted.result.artifact_id });
    assert.deepEqual(JSON.parse(owned.bytes), { role, ...(role === 'evidence' ? fixtureEvidence : {}) });
  }
  assert.equal(transport.mock.callCount(), 8);
  assert.deepEqual(await readdir(join(runRoot, 'resources', 'results')), []);
});

for (const mode of ['explicit', 'text-only', 'empty IDs', 'omitted IDs', 'derived page', 'unknown locator'])
test(`external Results uses ${mode} for enrichment through the session`, async t => {
  const visual = mode !== 'text-only', derivative = ['derived page', 'unknown locator'].includes(mode);
  const python = await promisify(execFile)(process.platform === 'win32' ? 'python' : 'python3',
    ['-c', 'import sys, fitz; print(sys.executable)']).catch(() => null);
  if (!python) return t.skip('synthetic image fixture requires Python and fitz');
  const f = await configuredFixture(t, { systemTemp: true });
  const runRoot = join(f.root, 'runs', 'run');
  const configPath = join(f.root, 'config', 'apa.local.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  config.parser.python = python.stdout.trim();
  const choice = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoning_effort: 'high',
    credential_env: 'APA_SYNTHETIC_TOKEN', capabilities: { efforts: ['high', 'max'], reasoning_supported: true, image_input: true } };
  config.models.overrides.results = choice;
  await writeFile(configPath, JSON.stringify(config));
  const source = f.options.scientificInput.sources[0];
  await promisify(execFile)(config.parser.python, ['-c',
    'import sys, fitz; d=fitz.open(); p=d.new_page(width=100, height=100); p.insert_text((20, 30), "Synthetic panel"); d.new_page(width=100, height=100); d.save(sys.argv[1])',
    source.path]);
  const bytes = await readFile(source.path);
  source.sha256 = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  source.byte_length = bytes.length;
  f.evidence.results_tools.python.path = config.parser.python;
  f.evidence.external_api = { results: { status: 'pass', source: 'observed', reference: 'synthetic Results tool context',
    provider: choice.provider, model: choice.model, reasoning_effort: choice.reasoning_effort,
    capabilities: ['independent_context', 'file_read', 'owned_write', 'visual_read', 'resource_process'] } };
  const template = await reviewedReadingFirstFixture(t, { instructionProfile: 'configured-reading-2.4', figurePath: 'Figures/run/figure.png' });
  const derivativeId = 'figure-source-page';
  const ids = mode === 'explicit' ? [source.id] : derivative ? [derivativeId] : [];
  const page = 1;
  const enrichmentSources = [];
  if (derivative) {
    const snapshot = Buffer.from('Synthetic description of a bounded source.');
    const path = join(f.root, 'page-description.txt');
    await writeFile(path, snapshot);
    enrichmentSources.push({ id: derivativeId, path, kind: 'original_page', parent_source_id: source.id,
      locator: mode === 'derived page' ? `apa-source:${source.id}#page=${page}` : 'unknown printed page',
      sha256: 'sha256:' + createHash('sha256').update(snapshot).digest('hex'), byte_length: snapshot.length, scope: 'one page', version: '1' });
  }
  const gap = { id: 'figure-detail', question: 'What is the assigned detail?', impact: 'Changes interpretation.', severity: 'material',
    owner_role: 'results', source_kind: visual ? 'original_page' : 'unreported',
    ...(mode === 'omitted IDs' ? {} : { source_ids: ids }), target_sections: ['Study'] };
  const session = await createPreIntakeFixtureReading({ ...f.options,
    enrichmentPolicy: { sources: enrichmentSources, allow_targeted_methods: false },
    sciencePayloads: { results: { external_api_visual_source_ids: [source.id] } },
    externalApiAuthorization: { authorization_id: 'results-test', roles: ['results'], max_tasks: 2, max_requests: 4, max_tokens: 4096 },
  });
  for (const role of ['evidence', 'methods']) {
    const action = await nextReadingAction(session);
    assert.equal(action.role, role, JSON.stringify(action));
    const observation = observe(action), event = { action_id: action.action_id, observation };
    await recordReadingEvent(session, { kind: 'host_observation', ...event });
    await mkdir(join(runRoot, 'native'), { recursive: true });
    const extra = template.handoff.science.find(entry => entry.receipt.role === role)?.content;
    await writeFile(join(runRoot, 'native', role + '.json'), JSON.stringify({
      role, ...(role === 'evidence' ? fixtureEvidence : {}), ...(extra?.method_steps ? { method_steps: extra.method_steps } : {}),
    }));
    await recordReadingEvent(session, { kind: 'result', ...event });
  }
  const action = await nextReadingAction(session);
  assert.equal(action.role, 'results', JSON.stringify(action));
  assert.equal(action.port, 'opencode-go');
  const readState = async () => JSON.parse(await readFile(join(runRoot, 'control', 'science-state.json'), 'utf8')).data;
  const assignment = (await readState()).entries.results.request.packet.backend.configuration.external_results;
  assert.deepEqual(assignment.sources, [source]);
  assert.equal(assignment.python, config.parser.python);
  assert.equal(assignment.figures_dir, 'Figures/run/');
  const resultModules = template.handoff.science.find(entry => entry.receipt.role === 'results').content.result_modules;
  const transport = syntheticOpenCodeGo(t, (body, index) => {
    const crop = { source_id: source.id, page: 1, rect: [10, 10, 90, 60] };
    assert.equal(body.model, choice.model);
    if (index === 1) return { name: 'inspect_assigned_visual', args: crop };
    if (index === 2) {
      assert.match(body.messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, /^data:image\/png;base64,/);
      return { name: 'produce_results_resources', args: { ...crop, id: 'fig-one', filename: 'figure.png' } };
    }
    if (index === 3) return { name: 'finalize_results_resources', args: {} };
    if (index === 4) {
      const { resource_manifest } = JSON.parse(body.messages.at(-1).content);
      return { name: 'submit_owned_json', args: { json: JSON.stringify({ role: 'results', resource_manifest, result_modules: resultModules }) } };
    }
    const names = body.tools.map(entry => entry.function.name);
    assert.equal(names.includes('inspect_assigned_visual'), visual);
    assert.ok(!names.includes('produce_results_resources') && !names.includes('finalize_results_resources'));
    const assignedId = derivative ? derivativeId : source.id;
    if (visual && index === 5) return { name: 'inspect_assigned_visual', args: { ...crop, source_id: derivative ? source.id : 'not-assigned' } };
    if (visual && index === 6) {
      assert.equal(JSON.parse(body.messages.at(-1).content).error, 'OPENCODE_GO_RESULTS_SOURCE_NOT_ASSIGNED');
      return { name: 'inspect_assigned_visual', args: { ...crop, source_id: assignedId, page: derivative ? page + 1 : page } };
    }
    if (derivative && index === 7) {
      assert.equal(JSON.parse(body.messages.at(-1).content).error, 'OPENCODE_GO_RESULTS_PAGE_NOT_ASSIGNED');
      return { name: 'inspect_assigned_visual', args: { ...crop, source_id: assignedId, page } };
    }
    if (visual) assert.match(body.messages.at(-1).content.find(part => part.type === 'image_url').image_url.url, /^data:image\/png;base64,/);
    return { name: 'submit_owned_json', args: { json: JSON.stringify({ run_id: 'run', role: 'results', resolutions: [{
      gap_id: gap.id, classification: visual ? 'paper_fact' : 'background', status: visual ? 'recovered' : 'unreported',
      explanation: visual ? 'The panel provides the detail.' : 'The supplied materials do not report the detail.',
      consequence: 'This constrains interpretation.', target_sections: gap.target_sections, source_ids: visual ? [assignedId] : [],
    }] }) } };
  });
  const accepted = await executeReadingExternalAction(session, { actionId: action.action_id });
  assert.equal(accepted.status, 'observed', JSON.stringify(accepted));
  assert.equal(transport.mock.callCount(), 4);
  const state = await readState();
  const owned = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: accepted.result.artifact_id });
  const result = JSON.parse(owned.bytes);
  assert.equal(result.resource_manifest.path, assignment.owned_manifest_path);
  assert.deepEqual(result.resource_manifest, state.results_resources.resource_manifest);
  const resources = JSON.parse((await readOwnedArtifact({ artifactRoot: runRoot, artifactId: state.results_resources.receipt.artifact_id })).bytes).resources;
  assert.deepEqual(resources[0].parent, { path: source.path, sha256: source.sha256, byte_length: source.byte_length });
  assert.equal(resources[0].path, 'Figures/run/figure.png');
  for (const role of ['interpretation', 'scientific-reading', 'integration']) {
    const action = await nextReadingAction(session);
    assert.equal(action.role, role, JSON.stringify(action));
    const observation = observe(action), event = { action_id: action.action_id, observation };
    await recordReadingEvent(session, { kind: 'host_observation', ...event });
    const content = template.handoff.science.find(entry => entry.receipt.role === role)?.content;
    const presentation = { ...template.presentationCatalog, source_pdf: 'Clippings/paper.pdf',
      sources: [{ id: source.id, path: 'Clippings/paper.pdf', kind: 'main' }],
      visuals: template.presentationCatalog.visuals.map(item => ({ ...item, source_id: source.id, locator: { kind: 'pdf-page', page: 1 } })) };
    const input = role === 'integration' ? { ...content, presentation, important_gaps: [gap], visual_handoff: { resource_manifest: result.resource_manifest } } : content;
    await writeFile(join(runRoot, 'native', role + '.json'), JSON.stringify(originalLanguageFixture(input, 'en')));
    await recordReadingEvent(session, { kind: 'result', ...event });
  }
  if (mode === 'unknown locator') {
    await assert.rejects(() => nextReadingAction(session), { code: 'READING_FIRST_ENRICHMENT_VISUAL_LOCATOR_REQUIRED' });
    assert.equal(transport.mock.callCount(), 4);
    return;
  }
  const enrichment = await nextReadingAction(session);
  assert.equal(enrichment.summary.task.id, 'enrich-initial-results', JSON.stringify(enrichment));
  assert.equal(enrichment.port, 'opencode-go');
  const enriched = await executeReadingExternalAction(session, { actionId: enrichment.action_id });
  assert.equal(enriched.status, 'observed', JSON.stringify(enriched));
  assert.equal(transport.mock.callCount(), derivative ? 8 : visual ? 7 : 5);
  const enrichmentReceipt = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'reading-enrich-initial-results' });
  assert.equal(JSON.parse(enrichmentReceipt.bytes).resolutions[0].gap_id, gap.id);
  assert.equal((await nextReadingAction(session)).summary.task.id, 'en');
});

test('a page-limited visual assignment rejects all other physical pages', async t => {
  const runRoot = await mkdtemp(join(tmpdir(), 'apa-page-scope-'));
  t.after(() => rm(runRoot, { recursive: true, force: true }));
  const journalRoot = join(runRoot, '.opencode-go', 'task');
  await mkdir(journalRoot, { recursive: true });
  const assignment = normalizeOpenCodeGoVisualAssignment({ python: process.execPath,
    sources: [{ id: 'paper', path: join(runRoot, 'paper.pdf'), sha256: 'sha256:' + '1'.repeat(64), byte_length: 1, page: 2 }],
  });
  assert.throws(() => executeOpenCodeGoResultsTool({ assignment, journalRoot, runRoot, name: 'inspect_assigned_visual',
    args: { source_id: 'paper', page: 1 } }), { code: 'OPENCODE_GO_RESULTS_PAGE_NOT_ASSIGNED' });
});

// 2.2 Results register a resource manifest and Integration hands off the matching visuals.
async function scienceOutputs(f, catalog, runId = 'run', supplementPath) {
  const runRoot = join(f.root, f.runsDirectory ?? 'runs', runId), resourceRoot = join(runRoot, 'resources', 'results'), source = f.options.scientificInput.sources[0];
  await mkdir(resourceRoot, { recursive: true }); await mkdir(join(runRoot, 'native'), { recursive: true });
  const image = Buffer.from('synthetic figure'), imagePath = join(resourceRoot, 'figure.png'); await writeFile(imagePath, image);
  const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const presentation = catalog ? structuredClone(catalog) : { visuals: [] };
  presentation.sources = [{ id: source.id, path: relative(f.root, source.path).replaceAll('\\', '/'), kind: 'main' }];
  if (supplementPath) presentation.sources.push({ id: 'supplement', path: supplementPath, kind: 'supplementary' });
  presentation.visuals = presentation.visuals.map(visual => ({ ...visual, source_id: source.id, locator: { kind: 'pdf-page', page: 1 } }));
  const rows = presentation.visuals.map(visual => ({ id: visual.id, path: visual.path, source_id: source.id, source_path: imagePath, sha256: sha(image), byte_length: image.length, parent: source, locator: visual.locator }));
  const manifest = Buffer.from(JSON.stringify({ version: 'reading-resources-1.0', resources: rows }));
  await writeFile(join(runRoot, 'native', 'results-resources.json'), manifest);
  const ref = { path: join(runRoot, 'science', 'results-resources.json'), resources_root: resourceRoot, sha256: sha(manifest), byte_length: manifest.length };
  return (role, extra = {}) => ({ role, text: 'synthetic', ...(role === 'evidence' ? fixtureEvidence : {}), ...(role === 'results' ? { resource_manifest: ref } : role === 'integration' ? { presentation, visual_handoff: { resource_manifest: ref } } : {}), ...extra });
}

for (const instructionProfile of ['configured-reading-2.2', 'configured-reading-2.3'])
test(instructionProfile + ' continuation is budgeted before dispatch, emitted once and reconciled after recovery', async t => {
  const f = await configuredFixture(t);
  f.profile.capabilities = { task_continuation: continuationCapability() };
  let session = await (instructionProfile === 'configured-reading-2.2' ? createFrozenReading22 : createFrozenReading23)({ ...f.options, instructionProfile });
  const first = await nextAction(session);
  await recordReadingEvent(session, { kind: 'host_observation', action_id: first.action_id, observation: observe(first, 'original-task') });
  const intent = { kind: 'continuation-intent', action_id: first.action_id, execution_id: 'continue-1', message: 'Finish the original evidence output.' };
  assert.deepEqual(await recordReadingEvent(session, intent), await recordReadingEvent(session, intent));
  const continuation = await nextAction(session);
  assert.equal(continuation.kind, 'continuation');
  assert.equal(continuation.host_action, 'ContinueTask');
  assert.equal(continuation.arguments.target, 'original-task');
  assert.equal(continuation.summary.budget.total_used, 2);
  assert.equal(continuation.summary.budget.continuations, 1);
  assert.equal((await nextAction(session)).action, 'reconcile');
  session = await resumeReadingSession({ runRoot: join(f.root, 'runs', 'run') });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  assert.equal((await nextAction(session)).action, 'reconcile');
  const receipt = { kind: 'continuation-receipt', execution_id: 'continue-1', observation: withEvidence({ execution_id: 'continue-1', action_id: continuation.action_id,
    agent_id: 'original-task', tool_call: { name: continuation.host_action, arguments: continuation.arguments }, raw_result_text: 'continued', status: 'observed' }) };
  assert.deepEqual(await recordReadingEvent(session, receipt), await recordReadingEvent(session, receipt));
  assert.equal((await nextAction(session)).action, 'wait');
  assert.equal((await nextAction(session)).summary.budget.total_used, 2);
  await assert.rejects(() => recordReadingEvent(session, { ...receipt, observation: { ...receipt.observation, agent_id: 'different' } }));
});

test('unsupported continuation spends no budget and retired bindings are refused', async t => {
  const f = await configuredFixture(t), session = await createFixtureReading(f.options);
  const first = await nextAction(session);
  await recordReadingEvent(session, { kind: 'host_observation', action_id: first.action_id, observation: observe(first, 'original-task') });
  const result = await recordReadingEvent(session, { kind: 'continuation-intent', action_id: first.action_id, execution_id: 'continue-1', message: 'Continue.' });
  assert.equal(result.action, 'provide-input');
  assert.equal(result.code, 'HOST_CONTINUATION_UNKNOWN');
  assert.equal((await nextAction(session)).summary.budget.occupied, 1);
  const old = await configuredFixture(t);
  for (const instructionProfile of ['configured-reading-2.0', 'configured-reading-2.1', 'configured-reading-2.2', 'configured-reading-2.3']) await assert.rejects(() => createReadingSession({ ...old.options, instructionProfile }), /READING_BINDING_RETIRED/);
});

for (const { instructionProfile, retries } of [
  { instructionProfile: 'configured-reading-2.2', retries: 1 },
  { instructionProfile: 'configured-reading-2.2', retries: 2 },
  { instructionProfile: 'configured-reading-2.3', retries: 1 },
]) test(instructionProfile + ' translation continuation preserves completed fragments and projects '+retries+' observed calls',async t=>{
  const f = await configuredFixture(t), template = await configuredSessionTemplate(t);
  f.profile.capabilities = { task_continuation: continuationCapability() };
  const methodsFirst = instructionProfile === 'configured-reading-2.3';
  const supplementPath = methodsFirst ? 'Clippings/补充 材料 (附录).pdf' : undefined;
  const source = { source_id: 'paper', locator: { kind: 'pdf-page', page: 1 } };
  const methodSteps = [
    { step_id: 'design-step', purpose: 'Select a screening threshold.',
      input: 'Validation scores and reference labels.', operation: 'Choose a threshold in each fold and average the results.',
      key_choices: ['Fix the target specificity before studying test scores.'], output: 'One fixed threshold.',
      next_use: 'Apply the threshold on held-out scores.', sources: [source] },
    { step_id: 'external-validation', purpose: 'Test the fixed rule on different data.',
      input: 'The fixed threshold, held-out scores and reference labels.',
      operation: 'Apply the fixed threshold and compare predictions with the reference labels.',
      key_choices: ['Leave the cutoff unchanged.'], output: 'Test specificity.',
      next_use: 'Compare test specificity with the validation target.', sources: [source] },
  ];
  if (methodsFirst) {
    const supplement = Buffer.from('%PDF-1.7 synthetic supplement');
    const path = join(f.root, supplementPath);
    await writeFile(path, supplement);
    f.options.scientificInput.sources.push({ id: 'supplement', path,
      sha256: 'sha256:' + createHash('sha256').update(supplement).digest('hex'), byte_length: supplement.length });
    const { map, modules } = template.presentationCatalog;
    const external = { id: 'external-test', label: { en: 'External validation', 'zh-CN': '外部验证' } };
    map.steps[0].section_id = 'methods';
    map.steps.push({ id: 'external-validation', section_id: external.id, label: external.label });
    map.step_links = [{ from_step_id: 'design-step', to_step_id: 'external-validation',
      label: { en: 'Fixed screening threshold', 'zh-CN': '固定筛查阈值' } }];
    map.relations = [{ step_id: 'external-validation', finding_id: 'main-finding' }];
    template.presentationCatalog.sections = [...modules, external];
    for (const view of template.views) {
      const en = view.language === 'en', at = view.sections.findIndex(section => section.id === 'methods');
      view.sections[at].heading = en ? 'Threshold selection' : '筛查阈值选择';
      view.sections[at].paragraphs = [en
        ? 'Choose the threshold for the target specificity in each validation fold and average the thresholds.'
        : '在每个验证折中选择达到目标特异度的阈值，再对这些阈值取平均。'];
      view.sections.splice(at + 1, 0, { id: external.id, module_id: 'methods', heading: external.label[view.language],
        paragraphs: [en ? 'Apply the fixed threshold to held-out scores and assess specificity against reference labels. [Supplement](apa-source:supplement#page=2).'
          : '将固定阈值用于留出的评分，并对照参考标签计算特异度。见[补充材料](apa-source:supplement#page=2)。'] });
    }
  }
  const create = methodsFirst ? createFrozenReading23 : createFrozenReading22;
  let session = await create({ ...f.options, instructionProfile, maxTotalCalls: 14 });
  const runRoot = join(f.root, 'runs', 'run'), content = await scienceOutputs(f, template.presentationCatalog, 'run', supplementPath);
  const accept = async (action, path, value) => {
    const observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', path + '.json'), JSON.stringify(value));
    return recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  };
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session);
    await accept(action, action.role, content(action.role, methodsFirst && action.role === 'integration' ? { method_steps: methodSteps } : {}));
  }
  const writer = await nextReadingAction(session);
  if (methodsFirst) {
    const instruction = await readFile(writer.arguments.prompt, 'utf8');
    const packet = JSON.parse(instruction.split('\n\n').at(-1));
    assert.deepEqual(packet.handoff.science.find(row => row.receipt.role === 'integration').content.method_steps, methodSteps);
  }
  await accept(writer, 'en', template.views[0]);
  const translation = await nextReadingAction(session), original = observe(translation);
  await recordReadingEvent(session, { kind: 'host_observation', action_id: translation.action_id, observation: original });
  const science = JSON.parse(await readFile(join(runRoot, 'control', 'science-state.json'), 'utf8'));
  const task = science.data.prepared.runControl.reading_first_binding.task_bindings['zh-CN'];
  const instruction = await readFile(join(runRoot, task.instruction_path), 'utf8');
  const packet = JSON.parse(instruction.split('\n\n').at(-1));
  assert.ok(packet.source_view_ref.path.endsWith('.json'));
  assert.equal(packet.source_view, undefined);
  assert.equal(packet.translation_context, undefined);
  assert.doesNotMatch(instruction, new RegExp(template.views[0].sections[0].paragraphs[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const partial = { ...structuredClone(template.views[1]), sections: structuredClone(template.views[1].sections.slice(0, 1)), knowledge_content: [] };
  await writeFile(join(runRoot, task.native_path), JSON.stringify(partial));
  const baseline = writeTranslationProgress({ artifactRoot: runRoot, task, runId: 'run', sourceView: template.views[0], nativeOutput: partial });
  const intent = { kind: 'continuation-intent', action_id: translation.action_id, execution_id: 'translate-rest', message: 'Complete the original translation.' };
  await recordReadingEvent(session, intent);
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const continuation = await nextReadingAction(session);
  const scope = JSON.parse(continuation.arguments.prompt.split('\n').at(-1));
  assert.deepEqual(scope.remaining_sections, baseline.remaining_sections);
  assert.deepEqual(scope.remaining_knowledge, baseline.remaining_knowledge);
  assert.ok(!scope.remaining_sections.includes(partial.sections[0].id));
  assert.equal(continuation.summary.budget.total_used, 9);
  const receipt = { kind: 'continuation-receipt', execution_id: 'translate-rest', observation: withEvidence({ execution_id: 'translate-rest', action_id: continuation.action_id,
    agent_id: continuation.host_handle, tool_call: { name: continuation.host_action, arguments: continuation.arguments }, raw_result_text: 'finished', status: 'observed' }) };
  const changed = structuredClone(partial); changed.sections[0].paragraphs[0] += ' changed';
  await writeFile(join(runRoot, task.native_path), JSON.stringify(changed));
  await assert.rejects(() => recordReadingEvent(session, receipt), /READING_TRANSLATION_PROGRESS_RECONCILE/);
  const nextPartial={...partial,sections:structuredClone(template.views[1].sections.slice(0,2))};
  const firstResult=retries===1 ? template.views[1] : nextPartial;
  await writeFile(join(runRoot,task.native_path),JSON.stringify(firstResult));
  writeTranslationProgress({artifactRoot:runRoot,task,runId:'run',sourceView:template.views[0],nativeOutput:firstResult});
  await recordReadingEvent(session,receipt);
  if (retries===2) {
    await recordReadingEvent(session,{...intent,execution_id:'translate-finish'});
    const second=await nextReadingAction(session);
    await writeFile(join(runRoot,task.native_path),JSON.stringify(template.views[1]));
    writeTranslationProgress({artifactRoot:runRoot,task,runId:'run',sourceView:template.views[0],nativeOutput:template.views[1]});
    await recordReadingEvent(session,{kind:'continuation-receipt',execution_id:'translate-finish',observation:withEvidence({
      execution_id:'translate-finish',action_id:second.action_id,agent_id:second.host_handle,
      tool_call:{name:second.host_action,arguments:second.arguments},raw_result_text:'finished',status:'observed',
    })});
  }
  await recordReadingEvent(session,{kind:'result',action_id:translation.action_id,observation:original});
  if (methodsFirst) {
    const editor = await nextReadingAction(session);
    assert.equal(editor.summary.task.id, 'presentation', JSON.stringify(editor));
    assert.equal(editor.summary.budget.continuations, retries);
    const edited = structuredClone(template.editor);
    edited.schema_version = 'reading-editor-1.5';
    edited.views_fingerprint = readingFirstViewsFingerprint(template.views);
    edited.argument.stage_map = syntheticThresholdStages(edited.argument, template.presentationCatalog.map);
    const editorInstruction = await readFile(editor.arguments.prompt, 'utf8');
    assert.equal(JSON.parse(editorInstruction.split('\n\n').at(-1)).staged_research_map, true);
    for (const [language, view] of Object.entries(edited.languages)) {
      view.methods = [
        { id: 'threshold', title: language === 'en' ? 'Threshold selection' : '筛查阈值选择',
          explanation: language === 'en' ? 'A threshold converts a score to a binary decision.' : '阈值把连续评分转换为二元判定。',
          application: language === 'en' ? 'Pick a fixed threshold from the validation folds.' : '在验证折中确定固定阈值。',
          section_ids: ['methods'], knowledge_ids: ['method'] },
        { id: 'external-validation', title: language === 'en' ? 'External validation' : '外部验证',
          explanation: language === 'en' ? 'An independent cohort tests how a fixed rule transfers.' : '独立队列检验既定判定规则在另一组人群中的表现。',
          application: language === 'en' ? 'Measure specificity at the fixed threshold.' : '测量固定阈值下的特异度。',
          section_ids: ['external-test'] },
      ];
    }
    await accept(editor, 'presentation', edited);
    await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
    const review = structuredClone(template.review);
    review.key_nodes.push({ kind: 'method_application', status: 'checked', location: 'methods',
      finding: 'The validation-fold thresholds are averaged, then applied to held-out scores to measure test specificity.',
      step_ids: methodSteps.map(step => step.step_id), section_ids: ['methods', 'external-test'], source_refs: [source] });
    await accept(await nextReadingAction(session), 'review', review);
    const done = await nextReadingAction(session);
    assert.equal(done.status, 'reading_complete');
    const inspected = await inspectReadingFirstPublicationSource(done.publication_source);
    const originalResources = inspected.presentation.sources.map(({ id, path }) => {
      const { path: source_path, sha256, byte_length } = f.options.scientificInput.sources.find(row => row.id === id);
      return { path, source_path, sha256, byte_length };
    });
    const prepared = await prepareReadingFirstPublication({ source: done.publication_source, vaultRoot: f.root,
      evidenceMode: 'synthetic', resources: [
        ...originalResources,
        ...inspected.results_resource_manifest.resources.map(({ path, source_path, sha256, byte_length }) => ({ path, source_path, sha256, byte_length })),
      ] });
    assert.equal(prepared.status, 'dry_run');
    assert.equal(prepared.business_writes, 0);
    assert.deepEqual(prepared.plan.read_dependencies.filter(row => /\.pdf$/i.test(row.path)).map(row => row.path).sort(),
      [inspected.presentation.source_pdf, supplementPath].sort());
    assert.ok(prepared.plan.inventory.every(row => !/\.pdf$/i.test(row.path)));
    const { output_root: candidateRoot, status: candidateStatus } = await recordReadingEvent(session, { kind: 'inspect-candidate' });
    assert.equal(candidateStatus, 'passed');
    for (const note of inspected.candidate.notes) {
      const sourceLinks = await readFile(join(candidateRoot, note.path), 'utf8');
      assert.ok(sourceLinks.includes('[[' + inspected.presentation.source_pdf + '|'));
      assert.ok(sourceLinks.includes('[[' + supplementPath + '#page=2|'));
      assert.match(note.content, /\.pdf#page=2\)/);
      assert.doesNotMatch(note.content, /\[\[Clippings\//);
    }
    const canvases = inspected.candidate.generated_assets.filter(asset => asset.path.endsWith('.canvas'));
    assert.equal(canvases.length, 2);
    assert.match(canvases.find(asset => asset.language === 'en').content, /Carry the fixed threshold/);
    assert.match(canvases.find(asset => asset.language === 'zh-CN').content, /将固定阈值带入留出队列/);
    for (const file of ['scripts/v3/research-map-stages.mjs', 'Templates/apa-v3/研究导图模板.canvas']) {
      assert.ok(inspected.recipe.execution_runtime.files.some(row => row.path === file), file);
      assert.ok(inspected.tool_bindings.some(row => row.path.replaceAll('\\', '/').endsWith('/' + file)), file);
    }
    const restored = await readingRuntime.restoreReadingFirstPublicationSource(inspected.recipe);
    const rebuilt = await inspectReadingFirstPublicationSource(restored);
    assert.deepEqual(rebuilt.candidate.generated_assets, inspected.candidate.generated_assets);
    assert.equal(inspected.recipe.checkpoint.state.executionLedger.filter(row => row.kind === 'continuation').length, retries);
    return;
  }
  await accept(await nextReadingAction(session),'presentation',template.editor);
  await recordReadingEvent(session,{kind:'render-assets',renderOptions:{}});
  const issue={severity:'material',kind:'scientific_limitation',detail:'Clarify findings.',repair_owner:'writer',
    affected_languages:['en','zh-CN'],repair_scope:{status:'located',section_ids:['findings'],knowledge_ids:[],visual_ids:[],editor_fields:[]}};
  await accept(await nextReadingAction(session),'review',{...template.review,issues:[issue]});
  const plan=(await nextReadingAction(session)).continuation;
  assert.equal(plan.required_additional_calls,retries);
  assert.equal(plan.translation_allowance,retries);
  assert.equal(plan.recommended_additional_calls,2*retries);
});

async function startSyntheticDrafting(t, { currentRevision = false, codex = false, opencodeFixture = false, instructionProfile, useDefaultProfile = false, revision11 = false, frozenSourceConflict = false, truncatedPaperId = false, externalWriter = false, externalTranslation = false, nativeApiRoles, sourceLanguage = 'en', sessionOptions = {}, prepareTemplate, prepareVault, retainedSource, evalRetention, reuseRoot, sourceName } = {}) {
  const f = await configuredFixture(t, { systemTemp: true, codex, retainedSource, evalRetention, reuseRoot, sourceName });
  const runId = sessionOptions.runId ?? f.options.runId;
  f.options.scientificInput.identity.run_id = runId;
  const runRoot = join(f.root, f.runsDirectory, runId);
  if (prepareVault) await prepareVault(f.root);
  if (opencodeFixture) await configurePostrunHost(t,f,runId);
  const modelVariant = nativeApiRoles ? await configureNativeApiRoles(f, nativeApiRoles) : undefined;
  const choice = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoning_effort: 'high', credential_env: 'APA_SYNTHETIC_TOKEN' };
  if (externalWriter || externalTranslation) {
    const role = externalWriter ? 'english-writer' : 'translation';
    const path = join(f.root, 'config', 'apa.local.json');
    const config = JSON.parse(await readFile(path, 'utf8'));
    config.models.roles[role] = choice;
    await writeFile(path, JSON.stringify(config));
    f.evidence.external_api = { [role]: { status: 'pass', source: 'observed', reference: 'fixture capability evidence',
      provider: choice.provider, model: choice.model, reasoning_effort: choice.reasoning_effort,
      capabilities: ['independent_context', 'file_read', 'owned_write', ...(externalTranslation ? ['translation_progress'] : [])] } };
    f.options.externalApiAuthorization = { authorization_id: role + '-test', roles: [role], max_tasks: 1, max_requests: 2, max_tokens: 4096 };
  }
  const contentComplete = useDefaultProfile || instructionProfile === 'configured-reading-2.4';
  const template = contentComplete
    ? await reviewedReadingFirstFixture(t, { instructionProfile: 'configured-reading-2.4', figurePath: `Figures/${runId}/figure.png` }) : await configuredSessionTemplate(t);
  const scienceOverrides = prepareTemplate?.(template, f.options.scientificInput.sources);
  const capability = continuationCapability();
  if (codex) Object.assign(capability.continuation, { tool: 'collaboration.followup_task', instruction_argument: 'message' });
  if (!opencodeFixture) f.profile.capabilities = { task_continuation: capability };
  if (truncatedPaperId) {
    f.options.scientificInput.identity.paper_id = 'pap_' + f.options.scientificInput.sources[0].sha256.slice(7, 37);
  }
  const create = frozenSourceConflict ? async options => {
    const checkout = join(options.repoRoot,'frozen-source-conflict');
    const codeRoot = fileURLToPath(new URL('../../',import.meta.url));
    for (const path of ['scripts','Schema','prompts','docs/apa-v3','Templates/apa-v3','package.json']) {
      await cp(join(codeRoot,path),join(checkout,path),{recursive:true});
    }
    await freezeReadingRevision(checkout, 'reading-revision-1.2');
    await freezeLegacyCompaction(checkout, 'boundary-reminders-3.0');
    const runtime = join(checkout,'scripts/v3/reading-first-runtime.mjs');
    const original = await readFile(runtime,'utf8');
    const previous = original.replace('if (checkTargets) {','if (false) {')
      .replace('!recoverableSourceConflict(state,record,error.details)','true');
    assert.notEqual(previous,original);
    await writeFile(runtime,previous);
    return createReadingSession(await claimFixtureReading(options,{checkout}));
  } : revision11 ? createFrozenRevision11Reading24 : !contentComplete ? createFrozenReading22
    : truncatedPaperId ? createPreIntakeFixtureReading : currentRevision ? createFixtureReading : createFixtureReadingV12;
  const session = await create(contentComplete
    ? { ...f.options, ...sessionOptions, sourceLanguage, ...(instructionProfile ? { instructionProfile } : {}) } : f.options);
  if (contentComplete) {
    template.views = originalLanguageFixtureViews(template.views, template.presentationCatalog, sourceLanguage);
    template.editor.views_fingerprint = readingFirstViewsFingerprint(template.views);
  }
  const content = await scienceOutputs(f, {
    ...(contentComplete ? originalLanguageFixture(template.presentationCatalog, sourceLanguage) : template.presentationCatalog), source_pdf: 'Clippings/' + basename(f.options.scientificInput.sources[0].path),
  }, runId);
  const resultEvent = (action, observation = observe(action)) => ({ kind: 'result', action_id: action.action_id, observation });
  const accept = async (currentSession, action, path, value) => {
    assert.equal(action.action, 'dispatch', JSON.stringify({ path, action }));
    const event = resultEvent(action);
    await recordReadingEvent(currentSession, { ...event, kind: 'host_observation' });
    await writeFile(join(runRoot, 'native', path + '.json'), JSON.stringify(value));
    return recordReadingEvent(currentSession, event);
  };
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session);
    const upstream = template.handoff.science.find(row => row.receipt.role === action.role)?.content;
    const extra = contentComplete ? {
      ...(upstream?.result_modules ? { result_modules: upstream.result_modules } : {}),
      ...(upstream?.method_steps ? { method_steps: upstream.method_steps } : {}),
      ...scienceOverrides?.[action.role],
    } : {};
    const science = content(action.role, extra);
    if (currentRevision && action.role==='integration') science.knowledge_handoff=fixtureKnowledgeHandoff(science.presentation);
    await accept(session, action, action.role, science);
  }
  const writer = await nextReadingAction(session);
  if (externalWriter) {
    assert.equal(writer.port, 'opencode-go');
    const path = writer.arguments.message, instructionBytes = await readFile(path);
    const get = name => ({ name, arguments: '' });
    const requestedFiles = writer.arguments.read_paths;
    const resultsFile = requestedFiles.find(row => row.path.endsWith('results.json'));
    const interpretationFile = requestedFiles.find(row => row.path.endsWith('interpretation.json'));
    assert.ok(resultsFile?.sha256);
    assert.ok(interpretationFile?.sha256);
    let calls = 0;
    const outputPath = join(runRoot, 'native', 'en.json');
    const returned = await executeOpenCodeGoRole({ runRoot, taskId: writer.action_id, role: 'english-writer',
      route: { model: choice.model, reasoning_effort: choice.reasoning_effort, external_api: { provider: choice.provider, credential_env: choice.credential_env } },
      instruction: { path, sha256: 'sha256:' + createHash('sha256').update(instructionBytes).digest('hex'), byte_length: instructionBytes.length },
      readPaths: requestedFiles, outputPath, maxRequests: 2, maxTokens: 4096, env: { APA_SYNTHETIC_TOKEN: ['oc', 'sk', 'fixture-token-12345678'].join('_') },
      fetch: async (_url, options) => {
        const body = JSON.parse(options.body);
        if (++calls === 2) assert.ok(body.messages.some(row => row.role === 'tool' && row.content.includes('result_modules')));
        const functionCall = calls === 1 ? { ...get('read_assigned_text'), arguments: JSON.stringify({ path: resultsFile.path }) }
          : { ...get('submit_owned_json'), arguments: JSON.stringify({ json: JSON.stringify(template.views[0]) }) };
        return new Response(JSON.stringify({ id: 'fixture-writer-' + calls, model: choice.model, choices: [{
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'fixture-call-' + calls, type: 'function', function: functionCall }] },
          finish_reason: 'tool_calls',
        }] }), { status: 200 });
      } });
    assert.equal(returned.status, 'observed', JSON.stringify(returned));
    const accepted = await executeReadingExternalAction(session, { actionId: writer.action_id });
    assert.equal(accepted.status, 'observed');
    assert.deepEqual(JSON.parse((await readOwnedArtifact({ artifactRoot: runRoot, artifactId: accepted.result.receipt.artifact_id })).bytes), template.views[0]);
  } else await accept(session, writer, sourceLanguage, template.views.find(view => view.language === sourceLanguage));
  return { f, template, session, runRoot, accept, resultEvent, modelVariant };
}

for (const flawed of [true, false]) test('2.4 conclusion check ' + (flawed ? 'routes overstated claims and misassigned mechanism actions to the source Writer' : 'accepts a properly bounded summary with the correct mechanism direction'), async t => {
  // Synthetic analogues of the Jones claim-strength and Shi mechanism-direction cases.
  const source = { source_id: 'paper', locator: { kind: 'pdf-page', page: 1 } };
  const observation = (statement, direction) => ({ statement, direction, attribution: 'author_report', sources: [source] });
  const explanation = statement => ({ statement, attribution: 'analyst_interpretation', sources: [source] });
  const supported = [
    'In this experiment, the two-by-two design supports joint sufficiency.',
    'Lactylated GDH1 increased α-KG production, and ALKBH5 used α-KG in the next reaction.',
  ];
  const errors = [
    'The two-by-two design is the only way to establish joint sufficiency.',
    'The lactylated enzyme GDH1 consumed α-KG in the downstream reaction.',
  ];
  const bounded = {
    en: ['The two-by-two comparison is one way to test joint sufficiency in this experiment.', supported[1]],
    'zh-CN': ['在本实验中，析因比较是检验联合充分性的一种方法。', '乳酰化的 GDH1 增加 α-KG 的产量，ALKBH5 在后续反应中利用 α-KG。'],
  };
  const finalFindings = { en: supported, 'zh-CN': ['在本实验中，析因设计支持联合充分性。', bounded['zh-CN'][1]] };
  const initialSummary = flawed ? { en: errors, 'zh-CN': ['析因设计是确立联合充分性的唯一方法。', '乳酰化的 GDH1 在下游反应中消耗 α-KG。'] } : bounded;
  const makeModule = (id, statement, direction, interpretation) => ({
    id, title: id, question: 'What inference does the comparison support?', sources: [source],
    comparisons: [{ objects: [id], conditions: ['Under the tested conditions'], observations: [observation(statement, direction)] }],
    explanations: [explanation(interpretation)],
  });
  const modules = [
    makeModule('joint-sufficiency', supported[0], 'Joint stimulus produced the effect.', bounded.en[0]),
    makeModule('enzyme-direction', supported[1], 'GDH1 increases production; ALKBH5 uses α-KG.', bounded.en[1]),
  ];
  const decision = { module_id: modules[0].id, competing_claims: [errors[0], bounded.en[0]], decision: bounded.en[0], sources: [source] };
  const expectedSections = ['findings', 'discussion'];
  const { session, template, accept, runRoot } = await startSyntheticDrafting(t, {
    useDefaultProfile: true,
    prepareTemplate: template => {
      for (const view of template.views) {
        view.sections.find(section => section.id === 'findings').paragraphs = finalFindings[view.language];
        view.sections.find(section => section.id === 'discussion').paragraphs = initialSummary[view.language];
      }
      return {
        evidence: { result_modules: modules },
        results: { result_modules: modules.map(module => ({ ...module, explanations: [] })) },
        interpretation: { result_modules: modules },
        integration: { result_modules: modules.map(module => ({ ...module, section_ids: expectedSections,
          upstream_refs: ['results', 'interpretation'].map(role => ({ role, module_id: module.id })) })), integration_decisions: [decision] },
      };
    },
  });
  const readingAction = async () => {
    const action = await nextReadingAction(session);
    const instruction = await readFile(action.arguments.prompt, 'utf8');
    return { action, instruction, packet: JSON.parse(instruction.split('\n\n').at(-1)) };
  };
  await accept(session, (await readingAction()).action, 'zh-CN', template.views[1]);
  await accept(session, (await readingAction()).action, 'presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const overall = await readingAction();
  assert.equal(overall.packet.review_scope, 'overall');
  assert.deepEqual(overall.packet.handoff.required_science.map(item => item.role), ['results', 'interpretation']);
  for (const item of overall.packet.handoff.required_science) {
    const owned = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: item.role });
    assert.deepEqual(item.receipt, owned.receipt);
    assert.deepEqual(item.modules, JSON.parse(owned.bytes).result_modules);
    assert.deepEqual(item.modules.flatMap(module => module.sources), [source, source]);
  }
  const integration = overall.packet.handoff.science[0].content;
  assert.deepEqual(integration.integration_decisions, [decision]);
  assert.deepEqual(integration.result_modules.map(module => module.section_ids), [expectedSections, expectedSections]);
  for (const note of overall.packet.presentation.notes) {
    const content = await readFile(note.content_ref.path,'utf8');
    for (const paragraph of [...finalFindings[note.language], ...initialSummary[note.language]]) assert.ok(content.includes(paragraph));
  }
  assert.ok(overall.instruction.includes('Compare conclusion-shaping summaries in the discussion or conclusion with the corresponding rendered results'),
    'the dispatched task must compare the overall summaries with the supporting results');
  assert.ok(/support into sufficiency or necessity.*only route/.test(overall.instruction), 'check claim strength');
  assert.ok(/subject, affected object and direction.*production, consumption, promotion and inhibition/.test(overall.instruction), 'check mechanism direction');
  assert.ok(/integration_decisions.*repair_owner:'writer'/s.test(overall.instruction), 'preserve the Integrator decision and route prose repair');

  if (!flawed) {
    assert.equal((await accept(session, overall.action, 'review', template.review)).status, 'reading_complete');
    const done = await nextReadingAction(session);
    assert.equal(done.status, 'reading_complete');
    assert.equal(done.summary.budget.total_used, 10);
    return;
  }
  const issues = [
    'Discussion: “only way” overstates the joint-sufficiency Results and Interpretation module (paper p. 1). Retain the experiment-specific support and the Integrator’s bounded decision.',
    'Discussion: “GDH1 consumed α-KG” misassigns the downstream use in the enzyme-direction Results and Interpretation module (paper p. 1). Lactylated GDH1 increased α-KG production and ALKBH5 used it.',
  ].map((detail, index) => ({ severity: 'material', kind: index === 0 ? 'claim-strength' : 'mechanism-direction', detail,
    evidence_location: 'paper p. 1, discussion', completion_condition: bounded.en[index],
    repair_owner: 'writer', affected_languages: ['en', 'zh-CN'],
    repair_scope: { status: 'located', section_ids: ['discussion'], knowledge_ids: [], visual_ids: [], editor_fields: [] },
  }));
  assert.equal((await accept(session, overall.action, 'review', { ...template.review, issues })).status, 'revision_required');
  const writer = await readingAction();
  assert.equal(writer.action.summary.task.id, 'en-r2');
  assert.deepEqual(writer.packet.issues, issues);
  const revised = template.views.map(view => ({ ...view, sections: view.sections.map(section => section.id === 'discussion'
    ? { ...section, paragraphs: bounded[view.language] } : section) }));
  await accept(session, writer.action, 'en-r2', revised[0]);
  const translation = await readingAction();
  assert.equal(translation.action.summary.task.id, 'zh-CN-r2');
  await accept(session, translation.action, 'zh-CN-r2', revised[1]);
  await accept(session, (await readingAction()).action, 'presentation-r2', { ...template.editor, views_fingerprint: readingFirstViewsFingerprint(revised) });
  const local = await readingAction();
  assert.equal(local.packet.review_scope, 'local');
  assert.equal(local.packet.handoff, undefined);
  assert.deepEqual(local.packet.review_issue_refs.map(ref=>ref.detail), issues.map(issue=>issue.detail));
  assert.equal(local.packet.presentation.notes,undefined);
  for (const entry of local.packet.review_read_targets) {
    const language = entry.target_id.split('#').at(-1);
    const content = JSON.parse(await readFile(entry.content_ref.path,'utf8'));
    for (const paragraph of bounded[language]) assert.ok(content.after.includes(paragraph));
    for (const paragraph of initialSummary[language]) assert.ok(!content.after.includes(paragraph));
  }
  assert.equal((await accept(session, local.action, 'review-r2', { ...template.review, issue_outcomes: fixtureResolvedIssues(local.packet) })).status, 'reading_complete');
  const done = await nextReadingAction(session);
  assert.equal(done.status, 'reading_complete');
  assert.equal(done.summary.budget.total_used, 14);
  const completed = await inspectReadingFirstPublicationSource(done.publication_source);
  assert.equal(completed.recipe.checkpoint.state.reviews, 2);
});

test('external Writer reads accepted science and advances through the original owned result intake', async t => {
  const { session } = await startSyntheticDrafting(t, { useDefaultProfile: true, externalWriter: true });
  const next = await nextAction(session);
  assert.equal(next.action, 'dispatch');
  assert.equal(next.stage, 'reading');
  assert.equal(next.port, 'current-collaboration');
  assert.equal(next.summary.budget.total_used, 8);
});

test('2.4 local Verifier closes the named issues and routes a newly found denominator error', async t => {
  const {session, template, runRoot, accept, resultEvent} = await startSyntheticDrafting(t, {useDefaultProfile:true});
  const next = () => nextReadingAction(session);
  const submit = async (key, value) => accept(session, await next(), key, value);
  await submit('zh-CN', template.views[1]);
  await submit('presentation', template.editor);
  await recordReadingEvent(session, {kind:'render-assets', renderOptions:{}});

  const sectionScope = {status:'located', section_ids:['findings'], knowledge_ids:[], visual_ids:[], editor_fields:[]};
  const issue = (kind, detail, completionCondition) => ({
    severity:'material', kind, detail, completion_condition:completionCondition, repair_owner:'writer',
    evidence_location:'paper p. 1, Fig. 8G and findings', affected_languages:['en', 'zh-CN'], repair_scope:sectionScope,
  });
  const original = [
    issue('figure-label', 'The caption swaps the two comparison groups.', 'Use the group labels shown in Fig. 8G.'),
    issue('figure-direction', 'The prose reverses the direction of the group comparison.', 'Match the plotted direction.'),
  ];
  assert.equal((await submit('review', {...template.review, issues:original})).status, 'revision_required');
  const revised = template.views.map(view => ({...view, sections:view.sections.map(section => section.id === 'findings'
    ? {...section, paragraphs:section.paragraphs.map((paragraph, index) => index > 0 ? paragraph : paragraph + (view.language === 'en'
      ? ' Fig. 8G identifies each group and shows the direction of the comparison.'
      : ' 图 8G 标出各组及比较方向。'))} : section)}));
  await submit('en-r2', revised[0]);
  await submit('zh-CN-r2', revised[1]);
  await submit('presentation-r2', {...template.editor, views_fingerprint:readingFirstViewsFingerprint(revised)});

  const action = await next();
  assert.equal(action.summary.task.id, 'review-r2');
  const instruction = await readFile(action.arguments.prompt, 'utf8');
  assert.match(instruction, /new_issue_ids/);
  const packet = JSON.parse(instruction.split('\n\n').at(-1));
  const reports = fixtureResolvedIssues(packet);
  assert.deepEqual(reports.map(row => row.issue_id), ['issue-1', 'issue-2']);
  const denominator = issue('figure-denominator', 'The text asserts a fitting denominator that Fig. 8G does not establish.',
    'Limit the sentence to the fit inputs reported in the figure and caption.');
  denominator.changed_target_ids = ['section:findings#en'];
  denominator.change_impact = 'The revised text made the disputed group denominator explicit.';
  const review = {...template.review, issues:[denominator], issue_outcomes:reports, new_issue_ids:['issue-1']};
  const event = resultEvent(action);
  await recordReadingEvent(session, {...event, kind:'host_observation'});
  const submitReview = async value => {
    await writeFile(join(runRoot, 'native', 'review-r2.json'), JSON.stringify(value));
    return recordReadingEvent(session, event);
  };
  await assert.rejects(() => submitReview({...review, issue_outcomes:reports.slice(0, 1)}), {
    code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED', details:{field:'issue_outcomes.issue-2'},
  });
  await assert.rejects(() => submitReview({...review, issues:[{...denominator, evidence_location:''}]}), {
    code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED', details:{field:'issues.0.evidence_location'},
  });
  assert.equal((await submitReview(review)).status, 'completed_with_limits');
  const saved = await readOwnedArtifact({artifactRoot:runRoot, artifactId:'reading-review-r2'});
  assert.deepEqual(JSON.parse(saved.bytes), review);
  const continuation = await recordReadingEvent(session, {kind:'inspect-continuation'});
  assert.deepEqual(continuation.issue_ids, ['issue-1']);
  assert.equal(continuation.issues[0].detail, denominator.detail);
  assert.equal(continuation.issues[0].repair_owner, 'writer');
  assert.ok(continuation.tasks.some(task => task.role === 'english-writer'));
});

for (const { sourceLanguage, correctCaption, nativeApi, metadataAfterStop, legacyTarget, reusedLanding, ambiguousLanding, conflictingSource } of [
  { sourceLanguage: 'en', correctCaption: false },
  { sourceLanguage: 'en', correctCaption: false, metadataAfterStop: true },
  { sourceLanguage: 'en', correctCaption: false, reusedLanding: true },
  { sourceLanguage: 'zh-CN', correctCaption: false },
  { sourceLanguage: 'en', correctCaption: true },
  { sourceLanguage: 'en', correctCaption: true, nativeApi: true },
  { sourceLanguage: 'en', correctCaption: true, legacyTarget: 'title' },
  { sourceLanguage: 'en', correctCaption: true, legacyTarget: 'general', ambiguousLanding: 'different' },
  { sourceLanguage: 'en', correctCaption: true, legacyTarget: 'general', ambiguousLanding: 'same' },
  { sourceLanguage: 'en', correctCaption: true, conflictingSource: 'legacy' },
  { sourceLanguage: 'en', correctCaption: true, conflictingSource: 'frozen' },
  { sourceLanguage: 'en', correctCaption: true, conflictingSource: 'current' },
]) test(`2.4 source-only original-page chart handoff (${sourceLanguage}, ${correctCaption ? 'visual correction' : 'new chart knowledge'}${nativeApi ? ', native API' : ''}${metadataAfterStop ? ', metadata after stop' : ''}${reusedLanding ? ', reused landing' : ''}${legacyTarget ? `, legacy ${legacyTarget} target` : ''}${ambiguousLanding ? `, ${ambiguousLanding} translated titles` : ''}${conflictingSource ? ', conflicting source ' + conflictingSource : ''})`, async t => {
  const runId = reusedLanding ? 'postrun-reused-landing' : 'run';
  const { f, template, runRoot, session: start, accept, modelVariant } = await startSyntheticDrafting(t, {
    useDefaultProfile: true, sourceLanguage, revision11: Boolean(reusedLanding) || conflictingSource === 'legacy',
    frozenSourceConflict:conflictingSource === 'frozen',
    ...(nativeApi ? { nativeApiRoles: ['results', 'english-writer'] } : {}),
    sessionOptions: { runId, maxTotalCalls: 17, ...(correctCaption ? { enrichmentPolicy: { sources: [], allow_targeted_methods: true } } : {}) },
    prepareTemplate: metadataAfterStop || reusedLanding || ambiguousLanding ? fixture => {
      const views = ambiguousLanding === 'same' ? fixture.views : fixture.views.filter(view => view.language === sourceLanguage);
      for (const view of views) view.sections.find(row => row.id === 'conclusion').heading = view.sections.find(row => row.id === 'findings').heading;
    } : undefined,
  });
  let session = start;
  const targetLanguage = sourceLanguage === 'en' ? 'zh-CN' : 'en';
  const partialRevision = sourceLanguage === 'en' && !correctCaption && !reusedLanding;
  const viewFor = language => template.views.find(view => view.language === language);
  const next = () => nextReadingAction(session);
  const submit = async (file, value, action) => accept(session, action ?? await next(), file, value);
  const packet = async action => JSON.parse((await readFile(action.arguments.prompt, 'utf8')).split('\n\n').at(-1));
  const finishTranslationMetadata = action => recordReadingEvent(session, { kind: 'continuation-receipt', execution_id: action.execution_id,
    observation: withEvidence({ execution_id: action.execution_id, action_id: action.action_id, agent_id: action.host_handle,
      tool_call: { name: action.host_action, arguments: action.arguments },
      raw_result_text: 'Original translation resumed to restore metadata.', status: 'observed' }) });
  const restart = async () => {
    session = await resumeReadingSession({ runRoot });
    await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  };
  await submit(targetLanguage, viewFor(targetLanguage));
  await submit('presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const integration = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'integration' });
  const handoff = JSON.parse(integration.bytes).presentation;
  const [visual] = handoff.visuals;
  const imagePath = join(runRoot, 'resources', 'results', 'figure.png');
  const imageBytes = await readFile(imagePath);
  const sourceSections = viewFor(sourceLanguage).sections;
  const targets = legacyTarget === 'title' ? [sourceSections.find(row => row.id === 'findings').heading]
    : legacyTarget === 'general' ? ['research report'] : ['findings'];
  const issue = {
    severity: 'material', kind: 'chart-type-coverage', detail: 'Identify the chart shown on the assigned original page.',
    evidence_location: 'paper p. 1, panel f', completion_condition: 'Panel f has a registered chart type and matched reading note.',
    repair_owner: 'science', affected_languages: ['en', 'zh-CN'],
    repair_scope: { status: 'located', section_ids: partialRevision || conflictingSource ? ['findings', 'conclusion'] : ['findings'],
      knowledge_ids: correctCaption ? ['method'] : [], visual_ids: [visual.id], editor_fields: [] },
    scientific_gap: { id: 'chart-panel-f', question: 'How is intensity displayed?', impact: 'It controls interpretation.',
      severity: 'material', owner_role: 'results', source_kind: 'original_page', source_ids: [visual.source_id], target_sections: targets },
  };
  const first = await submit('review', { ...template.review, issues: [issue] });
  if (!correctCaption) {
    assert.equal(first.status, 'completed_with_limits');
    const scope = { issue_id: 'issue-1', visual_id: visual.id, source_id: visual.source_id, panel: 'f' };
    const plan = await recordReadingEvent(session, { kind: 'inspect-continuation', original_page_chart_repair: scope });
    assert.equal(plan.can_continue, true, JSON.stringify(plan));
    await recordReadingEvent(session, { kind: 'authorize-continuation', authorization: {
      authorization_id: 'original-page-2.4', reason: 'Inspect the assigned original-page panel.', original_page_chart_repair: scope,
      checkpoint_fingerprint: plan.checkpoint_fingerprint, issue_ids: plan.issue_ids, max_additional_calls: 0, max_additional_review_rounds: 0,
    } });
  } else assert.equal(first.status, 'revision_required');

  const localized = (en, zh) => ({ en, 'zh-CN': zh });
  const chartId = correctCaption ? 'method' : 'intensity-colors';
  const chartLabel = localized('False-color intensity plot', '伪彩色强度图');
  const panelLabel = localized('Intensity region', '强度区域');
  const chartDefinition = localized(['Read intensity by matching the color to the legend.'], ['按色标将颜色对应到信号强度。']);
  const display = structuredClone(template.presentationCatalog);
  const [displayVisual] = display.visuals;
  if (correctCaption) {
    displayVisual.label = localized('Figure one, intensity', '图一 强度');
    displayVisual.caption = localized('Recovered caption identifies the scale.', '更正的图注标明色标。');
  } else {
    display.knowledge.push({ id: chartId, kind: 'method', source_kind: 'method-background', title: chartLabel, paragraphs: chartDefinition });
  }
  displayVisual.chart_types = [{ knowledge_id: chartId, label: chartLabel, panel: 'f', panel_label: panelLabel }];
  const sourceResult = originalLanguageFixture({
    role: 'results', run_id: runId, resolutions: [{ gap_id: issue.scientific_gap.id, classification: 'paper_fact', status: 'recovered',
      explanation: localized('Color encodes the measured intensity.', '颜色编码测得的强度。')[sourceLanguage],
      consequence: localized('Read intensity from the legend.', '按色标读取强度。')[sourceLanguage],
      source_ids: [visual.source_id], target_sections: targets }],
    visual_corrections: [{ visual_id: visual.id, source_id: visual.source_id, page: visual.locator.page,
      label: displayVisual.label, caption: displayVisual.caption, chart_types: displayVisual.chart_types }],
    ...(correctCaption ? {} : { chart_knowledge: display.knowledge.at(-1) }),
  }, sourceLanguage);
  const enrichment = await next();
  assert.match(enrichment.arguments.prompt, /enrich-late-results\.txt$/);
  if (nativeApi) assert.equal(enrichment.arguments.model, modelVariant);
  if (!correctCaption) {
    assert.match((await packet(enrichment)).original_page_chart_repair.result_contract, /source_language/);
    for (const field of ['title', 'paragraphs']) {
      const bilingual = structuredClone(sourceResult);
      bilingual.chart_knowledge[field][targetLanguage] = display.knowledge.at(-1)[field][targetLanguage];
      await assert.rejects(() => submit('enrich-late-results', bilingual, enrichment), {
        code: 'READING_FIRST_ENRICHMENT_RESULT_INVALID', details: { field: `chart_knowledge.${field}.${targetLanguage}` },
      });
    }
  }
  await submit('enrich-late-results', sourceResult, enrichment);
  await restart();

  const revised = originalLanguageFixtureViews(template.views.map(view => {
    const result = structuredClone(view);
    delete result.knowledge_content;
    const landing = conflictingSource || ambiguousLanding === 'different' && view.language === targetLanguage ? 'conclusion' : 'findings';
    result.enrichment_consumption = [{ gap_id: issue.scientific_gap.id, section_heading: view.sections.find(item => item.id === landing).heading }];
    if (partialRevision) {
      result.sections.find(row => row.id === 'findings').paragraphs[0] += localized(' Color encodes the measured intensity.', '颜色编码测得的强度。')[view.language];
      result.sections.find(row => row.id === 'conclusion').paragraphs[0] += localized(' The conclusion depends on reading the color scale.', '结论依赖对色标的解读。')[view.language];
    }
    return result;
  }), display, sourceLanguage);
  const writer = await next();
  if (nativeApi) {
    assert.equal(writer.port, 'current-collaboration');
    assert.equal(writer.arguments.model, modelVariant);
  }
  const writerPacket = await packet(writer);
  assert.deepEqual(writerPacket.handoff.presentation.visuals[0].caption, { [sourceLanguage]: displayVisual.caption[sourceLanguage] });
  assert.deepEqual(writerPacket.handoff.presentation.visuals[0].chart_types, sourceResult.visual_corrections[0].chart_types);
  assert.equal(writerPacket.handoff.presentation.knowledge_layout, 'shared-bilingual-1.0');
  if (!correctCaption) assert.deepEqual(writerPacket.handoff.presentation.knowledge.at(-1), sourceResult.chart_knowledge);
  const sourceView = revised.find(view => view.language === sourceLanguage);
  assert.equal(sourceView.presentation_text, undefined);
  if (!correctCaption) assert.deepEqual(sourceView.knowledge_content.at(-1), { id: chartId, paragraphs: chartDefinition[sourceLanguage] });
  if (conflictingSource === 'current') {
    await assert.rejects(() => submit(`${sourceLanguage}-r2`, sourceView, writer), {
      code:'READING_FIRST_ENRICHMENT_CONSUMPTION_REQUIRED',details:{gap_ids:[issue.scientific_gap.id]},
    });
    return;
  }
  await submit(`${sourceLanguage}-r2`, sourceView, writer);
  const translation = await next();
  const { translation_context_ref, remaining_sections, remaining_knowledge, remaining_presentation_text, progress_checkpoint } = await packet(translation);
  const { translation_context: context } = JSON.parse(await readFile(translation_context_ref.path, 'utf8'));
  const chartAddress = `visuals/${visual.id}/chart_types/0/label`;
  assert.equal(context.presentation_text[chartAddress], chartLabel[sourceLanguage]);
  const panelAddress = `visuals/${visual.id}/chart_types/0/panel_label`;
  assert.equal(context.presentation_text[panelAddress], panelLabel[sourceLanguage]);
  assert.equal(context.presentation_text[`visuals/${visual.id}/caption`], displayVisual.caption[sourceLanguage]);
  const targetView = revised.find(view => view.language === targetLanguage);
  const validLanding = targetView.enrichment_consumption[0];
  const gapId = validLanding.gap_id;
  const wrongLanding = { gap_id: gapId, section_heading: targetView.sections.find(row => row.id === 'conclusion').heading };
  assert.equal(targetView.presentation_text[chartAddress], chartLabel[targetLanguage]);
  assert.equal(targetView.presentation_text[panelAddress], panelLabel[targetLanguage]);
  if (!correctCaption) assert.deepEqual(targetView.knowledge_content.at(-1), { id: chartId, paragraphs: chartDefinition[targetLanguage] });
  if (partialRevision) {
    assert.deepEqual(remaining_sections, ['findings', 'conclusion']);
    assert.deepEqual(remaining_knowledge, [chartId]);
    assert.ok(remaining_presentation_text.includes(chartAddress));
    assert.ok(!remaining_presentation_text.includes(`visuals/${visual.id}/caption`));
    const locked = targetView.sections.find(row => row.id === 'findings');
    const nativeFile = join(runRoot, progress_checkpoint.native_path);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: translation.action_id, observation: observe(translation) });
    await writeFile(nativeFile, JSON.stringify({ sections: [locked] }));
    writeTranslationProgress({ artifactRoot: runRoot, runId: 'run',
      task: { task_id: progress_checkpoint.task_id, progress_path: progress_checkpoint.progress_path,
        translation_context_path: progress_checkpoint.context_path },
      sourceView, nativeOutput: { sections: [locked] }, instructionProfile: 'configured-reading-2.4' });
    await restart();
    const partial = { ...targetView, sections: targetView.sections.filter(row=>row.id==='conclusion'),
      knowledge_content: targetView.knowledge_content.filter(row=>remaining_knowledge.includes(row.id)),
      presentation_text: Object.fromEntries(remaining_presentation_text.map(id=>[id,targetView.presentation_text[id]])) };
    const progressFile = join(runRoot, progress_checkpoint.progress_path);
    const savedProgress = await readFile(progressFile);
    const outOfScope = structuredClone(locked);
    outOfScope.paragraphs[0] += ' Unapproved edit to the locked fragment.';
    const invalid = Buffer.from(JSON.stringify({ ...partial, sections: [...partial.sections, outOfScope] }));
    await writeFile(nativeFile, invalid);
    const result = { kind: 'result', action_id: translation.action_id, observation: observe(translation) };
    await assert.rejects(() => recordReadingEvent(session, result), /READING_TRANSLATION_PROGRESS_RECONCILE/);
    const intent = { kind: 'continuation-intent', action_id: translation.action_id,
      execution_id: 'repair-locked-translation', message: 'Correct the rejected scoped translation.' };
    const inconsistent = JSON.parse(savedProgress);
    inconsistent.segment_archive.sections[0].paragraphs[0] += ' Altered progress.';
    await writeFile(progressFile, JSON.stringify(inconsistent));
    assert.equal((await recordReadingEvent(session, intent)).code, 'READING_TRANSLATION_PROGRESS_RECONCILE');
    await writeFile(progressFile, savedProgress);
    assert.equal((await recordReadingEvent(session, intent)).status, 'prepared');
    assert.deepEqual(await readFile(nativeFile), invalid);
    assert.deepEqual(await readFile(progressFile), savedProgress);
    await restart();
    const continuation = await next();
    assert.equal(continuation.host_handle, 'host-' + translation.action_id);
    assert.equal(continuation.original_action_id, translation.action_id);
    const scope = JSON.parse(continuation.arguments.prompt.split('\n').at(-1));
    assert.deepEqual(scope.locked_conflicts, { sections: [locked.id] });
    assert.deepEqual(scope.remaining_sections, ['conclusion']);
    const receipt = { kind: 'continuation-receipt', execution_id: continuation.execution_id,
      observation: withEvidence({ execution_id: continuation.execution_id, action_id: continuation.action_id,
        agent_id: continuation.host_handle, tool_call: { name: continuation.host_action, arguments: continuation.arguments },
        raw_result_text: 'Corrected only the unaccepted translation fragments.', status: 'observed' }) };
    await writeFile(nativeFile, Buffer.concat([invalid, Buffer.from('\n')]));
    await assert.rejects(() => recordReadingEvent(session, receipt), /READING_TRANSLATION_PROGRESS_RECONCILE/);
    await writeFile(nativeFile, invalid);
    await recordReadingEvent(session, receipt);
    await assert.rejects(() => recordReadingEvent(session, result), /READING_TRANSLATION_PROGRESS_RECONCILE/);
    const { enrichment_consumption, ...omitted } = partial;
    const metadataRejection = metadataAfterStop ? { ...omitted, enrichment_consumption: [wrongLanding] } : omitted;
    await writeFile(nativeFile, JSON.stringify(metadataRejection));
    const completed = writeTranslationProgress({ artifactRoot: runRoot, runId: 'run',
      task: { task_id: progress_checkpoint.task_id, progress_path: progress_checkpoint.progress_path,
        translation_context_path: progress_checkpoint.context_path },
      sourceView, nativeOutput: metadataRejection, instructionProfile: 'configured-reading-2.4' });
    assert.deepEqual(completed.remaining_sections, []);
    const finalizeIntent = { ...intent, execution_id: 'finalize-missing-consumption', message: 'Complete the metadata.' };
    if (metadataAfterStop) {
      const stopped = await recordReadingEvent(session, { ...finalizeIntent, execution_id: 'inspect-complete' });
      assert.equal(stopped.code, 'READING_TRANSLATION_RESULT_REQUIRED');
    }
    const code = 'READING_FIRST_ENRICHMENT_CONSUMPTION_REQUIRED';
    await assert.rejects(() => recordReadingEvent(session, result), { code, recovery: {
      action: 'continuation-intent', action_id: translation.action_id, code,
      gap_ids: [gapId], enrichment_consumption,
      ...(metadataAfterStop ? { misplaced_gap_ids: [gapId] } : { missing_gap_ids: [gapId] }),
    } });
    const completedProgress = await readFile(progressFile);
    await restart();
    const awaiting = await next();
    assert.equal(awaiting.code, 'READING_TRANSLATION_FINALIZE_REQUIRED');
    assert.equal((await recordReadingEvent(session, finalizeIntent)).status, 'prepared');
    const finalize = await next();
    assert.equal(finalize.original_action_id, translation.action_id);
    assert.equal(finalize.host_handle, continuation.host_handle);
    assert.equal(finalize.summary.budget.total_used, awaiting.summary.budget.total_used + 1);
    const fixScope = JSON.parse(finalize.arguments.prompt.split('\n').at(-1));
    assert.deepEqual(fixScope.enrichment_consumption, enrichment_consumption);
    assert.match(finalize.arguments.prompt, /section_heading/);
    await finishTranslationMetadata(finalize);
    if (metadataAfterStop) {
      await assert.rejects(() => recordReadingEvent(session, result), { code, recovery: {
        action: 'reconcile', action_id: translation.action_id, code: 'READING_TRANSLATION_FINAL_INVALID',
        final_rejection: { code, gap_ids: [gapId], enrichment_consumption, misplaced_gap_ids: [gapId] },
        message: 'The original Translation has used its one finalization attempt. Latest validation code: ' + code,
      } });
      assert.equal((await next()).code, 'READING_TRANSLATION_FINAL_INVALID');
      const blocked = await recordReadingEvent(session, { ...finalizeIntent, execution_id: 'second-metadata-finalize' });
      assert.equal(blocked.code, 'READING_TRANSLATION_FINAL_INVALID');
      assert.match(blocked.message, new RegExp(code));
      assert.deepEqual(blocked.final_rejection.gap_ids, [issue.scientific_gap.id]);
      return;
    }
    await writeFile(nativeFile, JSON.stringify({ ...partial, sections: partial.sections.map(row =>
      ({ ...row, paragraphs: [...row.paragraphs, 'Unapproved edit.'] })) }));
    await assert.rejects(() => recordReadingEvent(session, result), /READING_TRANSLATION_PROGRESS_RECONCILE/);
    await submit(`${targetLanguage}-r2`, partial, translation);
    assert.deepEqual(await readFile(progressFile), completedProgress);
    const raw = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: `reading-${targetLanguage}-r2` });
    assert.deepEqual(JSON.parse(raw.bytes), partial);
    await restart();
  } else if (reusedLanding) {
    assert.ok(!remaining_sections.includes('findings'));
    const partial = { ...targetView, sections: targetView.sections.filter(row => remaining_sections.includes(row.id)),
      knowledge_content: targetView.knowledge_content.filter(row => remaining_knowledge.includes(row.id)),
      presentation_text: Object.fromEntries(remaining_presentation_text.map(id => [id, targetView.presentation_text[id]])) };
    const nativeFile = join(runRoot, progress_checkpoint.native_path);
    const progressFile = join(runRoot, progress_checkpoint.progress_path);
    const observation = observe(translation);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: translation.action_id, observation });
    const wrong = { ...partial, enrichment_consumption: [wrongLanding] };
    await writeFile(nativeFile, JSON.stringify(wrong));
    writeTranslationProgress({ artifactRoot: runRoot, runId, sourceView, nativeOutput: wrong,
      task: { task_id: progress_checkpoint.task_id, progress_path: progress_checkpoint.progress_path,
        translation_context_path: progress_checkpoint.context_path }, instructionProfile: 'configured-reading-2.4' });
    const result = { kind: 'result', action_id: translation.action_id, observation };
    const code = 'READING_FIRST_ENRICHMENT_CONSUMPTION_REQUIRED';
    const collect = (finalize) => collectPostrunFixtureRole({ session, root: f.root, runRoot, action: translation, event: result, finalize });
    const [rejected] = await collect();
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.code, code);
    assert.equal(rejected.original_action_id, translation.action_id);
    assert.deepEqual(rejected.gap_ids, [gapId]);
    assert.deepEqual(rejected.enrichment_consumption, [validLanding]);
    assert.deepEqual(rejected.misplaced_gap_ids, [gapId]);
    const progressBytes = await readFile(progressFile);
    await restart();
    const awaiting = await next();
    assert.equal((await recordReadingEvent(session, { kind: 'continuation-intent', action_id: translation.action_id,
      execution_id: 'finalize-reused-landing', message: 'Correct the enrichment heading.' })).status, 'prepared');
    const finalize = await next();
    assert.equal(finalize.original_action_id, translation.action_id);
    assert.equal(finalize.host_handle, 'host-' + translation.action_id);
    assert.equal(finalize.summary.budget.total_used, awaiting.summary.budget.total_used + 1);
    const scope = await postrunFixtureRoleScope(f.root, runRoot, finalize);
    const update = await runRoleTool(scope, 'restore-translation-enrichment',
      { directory: f.root, runId, content: JSON.stringify([validLanding]) }, async () => {});
    assert.equal(JSON.parse(update.content).status, 'updated');
    await finishTranslationMetadata(finalize);
    assert.deepEqual(await collect(finalize), [{ action_id: finalize.action_id, status: 'accepted' }]);
    assert.deepEqual(await readFile(progressFile), progressBytes);
    const raw = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: `reading-${targetLanguage}-r2` });
    const protectedFingerprint = ({ enrichment_consumption, ...view }) => createHash('sha256').update(JSON.stringify(view)).digest('hex');
    const protectedSha = protectedFingerprint(wrong);
    assert.equal(protectedFingerprint(JSON.parse(raw.bytes)), protectedSha);
    t.diagnostic(`Reused finding ${gapId} protected fields SHA-256 ${protectedSha}, progress SHA-256 ${createHash('sha256').update(progressBytes).digest('hex')}, execution increment 1`);
  } else if (conflictingSource) {
    await assert.rejects(() => submit(`${targetLanguage}-r2`, targetView, translation), error => {
      assert.equal(error.code, 'READING_FIRST_ENRICHMENT_SOURCE_CONFLICT');
      assert.deepEqual(error.details, { gap_id: gapId, source_heading: sourceView.enrichment_consumption[0].section_heading,
        source_section_ids: ['conclusion'], target_section_ids: ['findings'] });
      assert.deepEqual(error.recovery, { action: 'reconcile', action_id: translation.action_id, code: error.code, ...error.details });
      return true;
    });
    if (conflictingSource === 'frozen') {
      const checkout = join(f.root,'frozen-source-conflict');
      const runtime = 'scripts/v3/reading-first-runtime.mjs';
      await copyFile(fileURLToPath(new URL('../../'+runtime,import.meta.url)),join(checkout,runtime));
      const { previous_runtime_fingerprint,current_runtime_fingerprint,checkpoint_fingerprint,changed_files } =
        await recordReadingEvent(session,{kind:'inspect-runtime-rebind'});
      const evidence = join(runRoot,'native',targetLanguage+'-r2.json');
      const bytes = await readFile(evidence);
      const approval = {authorization_id:'fixture-source-conflict',run_id:runId,
        previous_runtime_fingerprint,current_runtime_fingerprint,checkpoint_fingerprint,changed_files,
        test_evidence:[{path:evidence,byte_length:bytes.length,sha256:'sha256:'+createHash('sha256').update(bytes).digest('hex')}]};
      const rebind = join(f.root,'fixture-rebind.json');
      await writeFile(rebind,JSON.stringify({kind:'rebind',approval}));
      await promisify(execFile)(process.execPath,[join(checkout,'scripts/v3/reading-session-cli.mjs'),'event','--run-root',runRoot,'--input',rebind]);
      await restart();
      const stop = await next();
      assert.equal(stop.status,'completed_with_limits',JSON.stringify(stop));
      const plan = stop.continuation;
      assert.equal(plan.can_continue,true,JSON.stringify(plan));
      assert.deepEqual(plan.remaining_task_keys,['en-r3','zh-CN-r3','presentation-r2','review-r2']);
      assert.equal(plan.required_additional_task_calls,2);
      assert.equal(plan.max_additional_review_rounds,0);
      await restart();
      assert.deepEqual((await next()).continuation,plan);
      await recordReadingEvent(session,{kind:'authorize-continuation',authorization:{
        authorization_id:'fixture-retry-source',reason:'Correct the two language views against the original review.',
        checkpoint_fingerprint:plan.checkpoint_fingerprint,issue_ids:plan.issue_ids,max_additional_calls:0,
        max_additional_task_calls:2,max_additional_review_rounds:0}});
      await restart();
      const retry = await next();
      assert.deepEqual((await packet(retry)).prior_view,sourceView);
      for (const view of revised) view.enrichment_consumption[0].section_heading = view.sections.find(row=>row.id==='findings').heading;
      await submit('en-r3',sourceView,retry);
      await submit('zh-CN-r3',targetView);
      await restart();
      assert.deepEqual(await readFile(evidence),bytes);
    } else {
      await restart();
      const { summary, ...controllerAction } = await next();
      assert.equal(controllerAction.code, 'READING_FIRST_ENRICHMENT_SOURCE_CONFLICT');
      const blocked = await recordReadingEvent(session, { kind: 'continuation-intent', action_id: translation.action_id,
        execution_id: 'translation-cannot-change-source', message: 'Try to repair the conflicting source contract.' });
      assert.deepEqual(blocked, controllerAction);
      assert.equal((await next()).summary.budget.total_used, summary.budget.total_used);
      return;
    }
  } else {
    if (legacyTarget === 'title') {
      const unknown = { gap_id: 'other-gap', section_heading: validLanding.section_heading };
      for (const [entries, diagnostic] of [
        [[wrongLanding], { misplaced_gap_ids: [gapId] }],
        [[validLanding, wrongLanding], { duplicate_gap_ids: [gapId] }],
        [[validLanding, unknown], { unknown_gap_ids: ['other-gap'] }],
      ]) {
        const repairNeeded = !diagnostic.unknown_gap_ids;
        await assert.rejects(() => submit(`${targetLanguage}-r2`, { ...targetView, enrichment_consumption: entries }, translation), {
          code: 'READING_FIRST_ENRICHMENT_CONSUMPTION_REQUIRED', details: {
            gap_ids: repairNeeded ? [gapId] : [], enrichment_consumption: repairNeeded ? [validLanding] : [], ...diagnostic,
          },
        });
      }
    }
    if (ambiguousLanding === 'different') {
      const heading = id => targetView.sections.find(row => row.id === id).heading;
      const outside = { gap_id: gapId, section_heading: heading('limitations') };
      await assert.rejects(() => submit(`${targetLanguage}-r2`, { ...targetView, enrichment_consumption: [outside] }, translation), {
        code: 'READING_FIRST_ENRICHMENT_CONSUMPTION_REQUIRED', details: { gap_ids: [gapId], misplaced_gap_ids: [gapId],
          enrichment_consumption: [{ gap_id: gapId, section_headings: [heading('findings'), heading('conclusion')] }] },
      });
    }
    await submit(`${targetLanguage}-r2`, targetView, translation);
  }
  let editor = await next(), editorFile = 'presentation-r2';
  const editorPacket = await packet(editor);
  if (partialRevision) assert.deepEqual(editorPacket.views.find(view=>view.language===targetLanguage), targetView);
  assert.deepEqual(editorPacket.presentation.visuals[0].caption, displayVisual.caption);
  if (!correctCaption) assert.deepEqual(editorPacket.presentation.knowledge.find(item => item.id === chartId).title, chartLabel);
  const editorResult = { ...template.editor, views_fingerprint: readingFirstViewsFingerprint(revised) };
  if (correctCaption && !conflictingSource) {
    assert.equal((await submit(editorFile, { ...editorResult, outside_scope: true }, editor)).status, 'completed_with_limits');
    const plan = await recordReadingEvent(session, { kind: 'inspect-continuation' });
    assert.equal(plan.can_continue, true, JSON.stringify(plan));
    assert.deepEqual(plan.remaining_task_keys, ['presentation-r3', 'review-r2']);
    const approve = chartTypes => recordReadingEvent(session, { kind: 'authorize-continuation', authorization: {
      authorization_id: 'authorized-panel-correction', reason: 'Reuse the accepted chart label with the confirmed panel reference.',
      checkpoint_fingerprint: plan.checkpoint_fingerprint, issue_ids: plan.issue_ids,
      max_additional_calls: plan.required_additional_calls, max_additional_review_rounds: 0,
      chart_type_corrections: [{ visual_id: visual.id, chart_types: chartTypes }],
    } });
    const correction = { ...sourceResult.visual_corrections[0].chart_types[0], panel: 'f,g' };
    for (const invalid of [[], [{ ...correction, label: chartLabel }], [{ ...correction, label: { [sourceLanguage]: 'New unreviewed label' } }]]) {
      await assert.rejects(() => approve(invalid), { code: 'READING_FIRST_VISUAL_CORRECTION_INVALID' });
    }
    assert.equal((await approve([correction])).status, 'authorized');
    await restart();
    editor = await next();
    editorFile = 'presentation-r3';
    assert.deepEqual((await packet(editor)).presentation.visuals[0].chart_types,
      [{ ...displayVisual.chart_types[0], panel: 'f,g' }]);
  }
  const edited = await submit(editorFile, editorResult, editor);
  assert.equal(edited.status, 'pending_review', JSON.stringify(edited));
  const localVerifier = await nextReadingAction(session);
  const reviewPacket = await packet(localVerifier);
  const verdict = { ...template.review, ...fixtureCropFallbacks(reviewPacket), issue_outcomes: fixtureResolvedIssues(reviewPacket) };
  assert.equal((await submit('review-r2', verdict, localVerifier)).status, 'reading_complete');
  const complete = await next();
  const source = await inspectReadingFirstPublicationSource(complete.publication_source);
  const rebuilt = await inspectReadingFirstPublicationSource(await readingRuntime.restoreReadingFirstPublicationSource(source.recipe));
  assert.deepEqual(rebuilt.candidate, source.candidate);
  const [repairedVisual] = source.presentation.visuals;
  assert.deepEqual({ id: repairedVisual.id, path: repairedVisual.path, source_id: repairedVisual.source_id, locator: repairedVisual.locator },
    { id: visual.id, path: visual.path, source_id: visual.source_id, locator: visual.locator });
  assert.deepEqual(repairedVisual.caption, displayVisual.caption);
  assert.deepEqual(await readFile(imagePath), imageBytes);
  assert.deepEqual((await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'integration' })).bytes, integration.bytes);
  const checked = await recordReadingEvent(session, { kind: 'inspect-candidate' });
  assert.equal(checked.status, 'passed');
  const support = source.candidate.supportNotes.find(note => note.id === chartId);
  assert.ok(support, chartId);
  const supportText = await readFile(join(checked.output_root, support.path), 'utf8');
  for (const note of source.candidate.notes) {
    const rendered = await readFile(join(checked.output_root, note.path), 'utf8');
    const navigation = rendered.split(note.language === 'en' ? '## Figures and tables' : '## 图表导航').at(-1);
    assert.ok(navigation.includes(`[${displayVisual.label[note.language]}](#^rf-visual-${visual.id})`));
    assert.ok(rendered.includes(`[${chartLabel[note.language]}](../methods/${encodeURIComponent(basename(support.path))}#`));
    assert.ok(rendered.includes(panelLabel[note.language]));
    assert.ok(rendered.includes(displayVisual.caption[note.language]));
    if (partialRevision) {
      assert.ok(rendered.includes(localized('Color encodes the measured intensity.', '颜色编码测得的强度。')[note.language]));
      assert.ok(rendered.includes(localized('The conclusion depends on reading the color scale.', '结论依赖对色标的解读。')[note.language]));
    }
    if (!correctCaption) assert.ok(supportText.includes(chartDefinition[note.language][0]));
  }
});

test('external Translation checkpoints a translated section and accepts the complete owned view through the session', async t => {
  const { session, runRoot, template } = await startSyntheticDrafting(t, { useDefaultProfile: true, externalTranslation: true });
  const action = await nextReadingAction(session);
  assert.equal(action.port, 'opencode-go');
  const record = JSON.parse(await readFile(action.summary.state_ref, 'utf8'));
  const { request } = record.state.request_entries.find(entry => entry.request.emittedStep.action_id === action.action_id);
  const translation = request.packet.backend.configuration.external_translation;
  assert.equal(translation.taskId, request.task.task_id);
  assert.equal(translation.runId, action.run_id);
  for (const field of ['sourceViewRef', 'contextRef']) {
    assert.ok(action.arguments.read_paths.some(row => row.path === translation[field].path && row.sha256 === translation[field].sha256));
  }
  const expected = template.views[1];
  const transport = syntheticOpenCodeGo(t, (body, index) => {
    if (index === 1) return { name: 'checkpoint_translation', args: { json: JSON.stringify({ sections: expected.sections.slice(0, 1) }) } };
    assert.equal(index, 2);
    const progress = JSON.parse(body.messages.at(-1).content);
    assert.equal(progress.remaining_sections.includes(expected.sections[0].id), false);
    const remainder = { ...expected, sections: expected.sections.slice(1) };
    return { name: 'submit_owned_json', args: { json: JSON.stringify(remainder) } };
  });
  const accepted = await executeReadingExternalAction(session, { actionId: action.action_id });
  assert.equal(accepted.status, 'observed', JSON.stringify(accepted));
  assert.equal(transport.mock.callCount(), 2);
  const owned = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: accepted.result.receipt.artifact_id });
  assert.deepEqual(JSON.parse(owned.bytes), expected);
  const next = await nextAction(session);
  assert.equal(next.action, 'dispatch');
  assert.equal(next.port, 'current-collaboration');
  const nextState = JSON.parse(await readFile(next.summary.state_ref, 'utf8'));
  assert.equal(nextState.state.request_entries.find(entry => entry.request.emittedStep.action_id === next.action_id).request.task.role, 'reading-editor');
});

test('a checkpointed paper identity correction preserves accepted default 2.4 work through rendering, review and publication recovery', async t => {
  const { f, template, session, runRoot, accept } = await startSyntheticDrafting(t, {
    useDefaultProfile: true, truncatedPaperId: true,
  });
  const translation = await nextReadingAction(session);
  const translationInstruction = await readFile(translation.arguments.prompt, 'utf8');
  const translationPacket = JSON.parse(translationInstruction.split('\n\n').at(-1));
  const { translation_context: translationContext } = JSON.parse(await readFile(translationPacket.translation_context_ref.path, 'utf8'));
  const sourceCaption = template.presentationCatalog.visuals[0].caption;
  assert.equal(translationContext.presentation_text['visuals/fig-one/caption'], sourceCaption.en);
  assert.equal(translationPacket.remaining_presentation_text.includes('visuals/fig-one/caption'), true);
  const incomplete = structuredClone(template.views[1]);
  delete incomplete.presentation_text['visuals/fig-one/caption'];
  await assert.rejects(() => accept(session, translation, 'zh-CN', incomplete), { code: 'READING_FIRST_TRANSLATION_STRUCTURE_INVALID' });
  await accept(session, translation, 'zh-CN', template.views[1]);
  await accept(session, await nextReadingAction(session), 'presentation', template.editor);
  const before = await nextAction(session);
  assert.equal(before.kind, 'render-assets');
  assert.equal(before.summary.budget.total_used, 9);
  const checkpointPath = before.summary.state_ref;
  const checkpoint = JSON.parse(await readFile(checkpointPath, 'utf8'));
  const protectedPaths = [checkpointPath, ...['control/science-state.json', 'science/integration.json',
    'reading/en.json', 'reading/zh-CN.json', 'reading/presentation.json'].map(path => join(runRoot, path))];
  const originalBytes = await Promise.all(protectedPaths.map(path => readFile(path)));
  const { prepared } = JSON.parse(originalBytes[1]).data;
  const acceptedCatalog = JSON.parse(originalBytes[2]).presentation;
  assert.deepEqual(acceptedCatalog.visuals[0].caption, { en: sourceCaption.en });
  assert.deepEqual(Object.keys(acceptedCatalog.knowledge[0].title), ['en']);
  const binding = prepared.runControl.reading_first_binding;
  assert.equal(binding.configured_setup.instruction_profile, 'configured-reading-2.4');
  assert.equal(binding.handoff_profile, 'science-index-1.1');
  assert.equal(binding.configured_setup.frozen_support.science_index.metadata.profile, 'science-index-1.1');
  assert.equal(binding.presentation_profile, 'reading-editor-1.5');
  assert.deepEqual(binding.configured_setup.prompt_files.map(file => basename(file.path)),
    ['science-configured-2.4.md', 'reading-configured-2.4.md', 'reading-editor-1.5.md', 'source-only-1.0.md']);
  const event = { kind: 'identity-correction', authorization: {
    run_id: 'run', authorization_id: 'approved-truncation-repair', user_reply: '授权',
    checkpoint_fingerprint: checkpoint.checkpoint_fingerprint,
    from_paper_id: f.options.scientificInput.identity.paper_id,
    to_paper_id: 'pap_' + f.options.scientificInput.sources[0].sha256.slice(7, 39),
    source_sha256: f.options.scientificInput.sources[0].sha256,
  } };
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  await assert.rejects(() => nextAction(session), { code: 'P221_TARGET_IDENTITY_INVALID' });
  for (const patch of [{ run_id: 'other-run' }, { checkpoint_fingerprint: 'sha256:' + 'a'.repeat(64) },
    { from_paper_id: 'pap_' + 'a'.repeat(30) }, { to_paper_id: 'pap_' + 'a'.repeat(32) },
    { source_sha256: 'sha256:' + 'a'.repeat(64) }, { user_reply: '' }]) {
    await assert.rejects(() => recordReadingEvent(session, { ...event, authorization: { ...event.authorization, ...patch } }),
      { code: 'READING_FIRST_PAPER_ID_CORRECTION_INVALID' });
  }
  const candidateRoot = prepared.paths.candidateRoot;
  await mkdir(candidateRoot, { recursive: true });
  await assert.rejects(() => recordReadingEvent(session, event), { code: 'READING_FIRST_PAPER_ID_CORRECTION_UNAVAILABLE' });
  await fs.promises.rmdir(candidateRoot);
  assert.equal((await recordReadingEvent(session, event)).recorded, true);
  const recovered = await resumeReadingSession({ runRoot });
  await recordReadingEvent(recovered, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  assert.equal((await recordReadingEvent(recovered, event)).recorded, false);
  assert.deepEqual(await Promise.all(protectedPaths.map(path => readFile(path))), originalBytes);
  const reminder = await nextAction(recovered);
  assert.equal(reminder.boundary_id, 'before-review');
  assert.equal(reminder.summary.budget.total_used, 9);
  const reviewAction = await continueAfterReminder(recovered, reminder);
  const instruction = await readFile(reviewAction.arguments.prompt, 'utf8');
  const reviewPacket = JSON.parse(instruction.split('\n\n').at(-1));
  assert.equal(reviewPacket.identity.paper_id, event.authorization.to_paper_id);
  assert.equal(reviewPacket.presentation.identity.paper_id, event.authorization.to_paper_id);
  assert.deepEqual(reviewPacket.handoff.required_science.map(item => item.role), ['results', 'interpretation']);
  await accept(recovered, reviewAction, 'review', template.review);
  const completedSession = await resumeReadingSession({ runRoot });
  await recordReadingEvent(completedSession, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const done = await nextAction(completedSession);
  assert.equal(done.status, 'reading_complete');
  assert.equal(done.summary.budget.total_used, 10);
  const { candidate, identity, recipe, results_resource_manifest } = await inspectReadingFirstPublicationSource(done.publication_source);
  assert.equal(identity.paper_id, event.authorization.to_paper_id);
  assert.equal(recipe.scientific_input.identity.paper_id, event.authorization.from_paper_id);
  const rebuilt = await inspectReadingFirstPublicationSource(await readingRuntime.restoreReadingFirstPublicationSource(recipe));
  assert.deepEqual(rebuilt.identity, identity);
  assert.deepEqual(rebuilt.candidate, candidate);
  const source = f.options.scientificInput.sources[0];
  const dryRun = await prepareReadingFirstPublication({ source: done.publication_source, vaultRoot: f.root, evidenceMode: 'synthetic', resources: [
    { path: 'Clippings/paper.pdf', source_path: source.path, sha256: source.sha256, byte_length: source.byte_length },
    ...results_resource_manifest.resources.map(({ path, source_path, sha256, byte_length }) => ({ path, source_path, sha256, byte_length })),
  ] });
  assert.equal(dryRun.status, 'dry_run');
  assert.equal(dryRun.business_writes, 0);
  assert.equal(dryRun.review.reviewManifest.identity.paper_id, identity.paper_id);
  const editedRecipe = structuredClone(recipe);
  editedRecipe.checkpoint.state.paperIdentityCorrection.authorization.user_reply = 'altered approval';
  const { checkpoint_fingerprint, ...editedCheckpoint } = editedRecipe.checkpoint;
  editedRecipe.checkpoint.checkpoint_fingerprint = readingRuntime.fingerprintReadingFirst(editedCheckpoint);
  const { recipe_fingerprint, ...editedBody } = editedRecipe;
  editedRecipe.recipe_fingerprint = readingRuntime.fingerprintReadingFirst(editedBody);
  await assert.rejects(() => readingRuntime.restoreReadingFirstPublicationSource(editedRecipe), { code: 'READING_FIRST_PAPER_ID_CORRECTION_INVALID' });
  assert.equal((await recordReadingEvent(completedSession, { kind: 'inspect-candidate' })).status, 'passed');
  for (const note of candidate.notes) {
    const content = await readFile(join(candidateRoot, note.path), 'utf8');
    assert.match(content, new RegExp('paper_id:.*' + identity.paper_id + '\\b'));
    const language = note.path.endsWith('.en.md') ? 'en' : 'zh-CN';
    assert.equal(content.includes(sourceCaption[language]), true);
  }
  assert.ok(candidate.supportNotes.some(note => note.path.startsWith('Wiki/methods/')
    && note.path.includes(template.presentationCatalog.knowledge[0].title['zh-CN'])));
  await assert.rejects(() => recordReadingEvent(completedSession, { ...event,
    authorization: { ...event.authorization, authorization_id: 'different-approval' } }),
    { code: 'READING_FIRST_PAPER_ID_CORRECTION_INVALID' });
  assert.deepEqual(await Promise.all(protectedPaths.map(path => readFile(path))), originalBytes);
});

test('finalize-only continuation dispatches the reserved execution after interrupted stop cleanup', async t => {
  const { f, template, session, runRoot, accept, resultEvent } = await startSyntheticDrafting(t);
  const translation = await nextReadingAction(session), event = resultEvent(translation);
  await recordReadingEvent(session, { ...event, kind: 'host_observation' });
  const control = join(runRoot, 'control');
  const science = JSON.parse(await readFile(join(control, 'science-state.json'), 'utf8'));
  const task = science.data.prepared.runControl.reading_first_binding.task_bindings['zh-CN'];
  const native = join(runRoot, task.native_path);
  const rejected = { ...template.views[1], language: 'en' };
  await writeFile(native, JSON.stringify(rejected));
  const progress = writeTranslationProgress({ artifactRoot: runRoot, task, runId: 'run', sourceView: template.views[0], nativeOutput: rejected });
  assert.deepEqual([progress.remaining_sections, progress.remaining_knowledge], [[], []]);
  const intent = { kind: 'continuation-intent', action_id: translation.action_id, execution_id: 'inspect-complete', message: 'Finalize the original translation.' };
  assert.equal((await recordReadingEvent(session, intent)).kind, 'accept-translation');
  await assert.rejects(() => recordReadingEvent(session, event), { code: 'READING_FIRST_VIEW_INVALID' });
  const before = await nextReadingAction(session);
  assert.equal(before.kind, 'accept-translation');
  const metadataFiles = async () => (await readdir(control)).filter(name => /^session-state-\d+\.json$/.test(name));
  assert.deepEqual((await metadataFiles()).sort(), ['session-state-1.json', 'session-state-2.json']);

  const finalizeIntent = { ...intent, execution_id: 'finalize-original' };
  const originalLink = fs.promises.link;
  const fault = t.mock.method(fs.promises, 'link', async (from, to) => {
    if (to === join(control, 'session-state-3.json')) throw Object.assign(new Error('Injected session metadata write failure'), { code: 'EIO' });
    return originalLink(from, to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(() => recordReadingEvent(session, finalizeIntent), { code: 'EIO' });
    assert.equal(fault.mock.calls.filter(call => call.arguments[1] === join(control, 'session-state-3.json')).length, 1);
  } finally {
    fault.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await nextAction(session)).code, 'READING_SESSION_RESTORE_REQUIRED');
  assert.deepEqual((await metadataFiles()).sort(), ['session-state-1.json', 'session-state-2.json']);

  const recovered = await resumeReadingSession({ runRoot });
  await recordReadingEvent(recovered, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  assert.deepEqual(await recordReadingEvent(recovered, finalizeIntent), {
    recorded: true, execution_id: finalizeIntent.execution_id, status: 'prepared',
  });
  const finalize = await nextReadingAction(recovered);
  assert.equal(finalize.action, 'dispatch');
  assert.equal(finalize.kind, 'continuation');
  assert.equal(finalize.original_action_id, translation.action_id);
  assert.equal(finalize.execution_id, finalizeIntent.execution_id);
  assert.equal(finalize.summary.budget.total_limit, before.summary.budget.total_limit);
  assert.equal(finalize.summary.budget.occupied, before.summary.budget.occupied + 1);
  assert.equal(finalize.summary.budget.total_used, before.summary.budget.total_used + 1);
  assert.equal(finalize.summary.budget.continuations, 1);
  assert.equal(finalize.summary.budget.reserved, 0);
  assert.equal((await nextAction(recovered)).code, 'HOST_CONTINUATION_OUTCOME_UNKNOWN');

  await writeFile(native, JSON.stringify(template.views[1]));
  await recordReadingEvent(recovered, {
    kind: 'continuation-receipt', execution_id: finalize.execution_id,
    observation: withEvidence({ execution_id: finalize.execution_id, action_id: finalize.action_id, agent_id: finalize.host_handle,
      tool_call: { name: finalize.host_action, arguments: finalize.arguments }, raw_result_text: 'Final translation corrected', status: 'observed' }),
  });
  assert.equal((await recordReadingEvent(recovered, event)).status, 'pending_presentation');
  await accept(recovered, await nextReadingAction(recovered), 'presentation', template.editor);
  await recordReadingEvent(recovered, { kind: 'render-assets', renderOptions: {} });
  await accept(recovered, await nextReadingAction(recovered), 'review', template.review);
  const done = await nextReadingAction(recovered);
  assert.equal(done.status, 'reading_complete');
  assert.equal(done.summary.budget.continuations, 1);
});

test('2.4 rejected merged translation returns recovery on the original task without locking it', async t => {
  const { f, template, session, runRoot, resultEvent } = await startSyntheticDrafting(t, { instructionProfile: 'configured-reading-2.4' });
  const translation = await nextReadingAction(session), event = resultEvent(translation);
  await recordReadingEvent(session, { ...event, kind: 'host_observation' });
  const invalid = structuredClone(template.views[1]);
  const section = invalid.sections.find(row => row.id === 'findings');
  section.paragraphs = [section.paragraphs.join(' ')];
  await writeFile(join(runRoot, 'native/zh-CN.json'), JSON.stringify(invalid));
  await assert.rejects(() => recordReadingEvent(session, event), error => {
    assert.equal(error.code ?? error.message, 'READING_FIRST_TRANSLATION_STRUCTURE_INVALID');
    assert.deepEqual(error.recovery, { action: 'continuation-intent', action_id: translation.action_id, code: 'READING_FIRST_TRANSLATION_STRUCTURE_INVALID' });
    return true;
  });
  await recordReadingEvent(session, { kind: 'continuation-intent', action_id: translation.action_id,
    execution_id: 'repair-paragraph-boundaries', message: 'Correct the unaccepted translated paragraph boundaries.' });
  const restored = await resumeReadingSession({ runRoot });
  await recordReadingEvent(restored, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const action = await nextReadingAction(restored);
  assert.equal(action.kind, 'continuation');
  assert.equal(action.original_action_id, translation.action_id);
});

async function postrunFixtureRoleScope(directory, runRoot, action) {
  const { manifest } = await readReadingSessionExecution(runRoot);
  const control = join(runRoot, 'control');
  const checkpoints = (await readdir(control)).filter(name => /^reading-checkpoint-\d+\.json$/.test(name))
    .sort((a, b) => Number(/\d+/.exec(b)[0]) - Number(/\d+/.exec(a)[0]));
  for (const name of checkpoints) {
    const { state } = JSON.parse(await readFile(join(control, name)));
    const entry = state.request_entries.find(row => row.request.emittedStep.action_id === (action.original_action_id ?? action.action_id));
    if (!entry) continue;
    const continuation = state.executionLedger.find(row => row.execution_id === action.execution_id);
    if (action.execution_id && !continuation) continue;
    return deriveRoleScope(directory, { runRoot, action, continuation, assignment: entry.request.task,
      request: entry.request, payload: entry.payload, codeRoot: manifest.code_root, nodePath: process.execPath });
  }
  assert.fail('No recorded role action ' + action.action_id);
}

async function collectPostrunFixtureRole({ session, root, runRoot, action, event, finalize }) {
  const directory = root, runId = action.run_id, sessionID = 'ses_parentfixture';
  const childID = finalize?.host_handle ?? JSON.parse(event.observation.raw_result_text).agent_id;
  const records = [];
  for (const dispatched of [action, ...(finalize ? [finalize] : [])]) {
    const scope = await postrunFixtureRoleScope(directory, runRoot, dispatched);
    records.push({ action: dispatched, childID, scope, input: dispatched.arguments, parentID: sessionID,
      admittedAt: 1, received: true, hostReturn: { raw: event.observation.raw_result_text } });
  }
  let binding = { kind: 'main', sessionID, runId, runRoot, roleDispatches: records };
  const roles = createRoles({ directory,
    loadBinding: async () => binding, updateBinding: async (_id, apply) => (binding = apply(binding)),
    getSession: async () => ({ id: childID, parentID: sessionID, agent: action.arguments.agent, outcome: 'succeeded', time: { idle: 2 } }),
    bridge: { async recordEvent(_binding, observed, { rawResult }) {
      assert.equal(observed.action_id, event.action_id);
      assert.equal(observed.observation.agent_id, childID);
      assert.equal(observed.observation.tool_call.name, 'subagent');
      assert.equal(event.observation.tool_call.name, action.host_action);
      assert.deepEqual(observed.observation.tool_call.arguments, event.observation.tool_call.arguments);
      assert.equal(rawResult, event.observation.raw_result_text);
      // The fixture host has already recorded its own native observation on this run.
      try { return await recordReadingEvent(session, event); }
      catch (error) { if (error.recovery) error.details = { recovery: error.recovery }; throw error; }
    } },
  });
  return JSON.parse((await roles.operate({ binding, operation: 'collect', args: { action_id: action.action_id } })).content);
}

for (const hasStop of [true, false, 'terminal']) test('a locked missing translation knowledge link can be finalized on the original action ' +
  (hasStop === 'terminal' ? 'and reports exhausted correction scope' : hasStop ? 'after the controller checks progress' : 'on the first rejected collection'), async t => {
  const { f, template, session, runRoot, resultEvent } = await startSyntheticDrafting(t, {
    revision11: true, instructionProfile: 'configured-reading-2.4',
    prepareTemplate(template) {
      for (const view of template.views) {
        const originalLanguage = view.language === 'en';
        view.knowledge_content = [{ id: 'method', paragraphs: [originalLanguage ? 'A reusable procedure.' : '可复用的操作步骤。'],
          application_section_ids: ['findings'] }];
        const section = view.sections.find(row => row.id === 'findings');
        section.paragraphs[0] += originalLanguage ? ' [Method](apa-knowledge:method)' : ' [方法](apa-knowledge:method)';
      }
    },
  });
  const translation = await nextReadingAction(session), event = resultEvent(translation);
  await recordReadingEvent(session, { ...event, kind: 'host_observation' });
  const { data } = JSON.parse(await readFile(join(runRoot, 'control', 'science-state.json'), 'utf8'));
  const task = data.prepared.runControl.reading_first_binding.task_bindings['zh-CN'];
  const nativePath = join(runRoot, task.native_path), progressPath = join(runRoot, task.progress_path);
  const corrected = template.views[1], rejected = structuredClone(corrected);
  const section = rejected.sections.find(row => row.id === 'findings');
  section.paragraphs[0] = section.paragraphs[0].replace('[方法](apa-knowledge:method)', '方法');
  // Simulate a checkpoint written before the link check was added.
  const completed = writeTranslationProgress({ artifactRoot: runRoot, task, runId: 'run', sourceView: template.views[0], nativeOutput: corrected });
  const oldManifest = JSON.parse(await readFile(progressPath, 'utf8'));
  assert.ok(completed.completed_sections.findings);
  oldManifest.completed_sections.findings.translation_fingerprint = 'sha256:' + createHash('sha256').update(JSON.stringify(section)).digest('hex');
  await writeFile(progressPath, JSON.stringify(oldManifest));
  await writeFile(nativePath, JSON.stringify(rejected));
  const oldProgress = await readFile(progressPath);
  const intent = { kind: 'continuation-intent', action_id: translation.action_id, execution_id: 'finalize-repair', message: 'Finalize the translation.' };
  if (hasStop === true) {
    const stopped = await recordReadingEvent(session, { ...intent, execution_id: 'inspect-complete' });
    assert.equal(stopped.kind, 'accept-translation');
    assert.equal(stopped.code, 'READING_TRANSLATION_RESULT_REQUIRED');
  }
  const code = 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID';
  const [collected] = await collectPostrunFixtureRole({ session, root: f.root, runRoot, action: translation, event });
  assert.deepEqual(collected, { status: 'rejected', code, action_id: translation.action_id, original_action_id: translation.action_id,
    resumable: true, knowledge_id: 'method', section_id: 'findings', paragraph_index: 0, next_operation: 'resume-role' });
  const restarted = await resumeReadingSession({ runRoot });
  await recordReadingEvent(restarted, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const awaitingFinalize = await nextReadingAction(restarted);
  assert.equal(awaitingFinalize.kind, 'accept-translation');
  assert.equal(awaitingFinalize.code, 'READING_TRANSLATION_FINALIZE_REQUIRED');
  assert.equal(awaitingFinalize.action_id, translation.action_id);
  assert.equal((await recordReadingEvent(restarted, intent)).status, 'prepared');
  const finalize = await nextReadingAction(restarted);
  assert.equal(finalize.kind, 'continuation');
  assert.equal(finalize.original_action_id, translation.action_id);
  assert.match(finalize.arguments.prompt, /findings[\s\S]*apa-knowledge:method[\s\S]*translation-checkpoint/);
  assert.equal(finalize.summary.budget.total_used, awaitingFinalize.summary.budget.total_used + 1);
  const receipt = { kind: 'continuation-receipt', execution_id: finalize.execution_id,
    observation: withEvidence({ execution_id: finalize.execution_id, action_id: finalize.action_id, agent_id: finalize.host_handle,
      tool_call: { name: finalize.host_action, arguments: finalize.arguments }, raw_result_text: 'Exact translation link restored', status: 'observed' }) };
  const edited = structuredClone(corrected);
  edited.sections.find(row => row.id === 'findings').paragraphs[1] += ' 越界修改。';
  await writeFile(nativePath, JSON.stringify(edited));
  await assert.rejects(() => recordReadingEvent(restarted, receipt), /READING_TRANSLATION_PROGRESS_RECONCILE/);
  await writeFile(nativePath, JSON.stringify(rejected));
  const finalScope = await postrunFixtureRoleScope(f.root, runRoot, finalize);
  if (hasStop !== 'terminal') {
    const restored = await runRoleTool(finalScope, 'restore-translation-link', { directory: f.root, runId: translation.run_id, content: '方法' }, async () => {});
    assert.equal(JSON.parse(restored.content).status, 'updated');
    assert.deepEqual(JSON.parse(await readFile(nativePath)), corrected);
  }
  await recordReadingEvent(restarted, receipt);
  const [outcome] = await collectPostrunFixtureRole({ session: restarted, root: f.root, runRoot, action: translation, event, finalize });
  if (hasStop === 'terminal') {
    assert.equal(outcome.code, 'READING_TRANSLATION_FINAL_INVALID');
    assert.equal(outcome.terminal, true);
    assert.deepEqual(outcome.final_rejection, { code });
    assert.equal((await nextReadingAction(restarted)).code, 'READING_TRANSLATION_FINAL_INVALID');
  } else assert.equal(outcome.status, 'accepted');
  assert.deepEqual(await readFile(progressPath), oldProgress);
  t.diagnostic(JSON.stringify({ rejected: collected.code, action_id: translation.action_id, continuation: finalize.execution_id,
    protected_progress_sha256: createHash('sha256').update(oldProgress).digest('hex'), outcome: outcome.code ?? outcome.status }));
});

for (const needsBudget of [false, true]) test('a scoped Writer revision rejects unrelated edits, then accepts correction on the original handle'
  + (needsBudget ? ' after a budget-only approval during an approved revision' : ''), async t => {
  const { f, template, session, runRoot, accept, resultEvent } = await startSyntheticDrafting(t, {
    useDefaultProfile: true, sessionOptions: { maxTotalCalls: needsBudget ? 14 : 15 },
  });
  await accept(session, await nextReadingAction(session), 'zh-CN', template.views[1]);
  await accept(session, await nextReadingAction(session), 'presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const base = template.views[0];
  const sectionIds = ['findings', 'conclusion'];
  assert.ok(sectionIds.every(id => base.sections.some(section => section.id === id)));
  const outside = ['design', 'methods'].map(id => base.sections.find(section => section.id === id));
  assert.ok(outside.every(Boolean));
  const issue = {
    severity: 'material', kind: 'claim-strength', detail: 'Narrow the result claim and its conclusion.',
    evidence_location: 'paper p. 1, findings and conclusion', completion_condition: 'Restrict both statements to the studied comparison.',
    repair_owner: 'writer', affected_languages: ['en', 'zh-CN'],
    repair_scope: { status: 'located', section_ids: sectionIds, knowledge_ids: ['method'], visual_ids: [], editor_fields: [] },
  };
  const reviewAction = await nextReadingAction(session);
  if (needsBudget) {
    await recordReadingEvent(session, { ...resultEvent(reviewAction), kind: 'host_observation' });
    await recordReadingEvent(session, { kind: 'continuation-intent', action_id: reviewAction.action_id,
      execution_id: 'verifier-initial-followup', message: 'Complete the overall review on the original task.' });
    const followup = await nextReadingAction(session);
    await recordReadingEvent(session, {
      kind: 'continuation-receipt', execution_id: followup.execution_id,
      observation: withEvidence({ execution_id: followup.execution_id, action_id: followup.action_id, agent_id: followup.host_handle,
        tool_call: { name: followup.host_action, arguments: followup.arguments }, raw_result_text: 'Overall review completed', status: 'observed' }),
    });
  }
  await accept(session, reviewAction, 'review', { ...template.review, issues: [issue] });
  if (needsBudget) {
    const inspect = await recordReadingEvent(session, { kind: 'inspect-continuation' });
    assert.equal(inspect.required_additional_calls, 1);
    await recordReadingEvent(session, { kind: 'authorize-continuation', authorization: {
      authorization_id: 'scoped-revision', reason: 'Approve the revision chain', checkpoint_fingerprint: inspect.checkpoint_fingerprint,
      issue_ids: inspect.issue_ids, max_additional_calls: 1, max_additional_task_calls: 0, max_additional_review_rounds: 0,
    } });
  }
  const action = await nextReadingAction(session);
  const event = resultEvent(action);
  const native = join(runRoot, 'native', 'en-r2.json');
  const revised = structuredClone(base);
  for (const section of revised.sections.filter(row => sectionIds.includes(row.id))) section.paragraphs[0] += ' The stated comparison supports this narrower result.';
  const invalid = structuredClone(revised);
  invalid.sections.find(row => row.id === outside[0].id).paragraphs[0] += ' Rewritten out of scope.';
  const shortened = invalid.sections.find(row => row.id === outside[1].id);
  shortened.paragraphs[0] = 'Unrelated methods abridged.';
  const visual = invalid.placements.visuals[0];
  visual.section_id = outside[0].id;
  visual.after_paragraph = 0;
  const instruction = action.arguments.prompt;
  const instructionBytes = await readFile(instruction);
  const scope = { nativePath:native, runRoot, reads:[native], writes:[native], codeRoot:fileURLToPath(new URL('../../', import.meta.url)),
    nodePath:process.execPath, writerRevision:{ path:instruction, sha256:createHash('sha256').update(instructionBytes).digest('hex'), byte_length:instructionBytes.length } };
  const roleTool = async (operation, value) => JSON.parse((await runRoleTool(scope, operation, {
    directory:f.root, path:native, ...(value ? { content:JSON.stringify(value) } : {}),
  }, async () => {})).content);
  assert.equal((await roleTool('write-output', invalid)).status, 'written');
  assert.equal((await roleTool('submit-output')).code, 'READING_FIRST_REPAIR_SCOPE_EXCEEDED');
  const unsupportedApplication = structuredClone(revised);
  unsupportedApplication.knowledge_content.find(item => item.id === 'method').application_section_ids = ['conclusion'];
  const application = await roleTool('submit-output', unsupportedApplication);
  assert.equal(application.code, 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID');
  assert.equal(application.knowledge_id, 'method');
  assert.deepEqual(application.section_ids, ['conclusion']);
  assert.deepEqual(JSON.parse(await readFile(native, 'utf8')), invalid);
  await recordReadingEvent(session, { ...event, kind: 'host_observation' });
  const firstReceipt = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'reading-en' });
  const code = 'READING_FIRST_REPAIR_SCOPE_EXCEEDED';
  const rejectRevision = current => assert.rejects(() => recordReadingEvent(current, event), error => {
    assert.equal(error.code, code);
    assert.equal(error.recovery?.action_id, action.action_id);
    assert.ok(error.recovery?.fields.includes('sections[' + outside[0].id + '].paragraphs[0]'));
    assert.ok(error.recovery?.fields.includes('sections[' + outside[1].id + '].paragraphs[0]'));
    assert.ok(error.recovery?.fields.some(field => field.startsWith('placements.visuals[' + visual.id + ']')));
    return true;
  });
  await rejectRevision(session);
  assert.equal(await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'reading-en-r2' }), null);
  const restart = await resumeReadingSession({ runRoot });
  await recordReadingEvent(restart, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  await rejectRevision(restart);
  const wait = await nextAction(restart);
  assert.equal(wait.action, 'wait');
  const executionId = 'retry-scoped-writer';
  const intent = { kind: 'continuation-intent', action_id: action.action_id, execution_id: executionId, message: 'Correct the scoped Writer output.' };
  let resumed = restart;
  if (needsBudget) {
    await assert.rejects(() => recordReadingEvent(restart, intent), /READING_FIRST_CALL_BUDGET_EXHAUSTED/);
    const plan = await recordReadingEvent(restart, { kind: 'inspect-continuation' });
    assert.equal(plan.can_continue, true, JSON.stringify(plan));
    assert.equal(plan.retry.action_id, action.action_id);
    assert.equal(plan.retry.handle, 'host-' + action.action_id);
    assert.deepEqual(plan.remaining_task_keys, ['en-r2', 'zh-CN-r2', 'presentation-r2', 'review-r2']);
    assert.equal(plan.required_additional_calls, 1);
    assert.equal(plan.required_additional_task_calls, 0);
    const authorization = {
      authorization_id: 'scoped-writer-retry', reason: 'Approve the extra execution capacity',
      checkpoint_fingerprint: plan.checkpoint_fingerprint, issue_ids: plan.issue_ids, retry_action_id: action.action_id,
      max_additional_calls: 5, max_additional_task_calls: 0, max_additional_review_rounds: 0,
    };
    const approve = fields => recordReadingEvent(restart, { kind: 'authorize-continuation', authorization: { ...authorization, ...fields } });
    await assert.rejects(() => approve({ max_additional_calls: 0 }), /READING_FIRST_CONTINUATION_BUDGET_INSUFFICIENT/);
    await assert.rejects(() => approve({ retry_action_id: 'unrelated' }), /READING_FIRST_CONTINUATION_AUTHORIZATION_INVALID/);
    await assert.rejects(() => approve({ max_additional_task_calls: 1 }), /READING_FIRST_CONTINUATION_AUTHORIZATION_INVALID/);
    await assert.rejects(() => approve({ max_additional_review_rounds: 1 }), /READING_FIRST_CONTINUATION_AUTHORIZATION_INVALID/);
    const approval = await approve();
    assert.equal(approval.status, 'authorized');
    assert.deepEqual(await approve(), approval);
    resumed = await resumeReadingSession({ runRoot });
    await recordReadingEvent(resumed, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
    const after = await nextAction(resumed);
    assert.equal(after.action, 'wait');
    assert.equal(after.summary.budget.total_used, wait.summary.budget.total_used);
    assert.equal(after.summary.budget.total_limit, wait.summary.budget.total_limit + 5);
  }
  await recordReadingEvent(resumed, intent);
  const continuation = await nextReadingAction(resumed);
  assert.equal(continuation.original_action_id, action.action_id);
  assert.equal(continuation.host_handle, 'host-' + action.action_id);
  assert.ok(Object.values(continuation.arguments).some(value => typeof value === 'string' && value.includes(code)));
  assert.equal(continuation.summary.budget.total_used, wait.summary.budget.total_used + 1);
  assert.equal((await nextReadingAction(resumed)).action_id, continuation.action_id);
  const submitted = await roleTool('submit-output', revised);
  assert.equal(submitted.status, 'ready-for-collection');
  assert.deepEqual(submitted.changed_fields, sectionIds.map(id => 'sections[' + id + '].paragraphs[0]'));
  await recordReadingEvent(resumed, {
    kind: 'continuation-receipt', execution_id: executionId,
    observation: withEvidence({ execution_id: executionId, action_id: continuation.action_id, agent_id: continuation.host_handle,
      tool_call: { name: continuation.host_action, arguments: continuation.arguments }, raw_result_text: 'Writer output corrected', status: 'observed' }),
  });
  const accepted = await recordReadingEvent(resumed, event);
  assert.equal(accepted.status, 'revising');
  assert.deepEqual(accepted.changed_fields, submitted.changed_fields);
  assert.deepEqual((await recordReadingEvent(resumed, event)), accepted);
  assert.deepEqual(await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'reading-en' }), firstReceipt);
  assert.equal((await nextReadingAction(resumed)).summary.budget.total_used, continuation.summary.budget.total_used + 1);
});

test('Editor structural rejection provides a CLI and API continuation on the original action', async t => {
  const { f, template, session, runRoot, accept, resultEvent } = await startSyntheticDrafting(t);
  await accept(session, await nextReadingAction(session), 'zh-CN', template.views[1]);
  const editor = await nextReadingAction(session), event = resultEvent(editor);
  await recordReadingEvent(session, { ...event, kind: 'host_observation' });
  const native = join(runRoot, 'native', 'presentation.json'), invalid = structuredClone(template.editor);
  invalid.languages.en.overview = [];
  await writeFile(native, JSON.stringify(invalid));

  const cli = fileURLToPath(new URL('../../scripts/v3/reading-session-cli.mjs', import.meta.url));
  const input = join(f.root, 'editor-result.json'), runtime = join(f.root, 'runtime-evidence.json');
  await writeFile(runtime, JSON.stringify({ kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence }));
  const cliEvent = async value => {
    await writeFile(input, JSON.stringify(value));
    return promisify(execFile)(process.execPath, [cli, 'event', '--run-root', runRoot, '--input', input, '--runtime-input', runtime]);
  };
  const code = 'READING_FIRST_EDITOR_CONTENT_INVALID';
  const recovery = { action: 'continuation-intent', action_id: editor.action_id, code };
  await assert.rejects(() => recordReadingEvent(session, event), { code, recovery });
  assert.equal((await nextAction(session)).action, 'wait');
  assert.equal(await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'reading-presentation' }), null);
  await assert.rejects(() => cliEvent(event), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.deepEqual(JSON.parse(error.stderr), { code, message: code, recovery });
    return true;
  });
  await assert.rejects(() => cliEvent({ ...event, action_id: 'unknown-action' }), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stderr, 'READING_SESSION_EVENT_ACTION_INVALID\n');
    return true;
  });

  const recovered = await resumeReadingSession({ runRoot });
  await recordReadingEvent(recovered, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const executionId = 'complete-original-editor';
  await recordReadingEvent(recovered, { kind: recovery.action, action_id: recovery.action_id, execution_id: executionId, message: 'Correct the original presentation.' });
  const continuation = await nextReadingAction(recovered);
  assert.equal(continuation.original_action_id, editor.action_id);
  assert.equal(continuation.host_handle, 'host-' + editor.action_id);
  await writeFile(native, JSON.stringify(template.editor));
  await recordReadingEvent(recovered, {
    kind: 'continuation-receipt', execution_id: executionId,
    observation: withEvidence({ execution_id: executionId, action_id: continuation.action_id, agent_id: continuation.host_handle,
      tool_call: { name: continuation.host_action, arguments: continuation.arguments }, raw_result_text: 'Editor output corrected', status: 'observed' }),
  });
  assert.equal((await recordReadingEvent(recovered, event)).status, 'pending_review');
});

test('Editor method ID rejection preserves the field and reason through CLI collection and original-role continuation', async t => {
  const { f, template, session, runRoot, accept, resultEvent } = await startSyntheticDrafting(t, { useDefaultProfile: true });
  await accept(session, await nextReadingAction(session), 'zh-CN', template.views[1]);
  const editor = await nextReadingAction(session), event = resultEvent(editor);
  await recordReadingEvent(session, { ...event, kind: 'host_observation' });
  const queued = await nextAction(session);
  const native = join(runRoot, 'native', 'presentation.json'), invalid = structuredClone(template.editor);
  for (const language of ['en', 'zh-CN']) invalid.languages[language].methods[0].id = '1';
  await writeFile(native, JSON.stringify(invalid));

  const cli = fileURLToPath(new URL('../../scripts/v3/reading-session-cli.mjs', import.meta.url));
  const input = join(f.root, 'editor-result.json'), runtime = join(f.root, 'runtime-evidence.json');
  await writeFile(input, JSON.stringify(event));
  await writeFile(runtime, JSON.stringify({ kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence }));
  const code = 'READING_FIRST_EDITOR_METHOD_INVALID', field = 'languages.en.methods[0].id';
  let validation;
  await assert.rejects(() => promisify(execFile)(process.execPath, [cli, 'event', '--run-root', runRoot, '--input', input, '--runtime-input', runtime]), error => {
    const result = JSON.parse(error.stderr);
    assert.equal(result.code, code);
    assert.equal(result.recovery.action, 'continuation-intent');
    assert.equal(result.recovery.action_id, editor.action_id);
    validation = result.recovery.validation;
    assert.equal(validation?.field, field);
    assert.match(validation.reason, /method-1/);
    return true;
  });
  assert.equal(await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'reading-presentation' }), null);

  const restored = await resumeReadingSession({ runRoot });
  await recordReadingEvent(restored, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  await assert.rejects(() => recordReadingEvent(restored, event), { code, recovery: { action: 'continuation-intent', action_id: editor.action_id, code, validation } });
  assert.equal((await nextAction(restored)).summary.budget.total_used, queued.summary.budget.total_used);
  const executionId = 'correct-editor-method-id';
  await recordReadingEvent(restored, { kind: 'continuation-intent', action_id: editor.action_id, execution_id: executionId, message: 'Correct the original presentation.' });
  const continuation = await nextReadingAction(restored);
  assert.equal(continuation.original_action_id, editor.action_id);
  assert.equal(continuation.host_handle, 'host-' + editor.action_id);
  assert.ok(continuation.arguments.prompt.includes(field));
  assert.ok(continuation.arguments.prompt.includes(validation.reason));
  assert.equal(continuation.summary.budget.total_used, queued.summary.budget.total_used + 1);
  await writeFile(native, JSON.stringify(template.editor));
  await recordReadingEvent(restored, {
    kind: 'continuation-receipt', execution_id: executionId,
    observation: withEvidence({ execution_id: executionId, action_id: continuation.action_id, agent_id: continuation.host_handle,
      tool_call: { name: continuation.host_action, arguments: continuation.arguments }, raw_result_text: 'Method ID corrected', status: 'observed' }),
  });
  assert.equal((await recordReadingEvent(restored, event)).status, 'pending_review');
});


test('Codex Editor correlates only the assigned instruction path and exact structured arguments', async t => {
  const { f, template, session, runRoot, accept, resultEvent } = await startSyntheticDrafting(t, { codex: true });
  await accept(session, await nextReadingAction(session), 'zh-CN', template.views[1]);
  const action = await nextReadingAction(session);
  const path = join(runRoot, 'instructions', 'presentation.txt');
  assert.equal(action.arguments.message, path);
  const observation = observe({ ...action, arguments: { ...action.arguments, message: '\n' + path + ' ' } });
  const event = { ...resultEvent(action, observation), kind: 'host_observation' };
  const malformed = { ...observation, tool_call: { ...observation.tool_call, arguments: { ...action.arguments, message: path.slice(0, -1) } } };
  await assert.rejects(() => recordReadingEvent(session, { ...event, observation: malformed }), /OBSERVATION_CORRELATION_MISMATCH/);
  await assert.rejects(() => recordReadingEvent(session, { ...event, observation: { ...malformed, editor_dispatch_recovery: { authorization_id: 'legacy-repair' } } }), /OBSERVATION_CORRELATION_MISMATCH/);
  const wrongContext = { ...observation, tool_call: { ...observation.tool_call, arguments: { ...observation.tool_call.arguments, fork_turns: 'all' } } };
  await assert.rejects(() => recordReadingEvent(session, { ...event, observation: wrongContext }), /OBSERVATION_CORRELATION_MISMATCH/);
  await recordReadingEvent(session, event);

  const restored = await resumeReadingSession({ runRoot });
  await recordReadingEvent(restored, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  await writeFile(join(runRoot, 'native', 'presentation.json'), JSON.stringify(template.editor));
  assert.equal((await recordReadingEvent(restored, resultEvent(action, observation))).status, 'pending_review');
});

// Synthetic scenarios continue past each stage reminder.
function continueAfterReminder(session, { run_id, boundary_id, pause_id }) {
  if (!pause_id) return nextAction(session);
  return nextAction(session, { pauseReply: { run_id, boundary_id, pause_id, user_reply: '继续', mode: 'relayed' } });
}

async function nextReadingAction(session) {
  const action = await nextAction(session);
  return action.kind === 'compaction-reminder' ? continueAfterReminder(session, action) : action;
}

test('generates distinct authorized tasks and bounded checkpoint slots from the input identities', () => {
  const input = { role_artifacts: ['a', 'b', 'c', 'd', 'e', 'f'] };
  const result = buildReadingSessionTasks({ runId: 'run1', scientificInput: input, sourceLanguage: 'en', checkpointCount: 4 });
  assert.deepEqual(Object.entries(result.scienceTasks).map(([key, task]) => [key, task.role, task.artifact_id]), [
    ['evidence', 'evidence', 'a'],
    ['methods', 'methods', 'b'],
    ['results', 'results', 'c'],
    ['interpretation', 'interpretation', 'd'],
    ['scientific-reading', 'scientific-reading', 'e'],
    ['integration', 'integration', 'f'],
  ]);
  assert.equal(result.taskBindings.en.role, 'english-writer');
  assert.equal(result.taskBindings['zh-CN'].role, 'translation');
  assert.equal(result.taskBindings.presentation.role, 'reading-editor');
  assert.equal(result.checkpoints.length, 4);
  assert.equal(result.taskBindings['review-r2'], undefined);
  assert.equal(new Set(result.authorizedBindings.map(row => row.artifact_path)).size, result.authorizedBindings.length);
});

test('session requires explicit source and authorization and rejects nonexistent recovery', async () => {
  await assert.rejects(() => createReadingSession({}), /READING_SESSION_INPUT_INVALID/);
  await assert.rejects(() => resumeReadingSession({ runRoot: '' }), /READING_SESSION_ROOT_INVALID/);
});

async function configuredFixture(t, { systemTemp = false, codex = false, host = 'test-host', retainedSource, evalRetention, reuseRoot, sourceName } = {}) {
  const base = retainedSource ? join(process.cwd(), '.tmp', 'apa-review-scoped-repair-live')
    : systemTemp ? tmpdir() : join(process.cwd(), '.tmp', 'apa-session-enrichment-20261030');
  await mkdir(base, { recursive: true });
  const root = reuseRoot ?? await mkdtemp(join(base, 'session-test-'));
  if (!retainedSource && !reuseRoot) t.after(() => rm(root, { recursive: true, force: true }));
  if (systemTemp && !reuseRoot) await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  await mkdir(join(root, 'config'), { recursive: true });
  const parser = join(root, 'mineru'), bin = join(parser, 'venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, process.platform === 'win32' ? 'python.exe' : 'python'), 'synthetic');
  await writeFile(join(parser, 'config.yaml'), 'synthetic');
  const dispatch = { tool: 'Agent', model_argument: 'model', effort_argument: 'effort', instruction_argument: 'prompt', task_name_argument: 'description', fresh_context: null, result_handle: { source: 'text', pattern: '"agent_id":"([^"]+)"' } };
  if (codex) Object.assign(dispatch, { tool: 'collaboration.spawn_agent', instruction_argument: 'message', task_name_argument: 'task_name', fresh_context: { argument: 'fork_turns', value: 'none' } });
  const profile = { schema_version: 'apa-host-profile-1.0', host, detected_at: '2026-10-30T10:00:00Z', session: { model: 'm', reasoning_effort: 'high' }, models: [{ model: 'm', reasoning_efforts: ['high'] }], dispatch, sources: { session: 'system-context', models: 'tool-schema', dispatch: 'tool-schema' } };
  const choice = { mode: 'explicit', model: 'm', reasoning_effort: 'high' };
  const config = { schema_version: 'apa-local-config-1.0', models: { science: choice, overrides: {}, roles: Object.fromEntries(['english-writer', 'chinese-writer', 'translation', 'reading-editor', 'independent-verifier'].map(role => [role, choice])) }, paths: { runs: 'runs', parse: 'parse', candidates: 'candidates' }, parser: { runtime_home: parser }, reading: { source_language: 'en', presentation_mode: 'reading-editor' }, writing_skills: Object.fromEntries(['nature-writing', 'nature-polishing', 'nature-shared', 'humanizer', 'humanizer-zh', 'stss'].map(key => [key, { enabled: false }])), host: { name: profile.host, dispatch } };
  if (evalRetention) {
    config.paths = { runs: 'Eval/apa-v3/runs', parse: 'Eval/apa-v3/parse', candidates: 'Eval/apa-v3/reading' };
    await writeFile(join(root, 'AGENTS.md'), evalRetention === 'automatic' ? '- 本库启用 APA 新运行发布后 Eval 自动回收。\n' : 'Synthetic isolated vault.\n');
  }
  await writeFile(join(root, 'config', 'apa.local.json'), JSON.stringify(config));
  await mkdir(join(root, 'Clippings'), { recursive: true });
  const bytes = retainedSource ? await readFile(retainedSource) : Buffer.from(sourceName ? 'synthetic source ' + sourceName : 'synthetic source');
  const source = join(root, 'Clippings', sourceName ?? 'paper.pdf'); await writeFile(source, bytes);
  const sourceHash = createHash('sha256').update(bytes).digest('hex');
  const scientificInput = { profile: 'reading-first-1.0', identity: { run_id: 'run', paper_id: 'pap_' + (sourceName ? sourceHash.slice(0, 32) : 'a'.repeat(32)) }, sources: [{ id: 'paper', path: source, sha256: 'sha256:' + sourceHash, byte_length: bytes.length }], context: 'synthetic', role_artifacts: ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration'] };
  const evidence = { current_host: { name: profile.host, reference: 'test session' }, dispatch: { source: 'tool-schema', tool: dispatch.tool, reference: 'test schema' }, fresh_context: { source: 'host-docs', reference: 'test host docs', blank_context: true }, file_read: { status: 'pass', reference: 'test read' }, input: { status: 'pass', reference: 'test source and parser' } };
  if (codex) evidence.fresh_context = { source: 'tool-schema', reference: 'test schema', ...dispatch.fresh_context };
  const observedTool = { status: 'pass', source: 'tool-declaration', reference: 'synthetic', method: 'synthetic declaration', observation: 'declared available' };
  evidence.results_tools = { python: { ...observedTool, path: join(bin, process.platform === 'win32' ? 'python.exe' : 'python') }, libraries: { ...observedTool, names: ['fitz'] }, visual_read: observedTool, file_read: observedTool };
  return { root, runsDirectory: config.paths.runs, profile, evidence, options: { repoRoot: root, runId: 'run', scientificInput, sourceLanguage: 'en', authorizationId: 'test', deadline: '2099-01-01T00:00:00Z', maxCalls: 8, maxTotalCalls: 14, sessionContext: { model: 'm', effort: 'high' }, hostProfile: profile, evidence, includeRepairs: true } };
}

async function codexMigrationFixture(t, createSource = createFrozenReading22, withEvidenceInventory = false) {
  const f = await configuredFixture(t, { systemTemp: true, host: 'claude-code' });
  f.profile.capabilities = { task_continuation: continuationCapability() };
  const source = await createSource(f.options), oldRoot = join(f.root, 'runs', 'run');
  const statePath = root => join(root, 'control', 'science-state.json');
  const accept = async (session, root, action, value, handle) => {
    const observation = observe(action, handle);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    if (value === undefined) return;
    await mkdir(join(root, 'native'), { recursive: true });
    await writeFile(join(root, 'native', action.role + '.json'), JSON.stringify(value));
    await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  };
  for (const role of ['evidence', 'methods']) {
    const action = await nextReadingAction(source);
    assert.equal(action.role, role);
    await accept(source, oldRoot, action, role === 'evidence' && withEvidenceInventory ? { role, ...fixtureEvidence } : { role });
  }
  const stopped = await nextReadingAction(source);
  const handle = 'stopped-results';
  await accept(source, oldRoot, stopped, undefined, handle);
  const executionId = 'old-results-continuation';
  await recordReadingEvent(source, { kind: 'continuation-intent', action_id: stopped.action_id, execution_id: executionId, message: 'Finish the original Results output.' });
  const continued = await nextReadingAction(source);
  await recordReadingEvent(source, { kind: 'continuation-receipt', execution_id: executionId, observation: withEvidence({ execution_id: executionId,
    action_id: continued.action_id, agent_id: handle, tool_call: { name: continued.host_action, arguments: continued.arguments }, raw_result_text: 'continuation delivered', status: 'observed' }) });
  const oldState = await readFile(statePath(oldRoot));
  const old = JSON.parse(oldState);
  const transcript = join(f.root, 'claude.jsonl');
  const stopCall = { type: 'assistant', uuid: 'stop-call', sessionId: 'old-session', timestamp: new Date(Date.now() + 1000).toISOString(), message: { content: [{ type: 'tool_use', id: 'stop', name: 'TaskStop', input: { task_id: handle } }] } };
  const stopResult = { type: 'user', parentUuid: stopCall.uuid, sessionId: stopCall.sessionId, timestamp: stopCall.timestamp, message: { content: [{ type: 'tool_result', tool_use_id: 'stop', content: JSON.stringify({ task_id: handle, task_type: 'local_agent', message: 'Successfully stopped task: ' + handle }) }] } };
  await writeFile(transcript, [stopCall, stopResult].map(JSON.stringify).join('\n'));
  const dispatch = { ...f.profile.dispatch, tool: 'collaboration.spawn_agent', effort_argument: 'reasoning_effort', instruction_argument: 'message', task_name_argument: 'task_name', fresh_context: { argument: 'fork_turns', value: 'none' } };
  const hostProfile = { ...f.profile, host: 'codex', dispatch, capabilities: undefined };
  const evidence = { ...f.evidence, current_host: { ...f.evidence.current_host, name: 'codex' }, dispatch: { ...f.evidence.dispatch, tool: dispatch.tool }, fresh_context: { source: 'tool-schema', reference: 'test schema', ...dispatch.fresh_context } };
  const configPath = join(f.root, 'config', 'apa.local.json');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  await writeFile(configPath, JSON.stringify({ ...config, host: { name: 'codex', dispatch } }));
  const scienceMigration = { sourceRunId: 'run', sourceCheckpoint: old.fingerprint, transcript, stopResultLine: 2, userReply: '确认' };
  const { scientificInput, sourceLanguage, maxCalls, maxTotalCalls, includeRepairs, ...input } = f.options;
  const options = { ...input, maxTotalCalls, runId: 'run-codex', authorizationId: 'migration-test', hostProfile, evidence, scienceMigration };
  return { f, accept, options, statePath, oldRoot, newRoot: join(f.root, 'runs', 'run-codex'), oldState, old, stopped };
}

test('Codex migration resumes at Results, preserves the original evidence and charges the stopped execution', async t => {
  const { f, accept, options, statePath, oldRoot, newRoot, oldState, old, stopped } = await codexMigrationFixture(t);
  const { scienceMigration, maxTotalCalls, hostProfile, evidence } = options;
  await assert.rejects(() => createReadingSession({ ...options, scienceMigration: { ...scienceMigration, stopResultLine: 1 } }), { code: 'SCIENCE_MIGRATION_STOP_INVALID' });
  await assert.rejects(() => createReadingSession({ ...options, maxTotalCalls: maxTotalCalls + 1 }), { code: 'SCIENCE_MIGRATION_SOURCE_INVALID' });
  let migrated = await createReadingSession(options);
  const content = await scienceOutputs(f, null, 'run-codex');
  for (const role of ['results', 'interpretation', 'scientific-reading', 'integration']) {
    const action = await nextReadingAction(migrated);
    assert.equal(action.role, role);
    assert.equal(action.host_action, 'collaboration.spawn_agent');
    if (role === 'results') {
      assert.equal(action.summary.budget.total_used, 5);
      assert.equal(action.summary.budget.remaining_total, 9);
      assert.equal(action.summary.budget.continuations, 1);
      const state = JSON.parse(await readFile(statePath(newRoot), 'utf8')).data;
      assert.equal(state.prepared.runControl.reading_first_binding.configured_setup.instruction_profile, 'configured-reading-2.2');
      assert.deepEqual(state.entries.evidence.receipt, old.data.entries.evidence.receipt);
      assert.deepEqual(state.entries.methods.receipt, old.data.entries.methods.receipt);
      assert.notEqual(action.action_id, stopped.action_id);
    }
    await accept(migrated, newRoot, action, content(role));
  }
  migrated = await resumeReadingSession({ runRoot: newRoot });
  await recordReadingEvent(migrated, { kind: 'runtime-evidence', hostProfile, evidence });
  const writer = await nextReadingAction(migrated);
  assert.equal(writer.action, 'dispatch');
  assert.equal(writer.stage, 'reading');
  assert.equal(writer.summary.budget.total_used, 9);
  assert.deepEqual(await readFile(statePath(oldRoot)), oldState);
});

async function createFrozenReading24WithoutRevision(options) {
  const checkout = join(options.repoRoot, 'frozen-reading-24-without-revision');
  const codeRoot = fileURLToPath(new URL('../../', import.meta.url));
  for (const path of ['scripts', 'Schema', 'prompts', 'docs/apa-v3', 'Templates/apa-v3', 'package.json']) {
    await cp(join(codeRoot, path), join(checkout, path), { recursive: true });
  }
  const path = join(checkout, 'scripts/lib/reading-profiles.mjs');
  const current = await readFile(path, 'utf8');
  const historical = current.replace(/^export const CURRENT_REVISION_SUBMISSION = .+;/m,
    'export const CURRENT_REVISION_SUBMISSION = undefined;');
  assert.notEqual(historical, current);
  await writeFile(path, historical);
  await freezeLegacyIntake(checkout);
  const { prepareReadingSessionExecution } = await import(pathToFileURL(join(checkout, 'scripts/v3/reading-session-cli.mjs')).href);
  return createReadingSession(options, await prepareReadingSessionExecution(options));
}

for (const [createSource, revision] of [
  [createFrozenRevision11Reading24, 'reading-revision-1.1'],
  [async options=>{
    const checkout=join(options.repoRoot,'frozen-reading-24-revision-13');
    for (const path of ['scripts','Schema','prompts','docs/apa-v3','Templates/apa-v3','package.json']) {
      await cp(join(fileURLToPath(new URL('../../',import.meta.url)),path),join(checkout,path),{recursive:true});
    }
    await freezeReadingRevision(checkout,'reading-revision-1.3');
    return createReadingSession(await claimFixtureReading(options,{checkout}));
  },'reading-revision-1.3'],
  [createFixtureReading, 'reading-revision-1.4'],
  [createFrozenReading24WithoutRevision, undefined],
]) test('Codex migration preserves 2.4 revision: ' + (revision ?? 'absent'), async t => {
  const { options, statePath, oldRoot, newRoot, oldState, old, stopped } = await codexMigrationFixture(t, createSource, revision !== undefined);
  const binding = envelope => envelope.data.prepared.runControl.reading_first_binding.configured_setup;
  assert.equal(binding(old).revision_submission_profile, revision);
  await createReadingSession(options);
  const saved = JSON.parse(await readFile(statePath(newRoot), 'utf8'));
  assert.equal(binding(saved).instruction_profile, 'configured-reading-2.4');
  assert.equal(binding(saved).revision_submission_profile, revision);
  assert.equal(binding(saved).language_handoff, binding(old).language_handoff);
  for (const role of ['evidence', 'methods']) assert.deepEqual(saved.data.entries[role].receipt, old.data.entries[role].receipt);

  const reopened = await resumeReadingSession({ runRoot: newRoot });
  await recordReadingEvent(reopened, { kind: 'runtime-evidence', hostProfile: options.hostProfile, evidence: options.evidence });
  const results = await nextReadingAction(reopened);
  assert.equal(results.role, 'results');
  assert.equal(results.host_action, 'collaboration.spawn_agent');
  assert.notEqual(results.action_id, stopped.action_id);
  assert.equal(results.summary.budget.total_used, 5);
  assert.equal(results.summary.budget.remaining_total, 9);
  assert.equal(results.summary.budget.continuations, 1);
  const instruction = await readFile(results.arguments.message, 'utf8');
  const payload = JSON.parse(instruction.split('\n\n').at(-2));
  assert.deepEqual(payload.result_module_inventory, revision === undefined ? undefined : fixtureInventory);
  assert.deepEqual(payload.upstream.evidence.receipt, old.data.entries.evidence.receipt);
  assert.equal(payload.upstream.evidence.artifact_root, oldRoot);
  if (revision === undefined) assert.doesNotMatch(instruction, /Frozen submission profile:/);
  else assert.ok(instruction.includes('Frozen submission profile: ' + revision + '.'));
  assert.deepEqual(await readFile(statePath(oldRoot)), oldState);
});

test('Codex migration rejects an unsupported 2.4 revision before dispatch', async t => {
  const { options, statePath, oldRoot, newRoot, old } = await codexMigrationFixture(t, createFixtureReading, true);
  const revision = 'reading-revision-9.9';
  old.data.prepared.runControl.reading_first_binding.configured_setup.revision_submission_profile = revision;
  old.data.brokerConfig.run_controls[0].reading_first_binding.configured_setup.revision_submission_profile = revision;
  old.fingerprint = readingRuntime.fingerprintReadingFirst(old.data);
  const fixtureBytes = JSON.stringify(old);
  await writeFile(statePath(oldRoot), fixtureBytes);
  await assert.rejects(() => createReadingSession({
    ...options, scienceMigration: { ...options.scienceMigration, sourceCheckpoint: old.fingerprint },
  }), { code: 'READING_REVISION_PROFILE_UNSUPPORTED' });
  await assert.rejects(() => readFile(statePath(newRoot)), { code: 'ENOENT' });
  assert.equal(await readFile(statePath(oldRoot), 'utf8'), fixtureBytes);
});

test('session summary exposes source matches from preparation and after recovery', async t => {
  const f = await configuredFixture(t, { systemTemp: true });
  const raw = join(f.root, 'Raw');
  await mkdir(join(raw, 'possible'), { recursive: true });
  await copyFile(f.options.scientificInput.sources[0].path, join(raw, 'same-bytes.pdf'));
  await writeFile(join(raw, 'possible', 'paper.pdf'), 'different source bytes');
  const session = await createFrozenReading22(f.options);
  const first = (await nextReadingAction(session)).summary;
  const resumed = await resumeReadingSession({ runRoot: join(f.root, 'runs', 'run') });
  const recovered = (await nextReadingAction(resumed)).summary;
  const matches = first.raw_source_matches;
  assert.equal(matches.exact_count, 1);
  assert.equal(matches.exact_examples[0].raw_path, 'Raw/same-bytes.pdf');
  assert.equal(matches.possible_count, 1);
  assert.equal(matches.possible_examples[0].basis, 'filename');
  assert.deepEqual(recovered.raw_source_matches, matches);
  for (const summary of [first, recovered]) assert.ok(Buffer.byteLength(JSON.stringify(summary), 'utf8') <= 8192);
});

test('science intent survives recovery and is never automatically dispatched twice', async t => {
  const f = await configuredFixture(t);
  let session = await createFrozenReading22(f.options);
  const first = await nextReadingAction(session);
  assert.equal(first.action, 'dispatch');
  assert.equal(first.role, 'evidence');
  session = await resumeReadingSession({ runRoot: join(f.root, 'runs', 'run') });
  assert.equal((await nextReadingAction(session)).kind, 'runtime-evidence');
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const pending = await nextReadingAction(session);
  assert.equal(pending.action, 'reconcile');
  assert.equal(pending.action_id, first.action_id);
  const observation = observe(first, 'host-evidence');
  await recordReadingEvent(session, { kind: 'host_observation', action_id: first.action_id, observation });
  assert.equal((await nextReadingAction(session)).action, 'wait');
  const progress = { action_id: first.action_id, agent_id: 'host-evidence', raw_result_text: 'working', tool_call: { name: 'query', arguments: {} } };
  const progressEvent = { kind: 'host_update', action_id: first.action_id, host_event_id: 'event-1', observation: withEvidence(progress) };
  assert.deepEqual(await recordReadingEvent(session, progressEvent), await recordReadingEvent(session, progressEvent));
  await assert.rejects(() => recordReadingEvent(session, { ...progressEvent, observation: withEvidence({ ...progress, raw_result_text: 'changed' }) }), /SCIENCE_HOST_EVENT_CONFLICT/);
  await mkdir(join(f.root, 'runs', 'run', 'native'), { recursive: true });
  await writeFile(join(f.root, 'runs', 'run', 'native', 'evidence.json'), JSON.stringify({ role: 'evidence', ...fixtureEvidence, text: 'synthetic' }));
  await recordReadingEvent(session, { kind: 'result', action_id: first.action_id, observation });
  assert.equal((await nextReadingAction(session)).role, 'methods');
});

test('resumed preflight uses the frozen host and verifies the current main session', async t => {
  const f = await configuredFixture(t);
  const wrongSession = { ...f.profile, session: { model: 'other', reasoning_effort: 'high' } };
  let session = await createFrozenReading22({ ...f.options, hostProfile: wrongSession });
  assert.equal((await nextReadingAction(session)).kind, 'runtime-evidence');
  assert.equal((await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence })).status, 'pass');
  assert.equal((await nextReadingAction(session)).action, 'dispatch');
  const configPath = join(f.root, 'config', 'apa.local.json');
  const config = JSON.parse(await readFile(configPath, 'utf8')); config.host.name = 'changed-host';
  await writeFile(configPath, JSON.stringify(config));
  session = await resumeReadingSession({ runRoot: join(f.root, 'runs', 'run') });
  const changedProfile = { ...f.profile, host: 'changed-host' };
  const changedEvidence = { ...f.evidence, current_host: { name: 'changed-host', reference: 'test changed host' } };
  assert.equal((await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: changedProfile, evidence: changedEvidence })).status, 'blocked');
  assert.equal((await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: wrongSession, evidence: f.evidence })).status, 'pass');
  assert.equal((await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence })).status, 'pass');
  assert.equal((await nextReadingAction(session)).action, 'reconcile');
});

test('synthetic host runs both drafts, editor, candidate and review through the session', async t => {
  const f = await configuredFixture(t, { systemTemp: true });
  const earlier = await readingFirstPublicationFixture(t, { vaultRoot: f.root, evidenceMode: 'actual', generation: 'prior-one-step-cli',
    runId: 'run_' + 'c'.repeat(32), paperId: 'pap_' + 'c'.repeat(32) });
  assert.equal((await applyBilingualPublication(applyReadingFirstFixture(earlier))).status, 'committed');
  const template = await configuredSessionTemplate(t);
  let session = await createFrozenReading22(f.options);
  const runRoot = join(f.root, 'runs', 'run'), content = await scienceOutputs(f, template.presentationCatalog);
  const accept = async (action, nativePath, value) => {
    const observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', nativePath + '.json'), JSON.stringify(value));
    return recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  };
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session);
    assert.equal(action.action, 'dispatch');
    await accept(action, action.role, content(action.role));
  }
  let action = await nextReadingAction(session);
  assert.equal(action.stage, 'reading');
  const writerObservation = observe(action);
  await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation: writerObservation });
  const update = { kind: 'host_update', action_id: action.action_id, agent_id: 'host-' + action.action_id, raw_result_text: 'working', tool_call: { name: 'query', arguments: {} } };
  const updateEvent = { kind: 'host_update', action_id: action.action_id, host_event_id: 'progress-1', observation: withEvidence(update) };
  assert.deepEqual(await recordReadingEvent(session, updateEvent), await recordReadingEvent(session, updateEvent));
  await assert.rejects(() => recordReadingEvent(session, { ...updateEvent, observation: withEvidence({ ...update, raw_result_text: 'changed' }) }), /REQUEST_EVENT_CONFLICT/);
  await writeFile(join(runRoot, 'native', 'en.json'), JSON.stringify(template.views[0]));
  const writerResult = await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation: writerObservation });
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  assert.deepEqual(await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation: writerObservation }), writerResult);
  action = await nextReadingAction(session);
  assert.equal(action.stage, 'reading');
  await accept(action, 'zh-CN', template.views[1]);
  action = await nextReadingAction(session);
  assert.equal(action.stage, 'reading');
  await accept(action, 'presentation', template.editor);
  assert.equal((await nextReadingAction(session)).kind, 'render-assets');
  const source = f.options.scientificInput.sources[0];
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const reviewBoundary = await nextAction(session);
  assert.equal(reviewBoundary.action, 'await-user'); assert.equal(reviewBoundary.kind, 'compaction-reminder'); assert.equal(reviewBoundary.boundary_id, 'before-review');
  assert.match(reviewBoundary.message, /请压缩上下文/);
  assert.ok(reviewBoundary.compaction_prompt.includes(JSON.stringify(source.path)));
  const reviewCapsule = JSON.parse(reviewBoundary.compaction_prompt.split('\n\n').find(part => part.startsWith('{')));
  assert.equal(reviewCapsule.presentation_profile, 'reading-editor-1.4');
  assert.equal(reviewCapsule.candidate_paths.length, 2);
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  // 2.2 reloads the persisted render parameters, so recovery needs no new render input; a new process reminds once more.
  assert.equal((await nextAction(session)).kind, 'compaction-reminder');
  action = await nextAction(session);
  assert.equal(action.stage, 'reading');
  await accept(action, 'review', template.review);
  const done = await nextReadingAction(session);
  assert.equal(done.action, 'complete');
  assert.equal(done.status, 'reading_complete');
  assert.equal(done.publishable, false);
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  assert.equal((await nextReadingAction(session)).status, 'reading_complete');
  const sharedPath = join(f.root, earlier.candidate.supportNotes[0].path);
  const oldShared = await readFile(sharedPath, 'utf8');
  await writeFile(sharedPath, oldShared.replace('<!-- AUTO:END shared-knowledge -->',
    'Retain this in-region edit.\n<!-- AUTO:END shared-knowledge -->') + '\nRetain this personal addition.\n');
  const original = await inspectReadingFirstPublicationSource(done.publication_source);
  const resourceFile = join(f.root, 'one-step-resources.json');
  await writeFile(resourceFile, JSON.stringify([
    { path: original.presentation.source_pdf, source_path: source.path, sha256: source.sha256, byte_length: source.byte_length },
    ...original.results_resource_manifest.resources.map(({ path, source_path, sha256, byte_length }) => ({ path, source_path, sha256, byte_length })),
  ]));
  const staging = join(f.root, '.tmp', 'reading-first-candidates'), before = (await readdir(staging)).sort();
  assert.ok(before.length > 0);
  const unrelated = join(staging, 'unowned-fixture');
  await mkdir(unrelated);
  await writeFile(join(unrelated, 'keep.txt'), 'unrelated bytes');
  const controlRoot = join(runRoot, 'control');
  const snapshots = async () => {
    const entries = await readdir(controlRoot, { recursive: true, withFileTypes: true });
    const files = entries.filter(entry => entry.isFile()).map(entry => relative(controlRoot, join(entry.parentPath, entry.name))).sort();
    return Promise.all(files.map(async name => [name, await readFile(join(controlRoot, name))]));
  };
  const controlBefore = await snapshots();
  const cli = fileURLToPath(new URL('../../scripts/v3/bilingual.mjs', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [cli, 'publish', '--vault-root', f.root, '--run', 'run',
    '--run-root', runRoot, '--generation', 'one-step-cli', '--resources', resourceFile,
    '--authorization-id', 'owned-session-cli', '--user-reply', '发布']);
  const published = JSON.parse(stdout);
  assert.equal(published.status, 'committed', stdout);
  assert.equal(JSON.parse(stderr).event, 'publication-inventory');
  assert.equal((await readFile(published.rebase_record_path, 'utf8')).includes(original.recipe.recipe_fingerprint), true);
  assert.deepEqual(await readdir(staging), ['unowned-fixture']);
  assert.equal(await readFile(join(unrelated, 'keep.txt'), 'utf8'), 'unrelated bytes');
  assert.ok(before.every(name => published.runtime_cleanup.removed.some(path => path.startsWith(`.tmp/reading-first-candidates/${name}/`))));
  assert.ok(published.runtime_cleanup.archives.some(item => item.kind === 'reading-host-record'));
  assert.deepEqual(await snapshots(), controlBefore);
  assert.match(await readFile(sharedPath, 'utf8'), /Retain this in-region edit/);
  assert.match(await readFile(sharedPath, 'utf8'), /Retain this personal addition/);
});

test('synthetic science completes in dependency order and restores the pending writer', async t => {
  const f = await configuredFixture(t);
  let session = await createFrozenReading22(f.options);
  const content = await scienceOutputs(f), seen = [];
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session);
    assert.equal(action.action, 'dispatch');
    seen.push(action.role);
    const observation = observe(action, `host-${action.role}`);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(f.root, 'runs', 'run', 'native', action.role + '.json'), JSON.stringify(content(action.role)));
    await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  }
  assert.deepEqual(seen, ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration']);
  const writer = await nextReadingAction(session);
  assert.equal(writer.action, 'dispatch');
  assert.equal(writer.stage, 'reading');
  session = await resumeReadingSession({ runRoot: join(f.root, 'runs', 'run') });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const pending = await nextReadingAction(session);
  assert.equal(pending.action, 'reconcile');
  assert.equal(pending.action_id, writer.action_id);
});

test('accepted result with failed checkpoint remains recoverable without redispatch', async t => {
  const f = await configuredFixture(t), template = await configuredSessionTemplate(t);
  let session = await createFrozenReading22(f.options);
  const runRoot = join(f.root, 'runs', 'run'), content = await scienceOutputs(f, template.presentationCatalog);
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session), observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', action.role + '.json'), JSON.stringify(content(action.role)));
    await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  }
  const action = await nextReadingAction(session), observation = observe(action);
  await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
  await writeFile(join(runRoot, 'native', 'en.json'), JSON.stringify(template.views[0]));
  const occupied = join(runRoot, 'control', 'reading-checkpoint-7.json');
  await writeFile(occupied, 'test interference');
  await assert.rejects(() => recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation }));
  assert.equal((await nextReadingAction(session)).code, 'READING_SESSION_RESTORE_REQUIRED');
  await assert.rejects(() => resumeReadingSession({ runRoot }), /CHECKPOINT_ORPHAN/);
  await unlink(occupied);
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  assert.equal((await nextReadingAction(session)).action, 'wait');
  const accepted = await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  assert.ok(accepted.receipt);
  assert.equal((await nextReadingAction(session)).stage, 'reading');
});

test('large checkpoint history restores the original issued action within a bounded heap', async t => {
  const { f, session, runRoot } = await startSyntheticDrafting(t, {
    useDefaultProfile: true, sessionOptions: { maxControlCheckpoints: 84 },
  });
  const issued = await nextReadingAction(session);
  assert.equal(issued.action, 'dispatch');
  assert.equal(issued.summary.task.id, 'zh-CN');
  const { data } = JSON.parse(await readFile(join(runRoot, 'control/science-state.json'), 'utf8'));
  const broker = createOwnedArtifactBroker(data.brokerConfig);
  const controls = data.brokerConfig.authorized_bindings.filter(row =>
    /^control\/reading-checkpoint-\d+\.json$/.test(row.artifact_path));
  let prior;
  for (const row of controls) {
    const record = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'reading-checkpoint-' + row.revision });
    if (!record) break;
    prior = record;
  }
  const { checkpoint_fingerprint, ...history } = JSON.parse(prior.bytes);
  const initialLedger = history.state.executionLedger;
  assert.equal(initialLedger.at(-1).status, 'issued');
  assert.equal(initialLedger.at(-1).execution_id, issued.action_id);
  history.state.reviewScopeNotes = [{ detail: 'x'.repeat(2 * 1024 * 1024) }];
  for (const row of controls.slice(Number(prior.receipt.revision), Number(prior.receipt.revision) + 64)) {
    history.state.reviewScopeNotes.push({ detail: row.revision });
    await commitOwnedArtifact({ artifactRoot: runRoot, dispatchContext: broker.dispatchContext,
      capability: broker.issueCapability({ runId: 'run', actorId: row.actor_id, role: row.role, artifactPath: row.artifact_path, revision: row.revision }),
      artifact: { artifact_id: 'reading-checkpoint-' + row.revision, content: JSON.stringify({ ...history, checkpoint_fingerprint: readingRuntime.fingerprintReadingFirst(history) }) },
      expectedRevision: row.revision });
  }
  const check = `
    const api = await import(process.argv[1]);
    const {runRoot, hostProfile, evidence} = JSON.parse(process.argv[2]);
    const resumed = await api.resumeReadingSession({runRoot});
    await api.recordReadingEvent(resumed, {kind:'runtime-evidence', hostProfile, evidence});
    const pending = await api.nextReadingAction(resumed);
    console.log(JSON.stringify({action:pending.action, action_id:pending.action_id, budget:pending.summary.budget}));
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--max-old-space-size=96', '--input-type=module', '--eval', check,
    new URL('../../scripts/v3/reading-session.mjs', import.meta.url).href, JSON.stringify({runRoot,hostProfile:f.profile,evidence:f.evidence})]);
  const pending = JSON.parse(stdout);
  assert.equal(pending.action, 'reconcile');
  assert.equal(pending.action_id, issued.action_id);
  assert.equal(pending.budget.total_used, initialLedger.length);
  assert.equal(pending.budget.total_limit, issued.summary.budget.total_limit);
});

test('frozen 3.0 stage pauses require a fresh reply across repeated advancement and a restart', async t => {
  const f = await configuredFixture(t, { systemTemp: true });
  const session = await createFixtureReadingV12(f.options);
  const action = await nextAction(session);
  const observation = observe(action);
  const runRoot = join(f.root, 'runs', 'run');
  await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
  await mkdir(join(runRoot, 'native'), { recursive: true });
  await writeFile(join(runRoot, 'native', 'evidence.json'), JSON.stringify({ role: 'evidence', ...fixtureEvidence }));
  await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });

  const paused = await nextAction(session);
  assert.equal(paused.boundary_id, 'evidence-accepted');
  assert.equal(paused.summary.budget.total_used, 1);
  assert.equal((await nextAction(session)).action, 'await-user');
  const resumed = await resumeReadingSession({ runRoot });
  await recordReadingEvent(resumed, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const restored = await nextAction(resumed);
  assert.equal(restored.action, 'await-user');
  assert.equal(restored.boundary_id, paused.boundary_id);
  assert.deepEqual(restored.summary.budget, paused.summary.budget);
});

test('stage reminders pause once per boundary and record nothing', async t => {
  const f = await configuredFixture(t);
  const session = await createFrozenReading22(f.options);
  const runRoot = join(f.root, 'runs', 'run'), content = await scienceOutputs(f);
  const statePath = join(runRoot, 'control', 'science-state.json');
  assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).data.prepared.runControl.reading_first_binding.compaction_policy, { profile: 'boundary-reminders-2.0' });
  const boundaries = [];
  for (let i = 0; i < 6; i++) {
    let action = await nextAction(session);
    if (action.kind === 'compaction-reminder') {
      assert.equal(action.action, 'await-user'); assert.match(action.message, /请压缩上下文/);
      boundaries.push(action.boundary_id);
      action = await nextAction(session);
    }
    assert.equal(action.action, 'dispatch');
    const observation = observe(action, 'host-' + action.role);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', action.role + '.json'), JSON.stringify(content(action.role)));
    await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  }
  const paused = await nextAction(session);
  assert.equal(paused.kind, 'compaction-reminder'); assert.equal(paused.boundary_id, 'before-writer');
  assert.ok(paused.compaction_prompt.includes(JSON.stringify(runRoot)));
  assert.deepEqual(boundaries, ['evidence-accepted', 'methods-results-accepted']);
  assert.equal(JSON.parse(await readFile(statePath, 'utf8')).data.compaction_reminders, undefined);
  const writer = await nextAction(session); assert.equal(writer.action, 'dispatch'); assert.equal(writer.stage, 'reading');
  const pending = await nextAction(session); assert.equal(pending.action, 'reconcile'); assert.equal(pending.action_id, writer.action_id);
});

test('control slot exhaustion blocks dispatch without changing the model-call budget', async t => {
  const f = await configuredFixture(t), session = await createFrozenReading22({ ...f.options, maxControlCheckpoints: 4 });
  const runRoot = join(f.root, 'runs', 'run'), content = await scienceOutputs(f);
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session);
    const observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', action.role + '.json'), JSON.stringify(content(action.role)));
    await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  }
  const blocked = await nextReadingAction(session);
  assert.equal(blocked.action, 'reconcile');
  assert.equal(blocked.code, 'CONTROL_CHECKPOINT_CAPACITY');
});

test('material editor issue receives one bounded repair and a second candidate', async t => {
  const f = await configuredFixture(t), template = await configuredSessionTemplate(t);
  let session = await createFrozenReading22(f.options);
  const runRoot = join(f.root, 'runs', 'run'), content = await scienceOutputs(f, template.presentationCatalog);
  const accept = async (action, path, value) => {
    const observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', path + '.json'), JSON.stringify(value));
    return recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  };
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session);
    await accept(action, action.role, content(action.role));
  }
  await accept(await nextReadingAction(session), 'en', template.views[0]);
  await accept(await nextReadingAction(session), 'zh-CN', template.views[1]);
  await accept(await nextReadingAction(session), 'presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const review = { ...template.review, issues: [{ severity: 'material', kind: 'presentation', detail: 'Clarify the finding overview.', repair_owner: 'editor', repair_scope: { status: 'located', section_ids: ['findings'], knowledge_ids: [], visual_ids: [], editor_fields: [] } }] };
  const first = await nextReadingAction(session);
  assert.equal((await accept(first, 'review', review)).status, 'revision_required');
  const editor = await nextReadingAction(session);
  assert.equal(editor.stage, 'reading');
  const revised = structuredClone(template.editor); revised.languages.en.overview[0].text = 'The supported finding and its limits are clear.';
  assert.equal((await accept(editor, 'presentation-r2', revised)).status, 'pending_review');
  const secondReview = await nextReadingAction(session);
  assert.equal(secondReview.stage, 'reading');
  assert.equal((await accept(secondReview, 'review-r2', template.review)).status, 'reading_complete');
  assert.equal((await nextReadingAction(session)).status, 'reading_complete');
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  assert.equal((await nextReadingAction(session)).status, 'reading_complete');
});

for (const scenario of ['wording','scientific','scientific-short','retain','number','unit','citation','figure','markdown-label','wikilink-label','age-unit','map-number','writer-fact','renderer-fact']) test('user revision separates request provenance and scientific recheck: '+scenario,async t=>{
  const scientific=scenario.startsWith('scientific');
  const f = await configuredFixture(t), template = await configuredSessionTemplate(t);
  const evidenceText=scenario==='markdown-label' ? 'See [12 mg](https://example.org/paper).'
    : scenario==='wikilink-label' ? 'See [['+template.presentationCatalog.source_pdf+'|Figure 1]].'
      : scenario==='age-unit' ? '小鼠高脂喂养 12 周。'
        : scenario==='map-number' ? 'The measured change was -2.5 mg.'
        : 'The change was -2.5 mg (12%). See Figure 1 and [the study](https://example.org/paper).';
  const changedFacts={number:['-2.5','-3.5'],unit:['mg','g'],citation:['/paper','/other'],figure:['Figure 1','Figure 2'],
    'markdown-label':['12 mg','13 g'],'wikilink-label':['Figure 1','Figure 2'],'age-unit':['12 周','12 周龄'],'map-number':['-2.5','-3.5']};
  template.editor.languages.en.overview[0].text=evidenceText;
  if (scenario==='map-number') template.editor.argument.claims[0].evidence.en=evidenceText;
  if (scenario==='writer-fact') {
    template.views[0].sections.find(row=>row.id==='findings').paragraphs[0]=evidenceText;
    template.editor.views_fingerprint=readingFirstViewsFingerprint(template.views);
  }
  let session = await createFrozenReading22(scenario==='retain' ? {...f.options,includeRepairs:false} : scenario==='scientific-short' ? {...f.options,maxCalls:5,maxTotalCalls:11} : f.options);
  const runRoot = join(f.root, 'runs', 'run'), content = await scienceOutputs(f, template.presentationCatalog);
  const accept = async (action, path, value) => {
    const observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', path + '.json'), JSON.stringify(value));
    return recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  };
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session);
    await accept(action, action.role, content(action.role));
  }
  await accept(await nextReadingAction(session), 'en', template.views[0]);
  await accept(await nextReadingAction(session), 'zh-CN', template.views[1]);
  await accept(await nextReadingAction(session), 'presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });

  await accept(await nextReadingAction(session),'review',template.review);
  const initial=await nextReadingAction(session);
  assert.equal(initial.status,'reading_complete');
  const original=await readFile(join(runRoot,'reading/review.json'));
  assert.equal((await recordReadingEvent(session,{kind:'inspect-candidate'})).status,'passed');
  const recorded=await recordReadingEvent(session,{kind:'user-revision',request:{
    revision_id:'user-overview',request:'Clarify the overview wording.',scientific,repair_owner:scenario==='writer-fact' ? 'writer' : scenario==='renderer-fact' ? 'renderer' : 'editor',
    ...(scenario==='renderer-fact' ? {affected_paths:[template.candidate.notes[0].path]} : {}),
    target_entries:scenario==='map-number' ? ['map'] : ['findings'],
    repair_scope:{status:'located',section_ids:['findings'],knowledge_ids:[],visual_ids:[],editor_fields:scenario==='map-number' ? ['map'] : []},
  }});
  if (scenario==='retain') {
    assert.equal(recorded.requires_authorization,true);
    assert.ok((await nextReadingAction(session)).zero_call_alternative);
    await recordReadingEvent(session,{kind:'retain-reviewed-candidate',revision_id:'user-overview'});
    const retained=await nextReadingAction(session);
    const source=await inspectReadingFirstPublicationSource(retained.publication_source);
    assert.equal(source.recipe.checkpoint.state.userRevisionWithdrawals.length,1);
    assert.equal(source.recipe.checkpoint.state.executionLedger.length,10);
    assert.equal(source.candidate.presentation_fingerprint,source.recipe.checkpoint.state.reviewedPresentationFingerprint);
    assert.equal((await recordReadingEvent(session,{kind:'inspect-candidate'})).status,'passed');
    const checkpoint=await readFile(retained.summary.state_ref);
    const cli=fileURLToPath(new URL('../../scripts/v3/reading-session-cli.mjs',import.meta.url));
    const output=await promisify(execFile)(process.execPath,[cli,'inspect-candidate','--run-root',runRoot,'--revision','1']);
    assert.equal(JSON.parse(output.stdout).status,'passed');
    assert.deepEqual(await readFile(retained.summary.state_ref),checkpoint);
    return;
  }
  if (scenario==='scientific') {
    assert.equal(recorded.requires_authorization,false);
    assert.equal(recorded.status,'revision_required');
  }
  if (scenario==='scientific-short') assert.equal(recorded.requires_authorization,true);
  if (scenario==='writer-fact') {
    const revised=structuredClone(template.views[0]);
    revised.sections.find(row=>row.id==='findings').paragraphs[0]=evidenceText.replace('12%','13%');
    const awaitable=await nextReadingAction(session);
    await assert.rejects(()=>accept(awaitable,'en-r2',revised),/USER_REVISION_FACT_CHANGED/);
    return;
  }
  if (scenario==='renderer-fact') {
    const note=template.candidate.notes[0];
    const marker=note.language==='en' ? '## Personal Notes' : '## 个人笔记';
    const existingTargets=[{path:note.path,bytes:Buffer.from(note.content.replace(marker,'Unsupported value 12 mg.\n\n'+marker)),managedHash:note.managedHash}];
    await recordReadingEvent(session,{kind:'renderer-repair',renderOptions:{targetRegistry:template.candidate.targetRegistry,existingTargets}});
    await assert.rejects(()=>nextReadingAction(session),/USER_REVISION_FACT_CHANGED/);
    return;
  }
  if (recorded.requires_authorization) {
    const action=await nextReadingAction(session);
    assert.equal(action.kind,'authorize-continuation');
    const plan=action.continuation;
    assert.equal(plan.includes_local_review,scientific);
    await recordReadingEvent(session,{kind:'authorize-continuation',authorization:{authorization_id:'user-overview-approved',
      reason:'Scoped revision',checkpoint_fingerprint:plan.checkpoint_fingerprint,issue_ids:plan.issue_ids,
      max_additional_calls:plan.recommended_additional_calls,max_additional_review_rounds:plan.max_additional_review_rounds}});
  } else assert.notEqual(scenario,'scientific-short');
  const revised=structuredClone(template.editor);
  if (changedFacts[scenario]) {
    const changed = evidenceText.replace(...changedFacts[scenario]);
    if (scenario==='map-number') revised.argument.claims[0].evidence.en=changed;
    else revised.languages.en.overview[0].text=changed;
    const result=await accept(await nextReadingAction(session),'presentation-r2',revised);
    assert.equal(result.rejection?.reason,'READING_FIRST_USER_REVISION_FACT_CHANGED');
    return;
  }
  revised.languages.en.overview[0].text=evidenceText.replace('The change was','The observed change was').replace('). See','); see');
  await accept(await nextReadingAction(session),'presentation-r2',revised);
  if (scientific) await accept(await nextReadingAction(session),'review-r2',template.review);
  const done=await nextReadingAction(session);
  assert.equal(done.status,'reading_complete');
  const source=await inspectReadingFirstPublicationSource(done.publication_source);
  assert.equal(source.recipe.checkpoint.state.reviews,scientific ? 2 : 1);
  assert.equal(source.recipe.checkpoint.state.user_revisions[0].source,'user');
  assert.deepEqual(await readFile(join(runRoot,'reading/review.json')),original);
  await readingRuntime.restoreReadingFirstPublicationSource(source.recipe);
  if (!scientific) {
    const bad=structuredClone(source.recipe);
    delete bad.checkpoint.state.userRevisionChecks;
    delete bad.checkpoint.checkpoint_fingerprint;
    bad.checkpoint.checkpoint_fingerprint=readingRuntime.fingerprintReadingFirst(bad.checkpoint);
    delete bad.recipe_fingerprint;
    bad.recipe_fingerprint=readingRuntime.fingerprintReadingFirst(bad);
    await assert.rejects(()=>readingRuntime.restoreReadingFirstPublicationSource(bad),/READING_FIRST_PUBLICATION_REVIEW_CHANGED/);
  }
  session=await resumeReadingSession({runRoot});
  await recordReadingEvent(session,{kind:'runtime-evidence',hostProfile:f.profile,evidence:f.evidence});
  assert.equal((await nextReadingAction(session)).status,'reading_complete');
});

test('explicit additional execution budget resumes the first scoped Writer repair', async t => {
  const f = await configuredFixture(t), template = await configuredSessionTemplate(t);
  f.profile.capabilities = { task_continuation: continuationCapability() };
  let session = await createFrozenReading22(f.options);
  const runRoot = join(f.root, 'runs', 'run'), science = await scienceOutputs(f, template.presentationCatalog);
  const accept = async (action, key, value) => {
    assert.equal(action.action, 'dispatch');
    const observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', key + '.json'), JSON.stringify(value));
    return recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  };
  const evidence = await nextReadingAction(session), evidenceHandle = 'host-' + evidence.action_id;
  await recordReadingEvent(session, { kind: 'host_observation', action_id: evidence.action_id, observation: observe(evidence) });
  const executionId = 'evidence-continue';
  await recordReadingEvent(session, { kind: 'continuation-intent', action_id: evidence.action_id, execution_id: executionId, message: 'Finish the original Evidence task.' });
  const continuation = await nextReadingAction(session);
  await recordReadingEvent(session, { kind: 'continuation-receipt', execution_id: executionId, observation: withEvidence({ execution_id: executionId,
    action_id: continuation.action_id, agent_id: evidenceHandle, tool_call: { name: continuation.host_action, arguments: continuation.arguments }, raw_result_text: 'continued', status: 'observed' }) });
  await accept(evidence, evidence.role, science(evidence.role));
  for (let i = 1; i < 6; i++) {
    const action = await nextReadingAction(session);
    await accept(action, action.role, science(action.role));
  }
  await accept(await nextReadingAction(session), 'en', template.views[0]);
  await accept(await nextReadingAction(session), 'zh-CN', template.views[1]);
  await accept(await nextReadingAction(session), 'presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const issue = { severity: 'material', kind: 'scientific_limitation', detail: 'Explain the bounded finding.', repair_owner: 'writer',
    affected_languages: ['en', 'zh-CN'], repair_scope: { status: 'located', section_ids: ['findings'], knowledge_ids: [], visual_ids: [], editor_fields: [] } };
  const first = await nextReadingAction(session);
  assert.equal((await accept(first, 'review', { ...template.review, issues: [issue] })).status, 'completed_with_limits');
  const terminal = await nextReadingAction(session);
  const baselineBytes = await readFile(terminal.summary.state_ref);
  const baseline = JSON.parse(baselineBytes);
  const inspection=await recordReadingEvent(session,{kind:'inspect-continuation'});
  assert.equal(inspection.can_continue,true);
  assert.equal(inspection.required_additional_calls,1);
  assert.equal(inspection.translation_allowance,0);
  assert.deepEqual(terminal.continuation,inspection);
  assert.equal(inspection.recommended_additional_calls,1+inspection.translation_allowance);
  const authorization = { authorization_id: 'user-approved-budget', reason: 'Approve the scoped repair and its reserve.',
    issue_ids:inspection.issue_ids,checkpoint_fingerprint:baseline.checkpoint_fingerprint,max_additional_calls:inspection.recommended_additional_calls,max_additional_review_rounds:0 };
  const approve = fields => recordReadingEvent(session, { kind: 'authorize-continuation', authorization: { ...authorization, ...fields } });
  await assert.rejects(() => approve({ issue_ids:['unknown'] }), /AUTHORIZATION_INVALID/);
  await assert.rejects(() => approve({ max_additional_calls:0 }), /BUDGET_INSUFFICIENT: 1/);
  await approve();
  await assert.rejects(() => approve({reason:'different'}), /AUTHORIZATION_CONFLICT/);
  assert.deepEqual(await readFile(terminal.summary.state_ref), baselineBytes);
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  await approve();
  const revised = structuredClone(template.views);
  revised[0].sections.find(row => row.id === 'findings').paragraphs[0] = 'This is the bounded synthetic finding.';
  revised[1].sections.find(row => row.id === 'findings').paragraphs[0] = '这个合成发现有明确的适用范围。';
  await accept(await nextReadingAction(session), 'en-r2', revised[0]);
  await accept(await nextReadingAction(session), 'zh-CN-r2', revised[1]);
  await accept(await nextReadingAction(session), 'presentation-r2', { ...template.editor, views_fingerprint: readingFirstViewsFingerprint(revised) });
  const local = await nextReadingAction(session);
  assert.match(await readFile(join(runRoot, 'instructions', 'review-r2.txt'), 'utf8'), /Explain the bounded finding/);
  await accept(local, 'review-r2', template.review);
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const done = await nextReadingAction(session);
  assert.equal(done.status, 'reading_complete');
  assert.equal(done.summary.budget.total_used, 15);
  assert.equal(done.summary.budget.original_total_limit, 14);
  assert.equal(done.summary.budget.additional_used, 1);
  const prepared = await inspectReadingFirstPublicationSource(done.publication_source);
  assert.equal(prepared.recipe.checkpoint.state.reviews, 2);
  assert.deepEqual(prepared.recipe.checkpoint.state.executionLedger.slice(0, 11), baseline.state.executionLedger);
  assert.equal(prepared.recipe.binding.max_total_calls, 14);
  await readingRuntime.restoreReadingFirstPublicationSource(prepared.recipe);
  const legacy=structuredClone(prepared.recipe);
  const [row]=legacy.checkpoint.state.continuationAuthorizations;
  delete legacy.checkpoint.state.continuationAuthorizations;
  legacy.checkpoint.state.repairContinuation={authorization:row.authorization,prior_checkpoint:row.prior_checkpoint,
    original_total_limit:legacy.binding.max_total_calls,baseline_execution_count:row.baseline_execution_count,
    baseline_ledger_fingerprint:row.baseline_ledger_fingerprint};
  delete legacy.checkpoint.checkpoint_fingerprint;
  legacy.checkpoint.checkpoint_fingerprint=readingRuntime.fingerprintReadingFirst(legacy.checkpoint);
  delete legacy.recipe_fingerprint;
  legacy.recipe_fingerprint=readingRuntime.fingerprintReadingFirst(legacy);
  await readingRuntime.restoreReadingFirstPublicationSource(legacy);
});

for (const scenario of ['original-page', 'mixed', 'renderer-only']) test({
  'original-page': 'explicit original-page chart repair continues an unbound Results gap under the original budget',
  mixed: 'original-page chart repair combines an unlettered figure, a registered relink and a translation correction',
  'renderer-only': 'renderer-only registered knowledge relink survives restart and uses one local re-review',
}[scenario], async t => {
  const mixed = scenario === 'mixed', rendererOnly = scenario === 'renderer-only';
  const methodsFirst = mixed || rendererOnly;
  const f = await configuredFixture(t, { systemTemp: true }), legacy = await configuredSessionTemplate(t);
  const template = methodsFirst ? await reviewedReadingFirstFixture(t, { methodsFirst: true, figurePath: 'Figures/run/figure.png' }) : legacy;
  template.presentationCatalog.source_pdf = 'Clippings/paper.pdf';
  const baselineMethod = template.presentationCatalog.knowledge[0];
  let knowledgeResolution;
  if (methodsFirst) {
    const olderCatalog = structuredClone(legacy.presentationCatalog);
    olderCatalog.source_pdf = 'Raw/prior-chart-paper.pdf';
    olderCatalog.visuals[0].path = 'Figures/prior-chart-paper/figure.png';
    const narrow = { ...baselineMethod, id: 'narrow-chart', canonical_key: 'narrow-chart',
      title: { en: 'Narrow chart', 'zh-CN': '特定图型' } };
    olderCatalog.knowledge.push(narrow);
    olderCatalog.visuals[0].chart_types = [{ knowledge_id: narrow.id, label: narrow.title }];
    const earlier = await readingFirstPublicationFixture(t, { vaultRoot: f.root, evidenceMode: 'actual',
      generation: 'original-page-repair-knowledge', runId: 'run_' + 'c'.repeat(32), paperId: 'pap_' + 'c'.repeat(32),
      presentation: olderCatalog });
    assert.equal((await applyBilingualPublication(applyReadingFirstFixture(earlier))).status, 'committed');
    knowledgeResolution = { issue_id: 'issue-1', knowledge_id: baselineMethod.id,
      from_path: earlier.candidate.supportNotes.find(note => note.id === narrow.id).path,
      target_path: earlier.candidate.supportNotes.find(note => note.id === baselineMethod.id).path,
      to_canonical_key: baselineMethod.canonical_key };
    baselineMethod.canonical_key = narrow.canonical_key;
  }
  const runRoot = join(f.root, 'runs', 'run');
  const create = methodsFirst ? createFrozenReading23 : createFrozenReading22;
  let session = await create({ ...f.options, ...(methodsFirst ? { instructionProfile: 'configured-reading-2.3' } : {}),
    includeRepairs: true, maxCalls: 8, maxTotalCalls: 16 });
  const content = await scienceOutputs(f, template.presentationCatalog);
  const accept = async (file, value, action = null) => {
    action ??= await nextReadingAction(session);
    assert.equal(action.action, 'dispatch');
    const observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', file + '.json'), JSON.stringify(value));
    return recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  };
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session);
    const extra = methodsFirst && action.role === 'integration'
      ? { method_steps: template.handoff.science.find(item => item.receipt.role === 'integration').content.method_steps } : {};
    await accept(action.role, content(action.role, extra), action);
  }
  await accept('en', template.views[0]);
  await accept('zh-CN', template.views[1]);
  await accept('presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const sourceId = f.options.scientificInput.sources[0].id;
  const target = template.views[0].sections[0].id;
  const issue = { severity: 'material', kind: mixed ? 'chart-type' : 'chart-type-coverage', detail: 'The original figure needs its own chart type.',
    repair_owner: 'science', affected_languages: ['en', 'zh-CN'],
    repair_scope: { status: 'located', section_ids: [target], knowledge_ids: mixed ? [baselineMethod.id] : [], visual_ids: ['fig-one'], editor_fields: [] },
    scientific_gap: { id: 'chart-panel-f', question: 'How is intensity displayed?', impact: 'It controls interpretation.',
      severity: 'material', owner_role: 'results', source_kind: 'original_page', source_ids: [sourceId], target_sections: [target] } };
  const overallReview = await nextReadingAction(session);
  const reviewPacket = JSON.parse((await readFile(overallReview.arguments.prompt, 'utf8')).split('\n\n').at(-1));
  const rendererIssue = { severity: 'material', kind: 'navigation', detail: 'Use the broader registered chart definition.',
    repair_owner: 'renderer', affected_languages: ['en', 'zh-CN'],
    repair_scope: { status: 'located', section_ids: [target], knowledge_ids: [baselineMethod.id], visual_ids: ['fig-one'], editor_fields: [] },
    affected_paths: [...reviewPacket.presentation.notes.map(note => note.path), knowledgeResolution?.from_path] };
  if (rendererOnly) {
    const firstReview = { ...template.review, overall: { ...template.review.overall, complete: false }, issues: [rendererIssue] };
    assert.equal((await accept('review', firstReview, overallReview)).status, 'revision_required');
    assert.equal((await nextReadingAction(session)).kind, 'renderer-repair');
    const acceptedPaths = ['en', 'zh-CN', 'presentation'].map(file => join(runRoot, 'reading', file + '.json'));
    const acceptedBytes = await Promise.all(acceptedPaths.map(path => readFile(path)));
    const repair = { kind: 'renderer-repair', knowledgeResolutions: [knowledgeResolution] };
    for (const invalid of [{ issue_id: 'issue-2' }, { knowledge_id: 'narrow-chart' },
      { from_path: reviewPacket.presentation.notes[0].path }, { target_path: 'Wiki/methods/unregistered.md' }]) {
      await assert.rejects(() => recordReadingEvent(session, { ...repair, knowledgeResolutions: [{ ...knowledgeResolution, ...invalid }] }),
        /RENDERER_KNOWLEDGE_REPAIR_INVALID/);
    }
    await recordReadingEvent(session, repair);
    session = await resumeReadingSession({ runRoot });
    await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
    await assert.rejects(() => recordReadingEvent(session, { ...repair, knowledgeResolutions: [{ ...knowledgeResolution, issue_id: 'issue-2' }] }),
      /RENDERER_KNOWLEDGE_REPAIR_CONFLICT/);
    await recordReadingEvent(session, repair);
    const localReview = await nextReadingAction(session);
    assert.equal(localReview.action, 'dispatch');
    assert.match(localReview.arguments.prompt, /review-r2\.txt$/);
    const localPacket = JSON.parse((await readFile(localReview.arguments.prompt, 'utf8')).split('\n\n').at(-1));
    assert.equal(localPacket.review_scope, 'local');
    assert.equal(localReview.summary.budget.total_used, 11);
    assert.equal(localReview.summary.budget.total_limit, 16);
    assert.equal((await accept('review-r2', template.review, localReview)).status, 'reading_complete');
    const complete = await nextReadingAction(session);
    const source = await inspectReadingFirstPublicationSource(complete.publication_source);
    assert.equal(source.candidate.supportNotes.some(note => note.path === knowledgeResolution.from_path), false);
    assert.equal(source.candidate.supportNotes.some(note => note.path === knowledgeResolution.target_path), true);
    const methodHref = path => '../methods/' + encodeURIComponent(path.split('/').at(-1)) + '#';
    for (const note of source.candidate.notes) {
      assert.ok(note.content.includes(methodHref(knowledgeResolution.target_path)));
      assert.ok(!note.content.includes(methodHref(knowledgeResolution.from_path)));
    }
    assert.deepEqual(await Promise.all(acceptedPaths.map(path => readFile(path))), acceptedBytes);
    assert.deepEqual(JSON.parse(await readFile(join(runRoot, 'reading', 'review.json'), 'utf8')).issues, [rendererIssue]);
    assert.equal((await recordReadingEvent(session, { kind: 'inspect-candidate', revision: 1 })).status, 'passed');
    await readingRuntime.restoreReadingFirstPublicationSource(source.recipe);
    return;
  }
  assert.equal((await accept('review', { ...template.review, issues: mixed ? [rendererIssue, issue] : [issue] }, overallReview)).status, 'completed_with_limits');
  const baseline = await nextReadingAction(session);
  const { checkpoint_fingerprint, issue_ids } = baseline.continuation;
  assert.equal(baseline.continuation.reason, 'READING_FIRST_CONTINUATION_SCIENCE_SCOPE_UNAUTHORIZED');
  const before = template.views[1].sections[0].paragraphs[0];
  const after = '这里澄清该段原意。';
  const scope = { issue_id: mixed ? 'issue-2' : 'issue-1', visual_id: 'fig-one', source_id: sourceId, panel: mixed ? null : 'f',
    ...(mixed ? { knowledge_resolutions: [knowledgeResolution],
      translation_correction: { language: 'zh-CN', section_id: target, before, after } } : {}) };
  const authorization = { authorization_id: 'original-page-chart-repair', reason: 'Repair panel f using the original page.',
    checkpoint_fingerprint, issue_ids, max_additional_calls: 0, max_additional_review_rounds: 0 };
  const authorize = original_page_chart_repair => recordReadingEvent(session, { kind: 'authorize-continuation',
    authorization: { ...authorization, ...(original_page_chart_repair ? { original_page_chart_repair } : {}) } });
  await assert.rejects(() => authorize(), /CONTINUATION_SCIENCE_SCOPE_UNAUTHORIZED/);
  await assert.rejects(() => authorize({ ...scope, source_id: 'unauthorized' }), /ORIGINAL_PAGE_CHART_REPAIR_INVALID/);
  if (mixed) {
    await assert.rejects(() => authorize({ ...scope, knowledge_resolutions: [] }), /ORIGINAL_PAGE_CHART_REPAIR_INVALID/);
    await assert.rejects(() => authorize({ ...scope, translation_correction: { ...scope.translation_correction, before: 'absent' } }), /ORIGINAL_PAGE_CHART_REPAIR_INVALID/);
  }
  const plan = await recordReadingEvent(session, { kind: 'inspect-continuation', original_page_chart_repair: scope });
  assert.deepEqual(plan.remaining_task_keys, ['enrich-late-results', 'en-r2', 'zh-CN-r2', 'presentation-r2', 'review-r2']);
  assert.equal(plan.required_additional_calls, 0);
  assert.equal((await authorize(scope)).status, 'authorized');
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const action = await nextReadingAction(session);
  assert.equal(action.action, 'dispatch');
  assert.match(action.arguments.prompt, /enrich-late-results/);
  assert.equal(action.summary.budget.total_used, 11);
  assert.equal(action.summary.budget.total_limit, 16);
  const visual = template.presentationCatalog.visuals[0];
  const result = { role: 'results', run_id: 'run', resolutions: [{ gap_id: issue.scientific_gap.id,
    classification: 'paper_fact', status: 'recovered', explanation: 'Color encodes the measured intensity.',
    consequence: 'Read intensity from the legend.', source_ids: [sourceId], target_sections: [target] }],
  visual_corrections: [{ visual_id: visual.id, source_id: sourceId, page: 1, label: visual.label, caption: visual.caption,
    chart_types: [...(visual.chart_types ?? []), { knowledge_id: mixed ? baselineMethod.id : 'intensity-colors',
      ...(mixed ? {} : { panel: 'f' }), label: { en: 'False-color intensity plot', 'zh-CN': '伪彩色强度图' } }] }],
  ...(mixed ? {} : { chart_knowledge: { id: 'intensity-colors', kind: 'method', source_kind: 'method-background',
    title: { en: 'False-color intensity plot', 'zh-CN': '伪彩色强度图' },
    paragraphs: { en: ['Read signal intensity by matching the color to the legend.'], 'zh-CN': ['按色标将颜色对应到信号强度。'] } } }) };
  await accept('enrich-late-results', result, action);
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const views = template.views.map(view => ({ ...view,
    enrichment_consumption: [{ gap_id: issue.scientific_gap.id, section_heading: view.sections[0].heading }] }));
  await accept('en-r2', views[0]);
  const translation = await nextReadingAction(session);
  if (mixed) {
    await assert.rejects(() => accept('zh-CN-r2', views[1], translation), /ORIGINAL_PAGE_CHART_REPAIR_INVALID/);
    views[1].sections[0].paragraphs[0] = after;
  }
  await accept('zh-CN-r2', views[1], translation);
  await accept('presentation-r2', { ...template.editor, views_fingerprint: readingFirstViewsFingerprint(views) });
  if (mixed) await recordReadingEvent(session, { kind: 'renderer-repair' });
  const final = await accept('review-r2', template.review);
  assert.equal(final.status, 'reading_complete');
  const complete = await nextReadingAction(session);
  assert.equal(complete.summary.budget.total_used, 15);
  assert.equal(complete.summary.budget.total_limit, 16);
  const source = await inspectReadingFirstPublicationSource(complete.publication_source);
  assert.equal(source.presentation.visuals[0].chart_types.at(-1).knowledge_id, mixed ? baselineMethod.id : 'intensity-colors');
  if (mixed) {
    assert.equal(source.presentation.visuals[0].chart_types.at(-1).panel, undefined);
    assert.equal(source.candidate.supportNotes.some(note => note.path === knowledgeResolution.from_path), false);
    assert.equal(source.candidate.supportNotes.some(note => note.path === knowledgeResolution.target_path), true);
    assert.ok(source.candidate.notes.find(note => note.language === 'zh-CN').content.includes(after));
    assert.deepEqual(JSON.parse(await readFile(join(runRoot, 'reading', 'review.json'), 'utf8')).issues, [rendererIssue, issue]);
  }
  assert.equal(source.recipe.checkpoint.state.executionLedger.length, 15);
  assert.equal(source.recipe.binding.enrichment_policy, undefined);
  await readingRuntime.restoreReadingFirstPublicationSource(source.recipe);
});

for (const [restoreCaption,currentRevision] of [[false,false],[true,false],[false,true]]) test((currentRevision ? '1.4 preflight and intake agree. ' : '')+'Results replaces only assigned chart panels and retires an unused chart node in the bilingual candidate' +
  (restoreCaption ? ' with an explicit whole-figure caption repair' : ''), async t => {
  const localized = (en, zh) => ({ en, 'zh-CN': zh });
  const chart = (id, en, zh) => ({ id, kind: 'method', source_kind: 'method-background',
    title: localized(en, zh), paragraphs: localized(['Read ' + en + '.'], ['读' + zh + '。']) });
  const charts = [chart('old-range', 'Interval plot', '区间图'), chart('old-single', 'Stacked chart', '堆叠图'),
    chart('correct-type', 'Grouped chart', '分组图')];
  const chartType = (node, panel) => ({ knowledge_id: node.id, label: node.title, panel });
  const { f, template, runRoot, session: start, accept } = await startSyntheticDrafting(t, {
    useDefaultProfile: true, currentRevision,opencodeFixture:currentRevision,
    sessionOptions: { ...(currentRevision ? {runId:'current-panel-test'} : {}), includeRepairs: true, maxCalls: 8, maxTotalCalls: 16,
      enrichmentPolicy: { sources: [], allow_targeted_methods: false } },
    prepareTemplate({ presentationCatalog, views }) {
      const [visual] = presentationCatalog.visuals;
      visual.chart_types = [chartType(charts[0], 'b–e'), chartType(charts[1], 'f'), chartType(charts[2], 'a')];
      presentationCatalog.knowledge.push(...charts);
      for (const view of views) {
        view.knowledge_content ??= [];
        view.knowledge_content.push(...charts.map(node => ({
          id: node.id, paragraphs: node.paragraphs[view.language],
          ...('correct-type' !== node.id ? { application_section_ids: ['findings'] } : {}),
        })));
        const generalMethod = presentationCatalog.knowledge.find(node => node.id === 'method');
        if (generalMethod && !view.knowledge_content.some(item => item.id === generalMethod.id)) {
          view.knowledge_content.unshift({ id: generalMethod.id, paragraphs: generalMethod.paragraphs[view.language] });
        }
      }
    },
  });
  let session = start;
  const submit = async (key, value, action) => accept(session, action ?? await nextReadingAction(session), key, value);
  const packet = async action => JSON.parse((await readFile(action.arguments.prompt, 'utf8')).split('\n\n').at(-1));
  const priorCatalogue = structuredClone((await configuredSessionTemplate(t)).presentationCatalog);
  priorCatalogue.source_pdf = 'Raw/prior-registered-chart.pdf';
  priorCatalogue.visuals[0].path = 'Figures/prior-registered-chart/figure.png';
  priorCatalogue.visuals[0].chart_types = [chartType(charts[1], 'f')];
  priorCatalogue.knowledge.push(charts[1]);
  const earlier = await readingFirstPublicationFixture(t, { vaultRoot: f.root, evidenceMode: 'actual',
    generation: 'original-chart-registry', runId: 'run_' + 'f'.repeat(32), paperId: 'pap_' + 'f'.repeat(32),
    presentation: priorCatalogue });
  assert.equal((await applyBilingualPublication(applyReadingFirstFixture(earlier))).status, 'committed');
  const registeredPath = join(f.root, earlier.candidate.supportNotes.find(row=>row.id==='old-single').path);
  const registeredBytes = await readFile(registeredPath);
  await submit('zh-CN', template.views[1]);
  await submit('presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const integration = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'integration' });
  const [visual] = JSON.parse(integration.bytes.toString('utf8')).presentation.visuals;
  const imagePath = join(runRoot, 'resources', 'results', 'figure.png');
  const imageBytes = await readFile(imagePath);
  const issue = {
    severity: 'material', kind: 'visual-interpretation', detail: 'Update the chart registration for panels e and f.',
    evidence_location: 'paper p. 1, panels e and f', completion_condition: 'Retain the other panels and register the corrected chart types.',
    repair_owner: 'science', affected_languages: ['en', 'zh-CN'],
    repair_scope: { status: 'located', section_ids: ['findings'], knowledge_ids: ['old-range','old-single'], visual_ids: [visual.id],
      editor_fields: [], chart_panels: ['a', 'e', 'f'].map(panel => ({ visual_id: visual.id, panel })) },
    scientific_gap: { id: 'assign-panels', question: 'Which chart types are used in e and f?', impact: 'Determines how the panels are read.',
      severity: 'material', owner_role: 'results', source_kind: 'original_page', source_ids: [visual.source_id], target_sections: ['findings'] },
  };
  if (restoreCaption) {
    issue.kind = 'caption';
    issue.repair_scope.chart_panels.push({visual_id:visual.id,panel:null});
  }
  const reviewAction=await nextReadingAction(session);
  if (currentRevision) {
    issue.original_observation='Panels e and f point to different chart methods.';
    issue.supported_meaning='Both panels use the grouped chart. Check only their registration.';
    issue.repair_scope.section_ids=[];
    issue.repair_scope.knowledge_ids=[];
    issue.repair_scope.chart_panels=issue.repair_scope.chart_panels.slice(1);
    issue.repair_requirements=[
      {requirement_id:'check-page',repair_owner:'science',target:{kind:'gap',id:'assign-panels'},completion_condition:'Read the plotted groups on the original source page.'},
      ...['e','f'].map(panel=>({requirement_id:'change-'+panel,repair_owner:'science',target:{kind:'visual',id:visual.id,panel},
        completion_condition:'Use the grouped chart for panel '+panel+'.'})),
    ];
  }
  const firstPacket=await packet(reviewAction);
  const firstVerdict={...template.review,...(currentRevision ? fixtureReviewDelivery(firstPacket,[issue]) : {}),issues:[issue]};
  if (currentRevision) {
    const link={status:'material_issue',issue_id:'issue-1',requirement_id:'change-e'};
    Object.assign(firstVerdict.coverage.find(row=>row.id==='figure-and-table-evidence'),link);
    const panels=firstPacket.review_checklist.filter(row=>row.kind==='panel-link');
    assert.equal(panels.length,12);
    assert.deepEqual([...new Set(panels.map(row=>row.link_status))],['linked'],JSON.stringify(panels.slice(0,2)));
    const panel=panels.find(row=>row.panel==='e' && row.language==='en');
    const validatePanel=requirement_id=>validateReadingRoleDraft({payload:firstPacket,role:'independent-verifier',artifactRoot:runRoot,
      view:{...firstVerdict,coverage:firstVerdict.coverage.map(row=>row.id===panel.id ? {...row,...link,requirement_id} : row)}});
    validatePanel('change-e');
    for (const wrong of ['change-f','check-page']) assert.throws(()=>validatePanel(wrong),{code:'READING_REVIEW_COVERAGE_REQUIRED'});
    const knowledge=structuredClone(firstVerdict);
    const target=firstPacket.review_checklist.find(row=>row.knowledge_id==='old-single');
    Object.assign(knowledge.coverage.find(row=>row.id===target.id),link);
    await assert.rejects(()=>submit('review',knowledge,reviewAction),{code:'READING_REVIEW_COVERAGE_REQUIRED'});
  }
  assert.equal((await submit('review', firstVerdict,reviewAction)).status, 'revision_required');
  const results = await nextReadingAction(session);
  const input = await packet(results);
  const [example] = input.output_contract.visual_corrections;
  assert.equal(example.visual_id, visual.id);
  assert.equal(example.source_id, visual.source_id);
  assert.equal(example.page, visual.locator.page);
  assert.deepEqual(example.caption, visual.caption);
  assert.deepEqual(example.chart_types, visual.chart_types);
  const output = { run_id: 'run', role: 'results', resolutions: [{
    gap_id: issue.scientific_gap.id, classification: 'paper_fact', status: 'recovered',
    explanation: 'Physical page 1 confirms the existing grouping in a and shows grouped charts in panels e and f.',
    consequence: 'Read each bar against the same origin.', target_sections: ['findings'], source_ids: [visual.source_id],
    chart_registration: [{ visual_id: visual.id, panel: 'a', status: 'unchanged' }],
  }] };
  if (currentRevision) {
    const runId=basename(runRoot);
    output.run_id=runId;
    const descriptor=await createBridge({directory:f.root}).inspectAction({runRoot,runId},results);
    const scope=await deriveRoleScope(f.root,descriptor);
    const invoke=async(operation,params={})=>JSON.parse((await runRoleTool(scope,operation,
      {directory:f.root,runId, ...params},async()=>{})).content);
    const info=await invoke('describe-assignment');
    const source_ref={source_id:visual.source_id,locator:{kind:'pdf-page',page:visual.locator.page}};
    const answer=output.resolutions[0];
    answer.source_refs=[source_ref];
    answer.chart_registration=[];
    const envelope={...output,identity:{run_id:runId},input_fingerprint:'sha256:'+'0'.repeat(64),visual_corrections:[example]};
    const captured=()=>validateReadingRoleDraft({payload:input,view:envelope,role:'results',artifactRoot:runRoot});
    let envelopeDetails;
    assert.throws(captured,error=>{
      envelopeDetails=error.details;
      assert.deepEqual(envelopeDetails.fields,['identity','input_fingerprint']);
      assert.ok(envelopeDetails.diagnostics.some(row=>row.reason==='unchanged-visual'));
      assert.deepEqual(envelopeDetails.panels,['e','f']);
      return true;
    });
    await assert.rejects(()=>submit('enrich-late-results',envelope,results),error=>{
      assert.deepEqual(error.details.diagnostics,envelopeDetails.diagnostics);
      return true;
    });
    const base=await invoke('submit-output',{base_fingerprint:info.revision_base,field_updates:[{path:['resolutions',answer.gap_id],value:answer}]});
    assert.equal(base.status,'saved',JSON.stringify(base));
    const rejected=await invoke('check-output');
    assert.equal(rejected.code,'READING_FIRST_CHART_REGISTRATION_REQUIRED',JSON.stringify(rejected));
    assert.deepEqual(rejected.panels,['e','f']);
    await assert.rejects(()=>submit('enrich-late-results',output,results),error=>{
      assert.equal(error.code,rejected.code);
      assert.deepEqual(error.details.diagnostics,rejected.diagnostics);
      return true;
    });
    const correction={...example,chart_types:originalLanguageFixture([chartType(charts[0],'b–d'),chartType(charts[2],'e,f'),chartType(charts[2],'a')],'en')};
    const fixed=await invoke('submit-output',{base_fingerprint:base.result_fingerprint,field_updates:[
      {path:['visual_corrections',visual.id],value:correction},
      ...['e','f'].map(panel=>({path:['chart_link_decisions',[answer.gap_id,visual.id,panel].join('#')],
        value:{gap_id:answer.gap_id,visual_id:visual.id,panel,action:'replace',measurement_before:'Mixed displays',
          measurement_after:'Grouped bars',basis:'Figure 1 shows bars grouped by condition.',source_ref}})),
    ]});
    assert.equal(fixed.status,'saved',JSON.stringify(fixed));
    const declarations=input.repair_requirements.map(row=>({review_receipt_fingerprint:row.review_receipt_fingerprint,
      issue_id:row.issue_id,requirement_id:row.requirement_id,before_location:row.locator_prefix,after_location:row.locator_prefix,
      status:'addressed',evidence_location:row.evidence_locations[0]}));
    const ready=await invoke('check-output',{base_fingerprint:fixed.result_fingerprint,repair_declarations:declarations});
    assert.equal(ready.status,'ready-for-collection',JSON.stringify(ready));
    const event={kind:'result',action_id:results.action_id,observation:observe(results)};
    assert.equal((await recordReadingEvent(session,event)).status,'revision_required');
    return;
  }
  if (restoreCaption) output.resolutions[0].chart_registration.push({visual_id:visual.id,panel:null,status:'unchanged'});
  await assert.rejects(() => submit('enrich-late-results', output, results), {
    code: 'READING_FIRST_CHART_REGISTRATION_REQUIRED',
    details: { visual_id: visual.id, panels: ['e', 'f'] },
  });
  const fixedChartTypes = [chartType(charts[0], 'b–d'), chartType(charts[2], 'e,f'), chartType(charts[2], 'a')];
  const correction = { visual_id: visual.id, source_id: visual.source_id, page: visual.locator.page, label: visual.label, caption: visual.caption,
    chart_types: originalLanguageFixture(fixedChartTypes, 'en') };
  const unrelated = structuredClone(correction);
  unrelated.chart_types[0].panel = 'c–d';
  await assert.rejects(() => submit('enrich-late-results', { ...output, visual_corrections: [unrelated] }, results), {
    code: 'READING_FIRST_CHART_REGISTRATION_INVALID',
  });
  const restored = {en:'Full original caption with sample sizes.', 'zh-CN':'含样本量的完整原图注。'};
  const captionOnly = { ...example, caption: {en:restored.en} };
  if (!restoreCaption) await assert.rejects(() => submit('enrich-late-results', { ...output, visual_corrections: [captionOnly] }, results),
    {code:'READING_FIRST_CHART_REGISTRATION_INVALID'});
  else {
    correction.caption = captionOnly.caption;
    const incomplete = structuredClone(output);
    incomplete.resolutions[0].chart_registration.at(-1).status = 'insufficient';
    await assert.rejects(() => submit('enrich-late-results', { ...incomplete, visual_corrections: [correction] }, results),
      {code:'READING_FIRST_CHART_REGISTRATION_INVALID'});
    await assert.rejects(() => submit('enrich-late-results', { ...output, visual_corrections: [captionOnly] }, results),
      {code:'READING_FIRST_CHART_REGISTRATION_REQUIRED',details:{visual_id:visual.id,panels:['e','f']}});
  }
  await submit('enrich-late-results', { ...output, visual_corrections: [correction] }, results);
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const writer = await nextReadingAction(session);
  const writerInput = await packet(writer);
  assert.deepEqual(writerInput.handoff.presentation.visuals[0].chart_types, correction.chart_types);
  assert.deepEqual(writerInput.handoff.presentation.knowledge.map(item => item.id), ['method','old-range','correct-type']);
  const newSource = { ...writerInput.prior_view, enrichment_consumption: [{ gap_id: issue.scientific_gap.id,
    section_heading: writerInput.prior_view.sections.find(section => section.id === 'findings').heading }] };
  assert.deepEqual(newSource.knowledge_content.filter(row => ['old-range','correct-type'].includes(row.id))
    .map(row => [row.id, row.application_section_ids]), [['old-range',['findings']],['correct-type',['findings']]]);
  assert.equal(newSource.knowledge_content.some(row => row.id === 'old-single'), false);
  const missingConsumption = structuredClone(newSource);
  delete missingConsumption.enrichment_consumption;
  await assert.rejects(() => submit('en-r2', missingConsumption, writer), error =>
    error.code === 'READING_FIRST_ENRICHMENT_CONSUMPTION_REQUIRED'
    && error.recovery?.gap_ids?.includes(issue.scientific_gap.id));
  await submit('en-r2', newSource, writer);
  const finalCatalogue = structuredClone(template.presentationCatalog);
  finalCatalogue.visuals[0].chart_types = fixedChartTypes;
  if (restoreCaption) finalCatalogue.visuals[0].caption = restored;
  finalCatalogue.knowledge = finalCatalogue.knowledge.filter(row => row.id !== 'old-single');
  const newTarget = structuredClone(template.views[1]);
  newTarget.knowledge_content = newTarget.knowledge_content.filter(row => row.id !== 'old-single');
  newTarget.knowledge_content.find(row => row.id === 'correct-type').application_section_ids = ['findings'];
  newTarget.enrichment_consumption = [{ gap_id: issue.scientific_gap.id,
    section_heading: newTarget.sections.find(section => section.id === 'findings').heading }];
  delete newTarget.presentation_text;
  const [, target] = originalLanguageFixtureViews([newSource,newTarget],finalCatalogue,'en');
  const translation = await nextReadingAction(session);
  const { translation_context_ref } = await packet(translation);
  const { translation_context: context } = JSON.parse(await readFile(translation_context_ref.path, 'utf8'));
  assert.equal(context.presentation_text[`visuals/${visual.id}/chart_types/1/label`], charts[2].title.en);
  await submit('zh-CN-r2', target, translation);
  const editor = await nextReadingAction(session);
  const editorInput = await packet(editor);
  assert.deepEqual(editorInput.presentation.visuals[0].chart_types, fixedChartTypes);
  assert.deepEqual(editorInput.presentation.visuals[0].caption, finalCatalogue.visuals[0].caption);
  await submit('presentation-r2', { ...template.editor, views_fingerprint: readingFirstViewsFingerprint([newSource,target]) }, editor);
  const localVerifier = await nextReadingAction(session);
  const reviewPacket = await packet(localVerifier);
  const verdict = { ...template.review, ...fixtureCropFallbacks(reviewPacket), issue_outcomes: fixtureResolvedIssues(reviewPacket) };
  assert.equal((await submit('review-r2', verdict, localVerifier)).status, 'reading_complete');
  const complete = await nextReadingAction(session);
  const source = await inspectReadingFirstPublicationSource(complete.publication_source);
  assert.deepEqual(source.presentation.visuals[0].chart_types, fixedChartTypes);
  assert.deepEqual(source.presentation.visuals[0].locator, visual.locator);
  assert.deepEqual(await readFile(imagePath), imageBytes);
  assert.deepEqual(await readFile(registeredPath), registeredBytes);
  const allNotes = [...source.candidate.notes, ...source.candidate.supportNotes];
  assert.ok(allNotes.every(note => !/Stacked chart|堆叠图/u.test(note.content)));
  for (const note of source.candidate.notes) {
    for (const node of [charts[0], charts[2]]) {
      const support = source.candidate.supportNotes.find(row => row.id === node.id);
      const target = support.path.split('/').at(-1);
      assert.ok(decodeURI(note.content).includes(`[${node.title[note.language]}](../methods/${target}#`));
    }
  }
});

async function completedPostrunPublicationFixture(t, runId, issues = [], options = {}) {
  const started = await startSyntheticDrafting(t, {
    ...options, useDefaultProfile: true, opencodeFixture: true, sessionOptions: { runId },
  });
  return completePostrunDraft(t, started, issues);
}

async function completePostrunDraft(t, { f, template, session, runRoot, accept }, issues = []) {
  await accept(session, await nextReadingAction(session), 'zh-CN', template.views[1]);
  await accept(session, await nextReadingAction(session), 'presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  assert.equal((await accept(session, await nextReadingAction(session), 'review', { ...template.review, issues })).status, 'reading_complete');
  const main = await postrunMainSession(t, f, runRoot);
  // The regular next path records which reviewed candidate was visible before the user replied.
  const complete = await main.step('next');
  assert.equal(complete.status, 'reading_complete', JSON.stringify(complete));
  return { f, runRoot, main };
}

test('OpenCode shows unresolved Figure 8G labels before approval and returns the same records after publication and replay', async t => {
  const minor = { severity: 'minor', kind: 'figure-interpretation', repair_owner: 'writer',
    detail: 'Panel G identifies P4, P5 and P6 as ns.', evidence_location: 'Figure 8G, p. 16',
    completion_condition: 'Identify P4, P5 and P6.', impact: 'The affected lines are missing from the text.' };
  const { main } = await completedPostrunPublicationFixture(t, 'run_fixture_publish_fig8g', [minor]);
  await main.user('before-disclosure', '发布');
  const proposal = await main.step('approve');
  assert.equal(proposal.status, 'awaiting_approval');
  assert.equal(proposal.unresolved_minor_issues.length, 1);
  assert.equal(proposal.unresolved_minor_issues[0].impact, minor.impact);
  assert.equal(proposal.unresolved_minor_issues[0].evidence_location, minor.evidence_location);
  await assert.rejects(main.step('approve'), { code: 'APA_OPENCODE_PUBLICATION_APPROVAL_REQUIRED' });
  await main.user('after-disclosure', '发布');
  const published = await main.step('approve');
  assert.equal(published.status, 'published');
  assert.deepEqual(published.unresolved_minor_issues, proposal.unresolved_minor_issues);
  assert.deepEqual((await main.step('prepare-publication')).unresolved_minor_issues, proposal.unresolved_minor_issues);
  assert.deepEqual((await main.step('approve')).unresolved_minor_issues, proposal.unresolved_minor_issues);
});

test('OpenCode single-paper approve prepares in the same turn and resumes its interrupted queued approval', async t => {
  const runId = 'run_fixture_publish_same_turn';
  const { f, runRoot, main } = await completedPostrunPublicationFixture(t, runId);
  await main.user('publication-batch', '全部发布');
  await assert.rejects(main.step('approve'), { code: 'APA_OPENCODE_PUBLICATION_APPROVAL_REQUIRED' });
  await main.user('publication-almost', '批准发布');
  await assert.rejects(main.step('approve'), { code: 'APA_OPENCODE_PUBLICATION_APPROVAL_REQUIRED' });
  for (const [id, amend] of [
    ['other-paper', scope => ({ ...scope, run_id: 'run_other_paper' })],
    ['revised-candidate', scope => ({ ...scope, basis: { ...scope.basis, candidate_fingerprint: 'sha256:' + '0'.repeat(64) } })],
  ]) {
    const before = main.binding().publicationScope;
    main.update({ publicationScope: { ...before, scope: amend(before.scope) } });
    await main.user(id, '发布。');
    await assert.rejects(main.step('approve'), { code: 'APA_OPENCODE_PUBLICATION_APPROVAL_REQUIRED' });
    await assert.rejects(main.step('approve'), { code: 'APA_OPENCODE_PUBLICATION_APPROVAL_REQUIRED' });
    assert.equal(main.binding().publicationApproval, null);
    assert.equal(main.binding().publicationProposal, null);
    assert.equal(main.binding().publicationScope.afterMessageID, id);
  }
  await main.user('publication-same-turn', '确认发布。小问题留到发布后再处理。');
  const prepared = await main.step('approve');
  assert.equal(prepared.status, 'awaiting_approval');
  assert.equal(prepared.business_writes, 0);
  assert.equal(prepared.publishable, false);
  assert.ok(prepared.file_count > prepared.files.length);
  const { response_id } = prepared.response;
  const read = main.host.toolDefinitions.get('apa_step').execute;
  let offset, json = '';
  do {
    const page = JSON.parse((await read({ operation: 'read-response', response_id, offset },
      { sessionID: main.sessionID, id: 'proposal-response', messageID: 'publication-same-turn', agent: 'main' })).content);
    json += page.json_chunk;
    offset = page.next_offset;
  } while (offset !== undefined);
  const inventory = JSON.parse(json);
  assert.equal(inventory.files.length, prepared.file_count);
  assert.deepEqual(inventory.hashes, prepared.hashes);
  assert.deepEqual(inventory.counts, prepared.counts);
  const beforeQueue = main.binding();
  const scope = beforeQueue.publicationScope.scope;
  main.update({ publicationApproval: { session_id: main.sessionID, run_id: runId, run_root: runRoot,
    message_id: 'publication-same-turn', user_reply: '确认发布。小问题留到发布后再处理。',
    authorization_id: 'stale-fixture-approval', proposal_sha256: 'sha256:' + '0'.repeat(64) } });
  await assert.rejects(main.step('approve'), { code: 'APA_OPENCODE_PUBLICATION_PROPOSAL_CHANGED' });
  assert.equal(main.binding().publicationApproval, null);
  assert.equal(main.binding().publicationProposal, null);
  assert.deepEqual(main.binding().publicationScope.scope, scope);
  await assert.rejects(main.step('approve'), { code: 'APA_OPENCODE_PUBLICATION_APPROVAL_REQUIRED' });
  await main.user('publication-replacement', '确认发布。小问题留到发布后再处理。');
  const ready = await main.step('approve');
  assert.equal(ready.status, 'awaiting_approval');
  const phase = join(f.root, '.apa-v3', 'phase22'), commitPath = join(phase, 'COMMITTED.json');
  const lock = join(phase, 'publication.lock');
  const queuePath = join(f.root, '.runtime', 'apa-publication-queue', 'publication-queue.json');
  assert.equal(await fs.promises.stat(commitPath).catch(err => err.code), 'ENOENT');
  await mkdir(phase, { recursive: true });
  const transaction_id = 'live-synthetic-publication-lock';
  await writeFile(lock, JSON.stringify({ version: 1, pid: process.pid, host: hostname(),
    transaction_id, token: 'live-test-lock', authority_hash: 'sha256:' + 'a'.repeat(64) }), { flag: 'wx' });
  const interrupt = new AbortController();
  const action = main.step('approve', { signal: interrupt.signal }).then(value => ({ value }), error => ({ error }));
  try {
    for (let attempt = 0; !main.binding().publicationWait && attempt < 100; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const waiting = main.binding().publicationWait;
    assert.equal(waiting?.wait?.transaction_id, transaction_id, JSON.stringify(await Promise.race([action, Promise.resolve({ running: true })])));
    assert.equal(waiting.wait.pid, process.pid);
    assert.equal(waiting.proposal_sha256, ready.proposal_sha256);
    const visible = JSON.parse((await main.host.toolDefinitions.get('apa_status').execute({}, { sessionID: main.sessionID })).content);
    assert.equal(visible.status, 'reading_complete');
    assert.deepEqual(visible.publication, waiting);
    assert.equal(JSON.parse(await readFile(queuePath)).entries[0].status, 'queued');
    assert.equal(await fs.promises.stat(commitPath).catch(err => err.code), 'ENOENT');
    t.diagnostic(JSON.stringify({ pending: waiting, before_publication_writes: 0 }));
  } finally {
    interrupt.abort();
    await unlink(lock);
  }
  assert.equal((await action).error?.name, 'AbortError');
  await main.host.restart();
  const published = await main.step('approve');
  assert.equal(published.status, 'published', JSON.stringify(published));
  const replay = await main.step('approve');
  assert.equal(replay.generation, published.generation);
  assert.equal(replay.authorization_id, published.authorization_id);
  assert.equal(replay.proposal_sha256, ready.proposal_sha256);
  assert.equal(replay.result_path, published.result_path);
  const state = JSON.parse(await readFile(queuePath));
  assert.equal(state.approvals.length, 1);
  assert.equal(state.entries.length, 1);
  assert.equal(state.approvals[0].authorization.user_reply, '确认发布。小问题留到发布后再处理。');
  assert.deepEqual(await readdir(join(phase, 'generations')), [(JSON.parse(await readFile(commitPath))).generation_id]);
  assert.equal(main.binding().lastAction.status, 'reading_complete');
  const status = JSON.parse((await main.host.toolDefinitions.get('apa_status').execute({}, { sessionID: main.sessionID })).content);
  assert.equal(status.status, 'reading_complete');
  assert.equal(status.publication.status, 'published');
  t.diagnostic(JSON.stringify({ authorization_id: replay.authorization_id, generation: replay.generation,
    proposal: replay.proposal_sha256, result_path: replay.result_path }));
});

test('OpenCode single-paper approve requires a new user reply after an asset write leaves the exact plan', async t => {
  const runId = 'run_fixture_publish_reapproval';
  const { f, main } = await completedPostrunPublicationFixture(t, runId);
  const phase = join(f.root, '.apa-v3', 'phase22');
  const commitPath = join(phase, 'COMMITTED.json');
  const queuePath = join(f.root, '.runtime', 'apa-publication-queue', 'publication-queue.json');
  const initial = await main.step('prepare-publication');
  assert.equal(initial.status, 'awaiting_approval');
  main.history.push({ type: 'assistant', id: 'legacy-proposal-observation', content: [
    { type: 'tool', name: 'apa_step', state: { status: 'completed', input: { operation: 'prepare-publication' },
      content: JSON.stringify(initial) } },
  ] });
  main.update({ publicationScope: null });
  const proposal = JSON.parse(await readFile(main.binding().publicationProposal));
  const [entry] = proposal.proposal.entries;
  const figure = entry.original.summary.files.find(row => row.kind === 'asset' && row.path.endsWith('.png'));
  assert.ok(figure);
  const registeredInput = entry.input.resources.find(row => row.path === figure.path);
  assert.equal(registeredInput.sha256, figure.byte_sha256);
  const figureTarget = join(f.root, figure.path);
  await mkdir(dirname(figureTarget), { recursive: true });
  await copyFile(registeredInput.source_path, figureTarget, fs.constants.COPYFILE_EXCL);
  const readyBytes = await readFile(figureTarget);
  const paperTarget = join(f.root, entry.original.summary.files.find(row => row.kind === 'paper').path);

  await main.user('publication-before-rebase', '发布');
  const legacy = await main.step('prepare-publication');
  assert.equal(legacy.proposal_sha256, initial.proposal_sha256);
  assert.equal(main.binding().publicationScope.afterMessageID, 'legacy-proposal-observation');
  const refused = await main.step('approve');
  assert.equal(refused.status, 'awaiting_reapproval', JSON.stringify(refused));
  assert.equal(refused.error.code, 'RF_ONE_STEP_REBASE_SCOPE');
  assert.equal(refused.detail.kind, 'asset');
  assert.equal(refused.detail.path, figure.path);
  const replay = await main.step('approve');
  assert.equal(replay.status, 'awaiting_reapproval');
  assert.equal(replay.authorization_id, refused.authorization_id);
  assert.equal(replay.proposal_sha256, initial.proposal_sha256);
  assert.deepEqual(replay.detail, refused.detail);
  await assert.rejects(readFile(commitPath), { code: 'ENOENT' });
  await assert.rejects(readFile(paperTarget), { code: 'ENOENT' });

  const updated = await main.step('prepare-publication');
  assert.equal(updated.status, 'awaiting_approval');
  assert.equal(updated.file_count, initial.file_count - 1);
  assert.notEqual(updated.proposal_sha256, initial.proposal_sha256);
  assert.notEqual(updated.hashes.output_inventory_hash, initial.hashes.output_inventory_hash);
  await assert.rejects(main.step('approve'), { code: 'APA_OPENCODE_PUBLICATION_APPROVAL_REQUIRED' });
  await assert.rejects(readFile(commitPath), { code: 'ENOENT' });
  await main.user('publication-after-rebase', '发布。');
  const published = await main.step('approve');
  assert.equal(published.status, 'published', JSON.stringify(published));
  assert.notEqual(published.authorization_id, refused.authorization_id);
  assert.equal(published.proposal_sha256, updated.proposal_sha256);
  assert.deepEqual(await readFile(figureTarget), readyBytes);
  assert.deepEqual(await readdir(join(phase, 'generations')), [published.generation]);
  assert.equal(JSON.parse(await readFile(commitPath)).generation_id, published.generation);
  const queue = JSON.parse(await readFile(queuePath));
  assert.deepEqual(queue.approvals.map(item => item.authorization.authorization_id), [refused.authorization_id, published.authorization_id]);
  assert.deepEqual(queue.entries.map(item => [item.status, item.authorization_id]), [['published', published.authorization_id]]);
  t.diagnostic(JSON.stringify({ original_authorization_id: refused.authorization_id, original_proposal: initial.proposal_sha256,
    code: refused.error.code, difference: { kind: refused.detail.kind, path: refused.detail.path }, old_writes: 0,
    new_authorization_id: published.authorization_id, new_proposal: updated.proposal_sha256, generation: published.generation }));
});

async function postrunMainSession(t, f, runRoot) {
  if (f.postrunMain) return f.postrunMain;
  const directory = f.root;
  const runId = basename(runRoot);
  // Commands under the synthetic vault use the same modules as its captured runtime.
  for (const folder of ['scripts','Schema','Templates','prompts','Ontology','docs']) {
    await cp(join(process.cwd(),folder),join(directory,folder),{recursive:true,
      filter:path=>basename(path)!=='node_modules' && basename(path)!=='__pycache__'});
  }
  const host = await hostFixture(t, { directory, publicationEvidenceMode:'synthetic' });
  const sessionID = 'ses_postrun';
  host.addSession(sessionID);
  const history = [];
  host.histories.set(sessionID, history);
  const user = async (id, text) => {
    await host.prompt(sessionID, id, { text });
    history.push({ type:'user', id, text });
  };
  await user('activation', '用 APA 阅读 "'+f.options.scientificInput.sources[0].path+'"');
  const [key] = host.storage.keys();
  const update = fields => host.storage.set(key, {...host.storage.get(key), ...fields});
  update({runId, runRoot, activationConfirmed:true, state:'restricted'});
  const step = async (operation, context={}) => JSON.parse((await host.toolDefinitions.get('apa_step').execute({operation},
    {sessionID, id:'step-'+operation, messageID:history.at(-1).id, agent:'main',...context})).content);
  return {step,user,update,host,history,sessionID,binding:()=>host.storage.get(key)};
}

async function configurePostrunHost(t, f, runId) {
  const main = await postrunMainSession(t,f,join(f.root,f.runsDirectory ?? 'runs',runId));
  f.postrunMain = main;
  const model = {providerID:'fixture',id:'reader'};
  const properties = Object.fromEntries(['agent','description','prompt','model','sessionID'].map(key=>[key,{type:'string'}]));
  const hostContext = {model, tools:{subagent:{type:'object',required:['agent','description','prompt'],properties}}};
  const ctx = main.host.context;
  ctx.tool.list = async () => ['subagent','read','apa_reading_role'].map(id=>({id}));
  ctx.agent = {list:async()=>[{id:'general',mode:'subagent'}]};
  ctx.model = {list:async()=>[model]};
  main.update({hostContext});
  main.host.addSession(main.sessionID,{model});
  const path = join(f.root,'config','apa.local.json');
  const config = JSON.parse(await readFile(path));
  config.host = {name:'opencode',dispatch:{tool:'subagent',instruction_argument:'prompt',task_name_argument:'description',
    model_argument:'model',effort_argument:null,fresh_context:null,fixed_arguments:{agent:'general'},
    result_handle:{source:'text',pattern:'"agent_id":"([^"]+)"'}}};
  const choice = {mode:'follow-main'};
  config.models.science = choice;
  for (const role of Object.keys(config.models.roles)) config.models.roles[role] = choice;
  config.parser.python = (await promisify(execFile)('python',['-c','import sys; print(sys.executable)'])).stdout.trim();
  await writeFile(path,JSON.stringify(config));
  const runtime = await collectRuntimeEvidence({directory:f.root,binding:main.binding(),
    host:{ctx,hostContext,getSession:async()=>main.host.sessions.get(main.sessionID)},prepared:f.options});
  f.profile = f.options.hostProfile = runtime.hostProfile;
  f.evidence = f.options.evidence = runtime.evidence;
  f.options.sessionContext = {model:'fixture/reader',effort:null};
}

async function postrunTranslationRepair(t, {session,runRoot,runId,source,target,action}) {
  const event = {action_id:action.action_id, observation:observe(action)};
  await recordReadingEvent(session, {...event,kind:'host_observation'});
  const data = JSON.parse(await readFile(join(runRoot,'control','science-state.json'))).data;
  const directory = data.prepared.runControl.reading_first_binding.configured_setup.knowledge_registry.vault_root;
  const bridge = createBridge({directory});
  const {assignment:task} = await bridge.inspectAction({runRoot,runId},action);
  const payload = JSON.parse((await readFile(action.arguments.prompt,'utf8')).split('\n\n').at(-1));
  const draft = {...target, sections:target.sections.filter(row=>payload.remaining_sections.includes(row.id)),
    knowledge_content:target.knowledge_content.filter(row=>payload.remaining_knowledge.includes(row.id)),
    presentation_text:Object.fromEntries(payload.remaining_presentation_text.map(id=>[id,target.presentation_text[id]]))};
  const missing = draft.enrichment_consumption[0];
  draft.enrichment_consumption = draft.enrichment_consumption.slice(1);
  const nativePath = join(runRoot,task.native_path);
  await writeFile(nativePath,JSON.stringify(draft));
  writeTranslationProgress({artifactRoot:runRoot,runId,task,sourceView:source,nativeOutput:draft,instructionProfile:'configured-reading-2.4'});
  const protectedHash = async () => {
    const {enrichment_consumption,...fields} = JSON.parse(await readFile(nativePath));
    const sha = bytes => createHash('sha256').update(bytes).digest('hex');
    return {fields_sha256:sha(JSON.stringify(fields)),progress_sha256:sha(await readFile(join(runRoot,task.progress_path)))};
  };
  const before = await protectedHash();
  const collect = finalize => collectPostrunFixtureRole({session, root:directory, runRoot, action, event:{...event,kind:'result'}, finalize});
  const [rejected] = await collect();
  assert.equal(rejected.code,'READING_FIRST_ENRICHMENT_CONSUMPTION_REQUIRED');
  assert.ok(rejected.gap_ids.includes(missing.gap_id));
  assert.equal(rejected.next_operation,'resume-role');
  await recordReadingEvent(session,{kind:'continuation-intent',action_id:action.action_id,
    execution_id:'postrun-translation-finalize',message:'Restore the missing consumption record.'});
  const finalize = await nextReadingAction(session);
  assert.equal(finalize.host_handle,'host-'+action.action_id);
  const descriptor = await bridge.inspectAction({runId,runRoot},finalize);
  const scope = await deriveRoleScope(directory,descriptor);
  const receipt = JSON.parse((await runRoleTool(scope,'restore-translation-enrichment',
    {directory,runId,content:JSON.stringify([missing])},async()=>{})).content);
  assert.equal(receipt.status,'updated',JSON.stringify(receipt));
  await recordReadingEvent(session,{kind:'continuation-receipt',execution_id:finalize.execution_id,
    observation:withEvidence({execution_id:finalize.execution_id,action_id:finalize.action_id,agent_id:finalize.host_handle,
      tool_call:{name:finalize.host_action,arguments:finalize.arguments},raw_result_text:'Restored translation metadata',status:'observed'})});
  const [accepted] = await collect(finalize);
  assert.equal(accepted.status,'accepted');
  assert.deepEqual(await protectedHash(),before);
  t.diagnostic(JSON.stringify({translation_action:action.action_id,finalize:finalize.execution_id,...before}));
}

async function postrunPublish(t, main, root, complete) {
  assert.equal((await main.step('next')).status,complete.status);
  const prepared = await main.step('prepare-publication');
  assert.equal(prepared.status,'awaiting_approval',JSON.stringify(prepared));
  const proposal = JSON.parse(await readFile(main.binding().publicationProposal));
  const rows = proposal.proposal.entries[0].original.summary.publication_tool_bindings.runtime
    .filter(row=>basename(row.path)==='reading-scoped-presentation-text.mjs');
  assert.equal(rows.length,1);
  const [row] = rows;
  const control = JSON.parse(await readFile(join(main.binding().runRoot,'control','science-state.json')));
  const snapshot = control.data.prepared.runControl.reading_first_binding.configured_setup.runtime_binding;
  assert.equal(row.path,join(snapshot.repo_root,'scripts','v3','reading-scoped-presentation-text.mjs'));
  const bytes = await readFile(row.path);
  assert.equal(row.byte_length,bytes.length);
  assert.equal(row.sha256,'sha256:'+createHash('sha256').update(bytes).digest('hex'));
  const pointer = join(root,'.apa-v3','phase22','COMMITTED.json');
  await assert.rejects(()=>readFile(pointer),{code:'ENOENT'});
  await main.user('publication','发布');
  const published = await main.step('approve');
  const commit = JSON.parse(await readFile(pointer));
  const generations = await readdir(join(root,'.apa-v3','phase22','generations'));
  assert.equal(published.status,'published',JSON.stringify(published));
  assert.deepEqual(generations,[commit.generation_id]);
  t.diagnostic(JSON.stringify({authorization_id:published.authorization_id,generation:commit.generation_id,
    proposal:prepared.proposal_sha256,hashes:prepared.hashes,counts:prepared.counts,file_count:prepared.file_count,runtime_module:row}));
}

for (const scenario of ['initial-only', 'retry-editor', 'registered-retry-editor', 'explicit-extra-window', 'retry-editor-across-windows', 'registered-extra-window', 'panel-same-page', 'panel-unknown', 'panel-outside-page', 'page-only-results', 'page-result-retry', 'page-outside-prior-scope', 'postrun-plugin', 'postrun-minimum',
  'chart-results-budget-retry', 'abstract-only', 'abstract-ambiguous-page', 'abstract-unverified-source', 'abstract-already-reported']) test('2.4 continues multiple located original-page Results gaps ('+scenario+')', async t => {
  const minimum = scenario === 'postrun-minimum';
  const plugin = scenario === 'postrun-plugin' || minimum;
  const runId = plugin ? 'run_postrun_synthetic' : 'run';
  const retryAcrossWindows=scenario==='retry-editor-across-windows';
  const abstractOnly=scenario.startsWith('abstract-');
  const pageOnly=scenario.startsWith('page-');
  const panelRetry=scenario.startsWith('panel-');
  const resultsBudgetRetry=scenario==='chart-results-budget-retry';
  const registeredExtra=resultsBudgetRetry || panelRetry || scenario==='registered-extra-window' || plugin || abstractOnly || pageOnly;
  const registered=scenario==='registered-retry-editor' || registeredExtra;
  const retryEditor=scenario==='retry-editor' || scenario==='registered-retry-editor' || retryAcrossWindows;
  const extraWindow=scenario==='explicit-extra-window' || retryAcrossWindows || registeredExtra;
  const maxTotalCalls=plugin ? 36 : registeredExtra ? 17 : retryAcrossWindows ? 22 : extraWindow ? 20 : registered ? 17 : 16;
  const {f, template, runRoot, session:start, accept} = await startSyntheticDrafting(t, {
    instructionProfile: 'configured-reading-2.4',
    // Legacy postrun recovery and whole-note review fixtures use their original input contract.
    revision11: plugin || retryEditor || abstractOnly,
    opencodeFixture:plugin,
    sessionOptions: {runId,includeRepairs:registered,maxCalls:8,maxTotalCalls,
      ...(registered ? {enrichmentPolicy:{sources:[],allow_targeted_methods:false}} : {})},
    prepareTemplate({presentationCatalog, views}, [source]) {
      const second=structuredClone(presentationCatalog.visuals[0]);
      Object.assign(second,{id:'fig-second',path:`Figures/${runId}/figure-second.png`,label:{en:'Fig. 2','zh-CN':'Figure 2'}});
      presentationCatalog.visuals.push(second);
      for (const view of views) view.placements.visuals.push({...view.placements.visuals[0],id:second.id});
      if (registeredExtra) {
        const [first]=presentationCatalog.visuals;
        first.caption={en:'Panels a–b; a, old distribution; b, single model. Panel summary compiled from the registered Results figure index.',
          'zh-CN':'面板 a–b；a，旧分布；b，单模型。面板摘要据已登记的结果图索引汇编。'};
        first.chart_types=[{knowledge_id:'method',panel:'a, b',label:{en:'old distribution and single model','zh-CN':'旧分布与单模型'}}];
      }
      if (abstractOnly) return { evidence:{
        source_inventory:[{id:source.id,disposition:'assessed',sha256:scenario==='abstract-unverified-source' ? 'sha256:'+'0'.repeat(64) : source.sha256,pages:2}],
        ...(scenario==='abstract-already-reported' ? {} : {source_abstract:{status:'unavailable',reason:'The original passage was not included in the Evidence handoff.',source:fixtureEvidence.source_abstract.source}}),
      }};
      if (extraWindow) return { evidence:{author_claims:[{id:'abstract-claim',claim:'The abstract describes the comparison.',status:'supported',attribution:'author_interpretation',
        sources:[{source_id:'paper',locator:{kind:'pdf-page',page:1}}]}]} };
    },
  });
  let session=start;
  const next=()=>nextReadingAction(session);
  const submit=async (key,value,action)=>accept(session,action ?? await next(),key,value);
  const packet=async action=>JSON.parse((await readFile(action.arguments.prompt,'utf8')).split('\n\n').at(-1));
  const restart=async ()=>{
    session=await resumeReadingSession({runRoot});
    await recordReadingEvent(session,{kind:'runtime-evidence',hostProfile:f.profile,evidence:f.evidence});
  };
  await submit('zh-CN',template.views[1]);
  await submit('presentation',template.editor);
  await recordReadingEvent(session,{kind:'render-assets',renderOptions:{}});
  const integration=await readOwnedArtifact({artifactRoot:runRoot,artifactId:'integration'});
  const catalog=JSON.parse(integration.bytes).presentation;
  const issues=catalog.visuals.map(visual=>({
    severity:'material',kind:'result-comparison',detail:'Confirm the comparison displayed in '+visual.id+'.',
    evidence_location:visual.source_id+' p. '+visual.locator.page+', '+visual.id,completion_condition:'Use the checked groups and direction for '+visual.id+'.',
    repair_owner:'science',affected_languages:['en','zh-CN'],
    repair_scope:{status:'located',section_ids:['findings'],knowledge_ids:[],visual_ids:[visual.id],editor_fields:[],
      ...(registeredExtra ? {chart_panels:[{visual_id:visual.id,panel:'a'},{visual_id:visual.id,panel:'b'}]} : {})},
    scientific_gap:{id:'verify-'+visual.id,question:'Which comparison is displayed in '+visual.id+'?',
      impact:'May change the result.',severity:'material',owner_role:'results',
      source_kind:'original_page',source_ids:[visual.source_id],target_sections:['findings']},
  }));
  if (panelRetry) {
    issues[0].source_refs=[{source_id:'paper',locator:{kind:'pdf-page',page:1}}];
    issues[0].repair_scope.chart_panels=issues[0].repair_scope.chart_panels.slice(1);
  }
  if (pageOnly) for (const issue of issues) {
    if (scenario==='page-result-retry') issue.kind='result';
    issue.source_refs=[{source_id:'paper',locator:{kind:'pdf-page',page:1}}];
    issue.repair_scope.visual_ids=[];
    delete issue.repair_scope.chart_panels;
  }
  issues.push({severity:'material',kind:'writing',detail:'Clarify the scope of the conclusion.',evidence_location:'paper p. 1, findings',completion_condition:'Restrict conclusions to the observed groups.',repair_owner:'writer',
    repair_scope:{status:'located',section_ids:['findings'],knowledge_ids:[],visual_ids:[],editor_fields:[]}});
  const scope=issues.slice(0,2).map((issue,index)=>({issue_id:'issue-'+(index+1),gap_id:issue.scientific_gap.id,
    source_ids:issue.scientific_gap.source_ids,visual_ids:issue.repair_scope.visual_ids}));
  assert.equal((await submit('review',{...template.review,issues})).status,registered ? 'revision_required' : 'completed_with_limits');
  if (!registered) {
    assert.equal((await next()).status,'completed_with_limits');
    const plan=await recordReadingEvent(session,{kind:'inspect-continuation'});
    assert.equal(plan.can_continue,true,JSON.stringify(plan));
    assert.deepEqual(plan.issue_ids,['issue-1','issue-2','issue-3']);
    assert.deepEqual(plan.remaining_task_keys,['enrich-late-results','en-r2','zh-CN-r2','presentation-r2','review-r2']);
    assert.equal(plan.required_additional_calls,0);
    assert.equal(plan.includes_local_review,true);
    assert.deepEqual(plan.original_page_results_repair,scope);
    const authorization={authorization_id:'results-corrections',reason:'Verify located gaps in the registered original PDF.',
      checkpoint_fingerprint:plan.checkpoint_fingerprint,issue_ids:plan.issue_ids,max_additional_calls:0,max_additional_review_rounds:0};
    const authorize=changes=>recordReadingEvent(session,{kind:'authorize-continuation',authorization:{...authorization,...changes}});
    await assert.rejects(()=>authorize({}), /CONTINUATION_SCIENCE_SCOPE_UNAUTHORIZED/);
    await assert.rejects(()=>authorize({original_page_results_repair:scope.slice(0,1)}), /ORIGINAL_PAGE_RESULTS_REPAIR_INVALID/);
    await assert.rejects(()=>authorize({original_page_results_repair:scope,max_additional_calls:1}), /ORIGINAL_PAGE_RESULTS_REPAIR_INVALID/);
    assert.equal((await authorize({original_page_results_repair:scope})).status,'authorized');
  }
  await restart();

  const results=await next();
  assert.equal(results.summary.task.id,'enrich-late-results');
  assert.match(results.arguments.prompt,/enrich-late-results\.txt$/);
  const input=await packet(results);
  if (!registered) assert.deepEqual(input.original_page_results_repair.scope,scope);
  assert.deepEqual(input.original_sources.map(source=>source.id),scope[0].source_ids);
  assert.equal(input.enrichment_policy.allow_targeted_methods,false);
  const resolutions=issues.slice(0,2).map(({scientific_gap:gap,repair_scope:repairScope})=>({gap_id:gap.id,classification:'paper_fact',status:'recovered',
    explanation:'Physical page 1 shows the authorized comparison.',consequence:'Use the original comparison.',
    target_sections:gap.target_sections,source_ids:gap.source_ids,
    ...(registeredExtra && !pageOnly ? {chart_registration:repairScope.chart_panels.map(row=>({...row,status:'unchanged'}))} : {})}));
  const output={run_id:runId,role:'results',resolutions};
  if (!registered) {
    const wrongPage={...output,visual_corrections:[{visual_id:catalog.visuals[0].id,source_id:catalog.visuals[0].source_id,page:2}]};
    await assert.rejects(()=>submit('enrich-late-results',wrongPage,results),/ORIGINAL_PAGE_RESULTS_REPAIR_INVALID/);
  }
  await submit('enrich-late-results',output,results);
  await restart();

  const writer=await next();
  assert.equal(writer.summary.task.id,'en-r2');
  assert.deepEqual((await packet(writer)).enrichment_context.resolutions,resolutions);
  const revised=template.views.map(view=>({...view,enrichment_consumption:resolutions.map(answer=>({gap_id:answer.gap_id,
    section_heading:view.sections.find(item=>item.id==='findings').heading}))}));
  if (retryEditor) {
    for (const view of revised) {
      const findings=view.sections.find(item=>item.id==='findings');
      findings.paragraphs[0]+=view.language==='en' ? ' The original pages confirm the revised comparison.' : '原页核对确认修订后的比较。';
    }
  }
  await submit('en-r2',revised[0],writer);
  const translation=await next();
  assert.equal(translation.summary.task.id,'zh-CN-r2');
  await submit('zh-CN-r2',revised[1],translation);
  const editor=await next();
  const updatedEditor={...template.editor,views_fingerprint:readingFirstViewsFingerprint(revised)};
  const recordRetry=async current=>recordReadingEvent(session,{kind:'continuation-receipt',execution_id:current.execution_id,
    observation:withEvidence({execution_id:current.execution_id,action_id:current.action_id,agent_id:current.host_handle,
      tool_call:{name:current.host_action,arguments:current.arguments},raw_result_text:'Synthetic Editor returned',status:'observed'})});
  const collectRetry=current=>recordReadingEvent(session,{kind:'accept-editor-repair',execution_id:current.execution_id,settled:true});
  let firstEditorRetry;
  if (retryEditor) {
    const rejected={...updatedEditor,outside_scope:true};
    const rejection=await submit('presentation-r2',rejected,editor);
    assert.equal(rejection.status,'completed_with_limits');
    assert.equal(rejection.rejection.reason,'READING_FIRST_REPAIR_SCOPE_EXCEEDED');
    const rejectedArtifact=await readOwnedArtifact({artifactRoot:runRoot,artifactId:rejection.receipt.artifact_id});
    assert.deepEqual(JSON.parse(rejectedArtifact.bytes),rejected);
    await restart();
    let retry=await next();
    assert.equal(retry.action,'dispatch');
    assert.equal(retry.kind,'continuation');
    assert.equal(retry.original_action_id,editor.action_id);
    assert.equal(retry.host_handle,'host-'+editor.action_id);
    assert.equal(retry.arguments.target,retry.host_handle);
    assert.match(retry.arguments.prompt,/Start from prior_editor/);
    assert.equal(retry.editor_repair_output,'native/presentation-r2-retry-1.json');
    assert.equal((await next()).code,'HOST_CONTINUATION_OUTCOME_UNKNOWN');
    await recordRetry(retry);
    const wait=await next();
    assert.equal(wait.action,'wait');
    assert.equal(wait.kind,'editor-retry');
    assert.equal(wait.execution_id,retry.execution_id);
    const waitingPlan=await recordReadingEvent(session,{kind:'inspect-continuation'});
    assert.equal(waitingPlan.can_continue,false);
    assert.equal(waitingPlan.reason,'READING_SESSION_EDITOR_RETRY_AWAITS_COLLECTION');
    const manual=await recordReadingEvent(session,{kind:'continuation-intent',action_id:editor.action_id,
      execution_id:'early-retry',message:'This must wait for the running editor.'});
    assert.equal(manual.execution_id,retry.execution_id);
    if (registered) {
      // A completed host call without a usable output stays charged. A second try must use a new file.
      const firstRetry=retry;
      const missing=await collectRetry(firstRetry);
      assert.equal(missing.code,'READING_SESSION_EDITOR_RETRY_OUTPUT_MISSING');
      await restart();
      assert.deepEqual(await collectRetry(firstRetry),missing);
      retry=await next();
      assert.equal(retry.host_handle,firstRetry.host_handle);
      assert.notEqual(retry.execution_id,firstRetry.execution_id);
      assert.equal(retry.editor_repair_output,'native/presentation-r2-retry-2.json');
      assert.match(retry.arguments.prompt,/READING_SESSION_EDITOR_RETRY_OUTPUT_MISSING/);
      await recordRetry(retry);
    }
    await writeFile(join(runRoot,retry.editor_repair_output),JSON.stringify(updatedEditor));
    // Even a valid file is merely a draft while the latest child is still running.
    assert.equal((await next()).action,'wait');
    await restart();
    assert.equal((await next()).execution_id,retry.execution_id);
    await assert.rejects(()=>recordReadingEvent(session,{kind:'accept-editor-repair',execution_id:retry.execution_id}),/READING_SESSION_CONTINUATION_INVALID/);
    const accepted=await collectRetry(retry);
    assert.equal(accepted.status,'pending_review');
    assert.deepEqual(await collectRetry(retry),accepted);
    firstEditorRetry={retry,accepted};
    assert.deepEqual((await readOwnedArtifact({artifactRoot:runRoot,artifactId:rejection.receipt.artifact_id})).bytes,rejectedArtifact.bytes);
  } else await submit('presentation-r2',updatedEditor,editor);
  const verifier=await next();
  const reviewInput=await packet(verifier);
  assert.equal(reviewInput.review_scope,'local');
  if (retryEditor) {
    const notes = await Promise.all(reviewInput.presentation.notes.map(note=>readFile(note.content_ref.path,'utf8')));
    assert.ok(notes.some(content=>content.includes('The original pages confirm the revised comparison.')));
    assert.ok(notes.some(content=>content.includes('原页核对确认修订后的比较。')));
  }
  assert.equal(verifier.summary.budget.total_limit,maxTotalCalls);
  const totalUsed=registered && retryEditor ? 17 : retryEditor ? 16 : 15;
  assert.equal(verifier.summary.budget.total_used,totalUsed);
  if (extraWindow) {
    const newIssues=issues.slice(0,2).map(({scientific_gap,...issue})=>({...issue,detail:'Check the remaining comparison for '+(issue.repair_scope.visual_ids[0] ?? scientific_gap.id),
      ...(registeredExtra && !pageOnly ? {repair_scope:{...issue.repair_scope,chart_panels:issue.repair_scope.chart_panels.slice(0,1)}} : {})}));
    const abstractSection=revised[0].sections.find(row=>row.module_id==='abstract');
    newIssues.unshift({severity:'material',kind:'source-fidelity',repair_owner:'writer',detail:'Check the author abstract on physical page 1.',evidence_location:'paper p. 1, author abstract',completion_condition:'Match the author abstract in its original language.',
      repair_scope:{status:'located',section_ids:[abstractSection.id],knowledge_ids:[],visual_ids:[],editor_fields:[]}});
    const sourceRef=page=>({source_id:'paper',locator:{kind:'pdf-page',page}});
    const limitSection=revised[0].sections.find(row=>row.module_id==='limitations').id;
    if (panelRetry) {
      newIssues[1].repair_scope.chart_panels=[{visual_id:catalog.visuals[0].id,panel:scenario==='panel-unknown' ? 'z' : 'a'}];
      if (scenario==='panel-outside-page') newIssues[1].source_refs=[sourceRef(2)];
    }
    if (pageOnly) {
      newIssues[0]={...issues[2]};
      if (scenario==='page-outside-prior-scope') newIssues[1].source_refs=[sourceRef(2)];
    } else newIssues[2].repair_scope={...newIssues[2].repair_scope,section_ids:['findings',limitSection]};
    if (abstractOnly) {
      newIssues[0].kind='abstract-fidelity';
      newIssues[0].detail=scenario==='abstract-ambiguous-page' ? 'Restore the abstract on physical pp. 1–2.' : 'Restore the author abstract on physical p. 1.';
      for (const [index,kind] of ['comparison-condition','result-coverage'].entries()) {
        const issue=newIssues[index+1];
        issue.kind=kind;
        issue.repair_owner='writer';
        delete issue.repair_scope.chart_panels;
      }
    }
    const method=template.review.key_nodes.find(node=>node.kind==='method_application');
    const keyNodes=[...template.review.key_nodes.filter(node=>node!==method),
      {...method,section_ids:[...method.section_ids,'findings'],source_refs:[sourceRef(2)]},
      {...method,section_ids:[...method.section_ids,limitSection],source_refs:[sourceRef(3)]}];
    if (plugin) {
      await recordReadingEvent(session, {kind:'host_observation', action_id:verifier.action_id, observation:observe(verifier)});
      for (let i=0; i<19; i++) {
        const intent = await recordReadingEvent(session, {kind:'continuation-intent', action_id:verifier.action_id,
          execution_id:'fixture-review-fragment-'+i, message:'Continue the assigned review.'});
        assert.equal(intent.status,'prepared',JSON.stringify(intent));
        const continuation = await next();
        assert.equal(continuation.action,'dispatch',JSON.stringify(continuation));
        await recordRetry(continuation);
      }
    }
    assert.equal((await submit('review-r2',{...template.review,...fixtureCropFallbacks(reviewInput),key_nodes:keyNodes,issues:newIssues,
      issue_outcomes:fixtureResolvedIssues(reviewInput).map((row,index)=>({...row,status:'unresolved',
        ...(row.requirement_outcomes ? {requirement_outcomes:row.requirement_outcomes.map(part=>({...part,status:'unresolved',
          finding:newIssues[[1,2,0][index]].detail}))} : {}),
        issue_ids:['issue-'+[2,3,1][index]],finding:newIssues[[1,2,0][index]].detail}))},verifier)).status,'completed_with_limits');
    await restart();
    const terminal=await next();
    assert.equal(terminal.status,'completed_with_limits');
    assert.equal(terminal.summary.budget.total_used,plugin ? 34 : totalUsed);
    const extra=await recordReadingEvent(session,{kind:'inspect-continuation'});
    if (panelRetry && scenario!=='panel-same-page') {
      assert.equal(extra.can_continue,false);
      assert.equal(extra.reason,'READING_FIRST_CONTINUATION_SCIENCE_SCOPE_UNAUTHORIZED');
      return;
    }
    if (pageOnly) {
      if (scenario==='page-outside-prior-scope') {
        assert.equal(extra.can_continue,false);
        assert.equal(extra.reason,'READING_FIRST_CONTINUATION_SCIENCE_SCOPE_UNAUTHORIZED');
        return;
      }
      assert.equal(extra.can_continue,true,extra.reason);
      const scope=extra.original_page_results_repair;
      assert.deepEqual(scope.map(row=>[row.issue_id,row.visual_ids,row.source_refs]),
        [['issue-2',[],[sourceRef(1)]],['issue-3',[],[sourceRef(1)]]]);
      const authorization={authorization_id:'original-page-only',reason:'Check the assigned pages only.',
        checkpoint_fingerprint:extra.checkpoint_fingerprint,issue_ids:extra.issue_ids,
        max_additional_calls:extra.required_additional_calls,max_additional_task_calls:extra.required_additional_task_calls,
        max_additional_review_rounds:1,original_page_results_repair:scope,review_source_scope:extra.review_source_scope};
      const approve=patch=>recordReadingEvent(session,{kind:'authorize-continuation',authorization:{...authorization,...patch}});
      await assert.rejects(()=>approve({original_page_results_repair:scope.slice(1)}),/ORIGINAL_PAGE_RESULTS_REPAIR_INVALID/);
      assert.equal((await approve({})).status,'authorized');
      await restart();
      const action=await next(), packetIn=await packet(action);
      assert.equal(action.summary.task.id,'enrich-late-results-r3');
      assert.deepEqual(packetIn.original_page_results_repair.scope,scope);
      assert.equal(packetIn.chart_registration,undefined);
      const value={run_id:runId,role:'results',resolutions:packetIn.gaps.map(gap=>({gap_id:gap.id,
        status:'recovered',classification:'paper_fact',source_ids:gap.source_ids,source_refs:[sourceRef(1)],
        target_sections:gap.target_sections,explanation:'Checked the assigned page.',consequence:'Keep the comparison.'}))};
      const wrong=structuredClone(value);
      wrong.resolutions[0].source_refs=[sourceRef(2)];
      await assert.rejects(()=>submit('enrich-late-results-r3',wrong,action),/ORIGINAL_PAGE_RESULTS_REPAIR_INVALID/);
      await submit('enrich-late-results-r3',value,action);
      await restart();
      const nextWriter=await next();
      assert.equal(nextWriter.summary.task.id,'en-r3');
      if (scenario!=='page-result-retry') return;
      const views=revised.map(view=>({...view,enrichment_consumption:[...resolutions,...value.resolutions].map(answer=>({
        gap_id:answer.gap_id,section_heading:view.sections.find(item=>item.id==='findings').heading}))}));
      await submit('en-r3',views[0],nextWriter);
      await submit('zh-CN-r3',views[1]);
      await submit('presentation-r3',{...template.editor,views_fingerprint:readingFirstViewsFingerprint(views)});
      const third=await next(), thirdInput=await packet(third);
      const remaining=newIssues[1];
      const outcomes=fixtureResolvedIssues(thirdInput).map(row=>row.issue_id!=='issue-2' ? row : {
        ...row,status:'unresolved',issue_ids:['issue-1'],finding:remaining.detail,
        ...(row.requirement_outcomes ? {requirement_outcomes:row.requirement_outcomes.map(part=>({...part,status:'unresolved',
          finding:remaining.detail}))} : {})});
      assert.equal((await submit('review-r3',{...template.review,...fixtureCropFallbacks(thirdInput),key_nodes:keyNodes,
        issues:[remaining],issue_outcomes:outcomes},third)).status,'completed_with_limits');
      await restart();
      const fourth=await recordReadingEvent(session,{kind:'inspect-continuation'});
      assert.equal(fourth.can_continue,true,fourth.reason);
      assert.deepEqual(fourth.original_page_results_repair,[{...scope[0],issue_id:'issue-1',gap_id:'local-review-3-issue-1'}]);
      assert.equal(fourth.max_additional_review_rounds,1);
      assert.equal((await next()).status,'completed_with_limits');
      return;
    }
    assert.equal(extra.can_continue,true,JSON.stringify(extra));
    if (abstractOnly && scenario!=='abstract-only') {
      assert.equal(extra.original_page_results_repair,undefined);
      assert.deepEqual(extra.remaining_task_keys,['en-r3','zh-CN-r3','presentation-r3','review-r3']);
      return;
    }
    assert.deepEqual(extra.remaining_task_keys,['enrich-late-results-r3','en-r3','zh-CN-r3','presentation-r3','review-r3']);
    assert.deepEqual(extra.tasks.map(task=>task.role),['results','english-writer','translation','reading-editor','independent-verifier']);
    assert.equal(extra.required_additional_calls,registeredExtra ? 3 : 0);
    assert.equal(extra.required_additional_task_calls,4);
    assert.equal(extra.max_additional_review_rounds,1);
    const approvedScope=extra.original_page_results_repair;
    assert.equal(approvedScope.length,abstractOnly ? 1 : 3);
    assert.deepEqual(approvedScope.map(item=>item.source_refs),abstractOnly ? [[sourceRef(1)]] : registeredExtra
      ? [[sourceRef(1)],[sourceRef(1)],[sourceRef(1)]] : [[sourceRef(1)],[sourceRef(1),sourceRef(2)],[sourceRef(1),sourceRef(2)]]);
    if (registeredExtra && !abstractOnly) assert.deepEqual(approvedScope.slice(1).map(item=>item.chart_panels),newIssues.slice(1).map(issue=>issue.repair_scope.chart_panels));
    assert.deepEqual(approvedScope[0].visual_ids,[]);
    assert.equal(extra.issues[0].repair_owner,'writer');
    const localApproval={authorization_id:'second-local-window', reason:'Approve Results checks plus one extra local review.',
      checkpoint_fingerprint:extra.checkpoint_fingerprint,issue_ids:extra.issue_ids,max_additional_calls:registeredExtra ? 3 : 0,
      max_additional_task_calls:4,max_additional_review_rounds:1,original_page_results_repair:approvedScope,
      review_source_scope:extra.review_source_scope};
    const approve=changes=>recordReadingEvent(session,{kind:'authorize-continuation',authorization:{...localApproval,...changes}});
    await assert.rejects(()=>approve({max_additional_task_calls:3}),/AUTHORIZATION_INVALID/);
    await assert.rejects(()=>approve({max_additional_review_rounds:0}),abstractOnly
      ? /CONTINUATION_(?:AUTHORIZATION_INVALID|REVIEW_REQUIRED)|ORIGINAL_PAGE_RESULTS_REPAIR_INVALID/
      : /SCIENCE_SCOPE_UNAUTHORIZED/);
    await assert.rejects(()=>approve({original_page_results_repair:approvedScope.slice(1)}),/ORIGINAL_PAGE_RESULTS_REPAIR_INVALID/);
    if (registeredExtra) {
      await assert.rejects(()=>approve({max_additional_calls:2}),/BUDGET_INSUFFICIENT/);
      const expanded=structuredClone(approvedScope);
      if (abstractOnly) expanded[0].source_refs.push(sourceRef(2));
      else expanded[1].chart_panels.push({visual_id:catalog.visuals[0].id,panel:'b'});
      await assert.rejects(()=>approve({original_page_results_repair:expanded}),/ORIGINAL_PAGE_RESULTS_REPAIR_INVALID/);
    }
    assert.equal((await next()).summary.budget.total_used,plugin ? 34 : totalUsed);
    let main;
    if (plugin) {
      main = await postrunMainSession(t, f, runRoot);
      const offered = await main.step('inspect-continuation');
      assert.equal(offered.kind, 'select-continuation-limit', JSON.stringify(offered));
      assert.equal(offered.minimum_total_limit,39);
      const limit = minimum ? 39 : 43;
      const selectionMessage = minimum ? 'selection-minimum' : 'selection';
      const approvalMessage = minimum ? 'approval-minimum' : 'approval';
      await main.user(selectionMessage, `总上限 ${limit}`);
      const selected = await main.step('inspect-continuation');
      assert.match(selected.proposal, /^sha256:[a-f0-9]{64}$/);
      await main.user(approvalMessage, selected.approval_reply);
      const approved = await main.step('authorize-continuation');
      assert.equal(approved.status,'authorized',JSON.stringify(approved));
      t.diagnostic(JSON.stringify({selection_message:selectionMessage,selected_limit:limit,continuation_proposal:selected.proposal,
        approval_message:approvalMessage,authorization_id:approved.authorization_id,cost:selected.cost}));
      if (minimum) {
        await restart();
        const {budget} = await recordReadingEvent(session,{kind:'inspect-continuation'});
        assert.deepEqual([budget.total_used,budget.original_total_limit,budget.total_limit,budget.additional_limit],[34,36,39,3]);
        const control = join(runRoot,'control');
        const checkpointNames = (await readdir(control)).filter(name=>/^reading-checkpoint-\d+\.json$/.test(name))
          .sort((a,b)=>Number(/\d+/.exec(b)[0])-Number(/\d+/.exec(a)[0]));
        const {state,checkpoint_fingerprint} = JSON.parse(await readFile(join(control,checkpointNames[0])));
        const matches = state.continuationAuthorizations.filter(row=>row.authorization.authorization_id===approved.authorization_id);
        assert.equal(matches.length,1);
        const [recorded] = matches;
        assert.deepEqual(recorded.authorization,{...localApproval,authorization_id:approved.authorization_id,reason:selected.approval_reply});
        assert.deepEqual(recorded.required_keys,extra.remaining_task_keys);
        assert.equal(recorded.additional_task_calls,4);
        assert.equal(recorded.baseline_execution_count,34);
        assert.equal(state.executionLedger.length,34);
        const prior = await readOwnedArtifact({artifactRoot:runRoot,artifactId:recorded.prior_checkpoint.artifact_id});
        assert.equal(JSON.parse(prior.bytes).checkpoint_fingerprint,extra.checkpoint_fingerprint);
        assert.deepEqual(await main.step('authorize-continuation'),approved);
        t.diagnostic(JSON.stringify({checkpoint:checkpoint_fingerprint,prior_checkpoint:extra.checkpoint_fingerprint,budget,
          ledger_length:state.executionLedger.length,authorization_id:approved.authorization_id,count:matches.length,
          additional_task_calls:recorded.additional_task_calls,extra_rounds:recorded.authorization.max_additional_review_rounds}));
        return;
      }
    } else assert.equal((await approve({})).status,'authorized');
    await restart();
    const newer=await next(), newInput=await packet(newer);
    assert.equal(newer.summary.task.id,'enrich-late-results-r3');
    assert.deepEqual(newInput.original_page_results_repair.scope,approvedScope);
    const newerResults=newInput.gaps.map(gap=>({gap_id:gap.id,classification:'paper_fact',status:'recovered',
      explanation:'The assigned page supports this revised explanation.',consequence:'Read the source accurately.',
      target_sections:gap.target_sections,source_ids:gap.source_ids,source_refs:approvedScope.find(row=>row.gap_id===gap.id).source_refs,
      ...(approvedScope.find(row=>row.gap_id===gap.id).chart_panels ? {chart_registration:approvedScope.find(row=>row.gap_id===gap.id).chart_panels.map(row=>({...row,status:'unchanged'}))} : {})}));
    const abstractText='A synthetic study compares two groups. The abstract ends here.';
    if (abstractOnly) {
      assert.equal(newInput.chart_registration,undefined);
      assert.equal(newInput.original_page_results_repair.review_issues.length,1);
      assert.match(newInput.original_page_results_repair.result_contract,/complete author abstract verbatim/);
      newerResults[0].explanation=abstractText;
      newerResults[0].consequence=abstractText;
    }
    if (plugin) {
      newerResults[1].explanation = 'The error axis increases upwards. Lower error indicates better performance. The green marker is approximately 2.0234.';
      newerResults[2].explanation = 'Each category has one aggregate bar per model. The separate proportion panel increases along the horizontal axis.';
    }
    const badRef=structuredClone(newerResults);
    badRef[0].source_refs[0].locator.page=3;
    await assert.rejects(()=>submit('enrich-late-results-r3',{run_id:runId,role:'results',resolutions:badRef},newer),/ORIGINAL_PAGE_RESULTS_REPAIR_INVALID/);
    const revisedPresentation=structuredClone(template.presentationCatalog);
    const output={run_id:runId,role:'results',resolutions:newerResults};
    if (registeredExtra && !abstractOnly) {
      const [first,second]=revisedPresentation.visuals;
      const finding=revisedPresentation.map.findings.find(row=>row.section_id==='findings');
      const [summary,chartLabel,findingLabel]=[ `visuals/${first.id}/caption`, `visuals/${first.id}/chart_types/0/label`, `map/findings/${finding.id}/label` ];
      const available=newInput.chart_registration.presentation_text_targets;
      const correction=(address,after)=>{
        const {gap_id,visual_id,panel,before}=available.find(row=>row.visual_id===first.id && row.address===address);
        return {gap_id,visual_id,panel,address,before,after};
      };
      const corrections=[correction(summary,'grouped averages'),correction(chartLabel,'grouped averages'),
        correction(findingLabel,'The source finding has been corrected')];
      assert.ok(!available.some(row=>row.address===`visuals/${second.id}/caption`));
      await assert.rejects(()=>submit('enrich-late-results-r3',{...output,presentation_text_corrections:[
        {...corrections[0],before:'single model'},
      ]},newer),/SCOPED_PRESENTATION_TEXT_INVALID/);
      output.presentation_text_corrections=corrections;
      first.caption.en=first.caption.en.replace('old distribution','grouped averages');
      first.caption['zh-CN']=first.caption['zh-CN'].replace('旧分布','分组均值');
      first.chart_types[0].label={en:'grouped averages and single model','zh-CN':'分组均值与单模型'};
      finding.label={en:'The source finding has been corrected','zh-CN':'已修正原始发现'};
    }
    if (resultsBudgetRetry) {
      const [target]=newInput.chart_registration.targets;
      const visual=newInput.chart_registration.visuals.find(row=>row.visual_id===target.visual_id);
      const broken={...output,presentation_text_corrections:undefined,visual_corrections:[{
        visual_id:visual.visual_id,source_id:visual.source_id,page:visual.page,label:visual.label,caption:visual.caption,
        chart_types:visual.chart_types.map(row=>({...row,knowledge_id:'unregistered-chart'})),
      }]};
      const outOfScope=structuredClone(broken);
      outOfScope.visual_corrections[0].chart_types=[...visual.chart_types,{...visual.chart_types[0],panel:'z'}];
      const inspect=()=>recordReadingEvent(session,{kind:'inspect-continuation'});
      const sameChart={run_id:runId,role:'results',identity:{run_id:runId},input_fingerprint:'sha256:'+'a'.repeat(64),
        sources:[],resolutions:newerResults.map(({chart_registration,...answer})=>answer),visual_corrections:[visual]};
      const rejectedEnvelope=value=>submit('enrich-late-results-r3',value,newer);
      for (const change of [{resolutions:badRef},{visual_corrections:[{...visual,page:visual.page+1}]},
        {repair_declarations:[]},{visual_corrections:broken.visual_corrections}]) {
        await assert.rejects(()=>rejectedEnvelope({...sameChart,...change}),error=>
          error.code==='READING_FIRST_ORIGINAL_PAGE_RESULTS_REPAIR_INVALID' && !error.recovery?.results_chart_repair);
        assert.equal((await inspect()).can_continue,false);
      }
      await assert.rejects(()=>rejectedEnvelope(sameChart),error=>
        error.code==='READING_FIRST_ORIGINAL_PAGE_RESULTS_REPAIR_INVALID' && error.recovery?.results_chart_repair===true
        && error.recovery.visual_id===target.visual_id && error.recovery.panels.includes(target.panel)
        && error.recovery.fields.includes('identity') && error.recovery.fields.includes('input_fingerprint'));
      await restart();
      const envelopePlan=await inspect();
      assert.equal(envelopePlan.can_continue,true);
      assert.equal(envelopePlan.retry.action_id,newer.action_id);
      assert.equal(envelopePlan.retry.handle,'host-'+newer.action_id);
      assert.equal(envelopePlan.required_additional_calls,1);
      assert.equal(envelopePlan.max_additional_review_rounds,0);
      assert.deepEqual(envelopePlan.remaining_task_keys,extra.remaining_task_keys);
      await assert.rejects(()=>submit('enrich-late-results-r3',outOfScope,newer),error=>
        error.code==='READING_FIRST_CHART_REGISTRATION_INVALID' && error.recovery?.panels?.[0]==='z');
      assert.equal((await inspect()).can_continue,false);
      await assert.rejects(()=>submit('enrich-late-results-r3',broken,newer),error=>
        error.code==='READING_FIRST_CHART_REGISTRATION_INVALID' && error.recovery?.results_chart_repair===true);
      await restart();
      const intent={kind:'continuation-intent',action_id:newer.action_id,execution_id:'retry-registered-chart',
        message:newer.arguments.prompt+'\nKeep the old registration.'};
      await assert.rejects(()=>recordReadingEvent(session,intent),/READING_FIRST_CALL_BUDGET_EXHAUSTED/);
      const retryPlan=await inspect();
      assert.equal(retryPlan.can_continue,true,JSON.stringify(retryPlan));
      assert.deepEqual(retryPlan.remaining_task_keys,extra.remaining_task_keys);
      assert.equal(retryPlan.retry.action_id,newer.action_id);
      assert.equal(retryPlan.retry.handle,'host-'+newer.action_id);
      assert.equal(retryPlan.required_additional_calls,1);
      assert.equal(retryPlan.required_additional_task_calls,0);
      assert.equal(retryPlan.max_additional_review_rounds,0);
      assert.equal(retryPlan.includes_local_review,true);
      assert.equal(retryPlan.original_page_results_repair,undefined);
      const native=join(runRoot,'native','enrich-late-results-r3.json');
      await writeFile(native,JSON.stringify(output));
      assert.equal((await inspect()).can_continue,false);
      await writeFile(native,JSON.stringify(broken));
      const authorization={authorization_id:'bump-chart-retry',reason:'Approve one more execution for the original Results action.',
        checkpoint_fingerprint:retryPlan.checkpoint_fingerprint,issue_ids:retryPlan.issue_ids,retry_action_id:newer.action_id,
        max_additional_calls:1,max_additional_task_calls:0,max_additional_review_rounds:0};
      const approveRetry=changes=>recordReadingEvent(session,{kind:'authorize-continuation',authorization:{...authorization,...changes}});
      await assert.rejects(()=>approveRetry({max_additional_calls:0}),/BUDGET_INSUFFICIENT/);
      await assert.rejects(()=>approveRetry({retry_action_id:'another-action'}),/AUTHORIZATION_INVALID/);
      await assert.rejects(()=>approveRetry({original_page_results_repair:approvedScope}),/AUTHORIZATION_INVALID/);
      await assert.rejects(()=>approveRetry({max_additional_task_calls:1}),/AUTHORIZATION_INVALID/);
      await assert.rejects(()=>approveRetry({max_additional_review_rounds:1}),/AUTHORIZATION_INVALID/);
      const recorded=await approveRetry();
      assert.equal(recorded.status,'authorized');
      await restart();
      assert.deepEqual(await approveRetry(),recorded);
      assert.equal((await inspect()).can_continue,false);
      assert.equal((await recordReadingEvent(session,intent)).status,'prepared');
      const prepared=await inspect();
      const control=join(runRoot,'control');
      const priorName=(await readdir(control)).filter(name=>/^reading-checkpoint-\d+\.json$/.test(name))
        .sort((a,b)=>Number(/\d+/.exec(b)[0])-Number(/\d+/.exec(a)[0]))[0];
      const priorPath=join(control,priorName), priorBytes=await readFile(priorPath);
      const prior=JSON.parse(priorBytes), oldExecution=prior.state.executionLedger.at(-1);
      assert.equal(prepared.checkpoint_fingerprint,prior.checkpoint_fingerprint);
      const feedback='先读冻结指令和控制器诊断，找回前次针对该面板的 visual_corrections 草稿。候选知识 ID 为 method，仅当其定义与原页实际测量相符时使用。'
        +'以草稿为基础恢复受影响图件的完整 chart_types，仅更正获批面板的图型知识链接，并从对应 resolution.chart_registration 删除该已修改面板的条目。'
        +'保留其他面板、图件和原图注。仅在已核实获批原页足以支持时填 classification=paper_fact、status=recovered，并附允许的 source_refs。'
        +'不得将保留已判错的知识链接当作完成修复。';
      const correction={authorization_id:'fix-pending-results-feedback',checkpoint_fingerprint:prepared.checkpoint_fingerprint,
        original_action_id:newer.action_id,execution_id:intent.execution_id,host_handle:retryPlan.retry.handle,
        previous_feedback_fingerprint:'sha256:'+createHash('sha256').update(intent.message).digest('hex'),
        target_knowledge_id:'method',feedback};
      const fix=changes=>recordReadingEvent(session,{kind:'repair-prepared-results-feedback',approval:{...correction,...changes}});
      for (const change of [{feedback:'Rewrite the result.'},{target_knowledge_id:'unregistered-chart'},
        {host_handle:'another-agent'},{original_action_id:'another-role'},{execution_id:'another-execution'},
        {previous_feedback_fingerprint:prepared.checkpoint_fingerprint},{checkpoint_fingerprint:retryPlan.checkpoint_fingerprint},
        {max_additional_calls:1}]) await assert.rejects(()=>fix(change),/READING_FIRST_PREPARED_RESULTS_FEEDBACK_INVALID/);
      const cli=fileURLToPath(new URL('../../scripts/v3/reading-session-cli.mjs',import.meta.url));
      const eventFile=join(f.root,'feedback-repair-event.json'), runtimeFile=join(f.root,'feedback-repair-runtime.json');
      await writeFile(eventFile,JSON.stringify({kind:'repair-prepared-results-feedback',approval:correction}));
      await writeFile(runtimeFile,JSON.stringify({kind:'runtime-evidence',hostProfile:f.profile,evidence:f.evidence}));
      const applied=await promisify(execFile)(process.execPath,[cli,'event','--run-root',runRoot,'--input',eventFile,'--runtime-input',runtimeFile]);
      const fixed=JSON.parse(applied.stdout);
      assert.deepEqual(fixed,{recorded:true,status:'prepared',execution_id:intent.execution_id,authorization_id:correction.authorization_id});
      await restart();
      assert.deepEqual(await fix(),fixed);
      assert.deepEqual(await readFile(priorPath),priorBytes);
      assert.deepEqual((await inspect()).budget,prepared.budget);
      assert.equal((await recordReadingEvent(session,intent)).status,'prepared');
      const resumed=await next();
      assert.equal(resumed.original_action_id,newer.action_id);
      assert.equal(resumed.host_handle,retryPlan.retry.handle);
      assert.equal(resumed.execution_id,oldExecution.execution_id);
      assert.equal(resumed.host_action,oldExecution.tool);
      assert.deepEqual(resumed.arguments,{...oldExecution.arguments,prompt:newer.arguments.prompt+'\n'+feedback+
        oldExecution.arguments.prompt.slice(intent.message.length)});
      await assert.rejects(()=>fix(),/READING_FIRST_PREPARED_RESULTS_FEEDBACK_INVALID/);
      await recordRetry(resumed);
    }
    await submit('enrich-late-results-r3',output,newer);
    await restart();
    const v3=revised.map(view=>({...view,enrichment_consumption:[...resolutions,...newerResults].map(answer=>({gap_id:answer.gap_id,
      section_heading:view.sections.find(item=>item.id===answer.target_sections[0]).heading}))}));
    if (abstractOnly) {
      v3[0].sections=v3[0].sections.map(row=>row.id===abstractSection.id ? {...row,paragraphs:[abstractText]} : row);
      v3[1].sections=v3[1].sections.map(row=>row.id===abstractSection.id ? {...row,paragraphs:['一项合成研究比较两组。摘要到此结束。']} : row);
      const writer=await next(), writerInput=await packet(writer);
      assert.deepEqual(writerInput.enrichment_context.resolutions.find(row=>row.gap_id===approvedScope[0].gap_id),newerResults[0]);
      assert.match(await readFile(writer.arguments.prompt,'utf8'),/preserve every sentence verbatim/);
      await submit('en-r3',v3[0],writer);
    } else {
      if (registeredExtra) v3[1]=originalLanguageFixtureViews(v3,revisedPresentation,'en')[1];
      await submit('en-r3',v3[0]);
    }
    if (plugin) await postrunTranslationRepair(t, {session,runRoot,runId,source:v3[0],target:v3[1],action:await next()});
    else await submit('zh-CN-r3',v3[1]);
    const latestEditor={...template.editor,views_fingerprint:readingFirstViewsFingerprint(v3)};
    if (retryAcrossWindows) {
      const roundThreeEditor=await next();
      const invalid=structuredClone(latestEditor);
      invalid.argument.question.text.en='Q'.repeat(241);
      invalid.argument.conclusion.text.en='C'.repeat(301);
      invalid.argument.claims[0].evidence['zh-CN']='证'.repeat(131);
      const rejection=await submit('presentation-r3',invalid,roundThreeEditor);
      assert.equal(rejection.rejection.reason,'READING_FIRST_REPAIR_SCOPE_EXCEEDED');
      assert.deepEqual(rejection.rejection.fields,['argument.question.text.en']);
      await restart();
      const inspected=await recordReadingEvent(session,{kind:'inspect-continuation'});
      assert.equal(inspected.reason,'READING_FIRST_EDITOR_RETRY_AVAILABLE');
      assert.equal(inspected.editor_retry.action_id,roundThreeEditor.action_id);
      assert.deepEqual(inspected.editor_retry.scope_fields,['argument.question.text.en']);
      const evidenceField='argument.claims['+invalid.argument.claims[0].id+'].evidence.zh-CN';
      assert.deepEqual(inspected.editor_retry.validation.map(({field})=>field),['argument.conclusion.text.en',evidenceField]);
      const retry=await next();
      assert.equal(retry.action,'dispatch');
      assert.equal(retry.original_action_id,roundThreeEditor.action_id);
      assert.equal(retry.host_handle,'host-'+roundThreeEditor.action_id);
      assert.equal(retry.editor_repair_output,'native/presentation-r3-retry-1.json');
      assert.match(retry.arguments.prompt,/Revert these out-of-scope changes to prior_editor: argument\.question\.text\.en/);
      assert.match(retry.arguments.prompt,/evidence\.zh-CN","language":"zh-CN","actual_length":131,"max_length":130/);
      await recordRetry(retry);
      await restart();
      assert.equal((await next()).execution_id,retry.execution_id);
      await writeFile(join(runRoot,retry.editor_repair_output),JSON.stringify(latestEditor));
      assert.equal((await collectRetry(retry)).status,'pending_review');
      await restart();
      assert.deepEqual(await collectRetry(firstEditorRetry.retry),firstEditorRetry.accepted);
    } else if (plugin) {
      const editorAction = await next();
      const accepted = await packet(editorAction);
      assert.equal(accepted.views_fingerprint,readingFirstViewsFingerprint(accepted.views));
      await submit('presentation-r3',{...latestEditor,views_fingerprint:accepted.views_fingerprint},editorAction);
    } else await submit('presentation-r3',latestEditor);
    const extraVerifier=await next(), extraInput=await packet(extraVerifier);
    assert.equal(extraInput.review_scope,'local');
    assert.deepEqual(extraInput.review_source_refs,registeredExtra ? [sourceRef(1)] : [sourceRef(1),sourceRef(2)]);
    assert.deepEqual(extraInput.review_source_scope,extra.review_source_scope);
    if (abstractOnly) {
      assert.deepEqual(extraInput.enrichment_context.resolutions.find(row=>row.gap_id===approvedScope[0].gap_id),newerResults[0]);
      assert.equal(extraInput.issues.length,3);
    }
    assert.equal(extraVerifier.summary.budget.total_used,plugin ? 40 : maxTotalCalls+(registeredExtra ? 3 : 0)+Number(resultsBudgetRetry));
    assert.equal(extraVerifier.summary.budget.total_limit,maxTotalCalls+(plugin ? 7 : registeredExtra ? 3 : 0)+Number(resultsBudgetRetry));
    const finalReview = plugin ? {...template.review,new_issue_ids:['issue-1','issue-2','issue-3'],issues:[
      {severity:'minor',kind:'figure-wording',detail:'Distinguish increasing axis values from decreasing error as the preferred direction.',
        repair_owner:'writer',evidence_location:'Findings, first figure axis',impact:'Axis direction can be confused with the error criterion.'},
      {severity:'minor',kind:'figure-reading',detail:'Label the value read from the green marker as approximate.',
        repair_owner:'writer',evidence_location:'Findings, first figure green marker',impact:'The note implies more precision than the graph supplies.'},
      {severity:'minor',kind:'figure-wording',detail:'Identify the horizontal proportion axis.',
        repair_owner:'writer',evidence_location:'Findings, first figure horizontal axis',impact:'Readers have to infer which axis presents proportions.'},
    ]} : template.review;
    assert.equal((await submit('review-r3',{...finalReview,...fixtureCropFallbacks(extraInput),issue_outcomes:fixtureResolvedIssues(extraInput)},extraVerifier)).status,'reading_complete');
    await restart();
    const complete=await next();
    assert.equal(complete.status,'reading_complete');
    if (registeredExtra && !abstractOnly) {
      const source=await inspectReadingFirstPublicationSource(complete.publication_source);
      assert.deepEqual(source.presentation.visuals[0].caption,revisedPresentation.visuals[0].caption);
      assert.deepEqual(source.presentation.visuals[0].chart_types,revisedPresentation.visuals[0].chart_types);
      assert.deepEqual(source.presentation.map.findings,revisedPresentation.map.findings);
      const [en,zh]=['en','zh-CN'].map(language=>source.candidate.notes.find(note=>note.language===language).content);
      assert.match(en,/grouped averages and single model/);
      assert.match(en,/a, grouped averages; b, single model/);
      assert.match(en,/The source finding has been corrected/);
      assert.match(zh,/分组均值与单模型/);
      assert.match(zh,/a，分组均值；b，单模型/);
      assert.match(zh,/已修正原始发现/);
      if (plugin) await postrunPublish(t, main, f.root, complete);
    }
    assert.equal((await readOwnedArtifact({artifactRoot:runRoot,artifactId:'reading-review-r2'})).receipt.role,'independent-verifier');
    return;
  }
  assert.equal((await submit('review-r2',{...template.review,...fixtureCropFallbacks(reviewInput),issue_outcomes:fixtureResolvedIssues(reviewInput)},verifier)).status,'reading_complete');
  await restart();
  const complete=await next();
  assert.equal(complete.status,'reading_complete');
  assert.equal(complete.summary.budget.total_used,totalUsed);
  assert.deepEqual((await readOwnedArtifact({artifactRoot:runRoot,artifactId:'integration'})).bytes,integration.bytes);
  assert.deepEqual(JSON.parse(await readFile(join(runRoot,'reading/review.json'),'utf8')).issues,issues);
});

for (const scenario of ['controller','verifier','missing-science','explicit-id']) test('unroutable review retains original bytes: '+scenario,async t=>{
  const verifier=scenario==='verifier', missingScience=scenario==='missing-science', explicit=scenario==='explicit-id';
  const f = await configuredFixture(t), template = await configuredSessionTemplate(t);
  if (verifier) f.profile.capabilities={task_continuation:continuationCapability()};
  let session = await createFrozenReading22(missingScience ? {...f.options,includeRepairs:false,enrichmentPolicy:{sources:[],allow_targeted_methods:true}} : f.options);
  const runRoot = join(f.root, 'runs', 'run'), content = await scienceOutputs(f, template.presentationCatalog);
  const accept = async (action, path, value) => {
    const observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', path + '.json'), JSON.stringify(value));
    return { result: await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation }), observation };
  };
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session);
    await accept(action, action.role, content(action.role));
  }
  await accept(await nextReadingAction(session), 'en', template.views[0]);
  await accept(await nextReadingAction(session), 'zh-CN', template.views[1]);
  await accept(await nextReadingAction(session), 'presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const action = await nextReadingAction(session);
  const review = { ...template.review, issues: [{ severity: 'material', kind: 'presentation',
    detail:explicit ? 'Clarify '+String.fromCharCode(96)+'findings'+String.fromCharCode(96)+'.' : 'The findings need clarification.',
    ...(verifier ? {} : {repair_owner:missingScience ? 'science' : 'editor'}),
    ...(missingScience ? {scientific_gap:{id:'late',question:'What allocation was used?',impact:'Changes interpretation',severity:'material',
      owner_role:'evidence',source_kind:'original_page',source_ids:[],target_sections:['Study']}} : {}),
    repair_scope: { status: 'unresolved', section_ids: [], knowledge_ids: [], visual_ids: [], editor_fields: [] } }] };
  const { result, observation } = await accept(action, 'review', review);
  assert.equal(result.status, 'review_unroutable');
  assert.deepEqual(result.routing.gaps[0].missing_fields,verifier ? ['repair_owner','repair_scope'] : ['repair_scope']);
  assert.equal(!!result.routing.gaps[0].cited_targets,explicit);
  const bytes=await readFile(join(runRoot,'reading/review.json'));
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const actionAfter=await nextReadingAction(session);
  assert.equal(actionAfter.kind,'review-scope');
  assert.deepEqual(await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation }), result);
  const annotations=[{issue_id:'issue-1',fields:{
    ...(verifier ? {repair_owner:'editor'} : {}),
    repair_scope:{status:'located',section_ids:[actionAfter.routing.scope_options.section_ids[0]],knowledge_ids:[],visual_ids:[],editor_fields:[]},
  }}];
  let routed;
  if (verifier) {
    const execution_id='complete-verifier-scope';
    await recordReadingEvent(session,{kind:'continuation-intent',action_id:action.action_id,execution_id,message:'Complete the review routing.'});
    const continuation=await nextReadingAction(session);
    assert.equal(continuation.host_handle,'host-'+action.action_id);
    await recordReadingEvent(session,{kind:'continuation-receipt',execution_id,observation:withEvidence({execution_id,
      action_id:continuation.action_id,agent_id:continuation.host_handle,tool_call:{name:continuation.host_action,arguments:continuation.arguments},
      raw_result_text:'Synthetic continuation',status:'observed'})});
    await writeFile(join(runRoot,'native/review-scope.json'),JSON.stringify(annotations));
    routed=await recordReadingEvent(session,{kind:'accept-review-scope',execution_id});
  } else routed=await recordReadingEvent(session,{kind:'annotate-review-scope',...(explicit ? {} : {annotations})});
  assert.equal(routed.status,missingScience ? 'completed_with_limits' : 'revision_required');
  if (missingScience) {
    const stopped=await nextReadingAction(session);
    assert.equal(stopped.continuation.reason,'READING_FIRST_CONTINUATION_SCIENCE_SCOPE_UNAUTHORIZED');
    assert.equal(stopped.continuation.can_continue,false);
  }
  assert.deepEqual(await readFile(join(runRoot,'reading/review.json')),bytes);
});

for (const extended of [false,true]) test('renderer repairs compare against their latest reviewed candidate: '+extended, async t => {
  const f = await configuredFixture(t), template = await configuredSessionTemplate(t);
  const session = await createFrozenReading22(f.options), runRoot = join(f.root, 'runs', 'run');
  const content = await scienceOutputs(f, template.presentationCatalog);
  const accept = async (action, path, value) => {
    const observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', path + '.json'), JSON.stringify(value));
    return recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  };
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session);
    await accept(action, action.role, content(action.role));
  }
  await accept(await nextReadingAction(session), 'en', template.views[0]);
  await accept(await nextReadingAction(session), 'zh-CN', template.views[1]);
  await accept(await nextReadingAction(session), 'presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const review = { ...template.review, issues: [{ severity: 'material', kind: 'layout', detail: 'Correct the rendered finding.', repair_owner: 'renderer', affected_paths: [template.candidate.notes[0].path], repair_scope: { status: 'located', section_ids: ['findings'], knowledge_ids: [], visual_ids: [], editor_fields: [] } }] };
  assert.equal((await accept(await nextReadingAction(session), 'review', review)).status, 'revision_required');
  assert.equal((await nextReadingAction(session)).kind, 'renderer-repair');
  await recordReadingEvent(session, { kind: 'renderer-repair' });
  await assert.rejects(() => nextReadingAction(session), /RENDER_REPAIR_UNAVAILABLE/);
  const existingTargets = template.candidate.notes.map(note => ({ path: note.path, bytes: Buffer.from(note.content.replace(note.language === 'en' ? '## Personal Notes' : '## 个人笔记', 'Renderer correction.\n\n' + (note.language === 'en' ? '## Personal Notes' : '## 个人笔记'))), managedHash: note.managedHash }));
  await recordReadingEvent(session, { kind: 'renderer-repair', renderOptions: { targetRegistry: template.candidate.targetRegistry, existingTargets } });
  const localReview = await nextReadingAction(session);
  assert.equal(localReview.stage, 'reading');
  const repeatReview={...review,issues:[...review.issues,{
    severity:'material',kind:'presentation',detail:'Clarify the reviewed finding.',repair_owner:'editor',
    repair_scope:{status:'located',section_ids:['findings'],knowledge_ids:[],visual_ids:[],editor_fields:[]},
  }]};
  assert.equal((await accept(localReview, 'review-r2', extended ? repeatReview : template.review)).status, extended ? 'completed_with_limits' : 'reading_complete');
  if (extended) {
    const inspection=await recordReadingEvent(session,{kind:'inspect-continuation'});
    await recordReadingEvent(session,{kind:'authorize-continuation',authorization:{authorization_id:'repair-renderer-again',
      reason:'Fix remaining renderer issue',checkpoint_fingerprint:inspection.checkpoint_fingerprint,issue_ids:inspection.issue_ids,
      max_additional_calls:inspection.required_additional_calls,max_additional_review_rounds:1}});
    await recordReadingEvent(session,{kind:'renderer-repair',renderOptions:{targetRegistry:template.candidate.targetRegistry,existingTargets}});
    const editor=structuredClone(template.editor);
    editor.languages.en.overview[0].text='This describes the bounded evidence and its limits.';
    await accept(await nextReadingAction(session),'presentation-r3',editor);
    await assert.rejects(()=>nextReadingAction(session),/RENDER_REPAIR_UNAVAILABLE/);
    const updatedTargets=existingTargets.map(row=>({...row,bytes:Buffer.from(row.bytes.toString().replace('Renderer correction.','Renderer second correction.'))}));
    await recordReadingEvent(session,{kind:'renderer-repair',renderOptions:{targetRegistry:template.candidate.targetRegistry,existingTargets:updatedTargets}});
    await accept(await nextReadingAction(session),'review-r3',template.review);
    assert.equal((await nextReadingAction(session)).status,'reading_complete');
  }
});

test('registers repair slots only when selected and validates science overrides', () => {
  const scientificInput = { role_artifacts: ['a', 'b', 'c', 'd', 'e', 'f'] };
  const options = { runId: 'run', scientificInput, sourceLanguage: 'zh-CN', checkpointCount: 2, includeRepairs: true };
  const result = buildReadingSessionTasks({ ...options, scienceTaskOverrides: { evidence: { native_path: 'other/evidence.json' } } });
  assert.equal(result.scienceTasks.evidence.native_path, 'other/evidence.json');
  assert.equal(result.taskBindings.en.role, 'translation');
  assert.equal(result.taskBindings['presentation-r2'].role, 'reading-editor');
  assert.throws(() => buildReadingSessionTasks({ ...options, scienceTaskOverrides: { evidence: { artifact_id: 'other' } } }), /TASK_OVERRIDE/);
  assert.throws(() => buildReadingSessionTasks({ ...options, taskOverrides: { en: { native_path: '../outside.json' } } }), /TASK_CONFLICT/);
});

test('rejects missing identities, unbounded checkpoints and conflicting task overrides', () => {
  const scientificInput = { role_artifacts: ['a', 'b', 'c', 'd', 'e', 'f'] };
  assert.throws(() => buildReadingSessionTasks({ runId: 'run', scientificInput, sourceLanguage: 'en' }), /CHECKPOINT_COUNT/);
  assert.throws(() => buildReadingSessionTasks({ runId: 'run', scientificInput: { role_artifacts: ['a'] }, sourceLanguage: 'en', checkpointCount: 1 }), /SCIENCE_IDENTITIES/);
  assert.throws(() => buildReadingSessionTasks({ runId: 'run', scientificInput: { role_artifacts: ['a', 'b', 'c', 'd', 'e', 'e'] }, sourceLanguage: 'en', checkpointCount: 1 }), /SCIENCE_IDENTITIES/);
  assert.throws(() => buildReadingSessionTasks({ runId: 'run', scientificInput, sourceLanguage: 'en', checkpointCount: 1, taskOverrides: { 'zh-CN': { role: 'chinese-writer' } } }), /TASK_OVERRIDE/);
});

test('predeclares independent enrichment tasks only for the selected policy and repair scope', () => {
  const options = { runId: 'run', scientificInput: { role_artifacts: ['a', 'b', 'c', 'd', 'e', 'f'] }, sourceLanguage: 'en', checkpointCount: 4 };
  const policy = { sources: [], allow_targeted_methods: true };
  const initial = buildReadingSessionTasks({ ...options, enrichmentPolicy: policy });
  for (const role of ['evidence', 'methods', 'results']) {
    const task = initial.taskBindings['enrich-initial-' + role];
    assert.equal(task.role, role);
    assert.equal(task.source_root, 'sources/enrich-initial-' + role);
    assert.equal(initial.taskBindings['enrich-late-' + role], undefined);
  }
  const repair = buildReadingSessionTasks({ ...options, enrichmentPolicy: policy, includeRepairs: true });
  assert.equal(repair.taskBindings['enrich-late-methods'].role, 'methods');
  assert.throws(() => buildReadingSessionTasks({ ...options, enrichmentPolicy: policy, taskOverrides: { 'enrich-initial-evidence': { source_root: '../outside' } } }), /TASK_CONFLICT/);
  assert.throws(() => buildReadingSessionTasks({ ...options, enrichmentPolicy: policy, taskOverrides: { 'enrich-initial-evidence': { source_root: 'native' } } }), /TASK_CONFLICT/);
  assert.throws(() => buildReadingSessionTasks({ ...options, enrichmentPolicy: policy, taskOverrides: { 'enrich-initial-evidence': { role: 'methods' } } }), /TASK_OVERRIDE/);
});

test('session freezes selected enrichment policy and profile', async t => {
  const f = await configuredFixture(t), policy = { sources: [], allow_targeted_methods: true };
  const session = await createFrozenReading22({ ...f.options, enrichmentPolicy: policy });
  assert.equal((await nextReadingAction(session)).role, 'evidence');
  const state = JSON.parse(await readFile(join(f.root, 'runs', 'run', 'control', 'science-state.json'), 'utf8'));
  const binding = state.data.prepared.runControl.reading_first_binding;
  assert.deepEqual(binding.enrichment_policy, policy);
  assert.equal(binding.enrichment_session_profile, 'reading-session-enrichment-1.0');
});

test('initial enrichment preserves the observed task across source snapshot recovery', async t => {
  const f = await configuredFixture(t), runRoot = join(f.root, 'runs', 'run');
  const gap = { id: 'design', question: 'What allocation was used?', impact: 'Changes interpretation', severity: 'material', owner_role: 'evidence', source_kind: 'cited_method', source_ids: [], target_sections: ['Study'] };
  let session = await createFrozenReading22({ ...f.options, enrichmentPolicy: { sources: [], allow_targeted_methods: true } });
  const content = await scienceOutputs(f);
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session), observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', action.role + '.json'), JSON.stringify(content(action.role, action.role === 'integration' ? { important_gaps: [gap] } : {})));
    await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  }
  const action = await nextReadingAction(session), observation = observe(action);
  assert.equal(action.action, 'dispatch');
  assert.match(action.arguments.prompt, /enrich-initial-evidence/);
  await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
  await mkdir(join(runRoot, 'sources', 'enrich-initial-evidence'), { recursive: true });
  await writeFile(join(runRoot, 'sources', 'enrich-initial-evidence', 'snapshot.txt'), 'synthetic snapshot');
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const pending = await nextReadingAction(session);
  assert.equal(pending.action, 'reconcile');
  assert.equal(pending.action_id, action.action_id);
  const snapshot = join(runRoot, 'sources', 'enrich-initial-evidence', 'snapshot.txt');
  const snapshotBytes = await readFile(snapshot);
  const source = { id: 'method', path: snapshot, sha256: 'sha256:' + createHash('sha256').update(snapshotBytes).digest('hex'), byte_length: snapshotBytes.length, version: 'v1', kind: 'cited_method', scope: 'synthetic method', reference: 'synthetic reference' };
  const answer = { gap_id: gap.id, classification: 'background', explanation: 'The source reports random allocation.', consequence: 'It supports the design account.', status: 'recovered', target_sections: ['Study'], source_ids: ['method'] };
  await writeFile(join(runRoot, 'native', 'enrich-initial-evidence.json'), JSON.stringify({ run_id: 'run', role: 'evidence', sources: [source], resolutions: [answer] }));
  await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  session = await resumeReadingSession({ runRoot });
  await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  const next = await nextReadingAction(session);
  assert.equal(next.action, 'dispatch');
  assert.match(await readFile(join(runRoot, 'instructions', 'en.txt'), 'utf8'), /random allocation/);
  await writeFile(snapshot, 'changed snapshot');
  await assert.rejects(() => resumeReadingSession({ runRoot }), /READING_FIRST_SOURCE_CHANGED/);
});

for (const total of [10, 11]) test(`initial enrichment reserves the full chain at total budget ${total}`, async t => {
  const f = await configuredFixture(t), runRoot = join(f.root, 'runs', 'run');
  const gap = { id: 'design', question: 'What allocation was used?', impact: 'Changes interpretation', severity: 'material', owner_role: 'evidence', source_kind: 'original_page', source_ids: [], target_sections: ['Study'] };
  const session = await createFrozenReading22({ ...f.options, maxCalls: 4, maxTotalCalls: total, enrichmentPolicy: { sources: [], allow_targeted_methods: true } });
  const content = await scienceOutputs(f);
  for (let i = 0; i < 6; i++) {
    const action = await nextReadingAction(session), observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(join(runRoot, 'native', action.role + '.json'), JSON.stringify(content(action.role, action.role === 'integration' ? { important_gaps: [gap] } : {})));
    await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  }
  const next = await nextReadingAction(session);
  if (total === 10) { assert.equal(next.action, 'reconcile'); assert.equal(next.code, 'READING_FIRST_CALL_BUDGET_EXHAUSTED'); }
  else { assert.equal(next.action, 'dispatch'); assert.match(next.arguments.prompt, /enrich-initial-evidence/); }
});

for (const scenario of [{ sourceLanguage: 'en' }, { sourceLanguage: 'zh-CN' }, { sourceLanguage: 'en', noRepairs: true }, { sourceLanguage: 'en', shortBudget: true }, { sourceLanguage: 'en', shortBudget: true, transferToCodex: true }, { sourceLanguage: 'en', translationOnly: true }, { sourceLanguage: 'en', translationOnly: true, extraReview: true }, { sourceLanguage: 'en', visualCorrection: true }, { sourceLanguage: 'en', visualCorrection: true, chartTypeCorrection: true }, { sourceLanguage: 'en', blockedRecovery: true }, { sourceLanguage: 'en', visualCorrection: true, editorRecovery: true }, { sourceLanguage: 'en', methodArchive: 'new' }, { sourceLanguage: 'en', methodArchive: 'duplicate' }, { sourceLanguage: 'en', methodArchive: 'new', punctuatedMethod: true }]) test(`late session repair ${JSON.stringify(scenario)}`, async t => {
  const { sourceLanguage, noRepairs, shortBudget, transferToCodex, translationOnly, visualCorrection, editorRecovery, chartTypeCorrection, blockedRecovery, extraReview, methodArchive, punctuatedMethod } = scenario;
  const methodFilename = punctuatedMethod ? 'method, CD8+ & (中文).pdf' : 'method.pdf';
  const f = await configuredFixture(t, { systemTemp: Boolean(methodArchive), ...(transferToCodex ? { host: 'dsh' } : {}) }), template = await configuredSessionTemplate(t);
  if (visualCorrection) {
    template.presentationCatalog.sources = [{ id: 'paper', path: template.presentationCatalog.source_pdf }];
    template.presentationCatalog.visuals[0].source_id = 'paper';
  }
  if (chartTypeCorrection || blockedRecovery) template.presentationCatalog.visuals[0].chart_types = [{ knowledge_id: 'method', label: { en: 'Intervals', 'zh-CN': '区间图' }, panel: 'b,d,e' }];
  if (blockedRecovery) f.profile.capabilities = { task_continuation: continuationCapability() };
  let session = await createFrozenReading22({ ...f.options, sourceLanguage, includeRepairs: !noRepairs, maxTotalCalls: shortBudget ? 14 : 15, enrichmentPolicy: { sources: [], allow_targeted_methods: true } });
  const runRoot = join(f.root, 'runs', 'run'), content = await scienceOutputs(f, template.presentationCatalog);
  let transferred = false;
  const accept = async (action, path, value) => {
    assert.equal(action.action, 'dispatch');
    const instructionPath = join(runRoot, 'instructions', path + '.txt');
    const nativePath = join(runRoot, 'native', path + '.json');
    if (transferred) {
      assert.equal(action.host_action, 'collaboration.spawn_agent');
      assert.deepEqual(action.arguments, { task_name: action.arguments.task_name, message: instructionPath, model: 'codex-test', reasoning_effort: 'medium', fork_turns: 'none' });
    } else assert.equal(action.arguments.prompt, instructionPath);
    const instruction = await readFile(instructionPath, 'utf8');
    assert.ok(instruction.split(/\r?\n/).some(line => line.endsWith(': ' + nativePath)), 'expected the assigned native output path in ' + instructionPath);
    const observation = observe(action);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
    await writeFile(nativePath, JSON.stringify(value));
    return recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
  };
  for (let i = 0; i < 6; i++) { const action = await nextReadingAction(session); await accept(action, action.role, content(action.role)); }
  const targetLanguage = sourceLanguage === 'en' ? 'zh-CN' : 'en';
  const viewFor = language => template.views.find(view => view.language === language);
  await accept(await nextReadingAction(session), sourceLanguage, viewFor(sourceLanguage));
  await accept(await nextReadingAction(session), targetLanguage, viewFor(targetLanguage));
  await accept(await nextReadingAction(session), 'presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const gap = { id: 'late', question: 'What allocation was used?', impact: 'Changes interpretation', severity: 'material', owner_role: 'evidence', source_kind: 'original_page', source_ids: [], target_sections: ['Study'] };
  if (methodArchive) gap.source_kind = 'cited_method';
  const issue = { severity: 'material', kind: 'scientific-gap', detail: 'Allocation unclear', repair_owner: 'science', affected_languages: [targetLanguage], scientific_gap: gap, repair_scope: { status: 'located', section_ids: [template.views[1].sections[0].id], knowledge_ids: [], visual_ids: visualCorrection || blockedRecovery ? ['fig-one'] : [], editor_fields: [] } };
  if (translationOnly) { issue.repair_owner = 'writer'; delete issue.scientific_gap; }
  const first = await accept(await nextReadingAction(session), 'review', { ...template.review, issues: [issue] });
  if (noRepairs || shortBudget) {
    assert.equal(first.status, 'completed_with_limits');
    session = await resumeReadingSession({ runRoot });
    await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
    const terminal=await nextReadingAction(session);
    assert.equal(terminal.status,'completed_with_limits');
    assert.equal(JSON.parse(await readFile(terminal.summary.state_ref)).state.enrichmentRound,null);
    if (noRepairs) {
      const bytes = await readFile(terminal.summary.state_ref);
      const closed = await recordReadingEvent(session, { kind: 'close-with-limits', authorization_id: 'synthetic-no-continuation', user_reply: '不再续接' });
      assert.equal(closed.terminal.status, 'completed_with_limits');
      assert.equal(closed.cleanup.snapshot_status, 'removed');
      assert.deepEqual(await readFile(terminal.summary.state_ref), bytes);
      await assert.rejects(resumeReadingSession({ runRoot }), /READING_SESSION_TERMINATED/);
      return;
    }
    const plan=await recordReadingEvent(session,{kind:'inspect-continuation'});
    assert.equal(plan.can_continue,true);
    assert.equal(plan.required_additional_calls,1);
    assert.equal(plan.remaining_task_keys[0],'enrich-late-evidence');
    if (transferToCodex) {
      const initialCheckpoint = await readFile(terminal.summary.state_ref);
      const dispatch = { tool: 'collaboration.spawn_agent', model_argument: 'model', effort_argument: 'reasoning_effort', instruction_argument: 'message', task_name_argument: 'task_name', fresh_context: { argument: 'fork_turns', value: 'none' }, result_handle: f.profile.dispatch.result_handle };
      const hostProfile = { ...f.profile, host: 'codex', dispatch, session: { model: 'codex-test', reasoning_effort: 'medium' }, models: [{ model: 'codex-test', reasoning_efforts: ['medium'] }] };
      const evidence = { ...f.evidence, current_host: { name: 'codex', reference: 'synthetic Codex session' }, dispatch: { ...f.evidence.dispatch, tool: dispatch.tool }, fresh_context: { source: 'tool-schema', reference: 'synthetic Codex tool', ...dispatch.fresh_context } };
      const path = join(f.root, 'config', 'apa.local.json'), config = JSON.parse(await readFile(path));
      config.host = { name: 'codex', dispatch };
      const choice = { mode: 'explicit', ...hostProfile.session };
      config.models = { science: choice, overrides: {}, roles: Object.fromEntries(Object.keys(config.models.roles).map(role => [role, choice])) };
      await writeFile(path, JSON.stringify(config));
      const inspected = await recordReadingEvent(session, { kind: 'inspect-host-transfer' });
      assert.equal(inspected.can_transfer, true);
      assert.equal(inspected.checkpoint_fingerprint, plan.checkpoint_fingerprint);
      const event = { kind: 'authorize-host-transfer', hostProfile, evidence, authorization: { authorization_id: 'switch-to-codex', user_reply: 'Use Codex for the remaining work.', checkpoint_fingerprint: inspected.checkpoint_fingerprint } };
      await assert.rejects(() => recordReadingEvent(session, { ...event, authorization: { ...event.authorization, checkpoint_fingerprint: 'sha256:' + '0'.repeat(64) } }), /HOST_TRANSFER_CHECKPOINT_INVALID/);
      assert.equal((await recordReadingEvent(session, event)).recorded, true);
      assert.deepEqual(await readFile(terminal.summary.state_ref), initialCheckpoint);
      session = await resumeReadingSession({ runRoot });
      assert.equal((await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence })).status, 'blocked');
      assert.equal((await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile, evidence })).status, 'pass');
      assert.equal((await recordReadingEvent(session, event)).recorded, true);
      assert.deepEqual(await recordReadingEvent(session, { kind: 'inspect-continuation' }), plan);
      transferred = true;
    }
    await recordReadingEvent(session,{kind:'authorize-continuation',authorization:{authorization_id:'late-gap-budget',
      reason:'Approved late gap and downstream repairs',checkpoint_fingerprint:plan.checkpoint_fingerprint,issue_ids:plan.issue_ids,
      max_additional_calls:plan.recommended_additional_calls,max_additional_review_rounds:0}});
  } else assert.equal(first.status,'revision_required');
  const answer = { gap_id: gap.id, classification: 'paper_fact', explanation: 'The source reports random allocation.', consequence: 'It supports the design account.', status: 'recovered', target_sections: ['Study'], source_ids: ['paper'] };
  let archivedMethod;
  if (methodArchive) {
    const folder = join(runRoot, 'sources', 'enrich-late-evidence');
    await mkdir(folder, { recursive: true });
    const path = join(folder, methodFilename), bytes = Buffer.from('Synthetic accepted method document');
    await writeFile(path, bytes);
    if (methodArchive === 'duplicate') await writeFile(join(f.root, 'Clippings', 'same-method.pdf'), bytes);
    archivedMethod = { id: 'used-method', path, sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), byte_length: bytes.length,
      version: 'v1', kind: 'cited_method', scope: 'Allocation method', reference: 'Method reference', title: 'Verified synthetic method',
      doi: null, trace_reason: 'Explain the allocation method' };
    answer.classification = 'background';
    answer.source_ids = [archivedMethod.id];
  }
  const visualCorrections = [{ visual_id: 'fig-one', source_id: 'paper', page: 1, label: { en: 'Recovered figure', 'zh-CN': '恢复图像' }, caption: { en: 'Recovered original caption.', 'zh-CN': '已恢复的原始图注。' } }];
  if (chartTypeCorrection) visualCorrections[0].chart_types = [{ knowledge_id: 'method', label: { en: 'Intervals', 'zh-CN': '区间图' }, panel: 'd,e' }];
  if (!translationOnly) await accept(await nextReadingAction(session), 'enrich-late-evidence', { run_id: 'run', role: 'evidence', resolutions: [answer],
    ...(archivedMethod ? { sources: [archivedMethod] } : {}), ...(visualCorrection ? { visual_corrections: visualCorrections } : {}) });
  const en = structuredClone(template.views[0]), zh = structuredClone(template.views[1]);
  if (!translationOnly) {
    for (const view of [en, zh]) view.enrichment_consumption = [{ gap_id: 'late', section_heading: view.sections[0].heading }];
    await accept(await nextReadingAction(session), sourceLanguage + '-r2', sourceLanguage === 'en' ? en : zh);
  }
  await accept(await nextReadingAction(session), targetLanguage + '-r2', targetLanguage === 'en' ? en : zh);
  const editorAction = await nextReadingAction(session);
  if (!translationOnly) {
    const payload = JSON.parse((await readFile(join(runRoot, 'instructions', 'presentation-r2.txt'), 'utf8')).split('\n\n').at(-1));
    assert.deepEqual(payload.issues, [issue]);
  }
  const revisedEditor = { ...structuredClone(template.editor), views_fingerprint: readingFirstViewsFingerprint([en, zh]) };
  if (blockedRecovery) {
    const observation = observe(editorAction);
    await recordReadingEvent(session, { kind: 'host_observation', action_id: editorAction.action_id, observation });
    const intent = { kind: 'continuation-intent', action_id: editorAction.action_id, execution_id: 'editor-scope-recovery', message: 'Complete the original scoped Editor task.' };
    await assert.rejects(() => recordReadingEvent(session, intent), /CALL_BUDGET_EXHAUSTED/);
    const inspection = await recordReadingEvent(session,{kind:'inspect-continuation'});
    assert.equal(inspection.reason,'READING_FIRST_CONTINUATION_RECONCILIATION_REQUIRED');
    assert.deepEqual(inspection.unreconciled_tasks.map(row=>[row.task_id,row.reconcile_with]),[['presentation-r2','result']]);
    await assert.rejects(() => recordReadingEvent(session,{kind:'authorize-continuation',authorization:{
      authorization_id:'early',reason:'Repair',checkpoint_fingerprint:inspection.checkpoint_fingerprint,
      max_additional_calls:3,max_additional_review_rounds:0,issue_ids:inspection.issue_ids,
    }}),/RECONCILIATION_REQUIRED/);
    const invalid=structuredClone(revisedEditor);
    invalid.outside_scope=true;
    assert.equal((await accept(editorAction,'presentation-r2',invalid)).status,'completed_with_limits');
    const plan=await recordReadingEvent(session,{kind:'inspect-continuation'});
    assert.equal(plan.can_continue,true);
    assert.deepEqual(plan.remaining_task_keys,['presentation-r3','review-r2']);
    const authorization={authorization_id:'after-rejected-editor',reason:'Retry scoped Editor and recheck',
      checkpoint_fingerprint:plan.checkpoint_fingerprint,max_additional_calls:3,max_additional_review_rounds:0,issue_ids:plan.issue_ids,
      chart_type_corrections:[{visual_id:'fig-one',chart_types:[{knowledge_id:'method',label:{en:'Intervals','zh-CN':'Interval'},panel:'d,e'}]}]};
    await assert.rejects(()=>recordReadingEvent(session,{kind:'authorize-continuation',authorization:{...authorization,
      chart_type_corrections:[{...authorization.chart_type_corrections[0],visual_id:'unreviewed'}]}}),/VISUAL_CORRECTION_INVALID/);
    await recordReadingEvent(session,{kind:'authorize-continuation',authorization});
    await accept(await nextReadingAction(session),'presentation-r3',revisedEditor);
  }
  if (editorRecovery) {
    for (const language of ['en', 'zh-CN']) revisedEditor.languages[language].visuals = [{ id: 'fig-one', title: 'Recovered title', notes: [] }];
    const observation = observe(editorAction, 'synthetic-editor-r2');
    await recordReadingEvent(session, { kind: 'host_observation', action_id: editorAction.action_id, observation });
    await writeFile(join(runRoot, 'native/presentation-r2.json'), JSON.stringify(revisedEditor));
    const { data } = JSON.parse(await readFile(join(runRoot, 'control/science-state.json'), 'utf8'));
    assert.equal(data.prepared.runControl.reading_first_binding.presentation_profile, 'reading-editor-1.4');
    const broker = createOwnedArtifactBroker(data.brokerConfig);
    const controls = data.brokerConfig.authorized_bindings.filter(row => /^control\/reading-checkpoint-\d+\.json$/.test(row.artifact_path)).sort((a, b) => Number(a.revision) - Number(b.revision));
    let last, next;
    for (const row of controls) { const record = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'reading-checkpoint-' + row.revision }); if (!record) { next = row; break; } last = record; }
    const handoff = await readingRuntime.buildReadingFirstHandoff({ run: { run_id: 'run' }, dispatchContext: broker.dispatchContext, artifactRoot: runRoot, scientificInput: data.prepared.scientificInput });
    const restored = await readingRuntime.restoreReadingFirstRuntime({ handoff, runControl: { runId: 'run', artifactRoot: runRoot, dispatchContext: broker.dispatchContext }, checkpointReceipt: last.receipt });
    assert.equal(restored.ok, true, JSON.stringify(restored.errors));
    const request = restored.requests.find(row => row.emittedStep.action_id === editorAction.action_id);
    readingRuntime.recordReadingFirstRequestEvent({ controller: restored.controller, request, eventKey: 'result', payload: observation });
    const accepted = await readingRuntime.acceptReadingFirstResult({ controller: restored.controller, request, observation, capability: broker.issueCapability({ runId: 'run', actorId: request.task.owner_actor_id, role: request.task.role, artifactPath: request.task.artifact_path, revision: request.task.revision }) });
    // Synthetic historical equal-length rejection, retaining the real synthetic
    // owned bytes and observations. The former runtime omitted readingEditor.
    const historical = structuredClone(readingRuntime.snapshotReadingFirstRuntime(restored.controller));
    if (accepted.status !== 'completed_with_limits') historical.state.draftsRevision--;
    delete historical.state.readingEditor;
    historical.state.status = 'completed_with_limits';
    historical.state.rejection = { reason: 'READING_FIRST_REPAIR_SCOPE_EXCEEDED', task_id: request.task.task_id, native_path: join(runRoot, request.task.native_path), sha256: accepted.receipt.sha256, byte_length: accepted.receipt.byte_length, receipt: accepted.receipt, host: historical.state.observations.at(-1).host };
    delete historical.checkpoint_fingerprint;
    historical.checkpoint_fingerprint = readingRuntime.fingerprintReadingFirst(historical);
    await commitOwnedArtifact({ artifactRoot: runRoot, dispatchContext: broker.dispatchContext, capability: broker.issueCapability({ runId: 'run', actorId: next.actor_id, role: next.role, artifactPath: next.artifact_path, revision: next.revision }), artifact: { artifact_id: 'reading-checkpoint-' + next.revision, content: JSON.stringify(historical) }, expectedRevision: next.revision });
    session = await resumeReadingSession({ runRoot });
    await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
    assert.equal((await nextReadingAction(session)).status, 'completed_with_limits');
    const recovery = { kind: 'recover-rejected-editor', authorization: { authorization_id: 'synthetic-explicit-recovery', reason: 'User approved bounded recovery.', checkpoint_fingerprint: historical.checkpoint_fingerprint, rejection_fingerprint: readingRuntime.fingerprintReadingFirst(historical.state.rejection), max_additional_calls: 1 } };
    const recovered = await recordReadingEvent(session, recovery);
    assert.equal(recovered.status, 'pending_review');
    session = await resumeReadingSession({ runRoot });
    await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
    assert.deepEqual(await recordReadingEvent(session, recovery), recovered);
    await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  } else if (!blockedRecovery) await accept(editorAction, 'presentation-r2', revisedEditor);
  const local = await nextReadingAction(session);
  if (chartTypeCorrection || blockedRecovery) {
    const input = await readFile(join(runRoot, 'instructions', 'review-r2.txt'), 'utf8');
    assert.match(input, /d,e/);
    const { data } = JSON.parse(await readFile(join(runRoot, 'control/science-state.json'), 'utf8'));
    assert.equal(data.prepared.runControl.reading_first_binding.max_total_calls, 15);
  }
  if (visualCorrection) assert.match(await readFile(join(runRoot, 'instructions', 'review-r2.txt'), 'utf8'), /Recovered original caption/);
  const inventoryIssue = { severity: 'material', kind: 'method-inventory', repair_owner: 'editor', detail: 'Clarify the feeding duration in both method applications.',
    affected_languages: ['en', 'zh-CN'], repair_scope: { status: 'located', section_ids: ['methods'], knowledge_ids: [], visual_ids: [], editor_fields: [] } };
  await accept(local, 'review-r2', extraReview ? { ...template.review, issues: [inventoryIssue] } : template.review);
  if (extraReview) {
    const terminal = await nextReadingAction(session);
    assert.equal(terminal.status, 'completed_with_limits');
    const previous = await readFile(terminal.summary.state_ref);
    const inspection=await recordReadingEvent(session,{kind:'inspect-continuation'});
    assert.equal(inspection.can_continue,true);
    assert.deepEqual(inspection.remaining_task_keys,['presentation-r3','review-r3']);
    const authorization = { authorization_id: 'extra-local-review', reason: 'Explicit authorization for one more local review and its Editor repair.',
      checkpoint_fingerprint: JSON.parse(previous).checkpoint_fingerprint, max_additional_calls: 2, max_additional_review_rounds:1,issue_ids:inspection.issue_ids };
    await assert.rejects(() => recordReadingEvent(session, { kind: 'authorize-continuation', authorization: { ...authorization, issue_ids: ['unrelated'] } }), /AUTHORIZATION_INVALID/);
    await recordReadingEvent(session, { kind: 'authorize-continuation', authorization });
    assert.deepEqual(await readFile(terminal.summary.state_ref), previous);
    session = await resumeReadingSession({ runRoot });
    await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
    const editor = structuredClone(revisedEditor);
    editor.languages.en.methods[0].application = 'Tested after eight weeks of feeding.';
    editor.languages['zh-CN'].methods[0].application = '喂养 8 周后测定。';
    await accept(await nextReadingAction(session), 'presentation-r3', editor);
    const recheck = await nextReadingAction(session);
    const instruction = await readFile(join(runRoot, 'instructions/review-r3.txt'), 'utf8');
    assert.match(instruction, /eight weeks of feeding/);
    assert.match(instruction, /Clarify the feeding duration/);
    await accept(recheck, 'review-r3', template.review);
    session = await resumeReadingSession({ runRoot });
    await recordReadingEvent(session, { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence });
  }
  const done = await nextReadingAction(session);
  if (transferToCodex) {
    assert.equal(done.summary.budget.initial_dispatches, 15);
    assert.equal(done.summary.budget.total_limit, 15);
    const ready = await inspectReadingFirstPublicationSource(done.publication_source);
    const entries = ready.recipe.checkpoint.state.request_entries;
    const original = entries.filter(entry => !entry.request.packet.backend.configuration.host_transfer_authorization_id);
    const transferred = entries.filter(entry => entry.request.packet.backend.configuration.host_transfer_authorization_id === 'switch-to-codex');
    assert.equal(original.length, 4);
    assert.equal(transferred.length, 5);
    assert.ok(original.every(entry => entry.consumed && entry.request.emittedStep.action === 'Agent' && entry.request.packet.requested_model === 'm'));
    assert.ok(transferred.every(entry => entry.consumed && entry.request.emittedStep.action === 'collaboration.spawn_agent' && entry.request.packet.requested_model === 'codex-test'));
    assert.equal(ready.recipe.binding.host.name, 'dsh');
    await readingRuntime.restoreReadingFirstPublicationSource(ready.recipe);
  }
  if (extraReview) {
    assert.equal(done.summary.budget.total_limit, 17);
    const ready = await inspectReadingFirstPublicationSource(done.publication_source);
    assert.equal(ready.recipe.checkpoint.state.reviews, 3);
    assert.equal(ready.review_receipt.path, 'reading/review-r3.json');
    await readingRuntime.restoreReadingFirstPublicationSource(ready.recipe);
    const legacy=structuredClone(ready.recipe);
    const [row]=legacy.checkpoint.state.continuationAuthorizations;
    delete legacy.checkpoint.state.continuationAuthorizations;
    legacy.checkpoint.state.reviewExtension={authorization:{...row.authorization,method_id:'method'},prior_checkpoint:row.prior_checkpoint,
      original_total_limit:legacy.binding.max_total_calls,baseline_execution_count:row.baseline_execution_count,
      baseline_ledger_fingerprint:row.baseline_ledger_fingerprint};
    delete legacy.checkpoint.checkpoint_fingerprint;
    legacy.checkpoint.checkpoint_fingerprint=readingRuntime.fingerprintReadingFirst(legacy.checkpoint);
    delete legacy.recipe_fingerprint;
    legacy.recipe_fingerprint=readingRuntime.fingerprintReadingFirst(legacy);
    await readingRuntime.restoreReadingFirstPublicationSource(legacy);
  }
  assert.equal(done.status, 'reading_complete');
  if (archivedMethod) {
    assert.equal(done.used_method_sources[0].raw_status, 'pending_publication');
    assert.equal(done.used_method_sources[0].doi, null);
    const inspected = await inspectReadingFirstPublicationSource(done.publication_source);
    const original = f.options.scientificInput.sources[0];
    const result = await publishReadingFirstCandidate({ source: done.publication_source, vaultRoot: f.root,
      generation: 'method-publication', evidenceMode: 'synthetic', authorization: { authorization_id: 'method-test', user_reply: '发布' }, onPrepared() {},
      resources: [{ path: inspected.presentation.source_pdf, source_path: original.path, sha256: original.sha256, byte_length: original.byte_length },
        ...inspected.results_resource_manifest.resources.map(({ path, source_path, sha256, byte_length }) => ({ path, source_path, sha256, byte_length }))] });
    assert.equal(result.status, 'committed', JSON.stringify(result.error));
    const report = result.publication_sources, target = methodArchive === 'new' ? 'Raw/run/' + methodFilename : 'Clippings/same-method.pdf';
    for (const note of inspected.candidate.notes) {
      const content = await readFile(join(f.root, note.path), 'utf8');
      const destinations = [...content.matchAll(/\]\(([^)\n]+)\)/g)].map(match => decodeURI(match[1]));
      assert.ok(destinations.includes('../../' + target));
      if (punctuatedMethod) assert.doesNotMatch(content, /method%2C|CD8%2B|%26|\(中文\)\.pdf\)/);
    }
    if (methodArchive === 'new') {
      assert.equal(report.raw_supplements[0].path, target);
      assert.equal(report.raw_supplements[0].title, archivedMethod.title);
      assert.equal(report.raw_supplements[0].trace_reason, archivedMethod.trace_reason);
      assert.equal(report.raw_supplements[0].notes.length, 2);
      assert.ok((await readFile(result.result_path, 'utf8')).includes(archivedMethod.title));
    } else {
      assert.equal(report.raw_supplements.length, 0);
      assert.equal(report.source_path_remaps[0].new_path, target);
      await assert.rejects(readFile(join(f.root, 'Raw', 'run', 'method.pdf')), /ENOENT/);
    }
  }

});

test('empty enrichment policy preserves exact requests and instructions without gaps', async t => {
  const f = await configuredFixture(t), template = await configuredSessionTemplate(t);
  const runRoot = join(f.root, 'runs', 'run');
  const run = async withPolicy => {
    const session = await createFrozenReading22({ ...f.options, ...(withPolicy ? { enrichmentPolicy: { sources: [], allow_targeted_methods: true } } : {}) });
    const content = await scienceOutputs(f, template.presentationCatalog);
    const accept = async (action, path, value) => {
      const observation = observe(action);
      await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
      await writeFile(join(runRoot, 'native', path + '.json'), JSON.stringify(value));
      await recordReadingEvent(session, { kind: 'result', action_id: action.action_id, observation });
    };
    for (let i = 0; i < 6; i++) { const action = await nextReadingAction(session); await accept(action, action.role, content(action.role)); }
    const captured = [];
    for (const [path, value] of [['en', template.views[0]], ['zh-CN', template.views[1]], ['presentation', template.editor], ['review', template.review]]) {
      if (path === 'review') await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
      const action = await nextReadingAction(session);
      assert.ok(action.action_id);
      captured.push({ name: action.host_action, arguments: action.arguments, instruction: await readFile(join(runRoot, 'instructions', path + '.txt')) });
      await accept(action, path, value);
    }
    if (withPolicy) {
      const done = await nextReadingAction(session);
      const publication = await inspectReadingFirstPublicationSource(done.publication_source);
      assert.equal(publication.calls_used, 10);
      assert.ok(publication.source_bindings.every(row => !row.path.includes('enrich-')));
      assert.ok(publication.recipe.checkpoint.state.observations.every(row => !JSON.stringify(row).includes('enrich-')));
    } else {
      const closed = await recordReadingEvent(session, { kind: 'terminate', authorization_id: 'synthetic-baseline-close', user_reply: '终止' });
      assert.equal(closed.cleanup.snapshot_status, 'removed');
    }
    return captured;
  };
  const baseline = await run(false);
  // Preserve the closed fixture while giving the second independent run the exact same input paths.
  const prior = join(f.root, 'closed-fixture');
  await mkdir(prior);
  await rename(runRoot, join(prior, 'run'));
  await rename(join(f.root, 'candidates', 'run'), join(prior, 'candidate'));
  const withPolicy = await run(true);
  assert.deepEqual(withPolicy, baseline);
});

for (const superseded of [false,true]) test('the committed paper rejects continuation, superseded='+superseded,async t=>{
  const vault=await readingFirstIndexFixture(t);
  const run=await reviewedReadingFirstFixture(t,{currentRegistryRoot:vault.vaultRoot,runId:superseded ? 'run_'+'b'.repeat(32) : vault.identity.run_id});
  await vault.save(vault.build());
  const inspection=await readingRuntime.inspectReadingFirstContinuation({controller:run.controller});
  assert.equal(inspection.reason,'READING_FIRST_CONTINUATION_PUBLISHED');
  await assert.rejects(()=>readingRuntime.authorizeReadingFirstContinuation({controller:run.controller,authorization:{authorization_id:'denied'}}),/CONTINUATION_PUBLISHED/);
});

for (const variant of ['legacy','editor','clean','limited']) test((variant==='legacy'?'1.2':'1.4')+' scoped Editor intake '+variant+' binds repaired targets to the submitted bytes and recovers its pending Verifier', async t => {
  const currentRevision=variant!=='legacy';
  const {f,template,session,runRoot,accept} = await startSyntheticDrafting(t,{
    currentRevision,useDefaultProfile:true,opencodeFixture:true,sessionOptions:{runId:'scoped-review-run',includeRepairs:true,maxCalls:8,maxTotalCalls:16},
    prepareVault:currentRevision && (async vaultRoot=>{
      const vault=await readingFirstIndexFixture(t,{suffix:'b',vaultRoot});
      const path='Wiki/concepts/Method example.md';
      const bytes=Buffer.from('---\npipeline_version: "3.0"\ntype: concept\nknowledge_id: example\ncanonical_key: example\naliases: ["Synthetic method"]\n---\n\n# Example\n\nA distinct concept.\n');
      vault.generation.shared_nodes=[...vault.generation.shared_nodes,{entity_id:'example',path}];
      vault.generation.objects.push({path,kind:'support',sha256:'sha256:'+createHash('sha256').update(bytes).digest('hex')});
      vault.files.push({path,kind:'support',bytes});
      const extra='Wiki/methods/Rate.md';
      const content=Buffer.from('---\npipeline_version: "3.0"\ntype: method\nknowledge_id: rate-extra\ncanonical_key: rate-extra\naliases: ["RateExtra"]\n---\n\n# Rate\n\nA frequency per day.\n');
      vault.generation.shared_nodes.push({entity_id:'rate-extra',path:extra});
      vault.generation.objects.push({path:extra,kind:'support',sha256:'sha256:'+createHash('sha256').update(content).digest('hex')});
      vault.files.push({path:extra,kind:'support',bytes:content});
      await vault.save(vault.build());
    }),
  });
  const next = () => nextReadingAction(session);
  const packet = async action => JSON.parse((await readFile(action.arguments.prompt,'utf8')).split('\n\n').at(-1));
  const submit = async (key,value) => accept(session,await next(),key,value);
  await submit('zh-CN',template.views[1]);
  await submit('presentation',template.editor);
  await recordReadingEvent(session,{kind:'render-assets',renderOptions:{}});
  const issue = {severity:'material',kind:'editor-overview',repair_owner:'editor',
    detail:'The overview mislabels the comparison group.',evidence_location:'Figure 1',completion_condition:'Name the correct group.',
    repair_scope:{status:'located',section_ids:['findings'],knowledge_ids:[],visual_ids:[],editor_fields:[]},
    repair_requirements:[{requirement_id:'overview-group',repair_owner:'editor',target:{kind:'section',id:'findings'},
      completion_condition:'Name the correct group in the overview.'}],
  };
  const firstReview = await next();
  const firstReviewBytes = (await readFile(firstReview.arguments.prompt)).length;
  const overall = await packet(firstReview);
  const receipt = {...template.review,issues:[issue]};
  if (currentRevision) {
    assert.ok(overall.review_materials.some(row=>row.kind==='knowledge'));
    assert.ok(overall.review_materials.some(row=>row.kind==='parser'));
    assert.equal(overall.review_materials.filter(row=>row.kind==='note').length,2);
    assert.equal(overall.knowledge_merge_summary.length,overall.knowledge_review_entries.length);
    Object.assign(issue,{original_observation:'Group B',supported_meaning:'Group A',affected_languages:['en','zh-CN']});
    issue.repair_requirements=['en','zh-CN'].map(language=>({...issue.repair_requirements[0],
      requirement_id:'overview-group-'+language,target:{kind:'section',id:'findings',language}}));
    const validate=view=>validateReadingRoleDraft({payload:overall,view,role:'independent-verifier',artifactRoot:runRoot});
    const delivery=fixtureReviewDelivery(overall,[issue]);
    assert.throws(()=>validate(receipt),{code:'READING_REVIEW_COVERAGE_REQUIRED'});
    Object.assign(receipt,delivery);
    validate(receipt);
    const descriptor=await createBridge({directory:f.root}).inspectAction({runRoot,runId:basename(runRoot)},firstReview);
    const scope=await deriveRoleScope(f.root,descriptor);
    const check=async view=>{
      await writeFile(scope.draftPath,JSON.stringify(view));
      return JSON.parse((await runRoleTool(scope,'check-output',{directory:f.root,runId:basename(runRoot)},async()=>{})).content);
    };
    const evidenceProbe=async (draft,expected,tag)=>{
      const result=await check(draft);
      assert.equal(result.status,'rejected',tag);
      assert.equal(result.baseline_fingerprint,overall.evidence_baseline);
      assert.ok(result.diagnostics.length,tag);
      await assert.rejects(()=>accept(session,firstReview,'review',draft),error=>{
        assert.equal(error.code,result.code);
        assert.deepEqual(error.details.diagnostics,result.diagnostics);
        for (const reason of expected) assert.ok(result.diagnostics.some(row=>row.reason===reason),tag+': '+reason);
        return true;
      });
      assert.deepEqual(JSON.parse(await readFile(scope.draftPath,'utf8')),draft);
      t.diagnostic(tag+' both rejected '+result.diagnostics.length+' diagnostics');
    };
    if (variant==='clean' || variant==='editor') {
      assert.equal(receipt.coverage.length,9);
      for (const mode of ['location','facts','page','combined']) {
        const draft=structuredClone(receipt);
        if (variant==='clean') draft.issues=[];
        const expected=[];
        for (const row of draft.coverage) {
          if (mode==='location'||mode==='combined') row.location='Wiki/methods/unassigned.md';
          if (mode==='facts'||mode==='combined') row.finding='OK';
          if (mode==='page'||mode==='combined') {
            const source=overall.review_sources[0];
            row.evidence_refs.push({material_id:source.material_id,source_id:source.source_id,locator:{kind:'pdf-page',page:999}});
          }
        }
        if (mode==='location'||mode==='combined') expected.push('object-location-conflict');
        if (mode==='facts'||mode==='combined') expected.push('missing-fact');
        if (mode==='page'||mode==='combined') expected.push('unassigned-page');
        await evidenceProbe(draft,expected,variant+' '+mode);
      }
    }
    if (variant==='clean') {
      const clean=structuredClone(receipt);
      clean.issues=[];
      for (const row of clean.coverage) delete row.location;
      const at=(kind,draft)=>draft.coverage.find(row=>overall.review_checklist.some(item=>item.id===row.id && item.kind===kind));
      const invalid=async (kind,reason,mutate)=>{
        const draft=structuredClone(clean);
        mutate(at(kind,draft),draft);
        await evidenceProbe(draft,[reason],kind+' '+reason);
      };
      await invalid('note','wrong-object',row=>{row.evidence_refs[0].material_id=overall.review_checklist.find(item=>item.kind==='note' && item.language==='zh-CN').material_id;});
      await invalid('note','object-location-conflict',row=>{row.path='Wiki/sources/wrong.md';});
      const staleNode=structuredClone(clean);
      staleNode.key_nodes[0].source_refs=[{source_id:overall.review_sources[0].source_id,locator:{kind:'pdf-page',page:999}}];
      await evidenceProbe(staleNode,[],'key node out of bounds');
      await invalid('canvas','missing-anchor',row=>{row.evidence_refs[0].locator.id='not-a-card';});
      await invalid('knowledge','stale-material',row=>{row.evidence_refs[0].sha256='sha256:'+'0'.repeat(64);});
      await invalid('science','unassigned-material',row=>{row.evidence_refs[1].material_id='pdf-other-run';});
      await invalid('note','duplicate-object',(row,draft)=>draft.coverage.push(row));
      await invalid('note','unassigned-object',row=>{row.id='unassigned';});
      const mixed=structuredClone(receipt);
      mixed.issues[0].source_refs=[{source_id:'elsewhere',locator:{kind:'pdf-page',page:999}}];
      mixed.coverage.pop();
      mixed.knowledge_decisions[0].compared_paths=['Wiki/methods/Unregistered.md'];
      await evidenceProbe(mixed,['missing-object','unregistered-or-unavailable'],'source + missing + knowledge');
      const material=overall.review_materials.find(row=>row.kind==='note');
      clean.coverage[0].recalculation={status:'not_run',missing_data:'Individual observations were not supplied.'};
      const valid=await check(clean);
      assert.equal(valid.status,'ready-for-collection');
      const bytes=await readFile(material.content_ref.path);
      await writeFile(material.content_ref.path,Buffer.concat([bytes,Buffer.from(' ')]));
      await assert.rejects(()=>accept(session,firstReview,'review',clean),{code:'READING_FIRST_REVIEW_BASELINE_CHANGED'});
      await writeFile(material.content_ref.path,bytes);
      assert.equal((await accept(session,firstReview,'review',clean)).status,'reading_complete');
      return;
    }
    if (variant==='limited') {
      const row=receipt.coverage.at(-1);
      Object.assign(row,{status:'unavailable',missing_evidence:'Original legend is illegible.',
        attempted_alternative:'Parser omitted the caption.',impact:'The group definition cannot be verified.'});
      delete row.finding;
      delete row.evidence_refs;
      const bad=structuredClone(receipt);
      bad.coverage.at(-1).location='wrong';
      await evidenceProbe(bad,['object-location-conflict'],'unavailable location');
      assert.equal((await check(receipt)).status,'ready-for-collection');
      assert.equal((await accept(session,firstReview,'review',receipt)).status,'completed_with_limits');
      return;
    }
    const rejectBoth=async (probe,code,reason)=>{
      const result=await check(probe);
      assert.equal(result.code,code,JSON.stringify(result));
      await assert.rejects(()=>accept(session,firstReview,'review',probe),error=>
        error.code===code && (error.details.errors ?? error.details.findings).some(row=>row.reason===reason));
      t.diagnostic('check-output and intake rejected '+reason);
    };
    const knowledgeError='READING_FIRST_KNOWLEDGE_DECISIONS_INVALID';
    const coverageError='READING_REVIEW_COVERAGE_REQUIRED';
    const decision=receipt.knowledge_decisions.find(row=>row.knowledge_id==='method');
    assert.ok(decision.compared_paths.includes('Wiki/concepts/Method example.md'));
    const catalog=await runRoleTool(scope,'search-knowledge',{directory:f.root,runId:basename(runRoot),query:'RateExtra'},async()=>{});
    const [extra]=JSON.parse(catalog.content).entries;
    assert.equal(extra.path,'Wiki/methods/Rate.md');
    assert.ok(!decision.compared_paths.includes(extra.path));
    const withPaths=paths=>({...receipt,knowledge_decisions:[{...decision,compared_paths:paths}]});
    await rejectBoth(withPaths(['Wiki/methods/Unregistered.md']),knowledgeError,'unregistered-or-unavailable');
    await rejectBoth(withPaths([extra.path]),knowledgeError,'assigned-candidate-required');
    await rejectBoth(withPaths([...decision.compared_paths,extra.path]),knowledgeError,'unassigned-comparison');
    decision.compared_paths.push(extra.path);
    decision.catalog_comparisons=[{path:extra.path,sha256:extra.content_sha256,reason:'The rate is an input and has a separate definition.'}];
    const stale=structuredClone(receipt);
    stale.knowledge_decisions[0].catalog_comparisons[0].sha256='wrong';
    await rejectBoth(stale,knowledgeError,'invalid-catalog-comparison');
    const link={status:'material_issue',issue_id:'issue-1',requirement_id:'overview-group-en'};
    const mark=(id,fields=link)=>{
      const probe=structuredClone(receipt);
      Object.assign(probe.coverage.find(row=>row.id===id),fields);
      return probe;
    };
    await rejectBoth(mark('study-design',{status:'material_issue'}),coverageError,'current-material-issue-required');
    await rejectBoth(mark('study-design'),coverageError,'coverage-target-mismatch');
    for (const kind of ['knowledge','note','canvas']) {
      const item=overall.review_checklist.find(row=>row.kind===kind && (!row.language || row.language==='zh-CN'));
      await rejectBoth(mark(item.id),coverageError,'coverage-target-mismatch');
    }
    const minor=mark('result-modules',{...link,issue_id:'issue-2'});
    minor.issues.push({severity:'minor',kind:'layout',repair_owner:'editor',detail:'Spacing',impact:'Readability',evidence_location:'Overview'});
    await rejectBoth(minor,coverageError,'current-material-issue-required');
    assert.throws(()=>validate(mark('result-modules',{...link,issue_id:'issue-03'})),{code:coverageError});
    assert.throws(()=>validate(mark('result-modules',{...link,requirement_id:'wrong'})),{code:coverageError});
    assert.throws(()=>validate(mark('result-modules',{...link,location:'another section'})),{code:coverageError});
    for (const row of overall.review_checklist.filter(row=>row.kind==='note' || row.id==='result-modules')) {
      Object.assign(receipt.coverage.find(item=>item.id===row.id),link,{requirement_id:'overview-group-'+(row.language ?? 'en')});
    }
    validate(receipt);
    const invalid={...receipt,coverage:receipt.coverage.slice(1)};
    const rejected=await check(invalid);
    assert.equal(rejected.code,'READING_REVIEW_COVERAGE_REQUIRED');
    await assert.rejects(()=>accept(session,firstReview,'review',invalid),{code:rejected.code});
    assert.equal((await check(receipt)).status,'ready-for-collection');
  }
  assert.equal((await accept(session,firstReview,'review',receipt)).status,'revision_required');
  const edit = await next();
  const payload = await packet(edit);
  assert.equal(payload.revision_submission_profile,currentRevision?'reading-revision-1.4':'reading-revision-1.2');
  assert.equal(payload.views,undefined);
  assert.equal(payload.prior_editor,undefined);
  assert.equal(payload.view_receipts,undefined);
  assert.ok(payload.editor_validation_input.sha256);
  assert.deepEqual(payload.editor_primary_issues,[0]);
  const revised = structuredClone(template.editor);
  revised.languages.en.overview[0].text='Use the first comparison group.';
  revised.languages['zh-CN'].overview[0].text='取第一比较组。';
  const declarations = payload.repair_requirements.map(requirement=>({review_receipt_fingerprint:requirement.review_receipt_fingerprint,issue_id:requirement.issue_id,
    requirement_id:requirement.requirement_id,before_location:requirement.locator_prefix,after_location:requirement.locator_prefix+'#overview',
    status:'addressed',evidence_location:'Figure 1'}));
  const editPath = join(runRoot,'native','presentation-r2.json');
  const raw = JSON.stringify(revised);
  const event = {kind:'result',action_id:edit.action_id,observation:observe(edit)};
  await recordReadingEvent(session,{...event,kind:'host_observation'});
  await writeFile(editPath,raw);
  await assert.rejects(()=>recordReadingEvent(session,event),{code:'READING_REPAIR_DECLARATIONS_REQUIRED'});
  const digest = createHash('sha256').update(edit.action_id).digest('hex');
  const receiptRoot = join(runRoot,'control','repair-declarations');
  await mkdir(receiptRoot,{recursive:true});
  const receiptPath = join(receiptRoot,digest+'.json');
  await writeFile(receiptPath,JSON.stringify({format:'reading-repair-declarations-1.0',action_id:edit.action_id,
    task_id:edit.summary.task.id,artifact_fingerprint:'sha256:'+createHash('sha256').update(raw).digest('hex'),declarations}));
  revised.languages.en.overview[0].text = 'Use the second comparison group.';
  await writeFile(editPath,JSON.stringify(revised));
  await assert.rejects(()=>recordReadingEvent(session,event),{code:'READING_REPAIR_DECLARATION_BINDING_INVALID'});
  await writeFile(editPath,raw);
  assert.equal((await recordReadingEvent(session,event)).status,'pending_review');
  const verifier = await next();
  const reviewInput = await packet(verifier);
  assert.equal(reviewInput.presentation.notes,undefined);
  assert.equal(reviewInput.repair_declaration_notes[0].requirement_id,currentRevision?'overview-group-en':'overview-group');
  assert.equal(reviewInput.review_read_targets.every(row=>row.issue_id==='issue-1'),true);
  const descriptor=await createBridge({directory:f.root}).inspectAction({runRoot,runId:basename(runRoot)},verifier);
  const scope=await deriveRoleScope(f.root,descriptor);
  assert.equal(scope.reviewReadTargets.length,reviewInput.review_read_targets.length);
  const invoke=async(operation,params={})=>JSON.parse((await runRoleTool(scope,operation,
    {directory:f.root,runId:basename(runRoot),...params},async()=>{})).content);
  let listing=await invoke('describe-assignment');
  const listed=[...listing.review_read_targets];
  while (listing.next_material_offset) {
    listing=await invoke('describe-assignment',{material_offset:listing.next_material_offset});
    listed.push(...listing.review_read_targets);
  }
  assert.equal(listed.length,reviewInput.review_read_targets.length);
  for (const target of reviewInput.review_read_targets) {
    const {review_receipt_fingerprint,issue_id,target_id,content_ref}=target;
    const read=await invoke('read-assignment',{review_receipt_fingerprint,issue_id,target_id,reason:'Read changed section'});
    assert.equal(read.content_fingerprint,content_ref.sha256);
  }
  if (currentRevision) {
    const material=reviewInput.review_materials.find(row=>row.kind==='note');
    assert.equal((await invoke('read-assignment',{material_id:material.id,reason:'Check neighboring text'})).content_fingerprint,material.content_ref.sha256);
  }
  const reviewEvent = {kind:'result',action_id:verifier.action_id,observation:observe(verifier)};
  await recordReadingEvent(session,{...reviewEvent,kind:'host_observation'});
  const fragment = reviewInput.review_read_targets[0].content_ref;
  const expectedFragment = await readFile(fragment.path);
  await writeFile(fragment.path,Buffer.concat([expectedFragment,Buffer.from(' ')]));
  await assert.rejects(async()=>{
    const tampered = await resumeReadingSession({runRoot});
    await recordReadingEvent(tampered,{kind:'runtime-evidence',hostProfile:f.profile,evidence:f.evidence});
    await nextReadingAction(tampered);
  }, /READING_FIRST_REVIEW_BASELINE_CHANGED/);
  await writeFile(fragment.path,expectedFragment);
  const resumed = await resumeReadingSession({runRoot});
  await recordReadingEvent(resumed,{kind:'runtime-evidence',hostProfile:f.profile,evidence:f.evidence});
  const pending = await nextReadingAction(resumed);
  assert.equal(pending.action,'wait');
  assert.equal(pending.action_id,verifier.action_id);
  const localReply={...template.review,...(currentRevision?fixtureReviewDelivery(reviewInput):{}),issue_outcomes:fixtureResolvedIssues(reviewInput)};
  const localPath=join(runRoot,'native','review-r2.json');
  if (currentRevision) {
    const unresolved=structuredClone(localReply);
    unresolved.issues=[issue];
    Object.assign(unresolved.issue_outcomes[0],{status:'unresolved',issue_ids:['issue-1']});
    Object.assign(unresolved.issue_outcomes[0].requirement_outcomes[0],{status:'unresolved',reason:'criterion_not_met'});
    const note=reviewInput.review_checklist.find(row=>row.kind==='note' && row.language==='en');
    const finding=unresolved.coverage.find(row=>row.id===note.id);
    Object.assign(finding,{status:'material_issue',issue_id:'issue-1',requirement_id:'overview-group-zh-CN'});
    await writeFile(scope.draftPath,JSON.stringify(unresolved));
    assert.equal((await invoke('check-output')).code,'READING_REVIEW_COVERAGE_REQUIRED');
    await writeFile(localPath,JSON.stringify(unresolved));
    await assert.rejects(()=>recordReadingEvent(resumed,reviewEvent),{code:'READING_REVIEW_COVERAGE_REQUIRED'});
    finding.requirement_id='overview-group-en';
    const unrelated=structuredClone(unresolved);
    unrelated.issues[0].repair_scope.section_ids=['design'];
    for (const row of unrelated.issues[0].repair_requirements) row.target.id='design';
    await writeFile(scope.draftPath,JSON.stringify(unrelated));
    assert.equal((await invoke('check-output')).code,'READING_REVIEW_COVERAGE_REQUIRED');
    await writeFile(localPath,JSON.stringify(unrelated));
    await assert.rejects(()=>recordReadingEvent(resumed,reviewEvent),{code:'READING_REVIEW_COVERAGE_REQUIRED'});
    await writeFile(scope.draftPath,JSON.stringify(unresolved));
    assert.equal((await invoke('check-output')).status,'ready-for-collection');
    t.diagnostic('Resumed local review rejects wrong language and unrelated section at both gates and accepts the matching requirement in preflight.');
    const missingDerived=structuredClone(localReply);
    assert.ok(missingDerived.issue_outcomes[0].related_target_outcomes.pop().target_id.startsWith('editor:overview:'));
    await writeFile(scope.draftPath,JSON.stringify(missingDerived));
    assert.equal((await invoke('check-output')).code,'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED');
    await writeFile(localPath,JSON.stringify(missingDerived));
    await assert.rejects(()=>recordReadingEvent(resumed,reviewEvent),{code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED'});
    const incomplete=structuredClone(localReply);
    assert.equal(incomplete.issue_outcomes[0].requirement_outcomes.pop().requirement_id,'overview-group-zh-CN');
    await writeFile(scope.draftPath,JSON.stringify(incomplete));
    const rejected=await invoke('check-output');
    assert.equal(rejected.code,'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED');
    await writeFile(localPath,JSON.stringify(incomplete));
    await assert.rejects(()=>recordReadingEvent(resumed,reviewEvent),{code:rejected.code});
    await writeFile(scope.draftPath,JSON.stringify(localReply));
    assert.equal((await invoke('check-output')).status,'ready-for-collection');
  }
  await writeFile(localPath,JSON.stringify(localReply));
  await recordReadingEvent(resumed,reviewEvent);
  assert.equal((await nextReadingAction(resumed)).status,'reading_complete');
  t.diagnostic(JSON.stringify({first_review_instruction_bytes:firstReviewBytes,
    local_review_instruction_bytes:(await readFile(verifier.arguments.prompt)).length,
    affected_objects:reviewInput.rendered_changes.length,allowed_original_pages:reviewInput.review_source_refs.length,
    note:'Synthetic host receipts. Model read bytes and behavioral recovery were not run.'}));
});

test('1.2 bounded Verifier survives tenfold unrelated merge drafts, two local rounds and publication preparation', async t => {
  const cox = { en:'Cox proportional hazards regression','zh-CN':'Cox 比例风险回归' };
  const kaplan = { en:'Kaplan–Meier estimator','zh-CN':'Kaplan–Meier 估计量' };
  const fromTitle = (value, key, id) => ({id,canonical_key:key,title:value,aliases:[value.en]});
  const primary = fromTitle(cox,'cox-model-example','method');
  const secondary = fromTitle(kaplan,'kaplan-meier-example','curve-summary');
  async function seedRegistry(vaultRoot, distractions) {
    const vault = await readingFirstIndexFixture(t,{suffix:'b',vaultRoot});
    vault.generation.shared_nodes = [...vault.generation.shared_nodes];
    const draft = (id,alias,definition) => {
      const path = 'Wiki/methods/' + id + '.md';
      const bytes = Buffer.from('---\npipeline_version: "3.0"\ntype: method\nknowledge_id: ' + id
        + '\ncanonical_key: ' + id + '\naliases: [' + JSON.stringify(alias) + ']\n---\n\n# ' + id + '\n\n' + definition + '\n');
      vault.generation.shared_nodes.push({entity_id:id,path});
      vault.generation.objects.push({path,kind:'support',sha256:'sha256:'+createHash('sha256').update(bytes).digest('hex')});
      vault.files.push({path,kind:'support',bytes});
    };
    draft('cox-partial-likelihood',cox.en,'Partial likelihood evaluates the relative risk contributions at observed event times.');
    for (let i=1;i<=distractions;i++) draft('kaplan-curves-'+i,kaplan.en,
      'UnrelatedScopeMarker' + i + ' is a synthetic description of survival curve reconstruction.');
    await vault.save(vault.build());
  }
  async function runVariant(localTest, distractions) {
    const {f,template,session:start,runRoot,accept} = await startSyntheticDrafting(localTest,{
      useDefaultProfile:true,sessionOptions:{includeRepairs:true,maxCalls:8,maxTotalCalls:18},
      prepareTemplate({presentationCatalog,views}) {
        Object.assign(presentationCatalog.knowledge[0],primary,{paragraphs:{
          en:['Event contributions define partial likelihood under proportional hazards.'],
          'zh-CN':['比例风险模型的部分似然由事件时点的贡献构成。'],
        }});
        presentationCatalog.knowledge.push({...structuredClone(presentationCatalog.knowledge[0]),...secondary,paragraphs:{
          en:['Product-limit estimation multiplies successive conditional survival fractions.'],
          'zh-CN':['乘积限估计依次相乘各时点的条件生存比例。'],
        }});
        for (const view of views) {
          view.placements.knowledge.push({...view.placements.knowledge[0],id:secondary.id});
        }
      },
    });
    await seedRegistry(f.root,distractions);
    let session=start;
    const next = ()=>nextReadingAction(session);
    const submit = async (action,value)=>accept(session,action,action.summary.task.id,value);
    const extract = async action => {
      const instruction = await readFile(action.arguments.prompt,'utf8');
      assert.doesNotMatch(instruction,/UnrelatedScopeMarker|kaplan-curves-/);
      return {bytes:Buffer.byteLength(instruction),packet:JSON.parse(instruction.split('\n\n').at(-1))};
    };
    const sectionScope = {status:'located',section_ids:['findings'],knowledge_ids:['method'],visual_ids:[],editor_fields:[]};
    const issue = {severity:'material',kind:'knowledge-identity',repair_owner:'editor',
      detail:'The overview conflates the proportional hazards model with its estimation criterion.',
      evidence_location:'Methods summary',completion_condition:'Keep the model and the estimation criterion distinct.',
      repair_scope:sectionScope,repair_requirements:[{requirement_id:'overview-definition',repair_owner:'editor',
        target:{kind:'section',id:'findings'},completion_condition:'Identify the modelling framework separately.'}]};
    await submit(await next(),template.views[1]);
    await submit(await next(),template.editor);
    await recordReadingEvent(session,{kind:'render-assets',renderOptions:{}});
    const first = await next(), firstInput = await extract(first);
    assert.equal(firstInput.packet.presentation.knowledgeMergeCandidates,undefined);
    const manifestPath = join(runRoot,'science','results-resources.json');
    const originalManifest = await readFile(manifestPath);
    const [original] = JSON.parse(originalManifest).resources;
    const secondaryIssue = {severity:'material',kind:'layout',repair_owner:'renderer',
      detail:'The bottom of the registered chart is cut off.',evidence_location:'Figure 1, page 1',
      completion_condition:'Display the complete panel in both languages.',
      source_refs:[{source_id:original.source_id,locator:original.locator}],
      affected_paths:firstInput.packet.presentation.notes.map(note=>note.path),
      repair_scope:{...sectionScope,knowledge_ids:[],visual_ids:[original.id]}};
    assert.equal((await submit(first,{...template.review,issues:[issue,secondaryIssue]})).status,'revision_required');
    const resources_root = join(runRoot,'resources','renderer-repair');
    await mkdir(resources_root);
    const bytes = Buffer.from('synthetic complete chart with both axes');
    const replacement = {...original, path:'Figures/run/complete-chart.png',source_path:join(resources_root,'complete-chart.png'),
      byte_length:bytes.length,sha256:'sha256:'+createHash('sha256').update(bytes).digest('hex'),
      locator:{...original.locator,rect:[0,0,100,100]}};
    await writeFile(replacement.source_path,bytes);
    await recordReadingEvent(session,{kind:'renderer-repair',resourceRepair:{resources_root,resources:[replacement]}});
    const editor = structuredClone(template.editor);
    editor.languages.en.overview[0].text='The first group uses the proportional hazards model.';
    editor.languages['zh-CN'].overview[0].text='第一组使用比例风险模型。';
    await submit(await next(),editor);
    const second = await next(), secondInput = await extract(second);
    const relevant = {knowledge_id:'method',registered_path:'Wiki/methods/cox-partial-likelihood.md'};
    const matches = packet => packet.presentation.knowledgeMergeCandidates.map(({knowledge_id,registered_path})=>({knowledge_id,registered_path}));
    assert.deepEqual(matches(secondInput.packet),[relevant]);
    assert.equal(secondInput.packet.presentation.notes,undefined);
    assert.equal(secondInput.packet.support_note_files,undefined);
    assert.deepEqual(secondInput.packet.review_issue_refs.map(ref=>ref.issue_id),['issue-1','issue-2']);
    const unresolved = fixtureResolvedIssues(secondInput.packet);
    Object.assign(unresolved[0],{status:'unresolved',issue_ids:['issue-1']});
    unresolved[0].requirement_outcomes[0].status='unresolved';
    unresolved[0].requirement_outcomes[0].finding='The estimation criterion still needs its own explanation.';
    assert.equal((await submit(second,{...template.review,issues:[issue],issue_outcomes:unresolved})).status,'completed_with_limits');
    session = await resumeReadingSession({runRoot});
    await recordReadingEvent(session,{kind:'runtime-evidence',hostProfile:f.profile,evidence:f.evidence});
    const proposal = await recordReadingEvent(session,{kind:'inspect-continuation'});
    assert.equal(proposal.can_continue,true,JSON.stringify(proposal));
    const {checkpoint_fingerprint,issue_ids,review_source_scope,required_additional_calls,required_additional_task_calls,max_additional_review_rounds} = proposal;
    assert.equal((await recordReadingEvent(session,{kind:'authorize-continuation',authorization:{
      authorization_id:'scoped-synthetic-followup',reason:'Authorize one local follow-up for the remaining overlap.',
      checkpoint_fingerprint,issue_ids,review_source_scope,max_additional_calls:required_additional_calls,
      max_additional_task_calls:required_additional_task_calls,max_additional_review_rounds,
    }})).status,'authorized');
    editor.languages.en.overview[0].text='The first group uses the proportional hazards model, fitted by partial likelihood.';
    editor.languages['zh-CN'].overview[0].text='第一组使用比例风险模型，以部分似然拟合。';
    await submit(await next(),editor);
    const third = await next(), thirdInput = await extract(third);
    assert.deepEqual(matches(thirdInput.packet),[relevant]);
    assert.deepEqual(thirdInput.packet.review_issue_refs.map(ref=>ref.detail),[issue.detail]);
    assert.ok(thirdInput.packet.rendered_changes.some(row=>row.fragments.some(fragment=>fragment.before.includes('first group uses'))));
    assert.ok(!thirdInput.packet.rendered_changes.some(row=>row.fragments.some(fragment=>
      fragment.before.includes(template.editor.languages.en.overview[0].text))));
    assert.equal((await submit(third,{...template.review,issue_outcomes:fixtureResolvedIssues(thirdInput.packet)})).status,'reading_complete');
    const done = await next();
    const {recipe,results_resource_manifest} = await inspectReadingFirstPublicationSource(done.publication_source);
    const baselines = recipe.checkpoint.state.request_entries.filter(row=>row.request.task.role==='independent-verifier');
    const baselineCounts = baselines.map(row=>row.payload.presentation.knowledgeMergeCandidates.length);
    assert.deepEqual(baselineCounts,[distractions+1,distractions+1,distractions+1]);
    assert.deepEqual(await readFile(manifestPath),originalManifest);
    assert.equal(results_resource_manifest.resource_repair.resources[0].id,original.id);
    assert.ok(recipe.candidate.notes.every(note=>note.content.includes('complete-chart.png') && !note.content.includes('figure.png')));
    const {resolvePublicationResources} = await import('../../scripts/v3/reading-resource-handoff.mjs');
    const recovered = await resolvePublicationResources({source:done.publication_source,vaultRoot:f.root,run:'run'});
    assert.ok(recovered.resources.some(row=>row.path===replacement.path && row.sha256===replacement.sha256));
    assert.ok(!recovered.resources.some(row=>row.path===original.path));
    const source = f.options.scientificInput.sources[0];
    const options = {source:done.publication_source,vaultRoot:f.root,evidenceMode:'synthetic',resources:[
      {path:'Clippings/paper.pdf',source_path:source.path,sha256:source.sha256,byte_length:source.byte_length},
      ...results_resource_manifest.resource_repair.resources.map(({path,source_path,sha256,byte_length})=>({path,source_path,sha256,byte_length})),
    ]};
    const dryRun = await prepareReadingFirstPublication(options);
    assert.equal(dryRun.status,'dry_run');
    assert.equal(dryRun.business_writes,0);
    if (distractions===10) {
      const {presentation,support_note_files} = baselines.at(-1).payload;
      for (const ref of [support_note_files[0],presentation.generated_assets[0].content_ref]) {
        assert.ok(ref?.path);
        const baseline = await readFile(ref.path);
        try {
          await writeFile(ref.path,Buffer.concat([baseline,Buffer.from(' ')]));
          await assert.rejects(()=>prepareReadingFirstPublication(options),{code:'READING_FIRST_PUBLICATION_DEPENDENCY_CHANGED'});
        } finally { await writeFile(ref.path,baseline); }
      }
    }
    const roundInputs = [firstInput,secondInput,thirdInput];
    const metric = {irrelevant_candidates:distractions,complete_baseline_candidates:baselineCounts,
      instruction_bytes:roundInputs.map(row=>row.bytes),
      comparison_score_bytes:roundInputs.map(({packet})=>(packet.presentation.knowledgeMergeCandidates ?? []).reduce(
        (sum,row)=>sum+(typeof row.bm25_score==='number' ? Buffer.byteLength(JSON.stringify(row.bm25_score)) : 0),0)),
      permitted_pages:roundInputs.map(row=>row.packet.review_source_refs?.length ?? null),
      scoped_objects:roundInputs.map(row=>row.packet.rendered_changes?.length ?? null),
      dispatches:done.summary.budget.initial_dispatches,continuations:done.summary.budget.continuations};
    localTest.diagnostic(JSON.stringify(metric));
    return metric;
  }
  const ordinary = await runVariant(t,1), expanded = await runVariant(t,10);
  const withoutScores = metric => metric.instruction_bytes.map((count,index)=>count-metric.comparison_score_bytes[index]);
  assert.deepEqual(withoutScores(expanded),withoutScores(ordinary));
  assert.deepEqual(expanded.scoped_objects,ordinary.scoped_objects);
});

for (const cropOnly of [false, true]) test(cropOnly ? 'local review records its assigned crop and prior evidence when original pages are unavailable'
  : 'local review freezes the approved pages for each reused issue ID', async t => {
  const retainedSource = cropOnly ? undefined : process.env.APA_REVIEW_SCOPE_LIVE_SOURCE;
  const { f, template, session, runRoot, accept } = await startSyntheticDrafting(t, {
    useDefaultProfile: true, sessionOptions: { includeRepairs: true, maxCalls: 8, maxTotalCalls: 22 }, retainedSource,
  });
  const next = () => nextReadingAction(session);
  const submit = async (task, value, action) => accept(session, action ?? await next(), task, value);
  const instruction = action => action.arguments.prompt ?? action.arguments.message;
  const packet = async action => JSON.parse((await readFile(instruction(action), 'utf8')).split('\n\n').at(-1));
  const sourceRef = page => ({ source_id: 'paper', locator: { kind: 'pdf-page', page } });
  const issue = (kind, pages) => ({ severity: 'material', kind, repair_owner: 'editor',
    detail: 'Correct the overview location for ' + kind + '.', evidence_location: pages.length ? pages.map(page => 'physical page ' + page).join(', ') : 'The supplied figure crop.',
    completion_condition: 'The overview uses the supported comparison.', ...(pages.length ? { source_refs: pages.map(sourceRef) } : {}),
    repair_scope: { status: 'located', section_ids: ['findings'], knowledge_ids: [], visual_ids: pages.length ? [] : ['fig-one'], editor_fields: [] },
  });
  const authorize = async (pages, olderScope) => {
    const proposal = await recordReadingEvent(session, { kind: 'inspect-continuation' });
    assert.equal(proposal.can_continue, true, JSON.stringify(proposal));
    assert.deepEqual(proposal.issue_ids, ['issue-1']);
    assert.deepEqual(proposal.review_source_scope.map(row => row.source_refs), [pages.map(sourceRef)]);
    const { checkpoint_fingerprint, issue_ids, review_source_scope, required_additional_calls, required_additional_task_calls, max_additional_review_rounds } = proposal;
    const authorization = { checkpoint_fingerprint, issue_ids, review_source_scope,
      authorization_id: 'confirm-' + pages[0], reason: 'Synthetic recheck of specified original pages.',
      max_additional_calls: required_additional_calls, max_additional_task_calls: required_additional_task_calls, max_additional_review_rounds };
    if (olderScope) await assert.rejects(() => recordReadingEvent(session, { kind: 'authorize-continuation',
      authorization: { ...authorization, review_source_scope: olderScope } }), { code: 'READING_FIRST_REVIEW_SOURCE_APPROVAL_INVALID' });
    const accepted = await recordReadingEvent(session, { kind: 'authorize-continuation', authorization });
    assert.equal(accepted.status, 'authorized', JSON.stringify(accepted));
    return review_source_scope;
  };
  const edit = async (round, description) => {
    const editor = structuredClone(template.editor);
    for (const language of ['en', 'zh-CN']) editor.languages[language].overview[0].text = description[language];
    assert.equal((await submit('presentation-r' + round, editor)).status, 'pending_review');
    return next();
  };
  await submit('zh-CN', template.views[1]);
  await submit('presentation', template.editor);
  await recordReadingEvent(session, { kind: 'render-assets', renderOptions: {} });
  const initialIssue = issue('abstract-fidelity', [1]);
  if (cropOnly) delete initialIssue.repair_owner;
  const initial = await submit('review', { ...template.review, issues: [initialIssue] });
  if (cropOnly) {
    assert.equal(initial.status, 'review_unroutable');
    const routed = await recordReadingEvent(session, { kind: 'annotate-review-scope',
      annotations: [{ issue_id: 'issue-1', fields: { repair_owner: 'editor' } }] });
    assert.equal(routed.status, 'revision_required');
  }
  const firstScope = await authorize([1]);
  const secondReview = await edit(2, { en: 'The abstract describes the supported comparison.', 'zh-CN': '摘要说明有证据支持的比较。' });
  const secondInput = await packet(secondReview);
  assert.deepEqual(secondInput.review_source_scope, firstScope);
  assert.deepEqual(secondInput.review_source_refs, [sourceRef(1)]);
  const figurePages = cropOnly ? [] : [16, 17];
  const remaining = {...issue('figure-interpretation', figurePages),
    changed_target_ids:['section:findings#en'],change_impact:'The replacement overview compare groups without the relevant figure conditions.'};
  await submit('review-r2', { ...template.review, issues: [remaining],
    issue_outcomes: fixtureResolvedIssues(secondInput), new_issue_ids: ['issue-1'] }, secondReview);
  const secondScope = await authorize(figurePages, firstScope);
  const thirdReview = await edit(3, { en: 'Figure 8 identifies the conditions for the supported comparison.', 'zh-CN': '图 8 标明了该比较所用的条件。' });
  const thirdInput = await packet(thirdReview);
  assert.deepEqual(thirdInput.review_source_scope, secondScope);
  assert.deepEqual(thirdInput.review_source_refs, figurePages.map(sourceRef));
  assert.deepEqual(thirdInput.review_source_limits, cropOnly ? [{
    review_receipt_fingerprint: secondScope[0].review_receipt_fingerprint, issue_id: 'issue-1',
    missing_source_location: secondScope[0].missing_source_location,
  }] : []);
  assert.notEqual(firstScope[0].review_receipt_fingerprint, secondScope[0].review_receipt_fingerprint);
  assert.equal(thirdInput.review_issue_refs[0].review_receipt_fingerprint, secondScope[0].review_receipt_fingerprint);
  if (retainedSource) {
    const proof = { project_root: f.root, run_root: runRoot, instruction_paths: [instruction(secondReview), instruction(thirdReview)],
      sources: thirdInput.sources, source_scopes: [firstScope, secondScope] };
    await writeFile(join(f.root, 'formal-verifier-pages.json'), JSON.stringify(proof, null, 2));
    t.diagnostic(JSON.stringify(proof));
  }
  const receipt = { ...template.review, issue_outcomes: fixtureResolvedIssues(thirdInput) };
  if (cropOnly) {
    assert.equal(thirdInput.review_crop_assignments.length, 1);
    const [assignment] = thirdInput.review_crop_assignments;
    assert.deepEqual(assignment.crop_paths, ['Figures/run/figure.png']);
    await assert.rejects(() => submit('review-r3', receipt, thirdReview), { code: 'READING_FIRST_REVIEW_CROP_FALLBACK_REQUIRED' });
    receipt.review_crop_fallbacks = [{ ...assignment, prior_review_evidence: 'The accepted review located the comparison in the supplied figure crop.' }];
  }
  assert.equal((await submit('review-r3', receipt, thirdReview)).status, 'reading_complete');
  if (cropOnly) {
    const accepted = JSON.parse((await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'reading-review-r3' })).bytes);
    assert.deepEqual(accepted.review_crop_fallbacks, receipt.review_crop_fallbacks);
    const initialReview = JSON.parse((await readOwnedArtifact({ artifactRoot: runRoot, artifactId: 'reading-review' })).bytes);
    assert.equal(initialReview.issues[0].repair_owner, undefined);
    const completed = await next();
    const disclosure = await inspectReadingFirstPublicationSource(completed.publication_source);
    assert.equal(disclosure.recipe.checkpoint.state.reviewIssueLedger[0].repair_owner, 'editor');
  }
});

test('独立命令进程使用冻结阅读回执准备、批准并恢复队列', async t => {
  const runId = 'run_fixture_publication_queue_cli';
  const { f } = await completedPostrunPublicationFixture(t, runId);
  const cli = fileURLToPath(new URL('../../scripts/v3/reading-first-publication-queue-cli.mjs', import.meta.url));
  const command = async (operation, args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, operation, '--vault-root', f.root, ...args],
      { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    return JSON.parse(stdout);
  };
  const selected = await command('prepare', ['--run', runId, '--evidence-mode', 'synthetic']);
  assert.equal(selected.status, 'awaiting_approval', JSON.stringify(selected.members));
  assert.equal(selected.proposal.entries[0].input.run, runId);
  const fixed = selected.preparation_metrics.stages.find(row => row.phase === 'resource_handoff');
  assert.equal(fixed.reviewed_content_reused, 1);
  const warm = await command('prepare', ['--run', runId, '--evidence-mode', 'synthetic']);
  assert.equal(warm.proposal_sha256, selected.proposal_sha256);
  assert.equal(warm.preparation_metrics.stages.find(row => row.phase === 'resource_handoff').reviewed_content_reused, 1);
  assert.ok(selected.proposal.entries[0].input.resources.some(row => row.path === 'Clippings/paper.pdf'));
  const proposalFile = join(f.root, 'queue-cli-proposal.json');
  await writeFile(proposalFile, JSON.stringify(selected));
  const committed = await command('approve', ['--proposal', proposalFile, '--proposal-sha256', selected.proposal_sha256,
    '--authorization-id', 'cli-queue-synthetic', '--user-reply', '发布']);
  assert.equal(committed.status, 'complete', JSON.stringify(committed.error));
  const drained = await command('drain', ['--evidence-mode', 'synthetic']);
  assert.equal(drained.status, 'complete');
  assert.deepEqual(drained.published, []);
  const state = await command('status', ['--run', runId]);
  assert.equal(state.entry.transaction_id, committed.published[0].transaction_id);
});

for (const mode of ['preview', 'automatic']) test('Eval ' + mode + ' follows a verified single-paper publication and leaves its durable evidence usable', async t => {
  const runId = 'run_eval_retention_' + mode;
  const { f, runRoot } = await completedPostrunPublicationFixture(t, runId, [], { evalRetention: mode });
  const control = join(runRoot, 'control');
  const early = join(control, 'reading-checkpoint-4.json');
  const earlyBytes = await readFile(early);
  const checkpointNumbers = (await readdir(control))
    .map(name => /^reading-checkpoint-(\d+)\.json$/.exec(name)?.[1]).filter(Boolean).map(Number);
  const head = join(control, 'reading-checkpoint-' + Math.max(...checkpointNumbers) + '.json');
  const headBytes = await readFile(head);
  const cli = fileURLToPath(new URL('../../scripts/v3/reading-first-publication-queue-cli.mjs', import.meta.url));
  const command = async (operation, args) => {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, operation, '--vault-root', f.root, ...args],
      { maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    return JSON.parse(stdout);
  };
  const prepared = mode === 'preview'
    ? await command('prepare', ['--run', runId, '--evidence-mode', 'synthetic'])
    : await prepareReadingFirstPublicationQueue({ vaultRoot: f.root, runs: [runId], evidenceMode: 'synthetic' });
  assert.equal(prepared.status, 'awaiting_approval', JSON.stringify(prepared.members));
  assert.equal(await fs.promises.stat(join(runRoot, 'eval-retention-plan.json')).catch(error => error.code), 'ENOENT');
  const authorization_id = 'eval-test-' + mode;
  let published;
  if (mode === 'preview') {
    const proposalPath = join(f.root, 'prepared-eval-proposal.json');
    await writeFile(proposalPath, JSON.stringify(prepared));
    published = await command('approve', ['--proposal', proposalPath, '--proposal-sha256', prepared.proposal_sha256,
      '--authorization-id', authorization_id, '--user-reply', '发布']);
  } else {
    published = await approveAndDrainReadingFirstPublicationQueue({
      vaultRoot: f.root, proposal: prepared.proposal, expectedProposalSha256: prepared.proposal_sha256,
      authorization: { authorization_id, user_reply: '发布' },
    });
  }
  assert.equal(published.status, 'complete', JSON.stringify(published.error));
  assert.equal(published.published.length, 1);
  assert.equal(published.eval_retention[0].members[0].status, mode === 'automatic' ? 'complete' : 'preview',
    JSON.stringify(published.eval_retention));
  assert.deepEqual(await readFile(head), headBytes);
  const receipt = JSON.parse(await readFile(join(runRoot, 'publication', 'VERIFICATION.json')));
  assert.equal(receipt.transaction_id, published.published[0].transaction_id);
  assert.equal(receipt.status, 'passed');
  const snapshot = await readRegisteredCommit({ vaultRoot: f.root });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  const knowledge = await readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.root });
  assert.ok(knowledge.length > 0);
  const storage = join(runRoot, 'eval-retention');
  if (mode === 'automatic') {
    await assert.rejects(readFile(early), { code: 'ENOENT' });
    const earlyRelative = relative(f.root, early).replaceAll('\\', '/');
    const originals = await Promise.all((await readdir(storage)).filter(name => name.endsWith('.archive.json'))
      .map(async name => JSON.parse(await readFile(join(storage, name)))));
    const mapping = originals.find(row => row.original_path === earlyRelative);
    assert.ok(mapping, JSON.stringify(originals.map(row => row.original_path)));
    const archiveBytes = await readFile(join(f.root, mapping.archive_path));
    const restored = mapping.encoding === 'gzip' ? gunzipSync(archiveBytes) : archiveBytes;
    assert.deepEqual(restored, earlyBytes);
    const archived = await readdir(storage);
    const drained = await drainReadingFirstPublicationQueue({ vaultRoot: f.root, evidenceMode: 'synthetic', authorizationId: authorization_id });
    assert.deepEqual(drained.published, []);
    assert.equal(drained.eval_retention[0].members[0].status, 'complete');
    assert.deepEqual(await readdir(storage), archived);
    const secondRunId = 'run_eval_after_publication';
    await completedPostrunPublicationFixture(t, secondRunId, [], { evalRetention: mode, reuseRoot: f.root, sourceName: 'second.pdf' });
    const secondPreview = JSON.parse(await readFile(join(f.root, 'Eval', 'apa-v3', 'reading', secondRunId, '.apa-v3', 'presentation.json')));
    assert.ok(secondPreview.knowledge_dependencies?.some(row => knowledge.some(item => item.path === row.path)),
      JSON.stringify(secondPreview.knowledge_dependencies));
    assert.equal((await readRegisteredCommit({ vaultRoot: f.root })).generation_id, snapshot.generation_id);
  } else {
    assert.deepEqual(await readFile(early), earlyBytes);
    assert.equal(await fs.promises.stat(storage).catch(error => error.code), 'ENOENT');
    const retried = await command('drain', ['--evidence-mode', 'synthetic']);
    assert.deepEqual(retried.published, []);
    assert.equal(retried.eval_retention[0].members[0].status, 'preview');
    assert.deepEqual(await readFile(early), earlyBytes);
  }
});

for (const skip of [false, true]) test('Eval correction gate ' + (skip ? 'honors an explicit skip' : 'protects pending evidence'), async t => {
  const run = 'run_eval_minor_' + (skip ? 'skip' : 'pending');
  const minor = { severity: 'minor', kind: 'figure-interpretation', repair_owner: 'writer',
    detail: 'Panel G identifies P4, P5 and P6 as ns.', evidence_location: 'Figure 8G, p. 16',
    completion_condition: 'Identify P4, P5 and P6.', impact: 'The affected lines are missing from the text.' };
  const { f, runRoot } = await completedPostrunPublicationFixture(t, run, [minor], { evalRetention: 'automatic' });
  await fs.promises.appendFile(join(f.root, 'AGENTS.md'), '- 本库启用 APA 发布后默认修正。\n');
  const prepared = await prepareReadingFirstPublicationQueue({ vaultRoot: f.root, runs: [run], evidenceMode: 'synthetic' });
  const published = await approveAndDrainReadingFirstPublicationQueue({
    vaultRoot: f.root, proposal: prepared.proposal, expectedProposalSha256: prepared.proposal_sha256,
    authorization: { authorization_id: run, user_reply: skip ? '仅发布' : '发布' },
  });
  assert.equal(published.published.length, 1);
  const member = published.eval_retention[0].members[0];
  assert.equal(member.status, skip ? 'complete' : 'pending', JSON.stringify(member));
  const early = join(runRoot, 'control', 'reading-checkpoint-4.json');
  if (skip) await assert.rejects(readFile(early), { code: 'ENOENT' });
  else {
    assert.equal(member.code, 'READING_EVAL_CORRECTION_PENDING');
    assert.ok((await readFile(early)).length);
  }
});

test('Eval retention retries a blocked inventory without altering published receipts', async t => {
  const runId = 'run_eval_retry_inventory';
  const { f, runRoot } = await completedPostrunPublicationFixture(t, runId, [], { evalRetention: 'automatic' });
  const prepared = await prepareReadingFirstPublicationQueue({ vaultRoot: f.root, runs: [runId], evidenceMode: 'synthetic' });
  const file = join(runRoot, 'eval-retention-plan.json');
  await fs.promises.mkdir(file);
  const published = await approveAndDrainReadingFirstPublicationQueue({
    vaultRoot: f.root, proposal: prepared.proposal, expectedProposalSha256: prepared.proposal_sha256,
    authorization: { authorization_id: 'eval-retry', user_reply: '发布' },
  });
  assert.equal(published.published.length, 1);
  assert.equal(published.eval_retention[0].members[0].status, 'retained');
  const early = join(runRoot, 'control', 'reading-checkpoint-4.json');
  assert.ok((await readFile(early)).length);
  const receipt = join(runRoot, 'runtime-cleanup.json');
  const bytes = await readFile(receipt);
  await fs.promises.rmdir(file);
  const { advanceEvalRetention } = await import('../../scripts/v3/reading-eval-retention.mjs');
  for (let i = 0; i < 2; i++) {
    const result = await advanceEvalRetention({ vaultRoot: f.root, run: runId });
    assert.equal(result[0].members[0].status, 'complete', JSON.stringify(result));
    await assert.rejects(readFile(early), { code: 'ENOENT' });
    assert.deepEqual(await readFile(receipt), bytes);
  }
});

test('Eval retention preserves an unfinished member and shared evidence until verification and consumer release', async t => {
  const first = 'run_eval_partial_first', second = 'run_eval_partial_second';
  const { f, runRoot: firstRoot } = await completedPostrunPublicationFixture(t, first, [], { evalRetention: 'automatic' });
  const unfinished = await startSyntheticDrafting(t, { useDefaultProfile: true, opencodeFixture: true,
    evalRetention: 'automatic', reuseRoot: f.root, sourceName: 'second.pdf', sessionOptions: { runId: second } });
  const checkpoint = root => join(root, 'control', 'reading-checkpoint-4.json');
  const firstCheckpoint = checkpoint(firstRoot), secondCheckpoint = checkpoint(unfinished.runRoot);
  const [firstBefore, secondBefore] = await Promise.all([readFile(firstCheckpoint), readFile(secondCheckpoint)]);
  const { abandonReadingRuntimeSnapshotReference, prepareReadingRuntimeSnapshot,
    readReadingRuntimeSnapshotReference } = await import('../../scripts/v3/reading-runtime-snapshot.mjs');
  const consumer = { repoRoot: f.root, runId: second, runRoot: unfinished.runRoot };
  const { fingerprint: expectedFingerprint } = readReadingRuntimeSnapshotReference(consumer);
  const codeRoot = join(f.root, 'pending-code');
  await Promise.all(['scripts', 'Schema', 'prompts', 'docs/apa-v3'].map(path => mkdir(join(codeRoot, path), { recursive: true })));
  await writeFile(join(codeRoot, 'package.json'), '{"type":"module"}');
  const { receipt: { artifact_id, sha256, byte_length } } = await readOwnedArtifact({
    artifactRoot: consumer.runRoot, artifactId: 'session-state-1',
  });
  // Bind the first run's checkpoint as test evidence of the second run's pending rebind.
  const pending = prepareReadingRuntimeSnapshot({ ...consumer, codeRoot, reference: { expectedFingerprint, pending: true,
    pendingCheckpoint: { artifact_id, sha256, byte_length },
    testEvidence: [{ path: firstCheckpoint, sha256: 'sha256:' + createHash('sha256').update(firstBefore).digest('hex'),
      byte_length: firstBefore.length }],
  } });
  const queue = runs => prepareReadingFirstPublicationQueue({ vaultRoot: f.root, runs, evidenceMode: 'synthetic' });
  const approve = (prepared, authorization_id) => approveAndDrainReadingFirstPublicationQueue({
    vaultRoot: f.root, proposal: prepared.proposal, expectedProposalSha256: prepared.proposal_sha256,
    authorization: { authorization_id, user_reply: '发布' },
  });
  const planned = await queue([first, second]);
  assert.equal(planned.status, 'awaiting_approval');
  assert.deepEqual(planned.proposal.members.map(row => row.run), [first, second]);
  assert.deepEqual(planned.proposal.entries.map(row => row.input.run), [first]);
  const authorization = 'eval-partial-first';
  const partial = await approve(planned, authorization);
  assert.equal(partial.status, 'request_incomplete', JSON.stringify(partial));
  assert.deepEqual(partial.published.map(row => row.run_id), [first]);
  const initial = partial.eval_retention.find(row => row.authorization_id === authorization);
  assert.equal(initial.status, 'pending', JSON.stringify(initial));
  assert.deepEqual(initial.members.map(row => [row.run, row.status]), [[first, 'pending'], [second, 'waiting_publication']]);
  const retained = initial.members[0];
  assert.equal(retained.publication_status, 'published');
  assert.ok(retained.blocked.some(row => row.path === firstCheckpoint), JSON.stringify(retained));
  assert.deepEqual(await readFile(firstCheckpoint), firstBefore);
  assert.deepEqual(await readFile(secondCheckpoint), secondBefore);
  await assert.rejects(readFile(join(unfinished.runRoot, 'runtime-terminal.json')), { code: 'ENOENT' });

  const verification = join(firstRoot, 'publication', 'VERIFICATION.json');
  const verifiedBytes = await readFile(verification);
  const recorded = JSON.parse(verifiedBytes);
  assert.equal(recorded.status, 'passed');
  assert.equal(recorded.transaction_id, partial.published[0].transaction_id);
  abandonReadingRuntimeSnapshotReference({ ...consumer, expectedFingerprint, pendingFingerprint: pending.fingerprint });
  await rename(verification, verification + '.held');
  try {
    const retry = await drainReadingFirstPublicationQueue({ vaultRoot: f.root, evidenceMode: 'synthetic' });
    assert.deepEqual(retry.published, []);
    assert.equal(retry.eval_retention.find(row => row.authorization_id === authorization).members[0].code, 'READING_EVAL_PROOF_REQUIRED');
    assert.deepEqual(await readFile(firstCheckpoint), firstBefore);
  } finally {
    await rename(verification + '.held', verification);
  }

  const released = await drainReadingFirstPublicationQueue({ vaultRoot: f.root, evidenceMode: 'synthetic' });
  assert.deepEqual(released.published, []);
  const members = released.eval_retention.find(row => row.authorization_id === authorization).members;
  assert.deepEqual(members.map(row => [row.run, row.status]), [[first, 'complete'], [second, 'waiting_publication']]);
  await assert.rejects(readFile(firstCheckpoint), { code: 'ENOENT' });
  assert.deepEqual(await readFile(secondCheckpoint), secondBefore);

  await completePostrunDraft(t, unfinished);
  const followup = await approve(await queue([second]), 'eval-partial-second');
  assert.equal(followup.status, 'complete', JSON.stringify(followup));
  assert.deepEqual(followup.published.map(row => row.run_id), [second]);
  const settled = followup.eval_retention.find(row => row.authorization_id === authorization);
  assert.equal(settled?.status, 'complete', JSON.stringify(followup.eval_retention));
  assert.deepEqual(settled.members.map(row => [row.run, row.status]), [[first, 'complete'], [second, 'complete']]);
  assert.deepEqual(await readFile(verification), verifiedBytes);
  await assert.rejects(readFile(firstCheckpoint), { code: 'ENOENT' });
  await assert.rejects(readFile(secondCheckpoint), { code: 'ENOENT' });
  const archiveDir = join(firstRoot, 'eval-retention');
  const mappings = await Promise.all((await readdir(archiveDir)).filter(name => name.endsWith('.archive.json'))
    .map(async name => JSON.parse(await readFile(join(archiveDir, name)))));
  const mapping = mappings.find(row => row.original_path === relative(f.root, firstCheckpoint).replaceAll('\\', '/'));
  assert.ok(mapping);
  const archive = await readFile(join(f.root, mapping.archive_path));
  assert.deepEqual(mapping.encoding === 'gzip' ? gunzipSync(archive) : archive, firstBefore);
  const snapshot = await readRegisteredCommit({ vaultRoot: f.root });
  assert.equal(snapshot.ok, true);
  assert.deepEqual(snapshot.generation.papers.map(row => row.run_id).sort(), [first, second]);
});

test('1.4 scope amendment survives restore and keeps the original action and draft', async t=>{
  const {f,template,session,runRoot,accept}=await startSyntheticDrafting(t,{
    currentRevision:true,useDefaultProfile:true,opencodeFixture:true,
    sessionOptions:{runId:'amended-review-scope',includeRepairs:true,maxCalls:8,maxTotalCalls:16},
    prepareTemplate(template){
      for (const view of template.views) for (const id of ['findings','discussion']) {
        view.sections.find(section=>section.id===id).paragraphs[0]+=' [Method](apa-knowledge:method).';
      }
      for (const language of ['en','zh-CN']) template.editor.languages[language].sections.push({
        section_id:'discussion',takeaway:'Group B answers every comparison.',emphasis:[],subheadings:[],
      });
    },
  });
  const take=async (active=session)=>nextReadingAction(active);
  const packet=async action=>JSON.parse((await readFile(action.arguments.prompt,'utf8')).split('\n\n').at(-1));
  await accept(session,await take(),'zh-CN',template.views[1]);
  await accept(session,await take(),'presentation',template.editor);
  await recordReadingEvent(session,{kind:'render-assets',renderOptions:{}});
  const first=await take(), overall=await packet(first);
  const {relatedReviewTargets}=await import('../../scripts/v3/reading-review-lineage.mjs');
  const issue={severity:'material',kind:'editor-overview',repair_owner:'editor',
    detail:'The overview has the incorrect comparison.',evidence_location:'Figure 1',
    completion_condition:'Name the correct comparison.',original_observation:'Group B',supported_meaning:'Group A',
    affected_languages:['en','zh-CN'],
    repair_scope:{status:'located',section_ids:['findings'],knowledge_ids:[],visual_ids:[],editor_fields:[]},
    repair_requirements:['en','zh-CN'].map(language=>({requirement_id:'overview-'+language,repair_owner:'editor',
      target:{kind:'section',id:'findings',language},completion_condition:'Name the correct group in this overview.'})),
  };
  assert.ok(relatedReviewTargets(issue,overall.review_scope_dependencies).some(row=>row.target_id==='section:discussion#en'));
  issue.related_target_decisions=relatedReviewTargets(issue,overall.review_scope_dependencies).map(row=>row.id==='findings'
    ? {target_id:row.target_id,status:'repair',requirement_id:'overview-'+row.language}
    : {target_id:row.target_id,status:'exclude',reason:'The initial review found no conflicting wording in this location.'});
  const receipt={...template.review,issues:[issue],...fixtureReviewDelivery(overall,[issue])};
  assert.equal((await accept(session,first,'review',receipt)).status,'revision_required');

  const start=await recordReadingEvent(session,{kind:'inspect-repair-scope'});
  const proposal=(info,action,id,permission)=>({
    event_id:id,action_id:action,checkpoint_fingerprint:info.checkpoint_fingerprint,scope_fingerprint:info.scope_fingerprint,
    review_receipt_fingerprint:info.review_receipt_fingerprint,issue_id:'issue-1',requirement_id:'overview-en',
    targets:[{kind:'section',id:'discussion',language:'en',permission,
      ...(permission==='write' ? {completion_condition:'Qualify the comparison in the downstream discussion summary.'} : {}),
      relation:{kind:'shared-knowledge',section_id:'findings',knowledge_id:'method'}}],
  });
  const readonly=proposal(start,first.action_id,'before-editor','read');
  const send=(active,amendment)=>recordReadingEvent(active,{kind:'amend-repair-scope',amendment});
  assert.equal((await send(session,readonly)).recorded,true);
  const editor=await take(), instructionFile=editor.arguments.prompt, oldBytes=await readFile(instructionFile);
  const oldBody=await packet(editor);
  assert.equal(oldBody.repair_requirements.length,2);
  const bridge=createBridge({directory:f.root});
  const descriptor=await bridge.inspectAction({runRoot,runId:basename(runRoot)},editor);
  const initialScope=await deriveRoleScope(f.root,descriptor);
  const draft=initialScope.draftPath;
  const draftBytes=Buffer.from(JSON.stringify(template.editor)); await writeFile(draft,draftBytes);

  const resume=async()=>{
    const active=await resumeReadingSession({runRoot});
    await recordReadingEvent(active,{kind:'runtime-evidence',hostProfile:f.profile,evidence:f.evidence});
    return active;
  };
  const resumed=await resume(), changed=await recordReadingEvent(resumed,{kind:'inspect-repair-scope'});
  const amendment=proposal(changed,editor.action_id,'during-editor','write');
  await assert.rejects(()=>send(resumed,{...amendment,scope_fingerprint:start.scope_fingerprint}),
    error=>error.details?.reason==='stale_scope');
  await assert.rejects(()=>send(resumed,{...amendment,checkpoint_fingerprint:start.checkpoint_fingerprint}),
    error=>error.details?.reason==='stale_checkpoint');
  const accepted=await send(resumed,amendment);
  assert.equal(accepted.recorded,true);
  assert.deepEqual(accepted.requirements.map(row=>row.target.language),['en','zh-CN']);
  assert.deepEqual(await readFile(instructionFile),oldBytes);
  assert.deepEqual(await readFile(draft),draftBytes);
  const restored=await resume();
  assert.deepEqual(await send(restored,amendment),{recorded:false,scope_fingerprint:accepted.scope_fingerprint});
  await assert.rejects(()=>send(restored,{...amendment,targets:[]}),error=>error.details?.reason==='event_conflict');
  const projected=await recordReadingEvent(restored,{kind:'inspect-repair-scope',action_id:editor.action_id});
  assert.equal(projected.repair_scope_amendments.length,1);
  assert.equal(projected.scope_fingerprint,accepted.scope_fingerprint);
  const next=await take(restored);
  assert.equal(next.action_id,editor.action_id);
  assert.deepEqual(await readFile(instructionFile),oldBytes);
  const revisions=await readdir(join(runRoot,'control'));
  const checkpoint=JSON.parse(await readFile(join(runRoot,'control',revisions.filter(name=>/^reading-checkpoint-\d+\.json$/.test(name))
    .sort((a,b)=>parseInt(a.split('-').at(-1))-parseInt(b.split('-').at(-1))).at(-1)),'utf8'));
  assert.equal(checkpoint.state.repairScopeAmendments.length,2);
  assert.equal(checkpoint.state.executionLedger.filter(row=>row.task_id==='presentation-r2').length,1);
  const refreshed=await deriveRoleScope(f.root,await bridge.inspectAction({runRoot,runId:basename(runRoot)},editor));
  const invoke=(scope,operation,args={})=>runRoleTool(scope,operation,
    {directory:f.root,runId:basename(runRoot),...args},async()=>{}).then(result=>JSON.parse(result.content));
  assert.equal(refreshed.actionID,initialScope.actionID);
  assert.equal((await invoke(refreshed,'describe-assignment')).repair_requirements.length,4);
  assert.equal((await invoke(initialScope,'describe-assignment')).repair_requirements.length,2);
  const field_updates=['en','zh-CN'].flatMap(language=>[
    {path:['languages',language,'overview',0,'text'],value:language==='en' ? 'The primary comparison concerns group A.' : '主要比较涉及 A 组。'},
    {path:['languages',language,'sections',0,'takeaway'],value:language==='en' ? 'Group A applies to the specified comparison only.' : 'A 组仅用于指定比较。'},
  ]);
  const base_fingerprint=(await invoke(refreshed,'describe-assignment')).revision_base;
  const stale=await invoke(initialScope,'submit-output',{base_fingerprint,field_updates});
  assert.equal(stale.code,'READING_FIRST_REPAIR_SCOPE_EXCEEDED',JSON.stringify(stale));
  const revision=await invoke(refreshed,'submit-output',{base_fingerprint,field_updates});
  assert.equal(revision.status,'saved',JSON.stringify(revision));
  const ready=await invoke(refreshed,'check-output'); assert.equal(ready.status,'ready-for-collection',JSON.stringify(ready));
  const observation=observe(editor);
  await recordReadingEvent(restored,{kind:'host_observation',action_id:editor.action_id,observation});
  assert.equal((await recordReadingEvent(restored,{kind:'result',action_id:editor.action_id,observation})).status,'pending_review');
  const local=await take(restored), verify=await packet(local);
  assert.ok(verify.review_read_targets.some(row=>row.target_id==='section:discussion#zh-CN' && row.requirement_ids.length===1));
  const outcome={...template.review,...fixtureReviewDelivery(verify),issue_outcomes:fixtureResolvedIssues(verify)};
  const omitted=structuredClone(outcome);
  omitted.issue_outcomes[0].requirement_outcomes=omitted.issue_outcomes[0].requirement_outcomes
    .filter(row=>row.target_id!=='section:discussion#zh-CN');
  await assert.rejects(()=>accept(restored,local,'review-r2',omitted),{code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED'});
  assert.equal((await accept(restored,local,'review-r2',outcome)).status,'reading_complete');
});
