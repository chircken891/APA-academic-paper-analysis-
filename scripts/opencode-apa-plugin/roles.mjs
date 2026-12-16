import { checkpointResultWrite } from './results-tools.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { supportsEvidenceRevision, supportsStrictRevision } from './revision-contracts.mjs';
import { authorizeRolePath, deriveRoleScope, normalizedPath, plainFile, roleError, samePath, stagedRoleRevision, translationRepairDetails, within } from './roles-materials.mjs';
import { assertCheckedRoleOutput, checkNativeRevision, checkTranslationLocks, externalResource, nativeResource, parseRoleOutput, roleInstructions, runRoleTool, textResult } from './roles-tools.mjs';

const nativeTool = 'subagent';
const roleTool = 'apa_reading_role';
const nativeHeader = 'You are a subagent spawned by another session.\n';
const mainOperations = new Set(['collect', 'resume-role']);
const translationRepairs = new Set(['restore-translation-link', 'restore-translation-enrichment']);
const knowledgeOperations = ['search-knowledge','read-knowledge','compare-knowledge'];
const childOperations = new Set(['describe-assignment', 'result-module-status', 'submit-result-module', 'assemble-results', 'read-assignment', 'write-output', 'submit-output', 'check-output', 'read-diagnostic', 'read-page', 'render-regions', 'sync-visual-handoff', 'translation-checkpoint', 'inspect-repair-scope', 'amend-repair-scope', ...translationRepairs, ...knowledgeOperations]);
const digest = value => createHash('sha256').update(value).digest('hex');
const canonical = value => JSON.stringify(value,(_key,item)=>item && typeof item==='object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]])) : item);
export const roleOperations = [...mainOperations, ...childOperations];
const calls = binding => binding?.roleDispatches ?? [];
const canAmendRoleScope = scope => supportsEvidenceRevision(scope.revisionProfile) &&
  Boolean(scope.writerRevision || scope.role === 'reading-editor' && scope.structuredRevision);
const callKey = ({ sessionID, messageID, id }) => JSON.stringify([sessionID, messageID, id]);
const handlePattern = /^ses_[a-z0-9]+$/i;

function retryTarget(operation, args, details, base) {
  if (['read-assignment','read-page','read-knowledge','search-knowledge','compare-knowledge','describe-assignment'].includes(operation)) return null;
  const actual = details.field ?? details.fields?.[0];
  const field = typeof actual === 'string' ? actual
    .replace(/\[\d+\]|\.\d+(?=\.|$)/gu,'.[]')
    .replace(/^enrichment_consumption(?:\.\[\])?(?:\[([^\]]+)\])?/u, (_value, id)=>'enrichment_consumption'+(id ? '['+id+']' : '')) : '';
  const path = typeof args.path === 'string' ? args.path.replaceAll('\\','/') : undefined;
  const target = details.gap_id ?? details.requirement_id ?? details.visual_id ?? details.id ?? args.fragment?.id
    ?? args.section_updates?.[0]?.section_id ?? details.allowed_ids?.[0] ?? (process.platform === 'win32' ? path?.toLowerCase() : path);
  const category = /(?:STALE|_CHANGED)$/u.test(details.code) ? 'version'
    : /(?:MISSING|NOT_GENERATED|UNAVAILABLE)/u.test(details.code) ? 'missing_material'
      : /(?:REQUIRED|DENIED|OUT_OF_SCOPE)$/u.test(details.code) ? 'scope_or_requirement' : 'role_correction';
  return {key:digest(canonical([operation,base,details.code,field,target,details.panel,args.source,args.page])),category};
}

const indexedReadKey = args => JSON.stringify(args.material_id !== undefined ? ['material',args.material_id] :
  [args.review_receipt_fingerprint,args.issue_id,args.target_id]);

function nextReadProgress(previous, args, body) {
  if (!body?.content_fingerprint) return null;
  const key = indexedReadKey(args);
  const start = body.start === 1 && body.column === 1;
  const matching = previous?.readProgress?.[key];
  const sameVersion = matching?.content_fingerprint === body.content_fingerprint;
  const follows = sameVersion && matching?.next === body.start && matching?.next_column === body.column;
  if (!start && !follows || matching?.read_state === 'complete' && sameVersion) return null;
  return {key,value:{content_fingerprint:body.content_fingerprint,next:body.next,next_column:body.next_column,
    read_state:body.next === null ? 'complete' : 'partial'}};
}

function matchesAction(action, event) {
  if (action?.action !== 'dispatch' || action.host_action !== nativeTool || event.tool !== nativeTool || event.codemode || !event.input) return false;
  const { prompt, ...args } = event.input;
  return typeof prompt === 'string' && isDeepStrictEqual({ ...args, prompt: action.kind === 'continuation' ? prompt : prompt.trim() }, action.arguments);
}

function candidateFromResult(result) {
  const content = typeof result?.content === 'string' ? result.content : result?.content?.length === 1 && result.content[0]?.type === 'text' ? result.content[0].text : null;
  const handle = result?.metadata?.sessionID;
  if (!handlePattern.test(handle ?? '') || result.metadata.status !== 'running' || typeof content !== 'string' || !content.includes(`sessionID: ${handle}`)) return null;
  if (result.output && (result.output.sessionID !== handle || result.output.status !== 'running' || result.output.output !== content)) return null;
  return { text: content, structured: JSON.stringify({ content: result.content, metadata: result.metadata }), handle };
}

