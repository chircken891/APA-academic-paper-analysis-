import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { controlFile, digest, fail, ownedFile, readJson } from './bridge-runtime.mjs';

const replyRequired = 'APA_OPENCODE_PUBLICATION_APPROVAL_REQUIRED';
const lastUser = history => history.findLast(row => row.type === 'user');
const proposalDigest = proposal => 'sha256:' + digest(JSON.stringify(proposal, null, 2) + '\n');
const scopeFor = (binding, basis) => ({ session_id: binding.sessionID, run_id: binding.runId, run_root: binding.runRoot, basis });

function describedProposal(history, hash) {
  return history.findLastIndex(row => row.type === 'assistant' && row.content?.some?.(part => {
    if (part.type !== 'tool' || part.name !== 'apa_step' || part.state?.status !== 'completed'
      || part.state.input?.operation !== 'prepare-publication') return false;
    let result = part.state.content ?? part.state.output?.output ?? part.state.output;
    if (Array.isArray(result) && result.length === 1 && result[0]?.type === 'text') result = result[0].text;
    if (typeof result?.content === 'string') result = result.content;
    try { return (typeof result === 'string' ? JSON.parse(result) : result)?.proposal_sha256 === hash; }
    catch { return false; }
  }));
}

function restoreDescribedScope(binding, scope, saved, history) {
  if (binding.publicationScope || !saved) return false;
  const activation = history.findIndex(row => row.id === binding.activationMessageID && row.type === 'user');
  const described = describedProposal(history, saved.data.proposal_sha256);
  const afterMessageID = history[described]?.id;
  if (activation < 0 || described <= activation || !afterMessageID) return false;
  binding.publicationScope = { scope, afterMessageID };
  return true;
}

function proposalSummary(prepared) {
  const { proposal_sha256 } = prepared;
  const { files, hashes, counts, unresolved_minor_issues = [] } = prepared.proposal.entries[0].original.summary;
  return { status: 'awaiting_approval', next_operation: 'approve', publishable: false, business_writes: 0,
    unresolved_minor_issues,
    proposal_sha256, hashes, counts, file_count: files.length, files: files.slice(0, 8).map(({ path, kind, byte_sha256 }) => ({ path, kind, byte_sha256 })) };
}

