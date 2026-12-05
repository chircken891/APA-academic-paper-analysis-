import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { evaluateReadingPreflight, hostApiPathsCovered } from '../../scripts/lib/reading-preflight.mjs';
import { checkPageGate } from '../../scripts/lib/apa-setup-issues.mjs';

const dispatch = { tool: 'Agent', model_argument: 'model', effort_argument: 'effort', instruction_argument: 'prompt', task_name_argument: null, fresh_context: { argument: 'fork', value: 'none' } };
const profile = { host: 'host', dispatch, sources: { dispatch: 'tool-schema', models: 'tool-schema' }, models: [{ model: 'm', reasoning_efforts: ['high'] }], session: { model: 'm', reasoning_effort: 'high' } };
const inspection = { config: { host: { name: 'host', dispatch }, models: { science: { mode: 'explicit', model: 'm', reasoning_effort: 'high' } } }, validation: { complete: true }, dependencies: [], host_check: { host: 'match', issues: [] }, ready: true };
const evidence = { current_host: { name: 'host', reference: 'current session' }, dispatch: { tool: 'Agent', source: 'tool-schema', reference: 'schema' }, fresh_context: { source: 'tool-schema', reference: 'schema', argument: 'fork', value: 'none' }, file_read: { status: 'pass', reference: 'read' }, control_write: { status: 'pass', reference: 'write and read back' }, input: { status: 'pass', reference: 'pdf' } };

test('host API preflight binds permissions and role tools to the selected native route', () => {
  const saved = structuredClone(inspection);
  saved.config.host.dispatch.result_handle = { source: 'text', pattern: 'task=(.+)' };
  const choice = { mode: 'host-api', provider: 'catalog', model: 'reader' };
  saved.config.models = { roles: { translation: choice, 'chinese-writer': choice } };
  const candidate = { provider: 'catalog', model: 'reader', arguments: { model: 'catalog/reader' },
    proof: { source: 'registered-mapping', reference: 'installed mapping', revision: 'fixture-1' },
    service: { reference: 'connected catalog', credential: 'host-login' } };
  const hostProfile = { ...profile, dispatch: saved.config.host.dispatch, models: [], role_model_routes: [candidate],
    tool_requirements: { dispatch: { tool: 'Agent', reference: 'tool declaration', required_arguments: ['model', 'prompt', 'fork'] } } };
  const frozen = { model: 'reader', host_api: { ...structuredClone(candidate), host: 'host', tool: 'Agent' } };
  const facilities = { provider: 'catalog', model: 'reader', status: 'pass', source: 'tool-declaration',
    reference: 'translation role tools', capabilities: ['independent_context', 'file_read', 'owned_write', 'translation_progress'] };
  const path = fileURLToPath(import.meta.url);
  const authorization = { authorization_id: 'approved', roles: ['translation'], read_paths: [path] };
  const run = { sourceLanguage: 'en', inspection: saved, hostProfile, frozenRoleModels: { translation: frozen }, hostApiReadPaths: [path],
    hostApiAuthorization: authorization, evidence: { ...evidence, host_api: { translation: facilities } } };
  const checks = evaluateReadingPreflight(run);
  assert.equal(checks.status, 'pass', checks.reasons.join('\n'));
  assert.ok(!checks.checks.some(row => row.id === 'host_api:chinese-writer'));
  const check = changes => evaluateReadingPreflight({ ...run, ...changes }).checks.find(row => row.id === 'host_api:translation');
  assert.equal(check({ hostApiAuthorization: { ...authorization, roles: ['results'] } }).status, 'blocked');
  assert.equal(check({ hostApiReadPaths: [fileURLToPath(new URL('../../package.json', import.meta.url))] }).status, 'blocked');
  assert.equal(check({ hostApiAuthorization: { ...authorization, max_requests: 2 } }).status, 'blocked');
  assert.equal(check({ evidence: { ...evidence, external_api: { translation: facilities } } }).status, 'unknown');
  assert.match(check({ evidence: { ...evidence, host_api: { translation: { ...facilities, capabilities: facilities.capabilities.slice(0, -1) } } } }).reason, /translation_progress/);
  candidate.proof.revision = 'changed';
  assert.equal(check({}).status, 'blocked');
  assert.equal(hostApiPathsCovered([fileURLToPath(new URL('.', import.meta.url))], [path]), true);
  assert.equal(hostApiPathsCovered([path], ['relative/path']), false);
});