function savedCall(messages, record) {
  if (!Array.isArray(messages)) messages = messages?.messages ?? messages?.data?.messages ?? messages?.data;
  if (!Array.isArray(messages)) return null;
  const message = messages.find(row => row.id === record.messageID);
  const tool = message?.content?.find(part => part?.type === 'tool' && part.id === record.toolID && part.name === nativeTool);
  return tool?.state?.status === 'completed' && isDeepStrictEqual(tool.state.input, record.input) ? candidateFromResult(tool.state) : null;
}

function timestamp(value) {
  return typeof value === 'number' ? value : new Date(value).getTime();
}

function settled(child, record) {
  const idle = timestamp(child.time?.idle);
  return idle >= record.admittedAt && !(timestamp(child.time?.busy) > idle);
}

export async function reviewScopeStep(binding, getSession, canResume) {
  const verifier = calls(binding).findLast(row => row.action.kind !== 'continuation'
    && row.action.run_id === binding.runId && row.scope?.role === 'independent-verifier');
  const attempt = verifier && calls(binding).findLast(row => row.action.original_action_id === verifier.action.action_id
    && row.action.run_id === binding.runId && row.scope?.reviewScope);
  if (attempt) {
    const child = attempt.received && await getSession?.(attempt.childID);
    if (!child || child.parentID !== binding.sessionID || child.fork || child.agent !== attempt.input.agent
      || !child.outcome || !settled(child, attempt)
      || child.outcome === 'succeeded' && await plainFile(attempt.scope.nativePath)) {
      return { action_id: attempt.action.action_id, next_operation: 'collect',
        message: '用 apa_reading_role 的 collect 核对该 Verifier 续接动作的状态与回执。' };
    }
  } else if (verifier?.accepted && canResume) {
    return { original_action_id: verifier.action.action_id, next_operation: 'resume-role',
      message: '用 apa_reading_role 的 resume-role 续接 original_action_id 对应的原 Verifier，只补 routing.gaps 中的缺失字段。沿 next 返回的动作派发，回传后 collect。此次续接计一次原预算调用。' };
  }
  return { next_operation: 'annotate-review-scope',
    message: '在原会话调用 apa_step 的 next 查看 routing。能从已有审查与目录明确定位时，用 annotate-review-scope 提交 annotations，仅填写缺失的 repair_scope。该操作登记控制器注记，使用 0 次模型调用。' };
}

const reconciliation = result => result?.action === 'reconcile' || result?.status === 'reconcile';

function matchesOwnedResult(receipt, runId, task) {
  return task != null && receipt?.schema_version === 'phase21-owned-artifact-receipt-1.0'
    && receipt.run_id === runId && receipt.artifact_id === task.artifact_id
    && receipt.role === task.role && receipt.owner_actor_id === task.owner_actor_id && receipt.revision === task.revision
    && receipt.path === task.artifact_path?.replaceAll('\\', '/')
    && /^sha256:[a-f0-9]{64}$/u.test(receipt.sha256 ?? '') && Number.isSafeInteger(receipt.byte_length) && receipt.byte_length > 0;
}

function translationCollectionRecovery(original, record, recovery) {
  if (original.scope.role !== 'translation' || record.scope.role !== 'translation'
    || original.scope.task.task_id !== record.scope.task.task_id || recovery?.action_id !== original.action.action_id) return;
  if (recovery.action === 'continuation-intent') {
    const details = translationRepairDetails(recovery);
    if (!details) return;
    return { status: 'rejected', code: recovery.code, resumable: true, original_action_id: original.action.action_id,
      ...details, next_operation: 'resume-role' };
  }
  if (recovery.action !== 'reconcile') return;
  if (recovery.code === 'READING_TRANSLATION_FINAL_INVALID' && record.action.kind === 'continuation') {
    const last = recovery.final_rejection;
    return { status: 'reconcile', code: recovery.code, terminal: true,
      ...(last?.code ? { final_rejection: { code: last.code, ...translationRepairDetails(last) } } : {}) };
  }
  if (recovery.code === 'READING_FIRST_ENRICHMENT_SOURCE_CONFLICT') {
    const { gap_id, source_heading, source_section_ids, target_section_ids } = recovery;
    return { status: 'reconcile', code: recovery.code, gap_id, source_heading, source_section_ids, target_section_ids };
  }
}

