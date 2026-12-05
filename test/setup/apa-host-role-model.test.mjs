import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHostRoleModelDispatchArguments, inspectHostRoleModelRoutes, observeHostRoleModel, resolveHostRoleModelRoute, validHostRoleModelRoute } from '../../scripts/lib/apa-host-role-model.mjs';

const host = (dispatch = {}) => ({
  name: 'fixture-host', dispatch: { tool: 'fixture.spawn', model_argument: 'model', effort_argument: null, task_name_argument: 'task', instruction_argument: 'prompt', fresh_context: { argument: 'independent', value: true }, result_handle: { source: 'text', pattern: 'Task ID: (\\S+)' }, ...dispatch },
});
const route = (overrides = {}) => ({
  provider: 'fixture-provider', model: 'reader', reasoning_effort: 'high',
  proof: { source: 'tool-enumeration', reference: 'published task parameters', revision: 'fixture-1' },
  service: { reference: 'connected provider catalog', credential: 'host-login' },
  arguments: { provider: 'fixture-provider', model: 'reader', effort: 'high' }, ...overrides,
});
const profile = (host, routes, required_arguments) => ({
  host: host.name, dispatch: structuredClone(host.dispatch), role_model_routes: routes,
  tool_requirements: { dispatch: { tool: host.dispatch.tool, reference: 'tool schema', required_arguments } },
});

test('host route transmits the provider, model and effort as separate tool arguments', () => {
  const savedHost = host({ effort_argument: 'effort' });
  const candidate = route();
  const observed = profile(savedHost, [candidate], ['provider', 'model', 'effort', 'prompt', 'independent']);
  const result = resolveHostRoleModelRoute(observed, savedHost, candidate, { taskName: 'evidence', message: 'instruction.md' });
  assert.equal(result.status, 'conditional');
  assert.deepEqual(result.arguments, { task: 'evidence', prompt: 'instruction.md', independent: true, provider: 'fixture-provider', model: 'reader', effort: 'high' });
  assert.deepEqual(result.route, { ...candidate, host: savedHost.name, tool: savedHost.dispatch.tool });
  candidate.arguments.model = 'changed-catalog';
  assert.equal(result.route.arguments.model, 'reader');
});

test('host without enumeration uses the registered composite variant and shows one effort selection', () => {
  const savedHost = host();
  const candidate = route({ proof: { source: 'registered-mapping', reference: 'registered agent model mapping', revision: 'fixture-2' },
    arguments: { model: 'fixture-provider/reader#high' }, result_model: { source: 'host-execution-metadata', reference: 'fixture.spawn receipt metadata field', path: ['receipt', 'model'], value: 'fixture-provider/reader#high' } });
  const observed = profile(savedHost, [candidate], ['model', 'prompt']);
  const result = resolveHostRoleModelRoute(observed, savedHost, candidate);
  assert.equal(result.status, 'conditional');
  assert.equal(result.arguments.model, 'fixture-provider/reader#high');
  assert.equal('effort' in result.arguments, false);
  assert.deepEqual(inspectHostRoleModelRoutes(observed, savedHost), [{ provider: candidate.provider, model: candidate.model, reasoning_effort: 'high', status: 'conditional', code: null, reason: result.reason }]);
  assert.deepEqual(observeHostRoleModel(result.route, { receipt: { model: 'fixture-provider/reader#high' } }), { status: 'verified', observed_model: 'fixture-provider/reader#high' });
  assert.deepEqual(observeHostRoleModel(result.route, { model: 'fixture-provider/reader#high' }), { status: 'unknown', observed_model: null });
  assert.deepEqual(observeHostRoleModel(result.route, { receipt: { model: 'fixture-provider/wrong' } }), { status: 'conflict', observed_model: 'fixture-provider/wrong' });
});

test('only execution metadata identifies the actual model even if an echo or a role output contains the selected value', () => {
  const savedHost = host();
  const model = 'fixture-provider/reader#high';
  const unknown = { status: 'unknown', observed_model: null };
  const mapped = (path, proof = { source: 'host-execution-metadata', reference: 'documented fixture receipt field' }) => {
    const candidate = route({ result_model: { ...proof, path, value: model } });
    return resolveHostRoleModelRoute(profile(savedHost, [candidate], ['model']), savedHost, candidate).route;
  };
  const raw = {
    tool_call: { arguments: { model } }, request: { model }, configuration: { model },
    output: { model }, role: { result: { model } }, role_result: { model }, receipt: { model, source: 'configuration_echo' },
  };
  for (const path of [['tool_call', 'arguments', 'model'], ['request', 'model'], ['configuration', 'model'],
    ['output', 'model'], ['role', 'result', 'model'], ['role_result', 'model'], ['receipt', 'model']]) {
    assert.deepEqual(observeHostRoleModel(mapped(path), raw), unknown, path.join('.'));
  }
  assert.deepEqual(observeHostRoleModel(mapped(['model'], {}), { model }), unknown);
  assert.deepEqual(observeHostRoleModel(mapped(['model']), { model, origin: 'role-self-report' }), unknown);
  assert.deepEqual(observeHostRoleModel(mapped(['model']), { model, kind: 'host-execution' }), { status: 'verified', observed_model: model });
  assert.equal(validHostRoleModelRoute(route({ result_model: { source: 'host-execution-metadata', path: ['model'], value: model } })), false);
});

