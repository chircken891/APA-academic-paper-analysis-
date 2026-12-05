import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as api from '../../scripts/lib/apa-config.mjs';
import { discoverOpenCodeGoModels, loadExternalApiCapabilities } from '../../scripts/lib/apa-api-capabilities.mjs';
import * as modelPolicy from '../../scripts/apa-model-policy.mjs';
import { buildConfiguredReadingInstructions } from '../../scripts/v3/configured-reading.mjs';
import { spawnSync } from 'node:child_process';

const temporary = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'apa-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
const operation = (snapshot, fields) => ({ schema_version: 'apa-config-operation-1.0', base_fingerprint: snapshot.fingerprint, ...fields });

function completeReadingConfig() {
  return {
    schema_version: 'apa-local-config-1.0',
    models: { science: { mode: 'follow-main' }, roles: Object.fromEntries(api.APA_CONFIG_ROLES.map(role => [role, { mode: 'follow-main' }])) },
    paths: { runs: 'runs', parse: 'parse', candidates: 'candidates' },
    parser: { runtime_home: 'runtime', python: 'runtime/python', config_path: 'runtime/config.yaml' },
    reading: { presentation_mode: 'writer' },
    writing_skills: Object.fromEntries(api.APA_WRITING_SKILLS.map(key => [key, { enabled: false }])),
  };
}

test('external role selection round-trips a credential reference and skips the native model catalog', t => {
  const repoRoot = temporary(t);
  const config = completeReadingConfig();
  config.host = { name: 'inherit-host', dispatch: { tool: 'Agent', model_argument: null, effort_argument: null, instruction_argument: 'prompt', task_name_argument: null, fresh_context: null } };
  const role = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoning_effort: 'max', credential_env: 'APA_TEST_GO_KEY' };
  config.models.roles.translation = role;
  const load = () => api.loadApaConfig({ repoRoot });
  api.applyApaConfigOperation({ repoRoot, operation: operation(load(), { action: 'import', answers: config }) });

  const saved = load();
  assert.deepEqual(api.exportApaConfig(saved.config).answers.models.roles.translation, role);
  assert.equal(api.inspectApaConfig({ repoRoot }).validation.complete, true);
  const mainSession = { model: 'host-model', reasoning_effort: 'high' };
  const { roles } = api.resolveApaConfig({ config: saved.config, repoRoot, mainSession, supportedModelPairs: [mainSession] });
  assert.deepEqual(roles.translation, { model: role.model, reasoning_effort: 'max', external_api: { provider: role.provider, credential_env: role.credential_env } });
  assert.deepEqual(roles['english-writer'], mainSession);
  assert.equal(api.resolveApaConfig({ config: saved.config, repoRoot, mainSession, capability: 'query' }).query.model, mainSession.model);
  assert.equal(api.validateApaConfig({ ...config, models: { ...config.models, query: role } }, { repoRoot }).valid, false);
  assert.throws(() => api.applyApaConfigOperation({ repoRoot, operation: operation(saved, { action: 'patch', set: { 'models.roles.translation': { ...role, credential_env: 'oc_sk_synthetic' } } }) }), /INVALID/);
  assert.equal(load().fingerprint, saved.fingerprint);

  api.applyApaConfigOperation({ repoRoot, operation: operation(saved, { action: 'remove', remove: ['models.roles.translation'] }) });
  assert.equal(load().config.models.roles.translation, undefined);
});

