import { isAbsolute } from 'node:path';
import { buildHostRoleModelDispatchArguments, hostRoleModelIdentifier, validFrozenHostRoleModelRoute } from './lib/apa-host-role-model.mjs';

// Project policy, not an observation of any particular run's model.
export const DEFAULT_APA_MODEL = 'gpt-6.1-sol';
export const DEFAULT_APA_REASONING_EFFORT = 'medium';
// Preserve previously authorized executors and their exact historical identities.
export const FORMAL_APA_MODELS = Object.freeze([DEFAULT_APA_MODEL, 'gpt-6-sol', 'gpt-5.6-terra']);

export const APA_ROLE_MODEL_POLICY_VERSION = 'apa-role-model-policy-1.0';
export const APA_MAIN_SESSION_ROLES = Object.freeze(['english-writer', 'chinese-writer', 'translation', 'reading-editor', 'bilingual-verifier', 'independent-verifier', 'source-check', 'scientific-audit', 'post-render-verifier']);
export const APA_VERIFIER_ROLES = Object.freeze(APA_MAIN_SESSION_ROLES.filter(role => !role.endsWith('-writer') && role !== 'translation' && role !== 'reading-editor'));
const executionRoles = new Set(['evidence', 'methods', 'results', 'interpretation', 'comparison', 'integration', 'scientific-reading', 'ledger', 'quantity', 'mapping']);
const validMainSession = value => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === 2 && typeof value.model === 'string' && /^gpt-[a-zA-Z0-9.-]+$/.test(value.model)
  && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value.reasoning_effort);

export const APA_CONFIGURED_MODEL_POLICY_VERSION = 'apa-configured-role-model-policy-1.0';
export const APA_SCIENCE_ROLES = Object.freeze(['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration']);
export const APA_CONFIGURED_ROLES = Object.freeze([...APA_SCIENCE_ROLES, 'english-writer', 'chinese-writer', 'translation', 'reading-editor', 'independent-verifier']);
export const OPENCODE_GO_BACKEND = 'opencode-go';
export const OPENCODE_GO_ACTION = 'apa.opencode-go.execute';
export const OPENCODE_GO_ENDPOINT = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
export const OPENCODE_GO_EXECUTION_VERSION = 'opencode-go-role-1.0';
const openCodeGoModelId = /^[A-Za-z0-9][A-Za-z0-9.-]{0,95}$/;
const openCodeGoEffortId = /^[a-z][a-z0-9-]{0,31}$/;
const legacyOpenCodeGoCapability = Object.freeze({ efforts: Object.freeze(['high', 'max']), reasoning_supported: true });
const record = value => !!value && typeof value === 'object' && !Array.isArray(value);

/** Return the frozen service declaration for a validated route, including legacy Flash selections. */
export function openCodeGoRoleCapability(value) {
  const api = value?.external_api;
  if (!record(value) || !record(api) || typeof value.model !== 'string' || !openCodeGoModelId.test(value.model)
    || Object.keys(value).some(key => !['model', 'reasoning_effort', 'external_api'].includes(key))
    || Object.keys(api).some(key => !['provider', 'credential_env', 'capabilities'].includes(key))
    || api.provider !== OPENCODE_GO_BACKEND || typeof api.credential_env !== 'string'
    || !/^(?!oc_sk_)[a-z_][a-z0-9_]{0,127}$/i.test(api.credential_env)) return undefined;
  const capability = Object.hasOwn(api, 'capabilities')
    ? api.capabilities
    : value.model === 'deepseek-v4.1-flash' && legacyOpenCodeGoCapability;
  if (!record(capability)
    || Object.keys(capability).some(key => !['efforts', 'reasoning_supported', 'image_input'].includes(key))
    || !Array.isArray(capability.efforts) || new Set(capability.efforts).size !== capability.efforts.length
    || capability.efforts.some(effort => typeof effort !== 'string' || !openCodeGoEffortId.test(effort))
    || typeof capability.reasoning_supported !== 'boolean'
    || Object.hasOwn(capability, 'image_input') && typeof capability.image_input !== 'boolean') return undefined;
  const matches = capability.efforts.length
    ? capability.reasoning_supported && capability.efforts.includes(value.reasoning_effort)
    : value.reasoning_effort === undefined;
  return matches ? capability : undefined;
}
// A configured model may omit reasoning_effort when its host has no such parameter.
const validConfiguredModelPair = value => !!(value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => key === 'model' || key === 'reasoning_effort') && typeof value.model === 'string' && value.model.trim()
  && (!Object.hasOwn(value, 'reasoning_effort') || ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value.reasoning_effort)));