test('preflight requires current runtime evidence independently of ready', () => {
  assert.equal(inspection.ready, true);
  assert.equal(evaluateReadingPreflight({ inspection, hostProfile: profile }).status, 'unknown');
  assert.equal(evaluateReadingPreflight({ inspection, hostProfile: profile, evidence }).status, 'pass');
  assert.equal(evaluateReadingPreflight({ inspection, hostProfile: profile, evidence: { ...evidence, current_host: { name: 'other', reference: 'current' } } }).status, 'blocked');
  assert.equal(evaluateReadingPreflight({ inspection: { ...inspection, validation: { complete: false } }, hostProfile: profile, evidence }).status, 'blocked');
  assert.equal(evaluateReadingPreflight({ inspection, hostProfile: profile, evidence: { ...evidence, control_write: undefined } }).status, 'unknown');
  assert.equal(evaluateReadingPreflight({ inspection, hostProfile: { ...profile, dispatch: null }, evidence }).status, 'blocked');
  assert.equal(evaluateReadingPreflight({ inspection, hostProfile: { ...profile, models: [{ model: 'm', reasoning_efforts: ['low'] }] }, evidence }).status, 'blocked');
  assert.equal(evaluateReadingPreflight({ inspection, hostProfile: profile, evidence: { ...evidence, input: { status: 'blocked', reference: 'unreadable' } } }).status, 'blocked');
  assert.equal(evaluateReadingPreflight({ inspection, hostProfile: profile, evidence: { ...evidence, fresh_context: { source: 'tool-schema', reference: 'schema', argument: 'fork', value: 'all' } } }).status, 'unknown');
});

test('dispatch preflight names missing arguments and keeps continuation requirements independent', () => {
  const detected = { ...profile, tool_requirements: {
    dispatch: { tool: 'Agent', required_arguments: ['prompt', 'agent'], reference: 'schema' },
    continuation: { tool: 'Follow', required_arguments: ['sessionID', 'description'], reference: 'follow-up schema' },
  } };
  const check = evaluateReadingPreflight({ inspection, hostProfile: detected, evidence });
  assert.equal(check.status, 'blocked');
  assert.deepEqual(check.checks.find(item => item.id === 'dispatch').argument_coverage.missing_arguments, ['agent']);
  const completeDispatch = { ...dispatch, fixed_arguments: { agent: 'general' } };
  const saved = { ...inspection, config: { ...inspection.config, host: { name: 'host', dispatch: completeDispatch } } };
  assert.equal(evaluateReadingPreflight({ inspection: saved, hostProfile: { ...detected, dispatch: completeDispatch }, evidence }).status, 'pass');
});

test('advanced investigation and dependency authorization do not prevent the basic page', () => {
  const issues = [{ id: 'investigate:capability:delegated_diagnostics', category: 'investigate' }, { id: 'authorize:dependency:parser.python', category: 'authorize' }];
  assert.equal(checkPageGate(issues).ok, true);
});

test('follow-main uses a supported session pair when dispatch selects models', () => {
  const follow = { ...inspection, config: { ...inspection.config, models: { science: { mode: 'follow-main' } } } };
  const hostProfile = { ...profile, sources: { ...profile.sources, session: 'system-context' }, session: { model: 'missing', reasoning_effort: 'high' } };
  assert.equal(evaluateReadingPreflight({ inspection: follow, hostProfile, evidence }).status, 'blocked');
  assert.equal(evaluateReadingPreflight({ inspection: follow, hostProfile: { ...hostProfile, session: { model: 'm', reasoning_effort: 'high' } }, evidence }).status, 'pass');
  assert.equal(evaluateReadingPreflight({ inspection: follow, hostProfile: { ...hostProfile, sources: { ...hostProfile.sources, models: 'unavailable' }, models: [] }, evidence }).status, 'unknown');
  assert.equal(evaluateReadingPreflight({ inspection: follow, hostProfile: { ...hostProfile, session: { model: 'm', reasoning_effort: 'low' } }, evidence }).status, 'blocked');
  const inheritedDispatch = { ...dispatch, model_argument: null, effort_argument: null };
  const inherited = { ...hostProfile, dispatch: inheritedDispatch, models: [] };
  assert.equal(evaluateReadingPreflight({ inspection: follow, hostProfile: inherited, evidence }).status, 'pass');
});

test('query-only host issues do not block reading', () => {
  const queryIssue = { ...inspection, host_check: { host: 'match', issues: [{ key: 'models.query', issue: 'model-not-detected' }] } };
  assert.equal(evaluateReadingPreflight({ inspection: queryIssue, hostProfile: profile, evidence }).status, 'pass');
  const readingIssue = { ...inspection, host_check: { host: 'match', issues: [{ key: 'models.science', issue: 'model-not-detected' }] } };
  assert.equal(evaluateReadingPreflight({ inspection: readingIssue, hostProfile: profile, evidence }).status, 'blocked');
});

