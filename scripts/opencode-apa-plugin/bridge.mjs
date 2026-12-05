import { randomUUID } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkRunRoot, controlFile, createNodeRunner, digest, fail, ownedFile, readJson } from './bridge-runtime.mjs';
import { batchMemberOwner, claimBatchMember, createBatchMembers, markBatchOrigin } from './bridge-batch.mjs';
import { collectRuntimeEvidence, modelSelector } from './bridge-preflight.mjs';
import { createPreparation } from './preparation.mjs';
import { selectedHostRoles, hostApiApproval } from './bridge-host-api.mjs';

const limit = 8192;
const reviewWorker = fileURLToPath(new URL('./bridge-review-worker.mjs', import.meta.url));
const missing = error => error.code === 'ENOENT';
const optional = promise => promise.catch(error => { if (!missing(error)) throw error; });
const fields = (object, keys) => Object.fromEntries(keys.filter(key => object?.[key] !== undefined).map(key => [key, object[key]]));
const lastMessage = (binding, regex) => binding.admittedMessages?.findLast(row => row.messageID && regex.test(row.text));
const authority = (binding, row) => 'opencode-' + digest(JSON.stringify([binding.sessionID, row.messageID]));
const notices = {
  'await-budget': '请在本会话回复“授权阅读 N 次任务，总调用 M 次”。',
  'await-parse': '正在等待本篇原解析任务。再次查询准备状态可沿同一解析任务继续。',
  'setup-required': '请在 APA 配置入口核对本项目所选宿主、模型和解析器。',
  'already-read': '本库已登记同一来源。可使用 APA 库内查询。',
  'path-required': '请在本会话提供 Clippings 中的 PDF 绝对路径。',
  'batch-required': '已登记多份论文路径。请通过 batch-prepare 为每篇准备独立的阅读运行。',
};

export function trustedBudget(binding) {
  const pattern = /^授权(?:(每篇)|本篇)?阅读(?:\s+([1-9]\d*)\s*次任务[，,])?\s*总调用\s+([1-9]\d*)\s*次$/u;
  const message = lastMessage(binding, pattern);
  if (!message) return undefined;
  const [, perPaper, tasks, total] = pattern.exec(message.text);
  const maxTotalCalls = Number(total);
  const maxCalls = tasks === undefined ? undefined : Number(tasks);
  if (!Number.isSafeInteger(maxTotalCalls) || maxTotalCalls < 9 ||
      (maxCalls !== undefined && (!Number.isSafeInteger(maxCalls) || maxCalls < 3 || maxTotalCalls < maxCalls + 6))) {
    fail('APA_OPENCODE_BUDGET_INVALID');
  }
  return { authorizationId: authority(binding, message), maxTotalCalls, ...(maxCalls === undefined ? {} : { maxCalls }), perPaper: Boolean(perPaper) };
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
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') <= limit) return data;
  return { ...fields(data, ['run_id', 'status', 'action', 'kind', 'code', 'pause_id', 'boundary_id']), code: data.code ?? 'APA_OPENCODE_SUMMARY_LIMIT' };
}

function shortAction(result) {
  const action = fields(result, ['action', 'kind', 'status', 'code', 'role', 'stage', 'run_id', 'action_id', 'original_action_id',
    'input_fingerprint', 'port', 'host_action', 'host_handle', 'boundary_id', 'pause_id', 'message', 'reply_error', 'publishable']);
  if (result.action === 'dispatch' && result.arguments && result.port !== 'opencode-go') action.arguments = result.arguments;
  if (result.summary) action.summary = result.summary;
  if (result.preflight) action.preflight = { status: result.preflight.status, reasons: result.preflight.reasons, checks: result.preflight.checks?.slice(0, 24) };
  if (result.blocker) action.blocker = fields(result.blocker, ['action', 'kind', 'status', 'code']);
  if (result.pending_pause) action.pending_pause = fields(result.pending_pause, ['pause_id', 'boundary_id', 'run_id', 'host_session_id']);
  return bounded(action);
}

const prepareSummary = result => bounded({
  ...fields(result, ['status', 'reason', 'run_id', 'error', 'job', 'sourceLanguage', 'source', 'basis', 'existing', 'matches', 'source_path', 'target_path']),
  ...(notices[result.status] ? { message: notices[result.status] } : {}),
});

