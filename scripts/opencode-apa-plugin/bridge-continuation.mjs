import { digest, fail } from './bridge-runtime.mjs';
import { reviewScopeStep } from './roles.mjs';

export const continuationLimitReply = /^(?:总上限\s*)?([1-9]\d*)$/u;
const approvalReply = /^批准续接 sha256:[a-f0-9]{64}$/u;
const fingerprintPattern = /^sha256:[a-f0-9]{64}$/u;
const fields = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
const fingerprint = (binding, value) => 'sha256:' + digest(JSON.stringify({ session_id: binding.sessionID, run_id: binding.runId, ...value }));
const approvalText = proposal => '批准续接 ' + proposal;
const nextText = '续接批准已登记。调用 next 获取原运行的待派发动作，按原参数提交。';

const roleNames = {
  evidence: '证据核对', methods: '研究方法', results: '原页与结果核对',
  'english-writer': '原文 Writer', 'chinese-writer': '原文 Writer', translation: '翻译',
  'reading-editor': 'Reading Editor', 'independent-verifier': '独立 Verifier',
  science: '科学核对', writer: 'Writer', editor: 'Reading Editor', renderer: '渲染',
};

async function messageHistory(binding, host) {
  if (host.sessionID !== undefined && host.sessionID !== binding.sessionID) fail('APA_OPENCODE_CONTINUATION_SESSION_MISMATCH');
  const history = (await host.getMessages?.(binding.sessionID) ?? []).filter(row => typeof row.id === 'string' && row.id);
  return { history, admitted: binding.admittedMessages ?? [], admissions: binding.admissions ?? [] };
}

function boundary({ history, admitted }) {
  const opened_at = Date.now();
  return history.length ? { opened_at, history_id: history.at(-1).id }
    : { opened_at, admitted_ids: admitted.map(row => row.messageID) };
}

const historyHas = (messages, id) => id && messages.history.some(row => row.id === id);
const hasBoundary = (messages, saved) => Number.isSafeInteger(saved?.notice_sequence)
  || historyHas(messages, saved?.history_id) || Boolean(saved?.admitted_ids);

function repliesAfter({ history, admitted, admissions }, savedBoundary) {
  if (!savedBoundary) return [];
  const { history_id, admitted_ids, opened_at, notice_sequence, notice_message_id } = savedBoundary;
  const anchor = history.findIndex(row => row.id === (notice_message_id ?? history_id));
  const sequenced = Number.isSafeInteger(notice_sequence);
  const delivered = new Map(admissions.filter(row => row.delivered && Number.isSafeInteger(row.sequence))
    .map(row => [row.messageID, row]));
  const byId = new Map();
  if (sequenced) {
    for (const row of [...delivered.values()].sort((a, b) => a.sequence - b.sequence)) {
      if (!row.messageID || row.sequence <= notice_sequence || typeof row.text !== 'string') continue;
      byId.set(row.messageID, { messageID: row.messageID, text: row.text, sequence: row.sequence });
    }
  } else if (admitted_ids) {
    for (const row of admitted.filter(row => row.messageID && !admitted_ids.includes(row.messageID))) byId.set(row.messageID, row);
  }
  for (const [index, row] of history.entries()) {
    if (row.type !== 'user' || row.files?.length) {
      byId.delete(row.id);
      continue;
    }
    const sequence = delivered.get(row.id)?.sequence ?? row.seq;
    const after = sequenced && Number.isSafeInteger(sequence) ? sequence > notice_sequence
      : anchor >= 0 ? index > anchor && (sequenced || !Number.isSafeInteger(opened_at)
        || !Number.isSafeInteger(row.time?.created) || row.time.created >= opened_at)
        : !sequenced && Number.isSafeInteger(opened_at) && Number.isSafeInteger(row.time?.created) && row.time.created > opened_at;
    if (!after) continue;
    // The context response orders visible messages; reposition them after any older admitted replies.
    byId.delete(row.id);
    byId.set(row.id, { messageID: row.id, text: row.text?.trim() ?? '',
      ...(Number.isSafeInteger(sequence) ? { sequence }
        : Number.isSafeInteger(row.time?.created) ? { created_at: row.time.created } : {}) });
  }
  return [...byId.values()];
}