for (const [sourceLanguage, writer, unusedWriter] of [
  ['en', 'english-writer', 'chinese-writer'],
  ['zh-CN', 'chinese-writer', 'english-writer'],
]) {
  test(`native preflight checks only the source Writer for ${sourceLanguage} papers`, () => {
    const saved = structuredClone(inspection);
    saved.config.reading = { presentation_mode: 'writer' };
    saved.config.models.roles = {
      [writer]: saved.config.models.science,
      [unusedWriter]: { mode: 'explicit', model: 'unavailable-writer', reasoning_effort: 'high' },
    };
    const check = (hostIssues = [], language = sourceLanguage) => evaluateReadingPreflight({
      inspection: { ...saved, host_check: { host: 'match', issues: hostIssues } },
      hostProfile: profile, evidence, sourceLanguage: language,
    });
    assert.equal(check().status, 'pass', 'unused Writer is absent from the host model catalog');
    assert.equal(check([], null).status, 'blocked', 'without a known source language both Writers are relevant');
    saved.config.models.roles[unusedWriter] = saved.config.models.science;
    const writerIssue = role => ({ key: `models.roles.${role}`, issue: 'model-not-detected' });
    assert.equal(check([writerIssue(unusedWriter)]).status, 'pass');
    assert.equal(check([writerIssue(writer)]).checks.find(row => row.id === 'models').status, 'blocked');
    saved.config.models.roles[writer] = { mode: 'explicit', model: 'unavailable-writer', reasoning_effort: 'high' };
    assert.equal(check().checks.find(row => row.id === 'models').status, 'blocked');
  });
}

test('native preflight requires the Editor model only in Editor mode', () => {
  const saved = structuredClone(inspection);
  saved.config.reading = { presentation_mode: 'writer' };
  saved.config.models.roles = {
    'reading-editor': { mode: 'explicit', model: 'unavailable-editor', reasoning_effort: 'high' },
  };
  const check = () => evaluateReadingPreflight({ inspection: saved, hostProfile: profile, evidence, sourceLanguage: 'en' });
  assert.equal(check().status, 'pass');
  saved.config.reading.presentation_mode = 'reading-editor';
  assert.equal(check().checks.find(row => row.id === 'models').status, 'blocked');
});

test('preflight considers API role evidence independently of the native model catalog', () => {
  const api = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoning_effort: 'max', credential_env: 'APA_TEST_GO_KEY' };
  const observed = { status: 'pass', source: 'observed', reference: 'role exercise', provider: api.provider, model: api.model, reasoning_effort: 'max', capabilities: ['independent_context', 'file_read', 'owned_write'] };
  const mixed = structuredClone(inspection);
  mixed.config.models.roles = { 'independent-verifier': api, 'chinese-writer': api };
  const check = external_api => evaluateReadingPreflight({ inspection: mixed, hostProfile: profile, evidence: { ...evidence, external_api }, sourceLanguage: 'en' });
  assert.equal(check({ 'independent-verifier': observed }).status, 'pass');
  assert.equal(check({ 'independent-verifier': { ...observed, reasoning_effort: 'high' } }).status, 'unknown');
  assert.equal(check({ 'independent-verifier': { ...observed, source: 'tool-declaration' } }).status, 'unknown');
  assert.ok(!check({}).checks.some(row => row.id === 'external_api:chinese-writer'));
  mixed.config.models.overrides = { results: api };
  mixed.config.models.roles.translation = api;
  const roleCheck = (role, evidence) => check(evidence).checks.find(row => row.id === `external_api:${role}`);
  const resultEvidence = { ...observed, capabilities: [...observed.capabilities, 'visual_read', 'resource_process'] };
  assert.equal(roleCheck('results', { results: resultEvidence }).status, 'unknown');
  mixed.config.models.overrides = {
    results: { ...api, capabilities: { efforts: ['low', 'high', 'max'], reasoning_supported: true, image_input: false } }
  };
  assert.equal(roleCheck('results', { results: resultEvidence }).status, 'blocked');
  mixed.config.models.overrides.results.capabilities.image_input = true;
  assert.equal(roleCheck('results', { results: observed }).status, 'unknown');
  assert.equal(roleCheck('results', { results: resultEvidence }).status, 'pass');
  assert.equal(roleCheck('translation', { translation: observed }).status, 'unknown');
  const translationEvidence = { ...observed, capabilities: [...observed.capabilities, 'translation_progress'] };
  assert.equal(roleCheck('translation', { translation: translationEvidence }).status, 'pass');

  mixed.config.models.roles.translation = {
    mode: 'external-api', provider: 'opencode-go', model: 'mimo-v2.6-flash', credential_env: 'APA_TEST_GO_KEY',
    capabilities: { efforts: [], reasoning_supported: true }
  };
  const standard = { ...translationEvidence, model: 'mimo-v2.6-flash' };
  assert.equal(roleCheck('translation', { translation: standard }).status, 'unknown');
  delete standard.reasoning_effort;
  assert.equal(roleCheck('translation', { translation: standard }).status, 'pass');
});

