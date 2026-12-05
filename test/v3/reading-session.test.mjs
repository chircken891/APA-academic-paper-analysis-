import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { copyFile, mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm, symlink, unlink } from 'node:fs/promises';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { inspectReadingFirstPublicationSource } from '../../scripts/v3/reading-first-runtime.mjs';
import * as readingRuntime from '../../scripts/v3/reading-first-runtime.mjs';
import { createOwnedArtifactBroker, commitOwnedArtifact, readOwnedArtifact } from '../../scripts/v3/owned-artifact-store.mjs';
import { readingFirstViewsFingerprint } from '../../scripts/v3/reading-first-editor.mjs';
import { buildReadingSessionTasks } from '../../scripts/v3/reading-session-tasks.mjs';
import { createReadingSession, resumeReadingSession, nextReadingAction as nextAction, recordReadingEvent, executeReadingExternalAction } from '../../scripts/v3/reading-session.mjs';
import { originalLanguageFixture, originalLanguageFixtureViews, reviewedReadingFirstFixture, syntheticThresholdStages } from './helpers/reading-first-publication-source-fixtures.mjs';
import { applyReadingFirstFixture, readingFirstPublicationFixture } from './helpers/reading-first-publication-fixtures.mjs';
import { applyBilingualPublication } from '../../scripts/v3/phase22-publication.mjs';
import { publishReadingFirstCandidate } from '../../scripts/v3/reading-first-publish.mjs';
import { prepareReadingFirstPublication } from '../../scripts/v3/reading-first-publication.mjs';
import { readingFirstIndexFixture } from './helpers/reading-first-index-fixtures.mjs';
import { writeTranslationProgress } from '../../scripts/v3/reading-translation-progress.mjs';
import { createFrozenReading22, createFrozenReading23 } from './helpers/frozen-configured-reading.mjs';
import { executeOpenCodeGoRole, OPENCODE_GO_ENDPOINT } from '../../scripts/v3/opencode-go-executor.mjs';
import { executeOpenCodeGoResultsTool, normalizeOpenCodeGoVisualAssignment } from '../../scripts/v3/opencode-go-results.mjs';

const continuationCapability = () => ({ status: 'detected', method: 'ContinueTask target prompt', scope: 'current-session',
  evidence: [{ source: 'tool-schema', reference: 'synthetic ContinueTask schema' }], limitations: [],
  continuation: { tool: 'ContinueTask', handle_argument: 'target', instruction_argument: 'prompt', same_context: true, original_host_accessible: true } });

test('new 2.4 science dispatch binds the actual original language and rejects early translation', async t => {
  const f = await configuredFixture(t, { systemTemp: true });
  const session = await createReadingSession({ ...f.options, sourceLanguage: 'zh-CN' });
  const action = await nextAction(session);
  const instruction = await readFile(action.arguments.prompt, 'utf8');
  assert.match(instruction, /Original paper language: zh-CN/);
  assert.match(instruction, /Translation alone produces the other language/);
  const event = { action_id: action.action_id, observation: observe(action) };
  await recordReadingEvent(session, { ...event, kind: 'host_observation' });
  const native = join(f.root, 'runs', 'run', 'native', 'evidence.json');
  await mkdir(join(f.root, 'runs', 'run', 'native'), { recursive: true });
  await writeFile(native, JSON.stringify({ role: 'evidence', abstract: { en: 'Early translation', 'zh-CN': '原文' } }));
  await assert.rejects(() => recordReadingEvent(session, { ...event, kind: 'result' }), { code: 'SCIENCE_CONTENT_INVALID' });
  await writeFile(native, JSON.stringify({ role: 'evidence', abstract: { 'zh-CN': '原文' }, registered_match: { title: { en: 'Registered', 'zh-CN': '已登记' } } }));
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
    f.profile.capabilities = { task_continuation: continuationCapability() };
    f.profile.capabilities.task_continuation.continuation.requires_same_parent_session = true;
    f.evidence.current_host.session_id = 'source-parent';
    const session = await createReadingSession(f.options);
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
      await writeFile(join(runRoot, 'native', 'evidence.json'), JSON.stringify({ role: 'evidence' }));
      assert.equal((await recordReadingEvent(stopped, { ...event, kind: 'result' })).role, 'evidence');
    }
  });
});