test('registered subagent selection works without a dedicated model parameter and inherited dispatch alone is refused', () => {
  const savedHost = host({ model_argument: null, fixed_arguments: { subagent_type: 'general', loader: 'default' } });
  const candidate = route({ proof: { source: 'registered-mapping', reference: 'agents.apa-evidence', revision: 'fixture-3', selector_argument: 'subagent_type' }, arguments: { subagent_type: 'apa-evidence' } });
  const observed = profile(savedHost, [candidate], ['subagent_type', 'prompt']);
  const native = resolveHostRoleModelRoute(observed, savedHost, candidate);
  assert.equal(native.arguments.subagent_type, 'apa-evidence');
  assert.equal(native.arguments.loader, 'default');
  assert.equal(savedHost.dispatch.fixed_arguments.subagent_type, 'general');
  assert.equal(resolveHostRoleModelRoute({ ...observed, role_model_routes: [] }, savedHost, candidate).code, 'APA_HOST_ROLE_MODEL_INHERITS_MAIN');
  assert.equal(resolveHostRoleModelRoute({ ...observed, role_model_routes: [route()] }, savedHost, candidate).code, 'APA_HOST_ROLE_MODEL_INHERITS_MAIN');
  const unrelated = { ...candidate, arguments: { ...candidate.arguments, loader: 'changed' } };
  assert.equal(resolveHostRoleModelRoute(profile(savedHost, [unrelated], ['subagent_type']), savedHost, unrelated).code, 'APA_HOST_ROLE_MODEL_ARGUMENTS_INVALID');
});

test('missing mapping, mandatory parameters, verified host changes and service credentials are reported separately', () => {
  const savedHost = host();
  const candidate = route();
  const observed = profile(savedHost, [candidate], ['provider', 'model', 'workspace']);
  assert.equal(resolveHostRoleModelRoute(observed, savedHost, { ...candidate, model: 'absent' }).code, 'APA_HOST_ROLE_MODEL_MAPPING_MISSING');
  assert.deepEqual(resolveHostRoleModelRoute(observed, savedHost, candidate).missing_arguments, ['workspace']);
  assert.equal(resolveHostRoleModelRoute(observed, host({ instruction_argument: 'changed' }), candidate).code, 'APA_HOST_ROLE_MODEL_HOST_MISMATCH');
  const noHandle = host();
  delete noHandle.dispatch.result_handle;
  assert.equal(resolveHostRoleModelRoute(profile(noHandle, [candidate], ['model']), noHandle, candidate).code, 'APA_HOST_ROLE_MODEL_HANDLE_MAPPING_MISSING');
  const privateRoute = route({ service: { reference: 'APA only', credential: 'apa-only', credential_reference: 'PRIVATE_PROVIDER_KEY' } });
  const blocked = resolveHostRoleModelRoute(profile(savedHost, [privateRoute], ['model']), savedHost, privateRoute);
  assert.equal(blocked.code, 'APA_HOST_ROLE_MODEL_CREDENTIAL_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(blocked), /PRIVATE_PROVIDER_KEY/);
  assert.equal(validHostRoleModelRoute(route({ arguments: { api_key: 'some-value' } })), false);
  assert.equal(validHostRoleModelRoute(route({ arguments: { model: 'oc_sk_placeholder' } })), false);
  const collision = route({ arguments: { model: 'reader', prompt: 'wrong' } });
  assert.equal(resolveHostRoleModelRoute(profile(savedHost, [collision], ['prompt']), savedHost, collision).code, 'APA_HOST_ROLE_MODEL_ARGUMENTS_INVALID');
  const lacksSelection = route({ arguments: { workspace: 'workspace' } });
  assert.equal(resolveHostRoleModelRoute(profile(savedHost, [lacksSelection], ['workspace']), savedHost, lacksSelection).code, 'APA_HOST_ROLE_MODEL_SELECTION_MISSING');
});

test('projected dispatch includes hard constraints only with a task-lifetime mapping', () => {
  const savedHost = host();
  const candidate = route();
  const limits = { max_requests: 2, max_tokens: 500 };
  assert.equal(resolveHostRoleModelRoute(profile(savedHost, [candidate], ['model']), savedHost, candidate, { limits }).code, 'APA_HOST_ROLE_MODEL_LIMITS_UNSUPPORTED');
  candidate.limits = { scope: 'task-lifetime', requests_argument: 'requests', tokens_argument: 'output_tokens', reference: 'bounded tool schema' };
  const result = resolveHostRoleModelRoute(profile(savedHost, [candidate], ['model', 'requests', 'output_tokens']), savedHost, candidate, { limits });
  assert.equal(result.arguments.requests, 2);
  assert.equal(result.arguments.output_tokens, 500);
  const unboundedArgs = buildHostRoleModelDispatchArguments(savedHost.dispatch, { taskName: 'test', message: 'test', route: result.route });
  assert.equal('requests' in unboundedArgs, false);
  delete candidate.limits.tokens_argument;
  const partial = profile(savedHost, [candidate], ['model', 'requests']);
  assert.equal(resolveHostRoleModelRoute(partial, savedHost, candidate, { limits: { max_requests: 2 } }).arguments.requests, 2);
  assert.equal(resolveHostRoleModelRoute(partial, savedHost, candidate, { limits }).missing_limit, 'max_tokens');
});
