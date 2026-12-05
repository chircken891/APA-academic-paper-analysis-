import { isDeepStrictEqual } from 'node:util';
import { buildHostDispatchArguments, checkHostToolArguments, validHostDispatch } from '../apa-model-policy.mjs';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const named = (value, pattern) => typeof value === 'string' && pattern.test(value);
const looksSecret = /(?:^|[\s:/.])(?:sk[-_]|oc_sk_|gh[pousr]_|eyJ[A-Za-z0-9_-]{16})/i;
export const hostRoleModelIdentifier = value => named(value, /^[A-Za-z0-9][A-Za-z0-9._:/#@+~-]{0,191}$/) && !looksSecret.test(value);
const safeKey = value => named(value, /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/)
  && !['__proto__', 'prototype', 'constructor'].includes(value);
const modelKey = value => safeKey(value) && !/(?:credential|secret|token|api[-_]?key|password|authorization|header)/i.test(value);
const reference = value => named(value, /^[^\r\n?=]{1,256}$/) && Boolean(value.trim()) && !looksSecret.test(value);
const exactly = (value, required, optional = []) => object(value) && required.every(key => Object.hasOwn(value, key))
  && Object.keys(value).every(key => required.includes(key) || optional.includes(key));

function validProof(proof) {
  return exactly(proof, ['source', 'reference', 'revision'], ['selector_argument'])
    && ['tool-enumeration', 'registered-mapping'].includes(proof.source)
    && reference(proof.reference) && hostRoleModelIdentifier(proof.revision)
    && (proof.selector_argument === undefined || proof.source === 'registered-mapping' && modelKey(proof.selector_argument));
}

function validService(service) {
  return exactly(service, ['reference', 'credential'], ['credential_reference']) && reference(service.reference)
    && ['host-login', 'host-reference', 'apa-only', 'unknown'].includes(service.credential)
    && (service.credential_reference === undefined ? service.credential !== 'host-reference'
      : ['host-reference', 'apa-only'].includes(service.credential) && named(service.credential_reference, /^[A-Za-z_][A-Za-z0-9_]{0,127}$/) && !looksSecret.test(service.credential_reference));
}

function validResultModel(result) {
  return exactly(result, ['path', 'value'], ['source', 'reference']) && Array.isArray(result.path) && result.path.length >= 1
    && result.path.length <= 8 && result.path.every(safeKey) && hostRoleModelIdentifier(result.value)
    && (result.source === undefined && result.reference === undefined
      || result.source === 'host-execution-metadata' && reference(result.reference));
}

function validLimits(limits) {
  return exactly(limits, ['scope', 'reference'], ['requests_argument', 'tokens_argument']) && limits.scope === 'task-lifetime'
    && [limits.requests_argument, limits.tokens_argument].filter(value => value !== undefined).every(safeKey)
    && limits.requests_argument !== limits.tokens_argument && reference(limits.reference);
}

function validRoute(route, frozen) {
  const required = ['provider', 'model', 'proof', 'service', 'arguments', ...(frozen ? ['host', 'tool'] : [])];
  return exactly(route, required, ['reasoning_effort', 'result_model', 'limits'])
    && (!frozen || [route.host, route.tool].every(hostRoleModelIdentifier))
    && [route.provider, route.model].every(hostRoleModelIdentifier)
    && (route.reasoning_effort === undefined || named(route.reasoning_effort, /^[a-z][a-z0-9-]{0,31}$/))
    && validProof(route.proof) && validService(route.service)
    && object(route.arguments) && Object.keys(route.arguments).length > 0
    && Object.entries(route.arguments).every(([key, value]) => modelKey(key) && hostRoleModelIdentifier(value))
    && (route.result_model === undefined || validResultModel(route.result_model))
    && (route.limits === undefined || validLimits(route.limits));
}

export const validHostRoleModelRoute = route => validRoute(route, false);
export const validFrozenHostRoleModelRoute = route => validRoute(route, true)
  && ['host-login', 'host-reference'].includes(route.service.credential);

export function buildHostRoleModelDispatchArguments(dispatch, { taskName, message, route, limits }) {
  if (!validFrozenHostRoleModelRoute(route) || !validHostDispatch(dispatch) || route.tool !== dispatch.tool) {
    throw new Error('APA_HOST_ROLE_MODEL_ROUTE_INVALID');
  }
  const selection = route.proof.selector_argument ?? dispatch.model_argument;
  if (!selection || !Object.hasOwn(route.arguments, selection)) throw new Error('APA_HOST_ROLE_MODEL_SELECTION_MISSING');
  const args = buildHostDispatchArguments(dispatch, { taskName, message, model: { model: route.model } });
  // A verified mapping carries the entire selection, including variants embedded in one value.
  if (dispatch.model_argument) delete args[dispatch.model_argument];
  if (route.proof.selector_argument && Object.hasOwn(dispatch.fixed_arguments ?? {}, selection)) delete args[selection];
  const additions = { ...route.arguments };
  if (limits !== undefined) {
    if (!object(limits) || Object.keys(limits).some(key => !['max_requests', 'max_tokens'].includes(key))) throw new Error('APA_HOST_ROLE_MODEL_LIMITS_INVALID');
    for (const [key, value] of Object.entries(limits)) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error('APA_HOST_ROLE_MODEL_LIMITS_INVALID');
      const argument = key === 'max_requests' ? route.limits?.requests_argument : route.limits?.tokens_argument;
      if (!argument) throw new Error(`APA_HOST_ROLE_MODEL_LIMITS_UNSUPPORTED: ${key}`);
      if (Object.hasOwn(additions, argument) || [dispatch.model_argument, dispatch.effort_argument].includes(argument)) throw new Error('APA_HOST_ROLE_MODEL_ARGUMENT_COLLISION');
      additions[argument] = value;
    }
  }
  if (Object.keys(additions).some(key => Object.hasOwn(args, key))) {
    throw new Error('APA_HOST_ROLE_MODEL_ARGUMENT_COLLISION');
  }
  return { ...args, ...additions };
}

const sameSelection = (route, choice) => route?.provider === choice?.provider && route?.model === choice?.model
  && route?.reasoning_effort === choice?.reasoning_effort;

/** Resolves current host and service evidence without dispatching or touching settings. */
export function resolveHostRoleModelRoute(profile, savedHost, choice, { taskName = 'capability_probe', message = 'capability-probe', limits } = {}) {
  const blocked = (code, reason, extra) => ({ status: 'blocked', code, reason, ...extra });
  if (!savedHost || profile?.host !== savedHost.name || !validHostDispatch(savedHost.dispatch)
    || !isDeepStrictEqual(profile.dispatch, savedHost.dispatch)) {
    return blocked('APA_HOST_ROLE_MODEL_HOST_MISMATCH', '本次宿主档案和所选派发工具不一致。');
  }
  const candidates = profileRoleRoutes(profile).filter(route => sameSelection(route, choice));
  if (candidates.length === 0 && !savedHost.dispatch.model_argument) {
    return blocked('APA_HOST_ROLE_MODEL_INHERITS_MAIN', '当前只有继承主会话模型的派发方式，缺少能指定子代理模型的宿主映射。');
  }
  if (candidates.length !== 1) {
    return blocked('APA_HOST_ROLE_MODEL_MAPPING_MISSING', candidates.length ? '同一角色模型存在多份映射，无法确定实际参数。' : '当前宿主缺少此服务、模型和推理档位的对应参数映射。');
  }
  const [candidate] = candidates;
  if (!validHostRoleModelRoute(candidate)) return blocked('APA_HOST_ROLE_MODEL_MAPPING_INVALID', '宿主模型映射或其可核对依据不完整。');
  if (candidate.service.credential === 'apa-only' || candidate.service.credential === 'unknown') {
    const reason = candidate.service.credential === 'apa-only'
      ? '现有凭据引用仅供 APA 执行器读取，宿主还需登录该服务或获得可解析的凭据引用。'
      : '尚未确认宿主可以读取该服务的登录或凭据引用。';
    return blocked('APA_HOST_ROLE_MODEL_CREDENTIAL_UNAVAILABLE', reason);
  }
  if (!savedHost.dispatch.model_argument && candidate.proof.source !== 'registered-mapping') {
    return blocked('APA_HOST_ROLE_MODEL_INHERITS_MAIN', '当前派发工具继承主模型，须核对可选择独立模型的宿主角色映射。');
  }
  if (!savedHost.dispatch.result_handle) {
    return blocked('APA_HOST_ROLE_MODEL_HANDLE_MAPPING_MISSING', '宿主档案缺少从原生派发回执提取真实任务句柄的规则。');
  }
  const route = { ...structuredClone(candidate), host: savedHost.name, tool: savedHost.dispatch.tool };
  let args;
  try {
    args = buildHostRoleModelDispatchArguments(savedHost.dispatch, { taskName, message, route, limits });
  } catch (error) {
    if (error.message.startsWith('APA_HOST_ROLE_MODEL_LIMITS_UNSUPPORTED: ')) {
      const key = error.message.split(': ')[1];
      return blocked('APA_HOST_ROLE_MODEL_LIMITS_UNSUPPORTED', `宿主缺少能强制执行 ${key === 'max_requests' ? '本任务请求数上限' : '本任务输出量上限'}的参数。`, { missing_limit: key });
    }
    if (error.message === 'APA_HOST_ROLE_MODEL_SELECTION_MISSING') return blocked(error.message, '映射缺少实际选择模型或子代理角色的参数。');
    return blocked('APA_HOST_ROLE_MODEL_ARGUMENTS_INVALID', '模型选择参数与原生派发参数冲突或无法构造。');
  }
  const required = checkHostToolArguments(profile.tool_requirements?.dispatch, route.tool, args);
  if (required.status !== 'pass') {
    return blocked('APA_HOST_ROLE_MODEL_REQUIRED_ARGUMENTS', required.reason, { missing_arguments: required.missing_arguments ?? [] });
  }
  return { status: 'conditional', code: null, reason: '模型映射和派发参数已核对，可在首个获批正式任务验证。', route, host_action: route.tool, arguments: args };
}

const profileRoleRoutes = profile => Array.isArray(profile?.role_model_routes) ? profile.role_model_routes : [];

export function inspectHostRoleModelRoutes(profile, savedHost) {
  return profileRoleRoutes(profile).filter(validHostRoleModelRoute).map(({ provider, model, reasoning_effort }) => {
    const choice = { provider, model, ...(reasoning_effort === undefined ? {} : { reasoning_effort }) };
    const { status, code, reason } = resolveHostRoleModelRoute(profile, savedHost, choice);
    return { ...choice, status, code, reason };
  });
}

const modelReceiptFields = new Set(['model', 'model_id', 'modelId', 'actual_model', 'observed_model', 'inference_model']);
const modelReceiptContainers = new Set(['host', 'receipt', 'execution', 'execution_metadata']);
const nonExecutionOrigin = /^(?:(?:request|tool-call|configuration|config)(?:-echo|-arguments)?|echo|(?:role|agent|self)(?:-output|-result|-report|-response|-self-report)?)$/;

function declaredNonExecution(value) {
  return ['source', 'origin', 'type', 'kind'].some(key => {
    const marker = value[key];
    return typeof marker === 'string' && nonExecutionOrigin.test(marker.toLowerCase().replace(/[-_ ]+/g, '-'));
  });
}

function executionModelReceipt(result, receipt) {
  if (result?.source !== 'host-execution-metadata' || !object(receipt)) return undefined;
  const { path } = result;
  const field = path.at(-1);
  if (!modelReceiptFields.has(field) || path.length > 2 || path.length === 2 && !modelReceiptContainers.has(path[0])) return undefined;
  const metadata = path.length === 1 ? receipt : Object.hasOwn(receipt, path[0]) ? receipt[path[0]] : undefined;
  if (!object(metadata) || !Object.hasOwn(metadata, field)) return undefined;
  // Some hosts place echoes or a role's report in the transport envelope. Honor an explicit origin label.
  if (declaredNonExecution(receipt) || declaredNonExecution(metadata)) return undefined;
  return metadata[field];
}

/** The caller supplies only the correlated host transport receipt, never the role-authored output. */
export function observeHostRoleModel(route, trustedReceipt) {
  const result = validFrozenHostRoleModelRoute(route) && route.result_model;
  const observed = executionModelReceipt(result, trustedReceipt);
  if (!hostRoleModelIdentifier(observed)) return { status: 'unknown', observed_model: null };
  return { status: observed === result.value ? 'verified' : 'conflict', observed_model: observed };
}