test('host API saves only role selection and resolves the detected provider/model mapping', t => {
  const repoRoot = temporary(t);
  const config = completeReadingConfig();
  const mainSession = { model: 'main-session-model', reasoning_effort: 'high' };
  const dispatch = { tool: 'spawn', model_argument: 'model', effort_argument: null, instruction_argument: 'instruction', task_name_argument: null,
    fresh_context: null, result_handle: { source: 'text', pattern: 'task=(\\S+)' } };
  config.host = { name: 'test-host', dispatch };
  const selection = { mode: 'host-api', provider: 'test-service', model: 'test-model' };
  const route = {
    provider: selection.provider, model: selection.model,
    proof: { source: 'tool-enumeration', reference: 'tool-schema:spawn', revision: 'v2' },
    service: { reference: 'service-catalog:test', credential: 'host-reference', credential_reference: 'USER_TEST_API_REF' },
    arguments: { provider: 'provider-slug', model: 'actual-model' },
    limits: { scope: 'task-lifetime', requests_argument: 'max_requests', reference: 'host-docs:limits' },
    result_model: { path: ['session', 'model'], value: 'provider-slug/actual-model' }
  };
  const profile = {
    schema_version: 'apa-host-profile-1.0', host: config.host.name, detected_at: '2026-12-04T00:00:00Z',
    session: mainSession, models: [mainSession].map(({ model, reasoning_effort }) => ({ model, reasoning_efforts: [reasoning_effort] })),
    dispatch, tool_requirements: { dispatch: { tool: dispatch.tool, required_arguments: ['instruction', 'provider', 'model'], reference: 'tool-schema:spawn' } },
    sources: { session: 'system-context', models: 'tool-schema', dispatch: 'tool-schema' }, role_model_routes: [route]
  };
  const file = path.join(repoRoot, 'host-profile.json');
  fs.writeFileSync(file, JSON.stringify(profile));
  const hostProfile = api.loadHostProfile(file);
  assert.deepEqual(hostProfile, profile);
  config.models.roles.translation = selection;
  api.applyApaConfigOperation({ repoRoot, operation: operation(api.loadApaConfig({ repoRoot }), { action: 'import', answers: config }) });
  const saved = api.loadApaConfig({ repoRoot });
  assert.deepEqual(saved.config.models.roles.translation, selection);
  assert.equal(fs.readFileSync(saved.path, 'utf8').includes('USER_TEST_API_REF'), false);
  assert.equal(api.validateApaConfig({ ...config, models: { ...config.models, query: selection } }, { repoRoot }).valid, false);
  const forbidden = { ...selection, credentials: 'oc_sk_synthetic' };
  assert.throws(() => api.applyApaConfigOperation({ repoRoot, operation: operation(saved, { action: 'patch', set: { 'models.roles.translation': forbidden } }) }), /APA_CONFIG_INVALID/);
  assert.equal(api.loadApaConfig({ repoRoot }).fingerprint, saved.fingerprint);
  const options = { config: saved.config, repoRoot, mainSession, supportedModelPairs: [mainSession] };
  assert.throws(() => api.resolveApaConfig(options), /APA_HOST_ROLE_MODEL_HOST_MISMATCH/);
  const { roles } = api.resolveApaConfig({ ...options, hostProfile });
  assert.deepEqual(roles.translation, { model: selection.model, host_api: { ...route, host: profile.host, tool: dispatch.tool } });
  assert.deepEqual(roles['english-writer'], mainSession);
  assert.deepEqual(api.resolveApaConfig({ ...options, frozenRoleModels: roles }).roles, roles);
  assert.deepEqual(api.checkHostProfile(saved.config, hostProfile).issues, []);
  assert.match(api.checkHostProfile(saved.config, { ...hostProfile, role_model_routes: [] }).issues[0].reason, /缺少.*映射/);
});

test('configuration can freeze unroutable selections for Writers and Editors idle in this paper', t => {
  const repoRoot = temporary(t);
  const config = completeReadingConfig();
  const selection = { mode: 'host-api', provider: 'test-service', model: 'test-model', reasoning_effort: 'high' };
  config.models.roles['chinese-writer'] = config.models.roles['reading-editor'] = selection;
  const mainSession = { model: 'main-model', reasoning_effort: 'medium' };
  const options = { config, repoRoot, mainSession };
  const { roles } = api.resolveApaConfig({ ...options, sourceLanguage: 'en' });
  const inactive = { model: selection.model, reasoning_effort: selection.reasoning_effort, inactive_host_api: { provider: selection.provider } };
  assert.deepEqual(roles['chinese-writer'], inactive);
  assert.deepEqual(roles['reading-editor'], inactive);
  assert.deepEqual(roles['english-writer'], mainSession);
  assert.throws(() => api.resolveApaConfig(options), /chinese-writer/);
  assert.throws(() => api.resolveApaConfig({ ...options, sourceLanguage: 'zh-CN' }), /chinese-writer/);
  assert.throws(() => api.resolveApaConfig({ ...options, sourceLanguage: 'zh-CN', frozenRoleModels: roles }), /APA_FROZEN_HOST_ROLE_MODEL_INACTIVE.*chinese-writer/);
  config.reading.presentation_mode = 'reading-editor';
  assert.throws(() => api.resolveApaConfig({ ...options, sourceLanguage: 'en' }), /reading-editor/);
});