const validRoleModel = value => {
  if (validConfiguredModelPair(value) || !!openCodeGoRoleCapability(value)) return true;
  if (!record(value)) return false;
  if (Object.hasOwn(value, 'inactive_host_api')) {
    const { inactive_host_api, ...model } = value;
    return Object.keys(model).every(key => ['model', 'reasoning_effort'].includes(key))
      && hostRoleModelIdentifier(model.model)
      && (model.reasoning_effort === undefined || typeof model.reasoning_effort === 'string' && openCodeGoEffortId.test(model.reasoning_effort))
      && record(inactive_host_api) && Object.keys(inactive_host_api).length === 1
      && hostRoleModelIdentifier(inactive_host_api.provider);
  }
  if (!validFrozenHostRoleModelRoute(value.host_api)) return false;
  return Object.keys(value).every(key => ['model', 'reasoning_effort', 'host_api'].includes(key))
    && value.model === value.host_api.model && value.reasoning_effort === value.host_api.reasoning_effort;
};

export const validExternalApiBudget = value => value && typeof value === 'object'
  && Object.keys(value).sort().join() === 'authorization_id,max_requests,max_tasks,max_tokens,roles'
  && typeof value.authorization_id === 'string' && !!value.authorization_id.trim()
  && Array.isArray(value.roles) && value.roles.length > 0 && new Set(value.roles).size === value.roles.length
  && value.roles.every(role => APA_CONFIGURED_ROLES.includes(role))
  && Number.isSafeInteger(value.max_tasks) && value.max_tasks >= value.roles.length
  && Number.isSafeInteger(value.max_requests) && value.max_requests > 0 && value.max_requests <= 12
  && Number.isSafeInteger(value.max_tokens) && value.max_tokens > 0 && value.max_tokens <= 16384;

export const validHostApiAuthorization = value => record(value)
  && Object.keys(value).every(key => ['authorization_id', 'roles', 'read_paths', 'max_requests', 'max_tokens'].includes(key))
  && typeof value.authorization_id === 'string' && Boolean(value.authorization_id.trim())
  && Array.isArray(value.roles) && value.roles.length > 0 && new Set(value.roles).size === value.roles.length
  && value.roles.every(role => APA_CONFIGURED_ROLES.includes(role))
  && Array.isArray(value.read_paths) && value.read_paths.length > 0 && new Set(value.read_paths).size === value.read_paths.length
  && value.read_paths.every(path => typeof path === 'string' && isAbsolute(path) && !path.includes('\0'))
  && ['max_requests', 'max_tokens'].every(key => !Object.hasOwn(value, key) || Number.isSafeInteger(value[key]) && value[key] > 0);

export function hostApiDispatchLimits(authorization) {
  const { max_requests, max_tokens } = authorization ?? {};
  return max_requests === undefined && max_tokens === undefined ? undefined
    : { ...(max_requests === undefined ? {} : { max_requests }), ...(max_tokens === undefined ? {} : { max_tokens }) };
}

export function configuredHostApiAuthorization(binding, role, model, host = binding.host) {
  if (!model.host_api) return undefined;
  const approval = binding.configured_setup?.host_api_authorization;
  if (!validHostApiAuthorization(approval) || !approval.roles.includes(role)
    || host?.name !== model.host_api.host || host.dispatch.tool !== model.host_api.tool) {
    throw new Error('HOST_ROLE_API_AUTHORIZATION_INVALID');
  }
  return approval;
}

/** The Codex collaboration call shape; runs without a saved host keep their original arguments. */
export const CODEX_HOST_DISPATCH = Object.freeze({ tool: 'collaboration.spawn_agent', model_argument: 'model', effort_argument: 'reasoning_effort',
  instruction_argument: 'message', task_name_argument: 'task_name', fresh_context: Object.freeze({ argument: 'fork_turns', value: 'none' }) });
const dispatchKeys = ['tool', 'model_argument', 'effort_argument', 'instruction_argument', 'task_name_argument', 'fresh_context'];
const optionalDispatchKeys = ['result_handle', 'fixed_arguments'];
const named = value => typeof value === 'string' && value.trim().length > 0;
const safeArgumentName = value => named(value) && !['__proto__', 'constructor', 'prototype'].includes(value);
const dynamicDispatchArguments = dispatch => [dispatch.model_argument, dispatch.effort_argument, dispatch.instruction_argument,
  dispatch.task_name_argument, dispatch.fresh_context?.argument].filter(value => value !== null && value !== undefined);
const validFixedArgument = value => typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);

export function conflictingHostFixedArguments(dispatch) {
  const dynamic = dynamicDispatchArguments(dispatch);
  return Object.keys(dispatch.fixed_arguments ?? {}).filter(key => dynamic.includes(key));
}

