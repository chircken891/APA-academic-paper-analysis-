import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { checkRunRoot, controlFile, createNodeRunner, digest, fail, ownedFile, readJson } from './bridge-runtime.mjs';
import { batchMemberOwner, claimBatchMember, createBatchMembers, markBatchOrigin, regroupBatchSources } from './bridge-batch.mjs';
import { collectRuntimeEvidence, modelSelector } from './bridge-preflight.mjs';
import { groupSources, inspectSources, inspection, needsGrouping } from './bridge-sources.mjs';
import { createPreparation } from './preparation.mjs';
import { selectedHostRoles, hostApiApproval } from './bridge-host-api.mjs';
import { frozenPayload } from './roles-materials.mjs';
import { reviewScopeStep } from './roles.mjs';
import { translationLinkIssue } from './translation-links.mjs';
import { createPublicationBridge } from './bridge-publication.mjs';
import { createContinuationBridge } from './bridge-continuation.mjs';

const limit = 8192;
const fits = value => Buffer.byteLength(JSON.stringify(value), 'utf8') <= limit;
const reviewWorker = fileURLToPath(new URL('./bridge-review-worker.mjs', import.meta.url));
const missing = error => error.code === 'ENOENT';
const optional = promise => promise.catch(error => { if (!missing(error)) throw error; });
const fields = (object, keys) => Object.fromEntries(keys.filter(key => object?.[key] !== undefined).map(key => [key, object[key]]));
const actionFields = ['action', 'kind', 'status', 'code', 'role', 'stage', 'run_id', 'action_id', 'original_action_id',
  'execution_id', 'input_fingerprint', 'port', 'host_action', 'host_handle', 'boundary_id', 'pause_id', 'publishable'];
const sha256 = /^sha256:[a-f0-9]{64}$/u;
const editorLocationFields = new Map([
  ['READING_FIRST_EDITOR_EMPHASIS_INVALID', ['field']],
  ['READING_FIRST_EDITOR_ARGUMENT_RELATIONS_INVALID', ['from_stage', 'to_stage']],
]);
const lastMessage = (binding, regex) => binding.admittedMessages?.findLast(row => row.messageID && regex.test(row.text));
const authority = (binding, row) => 'opencode-' + digest(JSON.stringify([binding.sessionID, row.messageID]));
const registeredSourceRepairs = { includeRepairs: true, enrichmentPolicy: { sources: [], allow_targeted_methods: false } };
const notices = {
  'await-budget': '请在本会话回复“授权阅读 N 次任务，总调用 M 次”。',
  'await-parse': '正在等待本篇原解析任务。再次查询准备状态可沿同一解析任务继续。',
  'setup-required': '请在 APA 配置入口核对本项目所选宿主、模型和解析器。',
  'already-read': '本库已登记同一来源。可使用 APA 库内查询。',
  'path-required': '请在本会话提供 Clippings 中的 PDF 绝对路径。',
  'batch-required': '已登记多份论文路径。请通过 batch-prepare 为每篇准备独立的阅读运行。',
  'single-reading': '主文和补充材料同属一篇。请调用 prepare 推进原会话。',
};

export const budgetReplyPattern = /^授权(?:(每篇)|本篇)?阅读(?:\s+([1-9]\d*)\s*次任务\s*[，,])?\s*总调用\s+([1-9]\d*)\s*次$/u;

export function trustedBudget(binding) {
  const message = lastMessage(binding, budgetReplyPattern);
  if (!message) return undefined;
  const [, perPaper, tasks, total] = budgetReplyPattern.exec(message.text);
  const maxTotalCalls = Number(total);
  const maxCalls = tasks === undefined ? undefined : Number(tasks);
  if (!Number.isSafeInteger(maxTotalCalls) || (maxCalls !== undefined && !Number.isSafeInteger(maxCalls))) {
    fail('APA_OPENCODE_BUDGET_INVALID');
  }
  return { authorizationId: authority(binding, message), maxTotalCalls, ...(maxCalls === undefined ? {} : { maxCalls }), perPaper: Boolean(perPaper) };
}

export function readingBudget(budget, mode) {
  if (!budget || !['reading-editor', 'writer'].includes(mode)) return budget;
  const editor = mode === 'reading-editor';
  const minimum = editor ? 4 : 3;
  const tasks = Math.min(budget.maxCalls ?? Infinity, editor ? 8 : 6, budget.maxTotalCalls - 6);
  if (tasks < minimum) return {
    status: 'await-budget', reason: 'APA_OPENCODE_BUDGET_INSUFFICIENT',
    message: `当前呈现方式每篇至少需要 ${minimum} 次后续任务，加上 6 个科学角色，总调用至少需要 ${minimum + 6} 次。请核对阅读额度。`,
  };
  return budget.maxCalls === undefined ? budget : { ...budget, maxCalls: tasks };
}

const externalPattern = /^授权 OpenCode Go 角色 ([a-z-]+(?:,[a-z-]+)*)[，,]\s*最多 ([1-9]\d*) 项任务[，,]\s*每项 ([1-9]\d*) 次请求[，,]\s*每次 ([1-9]\d*) tokens$/u;

function trustedExternalAuthorization(binding, roles) {
  const message = lastMessage(binding, externalPattern);
  if (!message) return undefined;
  const [, roleText, taskText, requestText, tokenText] = externalPattern.exec(message.text);
  const selected = roleText.split(',');
  const maxTasks = Number(taskText), maxRequests = Number(requestText), maxTokens = Number(tokenText);
  if (new Set(selected).size !== selected.length || roles.length !== selected.length || roles.some(role => !selected.includes(role)) ||
    !Number.isSafeInteger(maxTasks) || maxTasks < selected.length || maxRequests > 12 || maxTokens > 16384) fail('APA_OPENCODE_EXTERNAL_AUTHORIZATION_INVALID');
  return { authorization_id: authority(binding, message), roles: selected, max_tasks: maxTasks, max_requests: maxRequests, max_tokens: maxTokens };
}

function externalChoices(config, sourceLanguage) {
  const science = ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration'];
  return Object.fromEntries([
    ...science.map(role => [role, config.models?.overrides?.[role] ?? config.models?.science]),
    ...Object.entries(config.models?.roles ?? {}).filter(([role]) => (
      (role !== 'english-writer' || sourceLanguage === 'en') && (role !== 'chinese-writer' || sourceLanguage === 'zh-CN') &&
      (role !== 'reading-editor' || config.reading?.presentation_mode !== 'writer')
    )),
  ].filter(([, choice]) => choice?.mode === 'external-api'));
}

function bounded(data) {
  if (fits(data)) return data;
  return { ...fields(data, ['run_id', 'status', 'action', 'kind', 'code', 'pause_id', 'boundary_id']), code: data.code ?? 'APA_OPENCODE_SUMMARY_LIMIT' };
}

function compactDispatch(result, extra) {
  const action = { ...fields(result, actionFields), ...extra };
  const executable = result.arguments === undefined ? fields(result, ['action_arguments'])
    : fits({ ...action, arguments: result.arguments }) ? { arguments: result.arguments }
    : { action_arguments: { operation: 'inspect-action', action_id: result.action_id } };
  const core = { ...action, ...executable };
  const details = { ...core, ...fields(result, ['message', 'reply_error', 'editor_repair_output']) };
  return fits(details) ? details : core;
}

function shortAction(result) {
  const action = fields(result, [...actionFields, 'message', 'reply_error', 'editor_repair_output']);
  if (result.kind === 'review-scope' && result.routing) action.routing = result.routing;
  if (result.action === 'dispatch' && result.arguments && result.port !== 'opencode-go') action.arguments = result.arguments;
  if (result.summary) action.summary = result.summary;
  if (result.preflight) action.preflight = { status: result.preflight.status, reasons: result.preflight.reasons, checks: result.preflight.checks?.slice(0, 24) };
  if (result.blocker) action.blocker = fields(result.blocker, ['action', 'kind', 'status', 'code']);
  if (result.pending_pause) action.pending_pause = fields(result.pending_pause, ['pause_id', 'boundary_id', 'run_id', 'host_session_id']);
  return result.action === 'dispatch' && !fits(action) ? compactDispatch(action) : action;
}

function pageJson(data, offset = 0, identity) {
  const json = JSON.stringify(data);
  const atSecondSurrogate = index => /[\uDC00-\uDFFF]/u.test(json.charAt(index));
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= json.length || atSecondSurrogate(offset)) {
    fail('APA_OPENCODE_RESPONSE_OFFSET_INVALID');
  }
  let low = offset + 1, high = Math.min(offset + limit, json.length), last = offset;
  const response = end => ({ ...identity, offset, json_chunk: json.slice(offset, end), ...(end < json.length ? { next_offset: end } : {}) });
  while (low <= high) {
    const end = Math.floor((low + high) / 2);
    if (fits(response(end))) {
      last = end;
      low = end + 1;
    } else high = end - 1;
  }
  if (atSecondSurrogate(last)) last--;
  if (last === offset) fail('APA_OPENCODE_RESPONSE_LIMIT');
  return response(last);
}