test('each listed Go role model freezes its declaration and omits absent reasoning effort', t => {
  const repoRoot = temporary(t);
  const mainSession = { model: 'host-model', reasoning_effort: 'high' };
  const catalogue = loadExternalApiCapabilities(new URL('../../config/opencode-go-models.json', import.meta.url));
  assert.ok(catalogue.models.some(model => model.efforts.length === 0));
  assert.ok(catalogue.models.some(model => model.efforts.length > 1));
  for (const model of catalogue.models) {
    const config = completeReadingConfig();
    const capabilities = {
      efforts: model.efforts.map(item => item.value), reasoning_supported: model.reasoningSupported,
      ...(model.imageInput === undefined ? {} : { image_input: model.imageInput })
    };
    const effort = capabilities.efforts[0];
    const choice = {
      mode: 'external-api', provider: catalogue.provider, model: model.id, credential_env: 'APA_TEST_GO_KEY',
      ...(effort === undefined ? {} : { reasoning_effort: effort }), capabilities
    };
    config.models.overrides = { results: choice };
    assert.equal(api.validateApaConfig(config, { repoRoot }).valid, true, model.id);
    const { roles } = api.resolveApaConfig({ config, repoRoot, mainSession, supportedModelPairs: [mainSession] });
    const frozen = modelPolicy.createConfiguredApaRoleModelPolicy(mainSession, roles);
    const results = modelPolicy.resolveApaRoleModel('results', mainSession, frozen);
    assert.deepEqual(modelPolicy.openCodeGoRoleCapability(results), capabilities);
    assert.equal(Object.hasOwn(results, 'reasoning_effort'), effort !== undefined);
    assert.ok(Object.isFrozen(frozen.roles.results.external_api.capabilities.efforts));
    choice.reasoning_effort = 'undeclared';
    assert.equal(api.validateApaConfig(config, { repoRoot }).valid, false, model.id);
  }
});

test('API discovery reports catalogue IDs separately from the supported models and observed efforts', async t => {
  const apiKey = 'synthetic-test-key';
  const catalogue = await discoverOpenCodeGoModels({ apiKey, fetcher: async (url, request) => {
    assert.equal(url, 'https://opencode.ai/inference/go/v1/models');
    assert.equal(request.headers.authorization, 'Bearer ' + apiKey);
    assert.equal(request.redirect, 'error');
    return Response.json({ data: [{ id: 'other-model' }, { id: 'deepseek-v4.1-flash' }, { id: apiKey }, { id: 'other-model' }] });
  } });
  assert.deepEqual(catalogue, {
    provider: 'opencode-go',
    model_ids: ['other-model', 'deepseek-v4.1-flash'],
    verified_efforts: {}
  });
  catalogue.verified_efforts['deepseek-v4.1-flash'] = ['high'];
  const file = path.join(temporary(t), 'capabilities.json');
  fs.writeFileSync(file, JSON.stringify(catalogue));
  assert.deepEqual(loadExternalApiCapabilities(file), {
    provider: 'opencode-go',
    models: [{ id: 'deepseek-v4.1-flash', efforts: [{ value: 'high', status: 'observed' }, { value: 'max', status: 'declared' }] }],
    accountCatalogConfirmed: true,
    catalogOnlyModelCount: 1
  });
  catalogue.model_ids = ['other-model'];
  fs.writeFileSync(file, JSON.stringify(catalogue));
  assert.throws(() => loadExternalApiCapabilities(file), /APA_API_CAPABILITIES_INVALID/);
});