/** Compare generated arguments with the required keys recorded from the host tool definition. */
export function checkHostToolArguments(requirements, tool, args) {
  if (requirements === undefined) return { status: 'unknown', reason: '宿主档案未记录工具的必填参数' };
  if (!requirements || ![requirements.tool, requirements.reference].every(named)
    || !Array.isArray(requirements.required_arguments) || !requirements.required_arguments.every(safeArgumentName)) {
    return { status: 'blocked', reason: '宿主工具的必填参数证据格式无效' };
  }
  if (requirements.tool !== tool) {
    return { status: 'blocked', reason: `必填参数证据对应 ${requirements.tool}，调用声明对应 ${tool ?? '未指定工具'}` };
  }
  const missing = requirements.required_arguments.filter(key => !Object.hasOwn(args, key) || args[key] === undefined);
  if (missing.length) return { status: 'blocked', reason: `缺少必填参数 ${missing.join('、')}`, missing_arguments: missing };
  return { status: 'pass', reason: '生成的参数包含工具定义中的全部必填项' };
}

// Optional: where the host's own task handle appears in a dispatch result. Profiles saved without it keep their original shape.
const validResultHandle = handle => {
  if (!handle || typeof handle !== 'object' || Array.isArray(handle) || Object.keys(handle).sort().join() !== 'pattern,source' || handle.source !== 'text' || !named(handle.pattern)) return false;
  try { new RegExp(handle.pattern); } catch { return false; }
  return true;
};
export function validHostDispatch(dispatch) {
  if (!dispatch || typeof dispatch !== 'object' || Array.isArray(dispatch)) return false;
  if (dispatchKeys.some(key => !Object.hasOwn(dispatch, key))
    || Object.keys(dispatch).some(key => !dispatchKeys.includes(key) && !optionalDispatchKeys.includes(key))
    || Object.hasOwn(dispatch, 'result_handle') && !validResultHandle(dispatch.result_handle)) return false;
  if (![dispatch.tool, dispatch.instruction_argument].every(named)
    || ![dispatch.model_argument, dispatch.effort_argument, dispatch.task_name_argument].every(value => value === null || named(value))) return false;
  // A tool that cannot choose the model runs the child on the main session's route, effort included.
  if (dispatch.model_argument === null && dispatch.effort_argument !== null) return false;
  const fresh = dispatch.fresh_context;
  if (fresh !== null && (!fresh || typeof fresh !== 'object' || Array.isArray(fresh) || Object.keys(fresh).sort().join() !== 'argument,value' || !named(fresh.argument))) return false;
  if (Object.hasOwn(dispatch, 'fixed_arguments')) {
    const fixed = dispatch.fixed_arguments;
    if (!fixed || typeof fixed !== 'object' || Array.isArray(fixed) || !Object.keys(fixed).length
      || Object.entries(fixed).some(([key, value]) => !safeArgumentName(key) || !validFixedArgument(value))
      || conflictingHostFixedArguments(dispatch).length) return false;
  }
  const used = dynamicDispatchArguments(dispatch);
  return new Set(used).size === used.length;
}