test('native API Evidence with assigned visual sources waits for matching tools without charging an execution', async t => {
  const f = await configuredFixture(t, { systemTemp: true });
  const modelVariant = await configureNativeApiRoles(f, ['evidence']);
  const session = await createReadingSession({ ...f.options, sciencePayloads: { evidence: { visual_source_ids: ['paper'] } } });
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
  const session = await createReadingSession({ ...f.options, evidence, externalApiAuthorization: authorization,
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
  const expectedNative = { role: 'evidence', source_excerpt: inputText };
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
  const session = await createReadingSession({ ...f.options,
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
    return { name: 'submit_owned_json', args: { json: JSON.stringify({ role: activeRole }) } };
  });
  for (const role of roles) {
    activeRole = role;
    const action = await nextReadingAction(session);
    assert.equal(action.role, role, JSON.stringify(action));
    assert.equal(action.port, 'opencode-go');
    const accepted = await executeReadingExternalAction(session, { actionId: action.action_id });
    assert.equal(accepted.status, 'observed', JSON.stringify(accepted));
    const owned = await readOwnedArtifact({ artifactRoot: runRoot, artifactId: accepted.result.artifact_id });
    assert.deepEqual(JSON.parse(owned.bytes), { role });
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
  const session = await createReadingSession({ ...f.options,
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
      role, ...(extra?.method_steps ? { method_steps: extra.method_steps } : {}),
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
  const runRoot = join(f.root, 'runs', runId), resourceRoot = join(runRoot, 'resources', 'results'), source = f.options.scientificInput.sources[0];
  await mkdir(resourceRoot, { recursive: true }); await mkdir(join(runRoot, 'native'), { recursive: true });
  const image = Buffer.from('synthetic figure'), imagePath = join(resourceRoot, 'figure.png'); await writeFile(imagePath, image);
  const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const presentation = catalog ? structuredClone(catalog) : { visuals: [] };
  presentation.sources = [{ id: source.id, path: 'Clippings/paper.pdf', kind: 'main' }];
  if (supplementPath) presentation.sources.push({ id: 'supplement', path: supplementPath, kind: 'supplementary' });
  presentation.visuals = presentation.visuals.map(visual => ({ ...visual, source_id: source.id, locator: { kind: 'pdf-page', page: 1 } }));
  const rows = presentation.visuals.map(visual => ({ id: visual.id, path: visual.path, source_id: source.id, source_path: imagePath, sha256: sha(image), byte_length: image.length, parent: source, locator: visual.locator }));
  const manifest = Buffer.from(JSON.stringify({ version: 'reading-resources-1.0', resources: rows }));
  await writeFile(join(runRoot, 'native', 'results-resources.json'), manifest);
  const ref = { path: join(runRoot, 'science', 'results-resources.json'), resources_root: resourceRoot, sha256: sha(manifest), byte_length: manifest.length };
  return (role, extra = {}) => ({ role, text: 'synthetic', ...(role === 'results' ? { resource_manifest: ref } : role === 'integration' ? { presentation, visual_handoff: { resource_manifest: ref } } : {}), ...extra });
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
  const f = await configuredFixture(t), session = await createReadingSession(f.options);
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

async function startSyntheticDrafting(t, { codex = false, instructionProfile, useDefaultProfile = false, truncatedPaperId = false, externalWriter = false, externalTranslation = false, nativeApiRoles, sourceLanguage = 'en', sessionOptions = {}, prepareTemplate } = {}) {
  const f = await configuredFixture(t, { systemTemp: true, codex });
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
    ? await reviewedReadingFirstFixture(t, { instructionProfile: 'configured-reading-2.4', figurePath: 'Figures/run/figure.png' }) : await configuredSessionTemplate(t);
  const scienceOverrides = prepareTemplate?.(template);
  const capability = continuationCapability();
  if (codex) Object.assign(capability.continuation, { tool: 'collaboration.followup_task', instruction_argument: 'message' });
  f.profile.capabilities = { task_continuation: capability };
  if (truncatedPaperId) {
    f.options.scientificInput.identity.paper_id = 'pap_' + f.options.scientificInput.sources[0].sha256.slice(7, 37);
  }
  const session = contentComplete
    ? await createReadingSession({ ...f.options, ...sessionOptions, sourceLanguage, ...(instructionProfile ? { instructionProfile } : {}) }) : await createFrozenReading22(f.options);
  if (contentComplete) {
    template.views = originalLanguageFixtureViews(template.views, template.presentationCatalog, sourceLanguage);
    template.editor.views_fingerprint = readingFirstViewsFingerprint(template.views);
  }
  const runRoot = join(f.root, 'runs', 'run'), content = await scienceOutputs(f, {
    ...(contentComplete ? originalLanguageFixture(template.presentationCatalog, sourceLanguage) : template.presentationCatalog), source_pdf: 'Clippings/paper.pdf',
  });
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
    await accept(session, action, action.role, content(action.role, extra));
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
    for (const paragraph of [...finalFindings[note.language], ...initialSummary[note.language]]) assert.ok(note.content.includes(paragraph));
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
  assert.deepEqual(local.packet.issues, issues);
  for (const note of local.packet.presentation.notes) {
    for (const paragraph of bounded[note.language]) assert.ok(note.content.includes(paragraph));
    for (const paragraph of initialSummary[note.language]) assert.ok(!note.content.includes(paragraph));
  }
  assert.equal((await accept(session, local.action, 'review-r2', template.review)).status, 'reading_complete');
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

for (const { sourceLanguage, correctCaption, nativeApi } of [
  { sourceLanguage: 'en', correctCaption: false },
  { sourceLanguage: 'zh-CN', correctCaption: false },
  { sourceLanguage: 'en', correctCaption: true },
  { sourceLanguage: 'en', correctCaption: true, nativeApi: true },
]) test(`2.4 source-only original-page chart handoff (${sourceLanguage}, ${correctCaption ? 'visual correction' : 'new chart knowledge'}${nativeApi ? ', native API' : ''})`, async t => {
  const { f, template, runRoot, session: start, accept, modelVariant } = await startSyntheticDrafting(t, {
    useDefaultProfile: true, sourceLanguage,
    ...(nativeApi ? { nativeApiRoles: ['results', 'english-writer'] } : {}),
    sessionOptions: { maxTotalCalls: 16, ...(correctCaption ? { enrichmentPolicy: { sources: [], allow_targeted_methods: true } } : {}) },
  });
  let session = start;
  const targetLanguage = sourceLanguage === 'en' ? 'zh-CN' : 'en';
  const viewFor = language => template.views.find(view => view.language === language);
  const next = () => nextReadingAction(session);
  const submit = async (file, value, action) => accept(session, action ?? await next(), file, value);
  const packet = async action => JSON.parse((await readFile(action.arguments.prompt, 'utf8')).split('\n\n').at(-1));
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
  const issue = {
    severity: 'material', kind: 'chart-type-coverage', detail: 'Identify the chart shown on the assigned original page.',
    repair_owner: 'science', affected_languages: ['en', 'zh-CN'],
    repair_scope: { status: 'located', section_ids: ['findings'], knowledge_ids: correctCaption ? ['method'] : [], visual_ids: [visual.id], editor_fields: [] },
    scientific_gap: { id: 'chart-panel-f', question: 'How is intensity displayed?', impact: 'It controls interpretation.',
      severity: 'material', owner_role: 'results', source_kind: 'original_page', source_ids: [visual.source_id], target_sections: ['findings'] },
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
    role: 'results', run_id: 'run', resolutions: [{ gap_id: issue.scientific_gap.id, classification: 'paper_fact', status: 'recovered',
      explanation: localized('Color encodes the measured intensity.', '颜色编码测得的强度。')[sourceLanguage],
      consequence: localized('Read intensity from the legend.', '按色标读取强度。')[sourceLanguage],
      source_ids: [visual.source_id], target_sections: ['findings'] }],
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
    result.enrichment_consumption = [{ gap_id: issue.scientific_gap.id, section_heading: view.sections.find(item => item.id === 'findings').heading }];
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
  await submit(`${sourceLanguage}-r2`, sourceView, writer);
  const translation = await next();
  const { translation_context_ref } = await packet(translation);
  const { translation_context: context } = JSON.parse(await readFile(translation_context_ref.path, 'utf8'));
  const chartAddress = `visuals/${visual.id}/chart_types/0/label`;
  assert.equal(context.presentation_text[chartAddress], chartLabel[sourceLanguage]);
  const panelAddress = `visuals/${visual.id}/chart_types/0/panel_label`;
  assert.equal(context.presentation_text[panelAddress], panelLabel[sourceLanguage]);
  assert.equal(context.presentation_text[`visuals/${visual.id}/caption`], displayVisual.caption[sourceLanguage]);
  const targetView = revised.find(view => view.language === targetLanguage);
  assert.equal(targetView.presentation_text[chartAddress], chartLabel[targetLanguage]);
  assert.equal(targetView.presentation_text[panelAddress], panelLabel[targetLanguage]);
  if (!correctCaption) assert.deepEqual(targetView.knowledge_content.at(-1), { id: chartId, paragraphs: chartDefinition[targetLanguage] });
  await submit(`${targetLanguage}-r2`, targetView, translation);
  let editor = await next(), editorFile = 'presentation-r2';
  const editorPacket = await packet(editor);
  assert.deepEqual(editorPacket.presentation.visuals[0].caption, displayVisual.caption);
  if (!correctCaption) assert.deepEqual(editorPacket.presentation.knowledge.find(item => item.id === chartId).title, chartLabel);
  const editorResult = { ...template.editor, views_fingerprint: readingFirstViewsFingerprint(revised) };
  if (correctCaption) {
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
  assert.equal((await submit('review-r2', template.review)).status, 'reading_complete');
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

async function configuredFixture(t, { systemTemp = false, codex = false, host = 'test-host' } = {}) {
  const base = systemTemp ? tmpdir() : join(process.cwd(), '.tmp', 'apa-session-enrichment-20261030');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(join(base, 'session-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  if (systemTemp) await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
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
  await writeFile(join(root, 'config', 'apa.local.json'), JSON.stringify(config));
  await mkdir(join(root, 'Clippings'));
  const bytes = Buffer.from('synthetic source'), source = join(root, 'Clippings', 'paper.pdf'); await writeFile(source, bytes);
  const scientificInput = { profile: 'reading-first-1.0', identity: { run_id: 'run', paper_id: 'pap_' + 'a'.repeat(32) }, sources: [{ id: 'paper', path: source, sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), byte_length: bytes.length }], context: 'synthetic', role_artifacts: ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration'] };
  const evidence = { current_host: { name: profile.host, reference: 'test session' }, dispatch: { source: 'tool-schema', tool: dispatch.tool, reference: 'test schema' }, fresh_context: { source: 'host-docs', reference: 'test host docs', blank_context: true }, file_read: { status: 'pass', reference: 'test read' }, input: { status: 'pass', reference: 'test source and parser' } };
  if (codex) evidence.fresh_context = { source: 'tool-schema', reference: 'test schema', ...dispatch.fresh_context };
  const observedTool = { status: 'pass', source: 'tool-declaration', reference: 'synthetic', method: 'synthetic declaration', observation: 'declared available' };
  evidence.results_tools = { python: { ...observedTool, path: join(bin, process.platform === 'win32' ? 'python.exe' : 'python') }, libraries: { ...observedTool, names: ['fitz'] }, visual_read: observedTool, file_read: observedTool };
  return { root, profile, evidence, options: { repoRoot: root, runId: 'run', scientificInput, sourceLanguage: 'en', authorizationId: 'test', deadline: '2099-01-01T00:00:00Z', maxCalls: 8, maxTotalCalls: 14, sessionContext: { model: 'm', effort: 'high' }, hostProfile: profile, evidence, includeRepairs: true } };
}

test('Codex migration resumes at Results, preserves the original evidence and charges the stopped execution', async t => {
  const f = await configuredFixture(t, { systemTemp: true, host: 'claude-code' });
  f.profile.capabilities = { task_continuation: continuationCapability() };
  const source = await createFrozenReading22(f.options), oldRoot = join(f.root, 'runs', 'run');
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
    await accept(source, oldRoot, action, { role });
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
  await assert.rejects(() => createReadingSession({ ...options, scienceMigration: { ...scienceMigration, stopResultLine: 1 } }), { code: 'SCIENCE_MIGRATION_STOP_INVALID' });
  await assert.rejects(() => createReadingSession({ ...options, maxTotalCalls: maxTotalCalls + 1 }), { code: 'SCIENCE_MIGRATION_SOURCE_INVALID' });
  let migrated = await createReadingSession(options);
  const newRoot = join(f.root, 'runs', 'run-codex');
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
  await writeFile(join(f.root, 'runs', 'run', 'native', 'evidence.json'), JSON.stringify({ role: 'evidence', text: 'synthetic' }));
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
  const snapshots = async () => Promise.all((await readdir(controlRoot)).sort().map(async name => [name, await readFile(join(controlRoot, name))]));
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

test('new stage pauses require a fresh reply across repeated advancement and a restart', async t => {
  const f = await configuredFixture(t, { systemTemp: true });
  const session = await createReadingSession(f.options);
  const action = await nextAction(session);
  const observation = observe(action);
  const runRoot = join(f.root, 'runs', 'run');
  await recordReadingEvent(session, { kind: 'host_observation', action_id: action.action_id, observation });
  await mkdir(join(runRoot, 'native'), { recursive: true });
  await writeFile(join(runRoot, 'native', 'evidence.json'), JSON.stringify({ role: 'evidence' }));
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
