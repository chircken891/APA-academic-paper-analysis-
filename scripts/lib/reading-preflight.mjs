import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveHostRoleModelRoute } from './apa-host-role-model.mjs';
import { APA_CONFIGURED_ROLES, APA_SCIENCE_ROLES, buildHostDispatchArguments, checkHostToolArguments, hostApiDispatchLimits, openCodeGoRoleCapability, validHostApiAuthorization } from '../apa-model-policy.mjs';
import { configuredReadingRequiresResultsTools } from './reading-profiles.mjs';

export function isActiveReadingRole(role, sourceLanguage, presentationMode) {
  return (role !== 'reading-editor' || presentationMode !== 'writer')
    && (sourceLanguage !== 'en' || role !== 'chinese-writer')
    && (sourceLanguage !== 'zh-CN' || role !== 'english-writer');
}

function activeChoices(inspection, sourceLanguage) {
  const { models, reading } = inspection?.config ?? {};
  return APA_CONFIGURED_ROLES.filter(role => isActiveReadingRole(role, sourceLanguage, reading?.presentation_mode)).flatMap(role => {
    const science = APA_SCIENCE_ROLES.includes(role);
    const override = models?.overrides?.[role];
    const key = science ? override ? `models.overrides.${role}` : 'models.science' : `models.roles.${role}`;
    const choice = science ? override ?? models?.science : models?.roles?.[role];
    return choice ? [{ role, key, choice }] : [];
  });
}

function inspectDispatchArgumentCoverage(inspection, profile, roleChoices) {
  const requirements = profile?.tool_requirements?.dispatch;
  if (requirements === undefined) return { status: 'unknown', reason: '宿主档案未记录派发工具的必填参数' };
  const savedHost = inspection?.config?.host;
  const dispatch = savedHost?.name === profile.host ? savedHost.dispatch : profile.dispatch;
  const declaredTool = profile.dispatch?.tool !== requirements?.tool ? profile.dispatch?.tool : dispatch?.tool;
  const declarationCheck = checkHostToolArguments(requirements, declaredTool, {});
  if (declarationCheck.status === 'blocked' && !declarationCheck.missing_arguments) return declarationCheck;
  const choices = [...new Set(roleChoices.map(({ choice }) => choice))];
  const missing = new Set();
  let unknown = false;
  for (const choice of choices.length ? choices : [undefined]) {
    const pair = choice?.mode === 'follow-main' ? profile.session : choice;
    const model = { model: pair?.model, ...(pair?.reasoning_effort == null ? {} : { reasoning_effort: pair.reasoning_effort }) };
    let args;
    try {
      args = buildHostDispatchArguments(dispatch, { taskName: 'apa_preflight', message: 'apa preflight', model });
    } catch (error) {
      return { status: 'blocked', reason: `派发参数组装失败（${error.message}）` };
    }
    const coverage = checkHostToolArguments(requirements, declaredTool, args);
    for (const key of coverage.missing_arguments ?? []) {
      if (!pair?.model && (key === dispatch.model_argument || key === dispatch.effort_argument)) unknown = true;
      else missing.add(key);
    }
  }
  if (missing.size) return { status: 'blocked', reason: `缺少派发必填参数 ${[...missing].join('、')}`, missing_arguments: [...missing] };
  if (unknown) return { status: 'unknown', reason: '部分派发必填参数取决于尚未确定的角色模型' };
  return { status: 'pass', reason: '生成的派发参数包含工具定义中的全部必填项' };
}

function matchesObservedApiFacilities(item, choice, required) {
  return item?.status === 'pass' && item.source === 'observed'
    && typeof item.reference === 'string' && !!item.reference.trim()
    && item.provider === choice.provider && item.model === choice.model
    && item.reasoning_effort === choice.reasoning_effort
    && Array.isArray(item.capabilities) && required.every(capability => item.capabilities.includes(capability));
}

export function hostApiPathsCovered(readPaths, actualPaths) {
  if (![readPaths, actualPaths].every(list => Array.isArray(list) && list.length &&
    list.every(path => typeof path === 'string' && isAbsolute(path)))) return false;
  try {
    const roots = readPaths.map(path => ({ real: realpathSync(path), directory: statSync(path).isDirectory() }));
    return actualPaths.every(path => {
      const real = realpathSync(path);
      return roots.some(root => {
        const child = relative(root.real, real);
        return child === '' || root.directory && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child);
      });
    });
  } catch { return false; }
}

