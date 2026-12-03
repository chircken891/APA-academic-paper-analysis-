import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateReadingPreflight } from '../../scripts/lib/reading-preflight.mjs';
import { checkPageGate } from '../../scripts/lib/apa-setup-issues.mjs';

const dispatch = { tool: 'Agent', model_argument: 'model', effort_argument: 'effort', instruction_argument: 'prompt', task_name_argument: null, fresh_context: { argument: 'fork', value: 'none' } };
const profile = { host: 'host', dispatch, sources: { dispatch: 'tool-schema', models: 'tool-schema' }, models: [{ model: 'm', reasoning_efforts: ['high'] }], session: { model: 'm', reasoning_effort: 'high' } };
const inspection = { config: { host: { name: 'host', dispatch }, models: { science: { mode: 'explicit', model: 'm', reasoning_effort: 'high' } } }, validation: { complete: true }, dependencies: [], host_check: { host: 'match', issues: [] }, ready: true };
const evidence = { current_host: { name: 'host', reference: 'current session' }, dispatch: { tool: 'Agent', source: 'tool-schema', reference: 'schema' }, fresh_context: { source: 'tool-schema', reference: 'schema', argument: 'fork', value: 'none' }, file_read: { status: 'pass', reference: 'read' }, control_write: { status: 'pass', reference: 'write and read back' }, input: { status: 'pass', reference: 'pdf' } };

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