export function createRoles({ directory, ctx, bridge, loadBinding, updateBinding, getSession, getMessages = async () => [] }) {
  const root = resolve(directory);
  const fileCalls = new Map();
  const journals = new Map();
  const scopeRecoveries = new Map();

  const updateCall = (sessionID, actionID, apply) => updateBinding(sessionID, current => {
    const index = calls(current).findIndex(record => record.action.action_id === actionID);
    if (index < 0) return current;
    const records = [...calls(current)];
    records[index] = apply(records[index]);
    return { ...current, roleDispatches: records };
  });

  function ordered(sessionID, work) {
    const previous = journals.get(sessionID) ?? Promise.resolve();
    const result = previous.catch(() => {}).then(work);
    journals.set(sessionID, result);
    const clear = () => { if (journals.get(sessionID) === result) journals.delete(sessionID); };
    result.then(clear, clear);
    return result;
  }

  async function linkedRole(binding) {
    const parent = await loadBinding(binding.parentSessionID);
    if (parent?.kind !== 'main' || parent.runId && parent.runId !== binding.runId ||
        parent.released || ['attachment-rejected', 'skill-unverified'].includes(parent.state) ||
        parent.preparationStatus?.status === 'cancelled' || parent.lastAction?.action === 'complete') return null;
    const record = calls(parent).findLast(value => value.childID === binding.sessionID);
    if (!record || record.action?.action_id !== binding.actionID || record.accepted || record.rejected) return null;
    if (parent.runRoot) {
      const terminal = await lstat(join(parent.runRoot, 'runtime-terminal.json')).then(() => true, error => error.code !== 'ENOENT');
      if (terminal) return null;
    }
    return { parent, record };
  }

  async function recoverChildScope(binding, { parent, record }) {
    const session = await getSession(binding.sessionID);
    if (!session) throw roleError('APA_ROLE_HANDLE_MISMATCH');
    if (session.id !== binding.sessionID || session.parentID !== parent.sessionID || session.fork || session.agent !== binding.agent ||
        record.input?.agent !== binding.agent || record.action.run_id !== binding.runId || !record.childPromptID) return null;
    const descriptor = await bridge.inspectAction(parent, record.action);
    const frozen = descriptor.action;
    if (frozen.action_id !== record.action.action_id || frozen.run_id !== record.action.run_id ||
        frozen.original_action_id !== record.action.original_action_id || frozen.execution_id !== record.action.execution_id ||
        frozen.host_handle !== record.action.host_handle || frozen.kind !== record.action.kind ||
        !matchesAction(frozen, { tool: nativeTool, input: record.input })) return null;
    const scope = await deriveRoleScope(root, descriptor);
    const previous = binding.scope;
    if (scope.role !== previous.role || !isDeepStrictEqual(scope.task, previous.task) ||
        !samePath(scope.runRoot, previous.runRoot) || !samePath(scope.codeRoot, previous.codeRoot) ||
        !samePath(scope.instruction, previous.instruction) || !samePath(scope.nativePath, previous.nativePath)) return null;
    if (!await linkedRole(binding)) return null;
    const sameChild = current => current?.kind === 'child' && current.parentSessionID === binding.parentSessionID &&
      current.actionID === binding.actionID && current.agent === binding.agent && current.runId === binding.runId;
    const updated = await updateBinding(binding.sessionID, current => sameChild(current) ? { ...current, scope } : current);
    return sameChild(updated) ? updated.scope : null;
  }

  async function activeChild(binding, agent, { refreshScope = false } = {}) {
    if (binding?.kind !== 'child' || !binding.scope || binding.agent !== agent) return null;
    const link = await linkedRole(binding);
    if (!link) return null;
    const stored = link.record.scope ?? binding.scope;
    if (refreshScope && canAmendRoleScope(stored)) {
      return recoverChildScope(binding,link);
    }
    const refreshed = stored.role === 'independent-verifier' && !stored.reviewPermissionsVerified
      ? (await loadBinding(binding.sessionID))?.scope : undefined;
    const scope = refreshed?.reviewPermissionsVerified ? refreshed : stored;
    if (scope.referenceDocuments && (!scope.resultRoot || scope.resultManifest)
      && (scope.role !== 'independent-verifier' || scope.reviewPermissionsVerified)
      && (scope.role !== 'integration' || Object.hasOwn(scope, 'integrationManifest'))
      && (scope.role !== 'translation' || link.record.scope && Object.hasOwn(scope, 'translationFinalization'))) return scope;
    // Concurrent tool calls share one attempt to rederive the full scope from the original tracked action.
    let recovery = scopeRecoveries.get(binding.sessionID);
    if (recovery?.actionID !== binding.actionID) {
      recovery = { actionID: binding.actionID, result: recoverChildScope(binding, link).catch(error => {
        if (scope.role === 'independent-verifier') throw error;
        return {...scope, scopeRecovery: 'original_only',
          ...(scope.role === 'translation' && link.record.action.kind === 'continuation'
            ? { translationFinalization: true, translationLinkRepair: undefined, translationEnrichmentRepair: undefined } : {})};
      }) };
      scopeRecoveries.set(binding.sessionID, recovery);
    }
    const recovered = await recovery.result;
    return recovered && await linkedRole(binding) ? recovered : null;
  }

  async function authorize({ binding, event }) {
    if (!binding) return false;
    if (event.tool === nativeTool && binding.kind === 'main') return matchesAction(binding.pendingAction, event);
    if (event.action === nativeTool && binding.kind === 'main') return calls(binding).some(record => record.toolID === event.source?.id
      && record.messageID === event.source?.messageID && !record.received && event.resources?.length === 1 && event.resources[0] === record.input.agent);
    const scope = await activeChild(binding, event.agent);
    if (!scope) return false;
    if (event.tool) {
      if (event.codemode || !['read', 'write'].includes(event.tool)) return false;
      if (event.tool === 'write' && (scope.translationFinalization || scope.structuredRevision)) return false;
      return authorizeRolePath(root, scope, event.input?.path, { write: event.tool === 'write' });
    }
    if (event.source?.type !== 'tool' || event.resources?.length !== 1) return false;
    const fileCall = fileCalls.get(callKey({ sessionID: event.sessionID, messageID: event.source.messageID, id: event.source.id }));
    if (!fileCall) return false;
    if (event.action === 'external_directory') return !within(root, fileCall.path) && event.resources[0] === externalResource(fileCall.path);
    return event.action === fileCall.action && (event.resources[0] === nativeResource(root, fileCall.path)
      || samePath(normalizedPath(root, event.resources[0]), fileCall.path));
  }

  async function before({ binding, event }) {
    if (event.tool === nativeTool && binding?.kind === 'main') {
      if (!matchesAction(binding.pendingAction, event)) throw roleError('APA_ROLE_ACTION_DENIED');
      const action = structuredClone(binding.pendingAction);
      const descriptor = await bridge.inspectAction(binding, action);
      if (!matchesAction(descriptor.action, event)) throw roleError('APA_ROLE_ACTION_DENIED');
      const scope = await deriveRoleScope(root, descriptor);
      if (action.kind !== 'continuation' && event.input.prompt.trim() !== scope.instruction) throw roleError('APA_ROLE_INSTRUCTION_MISMATCH');
      if (action.kind === 'continuation' && (event.input.sessionID !== action.host_handle || descriptor.continuation?.handle !== action.host_handle)) throw roleError('APA_ROLE_HANDLE_MISMATCH');
      await updateBinding(event.sessionID, current => {
        if (!current || !matchesAction(current.pendingAction, event) || calls(current).some(record => record.action.action_id === action.action_id)) throw roleError('APA_ROLE_ACTION_ALREADY_ISSUED');
        const child = action.kind === 'continuation' ? calls(current).find(record => record.action.action_id === action.original_action_id && record.childID === action.host_handle) : null;
        if (action.kind === 'continuation' && !child?.received) throw roleError('APA_ROLE_HANDLE_MISMATCH');
        return { ...current, roleDispatches: [...calls(current), {
          action, scope, input: structuredClone(event.input), messageID: event.messageID, toolID: event.id, issuedAt: Date.now(),
          handleRule: descriptor.request.packet?.host_action_scope?.dispatch?.result_handle?.pattern,
        }] };
      });
    }
    if (binding?.kind === 'child' && ['read', 'write'].includes(event.tool) && await authorize({ binding, event })) {
      const path = normalizedPath(root, event.input.path);
      if (event.tool === 'write') {
        const scope = await activeChild(binding,event.agent);
        if (scope?.draftPath && samePath(path,scope.draftPath)) {
          parseRoleOutput(event.input.content,scope);
          await checkTranslationLocks(scope,event.input.content);
        }
        if (scope?.role === 'results' && scope.task.source_root && samePath(path, scope.nativePath)) parseRoleOutput(event.input.content, scope);
        if (scope?.resultModules && samePath(path,scope.nativePath)) await checkpointResultWrite(scope,event.input.content);
        if (scope?.revisionInstruction && samePath(path,scope.draftPath ?? scope.nativePath)) await checkNativeRevision(scope,root,event.input.content);
        if (scope?.role === 'translation' && samePath(path,scope.nativePath)) await checkTranslationLocks(scope,event.input.content);
      }
      fileCalls.set(callKey(event), { action: event.tool === 'write' ? 'edit' : 'read', path });
    }
  }

  function childBinding(session, parent, record) {
    return { kind: 'child', sessionID: session.id, parentSessionID: parent.sessionID, actionID: record.action.action_id,
      runId: record.action.run_id, agent: record.input.agent, scope: record.scope };
  }

  async function onPrompt({ session, parentBinding, event }) {
    if (parentBinding?.kind !== 'main' || !session || session.parentID !== parentBinding.sessionID || session.fork) return null;
    let matched;
    const parent = await updateBinding(parentBinding.sessionID, current => {
      const eligible = calls(current).filter(record => !record.rejected && !record.received && (!record.childID || record.childID === session.id)
        && record.input.agent === session.agent
        && (record.action.kind === 'continuation'
          ? record.action.host_handle === session.id && event.prompt.text === record.input.prompt
          : event.prompt.text === nativeHeader + record.input.prompt));
      if (eligible.length !== 1) return current;
      matched = { ...eligible[0], childID: session.id, childPromptID: event.messageID, admittedAt: Date.now() };
      return { ...current, roleDispatches: calls(current).map(record => record === eligible[0] ? matched : record) };
    });
    if (!matched) return null;
    const child = childBinding(session, parent, matched);
    await updateBinding(session.id, () => child);
    return child;
  }

  async function bindChild({ session, parentBinding }) {
    if (parentBinding?.kind !== 'main' || !session || session.parentID !== parentBinding.sessionID || session.fork) return null;
    const record = calls(parentBinding).findLast(record => record.childID === session.id);
    return record?.childPromptID && !record.rejected && record.input?.agent === session.agent
      ? childBinding(session, parentBinding, record) : null;
  }

  function observation(record) {
    const { action, input } = record;
    return {
      status: 'observed', action_id: action.action_id, run_id: action.run_id, parent_session_id: record.parentID,
      ...(action.kind === 'continuation' ? { execution_id: action.execution_id } : { input_fingerprint: action.input_fingerprint, port: action.port }),
      agent_id: record.childID, tool_call: { name: nativeTool, arguments: input },
    };
  }

  async function reconcileReturn(parent, record, receipt) {
    if (record.received) return record;
    const found = record.hostReturn ?? receipt ?? savedCall(await getMessages(parent.sessionID), record);
    if (!found || !record.childPromptID || record.childID !== found.handle) return record;
    const session = await getSession(found.handle);
    if (session?.parentID !== parent.sessionID || session.fork || session.agent !== record.input.agent) return record;
    const pattern = record.handleRule && new RegExp(record.handleRule);
    const raw = found.raw ?? (pattern ? [found.text, found.structured].find(value => pattern.exec(value)?.[1] === found.handle) : found.text);
    if (!raw) return record;
    const current = await updateCall(parent.sessionID, record.action.action_id, row => ({ ...row, hostReturn: { raw, handle: found.handle }, parentID: parent.sessionID }));
    const latest = calls(current).find(row => row.action.action_id === record.action.action_id);
    const event = latest.action.kind === 'continuation'
      ? { kind: 'continuation-receipt', execution_id: latest.action.execution_id, observation: observation(latest) }
      : { kind: 'host_observation', action_id: latest.action.action_id, observation: observation(latest) };
    const result = await bridge.recordEvent(current, event, { rawResult: raw });
    if (reconciliation(result)) return { ...latest, reconcileCode: result.code };
    const updated = await updateCall(parent.sessionID, latest.action.action_id, row => ({ ...row, received: true }));
    return calls(updated).find(row => row.action.action_id === latest.action.action_id);
  }

  async function after({ binding, event }) {
    fileCalls.delete(callKey(event));
    if (binding?.kind !== 'main' || event.tool !== nativeTool || event.status !== 'completed') return;
    const receipt = candidateFromResult(event.result);
    if (!receipt) return;
    await ordered(binding.sessionID, async () => {
      const parent = await loadBinding(binding.sessionID);
      const record = calls(parent).find(row => row.toolID === event.id && row.messageID === event.messageID && isDeepStrictEqual(row.input, event.input));
      if (record) await reconcileReturn(parent, record, receipt);
    });
  }

  async function recordHostEvent({ binding, event }) {
    if (binding?.kind !== 'main' || event?.type !== 'session.tool.success') return;
    const data = event.data ?? event.properties;
    if (!data?.executed || data.sessionID !== binding.sessionID) return;
    const receipt = candidateFromResult(data);
    if (!receipt) return;
    await ordered(binding.sessionID, async () => {
      const parent = await loadBinding(binding.sessionID);
      const record = calls(parent).find(row => row.toolID === data.id && row.messageID === data.assistantMessageID);
      if (record) await reconcileReturn(parent, record, receipt);
    });
  }

  async function collect(binding, requestedAction) {
    return ordered(binding.sessionID, async () => {
      const parent = await loadBinding(binding.sessionID);
      const latest = new Map(calls(parent).map(record => [record.action.original_action_id ?? record.action.action_id, record]));
      const candidates = [...latest].filter(([original, record]) => (!record.accepted || requestedAction) && (!record.rejected || requestedAction && record.collectionRejection)
        && (!requestedAction || original === requestedAction || record.action.action_id === requestedAction)).map(([, record]) => record);
      const states = [];
      for (const pending of candidates) {
        const action_id = pending.action.action_id;
        if (pending.accepted) { states.push({ action_id, status: 'accepted' }); continue; }
        const record = await reconcileReturn(parent, pending);
        if (record.collectionRejection) { states.push({ action_id, ...record.collectionRejection }); continue; }
        if (!record.received) { states.push({ action_id, status: 'reconcile', code: record.reconcileCode ?? 'APA_ROLE_RETURN_UNAVAILABLE' }); continue; }
        const child = await getSession(record.childID);
        if (child?.parentID !== parent.sessionID || child.fork || child.agent !== record.input.agent) { states.push({ action_id, status: 'reconcile', code: 'APA_ROLE_HANDLE_MISMATCH' }); continue; }
        if (!settled(child, record)) { states.push({ action_id, status: 'running' }); continue; }
        if (!child.outcome || !record.scope.editorRepair && (child.outcome !== 'succeeded' || !await plainFile(record.scope.nativePath))) {
          const progress = supportsStrictRevision(record.scope.revisionProfile) &&
            (await loadBinding(record.childID))?.roleToolProgress;
          if (progress?.action_id === (record.action.original_action_id ?? action_id) && progress?.blocked) {
            states.push({action_id,...progress.blocked,host_outcome:child.outcome});
            continue;
          }
          states.push({ action_id, status: 'incomplete', outcome: child.outcome,
            ...(record.scope.reviewScope && child.outcome ? { next_operation: 'next',
              message: '调用 apa_step 的 next 查看控制器补注入口和缺失范围。' } : {}) });
          continue;
        }
        const original = record.action.kind === 'continuation' ? calls(parent).find(row => row.action.action_id === record.action.original_action_id) : record;
        if (!original?.received || original.childID !== record.childID || record.action.kind === 'continuation' && record.action.host_handle !== child.id) {
          states.push({ action_id, status: 'reconcile', code: 'APA_ROLE_ORIGINAL_RETURN_UNAVAILABLE' });
          continue;
        }
        if (record.scope.draftPath) {
          try {
            const active = await loadBinding(record.childID);
            const scope = canAmendRoleScope(record.scope)
              ? await activeChild(active,child.agent,{refreshScope:true}) : record.scope;
            if (!scope) throw roleError('APA_ROLE_HANDLE_MISMATCH');
            await assertCheckedRoleOutput(scope,await readFile(record.scope.nativePath));
          }
          catch (error) { states.push({action_id,status:'rejected',code:error.code ?? error.message}); continue; }
        } else if (record.scope.revisionInstruction && record.scope.role !== 'translation' && await plainFile(record.scope.nativePath)) {
          try { await checkNativeRevision(record.scope,root,await readFile(record.scope.nativePath,'utf8'),{collect:true}); }
          catch (error) { states.push({action_id,status:'rejected',code:error.code ?? error.message}); continue; }
        }
        const result = record.scope.editorRepair
          ? await bridge.recordEvent(parent, { kind: 'accept-editor-repair', execution_id: record.action.execution_id, settled: true,
            ...(child.outcome === 'succeeded' ? {} : { host_outcome: 'incomplete' }) })
          : record.scope.reviewScope
          ? await bridge.recordEvent(parent, { kind: 'accept-review-scope', execution_id: record.action.execution_id })
          : await bridge.recordEvent(parent, { kind: 'result', action_id: original.action.action_id, observation: observation(original) }, { rawResult: original.hostReturn.raw })
            .catch(error => {
              const recovery = error.details?.recovery;
              const translation = translationCollectionRecovery(original, record, recovery);
              if (translation) return { translation };
              const editorRejected = original.scope.role === 'reading-editor' && record.scope.role === 'reading-editor'
                && typeof error.code === 'string' && error.code.startsWith('READING_FIRST_EDITOR_') && recovery?.code === error.code
                && recovery.action_id === original.action.action_id;
              if (recovery?.action !== 'continuation-intent' ||
                  !(recovery.writer_revision === true || recovery.results_chart_repair === true || editorRejected)) throw error;
              return { ...recovery, status: 'rejected', code: error.code, resumable: true, original_action_id: original.action.action_id,
                ...(editorRejected ? { next_operation: 'resume-role' } : {}) };
            });
        if (result?.translation) {
          const collectionRejection = result.translation;
          if (collectionRejection.terminal || collectionRejection.resumable) {
            await updateCall(parent.sessionID, action_id, row => ({ ...row, collectionRejection,
              ...(collectionRejection.terminal ? { rejected: true } : {}) }));
          }
          states.push({ action_id, ...collectionRejection });
          continue;
        }
        if (reconciliation(result)) { states.push({ action_id, status: 'reconcile', code: result.code }); continue; }
        if (result?.rejection || result?.status === 'rejected') {
          const fields = result.fields ?? result.rejection?.fields;
          const scopeFields = result.scope_fields ?? result.rejection?.scope_fields;
          const validation = result.validation ?? result.rejection?.validation;
          const collectionRejection = { status: 'rejected', code: result.rejection?.reason ?? result.code ?? 'APA_ROLE_RESULT_REJECTED',
            ...(record.scope.editorRepair && child.outcome !== 'succeeded' ? { outcome: child.outcome } : {}),
            ...(Array.isArray(fields) ? { fields } : {}),
            ...(Array.isArray(scopeFields) ? { scope_fields: scopeFields } : {}),
            ...(Array.isArray(validation) || validation?.field || validation?.from_stage && validation?.to_stage ? { validation } : {}),
            ...(result.resumable ? { resumable: true, original_action_id: result.original_action_id,
              ...(result.next_operation === 'resume-role' ? { next_operation: result.next_operation } : {}),
              ...(result.knowledge_id ? { knowledge_id: result.knowledge_id } : {}),
              ...(result.section_id ? { section_id: result.section_id } : {}),
              ...(result.section_ids ? { section_ids: result.section_ids } : {}),
              ...(result.visual_id ? { visual_id: result.visual_id } : {}),
              ...(result.panels ? { panels: result.panels } : {}),
              ...(result.gap_ids ? { gap_ids: result.gap_ids } : {}) } : {}) };
          await updateCall(parent.sessionID, action_id, row => ({ ...row, ...(result.resumable ? {} : { rejected: true }), collectionRejection }));
          states.push({ action_id, ...collectionRejection });
          continue;
        }
        const accepted = record.scope.reviewScope ? Array.isArray(result?.routing?.gaps)
          : (!record.scope.editorRepair || result?.status === 'pending_review')
            && matchesOwnedResult(result?.receipt ?? result, record.action.run_id, record.scope.editorRepair ?? original.scope.task);
        if (!accepted) { states.push({ action_id, status: 'reconcile', code: 'APA_ROLE_RESULT_UNCONFIRMED' }); continue; }
        await updateBinding(parent.sessionID, current => ({ ...current, roleDispatches: calls(current).map(row =>
          !row.rejected && (row.action.original_action_id ?? row.action.action_id) === original.action.action_id ? { ...row, accepted: true } : row) }));
        states.push({ action_id, status: 'accepted' });
      }
      return states;
    });
  }

  async function resumeRole(binding, actionID, feedback) {
    return ordered(binding.sessionID, async () => {
      const parent = await loadBinding(binding.sessionID);
      const pending = calls(parent).find(row => row.action.action_id === actionID && !row.rejected && row.action.kind !== 'continuation');
      if (!pending) throw roleError('APA_ROLE_CONTINUATION_UNAVAILABLE');
      const record = await reconcileReturn(parent, pending);
      if (!record.received) return { action_id: actionID, status: 'reconcile', code: record.reconcileCode ?? 'APA_ROLE_RETURN_UNAVAILABLE' };
      const original = await getSession(record.childID);
      if (original?.parentID !== parent.sessionID || original.fork || original.agent !== record.input.agent) throw roleError('APA_ROLE_HANDLE_MISMATCH');
      const previous = calls(parent).findLast(row => row.action.original_action_id === actionID);
      if (previous && !previous.received) return { action_id: actionID, status: 'reconcile', code: 'APA_ROLE_RETURN_UNAVAILABLE' };
      if (previous?.collectionRejection?.terminal) return { action_id: previous.action.action_id, ...previous.collectionRejection };
      if (!settled(original, previous ?? record) || !original.outcome) return { action_id: actionID, status: 'running' };
      if (previous?.scope.reviewScope && parent.lastAction?.kind === 'review-scope') {
        return { status: 'reconcile', kind: 'review-scope', ...await reviewScopeStep(parent, getSession, false) };
      }
      if (feedback !== undefined && (typeof feedback !== 'string' || feedback.length > 1600)) throw roleError('APA_ROLE_FEEDBACK_INVALID');
      const note = feedback?.trim();
      const result = await bridge.recordEvent(parent, { kind: 'continuation-intent', action_id: actionID, execution_id: randomUUID(),
        message: `${record.scope.instruction}\n按原任务指令和输出归属继续。${note ? '\n本任务修订说明：' + note : ''}`, stop_reason: { kind: 'unknown' } });
      return { status: result.status, action: result.action, kind: result.kind, code: result.code, message: result.message, execution_id: result.execution_id,
        ...(result.code === 'READING_TRANSLATION_FINAL_INVALID' && result.final_rejection
          ? { final_rejection: { code: result.final_rejection.code, ...translationRepairDetails(result.final_rejection) } } : {}) };
    });
  }

  async function advanceTrackedRole(binding, actionID) {
    const [collection] = await collect(binding, actionID);
    if (!['incomplete', 'running'].includes(collection?.status)) return { collection };
    const parent = await loadBinding(binding.sessionID);
    const record = calls(parent).find(row => row.action.action_id === collection.action_id);
    if (!record) return { collection };
    const originalActionID = record.action.original_action_id ?? record.action.action_id;
    const previous = calls(parent).findLast(row => row.action.original_action_id === originalActionID);
    if (collection.status === 'running' || previous || collection.outcome !== 'succeeded') return { collection, originalActionID, hostHandle: record.childID };
    const retry = await resumeRole(binding, originalActionID,
      '原子会话已结束，指定交付文件尚未落盘。请沿用已读取的材料，按原任务范围继续，完成后写入原指定输出。');
    return { collection, retry, originalActionID, hostHandle: record.childID };
  }

  async function operate({ binding, operation, args = {}, context }) {
    if (mainOperations.has(operation) && binding?.kind === 'main') {
      const result = operation === 'collect' ? await collect(binding, args.action_id) : await resumeRole(binding, args.action_id, args.feedback);
      return textResult(await (bridge.boundResponse?.(binding, result) ?? result));
    }
    return (translationRepairs.has(operation) || ['submit-output','write-output','check-output','translation-checkpoint','amend-repair-scope',
      'submit-result-module','assemble-results','read-assignment','read-page','render-regions',...knowledgeOperations].includes(operation))
      ? ordered(binding?.sessionID, () => operateChild(binding, operation, args, context))
      : operateChild(binding, operation, args, context);
  }

  async function operateChild(binding, operation, args, context) {
    const scope = childOperations.has(operation) && await activeChild(binding, context?.agent, {refreshScope:true});
    if (!scope || !context.id || !context.messageID) throw roleError('APA_ROLE_OPERATION_DENIED');
    if (operation === 'inspect-repair-scope' || operation === 'amend-repair-scope') {
      const link = await linkedRole(binding);
      if (!link || !canAmendRoleScope(scope) ||
          operation === 'amend-repair-scope' && args.amendment?.action_id !== scope.actionID) throw roleError('APA_ROLE_OPERATION_DENIED');
      return textResult(await bridge.repairScope(link.parent,operation,{...args,action_id:scope.actionID}));
    }
    const lease = callKey(context);
    const assertFile = async (action, path) => {
      fileCalls.set(lease, { action, path });
      const invocation = { sessionID: context.sessionID, agent: context.agent, source: { type: 'tool', id: context.id, messageID: context.messageID } };
      if (!within(root, path)) await ctx.permission.assert({ ...invocation, action: 'external_directory', resources: [externalResource(path)] });
      await ctx.permission.assert({ ...invocation, action, resources: [nativeResource(root, path)] });
    };
    try {
      const invoke = progress => runRoleTool({...scope,readProgress:progress?.readProgress},
        operation,{...args,runId:binding.runId,directory:root},assertFile);
      if (!stagedRoleRevision(scope.revisionProfile)) return invoke();
      return await recoverableRoleTool(scope,binding,operation,args,lease,invoke);
    }
    finally { fileCalls.delete(lease); }
  }

  async function recoverableRoleTool(scope,binding,operation,args,lease,invoke) {
    const current = await loadBinding(binding.sessionID);
    const previous = current.roleToolProgress?.action_id === scope.actionID ? current.roleToolProgress : null;
    const failures = previous?.failures ?? {};
    const currentRevision = supportsStrictRevision(scope.revisionProfile);
    if (operation === 'read-diagnostic') {
      const rows = Object.values(failures).find(row => row.diagnostic_id === args.diagnostic_id)?.diagnostics;
      const start = args.offset ?? 1;
      if (!Array.isArray(rows) || !Number.isSafeInteger(start) || start < 1) throw roleError('APA_ROLE_DIAGNOSTIC_NOT_FOUND');
      return textResult({diagnostic_id:args.diagnostic_id,diagnostics:rows.slice(start-1,start+6),
        next:start+7<=rows.length ? start+7 : null});
    }
    const draft = !['read-assignment','read-page','describe-assignment'].includes(operation) && scope.draftPath && await plainFile(scope.draftPath)
      ? digest(await readFile(scope.draftPath)) : null;
    const key = digest(canonical([operation,args,draft,previous?.moduleRevision]));
    const saved = failures[key];
    if (currentRevision && previous?.requestReplies?.[lease]) return textResult(previous.requestReplies[lease]);
    if (currentRevision && operation === 'submit-output' && saved?.reply.status === 'blocked'
      && ['APA_ROLE_REVISION_FIELD_INVALID','APA_ROLE_WRITER_UPDATES_INVALID','READING_FIRST_REPAIR_SCOPE_EXCEEDED'].includes(saved.reply.rejection_code)) {
      return textResult(saved.reply);
    }
    if (!currentRevision && saved?.calls.includes(lease)) return textResult(saved.reply);
    if (!currentRevision && saved?.calls.length >= 2) return textResult({...saved.reply,status:'blocked',code:'APA_ROLE_NO_PROGRESS',
      rejection_code:saved.reply.code,attempts:saved.calls.length,message:'相同输入与版本已失败两次。按回执修改指定字段后再试。'});
    let result, body;
    try {
      result = await invoke(previous);
      if (typeof result.content === 'string') {
        try { body = JSON.parse(result.content); } catch {}
      }
    } catch (error) {
      if (!error.code || !/^(APA_ROLE_|PDF_REGION_|SCIENCE_|RESULT_MODULE_|READING_FIRST_|READING_TRANSLATION_|READING_REVIEW_|READING_REPAIR_|RF_)/.test(error.code)) throw error;
      body = {status:'rejected',code:error.code,...error.details,message:error.message.slice(0,512)};
    }
    if (body?.status === 'rejected') {
      const {diagnostics,...details} = body;
      const diagnosticID = Array.isArray(diagnostics) ? 'sha256:' + digest(JSON.stringify(diagnostics)) : undefined;
      let reply = {operation,...details,...(diagnosticID ? {diagnostic_id:diagnosticID,diagnostics:diagnostics.slice(0,7),
        ...(diagnostics.length>7 ? {next_operation:'read-diagnostic',next:8} : {})} : {})};
      const target = currentRevision ? retryTarget(operation,args,details,[draft,previous?.moduleRevision]) : null;
      const last = previous?.lastFailure;
      const attempts = target && last?.key === target.key ? last.attempts + 1 : 1;
      if (target && attempts >= 2) reply = {...reply,status:'blocked',code:'APA_ROLE_NO_PROGRESS',rejection_code:reply.code,
        attempts,category:target.category,next_operation:reply.next_operation ?? 'describe-assignment',
        message:'该目标连续两次未通过校验。请核对问题字段和允许值。补齐材料或修正草稿后可在同一任务提交。'};
      const readState = currentRevision && operation === 'read-assignment' && details.content_fingerprint && (args.target_id || args.material_id) &&
        ({APA_ROLE_REVIEW_READ_TARGET_CHANGED:'changed',APA_ROLE_REVIEW_READ_TARGET_MISSING:'unavailable'}[details.code]);
      const row = {calls:[...(saved?.reply.code===reply.code ? saved.calls : []),lease],reply,diagnostic_id:diagnosticID,diagnostics};
      await updateBinding(binding.sessionID,value=>({...value,roleToolProgress:{...previous,action_id:scope.actionID,
        ...(readState ? {readProgress:{...previous?.readProgress,[indexedReadKey(args)]:{
          read_state:readState,content_fingerprint:details.content_fingerprint,
        }}} : {}),
        ...(currentRevision ? {requestReplies:Object.fromEntries([...Object.entries(previous?.requestReplies ?? {}),[lease,reply]].slice(-24)),
          ...(target ? {lastFailure:{key:target.key,attempts},blocked:attempts >= 2 ? reply : null} : {})} : {}),
        failures:Object.fromEntries([...Object.entries(failures).filter(([id])=>id!==key),[key,row]].slice(-24))}}));
      return textResult(reply);
    }
    const auditRead = operation === 'read-assignment' && (args.target_id || args.section_id || args.material_id)
      ? {operation,issue_id:args.issue_id,target_id:args.target_id,section_id:args.section_id,material_id:args.material_id,
        reason:args.reason,content_fingerprint:body?.content_fingerprint,
        offset:body?.start,column:body?.column,next:body?.next,next_column:body?.next_column,bytes:Buffer.byteLength(body?.text ?? '')}
      : operation === 'read-page' ? {operation,source:args.source,page:args.page,bbox:args.bbox,
        bytes:Buffer.byteLength(result.content[0].text)+Math.floor(result.content[1].uri.split(',')[1].length*3/4)} : null;
    // Recovery can advance the ledger without changing the draft bytes.
    const recovered = operation === 'submit-output' && body?.status === 'saved' && body.completion_fingerprint;
    const progress = currentRevision && (body?.status === 'ready-for-collection' || body?.result_fingerprint && body.result_fingerprint !== body.base_fingerprint
      || Number.isSafeInteger(body?.revision) && body.revision !== previous?.moduleRevision);
    const readProgress = currentRevision && nextReadProgress(previous,args,body);
    if (auditRead || Number.isSafeInteger(body?.revision) || body?.normalization || recovered || progress || readProgress) {
      await updateBinding(binding.sessionID,value=>({...value,roleToolProgress:{...previous,action_id:scope.actionID,
        ...(progress ? {lastFailure:null,blocked:null} : {}),
        ...(readProgress ? {readProgress:{...previous?.readProgress,[readProgress.key]:readProgress.value}} : {}),
        ...(recovered ? {failures:Object.fromEntries(Object.entries(failures).filter(([,row])=>row.reply.code !== 'APA_ROLE_NATIVE_DRAFT_CHANGED'))} : {}),
        ...(Number.isSafeInteger(body?.revision) ? {moduleRevision:body.revision} : {}),
        ...(body?.normalization ? {normalizations:[...(previous?.normalizations ?? []).filter(row=>row.call!==lease),
          {call:lease,operation,...body.normalization}].slice(-48)} : {}),
        reads:[...(previous?.reads ?? []).filter(read=>read.call!==lease),...(auditRead ? [{...auditRead,call:lease}] : [])].slice(-160)}}));
    }
    return result;
  }

  async function rejectToolInput(binding,args,context,diagnostic) {
    const scope = await activeChild(binding,context.agent);
    if (!stagedRoleRevision(scope?.revisionProfile) || !context.id || !context.messageID) return textResult(diagnostic);
    return ordered(binding.sessionID,()=>recoverableRoleTool(scope,binding,diagnostic.operation,args,callKey(context),
      ()=>textResult(diagnostic)));
  }

  const childInstructions = async (binding, agent) => roleInstructions(await activeChild(binding, agent));
  return { authorize, before, after, bindChild, onPrompt, recordHostEvent, operate, rejectToolInput, advanceTrackedRole, childInstructions };
}