test('the configuration API re-exports the frozen science role order from model policy', () => {
  assert.strictEqual(api.APA_SCIENCE_ROLES, modelPolicy.APA_SCIENCE_ROLES);
  assert.deepEqual(api.APA_SCIENCE_ROLES, ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration']);
  assert.equal(Object.isFrozen(api.APA_SCIENCE_ROLES), true);
  assert.deepEqual(modelPolicy.APA_CONFIGURED_ROLES, [...api.APA_SCIENCE_ROLES, ...api.APA_CONFIG_ROLES]);
});

test('enabled ideation guidance is excluded from both reading languages and frozen guide metadata', t => {
  const repoRoot = temporary(t);
  const config = completeReadingConfig();
  const ideation = 'brainstorming-research-ideas';
  const guideText = 'Unique query ideation instruction for this test';
  fs.writeFileSync(path.join(repoRoot, 'ideas.md'), guideText);
  fs.writeFileSync(path.join(repoRoot, 'nature-shared.md'), 'Shared reading guidance');
  config.writing_skills[ideation] = { enabled: true, path: 'ideas.md' };
  config.writing_skills['nature-shared'] = { enabled: true, path: 'nature-shared.md' };

  const { writingSkills } = api.resolveApaConfig({ config, repoRoot, mainSession: { model: 'main-model' } });
  const frozen = buildConfiguredReadingInstructions(writingSkills);
  assert.deepEqual({
    resolved: Object.keys(writingSkills),
    frozen: Object.keys(frozen.writing_guides),
    en: frozen.writing_instructions.en.includes(guideText),
    zh: frozen.writing_instructions['zh-CN'].includes(guideText),
  }, { resolved: ['nature-shared'], frozen: ['nature-shared'], en: false, zh: false });
  for (const instruction of Object.values(frozen.writing_instructions)) {
    assert.match(instruction, /Shared reading guidance/);
    assert.doesNotMatch(instruction, /brainstorming-research-ideas/);
  }
});

test('missing enabled ideation files leave reading ready with only reading dependencies', t => {
  const repoRoot = temporary(t);
  const config = completeReadingConfig();
  config.writing_skills['brainstorming-research-ideas'] = { enabled: true, path: 'missing-ideas.md' };
  config.writing_skills['creative-thinking-for-research'] = { enabled: true, path: 'missing-creative.md' };
  fs.mkdirSync(path.join(repoRoot, 'runtime'));
  fs.writeFileSync(path.join(repoRoot, config.parser.python), 'synthetic');
  fs.writeFileSync(path.join(repoRoot, config.parser.config_path), 'synthetic');
  api.applyApaConfigOperation({ repoRoot, operation: operation(api.loadApaConfig({ repoRoot }), { action: 'import', answers: config }) });

  const inspection = api.inspectApaConfig({ repoRoot });
  assert.deepEqual({ ready: inspection.ready, dependencies: inspection.dependencies.map(item => [item.key, item.status]) }, {
    ready: true,
    dependencies: [['parser.runtime_home', 'available'], ['parser.python', 'available'], ['parser.config_path', 'available']],
  });
});

test('an explicit query model conflicts only with query checks on a host that inherits the main model', t => {
  const repoRoot = temporary(t);
  const config = completeReadingConfig();
  config.host = { name: 'inherit-host', dispatch: { tool: 'Agent', model_argument: null, effort_argument: null, instruction_argument: 'prompt', task_name_argument: 'description', fresh_context: null } };
  config.models.query = { mode: 'explicit', model: 'query-model' };
  const mainSession = { model: 'main-model' };

  const reading = api.validateApaConfig(config, { repoRoot, capability: 'reading', complete: true });
  assert.deepEqual(reading.conflicts, []);
  assert.equal(reading.complete, true);
  assert.deepEqual(api.resolveApaConfig({ config, repoRoot, mainSession }).roles.evidence, mainSession);
  const query = api.validateApaConfig(config, { repoRoot, capability: 'query' });
  assert.equal(query.valid, true);
  assert.equal(query.complete, false);
  assert.deepEqual(query.conflicts, ['models.query requires follow-main: host inherit-host cannot select the model']);
});

test('query preferences patch export import and removal preserve unrelated answers', t => {
  const repoRoot = temporary(t);
  const initial = api.loadApaConfig({ repoRoot });
  const saved = api.applyApaConfigOperation({ repoRoot, operation: operation(initial, { action: 'patch', set: {
    'query.answer_language': 'zh-CN', 'query.detail': 'detailed', 'query.audience': 'beginner', 'paths.candidates': 'chosen-candidates',
  } }) });
  const exported = api.exportApaConfig(saved.config);
  const importedRoot = temporary(t);
  const imported = api.applyApaConfigOperation({ repoRoot: importedRoot, operation: operation(api.loadApaConfig({ repoRoot: importedRoot }), { action: 'import', answers: exported.answers }) });
  assert.deepEqual(imported.config, saved.config);
  const removed = api.applyApaConfigOperation({ repoRoot, operation: operation(saved, { action: 'remove', remove: ['query.detail'] }) });
  assert.deepEqual(api.resolveQueryPreferences(removed.config.query), { answer_language: 'zh-CN', detail: 'adaptive', audience: 'beginner' });
  assert.equal(removed.config.paths.candidates, 'chosen-candidates');
  for (const query of [{ detail: 'unlimited' }, { audience: true }, { answer_language: 'auto' }, { external_search: true }, null, []]) {
    assert.equal(api.validateApaConfig({ schema_version: api.APA_CONFIG_VERSION, query }, { repoRoot }).valid, false);
    assert.throws(() => api.resolveQueryPreferences({}, query), /APA_QUERY_PREFERENCES_INVALID/);
  }
});
test('query needs no reading answers or dependency files and never persists defaults', t => {
  const repoRoot = temporary(t);
  const config = api.loadApaConfig({ repoRoot }).config;
  const mainSession = { model: 'main-model', reasoning_effort: 'high' };
  assert.equal(api.validateApaConfig(config, { repoRoot, capability: 'query', complete: true }).valid, true);
  assert.deepEqual(api.resolveApaConfig({ config, repoRoot, capability: 'query', mainSession }), { query: mainSession, queryMode: 'follow-main', queryPreferences: api.APA_QUERY_DEFAULTS });
  assert.throws(() => api.resolveApaConfig({ config, repoRoot, capability: 'query' }), /APA_MAIN_SESSION_INVALID/);
  assert.throws(() => api.resolveApaConfig({ config, repoRoot, capability: 'query', mainSession, supportedModelPairs: [] }), /APA_MODEL_UNSUPPORTED/);
  const inspected = api.inspectApaConfig({ repoRoot, capability: 'query' });
  assert.equal(inspected.ready, true);
  assert.equal(inspected.model_availability, 'not_checked');
  assert.deepEqual(inspected.dependencies, []);
  assert.equal(api.inspectApaConfig({ repoRoot }).ready, false);
  assert.deepEqual(fs.readdirSync(repoRoot), []);
});
test('explicit query requires host confirmation and never substitutes unsupported models', t => {
  const repoRoot = temporary(t);
  const pair = { model: 'query-model', reasoning_effort: 'medium' };
  const config = { schema_version: 'apa-local-config-1.0', models: { query: { mode: 'explicit', ...pair } }, parser: { runtime_home: 'missing' }, writing_skills: { humanizer: { enabled: true, path: 'missing.md' } } };
  assert.throws(() => api.resolveApaConfig({ config, repoRoot, capability: 'query' }), /APA_MODEL_AVAILABILITY_UNKNOWN/);
  assert.throws(() => api.resolveApaConfig({ config, repoRoot, capability: 'query', supportedModelPairs: [] }), /APA_MODEL_UNSUPPORTED/);
  assert.deepEqual(api.resolveApaConfig({ config, repoRoot, capability: 'query', supportedModelPairs: [pair] }), { query: pair, queryMode: 'explicit', queryPreferences: api.APA_QUERY_DEFAULTS });
  fs.mkdirSync(path.join(repoRoot, 'config'));
  fs.writeFileSync(path.join(repoRoot, 'config/apa.local.json'), JSON.stringify(config));
  assert.deepEqual(api.inspectApaConfig({ repoRoot, capability: 'query' }).dependencies, []);
  assert.equal(api.inspectApaConfig({ repoRoot, capability: 'query' }).ready, true);
  assert.equal(api.inspectApaConfig({ repoRoot }).ready, false);
  assert.throws(() => api.resolveApaConfig({ config: { schema_version: 'apa-local-config-1.0' }, repoRoot, capability: 'query', mainSession: { model: ' ', reasoning_effort: 'high' } }), /APA_MAIN_SESSION_INVALID/);
  // A host without a reasoning parameter saves the model alone; an unknown effort word is still rejected.
  assert.equal(api.validateApaConfig({ ...config, models: { query: { mode: 'explicit', model: 'q' } } }, { repoRoot, capability: 'query' }).valid, true);
  assert.equal(api.validateApaConfig({ ...config, models: { query: { mode: 'explicit', model: 'q', reasoning_effort: 'deep' } } }, { repoRoot, capability: 'query' }).valid, false);
});
test('CLI query inspection distinguishes configuration from live model availability', t => {
  const repoRoot = temporary(t);
  const cli = path.resolve('scripts/apa-setup.mjs');
  const run = capability => spawnSync(process.execPath, [cli, 'inspect', '--repo-root', repoRoot, '--capability', capability], { encoding: 'utf8' });
  const result = run('query');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).ready, true);
  assert.equal(JSON.parse(result.stdout).model_availability, 'not_checked');
  assert.equal(JSON.parse(run('reading').stdout).ready, false);
  assert.notEqual(run('unknown').status, 0);
});
test('blank snapshot is incomplete and inspect does not write', t => {
  const repoRoot = temporary(t);
  const snapshot = api.loadApaConfig({ repoRoot });
  assert.equal(snapshot.exists, false);
  assert.equal(api.validateApaConfig(snapshot.config, { repoRoot }).complete, false);
  assert.deepEqual(fs.readdirSync(repoRoot), []);
});
test('save, partial edit, stale operation, selected removal and all removal preserve boundaries', t => {
  const repoRoot = temporary(t);
  const blank = api.loadApaConfig({ repoRoot });
  const saved = api.applyApaConfigOperation({ repoRoot, operation: operation(blank, { action: 'patch', set: { 'paths.runs': '.tmp/runs', 'reading.source_language': 'en' } }) });
  const changed = api.applyApaConfigOperation({ repoRoot, operation: operation(saved, { action: 'patch', set: { 'reading.presentation_mode': 'writer' } }) });
  assert.equal(changed.config.paths.runs, '.tmp/runs');
  assert.throws(() => api.applyApaConfigOperation({ repoRoot, operation: operation(saved, { action: 'remove', all: true }) }), /STALE/);
  assert.equal(api.loadApaConfig({ repoRoot }).fingerprint, changed.fingerprint);
  const removed = api.applyApaConfigOperation({ repoRoot, operation: operation(changed, { action: 'remove', remove: ['reading.source_language'] }) });
  assert.equal(removed.config.reading.presentation_mode, 'writer');
  const cleared = api.applyApaConfigOperation({ repoRoot, operation: operation(removed, { action: 'remove', all: true }) });
  assert.deepEqual(cleared.config, { schema_version: 'apa-local-config-1.0' });
  assert.deepEqual(fs.readdirSync(path.join(repoRoot, 'config')), ['apa.local.json']);
});
test('export and explicit import roundtrip only answers', t => {
  const repoRoot = temporary(t);
  const exported = api.exportApaConfig({ schema_version: 'apa-local-config-1.0', reading: { source_language: 'zh-CN' } });
  assert.deepEqual(Object.keys(exported), ['schema_version', 'answers']);
  const snapshot = api.loadApaConfig({ repoRoot });
  const imported = api.applyApaConfigOperation({ repoRoot, operation: operation(snapshot, { action: 'import', answers: exported.answers }) });
  assert.deepEqual(imported.config, exported.answers);
});
test('invalid types, unknown fields and repository escape paths cannot be saved', t => {
  const repoRoot = temporary(t);
  for (const set of [{ 'paths.runs': '../outside' }, { 'reading.source_language': true }, { 'parser.token': 'secret' }, { 'models.science': { mode: 'follow-main', model: 'hidden' } }]) {
    const snapshot = api.loadApaConfig({ repoRoot });
    assert.throws(() => api.applyApaConfigOperation({ repoRoot, operation: operation(snapshot, { action: 'patch', set }) }), /INVALID/);
    assert.equal(api.loadApaConfig({ repoRoot }).exists, false);
  }
});
test('resolver uses only explicit answers and enabled skill files', t => {
  const repoRoot = temporary(t);
  const skill = path.join(repoRoot, 'guide.md');
  fs.writeFileSync(skill, 'chosen guidance');
  const config = { schema_version: 'apa-local-config-1.0', models: { science: { mode: 'explicit', model: 'science-model', reasoning_effort: 'medium' }, roles: Object.fromEntries(api.APA_CONFIG_ROLES.map(role => [role, { mode: 'follow-main' }])) }, paths: { runs: 'runs', parse: 'parse', candidates: 'candidates' }, parser: { runtime_home: repoRoot }, reading: { source_language: 'en', presentation_mode: 'writer' }, writing_skills: Object.fromEntries(api.APA_WRITING_SKILLS.map(key => [key, { enabled: key === 'humanizer', path: key === 'humanizer' ? skill : 'nonexistent' }])) };
  const resolved = api.resolveApaConfig({ config, repoRoot, mainSession: { model: 'main-model', reasoning_effort: 'high' } });
  assert.equal(resolved.roles.evidence.model, 'science-model');
  assert.equal(resolved.roles['english-writer'].model, 'main-model');
  assert.deepEqual(Object.keys(resolved.writingSkills), ['humanizer']);
  assert.equal(resolved.writingSkills.humanizer.content, 'chosen guidance');
  assert.equal(resolved.paths.runs, path.join(repoRoot, 'runs'));
  assert.throws(() => api.resolveApaConfig({ config, repoRoot, mainSession: { model: 'main-model', reasoning_effort: 'high' }, supportedModelPairs: [] }), /UNSUPPORTED/);
  config.writing_skills['nature-writing'] = { enabled: true, path: skill };
  assert.throws(() => api.resolveApaConfig({ config, repoRoot }), /INCOMPLETE/);
});
test('translation model is required for new reading configs and resolves like other roles', t => {
  const repoRoot = temporary(t);
  const choice = { mode: 'explicit', model: 'sonnet', reasoning_effort: 'high' };
  const roles = Object.fromEntries(api.APA_CONFIG_ROLES.filter(role => role !== 'translation').map(role => [role, { mode: 'follow-main' }]));
  const config = { schema_version: 'apa-local-config-1.0', models: { science: { mode: 'follow-main' }, roles }, paths: { runs: 'runs', parse: 'parse', candidates: 'candidates' }, parser: { runtime_home: repoRoot }, reading: { source_language: 'en', presentation_mode: 'writer' }, writing_skills: Object.fromEntries(api.APA_WRITING_SKILLS.map(key => [key, { enabled: false }])) };
  const validation = api.validateApaConfig(config, { repoRoot });
  assert.equal(validation.valid, true);
  assert.equal(validation.complete, false);
  assert.deepEqual(validation.missing, ['models.roles.translation']);
  config.models.roles.translation = choice;
  assert.equal(api.validateApaConfig(config, { repoRoot }).complete, true);
  const resolved = api.resolveApaConfig({ config, repoRoot, mainSession: { model: 'main-model', reasoning_effort: 'high' } });
  assert.deepEqual(resolved.roles.translation, { model: 'sonnet', reasoning_effort: 'high' });
});
test('CLI inspect/apply/export and malformed input keep installation separate', t => {
  const repoRoot = temporary(t);
  const cli = path.resolve('scripts/apa-setup.mjs');
  const run = (args, input) => spawnSync(process.execPath, [cli, ...args, '--repo-root', repoRoot], { encoding: 'utf8', input });
  const inspected = run(['inspect']);
  assert.equal(inspected.status, 0, inspected.stderr);
  const snapshot = JSON.parse(inspected.stdout);
  const applied = run(['apply'], JSON.stringify(operation(snapshot, { action: 'patch', set: { 'reading.source_language': 'en' } })));
  assert.equal(applied.status, 0, applied.stderr);
  const before = fs.readFileSync(path.join(repoRoot, 'config/apa.local.json'), 'utf8');
  assert.notEqual(run(['apply'], '{broken').status, 0);
  assert.equal(fs.readFileSync(path.join(repoRoot, 'config/apa.local.json'), 'utf8'), before);
  const exported = run(['export']);
  assert.equal(JSON.parse(exported.stdout).answers.reading.source_language, 'en');
  assert.deepEqual(fs.readdirSync(repoRoot), ['config']);
  const escaped = run(['page', '--output', path.join(repoRoot, 'outside.html')]);
  assert.notEqual(escaped.status, 0);
  assert.equal(fs.existsSync(path.join(repoRoot, 'outside.html')), false);
  const page = run(['page']);
  assert.equal(page.status, 0, page.stderr);
  const pagePath = JSON.parse(page.stdout).output;
  assert.equal(pagePath, path.join(repoRoot, '.tmp/apa-setup/index.html'));
  assert.match(fs.readFileSync(pagePath, 'utf8'), /apa-setup-data/);
});
test('CLI export creates owner parent and refuses to replace an existing export', t => {
  const repoRoot = temporary(t);
  const output = path.join(repoRoot, 'config/backups/example-owner/export.json');
  const cli = path.resolve('scripts/apa-setup.mjs');
  const run = () => spawnSync(process.execPath, [cli, 'export', '--repo-root', repoRoot, '--output', output], { encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).output, output);
  const bytes = fs.readFileSync(output);
  assert.equal(JSON.parse(bytes).schema_version, 'apa-config-export-1.0');
  const refused = run();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /APA_SETUP_EXPORT_EXISTS/);
  assert.ok(refused.stderr.includes(output));
  assert.deepEqual(fs.readFileSync(output), bytes);
});
test('CLI export replaces an existing export only with --overwrite', t => {
  const repoRoot = temporary(t);
  const output = path.join(repoRoot, 'config/backups/example-owner/export.json');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, 'old');
  const cli = path.resolve('scripts/apa-setup.mjs');
  const replaced = spawnSync(process.execPath, [cli, 'export', '--repo-root', repoRoot, '--output', output, '--overwrite'], { encoding: 'utf8' });
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.deepEqual(JSON.parse(replaced.stdout), { output, replaced: true });
  assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).schema_version, 'apa-config-export-1.0');
  for (const args of [['export', '--overwrite'], ['inspect', '--overwrite'], ['export', '--output', output, '--overwrite', '--overwrite']]) {
    assert.notEqual(spawnSync(process.execPath, [cli, ...args, '--repo-root', repoRoot], { encoding: 'utf8' }).status, 0, args.join(' '));
  }
});

