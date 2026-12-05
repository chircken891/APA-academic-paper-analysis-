import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { dirname, resolve } from 'node:path';
import { authorizeRolePath, deriveRoleScope, normalizedPath, plainFile, roleError, samePath, within } from './roles-materials.mjs';
import { externalResource, nativeResource, runRoleTool, textResult } from './roles-tools.mjs';

const nativeTool = 'subagent';
const roleTool = 'apa_reading_role';
const nativeHeader = 'You are a subagent spawned by another session.\n';
const mainOperations = new Set(['collect', 'resume-role']);
const childOperations = new Set(['read-assignment', 'write-output', 'read-page', 'render-regions', 'translation-checkpoint']);
export const roleOperations = [...mainOperations, ...childOperations];
const calls = binding => binding?.roleDispatches ?? [];
const callKey = ({ sessionID, messageID, id }) => JSON.stringify([sessionID, messageID, id]);
const handlePattern = /^ses_[a-z0-9]+$/i;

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

export function createRoles({ directory, ctx, bridge, loadBinding, updateBinding, getSession, getMessages = async () => [] }) {
  const root = resolve(directory);
  const fileCalls = new Map();
  const journals = new Map();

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

  async function activeChild(binding, agent) {
    if (binding?.kind !== 'child' || !binding.scope || binding.agent !== agent) return null;
    const parent = await loadBinding(binding.parentSessionID);
    if (!parent || parent.kind !== 'main' || parent.runId && parent.runId !== binding.runId) return null;
    const record = calls(parent).find(value => value.action.action_id === binding.actionID && value.childID === binding.sessionID);
    return record && !record.accepted && !record.rejected ? binding.scope : null;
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
    const record = calls(parentBinding).findLast(record => record.childID === session.id && record.childPromptID
      && !record.rejected && record.input.agent === session.agent);
    return record ? childBinding(session, parentBinding, record) : null;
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
    await bridge.recordEvent(current, event, { rawResult: raw });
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
      const candidates = [...latest].filter(([original, record]) => !record.accepted && !record.rejected
        && (!requestedAction || original === requestedAction || record.action.action_id === requestedAction)).map(([, record]) => record);
      const states = [];
      for (const pending of candidates) {
        const record = await reconcileReturn(parent, pending);
        const action_id = record.action.action_id;
        if (!record.received) { states.push({ action_id, status: 'reconcile', code: 'APA_ROLE_RETURN_UNAVAILABLE' }); continue; }
        const child = await getSession(record.childID);
        if (child?.parentID !== parent.sessionID || child.agent !== record.input.agent) { states.push({ action_id, status: 'reconcile', code: 'APA_ROLE_HANDLE_MISMATCH' }); continue; }
        const idleTime = timestamp(child.time?.idle), busyTime = timestamp(child.time?.busy);
        if (!(idleTime >= record.admittedAt) || busyTime > idleTime) { states.push({ action_id, status: 'running' }); continue; }
        if (child.outcome !== 'succeeded' || !await plainFile(record.scope.nativePath)) { states.push({ action_id, status: 'incomplete', outcome: child.outcome }); continue; }
        const original = record.action.kind === 'continuation' ? calls(parent).find(row => row.action.action_id === record.action.original_action_id) : record;
        if (!original?.received || original.childID !== record.childID) { states.push({ action_id, status: 'reconcile', code: 'APA_ROLE_ORIGINAL_RETURN_UNAVAILABLE' }); continue; }
        if (record.scope.reviewScope) await bridge.recordEvent(parent, { kind: 'accept-review-scope', execution_id: record.action.execution_id });
        else await bridge.recordEvent(parent, { kind: 'result', action_id: original.action.action_id, observation: observation(original) }, { rawResult: original.hostReturn.raw });
        await updateBinding(parent.sessionID, current => ({ ...current, roleDispatches: calls(current).map(row =>
          (row.action.original_action_id ?? row.action.action_id) === original.action.action_id ? { ...row, accepted: true } : row) }));
        states.push({ action_id, status: 'accepted' });
      }
      return textResult(states);
    });
  }

  async function resumeRole(binding, actionID) {
    return ordered(binding.sessionID, async () => {
      const parent = await loadBinding(binding.sessionID);
      const record = calls(parent).find(row => row.action.action_id === actionID && row.received && row.action.kind !== 'continuation');
      if (!record) throw roleError('APA_ROLE_CONTINUATION_UNAVAILABLE');
      const original = await getSession(record.childID);
      if (original?.parentID !== parent.sessionID || original.agent !== record.input.agent) throw roleError('APA_ROLE_HANDLE_MISMATCH');
      const previous = calls(parent).findLast(row => row.action.original_action_id === actionID);
      if (previous && !previous.received) return textResult({ action_id: actionID, status: 'reconcile', code: 'APA_ROLE_RETURN_UNAVAILABLE' });
      const result = await bridge.recordEvent(parent, { kind: 'continuation-intent', action_id: actionID, execution_id: randomUUID(),
        message: `${record.scope.instruction}\n按原任务指令和输出归属继续。`, stop_reason: { kind: 'unknown' } });
      return textResult({ status: result.status, action: result.action, code: result.code, execution_id: result.execution_id });
    });
  }

  async function operate({ binding, operation, args = {}, context }) {
    if (mainOperations.has(operation) && binding?.kind === 'main') {
      return operation === 'collect' ? collect(binding, args.action_id) : resumeRole(binding, args.action_id);
    }
    const scope = childOperations.has(operation) && await activeChild(binding, context?.agent);
    if (!scope || !context.id || !context.messageID) throw roleError('APA_ROLE_OPERATION_DENIED');
    const lease = callKey(context);
    const assertFile = async (action, path) => {
      fileCalls.set(lease, { action, path });
      const invocation = { sessionID: context.sessionID, agent: context.agent, source: { type: 'tool', id: context.id, messageID: context.messageID } };
      if (!within(root, path)) await ctx.permission.assert({ ...invocation, action: 'external_directory', resources: [externalResource(path)] });
      await ctx.permission.assert({ ...invocation, action, resources: [nativeResource(root, path)] });
    };
    try { return await runRoleTool(scope, operation, { ...args, runId: binding.runId, directory: root }, assertFile); }
    finally { fileCalls.delete(lease); }
  }

  return { authorize, before, after, bindChild, onPrompt, recordHostEvent, operate };
}