function previewReport(report) {
  const scope = fields(report, ['status', 'reason', 'can_continue', 'checkpoint_fingerprint', 'issue_ids', 'remaining_task_keys',
    'original_page_results_repair', 'review_source_scope', 'required_additional_calls', 'required_additional_task_calls',
    'recommended_additional_calls', 'translation_allowance', 'includes_local_review', 'max_additional_review_rounds']);
  const budget = fields(report.budget, ['total_limit', 'original_total_limit', 'total_used', 'remaining_total']);
  if (budget.total_limit !== undefined) budget.original_total_limit ??= budget.total_limit;
  const roles = (report.tasks ?? []).map(({ task_id, role }) => ({ task_id, role, name: roleNames[role] ?? role }));
  const issues = (report.issues ?? []).map(row => ({ ...row, owner: roleNames[row.repair_owner] ?? row.repair_owner }));
  const editorRetry = report.editor_retry && fields(report.editor_retry,
    ['action_id', 'task_id', 'native_path', 'code', 'scope_fields', 'validation', ...(report.editor_retry.scope_fields ? [] : ['fields'])]);
  const baseLimit = budget.total_limit;
  return { ...scope, ...(Object.keys(budget).length ? { budget } : {}), ...(issues.length ? { issues } : {}),
    ...(roles.length ? { planned_roles: roles } : {}), ...(editorRetry ? { editor_retry: editorRetry } : {}),
    ...(Array.isArray(scope.remaining_task_keys) ? { remaining_action_count: scope.remaining_task_keys.length } : {}),
    ...(Number.isSafeInteger(baseLimit) && Number.isSafeInteger(scope.required_additional_calls) ? {
      minimum_total_limit: baseLimit + scope.required_additional_calls,
      recommended_total_limit: baseLimit + (scope.recommended_additional_calls ?? scope.required_additional_calls),
    } : {}), ...(report.retry?.action_id ? { retry_action_id: report.retry.action_id } : {}) };
}

function proposalAllowed(scope, isScopeRepair) {
  return scope.can_continue === true && Number.isSafeInteger(scope.required_additional_calls) && scope.required_additional_calls >= 0
    && [0, 1].includes(scope.max_additional_review_rounds)
    && (scope.includes_local_review === true || scope.retry_action_id || isScopeRepair)
    && Number.isSafeInteger(scope.required_additional_task_calls ?? 0) && (scope.required_additional_task_calls ?? 0) >= 0
    && fingerprintPattern.test(scope.checkpoint_fingerprint ?? '')
    && Array.isArray(scope.issue_ids) && scope.issue_ids.length && Array.isArray(scope.remaining_task_keys) && scope.remaining_task_keys.length;
}