test('inspection reports missing existing runtime dependencies without probing network or installing', t => {
  const repoRoot = temporary(t);
  const snapshot = api.loadApaConfig({ repoRoot });
  api.applyApaConfigOperation({ repoRoot, operation: operation(snapshot, { action: 'patch', set: { 'parser.runtime_home': 'runtime' } }) });
  const result = api.inspectApaConfig({ repoRoot });
  assert.deepEqual(result.dependencies.map(item => item.key), ['parser.runtime_home', 'parser.python', 'parser.config_path']);
  assert.ok(result.dependencies.every(item => item.status === 'missing'));
  assert.equal(result.ready, false);
  assert.deepEqual(fs.readdirSync(repoRoot), ['config']);
});
test('import replaces a model choice while preserving other personal answers', t => {
  const repoRoot = temporary(t);
  let snapshot = api.loadApaConfig({ repoRoot });
  snapshot = api.applyApaConfigOperation({ repoRoot, operation: operation(snapshot, { action: 'patch', set: { 'models.science': { mode: 'explicit', model: 'selected-model', reasoning_effort: 'medium' }, 'reading.source_language': 'en' } }) });
  const imported = api.applyApaConfigOperation({ repoRoot, operation: operation(snapshot, { action: 'import', answers: { schema_version: 'apa-local-config-1.0', models: { science: { mode: 'follow-main' } } } }) });
  assert.deepEqual(imported.config.models.science, { mode: 'follow-main' });
  assert.equal(imported.config.reading.source_language, 'en');
});
