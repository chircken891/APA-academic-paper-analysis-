import { resolve, isAbsolute } from 'node:path';
import { readRegular } from './phase22-active-version.mjs';
import { consumeReadingEvalPlan } from './reading-runtime-cleanup.mjs';

const requested = approval => approval.proposal.members?.map(row => row.run)
  ?? approval.proposal.entries.map(entry => entry.input.run);
const origin = (state, run) => state.approvals.find(record => requested(record).includes(run));
const receipt = row => row?.result?.runtime_cleanup?.eval_retention;
const failure = error => ({ status: 'retryable', code: error.code ?? error.message });

async function queue(vaultRoot) {
  const { readReadingFirstPublicationQueue } = await import('./reading-first-publication-queue.mjs');
  return readReadingFirstPublicationQueue({ vaultRoot });
}

// The original scope may include unready members whose later publication has a different authorization.
export async function readEvalPublicationGate({ repoRoot, runId }) {
  const state = await queue(repoRoot);
  const entry = state.entries.find(row => row.run === runId);
  const sealed = receipt(entry);
  if (entry?.status !== 'published' || !sealed?.plan_sha256 && sealed?.status !== 'retained') return { status: 'waiting_publication' };
  const { readReadingMinorCorrectionStatus } = await import('./reading-minor-corrections.mjs');
  const status = await readReadingMinorCorrectionStatus({ vaultRoot: repoRoot, run: runId });
  const first = origin(state, runId);
  if (!first || !status.scopes.some(scope => scope.authorization_id === first.authorization.authorization_id)) {
    return { status: 'pending', code: 'READING_EVAL_APPROVAL_SCOPE_REQUIRED' };
  }
  for (const scope of status.scopes) {
    const member = scope.members.find(row => row.run === runId);
    if (member?.publication_status !== 'verified' || member.transaction_id !== entry.result.transaction_id
      || member.generation !== entry.result.generation) return { status: 'pending', code: 'READING_EVAL_PROOF_REQUIRED' };
    if (scope.status === 'correcting' || (member.effective_counts ?? member.counts).pending > 0) {
      return { status: 'pending', code: 'READING_EVAL_CORRECTION_PENDING' };
    }
  }
  const protectedPaths = [];
  for (const approval of state.approvals) {
    for (const { input } of approval.proposal.entries) {
      if (input.run === runId || state.entries.some(row => row.run === input.run && row.status === 'published')) continue;
      for (const row of [...input.resources, ...(input.presentationAssetRegistrations ?? [])]) {
        for (const path of [row.source_path, row.resource?.source_path, row.path]) {
          if (typeof path === 'string') protectedPaths.push(isAbsolute(path) ? path : resolve(repoRoot, path));
        }
      }
    }
  }
  return { ready: true, cleanup: entry.result.runtime_cleanup, plan_sha256: sealed.plan_sha256, generation: entry.result.generation,
    transaction_id: entry.result.transaction_id, queuePath: state.queue_path, protectedPaths };
}

function saved(root, entry) {
  const marker = receipt(entry);
  if (!marker) return { status: 'legacy' };
  const base = 'Eval/apa-v3/runs/' + entry.run + '/';
  try {
    const result = JSON.parse(readRegular(root, base + 'eval-retention-result.json'));
    const digest = marker.plan_sha256 ?? JSON.parse(readRegular(root, base + 'eval-retention-retry.json')).plan_sha256;
    if (!digest || result.plan_sha256 !== digest || result.status !== 'complete') throw new Error('READING_EVAL_RESULT_CONFLICT');
    return result;
  } catch (error) {
    if (error.code !== 'ENOENT') return failure(error);
    if (!marker.plan_sha256) return { status: 'retained', code: marker.code };
    return { status: marker.mode === 'preview' ? 'preview' : 'pending', mode: marker.mode, count: marker.count };
  }
}

export function evalRetentionStatus(root, entry) {
  if (entry?.status !== 'published') return { status: 'waiting_publication' };
  if (entry.result.runtime_cleanup?.status === 'retryable') return { status: 'retryable', code: 'READING_RUNTIME_CLEANUP_PENDING' };
  return saved(root, entry);
}

export async function advanceEvalRetention({ vaultRoot, authorizationIds = [], run, retryPending = false, evidenceMode }) {
  const state = await queue(vaultRoot);
  const selected = new Set(authorizationIds);
  if (run) {
    const owner = origin(state, run);
    if (!owner) throw new Error('READING_EVAL_QUEUE_MEMBER_REQUIRED');
    selected.add(owner.authorization.authorization_id);
  }
  if (retryPending) {
    // Drain after a crash between durable queue commit and post-publication processing.
    for (const row of state.entries) {
      if (row.status !== 'published' || !receipt(row) || !['pending', 'preview'].includes(saved(vaultRoot, row).status)) continue;
      selected.add(origin(state, row.run).authorization.authorization_id);
    }
  }
  const results = [], processed = new Map();
  for (const record of state.approvals) {
    const authorization_id = record.authorization.authorization_id;
    if (!selected.has(authorization_id) || evidenceMode && record.proposal.evidence_mode !== evidenceMode) continue;
    const members = [];
    for (const id of requested(record)) {
      const entry = state.entries.find(row => row.run === id);
      let outcome = processed.get(id) ?? evalRetentionStatus(vaultRoot, entry);
      const retry = run === id && outcome.status === 'retained';
      if ((retry || outcome.status === 'pending' || outcome.status === 'preview' && (!retryPending || run))
        && !processed.has(id) && (!run || run === id)) {
        try { outcome = await consumeReadingEvalPlan({ repoRoot: vaultRoot, runId: id }); }
        catch (error) { outcome = failure(error); }
      }
      processed.set(id, outcome);
      members.push({ run: id, publication_status: entry?.status ?? 'unready', ...outcome });
    }
    const counts = {};
    for (const member of members) counts[member.status] = (counts[member.status] ?? 0) + 1;
    const status = counts.retryable ? 'retryable' : counts.waiting_publication || counts.pending || counts.retained ? 'pending'
      : counts.preview ? 'preview' : counts.complete ? 'complete' : 'legacy';
    results.push({ authorization_id, status, counts, members });
  }
  return results;
}