const prepareSummary = result => bounded({
  ...fields(result, ['status', 'reason', 'run_id', 'source_id', 'first_page_hint', 'error', 'job', 'sourceLanguage', 'source', 'basis', 'existing', 'matches', 'source_path', 'target_path', 'budget']),
  ...(result.message || notices[result.status] ? { message: result.message ?? notices[result.status] } : {}),
});

export function createBridge({ directory, options = {}, publicationEvidenceMode }) {
  const rootReady = () => realpath(directory);
  const { getNodePath, runNode } = createNodeRunner(directory, options.nodePath);
  const sessionCli = join(directory, 'scripts', 'v3', 'reading-session-cli.mjs');
  const preparation = createPreparation({ directory, options, runNode, getNodePath });
  const batchMembers = createBatchMembers({ runNode });
  const working = binding => join(directory, '.tmp', 'opencode-apa-plugin', binding.runId);
  const exportDir = binding => join(working(binding), 'actions');
  const assertRoot = async () => {
    const root = await rootReady();
    if (options.apaRoot !== undefined && (!isAbsolute(options.apaRoot) || await realpath(options.apaRoot) !== root)) fail('APA_OPENCODE_VAULT_SCOPE_MISMATCH');
    return root;
  };

  async function save(binding, host) {
    await host?.saveBinding?.(binding);
  }

  async function runFlags(binding) {
    if (!binding.runRoot) fail('APA_OPENCODE_RUN_NOT_CREATED');
    const root = await assertRoot();
    if (binding.batchMember) {
      await batchMemberOwner({ root, binding });
      return ['--run-root', binding.runRoot];
    }
    return ['--run-root', await checkRunRoot(root, binding.runRoot, binding.runId)];
  }
  const publication = createPublicationBridge({ assertRoot, runFlags, runNode, reviewWorker, saveResponse, working,
    evidenceMode: publicationEvidenceMode });
  const call = (command, args, options) => runNode([sessionCli, command, ...args], options);
  const statePath = binding => join(binding.runRoot, 'control', 'science-state.json');
  const executionExists = async binding => binding.runRoot && Boolean(await optional(lstat(statePath(binding))));

  async function inspectPause(binding) {
    if (!await executionExists(binding)) return { run_id: binding.runId ?? null, pause: null };
    return call('inspect-pause', await runFlags(binding));
  }

  async function refreshEvidence(binding, host, prepared) {
    if (!host?.ctx) return binding.runtimeEvent;
    const data = prepared ?? (binding.runRoot && await executionExists(binding) ? (await readJson(statePath(binding))).data.prepared : undefined);
    let verified;
    if (options.externalEvidence?.path && options.externalEvidence?.sha256) {
      const root = await assertRoot();
      const path = await ownedFile(join(root, 'Eval', 'engineering'), resolve(root, options.externalEvidence.path));
      const bytes = await readFile(path);
      if ('sha256:' + digest(bytes) !== options.externalEvidence.sha256) fail('APA_OPENCODE_EXTERNAL_EVIDENCE_CHANGED');
      verified = JSON.parse(bytes);
    }
    binding.runtimeEvent = await collectRuntimeEvidence({ directory, binding, host, prepared: data, services: verified?.host_services });
    if (verified) {
      const config = await readJson(join(directory, 'config', 'apa.local.json'));
      const language = data?.sourceLanguage ?? data?.runControl?.reading_first_binding.source_language;
      const observed = verified.external_api;
      binding.runtimeEvent.evidence.external_api = Object.fromEntries(Object.entries(externalChoices(config, language)).flatMap(([role, choice]) => {
        const row = observed?.[role];
        if (row?.source !== 'observed' || row.provider !== choice.provider || row.model !== choice.model ||
          row.reasoning_effort !== choice.reasoning_effort || row.credential_env !== choice.credential_env || !row.reference) return [];
        return [[role, fields(row, ['status', 'source', 'reference', 'provider', 'model', 'reasoning_effort', 'capabilities'])]];
      }));
    }
    await save(binding, host);
    return binding.runtimeEvent;
  }

  async function runtimeFlags(binding, host, prepared) {
    const event = await refreshEvidence(binding, host, prepared);
    return event ? ['--runtime-input', await controlFile(await assertRoot(), working(binding), 'runtime', event)] : [];
  }

  function pending(binding, result) {
    if (result.action === 'dispatch') {
      const action = { ...result };
      delete action.summary;
      binding.pendingAction = action;
      binding.externalActionResolved = null;
    }
    const short = shortAction(result);
    binding.lastAction = short;
    return short;
  }

  async function saveResponse(binding, value) {
    await runFlags(binding);
    const envelope = { session_id: binding.sessionID, run_id: binding.runId, value };
    const path = await controlFile(await assertRoot(), working(binding), 'response', envelope);
    return { operation: 'read-response', response_id: 'sha256:' + /response-([a-f0-9]{64})\.json$/u.exec(path)[1] };
  }

  async function readResponseValue(binding, response_id) {
    await runFlags(binding);
    if (!sha256.test(response_id ?? '')) fail('APA_OPENCODE_RESPONSE_REFERENCE_INVALID');
    const root = await assertRoot();
    const path = join(working(binding), 'response-' + response_id.slice(7) + '.json');
    const bytes = await optional(ownedFile(root, path).then(file => readFile(file)));
    if (!bytes || 'sha256:' + digest(bytes) !== response_id) fail('APA_OPENCODE_RESPONSE_REFERENCE_INVALID');
    const { session_id, run_id, value } = JSON.parse(bytes);
    if (session_id !== binding.sessionID || run_id !== binding.runId) fail('APA_OPENCODE_RESPONSE_REFERENCE_INVALID');
    return value;
  }

  async function readResponse(binding, { response_id, offset } = {}) {
    return pageJson(await readResponseValue(binding, response_id), offset, { response_id });
  }

  async function boundResponse(binding, value) {
    if (fits(value)) return value;
    const response = await saveResponse(binding, value);
    if (Array.isArray(value)) return { status: 'collection', count: value.length, response };
    const { role_collection, editor_collection, ...action } = value;
    if ((role_collection || editor_collection) && fits({ ...action, response })) return { ...action, response };
    if (value.action === 'dispatch') return compactDispatch(value, { response });
    return { ...fields(value, [...actionFields, 'next_operation', 'pending_pause']), response };
  }

  async function inspectDispatchArguments(binding, { action_id, offset } = {}) {
    const pending = binding.pendingAction;
    if (!action_id || pending?.action_id !== action_id || pending.action !== 'dispatch' || pending.port === 'opencode-go') {
      fail('APA_OPENCODE_ACTION_MISMATCH');
    }
    const frozen = await trustedAction(binding, pending);
    if (!frozen.arguments || !isDeepStrictEqual(frozen.arguments, pending.arguments) || frozen.host_handle !== pending.host_handle) {
      fail('APA_OPENCODE_ACTION_MISMATCH');
    }
    return pageJson(frozen.arguments, offset, { action_id });
  }

  async function recoverUnissued(binding, host) {
    const root = await assertRoot();
    const paths = await optional(readdir(exportDir(binding))) ?? [];
    const found = [];
    for (const name of paths.filter(name => /^[A-Za-z0-9_-]+-[a-f0-9]{16}\.json$/.test(name))) {
      const action = await readJson(await ownedFile(root, join(exportDir(binding), name)));
      if (action.action !== 'dispatch' || action.run_id !== binding.runId || action.action_id === binding.pendingAction?.action_id) continue;
      if (binding.roleDispatches?.some(row => row.action.action_id === action.action_id) ||
        binding.externalCompleted?.includes(action.action_id)) continue;
      found.push(action);
    }
    if (found.length > 1) fail('APA_OPENCODE_ACTION_RECONCILIATION_REQUIRED');
    if (!found.length) return null;
    const short = await boundResponse(binding, pending(binding, found[0]));
    await save(binding, host);
    return short;
  }

  async function next(binding, host, command = 'next', pauseReply) {
    const ownedFlags = binding.batchMember ? await runFlags(binding) : undefined;
    if (binding.runRoot && await optional(lstat(join(binding.runRoot, 'runtime-terminal.json')))) {
      const { blocker } = await call('inspect-pause', ownedFlags ?? await runFlags(binding));
      if (blocker?.action === 'complete') {
        binding.pendingAction = null;
        if (blocker.status === 'published' && binding.lastAction?.status === 'reading_complete') {
          await save(binding, host);
          return { ...binding.lastAction, publication: { status: 'published' } };
        }
        const result = pending(binding, { ...blocker, run_id: binding.runId });
        await save(binding, host);
        return result;
      }
    }
    const selected = binding.pendingAction;
    if (selected && !pauseReply) {
      if (selected.port === 'opencode-go') {
        if (binding.externalActionResolved !== selected.action_id) return shortAction(selected);
      } else {
        const observed = binding.roleDispatches?.find(row => row.action.action_id === selected.action_id);
        if (!observed) return shortAction(selected);
        if (!observed.received) return shortAction({ action: 'reconcile', code: 'APA_ROLE_RETURN_UNAVAILABLE', action_id: selected.action_id });
      }
    }
    if (!pauseReply && await executionExists(binding)) {
      const recovered = await recoverUnissued(binding, host);
      if (recovered) return recovered;
    }
    const flags = [...(ownedFlags ?? await runFlags(binding)), '--export-dir', exportDir(binding), ...await runtimeFlags(binding, host)];
    const result = await call(command, pauseReply ? [...flags, '--pause-reply', '-'] : flags, { input: pauseReply });
    if (result.kind === 'accept-translation') await explainTranslationAcceptance(binding, result);
    const action = pending(binding, result);
    if (result.action === 'provide-input' && result.kind === 'review-scope') {
      const remaining = result.summary?.budget?.remaining_total;
      Object.assign(action, await reviewScopeStep(binding, host.getSession, remaining > 0));
      if (action.next_operation === 'annotate-review-scope' && remaining === 0
        && (await reviewScopeStep(binding, host.getSession, true)).next_operation === 'resume-role') {
        action.verifier_resume = { operation: 'inspect-continuation', resume_verifier: true };
      }
    }
    const short = await boundResponse(binding, action);
    binding.lastAction = short;
    if (result.status === 'reading_complete' && result.publishable === false && result.summary) {
      await publication.rememberReviewed(binding, host);
    }
    if (result.kind === 'runtime-drift') {
      const repair = await runtimeRepairOffer(binding, host);
      await save(binding, host);
      return repair ? bounded({ ...short, ...repair }) : short;
    }
    if (result.action === 'complete' && result.status === 'completed_with_limits'
      || result.action === 'await-user' && result.kind === 'authorize-continuation'
      || result.action === 'reconcile' && result.continuation?.can_continue) {
      const continuation = await inspectContinuation(binding, host, result.continuation);
      const outer = { ...fields(short, ['action', 'kind', 'status', 'code', 'run_id', 'publishable']),
        ...fields(continuation, ['action', 'kind', 'message', 'next_operation']) };
      if (fits({ ...outer, continuation })) return { ...outer, continuation };
      return { ...outer, continuation: await shortContinuation(binding, continuation) };
    }
    await save(binding, host);
    return short;
  }

  async function consumePause(binding, { messageID, sessionID, text, pauseID }, host) {
    if (sessionID !== binding.sessionID || text?.trim() !== '继续' || typeof messageID !== 'string' || !messageID || !pauseID) fail('APA_OPENCODE_PAUSE_REPLY_INVALID');
    const response = await inspectPause(binding);
    const pause = response.pause;
    if (!pause || pause.pause_id !== pauseID || pause.host_session_id && pause.host_session_id !== sessionID) fail('APA_OPENCODE_PAUSE_REPLY_INVALID');
    return next(binding, host, 'next', {
      mode: 'relayed',
      run_id: pause.run_id,
      boundary_id: pause.boundary_id,
      pause_id: pause.pause_id,
      user_reply: text,
      host_session_id: sessionID,
      message_ref: messageID,
    });
  }

  async function recordEvent(binding, event, { rawResult, host } = {}) {
    const flags = await runFlags(binding);
    const scopeRecord = binding.roleDispatches?.find(row => row.action.action_id === event.action_id);
    if (event.kind === 'continuation-intent') {
      const scope = scopeRecord?.scope;
      if (scope?.role === 'results' && scope.resultRoot) {
        event = { ...event, message: event.message + '\n先在当前 Results 子会话调用 apa_reading_role 的 describe-assignment，读取本次返回的材料和裁图说明。用 render-regions 完成尚缺的裁图，通过 write-output 写入指定的资源清单，将回执中的 resource_manifest 填入 Results 产物。已有草稿沿用，按本次实际工具回执判断进度。' };
      }
      if (scope?.role === 'integration') {
        event = { ...event, message: event.message + '\n先用 describe-assignment 查看本次交接说明。若已有整合草稿且有已验收图件清单，调用 apa_reading_role 的 sync-visual-handoff 同步草稿的图件来源字段。按工具回执处理；保留既有科学裁决，完成后由主会话 collect 验收。' };
      }
      if (scope?.role === 'translation') {
        event = { ...event, message: event.message + '\n先用 describe-assignment 核对本次续接操作。按返回的当前授权操作修正原译稿，并交回主会话 collect。' };
      }
      if (scope?.role === 'english-writer' || scope?.role === 'chinese-writer') {
        const diagnosis = await writerApplicationIssue(binding, event.action_id).catch(() => null);
        if (diagnosis) event = { ...event, message: event.message + '\n' + diagnosis };
      }
    }
    if (!['terminate', 'runtime-evidence', 'inspect-runtime-rebind', 'rebind'].includes(event.kind)) flags.push(...await runtimeFlags(binding, host));
    if (rawResult === undefined) {
      const result = await call('event', [...flags, '--input', '-'], { input: event });
      if (result.kind === 'accept-translation') await explainTranslationAcceptance(binding, result);
      return result;
    }
    const location = await controlFile(await assertRoot(), working(binding), 'event', event);
    const raw = Buffer.isBuffer(rawResult) || typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult);
    if (!raw || raw.length === 0) fail('APA_OPENCODE_HOST_RECEIPT_EMPTY');
    const scope = scopeRecord?.scope;
    const draft = event.kind === 'result' && scope?.role === 'reading-editor' && scope.task?.task_id === 'presentation'
      ? await ownedFile(binding.runRoot, scope.nativePath).then(path => readFile(path)).catch(() => null)
      : null;
    try {
      return await call('event', [...flags, '--input', location, '--raw-result', '-', '--export-dir', exportDir(binding)], { input: raw });
    } catch (error) {
      const recovery = error.details?.recovery;
      if (draft && !recovery?.validation && recovery?.action === 'continuation-intent'
          && recovery.action_id === event.action_id && recovery.code === error.code && editorLocationFields.has(error.code)) {
        const validation = await editorValidationLocation(binding, scopeRecord, draft, error.code).catch(() => null);
        if (validation) recovery.validation = validation;
      }
      if (event.kind === 'result' && error.code === 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID') {
        const diagnosis = scope?.role === 'translation' && recovery?.action === 'continuation-intent' && recovery.knowledge_id && recovery.section_id
          ? '请沿原 Translation 句柄续接，在小节 ' + recovery.section_id + ' 恢复知识链接 apa-knowledge:' + recovery.knowledge_id + '，提交后 collect。'
          : scope?.role === 'translation'
          ? (await translationLinkIssue(scope).catch(() => null))?.message
          : await writerApplicationIssue(binding, event.action_id).catch(() => null);
        if (diagnosis) error.message += '：' + diagnosis;
      }
      throw error;
    }
  }

  async function editorValidationLocation(binding, record, draft, code) {
    const descriptor = await inspectAction(binding, record.action);
    if (descriptor.assignment.role !== 'reading-editor' || descriptor.assignment.task_id !== 'presentation') return;
    const path = await ownedFile(binding.runRoot, resolve(binding.runRoot, descriptor.assignment.native_path));
    if (path !== record.scope.nativePath || (await lstat(path)).nlink !== 1 || !draft.equals(await readFile(path))) return;
    const { payload } = await frozenPayload(descriptor);
    const { views, presentation, output_schema } = payload;
    const editor = JSON.parse(draft.toString('utf8'));
    if (!Array.isArray(views) || !presentation || editor.schema_version !== output_schema) return;
    const validator = await ownedFile(descriptor.codeRoot, join(descriptor.codeRoot, 'scripts/v3/reading-first-editor.mjs'));
    const result = await runNode(['--input-type=module', '--eval', [
      "import { readFileSync } from 'node:fs'",
      "const { validateReadingFirstEditor } = await import(process.argv[1])",
      "let result = {}",
      "try { validateReadingFirstEditor(JSON.parse(readFileSync(0, 'utf8'))) }",
      "catch (error) { result = { code: error.code, details: error.details } }",
      "process.stdout.write(JSON.stringify(result))",
    ].join('\n'), pathToFileURL(validator).href], {
      input: { editor, views, presentation, ...descriptor.editorValidationOptions },
    });
    if (result.code !== code) return;
    const keys = editorLocationFields.get(code);
    if (keys.every(key => typeof result.details?.[key] === 'string' && result.details[key].length > 0
      && result.details[key].length <= 200)) return fields(result.details, keys);
  }

  async function explainTranslationAcceptance(binding, result) {
    if (['READING_TRANSLATION_RESULT_REQUIRED', 'READING_TRANSLATION_FINALIZE_REQUIRED'].includes(result.code)) return;
    const record = binding.roleDispatches?.findLast(row => row.scope?.role === 'translation' && !row.accepted && !row.rejected);
    const issue = await translationLinkIssue(record?.scope).catch(() => null);
    result.message = issue?.locked ? issue.message : '请由主会话调用 apa_reading_role 的 collect 校验译稿。';
    if (issue?.locked) result.code = 'APA_TRANSLATION_LOCKED_KNOWLEDGE_LINK_MISSING';
  }

  async function writerApplicationIssue(binding, actionID) {
    const record = binding.roleDispatches?.find(row => row.action.action_id === actionID);
    if (!['english-writer', 'chinese-writer'].includes(record?.scope?.role)) return null;
    const descriptor = await inspectAction(binding, record.action);
    const { payload } = await frozenPayload(descriptor);
    const presentation = payload?.handoff?.presentation;
    if (!presentation) return null;
    const draftPath = await ownedFile(binding.runRoot, record.scope.nativePath);
    const validator = await ownedFile(descriptor.codeRoot, join(descriptor.codeRoot, 'scripts/v3/reading-first-knowledge.mjs'));
    const result = await runNode([fileURLToPath(new URL('./writer-application-check.mjs', import.meta.url)), validator, draftPath], { input: presentation });
    if (!result.knowledge_id) return null;
    return '冻结校验器拒收知识节点 ' + result.knowledge_id + ' 的 application_section_ids（' + result.section_ids.join('、') +
      '）。逐节核对是否实际讲解了该节点。确有讲解时，用 placements.knowledge 标明 id、section_id 和从 0 起的 after_paragraph，或采用已有的正文知识链接。声明的小节须按正文顺序排列。请直接修订原草稿并提交。';
  }

  async function executeExternal(binding, action, host) {
    if (action?.action_id !== binding.pendingAction?.action_id || action?.port !== 'opencode-go' ||
        action.host_action !== 'apa.opencode-go.execute') fail('APA_OPENCODE_EXTERNAL_ACTION_INVALID');
    const result = await call('execute-external', [...await runFlags(binding), '--action-id', action.action_id, ...await runtimeFlags(binding, host)]);
    if (result.status === 'observed') {
      binding.externalActionResolved = action.action_id;
      binding.externalCompleted = [...new Set([...(binding.externalCompleted ?? []), action.action_id])];
      await save(binding, host);
    }
    return bounded(fields(result, ['action', 'kind', 'status', 'code', 'reason', 'action_id', 'recorded', 'accepted', 'retry_at']));
  }

  async function trustedAction(binding, action = binding.pendingAction) {
    await runFlags(binding);
    if (!action?.action_id || String(action.action_id).length > 512) fail('APA_OPENCODE_ACTION_REQUIRED');
    const name = action.action_id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'action';
    const path = join(exportDir(binding), name + '-' + digest(action.action_id).slice(0, 16) + '.json');
    const stored = await optional(ownedFile(await assertRoot(), path).then(readJson));
    if (stored && (stored.run_id !== binding.runId || stored.action_id !== action.action_id)) fail('APA_OPENCODE_ACTION_MISMATCH');
    return stored ?? action;
  }

  async function inspectAction(binding, action = binding.pendingAction) {
    const frozen = await trustedAction(binding, action);
    const runRoot = binding.runRoot;
    const state = (await readJson(await ownedFile(runRoot, statePath(binding)))).data;
    if (state?.prepared?.runControl?.run_id !== binding.runId) fail('APA_OPENCODE_RUN_BINDING_INVALID');
    const prepared = state.prepared;
    const setup = prepared.runControl.reading_first_binding.configured_setup;
    const actionId = frozen.original_action_id ?? frozen.action_id;
    let request, assignment, payload, continuation, originalObservation, checkpoint;
    for (const [role, entry] of Object.entries(state.entries ?? {})) {
      const match = [entry, entry.correction].find(row => row?.request?.emittedStep?.action_id === actionId);
      if (!match) continue;
      request = match.request;
      assignment = match.task ?? request.task ?? state.tasks[role];
      originalObservation = match.observation?.raw ?? match.observation;
      break;
    }
    if (frozen.execution_id) continuation = state.executionLedger?.find(row => row.execution_id === frozen.execution_id);
    if (!request || frozen.execution_id && !continuation) {
      const control = join(runRoot, 'control');
      const entries = (await readdir(control)).filter(name => /^reading-checkpoint-\d+\.json$/.test(name))
        .sort((a, b) => Number(/\d+/.exec(b)[0]) - Number(/\d+/.exec(a)[0]));
      for (const name of entries) {
        const artifact = await readJson(await ownedFile(runRoot, join(control, name)));
        checkpoint = artifact.state?.request_entries ? artifact : artifact.snapshot?.state?.request_entries ? artifact.snapshot : undefined;
        if (!checkpoint) continue;
        const match = checkpoint.state.request_entries.find(row => row.request.emittedStep.action_id === actionId);
        if (!match) continue;
        request = match.request;
        assignment = request.task;
        payload = match.payload;
        originalObservation = match.events?.host_observation?.payload;
        continuation = checkpoint.state.executionLedger?.find(row => row.execution_id === frozen.execution_id);
        break;
      }
    }
    if (!request || !assignment || frozen.execution_id && !continuation) fail('APA_OPENCODE_ACTION_UNREGISTERED');
    const executed = await runNode(['--input-type=module', '--eval', [
      "const cli = await import(process.argv[1])",
      "const execution = await cli.readReadingSessionExecution(process.argv[2])",
      "process.stdout.write(JSON.stringify({ manifest: execution?.manifest, runId: execution?.runId }))",
    ].join('\n'), pathToFileURL(sessionCli).href, runRoot]);
    if (executed.runId !== binding.runId || !executed.manifest) fail('APA_OPENCODE_RUNTIME_BINDING_INVALID');
    return {
      action: frozen,
      assignment,
      request,
      payload,
      originalObservation,
      continuation,
      manifest: executed.manifest,
      codeRoot: executed.manifest.code_root,
      ...(assignment.role === 'reading-editor' ? { editorValidationOptions: {
        expandedMethodIndex: setup?.expanded_method_index,
        stagedResearchMap: setup?.staged_research_map,
      } } : {}),
      runRoot,
      parseRoot: prepared.paths.parseRoot,
      candidateRoot: checkpoint?.state.candidateInventories?.at(-1)?.outputRoot ?? prepared.paths.candidateRoot,
      resultsManifest: state.results_resources?.resource_manifest,
      sources: prepared.scientificInput.sources,
      python: setup?.parser?.python,
      nodePath: await getNodePath(),
    };
  }

  async function attachMember(binding, host) {
    const root = await assertRoot();
    const session = await host?.getSession?.(binding.sessionID);
    if (session?.id !== binding.sessionID || session.fork || session.parentID ||
      binding.batchPrepared && binding.batchId === binding.batchMember.batchId) fail('APA_OPENCODE_BATCH_MEMBER_INDEPENDENT_REQUIRED');
    const member = await batchMembers.read(root, binding.batchMember);
    if (member.status === 'source-conflict' || binding.sourceConflict) {
      binding.sourceConflict = member.status === 'source-conflict' ? member : null;
      await save(binding, host);
    }
    if (member.status !== 'prepared') return { member };
    const actualModel = modelSelector(host?.hostContext?.model ?? session.model);
    if (!actualModel) fail('APA_OPENCODE_CURRENT_MODEL_UNKNOWN');
    if (actualModel.replace(/#default$/, '') !== member.options.sessionContext.model.replace(/#default$/, '')) fail('APA_OPENCODE_BATCH_FROZEN_MODEL_REQUIRED');
    if (member.started && !binding.batchMemberAttachment) {
      return { member: { status: 'reconcile', run_id: member.run_id, reason: 'APA_OPENCODE_BATCH_MEMBER_HOST_ASSOCIATION_REQUIRED' } };
    }
    if (binding.runId && binding.runId !== member.run_id ||
      binding.runRoot && binding.runRoot !== member.run_root) fail('APA_OPENCODE_BATCH_MEMBER_ASSOCIATION_CONFLICT');
    const owner = await claimBatchMember({
      root, selection: binding.batchMember, member, sessionID: binding.sessionID, activationMessageID: binding.activationMessageID,
    });
    binding.runId = member.run_id;
    binding.runRoot = member.run_root;
    binding.sourcePaths = member.sources.map(source => source.path);
    binding.sourceGrouping = { basis: member.source_grouping?.basis ?? 'batch-record', language_hint: member.source_grouping?.language_hint,
      sources: member.sources.map(({id, path, sha256}) => ({id, path, sha256})) };
    binding.batchMemberHostApiAuthorization = member.options.hostApiAuthorization ?? null;
    binding.batchMemberAttachment = { runRoot: member.run_root, batchRunSha256: member.batch_run_sha256 };
    await save(binding, host);
    return { member, owner };
  }

  async function prepare(binding, host) {
    if (!binding.activationConfirmed) fail('APA_OPENCODE_INPUT_NOT_ADMITTED');
    if (binding.batchId && binding.supplementGrouping) {
      const root = await assertRoot();
      await regroupBatchSources({ root, binding, batchMembers });
      binding.supersededBatchId = binding.batchId;
      binding.sourceMode = 'supplements';
      binding.sourcePaths = binding.supplementGrouping.sourcePaths;
      delete binding.supplementGrouping;
      delete binding.batchId;
      delete binding.batchPrepared;
      delete binding.runId;
      delete binding.preparationStatus;
      await save(binding, host);
    }
    const attachment = binding.batchMember ? await attachMember(binding, host) : undefined;
    const member = attachment?.member;
    if (member && member.status !== 'prepared') return { result: member };
    if (member?.started) return { result: { status: 'already-started', run_id: member.run_id } };
    if (needsGrouping(binding)) return { result: inspection };
    if (!member && (binding.sourceMode === 'batch' || binding.sourcePaths?.length > 1 && binding.sourceMode !== 'supplements')) {
      return { result: { status: 'batch-required' } };
    }
    binding.runId ??= 'apa-oc-' + digest(JSON.stringify([binding.sessionID, binding.activationMessageID])).slice(0, 24);
    await save(binding, host);
    const runtime = await refreshEvidence(binding, host).catch(error => { if (!missing(error)) throw error; });
    const authorized = member?.options ?? trustedBudget(binding);
    let budget = authorized;
    if (budget && !member) {
      const config = await optional(readJson(join(directory, 'config', 'apa.local.json')));
      budget = readingBudget(budget, config?.reading?.presentation_mode);
      if (budget.status === 'await-budget') {
        binding.preparationStatus = budget;
        await save(binding, host);
        return { result: budget };
      }
    }
    const inputBinding = member ? { ...binding,
      activationMessageID: attachment.owner.activation_message_id,
      batchMemberCodeRoot: member.code_root,
      batchMemberConfigurationFingerprint: member.configuration_fingerprint,
      batchMemberSourceLanguage: member.options.sourceLanguage,
    } : binding;
    const result = await preparation.prepare(inputBinding, { host: runtime, budget, runId: binding.runId });
    if (budget?.maxCalls !== authorized?.maxCalls) {
      result.budget = { requested_tasks: authorized.maxCalls, max_calls: budget.maxCalls, max_total_calls: budget.maxTotalCalls };
    }
    binding.preparationStatus = prepareSummary(result);
    if (result.status === 'ready') {
      if (member) {
        if (result.runRoot !== member.run_root) fail('APA_OPENCODE_BATCH_MEMBER_ASSOCIATION_CONFLICT');
        if (member.paper_id) result.scientificInput.identity.paper_id = member.paper_id;
      } else binding.runRoot = await checkRunRoot(await assertRoot(), result.runRoot, binding.runId);
    }
    await save(binding, host);
    return { result, budget, member };
  }

  async function create(binding, host) {
    if (binding.batchMember && !binding.batchMemberAttachment) {
      const { member } = await attachMember(binding, host);
      if (member.status !== 'prepared') return prepareSummary(member);
    }
    if (await executionExists(binding)) return next(binding, host, 'resume');
    const { result, budget, member } = await prepare(binding, host);
    if (result.status !== 'ready') return prepareSummary(result);
    const runtime = await refreshEvidence(binding, host, result);
    const model = runtime?.hostProfile.session.model;
    if (!budget || !model) return { status: 'setup-required', code: 'APA_OPENCODE_CURRENT_MODEL_UNKNOWN' };
    if (member && model !== member.options.sessionContext.model) return {
      status: 'setup-required', code: 'APA_OPENCODE_BATCH_FROZEN_MODEL_REQUIRED', model: member.options.sessionContext.model,
    };
    const { perPaper, ...allowedBudget } = budget;
    const config = await readJson(join(await assertRoot(), 'config', 'apa.local.json'));
    const externalRoles = Object.keys(externalChoices(config, result.sourceLanguage));
    const externalApiAuthorization = externalRoles.length ? trustedExternalAuthorization(binding, externalRoles) : undefined;
    if (externalRoles.length && !externalApiAuthorization) return { status: 'await-external-authorization', roles: externalRoles };
    const hostChoices = selectedHostRoles(config, result.sourceLanguage);
    const hostApiAuthorization = binding.batchMemberHostApiAuthorization ?? hostApiApproval(binding, hostChoices, result.scientificInput.sources.map(source => source.path));
    if (Object.keys(hostChoices).length && !hostApiAuthorization) return { status: 'await-host-authorization', roles: Object.keys(hostChoices) };
    const input = {
      ...allowedBudget,
      ...(member ? {} : registeredSourceRepairs),
      repoRoot: await assertRoot(),
      runId: binding.runId,
      scientificInput: result.scientificInput,
      sourceLanguage: result.sourceLanguage,
      sciencePayloads: result.sciencePayloads,
      sessionContext: member?.options.sessionContext ?? { model },
      hostProfile: runtime.hostProfile,
      evidence: runtime.evidence,
      ...(externalApiAuthorization ? { externalApiAuthorization } : {}),
      ...(hostApiAuthorization ? { hostApiAuthorization } : {}),
    };
    const output = await boundResponse(binding, pending(binding, await call('create', ['--input', '-', '--export-dir', exportDir(binding)], { input })));
    binding.lastAction = output;
    await save(binding, host);
    return output;
  }

  // Connected groups must move together when an old primary becomes a shared attachment.
  function regroupComponents(previous, next) {
    const paths = paper => [paper.pdf, ...(paper.supplements ?? [])];
    const used = new Set();
    const changed = next.map((paper, index) => {
      const same = previous.findIndex((old, pos) => !used.has(pos) && JSON.stringify(paths(old)) === JSON.stringify(paths(paper)));
      if (same >= 0) used.add(same);
      return { index, same, files: paths(paper) };
    });
    const unchanged = new Set(changed.filter(row => row.same >= 0).map(row => row.same));
    const remaining = changed.filter(row => row.same < 0).map(row => ({indices: [row.index],
      originals: previous.flatMap((old, index) => !unchanged.has(index) && paths(old).some(file => row.files.includes(file)) ? [index] : [])}));
    const components = [];
    while (remaining.length) {
      const group = remaining.shift();
      for (let pos = 0; pos < remaining.length;) {
        const other = remaining[pos];
        if (other.originals.some(id => group.originals.includes(id))) {
          group.indices.push(...other.indices);
          group.originals = [...new Set([...group.originals, ...other.originals])];
          remaining.splice(pos, 1);
          pos = 0;
        } else pos++;
      }
      components.push(group);
    }
    return {changed, components};
  }

  async function regroupMembers(root, cli, binding, host) {
    const {papers, messageID} = binding.regroupRequest;
    const previous = binding.regroupRequest.previousPapers ?? binding.papers ?? binding.sourcePaths.map(pdf => ({pdf, supplements: []}));
    const {changed, components} = regroupComponents(previous, papers);
    const originals = binding.regroupRequest.previousSelections ?? previous.map((_, index) => ({batchId: binding.batchId, memberIndex: index + 1}));
    const selections = changed.map(row => row.same < 0 ? null : originals[row.same]);
    for (const group of components) {
      const replacementBatchId = 'batch-oc-' + digest(JSON.stringify([binding.batchId, messageID, group.indices])).slice(0, 24);
      try {
        if (!group.originals.length) fail('APA_OPENCODE_BATCH_REGROUPING_SOURCES_CHANGED');
        const previousMembers = group.originals.map(i => originals[i]);
        if (previousMembers.some(member => !member?.batchId || member.blocked)
          || new Set(previousMembers.map(member => member.batchId)).size > 1) fail('APA_OPENCODE_BATCH_REGROUPING_SOURCES_CHANGED');
        await batchMembers.supersedeGroup(root, previousMembers,
          {originSessionID: binding.sessionID, messageID, replacementBatchId});
        const child = {...binding, batchId: replacementBatchId, runId: replacementBatchId, batchPrepared: false,
          regroupRequest: null, regroupSelections: null, replacement: true, sourceMessageID: messageID,
          papers: group.indices.map(i => papers[i]), sourceMode: 'batch'};
        const prepared = await batch(child, {...host, saveBinding: async () => {}}, 'batch-prepare');
        group.indices.forEach((i, index) => {
          selections[i] = {batchId: replacementBatchId, memberIndex: index + 1,
            ...(prepared.paper_count ? {} : {blocked: prepared.status})};
        });
      } catch (error) {
        for (const i of group.indices) selections[i] = {blocked: error.code ?? 'APA_OPENCODE_BATCH_REGROUPING_FAILED',
          previous_members: group.originals.map(pos => pos + 1)};
      }
    }
    binding.regroupSelections = selections;
    await save(binding, host);
    return regroupStatus(root, cli, binding, host);
  }

  async function regroupStatus(root, cli, binding, host, index, offset = 0) {
    const results = new Map();
    const papers = [];
    for (const selection of binding.regroupSelections) {
      if (selection.blocked) { papers.push({status: 'blocked', error: selection.blocked, selection}); continue; }
      if (!results.has(selection.batchId)) results.set(selection.batchId,
        await runNode([cli, 'status', '--root', root, '--batch', selection.batchId], {acceptPartial: true}));
      const result = results.get(selection.batchId);
      papers.push({...result.papers[selection.memberIndex - 1], selection});
    }
    return batchProjection({batch_id: binding.batchId, papers,
      publication_complete: papers.length > 0 && papers.every(row => row.verification?.status === 'passed')}, index, offset, root, host);
  }

  async function batch(binding, host, operation, index, offset = 0) {
    const root = await assertRoot();
    const cli = join(root, 'scripts', 'v3', 'reading-batch-cli.mjs');
    if (operation === 'batch-status') {
      const id = binding.batchId ?? binding.batchMember?.batchId ?? binding.supersededBatchId;
      if (!id) fail('APA_OPENCODE_BATCH_NOT_PREPARED');
      if (binding.batchMember && index !== undefined && index !== binding.batchMember.memberIndex) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
      if (await batchMembers.isSuperseded(root, id)) return { batch_id: id, status: 'superseded',
        message: '该批次已归并为原会话中的单篇阅读。请在原会话继续。' };
      if (binding.regroupSelections && !binding.batchMember) return regroupStatus(root, cli, binding, host, index, offset);
      if (binding.batchMember && offset) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
      const status = await runNode([cli, 'status', '--root', root, '--batch', id], { acceptPartial: true });
      return batchProjection(status, index ?? binding.batchMember?.memberIndex, offset, root, host);
    }
    if (operation === 'batch-prepare') {
      if (binding.batchMember) fail('APA_OPENCODE_BATCH_MEMBER_INDEPENDENT_REQUIRED');
      if (binding.supplementGrouping || binding.sourceMode === 'supplements') return prepareSummary({ status: 'single-reading' });
      if (needsGrouping(binding)) return inspection;
      const budget = trustedBudget(binding);
      if (!budget?.perPaper) return { status: 'await-budget', message: '请在本会话回复“授权每篇阅读 N 次任务，总调用 M 次”。' };
      if (binding.regroupRequest) return regroupMembers(root, cli, binding, host);
      const groups = binding.papers ?? [];
      if (!binding.batchPrepared && (groups.length < (binding.replacement ? 1 : 2) || groups.some(({pdf, supplements = []}) => !isAbsolute(pdf) || !/\.pdf$/i.test(pdf)
        || supplements.some(path => !isAbsolute(path) || !/\.(?:pdf|docx)$/i.test(path))))) fail('APA_OPENCODE_BATCH_SOURCES_REQUIRED');
      const session = await host?.getSession?.(binding.sessionID);
      const model = modelSelector(host?.hostContext?.model ?? binding.hostContext?.model ?? session?.model);
      if (!model) fail('APA_OPENCODE_CURRENT_MODEL_UNKNOWN');
      binding.batchId ??= 'batch-oc-' + digest(JSON.stringify([binding.sessionID, binding.activationMessageID])).slice(0, 24);
      binding.runId ??= binding.batchId;
      await save(binding, host);
      await markBatchOrigin(root, binding.batchId, binding.sessionID);
      if (!binding.batchPrepared) {
        const runtime = await refreshEvidence(binding, host).catch(error => { if (!missing(error)) throw error; });
        const config = await readJson(join(root, 'config', 'apa.local.json'));
        const effective = readingBudget(budget, config.reading?.presentation_mode);
        if (effective.status === 'await-budget') return effective;
        const { perPaper, ...allowedBudget } = effective;
        const hostChoices = selectedHostRoles(config);
        const needsHost = Object.keys(hostChoices).length > 0;
        const scoped = [];
        let missingHostScope = false;
        for (const {pdf, supplements = []} of groups) {
          const canonical = needsHost ? await batchMembers.sourceScopes(root, [pdf, ...supplements]) : [];
          const complete = needsHost && canonical.every(Boolean);
          const allowed = complete ? hostApiApproval(binding, hostChoices, canonical) : undefined;
          if (complete && !allowed) missingHostScope = true;
          const groupingIdentity = binding.groupingIdentity?.[pdf];
          scoped.push({pdf, supplements, ...(groupingIdentity ? {groupingIdentity,
            firstPageHint: binding.mainLanguageHints?.[pdf], groupingHashes: [pdf, ...supplements].map(path => binding.groupedHashes[path])} : {}), sourceMessageId: binding.sourceMessageID ?? binding.activationMessageID,
            ...(allowed ? {hostApiAuthorization: allowed} : {})});
        }
        if (missingHostScope) {
          return { status: 'await-host-authorization', roles: Object.keys(hostChoices) };
        }
        const file = await controlFile(root, working(binding), 'batch-manifest', {
          schema_version: 'reading-batch-request-1.0',
          batchId: binding.batchId,
          defaults: { ...allowedBudget, ...registeredSourceRepairs, sessionContext: { model }, hostProfile: runtime?.hostProfile },
          papers: scoped,
        });
        const prepared = await runNode([cli, 'prepare', '--root', root, '--batch', binding.batchId,
          '--manifest', file], { acceptPartial: true })
          .catch(error => { if (error.code !== 'READING_BATCH_ALREADY_EXISTS') throw error; });
        binding.batchPrepared = true;
        await save(binding, host);
        if (prepared) return dispatchPrepared(root, prepared, host);
      }
    }
    return dispatchPrepared(root, await runNode([cli, 'status', '--root', root, '--batch', binding.batchId], { acceptPartial: true }), host);
  }

  async function dispatchPrepared(root, result, host) {
    for (const [index, row] of result.papers.entries()) {
      if (row.status !== 'prepared') continue;
      try {
        row.dispatch = await batchMembers.dispatch(root, {batchId: result.batch_id, memberIndex: index + 1}, host);
      } catch (error) {
        row.dispatch = { status: 'blocked', code: error.code ?? 'APA_OPENCODE_BATCH_DISPATCH_FAILED' };
      }
    }
    return batchProjection(result, undefined, 0, root, host);
  }

  async function batchProjection(result, index, offset, root, host) {
    const rows = result.papers.map(row => ({
      ...fields(row, ['run_id', 'source_paths', 'status', 'stage', 'budget',
        'pending_decision', 'next_action', 'error', 'match_basis', 'error_details_ref', 'selection', 'publication_queue', 'verification', 'dispatch']),
    }));
    if (index !== undefined && (!Number.isSafeInteger(index) || index < 1 || index > rows.length)) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= rows.length || (index !== undefined && offset)) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
    const page = { batch_id: result.batch_id, paper_count: rows.length, publication_complete: result.publication_complete === true };
    const start = index === undefined ? offset : index - 1;
    const chunk = [];
    for (let pos = start; pos < Math.min(rows.length, start + (index === undefined ? 8 : 1)); pos++) {
      const row = rows[pos];
      const association = row.run_id && await batchMembers.association(root,
        row.selection ?? {batchId: result.batch_id, memberIndex: pos + 1}, row.run_id);
      if (association) row.association = association;
      if (row.status === 'prepared' && association?.status === 'unclaimed' && (!row.dispatch || row.dispatch.status === 'manual')) {
        row.resume_input = '用 APA 阅读批次 ' + (row.selection?.batchId ?? result.batch_id) + ' 第 ' + (row.selection?.memberIndex ?? pos + 1) + ' 篇';
      }
      if (association?.status === 'claimed' && host?.batchMemberSummary) {
        const summary = await host.batchMemberSummary(association.session_id, row.run_id);
        if (summary) row.candidate = summary;
      }
      if (!fits({...page, papers: [...chunk, row], next_offset: pos + 1})) {
        if (chunk.length) break;
        chunk.push({...fields(row, ['run_id', 'status', 'stage']), detail_ref: '.runtime/apa-reading-batches/' + result.batch_id + '.json'});
      } else chunk.push(row);
    }
    if (index !== undefined) return {...page, member_index: index, paper: chunk[0]};
    return {...page, papers: chunk, ...(start + chunk.length < rows.length ? {next_offset: start + chunk.length} : {})};
  }

  async function inspectRebind(binding, host, proposalPath, { onlyWhenSupported = false } = {}) {
    const report = await recordEvent(binding, { kind: 'inspect-runtime-rebind' }, { host });
    const target = report.current_runtime_fingerprint;
    if (onlyWhenSupported && (!target || target === report.previous_runtime_fingerprint)) return;
    if (target && target === report.previous_runtime_fingerprint && !proposalPath) {
      return { run_id: binding.runId, status: 'current', next_operation: 'next', message: '本篇已经使用当前运行时。调用 next 处理阅读待办。' };
    }
    const root = await assertRoot();
    const evidenceRoot = join(root, 'Eval', 'engineering');
    let registered;
    let releaseEvidence;
    let paths = onlyWhenSupported ? [] : options.rebindTestEvidence ?? [];
    if (proposalPath !== undefined) {
      const path = await ownedFile(evidenceRoot, resolve(root, proposalPath));
      registered = JSON.parse(await readFile(path, 'utf8'));
      if (!Array.isArray(registered?.approval?.test_evidence) || !registered.approval.test_evidence.length ||
          'sha256:' + digest(JSON.stringify(registered.approval)) !== registered.proposal) fail('APA_OPENCODE_REBIND_PROPOSAL_INVALID');
      paths = registered.approval.test_evidence.map(row => row.path);
    } else if (!paths.length && /^sha256:[a-f0-9]{64}$/.test(target ?? '')) {
      const file = join(evidenceRoot, 'runtime-rebind-tests', target.slice(7) + '.json');
      const verifiedPath = await optional(ownedFile(evidenceRoot, file));
      if (verifiedPath) {
        const release = await readJson(verifiedPath);
        if (release.runtime_fingerprint !== target || !Array.isArray(release.test_evidence) ||
            !release.test_evidence.length || release.test_evidence.some(row =>
              !row || typeof row.path !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(row.sha256) ||
              !Number.isSafeInteger(row.byte_length) || row.byte_length <= 0)) fail('APA_OPENCODE_REBIND_TEST_EVIDENCE_INVALID');
        releaseEvidence = release.test_evidence;
        paths = releaseEvidence.map(row => row.path);
      }
    }
    const testEvidence = await Promise.all(paths.map(async path => {
      const absolute = resolve(root, path);
      const bytes = await readFile(await ownedFile(evidenceRoot, absolute));
      return { path: absolute, sha256: 'sha256:' + digest(bytes), byte_length: bytes.length };
    }));
    if (releaseEvidence && testEvidence.some((row, index) =>
      row.sha256 !== releaseEvidence[index].sha256 || row.byte_length !== releaseEvidence[index].byte_length)) {
      fail('APA_OPENCODE_REBIND_TEST_EVIDENCE_INVALID');
    }
    const approval = { run_id: binding.runId, ...fields(report, ['checkpoint_fingerprint', 'previous_runtime_fingerprint',
      'current_runtime_fingerprint', 'changed_files']), test_evidence: testEvidence };
    if (!testEvidence.length) {
      if (onlyWhenSupported) return;
      binding.rebindProposal = null;
      await save(binding, host);
      return { ...fields(approval, ['run_id', 'checkpoint_fingerprint', 'previous_runtime_fingerprint', 'current_runtime_fingerprint']),
        test_evidence: [], code: 'APA_OPENCODE_REBIND_TEST_EVIDENCE_REQUIRED',
        message: '用 next 核对当前业务待办。当前目标运行时尚无已登记的重绑测试证据。' };
    }
    const proposal = 'sha256:' + digest(JSON.stringify(approval));
    if (registered && proposal !== registered.proposal) fail('APA_OPENCODE_REBIND_PROPOSAL_MISMATCH');
    binding.rebindProposal = { approval, proposal };
    await save(binding, host);
    if (releaseEvidence) return { ...fields(approval, ['run_id', 'previous_runtime_fingerprint', 'current_runtime_fingerprint', 'checkpoint_fingerprint']),
      kind: 'runtime-rebind', proposal, approval_reply: '批准重绑 ' + proposal,
      changed_file_count: approval.changed_files?.length ?? 0, test_evidence: testEvidence,
      message: '已根据本次检查点、代码差异和已验证的测试记录生成重绑提案。请展示摘要及批准语句。批准后调用 rebind，再用 resume 生成阅读待办。' };
    if (registered) return { run_id: binding.runId, proposal, proposal_path: proposalPath,
      evidence_count: testEvidence.length, message: '已核对提案、当前运行及测试证据。可回复“批准重绑 ' + proposal + '”。' };
    return bounded({ ...approval, proposal, message: '核对本次差异及测试证据后，可回复“批准重绑 ' + proposal + '”。' });
  }

  async function rebind(binding, host) {
    const reply = /^批准重绑 (sha256:[a-f0-9]{64})(?: (Eval\/engineering\/[^\r\n]+\.json))?$/u;
    const message = lastMessage(binding, reply);
    const approval = message?.text.match(reply);
    if (approval?.[2]) await inspectRebind(binding, host, approval[2]);
    else if (approval && binding.rebindProposal?.proposal !== approval[1]) {
      await inspectRebind(binding, host, undefined, { onlyWhenSupported: true });
    }
    const saved = binding.rebindProposal;
    if (!saved?.approval?.test_evidence?.length && !options.rebindTestEvidence?.length) fail('APA_OPENCODE_REBIND_TEST_EVIDENCE_REQUIRED');
    if (!saved?.approval.test_evidence.length || approval?.[1] !== saved.proposal) fail('APA_OPENCODE_REBIND_APPROVAL_REQUIRED');
    const result = await recordEvent(binding, { kind: 'rebind', approval: { ...saved.approval, authorization_id: authority(binding, message) } }, { host });
    binding.rebindProposal = null;
    binding.continuationProposal = null;
    binding.continuationLimitRequest = null;
    binding.continuationApproval = null;
    binding.publicationScope = null;
    binding.publicationProposal = null;
    binding.publicationApproval = null;
    binding.publicationReport = null;
    await save(binding, host);
    return bounded(result.recorded && result.code === 'READING_SESSION_RUNTIME_RESTART_REQUIRED'
      ? { ...result, next_operation: 'resume', message: '重绑已登记。现在调用 resume，从新运行时获取原会话的待办。' }
      : result);
  }

  async function inspectKnowledge(binding) {
    await runFlags(binding);
    const output = await runNode([reviewWorker, 'knowledge', await assertRoot(), binding.runRoot, binding.runId]);
    return bounded(output);
  }

  async function userRevision(binding, host) {
    if (binding.lastAction?.status !== 'reading_complete') fail('APA_OPENCODE_REVIEW_NOT_COMPLETE');
    const message = lastMessage(binding, /^批准修订\s+\{[\s\S]+\}$/u);
    if (!message || Buffer.byteLength(message.text, 'utf8') > 4096 ||
        binding.revisionApprovalMessageID === message.messageID) fail('APA_OPENCODE_REVISION_APPROVAL_REQUIRED');
    let supplied;
    try { supplied = JSON.parse(message.text.replace(/^批准修订\s+/u, '')); }
    catch { fail('APA_OPENCODE_REVISION_APPROVAL_INVALID'); }
    const keys = ['request', 'repair_owner', 'scientific', 'target_entries', 'repair_scope', 'affected_paths', 'review_issue_refs'];
    if (Object.keys(supplied).some(key => !keys.includes(key)) ||
        typeof supplied.request !== 'string' || !supplied.request.trim() ||
        !['writer', 'editor', 'renderer'].includes(supplied.repair_owner) || typeof supplied.scientific !== 'boolean' ||
        !Array.isArray(supplied.target_entries) || !supplied.target_entries.length ||
        !supplied.repair_scope || supplied.repair_owner !== 'renderer' && supplied.affected_paths !== undefined) {
      fail('APA_OPENCODE_REVISION_APPROVAL_INVALID');
    }
    const result = await recordEvent(binding, { kind: 'user-revision',
      request: { ...fields(supplied, keys), revision_id: authority(binding, message), request: message.text },
    }, { host });
    if (!result.code) {
      binding.revisionApprovalMessageID = message.messageID;
      binding.publicationScope = null;
      binding.publicationProposal = null;
      binding.publicationApproval = null;
      binding.publicationReport = null;
    }
    await save(binding, host);
    return bounded(fields(result, ['recorded', 'status', 'action', 'code', 'requires_authorization', 'revision_id']));
  }

  async function runtimeRepairOffer(binding, host) {
    const repair = await inspectRebind(binding, host, undefined, { onlyWhenSupported: true }).catch(error => {
      if (error.code !== 'READING_SESSION_RUNTIME_REBIND_UNAVAILABLE') throw error;
    });
    if (!repair?.proposal) return;
    return { action: 'await-user', kind: 'runtime-rebind', next_operation: 'rebind',
      runtime_repair: { ...fields(repair, ['proposal', 'changed_file_count', 'test_evidence']),
        approval_reply: repair.approval_reply ?? '批准重绑 ' + repair.proposal },
      message: '当前运行需要已验证的运行时修复。请向用户展示重绑提案和批准句。重绑后用 resume 恢复原运行，再跟随返回的业务待办。' };
  }

  const { shortContinuation, inspectContinuation, authorizeContinuation } = createContinuationBridge({
    inspectReport: async binding => call('inspect-continuation', await runFlags(binding)),
    recordEvent, runtimeRepairOffer, save, saveResponse, readResponseValue, fits, bounded,
  });

  async function annotateReviewScope(binding, host, annotations) {
    if (binding.lastAction?.action !== 'provide-input' || binding.lastAction.kind !== 'review-scope') {
      fail('APA_OPENCODE_ACTION_MISMATCH');
    }
    if (!Array.isArray(annotations) || !annotations.length || annotations.some(row =>
      typeof row?.issue_id !== 'string' || !row.issue_id || Object.keys(row).length !== 2
      || row.fields?.repair_scope?.status !== 'located' || Object.keys(row.fields).length !== 1)) {
      fail('APA_OPENCODE_SCOPE_ANNOTATION_INVALID');
    }
    if ((await reviewScopeStep(binding, host.getSession, false)).next_operation === 'collect') {
      fail('APA_OPENCODE_SCOPE_ASSIGNMENT_PENDING');
    }
    const result = await recordEvent(binding, { kind: 'annotate-review-scope', annotations }, { host });
    return boundResponse(binding, result);
  }

  async function status(binding) {
    if (binding.batchMember && !binding.batchMemberAttachment) return batch(binding, undefined, 'batch-status');
    if (needsGrouping(binding)) return inspection;
    const { pause, blocker } = await inspectPause(binding);
    const action = fields(binding.lastAction, ['action', 'kind', 'status', 'code', 'stage', 'role', 'boundary_id',
      'pause_id', 'message', 'publishable', 'summary']);
    // The read-only pause inspection does not evaluate current host evidence.
    const activeBlocker = blocker?.kind === 'runtime-evidence'
      ? action.kind === 'runtime-evidence' ? action : undefined
      : blocker;
    let publish = binding.publicationWait ?? ((binding.publicationApproval || binding.publicationProposal)
      ? await publication.readEntry(binding) ?? { status: binding.publicationApproval ? 'queued' : 'awaiting_approval' } : null);
    const report = binding.publicationReport;
    if (report?.status === 'recovery_required' && ['queued', 'applying'].includes(publish?.status)
      && report.authorization_id === publish.authorization_id && report.proposal_sha256 === publish.proposal_sha256) {
      publish = { ...publish, ...report };
    }
    if (binding.sourceConflict) return binding.sourceConflict;
    return bounded({ run_id: binding.runId, ...(binding.sourceGrouping ? {source_grouping: 'confirmed'} : {}), ...(binding.batchId ? { batch_id: binding.batchId } : {}),
      ...(binding.preparationStatus ?? { status: binding.kind }), ...action, pause,
      ...(publish ? { publication: { ...fields(publish, ['status', 'authorization_id', 'proposal_sha256', 'generation',
        'result_path', 'verification_path', 'transaction_id', 'wait']),
        ...(publish.error?.code ? { code: publish.error.code } : {}) } } : {}),
      ...(activeBlocker ? { blocker: fields(activeBlocker, ['action', 'kind', 'status', 'code']) } : {}),
      ...(activeBlocker?.action === 'complete' && !(activeBlocker.status === 'published' && action.status === 'reading_complete')
        ? { status: activeBlocker.status } : {}) });
  }

  async function invoke({ operation, binding, host, args = {} }) {
    if (args.member_index !== undefined && operation !== 'batch-status') fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
    if (args.action_id !== undefined && operation !== 'inspect-action' ||
        args.response_id !== undefined && operation !== 'read-response' ||
        args.offset !== undefined && !['inspect-action', 'read-response', 'batch-status', 'inspect-sources'].includes(operation)) fail('APA_OPENCODE_RESPONSE_REFERENCE_INVALID');
    if (args.annotations !== undefined && operation !== 'annotate-review-scope') fail('APA_OPENCODE_SCOPE_ANNOTATION_INVALID');
    if ((args.total_limit !== undefined || args.resume_verifier !== undefined) && operation !== 'inspect-continuation') {
      if (operation === 'authorize-continuation') {
        const code = 'APA_OPENCODE_CONTINUATION_OPTIONS_INVALID';
        throw Object.assign(new Error(code + ' 登记已有批准时只传 operation="authorize-continuation"。total_limit 和 resume_verifier 仅供 inspect-continuation 使用。'), { code });
      }
      fail('APA_OPENCODE_CONTINUATION_OPTIONS_INVALID');
    }
    if (operation === 'status') return status(binding);
    if (binding.kind !== 'main' || host?.sessionID !== binding.sessionID) fail('APA_OPENCODE_ORIGINAL_SESSION_REQUIRED');
    if (!binding.activationConfirmed) fail('APA_OPENCODE_INPUT_NOT_ADMITTED');
    if (args.explicit_preview !== undefined && (operation !== 'inspect-sources' || typeof args.explicit_preview !== 'boolean')) {
      fail('APA_OPENCODE_SOURCE_PREVIEW_INVALID');
    }
    if (binding.batchMember && ['inspect-sources', 'resume'].includes(operation)) {
      const { member } = await attachMember(binding, host);
      if (member.status !== 'prepared') return prepareSummary(member);
    }
    if (operation === 'inspect-sources') return inspectSources(await assertRoot(), batchMembers, binding, args.offset, args.explicit_preview === true);
    if (operation === 'group-sources') return groupSources(binding, args.source_groups);
    if (!binding.runRoot && !binding.batchPrepared && binding.groupedHashes && ['prepare', 'create'].includes(operation)) {
      const current = await batchMembers.sourceIdentities(await assertRoot(), binding.sourcePaths);
      if (current.some((source, i) => !source || source.sha256 !== binding.groupedHashes[binding.sourcePaths[i]])) {
        fail('APA_OPENCODE_GROUPED_SOURCE_CHANGED');
      }
    }
    if (['preflight', 'next', 'resume'].includes(operation)) {
      if (binding.batchId && binding.supplementGrouping) return { ...prepareSummary({ status: 'single-reading' }),
        next_operation: 'prepare' };
      if (binding.batchMember && !binding.batchMemberAttachment) {
        const { member } = await attachMember(binding, host);
        if (member.status !== 'prepared') return prepareSummary(member);
      }
      const prepared = binding.preparationStatus;
      if ((binding.batchMember || prepared?.status === 'ready') && !await executionExists(binding)) {
        if (prepared && prepared.status !== 'ready') return prepared;
        return { status: prepared?.status ?? 'prepared', run_id: binding.runId, next_operation: 'create',
          message: (binding.sourceGrouping ? '本篇主文及附件归属已确认，沿用统筹分组。' : '') + '请在原会话调用 apa_step 的 create 操作。该操作会核对解析结果并创建本篇阅读运行。' };
      }
    }
    switch (operation) {
      case 'prepare': return prepareSummary((await prepare(binding, host)).result);
      case 'create': return create(binding, host);
      case 'next': case 'resume': {
        try { return await next(binding, host, operation); }
        catch (error) {
          if (error.code !== 'APA_OPENCODE_CLI_HEAP_EXHAUSTED') throw error;
          const repair = await runtimeRepairOffer(binding, host);
          if (!repair) throw error;
          return { ...repair, code: error.code };
        }
      }
      case 'preflight': {
        const runtime = await refreshEvidence(binding, host);
        if (!runtime) fail('APA_OPENCODE_CURRENT_HOST_REQUIRED');
        const result = await recordEvent(binding, runtime);
        return bounded(fields(result, ['status', 'reasons', 'checks']));
      }
      case 'inspect-candidate': {
        const result = await call(operation, await runFlags(binding));
        return bounded(fields(result, ['status', 'ok', 'reason', 'revision', 'consistency', 'links']));
      }
      case 'inspect-continuation': return inspectContinuation(binding, host, undefined, args);
      case 'annotate-review-scope': return annotateReviewScope(binding, host, args.annotations);
      case 'inspect-action': return inspectDispatchArguments(binding, args);
      case 'read-response': return readResponse(binding, args);
      case 'authorize-continuation': return authorizeContinuation(binding, host);
      case 'render-assets': case 'renderer-repair': {
        if (binding.lastAction?.action !== 'provide-input' || binding.lastAction.kind !== operation) fail('APA_OPENCODE_ACTION_MISMATCH');
        return bounded(await recordEvent(binding, { kind: operation, renderOptions: {} }, { host }));
      }
      case 'execute-external': return executeExternal(binding, binding.pendingAction, host);
      case 'inspect-rebind': return inspectRebind(binding, host, args.proposal_path);
      case 'rebind': return rebind(binding, host);
      case 'inspect-knowledge': return inspectKnowledge(binding);
      case 'user-revision': return userRevision(binding, host);
      case 'prepare-publication': {
        const summary = await publication.prepareForApproval(binding, host);
        if (binding.batchMember && summary.hashes && binding.publicationProposal) {
          binding.batchProposalSummary = {path: binding.publicationProposal, proposal_sha256: summary.proposal_sha256, hashes: summary.hashes};
          await save(binding, host);
        }
        return summary;
      }
      case 'approve': return publication.approve(binding, host);
      case 'batch-prepare': case 'batch-status': return batch(binding, host, operation, args.member_index, args.offset);
      case 'continue-role': {
        if (binding.lastAction?.action !== 'wait') fail('APA_OPENCODE_CONTINUATION_UNAVAILABLE');
        const { action_id, host_handle } = binding.lastAction;
        const child = await host.getSession(host_handle);
        if (child?.id !== host_handle || child.parentID !== binding.sessionID || !child.outcome) fail('APA_OPENCODE_CONTINUATION_UNAVAILABLE');
        return bounded(await recordEvent(binding, {
          kind: 'continuation-intent', action_id, execution_id: randomUUID(), message: 'Complete the registered task from the original assignment.',
        }, { host }));
      }
      case 'cancel': {
        const message = lastMessage(binding, /^取消(?:本篇|本次)?(?:\s*APA\s*)?阅读$/u);
        if (!message) fail('APA_OPENCODE_CANCEL_APPROVAL_REQUIRED');
        if (await executionExists(binding)) {
          const result = await recordEvent(binding, { kind: 'terminate', authorization_id: authority(binding, message), user_reply: message.text });
          if (result.terminal?.status === 'terminated') {
            binding.pendingAction = null;
            pending(binding, { action: 'complete', status: 'terminated', run_id: binding.runId });
            await save(binding, host);
          }
          return bounded(result);
        }
        binding.preparationStatus = { status: 'cancelled', releaseAssociation: true };
        await save(binding, host);
        return binding.preparationStatus;
      }
      default: fail('APA_OPENCODE_OPERATION_UNAVAILABLE', { operation });
    }
  }

  return { invoke, inspectPause, consumePause, next, recordEvent, executeExternal, inspectAction, getNodePath, runtimeRepairOffer, boundResponse };
}