export function createContinuationBridge({ inspectReport, recordEvent, runtimeRepairOffer, save, saveResponse, readResponseValue, fits, bounded }) {
  async function shortContinuation(binding, plan) {
    const response = plan.response ?? await saveResponse(binding, plan);
    return { ...fields(plan, ['action', 'kind', 'status', 'reason', 'code', 'can_continue', 'checkpoint_fingerprint',
      'proposal', 'approval_reply', 'cost', 'budget', 'minimum_total_limit', 'recommended_total_limit', 'selected_total_limit',
      'required_additional_calls', 'recommended_additional_calls', 'translation_allowance', 'remaining_action_count', 'retry_action_id',
      'message', 'next_operation', 'action_id', 'original_action_id', 'verifier_resume']), response };
  }

  async function choose(binding, host, report, preview, args, originalVerifierAction) {
    const { required_additional_calls: deficit, max_additional_review_rounds: rounds, required_additional_task_calls: tasks } = preview;
    const from = preview.budget?.total_limit;
    const messages = await messageHistory(binding, host);
    const scope = fingerprint(binding, { report, originalVerifierAction });
    let selection;
    if (deficit > 0) {
      const request = binding.continuationLimitRequest;
      const existingProposal = binding.continuationProposal;
      const existingSelection = request?.scope === scope && existingProposal
        ? (await readResponseValue(binding, existingProposal.response_id)).selection : undefined;
      const waiting = request?.scope === scope && (hasBoundary(messages, request.boundary) || existingSelection
        || repliesAfter(messages, request.boundary).some(row => continuationLimitReply.test(row.text)));
      if (args.total_limit !== undefined && !waiting) fail('APA_OPENCODE_CONTINUATION_LIMIT_MESSAGE_REQUIRED');
      if (!waiting) binding.continuationLimitRequest = { scope, boundary: boundary(messages) };
      const replies = repliesAfter(messages, binding.continuationLimitRequest.boundary);
      const reply = replies.findLast(row => continuationLimitReply.test(row.text)) ?? existingSelection;
      const selected = reply && Number(continuationLimitReply.exec(reply.text)[1]);
      if (args.total_limit !== undefined && !reply) fail('APA_OPENCODE_CONTINUATION_LIMIT_MESSAGE_REQUIRED');
      if (args.total_limit !== undefined && args.total_limit !== selected) fail('APA_OPENCODE_CONTINUATION_LIMIT_MISMATCH');
      if (Number.isSafeInteger(selected) && selected >= preview.minimum_total_limit) {
        selection = { messageID: reply.messageID, text: reply.text, total_limit: selected };
      } else {
        binding.continuationProposal = null;
        return { ...preview, action: 'await-user', kind: 'select-continuation-limit', next_operation: 'inspect-continuation',
          ...(reply ? { code: 'APA_OPENCODE_CONTINUATION_LIMIT_TOO_LOW' } : {}),
          ...(originalVerifierAction ? { original_action_id: originalVerifierAction } : {}),
          message: '向用户展示剩余动作和最低、建议总上限。请用户在原会话回复正整数或「总上限 N」，再调用 inspect-continuation。建议值包含显示的翻译修正余量。' };
      }
    } else {
      binding.continuationLimitRequest = null;
      if (args.total_limit !== undefined) fail('APA_OPENCODE_CONTINUATION_LIMIT_NOT_REQUESTED');
    }
    const authorization = { ...fields(preview, ['checkpoint_fingerprint', 'issue_ids', 'original_page_results_repair', 'review_source_scope', 'retry_action_id']),
      max_additional_calls: selection ? selection.total_limit - from : 0, max_additional_review_rounds: rounds,
      ...(tasks === undefined ? {} : { max_additional_task_calls: tasks }) };
    const proposal = fingerprint(binding, { report, authorization, selection, originalVerifierAction });
    const approval_reply = approvalText(proposal);
    const cost = { scheduled_calls: preview.remaining_task_keys.length, extra_total_calls: authorization.max_additional_calls,
      extra_role_tasks: tasks ?? 0, local_reviews: Number(preview.includes_local_review === true), extra_local_reviews: rounds };
    const response = await saveResponse(binding, { proposal, approval_reply, cost, report, authorization, selection, originalVerifierAction });
    if (binding.continuationProposal?.proposal !== proposal) {
      binding.continuationProposal = { proposal, response_id: response.response_id, boundary: boundary(messages) };
    }
    return { ...preview, action: 'await-user', kind: 'authorize-continuation', next_operation: 'authorize-continuation',
      proposal, approval_reply, cost, response, ...(selection ? { selected_total_limit: selection.total_limit } : {}),
      ...(originalVerifierAction ? { original_action_id: originalVerifierAction } : {}),
      message: '向用户展示本次续接的问题、原页范围、待办角色和额度。用户在原会话回复 approval_reply 后，调用 apa_step 登记批准，只传 operation="authorize-continuation"。' };
  }

  async function inspectContinuation(binding, host, report, args = {}) {
    report ??= await inspectReport(binding);
    const preview = previewReport(report);
    const scopeOnly = preview.status === 'review_unroutable' && preview.remaining_task_keys?.length === 1
      && preview.remaining_task_keys[0] === 'verifier-scope-continuation';
    let output = preview;
    let originalVerifierAction;
    if (scopeOnly && preview.can_continue) {
      const alternate = await reviewScopeStep(binding, host.getSession, true);
      if (alternate.next_operation === 'resume-role' && preview.required_additional_calls > 0) {
        const actionId = alternate.original_action_id;
        const alreadyRequested = binding.continuationLimitRequest?.scope === fingerprint(binding, { report, originalVerifierAction: actionId });
        if (args.resume_verifier ?? alreadyRequested) originalVerifierAction = actionId;
        else output = { ...preview, ...await reviewScopeStep(binding, host.getSession, false),
          verifier_resume: { operation: 'inspect-continuation', resume_verifier: true },
          message: '可从已有审查及目录定位时，在 next 返回的 routing 上补注，使用 0 次模型调用。确需原 Verifier 补齐范围时，调用 inspect-continuation 并传入 resume_verifier: true。' };
      } else output = { ...preview, ...alternate };
    }
    if ((!scopeOnly || originalVerifierAction) && proposalAllowed(preview, scopeOnly)) {
      output = await choose(binding, host, report, preview, args, originalVerifierAction);
    } else {
      binding.continuationProposal = null;
      binding.continuationLimitRequest = null;
      if (args.total_limit !== undefined) fail('APA_OPENCODE_CONTINUATION_LIMIT_NOT_REQUESTED');
      if (preview.can_continue === false && ['READING_FIRST_CONTINUATION_SCIENCE_SCOPE_UNAUTHORIZED',
        'READING_FIRST_EDITOR_RETRY_AVAILABLE'].includes(preview.reason)) {
        const repair = await runtimeRepairOffer(binding, host);
        if (repair) output = { ...preview, ...repair };
        else if (preview.editor_retry) output = { ...preview, next_operation: 'next',
          message: '本次编辑重试沿用原授权。调用 next 获取带字段修正说明的 Editor 派发动作。' };
        else if (preview.reason === 'READING_FIRST_CONTINUATION_SCIENCE_SCOPE_UNAUTHORIZED') output = { ...preview,
          message: '科学修订范围未满足续接条件，当前没有可派发的续接动作。报告阻塞原因和现有预算，等待控制器给出新动作。'
            + '不要向用户索要续接批准、建议调整预算或重复调用续接工具。检查点指纹不能用作续接提案。' };
      }
    }
    await save(binding, host);
    return fits(output) ? output : shortContinuation(binding, output);
  }

  async function authorizeContinuation(binding, host) {
    const saved = binding.continuationProposal;
    const prior = binding.continuationApproval;
    const messages = await messageHistory(binding, host);
    const boundaryForReply = saved?.boundary ?? prior?.boundary;
    const replies = repliesAfter(messages, boundaryForReply);
    const reply = replies.findLast(row => approvalReply.test(row.text));
    if (!saved && prior?.runId === binding.runId && prior.sessionID === binding.sessionID
      && (!reply || reply.text === approvalText(prior.proposal))) {
      return prior.result;
    }
    if (!saved && prior?.runId === binding.runId && reply?.text === approvalText(prior.proposal)) return prior.result;
    if (reply && saved?.approval_candidate && reply.text !== saved.approval_candidate.text) fail('APA_OPENCODE_CONTINUATION_APPROVAL_REQUIRED');
    const verifiedReply = saved?.approval_candidate ?? reply;
    if (!saved || verifiedReply?.text !== approvalText(saved.proposal)) fail('APA_OPENCODE_CONTINUATION_APPROVAL_REQUIRED');
    const proposal = await readResponseValue(binding, saved.response_id);
    const { report, authorization, selection, originalVerifierAction } = proposal;
    if (proposal.proposal !== saved.proposal || fingerprint(binding, { report, authorization, selection, originalVerifierAction }) !== saved.proposal
      || selection && replies.some(row => continuationLimitReply.test(row.text))) fail('APA_OPENCODE_CONTINUATION_APPROVAL_REQUIRED');
    const authorization_id = 'opencode-' + digest(JSON.stringify([binding.sessionID, verifiedReply.messageID]));
    if (!saved.approval_candidate) {
      // Persist the reply identity before the core ledger write so a lost response can retry the same event.
      saved.approval_candidate = verifiedReply;
      await save(binding, host);
    }
    const result = await recordEvent(binding, { kind: 'authorize-continuation', authorization: {
      ...authorization, authorization_id, reason: verifiedReply.text,
    } }, { host });
    if (result.status !== 'authorized') return bounded(result);
    const original_action_id = authorization.retry_action_id ?? originalVerifierAction;
    const response = { ...fields(result, ['status', 'authorization_id']),
      ...(original_action_id ? { next_operation: 'resume-role', original_action_id,
        message: '续接批准已登记。调用 apa_reading_role 的 resume-role 续接原动作，再用 next 获取派发参数。' }
        : { message: nextText }) };
    binding.continuationApproval = { runId: binding.runId, sessionID: binding.sessionID, proposal: saved.proposal,
      boundary: saved.boundary, messageID: verifiedReply.messageID, ...fields(verifiedReply, ['sequence', 'created_at']), result: response };
    binding.continuationProposal = null;
    binding.continuationLimitRequest = null;
    binding.pendingAction = null;
    await save(binding, host);
    return response;
  }

  return { inspectContinuation, authorizeContinuation, shortContinuation };
}