export function createPublicationBridge({ assertRoot, runFlags, runNode, reviewWorker, saveResponse, working, evidenceMode = 'actual' }) {
  async function queue(binding, command, flags, options) {
    const root = await assertRoot();
    return runNode([join(root, 'scripts', 'v3', 'reading-first-publication-queue-cli.mjs'), command, '--vault-root', root, ...flags], options);
  }

  async function review(binding) {
    await runFlags(binding);
    if (binding.lastAction?.status !== 'reading_complete') fail('APA_OPENCODE_REVIEW_NOT_COMPLETE');
    return runNode([reviewWorker, 'resources', await assertRoot(), binding.runRoot, binding.runId]);
  }

  function reset(binding, scope, afterMessageID) {
    binding.publicationScope = { scope, afterMessageID };
    binding.publicationProposal = null;
    binding.publicationApproval = null;
    binding.publicationReport = null;
  }

  async function readProposal(binding, basis) {
    if (!binding.publicationProposal) return null;
    const path = await ownedFile(working(binding), binding.publicationProposal);
    const data = await readJson(path);
    const entries = data.proposal?.entries;
    if (!Array.isArray(entries) || entries.length !== 1 || entries[0].input.run !== binding.runId
      || entries[0].input.runRoot !== binding.runRoot || data.proposal.vault_root !== await assertRoot()
      || data.proposal.evidence_mode !== evidenceMode || proposalDigest(data.proposal) !== data.proposal_sha256
      || basis && !same(entries[0].original.original_source, basis)) return null;
    return { data, path };
  }

  async function readEntry(binding) {
    await runFlags(binding);
    return (await queue(binding, 'status', ['--run', binding.runId])).entry;
  }

  async function bounded(binding, short, detail, full = short) {
    const value = detail === undefined ? full : { ...full, detail };
    if (short === full && Buffer.byteLength(JSON.stringify(value)) <= 8192) return value;
    const result = { ...short, response: await saveResponse(binding, value) };
    if (Buffer.byteLength(JSON.stringify(result)) <= 8192) return result;
    const { unresolved_minor_issues, ...compact } = result;
    return { ...compact, unresolved_minor_issue_count: unresolved_minor_issues?.length ?? 0 };
  }

  async function describeProposal(binding, prepared, message) {
    const short = { ...proposalSummary(prepared), ...(message ? { message } : {}) };
    if (short.file_count === short.files.length) return bounded(binding, short);
    const { files } = prepared.proposal.entries[0].original.summary;
    return bounded(binding, short, undefined, { ...short, files });
  }

  async function rememberReviewed(binding, host) {
    if (!host?.getMessages || binding.publicationScope?.scope.run_id === binding.runId) return;
    const user = lastUser(await host.getMessages(binding.sessionID));
    if (!user?.id) return;
    const { basis } = await review(binding);
    // Legacy proposals are matched to their completed tool result on first approval.
    if (!binding.publicationProposal) reset(binding, scopeFor(binding, basis), user.id);
  }

  async function prepare(binding, host, reviewed, { fresh = false } = {}) {
    const root = await assertRoot();
    const { basis, resources } = reviewed ?? await review(binding);
    const scope = scopeFor(binding, basis);
    if (fresh || !same(binding.publicationScope?.scope, scope)) {
      const user = lastUser(await host.getMessages(binding.sessionID));
      reset(binding, scope, user?.id);
    }
    const entries = await controlFile(root, working(binding), 'publication-entries', [{ run: binding.runId, runRoot: binding.runRoot, resources }]);
    const data = await queue(binding, 'prepare', ['--entries', entries, '--evidence-mode', evidenceMode], { signal: host.signal });
    if (!same(data.proposal.entries[0].original.original_source, basis)) fail('APA_OPENCODE_PUBLICATION_CANDIDATE_CHANGED');
    const path = await controlFile(root, working(binding), 'publication-proposal', data);
    binding.publicationProposal = path;
    if (data.proposal.entries[0].original.summary.unresolved_minor_issues?.length) {
      binding.publicationScope.afterMessageID = lastUser(await host.getMessages(binding.sessionID)).id;
    }
    await host.saveBinding();
    return { data, path };
  }

  const nextMessage = {
    published: '本篇已完成发布及核验。',
    awaiting_reapproval: '核对差异后调用 prepare-publication 展示新的清单，再由用户重新批准。',
    recovery_required: '按返回的事务标识与错误核对发布恢复状态。',
    queued: '调用 approve 沿原授权继续等待发布队列。',
    applying: '调用 approve 沿原授权核对事务并恢复。',
  };

  async function approve(binding, host) {
    const currentRun = { session_id: binding.sessionID, run_id: binding.runId, run_root: binding.runRoot };
    const intent = binding.publicationApproval;
    const sameRun = intent && Object.entries(currentRun).every(([key, value]) => intent[key] === value);
    const history = await host.getMessages(binding.sessionID);
    const message = lastUser(history);
    if (!sameRun && (!message?.id || message.id === binding.activationMessageID || message.files?.length
      || typeof message.text !== 'string' || Buffer.byteLength(message.text) > 4096)) fail(replyRequired);
    const proposedAuthorization = message?.id && 'opencode-' + digest(JSON.stringify([binding.sessionID, message.id]));
    const queued = binding.runRoot && await readEntry(binding);
    const recorded = sameRun && queued?.authorization_id === intent.authorization_id && queued.proposal_sha256 === intent.proposal_sha256;
    if (recorded && queued.status === 'published') return bounded(binding, { ...queued, publishable: false, message: nextMessage.published });
    if (recorded && queued.status === 'awaiting_reapproval') {
      return bounded(binding, { ...queued, error: queued.error && { code: queued.error.code },
        publishable: false, next_operation: 'prepare-publication', message: nextMessage.awaiting_reapproval }, queued.error?.details);
    }

    let saved;
    if (sameRun) {
      const reviewed = !recorded && await review(binding);
      saved = await readProposal(binding, reviewed?.basis);
      if (!saved || saved.data.proposal_sha256 !== intent.proposal_sha256) {
        if (reviewed) {
          reset(binding, scopeFor(binding, reviewed.basis), lastUser(history)?.id);
          await host.saveBinding();
        }
        fail('APA_OPENCODE_PUBLICATION_PROPOSAL_CHANGED');
      }
    } else {
      const valid = (await runNode([reviewWorker, 'publication-reply', await assertRoot(), message.text])).valid;
      if (!valid) fail(replyRequired);
      const reviewed = await review(binding);
      const scope = scopeFor(binding, reviewed.basis);
      saved = await readProposal(binding, reviewed.basis);
      const activation = history.findIndex(row => row.id === binding.activationMessageID && row.type === 'user');
      const index = history.findIndex(row => row.id === message.id && row.type === 'user');
      if (!queued) restoreDescribedScope(binding, scope, saved, history);
      const anchor = binding.publicationScope;
      if (!same(anchor?.scope, scope)) {
        reset(binding, scope, message.id);
        await host.saveBinding();
        fail(replyRequired);
      }
      const anchorIndex = history.findIndex(row => row.id === anchor.afterMessageID);
      if (index <= activation || anchorIndex < 0 || index <= anchorIndex || queued?.authorization_id === proposedAuthorization) fail(replyRequired);
      if (queued?.status === 'published' || queued && queued.status !== 'awaiting_reapproval') fail('APA_OPENCODE_PUBLICATION_QUEUE_ALREADY_BOUND');
      if (!saved) {
        saved = await prepare(binding, host, reviewed);
        return describeProposal(binding, saved.data, saved.data.proposal.entries[0].original.summary.unresolved_minor_issues?.length
            ? '请先展示全部待修轻微错误、位置及影响，待用户回复发布后调用 approve。'
            : '展示本篇文件计数与两项哈希，随后在同一轮调用 approve 登记用户本次回复并推进队列。');
      }
      binding.publicationApproval = { ...currentRun, message_id: message.id, user_reply: message.text,
        authorization_id: proposedAuthorization, proposal_sha256: saved.data.proposal_sha256 };
      await host.saveBinding();
    }

    const { authorization_id, user_reply, proposal_sha256 } = binding.publicationApproval;
    let pending = Promise.resolve(), wait;
    let result;
    try {
      result = await queue(binding, 'approve', ['--proposal', saved.path, '--proposal-sha256', proposal_sha256,
        '--authorization-id', authorization_id, '--user-reply', user_reply], { acceptFailure: true, signal: host.signal,
        onProgress: event => {
          if (event.event !== 'publication-waiting') return;
          const { lock, transaction_id, pid, waited_ms } = event;
          wait = { lock, transaction_id, pid, waited_ms };
          binding.publicationWait = { run_id: binding.runId, status: 'queued', authorization_id, proposal_sha256, wait };
          pending = pending.then(() => host.saveBinding());
        },
      });
    } finally {
      await pending;
      binding.publicationWait = null;
      await host.saveBinding();
    }
    const entry = await readEntry(binding);
    const status = entry?.status === 'published' ? 'published'
      : result.status === 'recovery_required' && result.run_id === binding.runId ? result.status
      : entry?.status ?? result.status ?? 'recovery_required';
    const error = result.error ?? entry?.error;
    const { counts, file_count, hashes, unresolved_minor_issues } = proposalSummary(saved.data);
    const publication = { ...entry, status, publishable: false, counts, file_count, hashes, unresolved_minor_issues, authorization_id, proposal_sha256,
      ...(error ? { error: { code: error.code } } : {}),
      ...(result.run_id && result.run_id !== binding.runId ? { blocked_by_run_id: result.run_id } : {}),
      ...(wait ? { wait } : {}),
      next_operation: status === 'awaiting_reapproval' ? 'prepare-publication' : ['queued', 'applying'].includes(status) ? 'approve' : undefined,
      message: nextMessage[status] };
    binding.publicationReport = { status, authorization_id, proposal_sha256,
      ...(publication.transaction_id ? { transaction_id: publication.transaction_id } : {}),
      ...(publication.error ? { error: publication.error } : {}) };
    await host.saveBinding();
    return bounded(binding, publication, error?.details);
  }

  async function prepareForApproval(binding, host) {
    const entry = await readEntry(binding);
    if (entry?.status === 'published') return bounded(binding, { ...entry, message: nextMessage.published, publishable: false });
    if (entry && entry.status !== 'awaiting_reapproval' || binding.publicationApproval && !entry) {
      return bounded(binding, { ...binding.publicationApproval && { authorization_id: binding.publicationApproval.authorization_id,
        proposal_sha256: binding.publicationApproval.proposal_sha256 },
      ...entry, status: entry?.status ?? 'queued', next_operation: 'approve', message: nextMessage[entry?.status ?? 'queued'], publishable: false });
    }
    const reviewed = await review(binding);
    const saved = !entry && await readProposal(binding, reviewed.basis);
    const scope = scopeFor(binding, reviewed.basis);
    if (saved && !binding.publicationScope
      && restoreDescribedScope(binding, scope, saved, await host.getMessages(binding.sessionID))) await host.saveBinding();
    if (saved && same(binding.publicationScope?.scope, scope)) return describeProposal(binding, saved.data);
    const fresh = entry?.status === 'awaiting_reapproval' && binding.publicationApproval?.authorization_id === entry.authorization_id;
    const prepared = await prepare(binding, host, reviewed, { fresh });
    return describeProposal(binding, prepared.data);
  }

  return { approve, prepareForApproval, rememberReviewed, readEntry };
}