function checkHostApiChoice({ role, choice, inspection, hostProfile, evidence, authorization, frozen, readPaths, needsVisual }) {
  const blocked = reason => ({ status: 'blocked', reason });
  if (!validHostApiAuthorization(authorization) || !authorization.roles.includes(role) ||
    !hostApiPathsCovered(authorization.read_paths, readPaths)) {
    return blocked('该角色或其读取的材料缺少本次运行的外发授权。');
  }
  const current = resolveHostRoleModelRoute(hostProfile, inspection.config.host, choice, { limits: hostApiDispatchLimits(authorization) });
  if (current.status !== 'conditional') return blocked(current.reason);
  if (!isDeepStrictEqual(frozen?.host_api, current.route)) return blocked('宿主模型映射与本次运行冻结的依据不一致。');
  const item = evidence.host_api?.[role];
  if (item?.status === 'blocked') return blocked('该角色的宿主工具不可用。');
  const required = ['independent_context', 'file_read', 'owned_write'];
  if (needsVisual || role === 'results') required.push('visual_read');
  if (role === 'results') required.push('resource_process');
  if (role === 'translation') required.push('translation_progress');
  const missing = required.filter(key => !Array.isArray(item?.capabilities) || !item.capabilities.includes(key));
  if (item?.status !== 'pass' || !['observed', 'tool-declaration'].includes(item.source) ||
    typeof item.reference !== 'string' || !item.reference.trim() || item.provider !== choice.provider ||
    item.model !== choice.model || item.reasoning_effort !== choice.reasoning_effort || missing.length) {
    return { status: 'unknown', reason: '缺少与当前宿主角色匹配的工具依据：' + (missing.length ? missing : required).join('、') };
  }
  return { status: 'pass', reason: current.reason };
}