export function createBridge({ directory, options = {} }) {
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
    const short = pending(binding, found[0]);
    await save(binding, host);
    return short;
  }

  async function next(binding, host, command = 'next', pauseReply) {
    const ownedFlags = binding.batchMember ? await runFlags(binding) : undefined;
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
    const short = pending(binding, result);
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
    const flags = [...await runFlags(binding), ...await runtimeFlags(binding, host)];
    if (rawResult === undefined) return call('event', [...flags, '--input', '-'], { input: event });
    const location = await controlFile(await assertRoot(), working(binding), 'event', event);
    const raw = Buffer.isBuffer(rawResult) || typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult);
    if (!raw || raw.length === 0) fail('APA_OPENCODE_HOST_RECEIPT_EMPTY');
    return call('event', [...flags, '--input', location, '--raw-result', '-', '--export-dir', exportDir(binding)], { input: raw });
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
    if (member.status !== 'prepared') return { member };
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
    binding.batchMemberHostApiAuthorization = member.options.hostApiAuthorization ?? null;
    binding.batchMemberAttachment = { runRoot: member.run_root, batchRunSha256: member.batch_run_sha256 };
    await save(binding, host);
    return { member, owner };
  }

  async function prepare(binding, host) {
    if (!binding.activationConfirmed) fail('APA_OPENCODE_INPUT_NOT_ADMITTED');
    const attachment = binding.batchMember ? await attachMember(binding, host) : undefined;
    const member = attachment?.member;
    if (member && member.status !== 'prepared') return { result: member };
    if (member?.started) return { result: { status: 'already-started', run_id: member.run_id } };
    if (!member && binding.sourcePaths?.length > 1 && binding.sourceMode !== 'supplements') {
      return { result: { status: 'batch-required' } };
    }
    binding.runId ??= 'apa-oc-' + digest(JSON.stringify([binding.sessionID, binding.activationMessageID])).slice(0, 24);
    await save(binding, host);
    const runtime = await refreshEvidence(binding, host).catch(error => { if (!missing(error)) throw error; });
    const budget = member?.options ?? trustedBudget(binding);
    const inputBinding = member ? { ...binding,
      activationMessageID: attachment.owner.activation_message_id,
      batchMemberCodeRoot: member.code_root,
      batchMemberConfigurationFingerprint: member.configuration_fingerprint,
      batchMemberSourceLanguage: member.options.sourceLanguage,
    } : binding;
    const result = await preparation.prepare(inputBinding, { host: runtime, budget, runId: binding.runId });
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
    const output = pending(binding, await call('create', ['--input', '-', '--export-dir', exportDir(binding)], { input }));
    await save(binding, host);
    return output;
  }

  async function batch(binding, host, operation, index) {
    const root = await assertRoot();
    const cli = join(root, 'scripts', 'v3', 'reading-batch-cli.mjs');
    if (operation === 'batch-status') {
      const id = binding.batchId ?? binding.batchMember?.batchId;
      if (!id) fail('APA_OPENCODE_BATCH_NOT_PREPARED');
      if (binding.batchMember && index !== undefined && index !== binding.batchMember.memberIndex) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
      return batchProjection(await runNode([cli, 'status', '--root', root, '--batch', id], { acceptPartial: true }),
        index ?? binding.batchMember?.memberIndex);
    }
    if (operation === 'batch-prepare') {
      if (binding.batchMember) fail('APA_OPENCODE_BATCH_MEMBER_INDEPENDENT_REQUIRED');
      const budget = trustedBudget(binding);
      if (!budget?.perPaper) return { status: 'await-budget', message: '请在本会话回复“授权每篇阅读 N 次任务，总调用 M 次”。' };
      const sourcePaths = binding.sourcePaths ?? [];
      if (binding.sourceMode === 'supplements' || sourcePaths.length < 2 ||
          sourcePaths.some(path => !isAbsolute(path) || !/\.pdf$/i.test(path))) fail('APA_OPENCODE_BATCH_SOURCES_REQUIRED');
      const session = await host?.getSession?.(binding.sessionID);
      const model = modelSelector(host?.hostContext?.model ?? binding.hostContext?.model ?? session?.model);
      if (!model) fail('APA_OPENCODE_CURRENT_MODEL_UNKNOWN');
      binding.batchId ??= 'batch-oc-' + digest(JSON.stringify([binding.sessionID, binding.activationMessageID])).slice(0, 24);
      binding.runId ??= binding.batchId;
      await save(binding, host);
      await markBatchOrigin(root, binding.batchId, binding.sessionID);
      if (!binding.batchPrepared) {
        const { perPaper, ...allowedBudget } = budget;
        const runtime = await refreshEvidence(binding, host).catch(error => { if (!missing(error)) throw error; });
        const config = await readJson(join(root, 'config', 'apa.local.json'));
        const hostChoices = selectedHostRoles(config);
        const needsHost = Object.keys(hostChoices).length > 0;
        const canonical = needsHost ? await batchMembers.sourceScopes(root, sourcePaths) : [];
        const scoped = sourcePaths.map((pdf, index) => {
          const allowed = canonical[index] ? hostApiApproval(binding, hostChoices, [canonical[index]]) : undefined;
          return { pdf, ...(allowed ? { hostApiAuthorization: allowed } : {}) };
        });
        if (needsHost && scoped.some((paper, index) => canonical[index] && !paper.hostApiAuthorization)) {
          return { status: 'await-host-authorization', roles: Object.keys(hostChoices) };
        }
        const file = await controlFile(root, working(binding), 'batch-manifest', {
          schema_version: 'reading-batch-request-1.0',
          batchId: binding.batchId,
          defaults: { ...allowedBudget, sessionContext: { model }, hostProfile: runtime?.hostProfile },
          papers: scoped,
        });
        const prepared = await runNode([cli, 'prepare', '--root', root, '--batch', binding.batchId,
          '--manifest', file], { acceptPartial: true })
          .catch(error => { if (error.code !== 'READING_BATCH_ALREADY_EXISTS') throw error; });
        binding.batchPrepared = true;
        await save(binding, host);
        if (prepared) return batchProjection(prepared);
      }
    }
    return batchProjection(await runNode([cli, 'status', '--root', root, '--batch', binding.batchId], { acceptPartial: true }), index);
  }

  function batchProjection(result, index) {
    const rows = result.papers.map((row, offset) => ({
      ...fields(row, ['run_id', 'source_paths', 'status', 'stage', 'budget',
        'pending_decision', 'next_action', 'error', 'publication_queue']),
      ...(row.status === 'prepared' ? { resume_input: '用 APA 阅读批次 ' + result.batch_id + ' 第 ' + (offset + 1) + ' 篇' } : {}),
    }));
    if (index !== undefined && (!Number.isSafeInteger(index) || index < 1 || index > rows.length)) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
    return bounded({ batch_id: result.batch_id, paper_count: rows.length,
      ...(index === undefined ? { papers: rows.slice(0, 8) } : { member_index: index, paper: rows[index - 1] }),
    });
  }

  async function inspectRebind(binding, host) {
    const report = await recordEvent(binding, { kind: 'inspect-runtime-rebind' }, { host });
    const testEvidence = await Promise.all((options.rebindTestEvidence ?? []).map(async path => {
      const root = await assertRoot();
      const absolute = resolve(root, path);
      const bytes = await readFile(await ownedFile(join(root, 'Eval', 'engineering'), absolute));
      return { path: absolute, sha256: 'sha256:' + digest(bytes), byte_length: bytes.length };
    }));
    const approval = { run_id: binding.runId, ...fields(report, ['checkpoint_fingerprint', 'previous_runtime_fingerprint',
      'current_runtime_fingerprint', 'changed_files']), test_evidence: testEvidence };
    const proposal = 'sha256:' + digest(JSON.stringify(approval));
    binding.rebindProposal = { approval, proposal };
    await save(binding, host);
    return bounded({ ...approval, proposal, message: testEvidence.length ? '核对本次差异及测试证据后，可回复“批准重绑 ' + proposal + '”。' : '缺少项目配置提供的本次重绑测试证据。' });
  }

  async function rebind(binding, host) {
    const saved = binding.rebindProposal;
    const message = lastMessage(binding, /^批准重绑 sha256:[a-f0-9]{64}$/);
    if (!saved?.approval.test_evidence.length || message?.text !== '批准重绑 ' + saved.proposal) fail('APA_OPENCODE_REBIND_APPROVAL_REQUIRED');
    const result = await recordEvent(binding, { kind: 'rebind', approval: { ...saved.approval, authorization_id: authority(binding, message) } }, { host });
    binding.rebindProposal = null;
    await save(binding, host);
    return bounded(result);
  }

  async function preparePublication(binding, host) {
    await runFlags(binding);
    if (binding.lastAction?.status !== 'reading_complete') fail('APA_OPENCODE_REVIEW_NOT_COMPLETE');
    const root = await assertRoot();
    const { resources } = await runNode([reviewWorker, 'resources', root, binding.runRoot, binding.runId]);
    const entries = await controlFile(root, working(binding), 'publication-entries', [{ run: binding.runId, runRoot: binding.runRoot, resources }]);
    const result = await runNode([join(root, 'scripts', 'v3', 'reading-first-publication-queue-cli.mjs'), 'prepare', '--vault-root', root, '--entries', entries]);
    const path = await controlFile(root, working(binding), 'publication-proposal', result);
    binding.publicationProposal = path;
    await save(binding, host);
    const summary = result.proposal.entries[0].original.summary;
    return bounded({ status: result.status, proposal_sha256: result.proposal_sha256, hashes: summary.hashes,
      file_count: summary.files.length, files: summary.files.slice(0, 8).map(row => fields(row, ['path', 'kind', 'byte_sha256'])) });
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
    const keys = ['request', 'repair_owner', 'scientific', 'target_entries', 'repair_scope', 'affected_paths'];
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
    if (!result.code) binding.revisionApprovalMessageID = message.messageID;
    await save(binding, host);
    return bounded(fields(result, ['recorded', 'status', 'action', 'code', 'requires_authorization', 'revision_id']));
  }

  async function status(binding) {
    if (binding.batchMember && !binding.batchMemberAttachment) return batch(binding, undefined, 'batch-status');
    const { pause, blocker } = await inspectPause(binding);
    const action = fields(binding.lastAction, ['action', 'kind', 'status', 'code', 'stage', 'role', 'boundary_id',
      'pause_id', 'message', 'publishable', 'summary']);
    return bounded({ run_id: binding.runId, ...(binding.batchId ? { batch_id: binding.batchId } : {}),
      ...(binding.preparationStatus ?? { status: binding.kind }), ...action, pause,
      ...(blocker ? { blocker: fields(blocker, ['action', 'kind', 'status', 'code']) } : {}),
      ...(blocker?.action === 'complete' ? { status: blocker.status } : {}) });
  }

  async function invoke({ operation, binding, host, args = {} }) {
    if (args.member_index !== undefined && operation !== 'batch-status') fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
    if (operation === 'status') return status(binding);
    if (binding.kind !== 'main' || host?.sessionID !== binding.sessionID) fail('APA_OPENCODE_ORIGINAL_SESSION_REQUIRED');
    if (!binding.activationConfirmed) fail('APA_OPENCODE_INPUT_NOT_ADMITTED');
    switch (operation) {
      case 'prepare': return prepareSummary((await prepare(binding, host)).result);
      case 'create': return create(binding, host);
      case 'next': case 'resume': {
        if (binding.batchMember && !binding.batchMemberAttachment) {
          const { member } = await attachMember(binding, host);
          if (member.status !== 'prepared') return prepareSummary(member);
          if (!member.started) return { status: 'prepared', run_id: member.run_id, message: '请从本会话准备解析并创建本篇阅读。' };
        }
        return next(binding, host, operation);
      }
      case 'preflight': {
        const runtime = await refreshEvidence(binding, host);
        if (!runtime) fail('APA_OPENCODE_CURRENT_HOST_REQUIRED');
        const result = await recordEvent(binding, runtime);
        return bounded(fields(result, ['status', 'reasons', 'checks']));
      }
      case 'inspect-candidate': case 'inspect-continuation': {
        const result = await call(operation, await runFlags(binding));
        return bounded(fields(result, ['status', 'ok', 'reason', 'revision', 'consistency', 'links', 'can_continue', 'checkpoint_fingerprint', 'remaining_calls']));
      }
      case 'render-assets': case 'renderer-repair': {
        if (binding.lastAction?.action !== 'provide-input' || binding.lastAction.kind !== operation) fail('APA_OPENCODE_ACTION_MISMATCH');
        return bounded(await recordEvent(binding, { kind: operation, renderOptions: {} }, { host }));
      }
      case 'execute-external': return executeExternal(binding, binding.pendingAction, host);
      case 'inspect-rebind': return inspectRebind(binding, host);
      case 'rebind': return rebind(binding, host);
      case 'inspect-knowledge': return inspectKnowledge(binding);
      case 'user-revision': return userRevision(binding, host);
      case 'prepare-publication': return preparePublication(binding, host);
      case 'batch-prepare': case 'batch-status': return batch(binding, host, operation, args.member_index);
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
        if (await executionExists(binding)) return bounded(await recordEvent(binding, {
          kind: 'terminate', authorization_id: authority(binding, message), user_reply: message.text,
        }, { host }));
        binding.preparationStatus = { status: 'cancelled', releaseAssociation: true };
        await save(binding, host);
        return binding.preparationStatus;
      }
      default: fail('APA_OPENCODE_OPERATION_UNAVAILABLE', { operation });
    }
  }

  return { invoke, inspectPause, consumePause, next, recordEvent, executeExternal, inspectAction, getNodePath };
}