test('external Evidence and Methods require image capability and observation when assigned original pages', () => {
  const choice = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoning_effort: 'max',
    credential_env: 'APA_TEST_GO_KEY', capabilities: { efforts: ['low', 'high', 'max'], reasoning_supported: true, image_input: true } };
  const observed = { status: 'pass', source: 'observed', reference: 'role exercise', provider: choice.provider, model: choice.model,
    reasoning_effort: choice.reasoning_effort, capabilities: ['independent_context', 'file_read', 'owned_write'] };
  for (const role of ['evidence', 'methods']) {
    const mixed = structuredClone(inspection);
    mixed.config.models.overrides = { [role]: structuredClone(choice) };
    const check = (evidenceItem, externalVisualRoles) => evaluateReadingPreflight({ inspection: mixed, hostProfile: profile,
      evidence: { ...evidence, external_api: { [role]: evidenceItem } }, externalVisualRoles }).checks.find(row => row.id === `external_api:${role}`);
    assert.equal(check(observed, []).status, 'pass');
    assert.match(check(observed, [role]).reason, /visual_read/);
    const visualEvidence = { ...observed, capabilities: [...observed.capabilities, 'visual_read'] };
    assert.equal(check(visualEvidence, [role]).status, 'pass');
    mixed.config.models.overrides[role].capabilities.image_input = false;
    assert.equal(check(visualEvidence, [role]).status, 'blocked');
  }
});

test('a first external role can reuse observed facilities on the same configured route', () => {
  const choice = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoning_effort: 'high',
    credential_env: 'APA_TEST_GO_KEY', capabilities: { efforts: ['low', 'high', 'max'], reasoning_supported: true, image_input: true } };
  const observed = { status: 'pass', source: 'observed', reference: 'Results receipt', provider: choice.provider,
    model: choice.model, reasoning_effort: choice.reasoning_effort,
    capabilities: ['independent_context', 'file_read', 'owned_write', 'visual_read', 'resource_process'] };
  const mixed = structuredClone(inspection);
  mixed.config.models.science = choice;
  mixed.config.models.roles = { 'english-writer': choice, 'reading-editor': choice };
  const check = (external_api, role) => evaluateReadingPreflight({ inspection: mixed, hostProfile: profile,
    evidence: { ...evidence, external_api }, sourceLanguage: 'en', externalVisualRoles: ['methods'] })
    .checks.find(row => row.id === `external_api:${role}`);

  for (const role of ['methods', 'interpretation', 'english-writer', 'reading-editor']) {
    const result = check({ results: observed }, role);
    assert.equal(result.status, 'pass', role);
    assert.equal(result.evidence_role, 'results', role);
    assert.equal(result.reference, 'Results receipt', role);
  }
  assert.equal(check({ results: { ...observed, capabilities: observed.capabilities.filter(item => item !== 'visual_read') } }, 'methods').status, 'unknown');
  assert.equal(check({ results: { ...observed, source: 'tool-declaration' } }, 'methods').status, 'unknown');
  assert.equal(check({ results: observed, methods: { status: 'blocked' } }, 'methods').status, 'blocked');
  mixed.config.models.overrides = { methods: { ...choice, credential_env: 'APA_OTHER_GO_KEY' } };
  assert.equal(check({ results: observed }, 'methods').status, 'unknown');
  mixed.config.models.overrides.methods = { ...choice, reasoning_effort: 'max' };
  assert.equal(check({ results: observed }, 'methods').status, 'unknown');
  mixed.config.models.overrides.methods = { ...choice, capabilities: { ...choice.capabilities, image_input: false } };
  assert.equal(check({ results: observed }, 'methods').status, 'blocked');
});

test('Results resource processing and Translation progress require their own observed facilities', () => {
  const choice = { mode: 'external-api', provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoning_effort: 'high',
    credential_env: 'APA_TEST_GO_KEY', capabilities: { efforts: ['high'], reasoning_supported: true, image_input: true } };
  const observed = { status: 'pass', source: 'observed', reference: 'Methods receipt', provider: choice.provider,
    model: choice.model, reasoning_effort: choice.reasoning_effort,
    capabilities: ['independent_context', 'file_read', 'owned_write', 'visual_read', 'resource_process', 'translation_progress'] };
  const mixed = structuredClone(inspection);
  mixed.config.models.science = choice;
  mixed.config.models.roles = { translation: choice };
  const check = (external_api, role) => evaluateReadingPreflight({ inspection: mixed, hostProfile: profile,
    evidence: { ...evidence, external_api } }).checks.find(row => row.id === `external_api:${role}`);
  for (const role of ['results', 'translation']) {
    assert.equal(check({ methods: observed }, role).status, 'unknown', role);
    assert.equal(check({ [role]: observed }, role).status, 'pass', role);
  }
});