// Runtime evidence is supplied by the current host; it is never saved as configuration.
export function evaluateReadingPreflight({ inspection, hostProfile, evidence = {}, instructionProfile, sourceLanguage, externalVisualRoles = [],
  hostApiAuthorization, frozenRoleModels, hostApiReadPaths } = {}) {
  const checks = [];
  const add = (id, status, reason) => checks.push({ id, status, reason });
  const ref = item => typeof item?.reference === 'string' && !!item.reference.trim();
  const observed = (id, item) => add(id, item?.status === 'blocked' ? 'blocked' : item?.status === 'pass' && ref(item) ? 'pass' : 'unknown', item?.status === 'blocked' ? `${id} failed` : item?.status === 'pass' && ref(item) ? `${id} verified` : `${id} evidence missing`);
  const configProblems = ['missing', 'conflicts', 'errors'].flatMap(key => inspection?.validation?.[key] ?? []).map(String);
  const dependencyProblems = (inspection?.dependencies ?? []).filter(item => item.status !== 'available').map(item => `${item.key}=${item.status}`);
  add('configuration', !inspection?.validation ? 'unknown' : inspection.validation.complete ? 'pass' : 'blocked', configProblems.length ? configProblems.join('; ') : 'configuration completeness');
  add('dependencies', !Array.isArray(inspection?.dependencies) ? 'unknown' : dependencyProblems.length ? 'blocked' : 'pass', dependencyProblems.length ? dependencyProblems.join('; ') : 'selected dependencies');
  const readingChoices = activeChoices(inspection, sourceLanguage);
  const external = readingChoices.filter(({ choice }) => choice.mode === 'external-api');
  const mapped = readingChoices.filter(({ choice }) => choice.mode === 'host-api');
  const native = readingChoices.filter(({ choice }) => choice.mode !== 'external-api' && choice.mode !== 'host-api');
  const needsNative = !external.length || native.length > 0 || mapped.length > 0;
  const host = evidence.current_host;
  const match = inspection?.host_check?.host;
  add('host', !hostProfile || !ref(host) || !host?.name ? 'unknown' : host.name !== hostProfile.host || needsNative && match === 'differs' ? 'blocked' : !needsNative || match === 'match' ? 'pass' : 'unknown', 'current host and saved declaration');
  if (needsNative) {
    const dispatch = evidence.dispatch;
    add('dispatch', hostProfile && !hostProfile.dispatch && hostProfile.sources?.dispatch === 'tool-schema' ? 'blocked' : !hostProfile?.dispatch || !ref(dispatch) || dispatch?.source !== 'tool-schema' ? 'unknown' : dispatch.tool === hostProfile.dispatch.tool && hostProfile.sources?.dispatch === 'tool-schema' ? 'pass' : 'blocked', 'current dispatch tool schema');
    const dispatchCheck = checks.at(-1);
    // Mapped calls validate their full, role-specific arguments below.
    const coverage = mapped.length && !native.length ? { status: 'pass', reason: '按角色核对宿主映射参数' }
      : inspectDispatchArgumentCoverage(inspection, hostProfile, native);
    dispatchCheck.argument_coverage = coverage;
    if (coverage.status === 'blocked' || (hostProfile?.tool_requirements?.dispatch && coverage.status === 'unknown' && dispatchCheck.status !== 'blocked')) {
      dispatchCheck.status = coverage.status;
      dispatchCheck.reason = coverage.reason;
    }
    const fresh = evidence.fresh_context;
    const expected = hostProfile?.dispatch?.fresh_context;
    const freshValid = ref(fresh) && (expected ? fresh.source === 'tool-schema' && fresh.argument === expected.argument && JSON.stringify(fresh.value) === JSON.stringify(expected.value) : fresh?.source === 'host-docs' && fresh.blank_context === true);
    add('fresh_context', freshValid ? 'pass' : 'unknown', 'independent context evidence');
    const choices = [...new Set(native.map(({ choice }) => choice))];
    let models = 'pass';
    if (!hostProfile || !choices.length && !mapped.length || (!hostProfile.sources?.models || hostProfile.sources.models === 'unavailable') && choices.some(c => c.mode === 'explicit')) models = 'unknown';
    else for (const choice of choices) {
      if (choice.mode === 'follow-main') {
        if (!hostProfile.session?.model || !hostProfile.sources?.session || hostProfile.sources.session === 'unavailable') models = 'unknown';
        else if (hostProfile.dispatch?.model_argument !== null) {
          const found = hostProfile.models?.find(item => item.model === hostProfile.session.model);
          if (!hostProfile.sources?.models || hostProfile.sources.models === 'unavailable' || !hostProfile.models?.length) models = 'unknown';
          else if (!found || (hostProfile.session.reasoning_effort ? !found.reasoning_efforts.includes(hostProfile.session.reasoning_effort) : found.reasoning_efforts.length > 0)) { models = 'blocked'; break; }
        }
      } else if (choice.mode === 'explicit') {
        const found = hostProfile.models?.find(item => item.model === choice.model);
        if (!hostProfile.models?.length) models = 'unknown';
        else if (!found || hostProfile.dispatch?.model_argument === null || choice.reasoning_effort && (hostProfile.dispatch?.effort_argument === null || !found.reasoning_efforts.includes(choice.reasoning_effort)) || !choice.reasoning_effort && found.reasoning_efforts.length) { models = 'blocked'; break; }
      }
    }
    if (inspection?.host_check?.issues?.some(issue => issue.key === 'host' || native.some(({ key }) => key === issue.key))) models = 'blocked';
    add('models', models, 'model and reasoning effort availability');
  }
  for (const { role, choice } of mapped) {
    if (!frozenRoleModels && hostApiAuthorization === undefined) {
      checks.push({ id: 'host_api:' + role, status: 'unknown', reason: '创建运行后核对该角色的材料授权和冻结映射。', route: 'setup' });
      continue;
    }
    const check = checkHostApiChoice({ role, choice, inspection, hostProfile, evidence,
      authorization: hostApiAuthorization, frozen: frozenRoleModels?.[role], readPaths: hostApiReadPaths, needsVisual: externalVisualRoles.includes(role) });
    checks.push({ id: 'host_api:' + role, ...check, route: 'setup' });
  }
  for (const { role, choice } of external) {
    const item = evidence.external_api?.[role];
    const required = ['independent_context', 'file_read', 'owned_write'];
    const needsVisual = role === 'results' || externalVisualRoles.includes(role);
    if (needsVisual) required.push('visual_read');
    if (role === 'results') required.push('resource_process');
    if (role === 'translation') required.push('translation_progress');
    const { model, reasoning_effort, provider, credential_env, capabilities } = choice;
    const declared = openCodeGoRoleCapability({
      model, ...(reasoning_effort === undefined ? {} : { reasoning_effort }),
      external_api: { provider, credential_env, ...(capabilities === undefined ? {} : { capabilities }) }
    });
    if (!declared) {
      add(`external_api:${role}`, 'blocked', 'selected API model or reasoning setting has no matching capability declaration');
    } else if (needsVisual && declared.image_input === false) {
      add(`external_api:${role}`, 'blocked', 'configured API model does not accept image input');
    } else if (needsVisual && declared.image_input !== true) {
      add(`external_api:${role}`, 'unknown', 'configured API model image capability is unknown');
    } else if (item?.status === 'blocked') {
      add(`external_api:${role}`, 'blocked', 'role execution facilities unavailable for selected API route');
    } else if (matchesObservedApiFacilities(item, choice, required)) {
      add(`external_api:${role}`, 'pass', 'observed role execution facilities match selected API route');
    } else {
      // Resource processing and translation checkpoints belong to their own roles.
      const peer = role === 'results' || role === 'translation' ? undefined : external.find(candidate =>
        candidate.role !== role && candidate.choice.credential_env === credential_env
        && candidate.choice.provider === provider && candidate.choice.model === model
        && candidate.choice.reasoning_effort === reasoning_effort
        && matchesObservedApiFacilities(evidence.external_api?.[candidate.role], choice, required));
      if (peer) {
        checks.push({ id: `external_api:${role}`, status: 'pass', reason: 'observed facilities shared by the configured API route',
          evidence_role: peer.role, reference: evidence.external_api[peer.role].reference });
      } else {
        const missing = required.filter(capability => !Array.isArray(item?.capabilities) || !item.capabilities.includes(capability));
        add(`external_api:${role}`, 'unknown', `matching observed API facility evidence required${missing.length ? ` (${missing.join(', ')})` : ''}`);
      }
    }
  }
  for (const id of ['file_read', 'control_write', 'input']) observed(id, evidence[id]);
  if (configuredReadingRequiresResultsTools(instructionProfile)) {
    const tools = evidence.results_tools ?? {};
    const selectedPython = inspection?.dependencies?.find(item => item.key === 'parser.python');
    const pythonMatches = item => {
      if (!selectedPython || selectedPython.status !== 'available' || typeof item.path !== 'string') return false;
      try {
        const normalize = value => process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value);
        return normalize(item.path) === normalize(selectedPython.path) && statSync(item.path).isFile();
      } catch { return false; }
    };
    for (const [id, item, valid, missing] of [
      ['results_python', tools.python, pythonMatches, 'selected parser Python path or file unavailable/mismatched'],
      ['results_libraries', tools.libraries, item => Array.isArray(item.names) && item.names.length > 0 && item.names.every(name => typeof name === 'string' && name.trim()) && item.names.includes('fitz'), 'fitz library evidence missing'],
      ['results_visual_read', tools.visual_read, () => true, 'visual reading evidence missing'],
      ['results_file_read', tools.file_read, () => true, 'file reading evidence missing'],
    ]) {
      const supported = item && ['observed', 'tool-declaration'].includes(item.source) && ref(item) && typeof item.method === 'string' && !!item.method.trim() && typeof item.observation === 'string' && !!item.observation.trim() && valid(item);
      add(id, item?.status === 'blocked' ? 'blocked' : item?.status === 'pass' && supported ? 'pass' : 'unknown', item?.status === 'blocked' ? `${id} unavailable` : supported && item?.status === 'pass' ? `${id} supported by ${item.source}` : `${missing} or source/reference/method/observation missing`);
      checks.at(-1).route = 'setup';
    }
  }
  for (const check of checks) if (check.status !== 'pass' && !check.route) check.route = ['configuration', 'dependencies', 'host', 'dispatch', 'fresh_context', 'models', 'file_read'].includes(check.id) || check.id.startsWith('external_api:') ? 'setup' : 'engineering';
  const status = checks.some(item => item.status === 'blocked') ? 'blocked' : checks.some(item => item.status === 'unknown') ? 'unknown' : 'pass';
  return { status, checks, reasons: checks.filter(item => item.status !== 'pass').map(item => `${item.id}: ${item.reason}`) };
}