/** The host task handle declared by dispatch.result_handle (first capture group), or null; nothing is inferred when undeclared or absent. */
export function extractHostTaskHandle(rawResultText, dispatch) {
  const handle = dispatch?.result_handle;
  if (typeof rawResultText !== 'string' || !validResultHandle(handle)) return null;
  const value = new RegExp(handle.pattern).exec(rawResultText)?.[1];
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * Arguments for one fresh role call on the saved host; an effort the host cannot carry is refused, never dropped.
 * Without a model argument the child inherits the main session, so only follow-main roles reach here (checked at setup and run start).
 */
export function buildHostDispatchArguments(dispatch, { taskName, message, model, hostApiAuthorization }) {
  if (model?.external_api) throw new Error('APA_EXTERNAL_API_ROUTE_REQUIRED');
  if (model?.host_api) return buildHostRoleModelDispatchArguments(dispatch, { taskName, message, route: model.host_api,
    limits: hostApiDispatchLimits(hostApiAuthorization) });
  if (!validHostDispatch(dispatch)) {
    const conflicts = dispatch?.fixed_arguments && conflictingHostFixedArguments(dispatch);
    throw new Error(conflicts?.length ? `APA_HOST_DISPATCH_INVALID: fixed_arguments conflict: ${conflicts.join(', ')}` : 'APA_HOST_DISPATCH_INVALID');
  }
  if (dispatch.model_argument && model.reasoning_effort !== undefined && !dispatch.effort_argument) throw new Error('APA_HOST_EFFORT_UNSUPPORTED');
  const args = Object.hasOwn(dispatch, 'fixed_arguments') ? { ...dispatch.fixed_arguments } : {};
  if (dispatch.task_name_argument) args[dispatch.task_name_argument] = taskName;
  args[dispatch.instruction_argument] = message;
  if (dispatch.model_argument) args[dispatch.model_argument] = model.model;
  if (dispatch.model_argument && model.reasoning_effort !== undefined) args[dispatch.effort_argument] = model.reasoning_effort;
  if (dispatch.fresh_context) args[dispatch.fresh_context.argument] = structuredClone(dispatch.fresh_context.value);
  return args;
}

/** One fresh delegated call: the saved host's tool and argument names, or the Codex shape when no host is saved. */
export function hostDispatchCall(host, { taskName, message, model }) {
  const dispatch = host ? host.dispatch : CODEX_HOST_DISPATCH;
  return { tool: dispatch.tool, arguments: buildHostDispatchArguments(dispatch, { taskName, message, model }) };
}

export function hostDispatchArgumentsMatch(dispatch, args, model, hostApiAuthorization) {
  if (!validHostDispatch(dispatch) || !args || typeof args !== 'object' || Array.isArray(args)) return false;
  let expected;
  try { expected = buildHostDispatchArguments(dispatch, { taskName: dispatch.task_name_argument ? args[dispatch.task_name_argument] : undefined, message: args[dispatch.instruction_argument], model, hostApiAuthorization }); } catch { return false; }
  const keys = Object.keys(expected);
  return keys.length === Object.keys(args).length && keys.every(key => Object.hasOwn(args, key) && JSON.stringify(args[key]) === JSON.stringify(expected[key]));
}

export function resolveApaRoleModel(role, mainSession, policy) {
  if (policy?.version === APA_CONFIGURED_MODEL_POLICY_VERSION) {
    if (!validateApaRoleModelPolicy(policy) || !policy.roles[role]) throw new Error('APA_CONFIGURED_ROLE_MODEL_INVALID');
    if (policy.roles[role].inactive_host_api) throw new Error('APA_HOST_ROLE_MODEL_INACTIVE_ROUTE');
    return structuredClone(policy.roles[role]);
  }
  if (APA_MAIN_SESSION_ROLES.includes(role)) {
    if (!validMainSession(mainSession)) throw new Error('APA_MAIN_SESSION_INVALID');
    return { model: mainSession.model, reasoning_effort: mainSession.reasoning_effort };
  }
  if (!executionRoles.has(role)) throw new Error('APA_ROLE_UNKNOWN');
  return { model: DEFAULT_APA_MODEL, reasoning_effort: DEFAULT_APA_REASONING_EFFORT };
}

export function validateApaRoleModelPolicy(policy) {
  if (policy?.version === APA_CONFIGURED_MODEL_POLICY_VERSION) return !!(!Array.isArray(policy) && Object.keys(policy).length === 3
    && validConfiguredModelPair(policy.main_session) && policy.roles && typeof policy.roles === 'object' && !Array.isArray(policy.roles)
    && Object.keys(policy.roles).length === APA_CONFIGURED_ROLES.length
    && APA_CONFIGURED_ROLES.every(role => validRoleModel(policy.roles[role])));
  return !!(policy && typeof policy === 'object' && !Array.isArray(policy) && Object.keys(policy).length === 2
    && policy.version === APA_ROLE_MODEL_POLICY_VERSION && validMainSession(policy.main_session));
}

export function createConfiguredApaRoleModelPolicy(mainSession, roles) {
  const policy = { version: APA_CONFIGURED_MODEL_POLICY_VERSION, main_session: structuredClone(mainSession), roles: structuredClone(roles) };
  if (!validateApaRoleModelPolicy(policy)) throw new Error('APA_CONFIGURED_ROLE_MODEL_INVALID');
  for (const role of Object.values(policy.roles)) {
    if (role.external_api) {
      if (role.external_api.capabilities) {
        Object.freeze(role.external_api.capabilities.efforts);
        Object.freeze(role.external_api.capabilities);
      }
      Object.freeze(role.external_api);
    }
    if (role.host_api) {
      const freezeRoute = value => {
        for (const child of Object.values(value)) if (child && typeof child === 'object') freezeRoute(child);
        return Object.freeze(value);
      };
      freezeRoute(role.host_api);
    }
    if (role.inactive_host_api) Object.freeze(role.inactive_host_api);
    Object.freeze(role);
  }
  return Object.freeze({ ...policy, main_session: Object.freeze(policy.main_session), roles: Object.freeze(policy.roles) });
}

export function createApaRoleModelPolicy(mainSession) {
  if (!validMainSession(mainSession)) throw new Error('APA_MAIN_SESSION_INVALID');
  return Object.freeze({ version: APA_ROLE_MODEL_POLICY_VERSION, main_session: Object.freeze({ ...mainSession }) });
}
