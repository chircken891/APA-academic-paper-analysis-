import { readFile, lstat, readdir, link, unlink, writeFile } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { resolve, join, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { inspectApaConfig, checkHostProfile, evaluateReadingPreflight, resolveApaConfig } from '../lib/apa-config.mjs';
import { isActiveReadingRole } from '../lib/reading-preflight.mjs';
import { CODEX_HOST_DISPATCH, createConfiguredApaRoleModelPolicy, validateApaRoleModelPolicy, validHostDispatch, OPENCODE_GO_BACKEND, validExternalApiBudget } from '../apa-model-policy.mjs';
import { prepareConfiguredReading, configuredScienceVisualAssignment, getConfiguredReadingDispatchArguments, materializeConfiguredReadingCandidate, DEFAULT_CONFIGURED_INSTRUCTION_PROFILE } from './configured-reading.mjs';
import { continuationParentSessionCode, resolveHostContinuation } from '../lib/apa-host-capabilities.mjs';
import { isContentCompleteReadingProfile, supportsEvidenceRevision, supportsScopedRevision } from '../lib/reading-profiles.mjs';
import { buildReadingActionSummary } from './reading-action-summary.mjs';
import { readBatchRun, updateBatchCheckpoint, writeBatchCheckpoint } from './reading-batch-summary.mjs';
import { readCommittedReadingFirstKnowledgeRegistry } from './reading-first-knowledge-registry.mjs';
import { assertReadingFirstRegisteredSourcesCurrent } from './reading-first-publication.mjs';
import { readingFirstUsedMethodSources } from './reading-first-runtime.mjs';
import { recordReadingFirstPaperIdentityCorrection } from './reading-first-runtime.mjs';
import { assertReadingSourceOutputPath, assertReadingSourceUnchanged, READ_ONLY_SOURCE_ACCESS, readRegisteredSourceMatchMetadata } from './reading-source-policy.mjs';
import { checkTranslationProgress, evaluateTranslationContinuation, findTranslationKnowledgeLinkIssue, inspectTranslationLockedConflict } from './reading-translation-progress.mjs';
import { getScienceBudgetSummary, getSciencePendingContinuations, getScienceContinuation, reserveScienceContinuation, markScienceContinuationDispatched, recordScienceContinuationReceipt, recordScienceComputerControlObservation, getScienceComputerControlReport } from './science-controller.mjs';
import { assertReadingBindingCurrent, getReadingBudgetSummary, getReadingPendingContinuations, reserveReadingContinuation, markReadingContinuationDispatched, recordReadingContinuationReceipt, repairPreparedReadingResultsFeedback } from './reading-first-runtime.mjs';
import { buildReadingSessionTasks } from './reading-session-tasks.mjs';
import { resolveReadingSessionContinuation } from './reading-session-continuation.mjs';
import { ingestObservedRunStep, isExternalResultsEnrichment, stopsNativeRoleAcceptance } from './phase21-runner.mjs';
import { compactionBoundaryEnabled, compactionEnabled } from './reading-compaction.mjs';
import { confirmCompactionReply, createCompactionPause, currentCompactionPause, durableCompaction, showCompactionPause, validCompactionHistory } from './reading-compaction-state.mjs';
import { validateHostReceiptEvidence, normalizeHostReceipt } from './reading-host-evidence.mjs';
import { inspectReadingRuntime, validateRuntimeRepairApproval, validateHistoricalRuntimeRepairApproval, validateRuntimeRebindApproval, describeReadingRuntimeChanges } from './reading-runtime-binding.mjs';
import { abandonReadingRuntimeSnapshotReference, prepareReadingRuntimeSnapshot, previewReadingRuntimeSnapshot, readReadingRuntimeSnapshotReference, registerReadingRuntimeSnapshotReference, verifyReadingRuntimeSnapshot } from './reading-runtime-snapshot.mjs';
import { closeReadingRuntimeRun, cleanupReadingRuntimeRun, readReadingRuntimeTerminal, registerReadingRuntimeCleanupFiles, withReadingRuntimeConsumer } from './reading-runtime-cleanup.mjs';
import { prepareReadingSessionExecution, readReadingSessionExecution, retryReadingSessionCleanup } from './reading-session-cli.mjs';
import { createOwnedArtifactBroker, commitOwnedArtifact, readOwnedArtifact } from './owned-artifact-store.mjs';
import { recoverReadingFirstRejectedEditor, authorizeReadingFirstContinuation, inspectReadingFirstContinuation, annotateReadingFirstReviewScope, inspectReadingFirstSavedCandidate, registerReadingFirstUserRevision, finalizeReadingFirstUserRevision, retainReviewedReadingFirstCandidate, recordReadingFirstKnowledgeIdentityResolution, recordReadingFirstRendererKnowledgeRepair, recordReadingFirstResourceRepair, getReadingFirstRenderedResources } from './reading-first-runtime.mjs';
import { inspectReadingFirstEditorRetry, acceptReadingFirstEditorRetry, readingFirstEditorRetryAcceptances } from './reading-first-runtime.mjs';
import { createScienceController, restoreScienceController, getScienceState, prepareScienceRequests, getScienceRequest, recordScienceDispatchIntent, recordScienceHostObservation, acceptScienceResult, createScienceHandoff, getScienceCompactionReminder } from './science-controller.mjs';
import { candidateInventoryIdentity } from './reading-candidate-rendering.mjs';
import { compactReadingFirstCheckpoint, fingerprintReadingFirst, restoreReadingFirstRuntime, snapshotReadingFirstRuntime, getReadingFirstPendingRequests, getReadingFirstState, recordReadingFirstRequestEvent, getReadingFirstRequestEvents, acceptReadingFirstResult, createReadingFirstEnrichmentRequests, createReadingFirstDraftRequests, createReadingFirstPresentationRequest, createReadingFirstReviewRequest, createReadingFirstRevisionRequests, validateReadingFirstRenderRepair, getReadingCompactionReminder, captureReadingFirstPublicationSource, inspectReadingFirstHostTransfer, setReadingFirstHostTransfer } from './reading-first-runtime.mjs';

const sessions = new WeakMap();
const delegatedSessions = new WeakMap();
const CODE_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const snapshotBinding = manifest => manifest?.profile === 'reading-runtime-snapshot-1.0';
const snapshotApi = manifest => import(pathToFileURL(join(manifest.repo_root, 'scripts', 'v3', 'reading-session.mjs')).href);
const fail = (code, details) => { throw Object.assign(new Error(code), { code, ...(details ? { details } : {}) }); };
const text = value => typeof value === 'string' && !!value.trim();
const clone = value => structuredClone(value);
const validRenderOptions = value => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => ['targetRegistry', 'existingTargets', 'knowledgeRegistry'].includes(key));
const same = (a, b) => fingerprintReadingFirst(a) === fingerprintReadingFirst(b);
const stateOf = session => { const state = sessions.get(session); if (!state) fail('READING_SESSION_REQUIRED'); return state; };
const translationKnowledgeApplicationError = 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID';
const translationEnrichmentError = 'READING_FIRST_ENRICHMENT_CONSUMPTION_REQUIRED';
const translationEnrichmentSourceConflict = 'READING_FIRST_ENRICHMENT_SOURCE_CONFLICT';
// These output checks run before acceptReadingFirstResult commits or consumes the task.
const resumableResultCodes = new Set([
  'READING_FIRST_EDITOR_SCHEMA_INVALID',
  'READING_FIRST_EDITOR_FINGERPRINT_INVALID',
  'READING_FIRST_EDITOR_CONTENT_INVALID',
  'READING_FIRST_EDITOR_SECTION_INVALID',
  'READING_FIRST_EDITOR_EMPHASIS_INVALID',
  'READING_FIRST_EDITOR_SUBHEADING_INVALID',
  'READING_FIRST_EDITOR_VISUAL_INVALID',
  'READING_FIRST_EDITOR_METHOD_INVALID',
  'READING_FIRST_EDITOR_BILINGUAL_METHODS_INVALID',
  'READING_FIRST_EDITOR_ARGUMENT_INVALID',
  'READING_FIRST_EDITOR_ARGUMENT_SECTION_INVALID',
  'READING_FIRST_EDITOR_ARGUMENT_TEXT_INVALID',
  'READING_FIRST_EDITOR_ARGUMENT_CLAIMS_INVALID',
  'READING_FIRST_EDITOR_ARGUMENT_BRANCHES_INVALID',
  'READING_FIRST_EDITOR_ARGUMENT_FINDINGS_INVALID',
  'READING_FIRST_EDITOR_ARGUMENT_RELATIONS_INVALID',
  'READING_FIRST_EDITOR_ARGUMENT_CYCLE',
  'READING_FIRST_EDITOR_ARGUMENT_PATH_INVALID',
  'READING_FIRST_VIEW_INVALID',
  'READING_FIRST_VIEW_LAYOUT_INVALID',
  'READING_FIRST_REPAIR_SCOPE_EXCEEDED',
  'READING_FIRST_TRANSLATION_STRUCTURE_INVALID',
  translationEnrichmentError,
  'READING_FIRST_CHART_REGISTRATION_REQUIRED',
  'READING_FIRST_CHART_REGISTRATION_INVALID',
  'RF_OBSIDIAN_KNOWLEDGE_CONTENT_INVALID',
  translationKnowledgeApplicationError,
  'READING_FIRST_REVIEW_INVALID',
]);
const capability = (state, task) => state.broker.issueCapability({ runId: state.prepared.runControl.run_id, actorId: task.owner_actor_id, role: task.role, artifactPath: task.artifact_path, revision: task.revision });
const controlPath = root => join(root, 'control', 'science-state.json');
async function readBoundScienceState(runRoot) {
  const path = controlPath(runRoot), envelope = JSON.parse(await readFile(path, 'utf8'));
  if (envelope?.schema_version !== 'science-controller-state-1.0' || !envelope.data
    || envelope.fingerprint !== fingerprintReadingFirst(envelope.data)) fail('READING_SESSION_STATE_INVALID', { path });
  return envelope;
}
const runtimeLocation = state => ({ repoRoot: state.prepared.runControl.reading_first_binding.configured_setup.knowledge_registry.vault_root,
  runId: state.prepared.runControl.run_id, runRoot: state.prepared.paths.runRoot });
const runtimeInspection = state => inspectReadingRuntime({ manifest: state.runtimeBinding, ...(snapshotBinding(state.runtimeBinding) ? runtimeLocation(state) : {}) });
const readOnlySessionSources = state => {
  const setup = state.prepared.runControl.reading_first_binding.configured_setup;
  return setup?.source_access === READ_ONLY_SOURCE_ACCESS ? setup.source_locations : null;
};
const approvalCheckpoint = (approval, runId) => approval.checkpoint_fingerprints?.[runId] ?? approval.checkpoint_fingerprint;

function delegateSession(session, api, execution) {
  delegatedSessions.set(session, { api, execution });
  return session;
}

export function assertReadingSessionOutputPath(session, path, bytes) {
  const delegated = delegatedSessions.get(session);
  if (delegated) return delegated.api.assertReadingSessionOutputPath?.(session, path, bytes);
  const state = stateOf(session), sources = readOnlySessionSources(state);
  if (!sources) return;
  assertReadingSourceOutputPath(path, sources, { vaultRoot: runtimeLocation(state).repoRoot });
  if (bytes && (bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))
    || sources.some(source => source.byte_length === bytes.length
      && source.sha256 === 'sha256:' + createHash('sha256').update(bytes).digest('hex')))) {
    fail('RF_READ_ONLY_SOURCE_OUTPUT_CONFLICT');
  }
}

function withSessionConsumer(state, work) {
  if (!snapshotBinding(state.runtimeBinding)) return work();
  const location = runtimeLocation(state);
  const readOnlySources = readOnlySessionSources(state);
  if (readOnlySources) assertReadingSourceOutputPath(location.runRoot, readOnlySources, { tree: true, vaultRoot: location.repoRoot });
  const guarded = async () => {
    if (await readReadingRuntimeTerminal(location)) fail('READING_SESSION_TERMINATED');
    const reference = readReadingRuntimeSnapshotReference(location);
    const current = reference?.pending_manifest ? (await readReadingSessionExecution(location.runRoot)).manifest : reference?.manifest;
    if (current?.fingerprint !== state.runtimeBinding.fingerprint && !state.runtimeRestartRequired) fail('READING_SESSION_RUNTIME_RESTART_REQUIRED');
    return work();
  };
  return state.consumerHeld ? guarded() : withReadingRuntimeConsumer(location, guarded);
}
async function runtimeCheckpointBasis(state) {
  const science = await readBoundScienceState(state.prepared.paths.runRoot);
  const receipts = [];
  let missing = false;
  for (const task of state.checkpoints) {
    const found = await existingControl(state, task);
    if (!found) { missing = true; continue; }
    if (missing) fail('READING_SESSION_CHECKPOINT_CONFLICT');
    receipts.push({ path: task.artifact_path, sha256: found.receipt.sha256 });
  }
  return { science: science.fingerprint, receipts };
}
const runtimeCheckpoint = async state => fingerprintReadingFirst(await runtimeCheckpointBasis(state));
const sessionBindings = (brokerConfig, runId, actorId) => brokerConfig.authorized_bindings.filter(row => row.run_id === runId && row.actor_id === actorId && row.role === 'control' && /^control\/session-state-\d+\.json$/.test(row.artifact_path)).map(row => ({ artifact_id: `session-state-${row.revision}`, artifact_path: row.artifact_path, revision: row.revision, owner_actor_id: actorId, role: 'control' })).sort((a, b) => Number(a.revision) - Number(b.revision));
const sha256 = /^sha256:[a-f0-9]{64}$/;
const validCodexTransferHost = host => host?.name === 'codex' && validHostDispatch(host.dispatch)
  && Object.entries(CODEX_HOST_DISPATCH).every(([key, value]) => same(host.dispatch[key], value));
const validHostTransferAuthorization = value => value && Object.keys(value).sort().join() === 'authorization_id,checkpoint_fingerprint,user_reply'
  && text(value.authorization_id) && text(value.user_reply) && sha256.test(value.checkpoint_fingerprint);

async function verifySavedHostTransfer(state, transfer) {
  const binding = state.prepared.runControl.reading_first_binding;
  if (!validHostTransferAuthorization(transfer?.authorization) || binding.host?.name !== 'dsh'
    || !validCodexTransferHost(transfer.host) || !validateApaRoleModelPolicy(transfer.role_model_policy) || !transfer.role_model_policy.roles
    || !sha256.test(transfer.config_fingerprint ?? '')) fail('READING_SESSION_HOST_TRANSFER_INVALID');
  const task = state.checkpoints.find(row => row.artifact_id === transfer.source_checkpoint?.artifact_id);
  const saved = task && await existingControl(state, task);
  if (!saved || saved.receipt.sha256 !== transfer.source_checkpoint.sha256
    || JSON.parse(saved.bytes).checkpoint_fingerprint !== transfer.authorization.checkpoint_fingerprint) fail('READING_SESSION_HOST_TRANSFER_CHECKPOINT_INVALID');
}

async function savedApprovalCheckpoint(state, item, path) {
  const basis = item.runtime_checkpoint;
  const runId = state.prepared.runControl.run_id;
  // Older owned records attest to the checkpoint already checked when rebindRuntime committed the approval.
  if (basis === undefined) return approvalCheckpoint(item.approval, runId);
  if (!basis || !sha256.test(basis.science ?? '') || !Array.isArray(basis.receipts)) fail('READING_SESSION_APPROVAL_INVALID', { path });
  let lastIndex = -1;
  for (const row of basis.receipts) {
    const index = state.checkpoints.findIndex(task => task.artifact_path === row?.path);
    if (index <= lastIndex || !sha256.test(row?.sha256 ?? '')) fail('READING_SESSION_APPROVAL_INVALID', { path });
    const found = await existingControl(state, state.checkpoints[index]);
    if (found?.receipt.sha256 !== row.sha256) fail('READING_SESSION_APPROVAL_INVALID', { path: join(state.prepared.paths.runRoot, row.path) });
    lastIndex = index;
  }
  return fingerprintReadingFirst(basis);
}

async function readControllerSessionMetadata(state, pendingCheckpoint) {
  const location = runtimeLocation(state), { runId, runRoot } = location;
  let latest = null, gap = false, count = 0;
  let manifest = state.prepared.runControl.reading_first_binding.configured_setup.runtime_binding;
  for (const task of state.sessionCheckpoints) {
    const path = join(runRoot, task.artifact_path);
    const found = await existingControl(state, task).catch(error => {
      if (error.code === 'READING_SESSION_CHECKPOINT_ORPHAN' && task.artifact_id === pendingCheckpoint?.artifact_id) return null;
      error.details ??= { path };
      throw error;
    });
    if (!found) { gap = true; continue; }
    if (gap || found.receipt.artifact_id !== task.artifact_id
      || found.receipt.schema_version !== 'phase21-owned-artifact-receipt-1.0'
      || task.artifact_id === pendingCheckpoint?.artifact_id && (found.receipt.sha256 !== pendingCheckpoint.sha256
        || found.receipt.byte_length !== pendingCheckpoint.byte_length)) fail('READING_SESSION_METADATA_CONFLICT', { path });
    const value = JSON.parse(found.bytes);
    const previousApprovals = latest?.approvals ?? [];
    if (value?.schema_version !== 'reading-session-state-2.2' || value.run_id !== runId || !Array.isArray(value.approvals)
      || value.approvals.length < previousApprovals.length || value.approvals.length > previousApprovals.length + 1
      || previousApprovals.some((item, index) => !same(item, value.approvals[index]))) fail('READING_SESSION_METADATA_CONFLICT', { path });
    if (value.compaction_pauses !== undefined && !durableCompaction(state.prepared.runControl.reading_first_binding)
      || !validCompactionHistory(latest?.compaction_pauses, value.compaction_pauses, runId, bindingOf(state))) fail('READING_SESSION_METADATA_CONFLICT', { path });
    if (latest?.host_transfer && (!value.host_transfer || !same(latest.host_transfer, value.host_transfer))) fail('READING_SESSION_METADATA_CONFLICT', { path });
    if (value.host_transfer && !latest?.host_transfer) await verifySavedHostTransfer(state, value.host_transfer);
    const priorEditorRejections = latest?.editor_retry_rejections ?? [];
    const editorRejections = value.editor_retry_rejections ?? [];
    if (!Array.isArray(editorRejections) || editorRejections.length < priorEditorRejections.length
      || editorRejections.length > priorEditorRejections.length + 1
      || editorRejections.some(row => !text(row?.execution_id) || row.result?.status !== 'rejected' || !text(row.result.code))
      || new Set(editorRejections.map(row => row.execution_id)).size !== editorRejections.length
      || priorEditorRejections.some((row, index) => !same(row, editorRejections[index]))) fail('READING_SESSION_METADATA_CONFLICT', { path });
    const item = value.approvals[previousApprovals.length];
    if (value.approvals.length > previousApprovals.length) {
      if (!item?.previous || !item.current || !item.approval || !same(item.previous, manifest)
        || snapshotBinding(item.current) && (!snapshotBinding(item.previous)
          || !Number.isSafeInteger(item.restart_process_id) || item.restart_process_id < 1)) fail('READING_SESSION_METADATA_CONFLICT', { path });
      const checked = validateHistoricalRuntimeRepairApproval({ approval: item.approval, runId,
        checkpointFingerprint: await savedApprovalCheckpoint(state, item, path), previous: item.previous, current: item.current,
        ...(snapshotBinding(item.current) ? location : {}) });
      if (!checked.valid) fail('READING_SESSION_APPROVAL_INVALID', { path, errors: checked.errors,
        ...(checked.test_evidence_paths ? { test_evidence_paths: checked.test_evidence_paths } : {}) });
      manifest = item.current;
    }
    latest = value;
    count++;
  }
  return { latest, manifest, count };
}

async function readSessionMetadata(state) {
  const { latest, manifest, count } = await readControllerSessionMetadata(state);
  state.nextSessionCheckpoint = count;
  state.runtimeBinding = manifest;
  state.approvals = clone(latest?.approvals ?? []);
  state.runtimeRestartRequired = state.approvals.at(-1)?.restart_process_id === process.pid;
  if (latest?.render_options !== undefined && !validRenderOptions(latest.render_options)) fail('READING_SESSION_METADATA_CONFLICT');
  state.renderOptions = latest?.render_options === undefined ? undefined : clone(latest.render_options);
  state.rendererRepairReady = latest?.renderer_repair_ready === true;
  state.translationStop = clone(latest?.translation_stop ?? null);
  state.editorRetryRejections = clone(latest?.editor_retry_rejections ?? []);
  state.hostTransfer = clone(latest?.host_transfer ?? null);
  state.compactionPauses = clone(latest?.compaction_pauses ?? []);
}

/** Read owned runtime approvals without resuming a session or changing its active reference. */
export async function readVerifiedReadingSessionRebindHistory({ repoRoot, runId, runRoot, expectedBinding, allowPending = false }) {
  const path = controlPath(runRoot);
  const { data: { prepared, brokerConfig } } = await readBoundScienceState(runRoot);
  const binding = prepared?.runControl?.reading_first_binding;
  if (!binding || prepared.runControl.run_id !== runId || prepared.paths?.runRoot !== runRoot || binding.configured_setup?.paths?.runRoot !== runRoot
    || binding.configured_setup?.knowledge_registry?.vault_root !== repoRoot || !snapshotBinding(binding.configured_setup?.runtime_binding)
    || !text(binding.controller_actor_id) || brokerConfig?.control_actor_id !== binding.controller_actor_id
    || brokerConfig.artifact_root !== runRoot || !Array.isArray(brokerConfig.authorized_bindings)
    || expectedBinding && !same(binding, expectedBinding)) fail('READING_SESSION_STATE_INVALID', { path, run_id: runId });
  const actor = binding.controller_actor_id;
  const sessionCheckpoints = sessionBindings(brokerConfig, runId, actor), checkpoints = checkpointBindings(brokerConfig, runId, actor);
  if (sessionCheckpoints.length !== checkpoints.length || !sessionCheckpoints.length
    || sessionCheckpoints.some((row, index) => row.revision !== String(index + 1) || row.artifact_path !== `control/session-state-${index + 1}.json`)) {
    fail('READING_SESSION_METADATA_CONFLICT', { path });
  }
  const location = { repoRoot, runId, runRoot }, reference = readReadingRuntimeSnapshotReference(location);
  if (!reference || reference.run_root !== runRoot || !allowPending && reference.pending_manifest) {
    fail('READING_SESSION_RUNTIME_REFERENCE_CONFLICT', location);
  }
  const { latest, manifest } = await readControllerSessionMetadata({ prepared, sessionCheckpoints, checkpoints }, reference.pending_checkpoint);
  const candidates = allowPending ? [reference.manifest, reference.pending_manifest] : [reference.manifest];
  const approvals = latest?.approvals ?? [];
  const referenced = [...candidates, ...(reference.previous_manifests ?? [])].filter(Boolean);
  if (!candidates.some(candidate => candidate && same(candidate, manifest))
    || approvals.some(item => !referenced.some(candidate => same(candidate, item.previous)) || !referenced.some(candidate => same(candidate, item.current)))) {
    fail('READING_SESSION_RUNTIME_REFERENCE_CONFLICT', location);
  }
  return approvals.map(({ previous, current, approval }) => ({ previous, current, approval }));
}
async function refreshSessionResources(state) {
  if (!state.reading) return;
  const binding=state.prepared.runControl.reading_first_binding;
  const resource=await getReadingFirstRenderedResources({controller:state.reading});
  if (!resource) fail('READING_SESSION_RESOURCE_MANIFEST_INVALID');
  const {ref,receipt,resources:rows}=resource;
  const integration=state.handoff.science.find(item=>item.receipt.role==='integration');
  const value=integration.content, sources=state.handoff.sources;
  if (!integration.artifact_root && (!same(ref,state.visualHandoff?.resource_manifest)
    || !same(receipt,state.visualHandoff?.receipt) || !same(sources,state.visualHandoff?.sources))) fail('READING_SESSION_RESOURCE_MANIFEST_INVALID');
  if (!Array.isArray(value.presentation?.sources)) fail('READING_SESSION_RESOURCE_MANIFEST_INVALID');
  const registered = value.presentation.sources.map(item => {
    const source = sources.find(row => row.id === item.id);
    if (!source || sources.filter(row => row.id === item.id).length !== 1 || typeof item.path !== 'string' || !/^(Raw|Clippings)\//.test(item.path)) fail('READING_SESSION_RESOURCE_MANIFEST_INVALID');
    if (binding.configured_setup.source_policy === 'clippings-originals-1.0') {
      const location = binding.configured_setup.source_locations?.find(row => row.source_id === item.id);
      if (!item.path.startsWith('Clippings/') || location?.vault_path !== item.path || location.path !== source.path
        || location.sha256 !== source.sha256 || location.byte_length !== source.byte_length) fail('READING_SESSION_RESOURCE_MANIFEST_INVALID');
    }
    return { path: item.path, source_path: source.path, sha256: source.sha256, byte_length: source.byte_length };
  });
  state.resources = [...registered, ...rows.map(row => ({ path: row.path, source_path: row.source_path, sha256: row.sha256, byte_length: row.byte_length }))];
}
function sessionMetadata(state, approvals = state.approvals) {
  return { schema_version: 'reading-session-state-2.2', run_id: state.prepared.runControl.run_id, approvals: clone(approvals),
    ...(state.renderOptions !== undefined ? { render_options: clone(state.renderOptions) } : {}), renderer_repair_ready: state.rendererRepairReady === true, ...(state.translationStop ? { translation_stop: clone(state.translationStop) } : {}),
    ...(state.hostTransfer ? { host_transfer: clone(state.hostTransfer) } : {}),
    ...(state.editorRetryRejections?.length ? { editor_retry_rejections: clone(state.editorRetryRejections) } : {}),
    ...(state.compactionPauses?.length ? { compaction_pauses: clone(state.compactionPauses) } : {}) };
}

async function saveSessionMetadata(state, value = sessionMetadata(state)) {
  const task = state.sessionCheckpoints[state.nextSessionCheckpoint];
  if (!task) fail('CONTROL_CHECKPOINT_CAPACITY');
  try { await commitControl(state, task, value); } catch (error) { state.poisoned = true; throw error; }
  state.nextSessionCheckpoint++;
}

const wrap = state => { const session = Object.freeze({ profile: 'reading-session-1.0' }); sessions.set(session, state); return session; };
const bindingOf = state => state.prepared.runControl.reading_first_binding;
const checkpointCapacity = () => ({ action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' });
const availableSessionSlots = state => state.sessionCheckpoints.length - state.nextSessionCheckpoint;
const missingCompactionPause = (state, boundaryId) => durableCompaction(bindingOf(state))
  && compactionBoundaryEnabled(bindingOf(state), boundaryId)
  && !state.compactionPauses?.some(pause => pause.boundary_id === boundaryId);

async function compactionPause(state, reminder, reply, request) {
  if (!reminder) return null;
  const boundaryId = reminder.boundary_id;
  if (!durableCompaction(bindingOf(state))) {
    state.remindedBoundaries ??= new Set();
    if (state.remindedBoundaries.has(boundaryId)) return null;
    state.remindedBoundaries.add(boundaryId);
    return { action: 'await-user', kind: 'compaction-reminder', ...reminder };
  }
  const history = state.compactionPauses ?? [];
  const prior = history.find(pause => pause.boundary_id === boundaryId);
  const actionId = request?.emittedStep.action_id, candidateFingerprint = boundaryId === 'before-review'
    ? (state.presentation ?? state.reviewedPresentation)?.presentation_fingerprint : undefined;
  if (prior && (prior.action_id !== actionId || prior.candidate_fingerprint !== candidateFingerprint)) fail('READING_SESSION_COMPACTION_PAUSE_CONFLICT');
  if (prior?.reply) return null;
  if (prior && !reply) return showCompactionPause(prior, reminder);
  if (availableSessionSlots(state) < (prior ? 1 : 2)) return checkpointCapacity();
  const pause = prior ? { ...prior, reply } : createCompactionPause({ runId: state.prepared.runControl.run_id,
    boundaryId, hostSessionId: state.evidence.current_host?.session_id, actionId, candidateFingerprint });
  const updated = prior ? [...history.slice(0, -1), pause] : [...history, pause];
  if (!validCompactionHistory(history, updated, pause.run_id, bindingOf(state))) fail('READING_SESSION_COMPACTION_PAUSE_CONFLICT');
  await saveSessionMetadata(state, { ...sessionMetadata(state), compaction_pauses: updated });
  state.compactionPauses = updated;
  return prior ? null : showCompactionPause(pause, reminder);
}
function evaluateSessionPreflight(state, additionalVisualRoles = []) {
  const inspection = clone(state.frozenInspection);
  const binding = state.prepared.runControl.reading_first_binding;
  const frozenPolicy = state.hostTransfer?.role_model_policy ?? binding.role_model_policy;
  const host = state.hostTransfer?.host ?? binding.host;
  if (state.hostTransfer) inspection.config.host = clone(host);
  if (!host || host.dispatch.model_argument !== null || Object.values(frozenPolicy.roles).some(role => role.host_api)) {
    const asChoice = role => {
      const { external_api, host_api, inactive_host_api, ...model } = frozenPolicy.roles[role];
      const hostApi = host_api ?? inactive_host_api;
      if (hostApi) return { mode: 'host-api', provider: hostApi.provider, ...model };
      if (!external_api && host?.dispatch.model_argument === null && same(model, frozenPolicy.main_session)) return { mode: 'follow-main' };
      return external_api ? { mode: 'external-api', ...model, ...external_api } : { mode: 'explicit', ...model };
    };
    inspection.config.models = { science: asChoice('evidence'), overrides: Object.fromEntries(['methods', 'results', 'interpretation', 'scientific-reading', 'integration'].map(role => [role, asChoice(role)])), roles: Object.fromEntries(['english-writer', 'chinese-writer', 'translation', 'reading-editor', 'independent-verifier'].map(role => [role, asChoice(role)])) };
  }
  inspection.dependencies = inspection.dependencies.map(item => {
    try {
      const stat = statSync(item.path), directory = item.key === 'parser.runtime_home';
      return { ...item, status: (directory ? stat.isDirectory() : stat.isFile()) ? 'available' : 'wrong-type' };
    } catch (error) { return { ...item, status: error.code === 'ENOENT' ? 'missing' : 'unavailable' }; }
  });
  if (state.hostProfile) inspection.host_check = checkHostProfile(inspection.config, state.hostProfile);
  const externalVisualRoles = [...additionalVisualRoles], invalidVisualAssignments = [];
  for (const role of ['evidence', 'methods']) {
    const { external_api, host_api } = frozenPolicy.roles[role];
    if (!external_api && !host_api) continue;
    try {
      const payload = state.sciencePayloads?.[role];
      const sourceIds = host_api ? payload?.visual_source_ids : payload?.external_api_visual_source_ids;
      if (configuredScienceVisualAssignment(state.prepared, sourceIds)) externalVisualRoles.push(role);
    } catch (error) {
      invalidVisualAssignments.push({ id: `${host_api ? 'host_api' : 'external_api'}_visual_sources:${role}`, status: 'blocked', reason: error.message });
    }
  }
  const result = evaluateReadingPreflight({ inspection, hostProfile: state.hostProfile, evidence: state.evidence,
    instructionProfile: binding.configured_setup?.instruction_profile, sourceLanguage: binding.source_language, externalVisualRoles,
    hostApiAuthorization: binding.configured_setup?.host_api_authorization, frozenRoleModels: frozenPolicy.roles,
    hostApiReadPaths: state.prepared.scientificInput?.sources?.map(source => source.path) });
  if (invalidVisualAssignments.length) {
    result.status = 'blocked';
    result.checks.push(...invalidVisualAssignments);
    result.reasons.push(...invalidVisualAssignments.map(check => `${check.id}: ${check.reason}`));
  }
  const rolesInUse = Object.entries(frozenPolicy.roles).filter(([role, route]) => route.external_api
    && role !== (binding.source_language === 'en' ? 'chinese-writer' : 'english-writer')
    && (role !== 'reading-editor' || binding.presentation_mode === 'reading-editor'));
  const externalBudget = binding.configured_setup?.external_api_authorization;
  if (rolesInUse.length && (!validExternalApiBudget(externalBudget) || !rolesInUse.every(([role]) => externalBudget.roles.includes(role)))) {
    result.status = 'blocked';
    result.checks.push({ id: 'external_api_authorization', status: 'blocked', reason: 'Material egress and API request and output-token limits require run authorization.' });
    result.reasons.push('external_api_authorization: material egress and API budget required');
  }
  if (frozenPolicy.roles.evidence.external_api && !state.sciencePayloads?.evidence?.external_api_parser_files?.length) {
    result.status = 'blocked';
    result.checks.push({ id: 'external_api_parser_text', status: 'blocked', reason: 'Evidence needs approved parser text paths in sciencePayloads.evidence.external_api_parser_files.' });
    result.reasons.push('external_api_parser_text: assigned Evidence parser files required');
  }
  const observed = state.hostProfile?.session, frozen = frozenPolicy.main_session;
  const inherited = host?.dispatch.model_argument === null;
  const mustMatch = state.needsInitialSessionMatch || inherited;
  const available = state.hostProfile?.sources?.session && state.hostProfile.sources.session !== 'unavailable' && text(observed?.model);
  const status = !mustMatch ? 'pass' : !available ? 'unknown' : observed.model === frozen.model && (observed.reasoning_effort ?? null) === (frozen.reasoning_effort ?? null) ? 'pass' : 'blocked';
  result.checks.push({ id: 'main_session', status, reason: status === 'pass' ? mustMatch ? 'current session matches frozen identity' : 'frozen model is explicitly dispatched' : status === 'blocked' ? 'current session differs from frozen identity' : 'current session evidence missing' });
  if (status !== 'pass') { result.reasons.push(`main_session: ${result.checks.at(-1).reason}`); if (result.status !== 'blocked') result.status = status; }
  return result;
}
async function sealInitialPreflight(state) {
  if (!state.needsInitialSessionMatch || state.preflight.status !== 'pass') return;
  await commitControl(state, state.checkpoints[1], { schema_version: 'reading-session-preflight-1.0', run_id: state.prepared.runControl.run_id, configuration_fingerprint: state.prepared.configurationFingerprint, main_session: state.prepared.runControl.reading_first_binding.role_model_policy.main_session, host: state.hostProfile.host, session_evidence: state.hostProfile.session, evidence: clone(state.evidence) });
  state.needsInitialSessionMatch = false;
}
const checkpointBindings = (brokerConfig, runId, actorId) => brokerConfig.authorized_bindings.filter(row => row.run_id === runId && row.actor_id === actorId && row.role === 'control' && /^control\/reading-checkpoint-\d+\.json$/.test(row.artifact_path)).map(row => ({ artifact_id: `reading-checkpoint-${row.revision}`, artifact_path: row.artifact_path, revision: row.revision, owner_actor_id: actorId, role: 'control' })).sort((a, b) => Number(a.revision) - Number(b.revision));
function extendsSnapshot(later, earlier) {
  const a = later.state, b = earlier.state;
  // The checkpoint fingerprint already validated these JSON values. Equal inventory
  // rows are common and need no repeated canonical serialization.
  const equal = (left, right) => isDeepStrictEqual(left, right) || same(left, right);
  if (a.callsUsed < b.callsUsed || a.reviews < b.reviews) return false;
  if (b.reviewExtension && (!a.reviewExtension || !same(a.reviewExtension,b.reviewExtension))) return false;
  if ((b.continuationAuthorizations ?? []).some((row,index)=>!a.continuationAuthorizations?.[index] || !same(a.continuationAuthorizations[index],row))) return false;
  if (b.repairContinuation && (!a.repairContinuation || !same(a.repairContinuation,b.repairContinuation))) return false;
  const editorRetryAcceptances = readingFirstEditorRetryAcceptances(a);
  const priorEditorRetryAcceptances = readingFirstEditorRetryAcceptances(b);
  if (editorRetryAcceptances.length < priorEditorRetryAcceptances.length
    || priorEditorRetryAcceptances.some((row, index) => !equal(row, editorRetryAcceptances[index]))) return false;
  if (b.resourceRepair && (!a.resourceRepair || !same(a.resourceRepair, b.resourceRepair))) return false;
  if (b.paperIdentityCorrection && (!a.paperIdentityCorrection || !same(a.paperIdentityCorrection, b.paperIdentityCorrection))) return false;
  if (b.rendererKnowledgeResolutions && (!a.rendererKnowledgeResolutions || !same(a.rendererKnowledgeResolutions, b.rendererKnowledgeResolutions))) return false;
  if (b.knowledgeExcerpt && (!a.knowledgeExcerpt || !same(a.knowledgeExcerpt,b.knowledgeExcerpt))) return false;
  if (b.executionLedger) {
    if (!a.executionLedger || a.executionLedger.length < b.executionLedger.length) return false;
    const rank = { prepared: 0, issued: 1, observed: 2 };
    for (let i = 0; i < b.executionLedger.length; i++) {
      const { status: oldStatus, receipt: oldReceipt, ...oldRow } = b.executionLedger[i];
      const { status: newStatus, receipt: newReceipt, ...newRow } = a.executionLedger[i];
      // Restoring the newer checkpoint has already verified this correction against its saved predecessor.
      const repairedFeedback = oldStatus === 'prepared' && !oldRow.context?.prepared_results_feedback_repair
        && newRow.context?.prepared_results_feedback_repair?.approval.checkpoint_fingerprint === earlier.checkpoint_fingerprint;
      if ((!same(oldRow, newRow) && !repairedFeedback) || rank[newStatus] < rank[oldStatus]
        || oldReceipt && (!newReceipt || !same(oldReceipt, newReceipt)) && !(oldReceipt.status === 'outcome_unknown' && newReceipt && newReceipt.status !== 'outcome_unknown')) return false;
    }
  }
  for (const key of ['observations', 'requestLog', 'enrichmentRecords', 'enrichmentSources', 'repairRecoveries', 'reviewScopeNotes',
    'repairScopeAmendments', 'candidateInventories', 'user_revisions', 'userRevisionChecks', 'userRevisionWithdrawals', 'knowledgeIdentityResolutions']) {
    const left = a[key] ?? [], right = b[key] ?? [];
    if (!Array.isArray(left) || !Array.isArray(right) || left.length < right.length || right.some((item, index) =>
      !equal(item, left[index]) && (key !== 'candidateInventories' || !equal(candidateInventoryIdentity(item), candidateInventoryIdentity(left[index]))))) return false;
  }
  const acceptedReviews = snapshot => snapshot.request_entries.filter(entry => entry.consumed && entry.request.task.role === 'independent-verifier').length;
  if (acceptedReviews(a) === acceptedReviews(b) && b.review && (!a.review || !same(a.review, b.review))) return false;
  for (const prior of b.request_entries) {
    const next = a.request_entries.find(row => row.key === prior.key);
    if (!next || !same(next.request, prior.request) || prior.consumed && !next.consumed) return false;
    for (const [key, event] of Object.entries(prior.events ?? {})) {
      const newer = next.events?.[key];
      if (!newer || !same(newer, event) && !(key === 'host_observation' && event.payload?.status === 'outcome_unknown' && newer.payload?.status !== 'outcome_unknown')) return false;
    }
  }
  return true;
}
async function existingControl(state, task) {
  const found = await readOwnedArtifact({ artifactRoot: state.prepared.paths.runRoot, artifactId: task.artifact_id });
  if (!found) {
    try { await lstat(join(state.prepared.paths.runRoot, task.artifact_path)); fail('READING_SESSION_CHECKPOINT_ORPHAN'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return null;
  }
  if (found.receipt.path !== task.artifact_path || found.receipt.revision !== task.revision || found.receipt.owner_actor_id !== task.owner_actor_id || found.receipt.role !== 'control' || found.receipt.run_id !== state.prepared.runControl.run_id) fail('READING_SESSION_CHECKPOINT_CONFLICT');
  return found;
}
async function commitControl(state, task, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  const receipt = await commitOwnedArtifact({ artifactRoot: state.prepared.paths.runRoot, dispatchContext: state.broker.dispatchContext, capability: capability(state, task), artifact: { artifact_id: task.artifact_id, path: task.artifact_path, content: bytes }, expectedRevision: task.revision });
  const saved = await readOwnedArtifact({ artifactRoot: state.prepared.paths.runRoot, artifactId: task.artifact_id });
  if (!saved || !same(receipt, saved.receipt) || !saved.bytes.equals(bytes)) fail('READING_SESSION_CHECKPOINT_INVALID');
  return receipt;
}

// The owned store writes the artifact before its receipt. Preserve only the exact staged bytes if that write was interrupted.
async function archiveUnreceiptedRebind(state, reference) {
  const checkpoint = reference.pending_checkpoint;
  if (!checkpoint) return;
  const task = state.sessionCheckpoints.find(item => item.artifact_id === checkpoint.artifact_id);
  if (!task) fail('READING_SESSION_METADATA_CONFLICT');
  const runRoot = state.prepared.paths.runRoot;
  if (await readOwnedArtifact({ artifactRoot: runRoot, artifactId: task.artifact_id })) return;
  const source = join(runRoot, task.artifact_path);
  let file;
  try { file = await lstat(source); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!file.isFile()) fail('READING_SESSION_CHECKPOINT_ORPHAN');
  const bytes = await readFile(source), hash = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  if (hash !== checkpoint.sha256 || bytes.length !== checkpoint.byte_length) fail('READING_SESSION_CHECKPOINT_ORPHAN');
  const archivePath = task.artifact_path + '.abandoned-' + hash.slice(7), target = join(runRoot, archivePath);
  try { await link(source, target); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  if (!(await lstat(target)).isFile() || !(await readFile(target)).equals(bytes)) fail('READING_SESSION_METADATA_CONFLICT');
  const recordPath = target + '.json';
  const record = Buffer.from(JSON.stringify({ artifact_id: task.artifact_id, original_path: task.artifact_path, archive_path: archivePath,
    sha256: hash, byte_length: bytes.length, pending_runtime_fingerprint: reference.pending_manifest.fingerprint }) + '\n');
  const staging = recordPath + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(staging, record, { flag: 'wx' });
    try { await link(staging, recordPath); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally {
    try { await unlink(staging); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!(await lstat(recordPath)).isFile() || !(await readFile(recordPath)).equals(record) || !(await readFile(source)).equals(bytes)) fail('READING_SESSION_METADATA_CONFLICT');
  await unlink(source);
}

function sameCheckpointContent(left, right) {
  if (left.checkpoint_fingerprint === right.checkpoint_fingerprint) return true;
  const normalized = ({checkpoint_fingerprint, state, ...header}) => ({...header, state: {...state,
    ...(state.candidateInventories ? {candidateInventories: state.candidateInventories.map(candidateInventoryIdentity)} : {})}});
  return same(normalized(left), normalized(right));
}

async function saveReading(state, snapshot = snapshotReadingFirstRuntime(state.reading)) {
  const task = state.checkpoints[state.nextCheckpoint];
  if (!task) fail('CONTROL_CHECKPOINT_CAPACITY');
  let receipt;
  try { receipt = await commitControl(state, task, compactReadingFirstCheckpoint(state.reading, snapshot)); }
  catch (error) { state.poisoned = true; throw error; }
  state.nextCheckpoint++; state.checkpointReceipt = receipt; return receipt;
}

/** Start an explicitly authorized configured reading; no host invocation occurs here. */
export async function createReadingSession(options = {}, execution) {
  execution ??= await prepareReadingSessionExecution(options);
  verifyReadingRuntimeSnapshot(execution);
  if (resolve(execution.manifest.repo_root) !== CODE_ROOT) {
    const api = await snapshotApi(execution.manifest);
    const snapshotOptions = execution.instructionProfile !== undefined && options.instructionProfile === undefined
      ? { ...options, instructionProfile: execution.instructionProfile } : options;
    return delegateSession(await api.createReadingSession(snapshotOptions, execution), api, execution);
  }
  const start = async () => {
    if (await readReadingRuntimeTerminal(execution)) fail('READING_SESSION_TERMINATED');
    return createSession(options, execution);
  };
  return execution.consumerHeld ? start() : withReadingRuntimeConsumer(execution, start);
}

async function createSession(options, execution) {
  const inspection = inspectApaConfig({ repoRoot: options.repoRoot, hostProfile: options.hostProfile });
  const reference = execution && readReadingRuntimeSnapshotReference({ repoRoot: options.repoRoot, runId: options.runId });
  const continuation = await resolveReadingSessionContinuation({ options, inspection, runRoot: execution?.runRoot, reference, manifest: execution?.manifest });
  if (continuation) options = continuation.options;
  const batchRun = continuation?.batchRun;
  const { repoRoot, runId, scientificInput, sourceLanguage, authorizationId, maxCalls, maxTotalCalls, sessionContext, hostProfile, evidence = {}, sciencePayloads = {}, maxControlCheckpoints = 16 + 8 * maxTotalCalls } = options;
  if (![repoRoot, runId, authorizationId].every(text) || !scientificInput || !sessionContext || !Number.isSafeInteger(maxTotalCalls) || !Number.isSafeInteger(maxControlCheckpoints) || maxControlCheckpoints < 4) fail('READING_SESSION_INPUT_INVALID');
  const presentationMode = inspection.config?.reading?.presentation_mode;
  if (options.presentationMode !== undefined && options.presentationMode !== presentationMode) fail('READING_SESSION_PRESENTATION_CONFLICT');
  const { instructionProfile = DEFAULT_CONFIGURED_INSTRUCTION_PROFILE } = options;
  const tasks = buildReadingSessionTasks({ runId, scientificInput, sourceLanguage, instructionProfile, checkpointCount: maxControlCheckpoints, controllerActorId: options.controllerActorId, taskOverrides: options.taskOverrides, scienceTaskOverrides: options.scienceTaskOverrides, includeRepairs: options.includeRepairs === true, presentationMode, enrichmentPolicy: options.enrichmentPolicy }, continuation?.context);
  const sourceMatchMetadata = await readRegisteredSourceMatchMetadata({ vaultRoot: repoRoot });
  const prepared = prepareConfiguredReading({ repoRoot, runId, scientificInput, sourceMatchMetadata, sourceLanguage, instructionProfile, authorizationId, maxCalls, maxTotalCalls, priorCalls: 6, sessionContext, hostProfile, taskBindings: tasks.taskBindings, controllerActorId: options.controllerActorId, externalApiAuthorization: options.externalApiAuthorization, hostApiAuthorization: options.hostApiAuthorization, ...(options.enrichmentPolicy !== undefined ? { enrichmentPolicy: options.enrichmentPolicy, enrichmentSessionProfile: 'reading-session-enrichment-1.0' } : {}) }, execution?.manifest, continuation?.context);
  const configBytes = await readFile(join(repoRoot, 'config', 'apa.local.json'));
  if (createHash('sha256').update(configBytes).digest('hex') !== prepared.configurationFingerprint || !same(JSON.parse(configBytes), inspection.config)) fail('READING_SESSION_CONFIG_CHANGED');
  const actor = prepared.runControl.reading_first_binding.controller_actor_id;
  const brokerConfig = { control_actor_id: actor, artifact_root: prepared.paths.runRoot, authorized_bindings: tasks.authorizedBindings, run_controls: [prepared.runControl] };
  const broker = createOwnedArtifactBroker(brokerConfig);
  const frozenInspection = { config: clone(inspection.config), validation: clone(inspection.validation), dependencies: clone(inspection.dependencies) };
  const state = { prepared, batchRun, runtimeBinding: prepared.runControl.reading_first_binding.configured_setup?.runtime_binding, consumerHeld: execution?.consumerHeld === true, sessionCheckpoints: tasks.sessionCheckpoints ?? [], nextSessionCheckpoint: 0, approvals: [], broker, brokerConfig, tasks: tasks.scienceTasks, checkpoints: tasks.checkpoints, nextCheckpoint: 3, reading: null, handoff: null, checkpointReceipt: null, evidence: clone(evidence), hostProfile: clone(hostProfile), sciencePayloads: clone(sciencePayloads), presentation: null, resources: null, frozenInspection, needsInitialSessionMatch: true };
  const bootReceipt = await commitControl(state, tasks.checkpoints[0], { schema_version: 'reading-session-bootstrap-1.0', run_id: runId, science_state: controlPath(prepared.paths.runRoot), config_text: configBytes.toString('utf8'), inspection: frozenInspection });
  state.evidence.control_write = { status: 'pass', reference: `owned:${bootReceipt.artifact_id}` };
  state.preflight = evaluateSessionPreflight(state);
  await sealInitialPreflight(state);
  state.science = await createScienceController({ prepared, tasks: state.tasks, payloads: state.sciencePayloads, brokerConfig, statePath: controlPath(prepared.paths.runRoot) });
  await saveBatchProgress(state, state.preflight.status === 'pass'
    ? { action: 'ready' } : { action: 'provide-input', kind: 'runtime-evidence' });
  return wrap(state);
}

/** Rebuild the original controllers from their owned science state and registered checkpoints. */
export async function resumeReadingSession({ runRoot, readOnly = false, inspectPause = false } = {}, execution) {
  execution ??= await readReadingSessionExecution(runRoot);
  if (!execution) return resumeSession({ runRoot, readOnly, inspectPause });
  if (execution.terminal) fail('READING_SESSION_TERMINATED');
  if (resolve(execution.manifest.repo_root) !== CODE_ROOT) {
    const api = await snapshotApi(execution.manifest);
    return delegateSession(await api.resumeReadingSession({ runRoot, readOnly, inspectPause }, execution), api, execution);
  }
  const resume = async () => {
    if (await readReadingRuntimeTerminal(execution)) fail('READING_SESSION_TERMINATED');
    return resumeSession({ runRoot, readOnly, inspectPause }, execution);
  };
  return execution.consumerHeld ? resume() : withReadingRuntimeConsumer(execution, resume);
}

async function resumeSession({ runRoot, readOnly, inspectPause, maintenanceOnly = false }, execution) {
  if (!text(runRoot) || !isAbsolute(runRoot)) fail('READING_SESSION_ROOT_INVALID');
  const root = resolve(runRoot), statePath = controlPath(root);
  const envelope = maintenanceOnly ? await readBoundScienceState(root) : JSON.parse(await readFile(statePath, 'utf8'));
  const data = envelope.data;
  if (!data?.prepared || resolve(data.prepared.paths.runRoot) !== root) fail('READING_SESSION_STATE_INVALID');
  const { prepared, tasks, brokerConfig, payloads = {} } = data;
  assertReadingBindingCurrent(prepared.runControl?.reading_first_binding);
  const actor = prepared.runControl.reading_first_binding.controller_actor_id;
  const checkpoints = checkpointBindings(brokerConfig, prepared.runControl.run_id, actor);
  if (checkpoints.length < 4 || checkpoints.some((row, index) => Number(row.revision) !== index + 1 || row.artifact_path !== `control/reading-checkpoint-${index + 1}.json`)) fail('READING_SESSION_STATE_INVALID');
  const broker = createOwnedArtifactBroker(brokerConfig);
  const state = { prepared, runtimeBinding: prepared.runControl.reading_first_binding.configured_setup?.runtime_binding, sessionCheckpoints: sessionBindings(brokerConfig, prepared.runControl.run_id, actor), nextSessionCheckpoint: 0, approvals: [], broker, brokerConfig, tasks, checkpoints, science: null, sciencePayloads: payloads, nextCheckpoint: 3, reading: null, handoff: null, checkpointReceipt: null, preflight: { status: 'unknown', reasons: ['current runtime evidence required'] }, evidence: {}, hostProfile: null, presentation: null, resources: null, needsInitialSessionMatch: true };
  const readOnlySources = readOnlySessionSources(state);
  if (readOnlySources) assertReadingSourceOutputPath(root, readOnlySources, { tree: true, vaultRoot: runtimeLocation(state).repoRoot });
  if (state.sessionCheckpoints.length !== checkpoints.length || state.sessionCheckpoints.some((row, index) => Number(row.revision) !== index + 1)) fail('READING_SESSION_STATE_INVALID');
  const reference = execution && readReadingRuntimeSnapshotReference(runtimeLocation(state));
  if (execution && !reference) fail('READING_SESSION_RUNTIME_REFERENCE_CONFLICT');
  if (reference?.intake_sha256) {
    // A rebind changes the active controller, while intake remains bound to the original snapshot.
    const initial = [reference.manifest, ...(reference.previous_manifests ?? [])]
      .find(item => item.fingerprint === state.runtimeBinding?.fingerprint);
    if (!initial) fail('READING_SESSION_RUNTIME_REFERENCE_CONFLICT');
    const { readIntakeMarker } = await import('./reading-intake.mjs');
    state.batchRun = await readIntakeMarker(execution.repoRoot, root, { run_root: root, intake_sha256: reference.intake_sha256,
      manifest: initial, fingerprint: initial.fingerprint, snapshot_hash: initial.snapshot_hash });
  } else state.batchRun = execution && readBatchRun(root, prepared.runControl.run_id, reference.batch_run_sha256);
  const uncommitted = reference?.pending_manifest && execution.manifest.fingerprint === reference.fingerprint;
  if (uncommitted && !readOnly) await archiveUnreceiptedRebind(state, reference);
  await readSessionMetadata(state);
  if (execution) {
    state.consumerHeld = execution.consumerHeld === true;
    if (state.runtimeBinding.fingerprint !== execution.manifest.fingerprint) fail('READING_SESSION_RUNTIME_REFERENCE_CONFLICT');
    if (!readOnly && reference.pending_manifest) {
      const location = runtimeLocation(state);
      if (uncommitted) await abandonReadingRuntimeSnapshotReference({ ...location, expectedFingerprint: reference.fingerprint, pendingFingerprint: reference.pending_manifest.fingerprint });
      else await registerReadingRuntimeSnapshotReference({ ...location, manifest: state.runtimeBinding, expectedFingerprint: reference.fingerprint });
    }
  }
  if (maintenanceOnly || state.runtimeRestartRequired) return wrap(state);
  const drift = runtimeInspection(state);
  if (drift.status === 'drift') { state.resumed = true; return wrap(state); }
  const last = state.approvals.at(-1);
  if (last && !snapshotBinding(last.current) && !validateRuntimeRepairApproval({ approval: last.approval, runId: prepared.runControl.run_id,
    checkpointFingerprint: approvalCheckpoint(last.approval, prepared.runControl.run_id), previous: last.previous, current: last.current }).valid) fail('READING_SESSION_APPROVAL_INVALID');
  const science = await restoreScienceController({ statePath, prepared, tasks, payloads, brokerConfig });
  state.science = science;
  const boot = await existingControl(state, checkpoints[0]);
  const bootValue = boot && JSON.parse(boot.bytes);
  if (!boot || bootValue.schema_version !== 'reading-session-bootstrap-1.0' || bootValue.run_id !== prepared.runControl.run_id || bootValue.science_state !== statePath || typeof bootValue.config_text !== 'string' || createHash('sha256').update(bootValue.config_text).digest('hex') !== prepared.configurationFingerprint || !bootValue.inspection?.config || !same(JSON.parse(bootValue.config_text), bootValue.inspection.config) || !Array.isArray(bootValue.inspection.dependencies)) fail('READING_SESSION_BOOTSTRAP_INVALID');
  state.frozenInspection = bootValue.inspection;
  state.evidence.control_write = { status: 'pass', reference: `owned:${boot.receipt.artifact_id}` };
  const seal = await existingControl(state, checkpoints[1]);
  if (seal) {
    const value = JSON.parse(seal.bytes);
    if (value.schema_version !== 'reading-session-preflight-1.0' || value.run_id !== prepared.runControl.run_id || value.configuration_fingerprint !== prepared.configurationFingerprint || !same(value.main_session, prepared.runControl.reading_first_binding.role_model_policy.main_session) || !text(value.host) || !value.session_evidence || value.session_evidence.model !== value.main_session.model || (value.session_evidence.reasoning_effort ?? null) !== (value.main_session.reasoning_effort ?? null)) fail('READING_SESSION_PREFLIGHT_INVALID');
    if (!value.evidence?.results_tools || !value.evidence?.control_write) fail('READING_SESSION_PREFLIGHT_INVALID');
    state.needsInitialSessionMatch = false;
    state.publicationPreflightSealed = true;
  }
  const scienceState = getScienceState(science);
  if (!seal && (scienceState.reserved_calls || scienceState.handoff)) fail('READING_SESSION_PREFLIGHT_INVALID');
  if (readOnly && scienceState.handoff && scienceState.handoff.status !== 'transferred') {
    if (!inspectPause) fail('READING_SESSION_HANDOFF_RECONCILIATION_REQUIRED');
    state.handoffReconciliationRequired = true;
    return wrap(state);
  }
  if (scienceState.handoff) {
    const transferred = await createScienceHandoff({ controller: science, checkpointTask: checkpoints[2] });
    state.visualHandoff = clone(transferred.visual_handoff);
    if (transferred.controller) { state.reading = transferred.controller; state.handoff = transferred.handoff; state.broker = transferred.broker; state.checkpointReceipt = transferred.checkpointReceipt; }
    else {
      state.handoff = transferred.handoff; state.broker = transferred.broker; state.checkpointReceipt = transferred.checkpointReceipt;
      // Checkpoints repeat large inventories. Validate them in order without retaining the full history.
      let latest, gap = false;
      for (let i = 2; i < checkpoints.length; i++) {
        const found = await existingControl(state, checkpoints[i]);
        if (!found) { gap = true; continue; }
        if (gap || i === 2 && !same(found.receipt, state.checkpointReceipt)) fail('READING_SESSION_CHECKPOINT_CONFLICT');
        const candidate = { receipt: found.receipt, snapshot: JSON.parse(found.bytes) };
        const restored = await restoreReadingFirstRuntime({ handoff: state.handoff, runControl: transferred.runControl, checkpointReceipt: candidate.receipt });
        if (!restored.ok) fail(restored.errors[0].code, restored.errors[0].details);
        candidate.controller = restored.controller;
        if (!latest) latest = candidate;
        else {
          const forward = extendsSnapshot(candidate.snapshot, latest.snapshot), backward = extendsSnapshot(latest.snapshot, candidate.snapshot);
          if (!forward && !backward || forward && backward && !sameCheckpointContent(candidate.snapshot, latest.snapshot)) fail('READING_SESSION_CHECKPOINT_CONFLICT');
          if (forward) latest = candidate;
        }
        state.nextCheckpoint = i + 1;
      }
      if (!latest) fail('READING_SESSION_CHECKPOINT_CONFLICT');
      state.checkpointReceipt = latest.receipt; state.reading = latest.controller;
      const reviewEntry = [...latest.snapshot.state.request_entries].reverse().find(entry => entry.request.task.role === 'independent-verifier' && entry.payload?.presentation);
      if (reviewEntry) state.reviewedPresentation = clone(reviewEntry.payload.presentation);
    }
  }
  if (state.reading) await refreshSessionResources(state);
  if (state.hostTransfer) {
    if (!state.reading) fail('READING_SESSION_HOST_TRANSFER_INVALID');
    setReadingFirstHostTransfer(state.reading, state.hostTransfer);
  }
  state.resumed = true;
  return wrap(state);
}

/** Read an already completed session without materializing a candidate or emitting another action. */
export async function captureCompletedReadingSessionPublicationSource({ runRoot, vaultRoot, run } = {}, execution) {
  execution ??= await readReadingSessionExecution(runRoot);
  if (execution?.terminal) fail('READING_SESSION_TERMINATED');
  if (execution && resolve(execution.manifest.repo_root) !== CODE_ROOT) {
    const api = await snapshotApi(execution.manifest);
    return api.captureCompletedReadingSessionPublicationSource({ runRoot, vaultRoot, run }, execution);
  }
  const capture = () => capturePublicationSource({ runRoot, vaultRoot, run }, execution && { ...execution, consumerHeld: true });
  return execution ? withReadingRuntimeConsumer(execution, capture) : capture();
}

async function capturePublicationSource({ runRoot, vaultRoot, run }, execution) {
  await assertReadingFirstRegisteredSourcesCurrent({ vaultRoot });
  const state = stateOf(await resumeReadingSession({ runRoot, readOnly: true }, execution));
  if (!state.science) fail('READING_SESSION_RUNTIME_DRIFT');
  const binding = state.prepared.runControl.reading_first_binding;
  if (run !== state.prepared.runControl.run_id || typeof vaultRoot !== 'string'
    || resolve(vaultRoot) !== resolve(binding.configured_setup.knowledge_registry.vault_root)) fail('RF_ONE_STEP_RUN_MISMATCH');
  if (!state.publicationPreflightSealed || !state.reading || getReadingFirstState(state.reading).status !== 'reading_complete'
    || state.translationStop || pendingContinuations(state).length) fail('READING_FIRST_PUBLICATION_NOT_READY');
  return captureReadingFirstPublicationSource({ controller: state.reading, runtimeBinding: snapshotBinding(state.runtimeBinding) ? state.runtimeBinding : undefined, restoreRendering: async () => ({
    ...state.renderOptions, knowledgeRegistry: await readCommittedReadingFirstKnowledgeRegistry({ binding }),
  }) });
}

function requestEventKey(event) {
  if (event.kind === 'host_update') return 'host_update:' + (event.host_event_id ?? fingerprintReadingFirst(event.observation));
  return event.kind;
}
function findReadingRequest(state, actionId) {
  return getReadingFirstPendingRequests(state.reading).find(request => request.emittedStep.action_id === actionId);
}
function actionForScience(state, role) {
  const item = getScienceRequest({ controller: state.science, role });
  return { role, ...item };
}

const pendingContinuations = state => state.reading ? getReadingPendingContinuations({ controller: state.reading }) : getSciencePendingContinuations({ controller: state.science });
function initialReadingBoundary(binding, current, request) {
  if (compactionBoundaryEnabled(binding, 'before-writer') && request.language === binding.source_language && (durableCompaction(binding)
    ? request.task.task_id === binding.task_bindings[binding.source_language]?.task_id
    : !request.task.task_id.endsWith('-r2'))) return 'before-writer';
  if (request.task.role === 'independent-verifier' && (compactionEnabled(binding)
    ? request.task.task_id === binding.task_bindings.review.task_id : current.review_rounds === 0)) return 'before-review';
  return null;
}

// A reminder presented for Writer or Verifier already has a saved request without a dispatch intent.
function savedCompactionBoundary(state) {
  const binding = state.prepared.runControl.reading_first_binding;
  if (state.poisoned || state.runtimeRestartRequired || !state.science || state.translationStop
    || !compactionEnabled(binding) || pendingContinuations(state).length) return null;
  if (!state.reading) return getScienceCompactionReminder({ controller: state.science })?.boundary_id;
  if (state.nextCheckpoint >= state.checkpoints.length - 3) return null;
  const [request] = getReadingFirstPendingRequests(state.reading);
  if (!request || getReadingFirstRequestEvents({ controller: state.reading, request }).intent) return null;
  return initialReadingBoundary(binding, getReadingFirstState(state.reading), request);
}
const continuationRow = (state, executionId) => state.reading
  ? snapshotReadingFirstRuntime(state.reading).state.executionLedger?.find(row => row.execution_id === executionId && row.kind === 'continuation') ?? null
  : getScienceContinuation({ controller: state.science, executionId });
const finalizeContinuations = (state, taskId) => (snapshotReadingFirstRuntime(state.reading).state.executionLedger ?? [])
  .filter(row => row.kind === 'continuation' && row.task_id === taskId && row.context?.translation_decision?.finalize_only);
const sessionQueue = (state, work) => {
  const result = (state.queue ?? Promise.resolve()).then(work);
  state.queue = result.catch(() => {});
  return result;
};

function addSourceMatchSummary(summary, prepared) {
  const matches = prepared.raw_source_matches;
  if (!matches || !matches.exact_matches.length && !matches.possible_matches.length) return summary;
  const evidence = { exact_count: matches.exact_matches.length, possible_count: matches.possible_matches.length,
    preparation_ref: controlPath(prepared.paths.runRoot), exact_examples: [], possible_examples: [] };
  const withinLimit = () => Buffer.byteLength(JSON.stringify({ ...summary, raw_source_matches: evidence }), 'utf8') <= 8192;
  if (!withinLimit()) return summary;
  for (const kind of ['exact', 'possible']) for (const row of matches[kind + '_matches'].slice(0, 2)) {
    evidence[kind + '_examples'].push(row);
    if (!withinLimit()) evidence[kind + '_examples'].pop();
  }
  return { ...summary, raw_source_matches: evidence };
}

async function saveBatchProgress(state, action = {}, summary, snapshot, updateOptions) {
  if (!state.batchRun) return;
  const reading = state.reading && (snapshot ?? snapshotReadingFirstRuntime(state.reading)).state;
  const science = !reading && state.science && getScienceState(state.science);
  const budget = summary?.budget ?? (reading ? getReadingBudgetSummary({ controller: state.reading })
    : science ? getScienceBudgetSummary({ controller: state.science }) : undefined);
  const observed = reading ? reading.executionLedger?.filter(row => row.status === 'observed').length
    : science ? science.observed_calls + budget.continuations
      - getSciencePendingContinuations({ controller: state.science }).filter(row => row.status === 'issued').length : null;
  const pending = currentCompactionPause(state.compactionPauses);
  // A rejected reply has not consumed the pause or changed its durable projection.
  if (pending && action.code === 'CONTROL_CHECKPOINT_CAPACITY') return;
  const values = {
    runId: state.batchRun.run_id, stage: summary?.stage ?? action.stage ?? (reading ? 'reading' : 'science'),
    status: summary?.status ?? action.terminal?.status ?? reading?.status ?? action.action ?? 'checkpointed',
    action: action.action, kind: action.kind, code: action.code, actionId: action.action_id,
    boundaryId: action.boundary_id ?? pending?.boundary_id, pauseId: action.pause_id ?? pending?.pause_id,
    task: summary?.task?.id ?? action.role ?? (science ? science.next_actions[0]?.role : null),
    budget: { ...budget, observed_calls: observed,
      issued_unconfirmed: budget?.total_used == null || observed == null ? null : budget.total_used - observed },
    checkpoint: state.checkpointReceipt?.path ?? 'control/science-state.json',
  };
  if (Object.hasOwn(action, 'action')) await writeBatchCheckpoint(state.prepared.paths.runRoot, values);
  else await updateBatchCheckpoint(state.prepared.paths.runRoot, values, updateOptions);
}

// Two independently resumed API sessions can share the same consumer lock.
// Read saved progress again when another holder advanced a checkpoint.
async function refreshPauseSession(state) {
  if (!durableCompaction(bindingOf(state)) || state.poisoned || !state.science) return;
  const paths = [state.sessionCheckpoints[state.nextSessionCheckpoint], state.reading && state.checkpoints[state.nextCheckpoint]]
    .filter(Boolean).map(task => join(state.prepared.paths.runRoot, task.artifact_path));
  const saved = await readBoundScienceState(state.prepared.paths.runRoot);
  const changed = saved.data.version !== getScienceState(state.science).version || (await Promise.all(paths.map(async path => {
    try { return (await lstat(path)).isFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
  }))).some(Boolean);
  if (!changed) return;
  const location = runtimeLocation(state);
  const execution = snapshotBinding(state.runtimeBinding) ? { ...location, manifest: state.runtimeBinding, consumerHeld: state.consumerHeld } : undefined;
  const resumed = stateOf(await resumeSession({ runRoot: location.runRoot, readOnly: true, inspectPause: true }, execution));
  const { evidence, hostProfile } = state;
  Object.assign(state, { handoffReconciliationRequired: false, reviewedPresentation: undefined }, resumed, { evidence, hostProfile });
  if (state.frozenInspection && hostProfile) state.preflight = evaluateSessionPreflight(state);
}

function sessionBlocker(state) {
  if (state.poisoned) return { action: 'reconcile', code: 'READING_SESSION_RESTORE_REQUIRED' };
  if (state.runtimeRestartRequired) return { action: 'reconcile', code: 'READING_SESSION_RUNTIME_RESTART_REQUIRED' };
  const drift = runtimeInspection(state);
  if (drift.status === 'drift') return { action: 'reconcile', kind: 'runtime-drift', code: 'READING_SESSION_RUNTIME_DRIFT', runtime: drift };
  if (!state.science) return { action: 'reconcile', code: 'READING_SESSION_RESTORE_REQUIRED' };
  if (state.handoffReconciliationRequired) return { action: 'reconcile', code: 'READING_SESSION_HANDOFF_RECONCILIATION_REQUIRED' };
  if (state.preflight.status !== 'pass') return { action: 'provide-input', kind: 'runtime-evidence', preflight: clone(state.preflight) };
  return null;
}

function readingPauseBlocker(state, pause) {
  const blocker = sessionBlocker(state);
  if (blocker || !pause) return blocker;
  if (availableSessionSlots(state) < 1 || state.reading && state.nextCheckpoint >= state.checkpoints.length - 3) return checkpointCapacity();
  if (state.reading) {
    const request = findReadingRequest(state, pause.action_id);
    if (request?.packet.backend.configuration.host_api_visual_read) {
      const preflight = evaluateSessionPreflight(state, [request.task.role]);
      if (preflight.status !== 'pass') return { action: 'provide-input', kind: 'runtime-evidence', preflight };
    }
  }
  return null;
}

function projectSessionAction(state, action, snapshot) {
  const task = snapshot?.state.request_entries.find(row => row.request.emittedStep.action_id === action.original_action_id || row.request.emittedStep.action_id === action.action_id)?.request.task;
  const budget = state.reading ? getReadingBudgetSummary({ controller: state.reading }) : getScienceBudgetSummary({ controller: state.science });
  const statePath = state.reading && state.checkpointReceipt?.path ? join(state.prepared.paths.runRoot, state.checkpointReceipt.path) : controlPath(state.prepared.paths.runRoot);
  const artifacts = task ? [task.artifact_path, task.native_path, task.instruction_path].filter(Boolean).map(path => ({ path: join(state.prepared.paths.runRoot, path) })) : [];
  return addSourceMatchSummary(buildReadingActionSummary({ runId: state.prepared.runControl.run_id, stage: action.stage ?? (state.reading ? 'reading' : 'science'),
    status: action.status ?? snapshot?.state.status ?? action.action, action: action.action, taskId: task?.task_id ?? action.role, handle: action.host_handle,
    budget, blockCode: action.code, artifacts, statePath }), state.prepared);
}

function savedPauseReminder(state, pause) {
  if (!state.science) return null;
  if (!state.reading) return getScienceCompactionReminder({ controller: state.science });
  return getReadingCompactionReminder({ controller: state.reading, boundaryId: pause.boundary_id,
    checkpointReceipt: state.checkpointReceipt, ...(pause.boundary_id === 'before-review'
      ? { presentation: state.presentation ?? state.reviewedPresentation } : {}) });
}

/** Read the current durable pause without preparing a request, rendering, or exporting an action. */
export async function inspectReadingPause(session) {
  const delegated = delegatedSessions.get(session);
  if (delegated) return delegated.api.inspectReadingPause?.(session)
    ?? { run_id: delegated.execution.runId, pause: null, blocker: { code: 'READING_SESSION_COMPACTION_POLICY_UNSUPPORTED' } };
  const state = stateOf(session);
  return sessionQueue(state, () => withSessionConsumer(state, async () => {
    await refreshPauseSession(state);
    const pause = currentCompactionPause(state.compactionPauses);
    return { run_id: state.prepared.runControl.run_id, pause: clone(pause), blocker: readingPauseBlocker(state, pause) };
  }));
}

/** Compute the next action and a bounded projection for routine Controller replies. */
export async function nextReadingAction(session, { ackCompactionBoundary, pauseReply, runtimeEvent } = {}) {
  const delegated = delegatedSessions.get(session);
  if (delegated) {
    if (pauseReply !== undefined && !delegated.api.inspectReadingPause) fail('READING_SESSION_COMPACTION_POLICY_UNSUPPORTED');
    return delegated.api.nextReadingAction(session, { ackCompactionBoundary, pauseReply, runtimeEvent });
  }
  const state = stateOf(session);
  return sessionQueue(state, () => withSessionConsumer(state, async () => {
    await refreshPauseSession(state);
    readOnlySessionSources(state)?.forEach(assertReadingSourceUnchanged);
    const pending = currentCompactionPause(state.compactionPauses);
    let reply;
    if (ackCompactionBoundary !== undefined) {
      if (durableCompaction(bindingOf(state)) || pauseReply !== undefined
        || typeof ackCompactionBoundary !== 'string' || savedCompactionBoundary(state) !== ackCompactionBoundary) fail('READING_CLI_COMPACTION_ACK_MISMATCH');
      if (runtimeEvent !== undefined) {
        if (runtimeEvent?.kind !== 'runtime-evidence') fail('READING_CLI_RUNTIME_INPUT_INVALID');
        await recordSessionEvent(session, runtimeEvent);
      }
      state.remindedBoundaries ??= new Set();
      state.remindedBoundaries.add(ackCompactionBoundary);
    }
    if (pauseReply !== undefined) {
      if (!durableCompaction(bindingOf(state))) fail('READING_SESSION_COMPACTION_POLICY_UNSUPPORTED');
      if (runtimeEvent !== undefined && runtimeEvent?.kind !== 'runtime-evidence') fail('READING_CLI_RUNTIME_INPUT_INVALID');
      const checked = await confirmCompactionReply(pauseReply, state.compactionPauses,
        (runtimeEvent?.evidence ?? state.evidence).current_host);
      if (checked.error) {
        if (!pending) return { action: 'reconcile', code: checked.error };
        const blocker = readingPauseBlocker(state, pending);
        const action = { ...showCompactionPause(pending, !blocker ? savedPauseReminder(state, pending) : null),
          reply_error: checked.error, blocker };
        if (state.science && blocker?.kind !== 'runtime-drift') {
          action.summary = projectSessionAction(state, action, state.reading ? snapshotReadingFirstRuntime(state.reading) : null);
        }
        return action;
      }
      reply = checked.reply;
      if (runtimeEvent !== undefined) {
        const blocker = sessionBlocker(state);
        if (!blocker || blocker.kind === 'runtime-evidence') await recordSessionEvent(session, runtimeEvent);
      }
    }
    const result = await nextSessionAction(session, reply);
    const action = pending && currentCompactionPause(state.compactionPauses) && result.kind !== 'compaction-reminder'
      ? { ...result, pending_pause: clone(pending) } : result;
    if (!state.science || action.kind === 'runtime-drift' || action.code === 'READING_SESSION_RUNTIME_RESTART_REQUIRED') {
      await saveBatchProgress(state, action);
      return action;
    }
    const snapshot = state.reading ? snapshotReadingFirstRuntime(state.reading) : null;
    const summary = projectSessionAction(state, action, snapshot);
    await saveBatchProgress(state, action, summary, snapshot);
    const methods = action.status === 'reading_complete' ? readingFirstUsedMethodSources(snapshot?.state) : [];
    return { ...action, summary, ...(methods.length ? { used_method_sources: methods.map(row => ({ ...row,
      notes: state.presentation.notes.map(note => note.path), raw_status: 'pending_publication' })) } : {}),
    ...(action.action === 'complete' ? { native_presentation: { status: 'not_run' }, computer_control: getScienceComputerControlReport({ controller: state.science }) } : {}) };
  }));
}

const editorRetryRejection = (state, executionId) => state.editorRetryRejections?.find(row => row.execution_id === executionId)?.result;
function latestUnacceptedEditorRetry(snapshot) {
  const row = snapshot.executionLedger?.findLast(item =>
    item.task_id === snapshot.rejection?.task_id && item.context?.editor_repair_output);
  if (row && !readingFirstEditorRetryAcceptances(snapshot).some(item => item.execution_id === row.execution_id)) return row;
}
const waitForEditorRetry = row => ({ action: 'wait', kind: 'editor-retry', stage: 'reading', status: 'revising',
  action_id: row.action_id, original_action_id: row.context.continuation_request.action_id,
  execution_id: row.execution_id, host_handle: row.handle });
function pendingEditorCollection(state) {
  if (!state.reading) return;
  const snapshot = snapshotReadingFirstRuntime(state.reading).state;
  const row = latestUnacceptedEditorRetry(snapshot);
  if (row && !editorRetryRejection(state, row.execution_id)) return row;
}

async function acceptSessionEditorRetry(state, event) {
  if (!state.reading || state.preflight.status !== 'pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
  const { execution_id: executionId, settled, host_outcome: hostOutcome } = event;
  if (!text(executionId) || settled !== true || hostOutcome !== undefined && hostOutcome !== 'incomplete') fail('READING_SESSION_CONTINUATION_INVALID');
  const snapshot = snapshotReadingFirstRuntime(state.reading).state;
  const accepted = readingFirstEditorRetryAcceptances(snapshot).find(row => row.execution_id === executionId);
  if (accepted) return clone(accepted.result);
  const rejected = editorRetryRejection(state, executionId);
  if (rejected) return clone(rejected);
  const row = latestUnacceptedEditorRetry(snapshot);
  if (row?.execution_id !== executionId || row.status !== 'observed' || row.receipt?.status !== 'observed') fail('READING_SESSION_CONTINUATION_INVALID');
  if (state.nextCheckpoint >= state.checkpoints.length - 1) return checkpointCapacity();
  let result;
  if (hostOutcome === 'incomplete') result = { status: 'rejected', code: 'READING_SESSION_EDITOR_RETRY_HOST_INCOMPLETE' };
  else {
    const output = await lstat(join(state.prepared.paths.runRoot, row.context.editor_repair_output)).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    result = output ? await acceptReadingFirstEditorRetry({ controller: state.reading, executionId })
      : { status: 'rejected', code: 'READING_SESSION_EDITOR_RETRY_OUTPUT_MISSING' };
  }
  if (result.status === 'pending_review') {
    await saveReading(state);
    state.presentation = null;
  } else if (result.status === 'rejected') {
    if (!availableSessionSlots(state)) return checkpointCapacity();
    state.editorRetryRejections = [...(state.editorRetryRejections ?? []), { execution_id: executionId, result: clone(result) }];
    await saveSessionMetadata(state);
  }
  return result;
}

async function continueRejectedEditor(state) {
  const snapshot = snapshotReadingFirstRuntime(state.reading).state;
  const previous = latestUnacceptedEditorRetry(snapshot);
  const rejection = previous && editorRetryRejection(state, previous.execution_id);
  // A host dispatch receipt can arrive while the child is still writing the output.
  if (previous && !rejection) return waitForEditorRetry(previous);
  const retry = inspectReadingFirstEditorRetry({ controller: state.reading });
  if (!retry) {
    if (rejection && getReadingBudgetSummary({ controller: state.reading }).remaining_total < 2) {
      return { action: 'reconcile', code: 'READING_FIRST_CALL_BUDGET_EXHAUSTED',
        action_id: previous.context.continuation_request.action_id,
        message: 'The rejected Editor needs one continuation and the local review needs one reserved execution.' };
    }
    return;
  }
  if (state.nextCheckpoint >= state.checkpoints.length - 4) return checkpointCapacity();
  return continuationIntent(state, {
    action_id: retry.action_id, execution_id: randomUUID(),
    message: rejection ? 'Previous retry was rejected: ' + rejection.code + '\n'
      + JSON.stringify({ fields: rejection.fields ?? [], scope_fields: rejection.scope_fields, validation: rejection.validation })
      : 'Correct the rejected Reading Editor submission within the existing review scope.',
  });
}

async function nextSessionAction(session, reply) {
  const state = stateOf(session);
  const blocker = sessionBlocker(state);
  if (blocker) return blocker.kind === 'runtime-drift' ? { ...blocker, checkpoint_fingerprint: await runtimeCheckpoint(state) } : blocker;
  if (state.translationStop) {
    const { action_id, decision, final_rejection } = state.translationStop;
    if (decision.code === translationEnrichmentSourceConflict && supportsScopedRevision(bindingOf(state).configured_setup?.revision_submission_profile)) {
      const stopped = snapshotReadingFirstRuntime(state.reading).state.request_entries.find(row => row.request.emittedStep.action_id === action_id);
      if (!stopped?.events?.result || stopped.request.task.role !== 'translation') return clone(decision);
      if (state.nextSessionCheckpoint >= state.sessionCheckpoints.length) return checkpointCapacity();
      // Replay the recorded observation through normal receipt validation, including after an interrupted checkpoint write.
      let result;
      try { result = await recordSessionEvent(session, {kind:'result',action_id,observation:stopped.events.result.payload}); }
      catch (error) {
        if (error.code !== translationEnrichmentSourceConflict) throw error;
        return clone(decision);
      }
      if (result.rejection?.reason !== translationEnrichmentSourceConflict) return result.action ? result : clone(decision);
      state.translationStop = null;
      await saveSessionMetadata(state);
      return nextSessionAction(session,reply);
    }
    const entry = final_rejection && snapshotReadingFirstRuntime(state.reading).state.request_entries.find(row => row.request.emittedStep.action_id === action_id);
    const finalizations = entry ? finalizeContinuations(state, entry.request.task.task_id) : [];
    if (!finalizations.length) return decision.action === 'complete' ? translationAcceptanceAction(state.translationStop) : clone(decision);
    if (finalizations.length !== 1 || finalizations[0].status !== 'prepared') return translationFinalInvalid(action_id, final_rejection);
    if (state.nextSessionCheckpoint >= state.sessionCheckpoints.length) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
    // The reading checkpoint reserved this execution before the stop could be cleared.
    state.translationStop = null;
    await saveSessionMetadata(state);
  }
  const continuation = pendingContinuations(state)[0];
  if (continuation) {
    const stage = state.reading ? 'reading' : 'science';
    const parentSessionId = continuation.context?.parent_session_id;
    const parent = parentSessionId === undefined ? {} : { original_parent_session_id: parentSessionId };
    if (continuation.status !== 'prepared') return { action: 'reconcile', kind: 'continuation', stage, execution_id: continuation.execution_id, action_id: continuation.action_id, code: 'HOST_CONTINUATION_OUTCOME_UNKNOWN', ...parent };
    if (parentSessionId !== undefined) {
      const code = continuationParentSessionCode(parentSessionId, state.evidence.current_host?.session_id);
      if (code) return { action: 'provide-input', kind: 'host-continuation', stage, execution_id: continuation.execution_id, action_id: continuation.action_id, code, ...parent };
    }
    if (state.reading) {
      if (state.nextCheckpoint >= state.checkpoints.length - 2) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
      markReadingContinuationDispatched({ controller: state.reading, executionId: continuation.execution_id });
      await saveReading(state);
    } else await markScienceContinuationDispatched({ controller: state.science, executionId: continuation.execution_id });
    return { action: 'dispatch', kind: 'continuation', stage, execution_id: continuation.execution_id, action_id: continuation.action_id,
      original_action_id: continuation.context?.continuation_request?.action_id, host_handle: continuation.handle,
      ...(continuation.context?.editor_repair_output ? { editor_repair_output: continuation.context.editor_repair_output } : {}),
      host_action: continuation.tool, arguments: continuation.arguments, run_id: state.prepared.runControl.run_id };
  }
  if (!state.reading) {
    const current = getScienceState(state.science);
    const pause = await compactionPause(state, getScienceCompactionReminder({ controller: state.science }), reply);
    if (pause) return pause;
    if (current.accepted_results === 6) {
      const result = await createScienceHandoff({ controller: state.science, checkpointTask: state.checkpoints[2] });
      state.broker = result.broker; state.handoff = result.handoff; state.checkpointReceipt = result.checkpointReceipt;
      state.visualHandoff = clone(result.visual_handoff);
      if (result.controller) state.reading = result.controller;
      else {
        const restored = await restoreReadingFirstRuntime({ handoff: result.handoff, runControl: result.runControl, checkpointReceipt: result.checkpointReceipt });
        if (!restored.ok) fail(restored.errors[0].code);
        state.reading = restored.controller;
      }
      await refreshSessionResources(state);
      return nextSessionAction(session);
    }
    const blocked = Object.entries(current.roles).find(([, item]) => item.status === 'blocked');
    if (blocked) return { action: 'reconcile', stage: 'science', role: blocked[0], action_id: blocked[1].action_id,
      code: blocked[1].code, host_handle: blocked[1].agent_id, model_identity: blocked[1].model_identity, observed_model: blocked[1].observed_model };
    const unknown = Object.entries(current.roles).find(([, item]) => item.status === 'outcome_unknown');
    if (unknown) return { action: 'reconcile', role: unknown[0], action_id: unknown[1].action_id };
    const prepared = await prepareScienceRequests({ controller: state.science });
    if (prepared.length) {
      const { role } = prepared[0], intent = await recordScienceDispatchIntent({ controller: state.science, role });
      const request = actionForScience(state, role).request;
      return { action: 'dispatch', stage: 'science', role, action_id: intent.action_id, host_action: intent.action, arguments: intent.arguments, input_fingerprint: request.emittedStep.input_fingerprint, run_id: state.prepared.runControl.run_id, port: request.emittedStep.port };
    }
    const running = Object.entries(current.roles).find(([, item]) => item.status === 'observed');
    if (running) {
      const host = state.prepared.runControl.reading_first_binding.host;
      const handle = host && !host.dispatch.result_handle ? null : running[1].agent_id;
      return handle ? { action: 'wait', stage: 'science', role: running[0], action_id: running[1].action_id, host_handle: handle } : { action: 'reconcile', stage: 'science', role: running[0], action_id: running[1].action_id, code: 'HOST_HANDLE_UNKNOWN' };
    }
    return { action: 'reconcile', code: 'SCIENCE_ACTION_UNAVAILABLE' };
  }
  await refreshSessionResources(state);
  const current = getReadingFirstState(state.reading);
  if (current.status==='user_revision_pending') return {action:'await-user',kind:'authorize-continuation',
    continuation:await inspectReadingFirstContinuation({controller:state.reading,checkpointReceipt:state.checkpointReceipt}),
    ...(current.user_revision?.scientific===false ? {zero_call_alternative:'Publish the exact reviewed baseline with separate approval, then edit the registered Wiki note manually.'} : {})};
  const inspectContinuation=()=>inspectReadingFirstContinuation({controller:state.reading,checkpointReceipt:state.checkpointReceipt});
  if (current.revision_needs_continuation) {
    const continuation=await inspectContinuation();
    return {action:'reconcile',code:continuation.can_continue ? 'READING_FIRST_CALL_BUDGET_EXHAUSTED' : continuation.reason,continuation};
  }
  if (current.status === 'review_unroutable') return { action:'provide-input', kind:'review-scope', routing:current.routing };
  if (current.status === 'completed_with_limits') {
    const recovery = await continueRejectedEditor(state);
    if (recovery?.recorded) return nextSessionAction(session, reply);
    if (recovery) return recovery;
    return { action: 'complete', status: current.status, publishable: false, continuation: await inspectContinuation(),
      ...(current.review_diagnostics ? { review_diagnostics: current.review_diagnostics } : {}) };
  }
  if (current.status === 'reading_complete') {
    if (!state.presentation && state.reviewedPresentation) {
      if (!state.resources || !state.renderOptions) return { action: 'provide-input', kind: 'render-assets' };
      const restored = await materializeConfiguredReadingCandidate({ prepared: state.prepared, controller: state.reading, handoff: state.handoff, resources: state.resources, ...state.renderOptions, candidateRevision: current.candidate_revision, reuseExisting: true });
      if (restored.candidate.presentation_fingerprint !== (current.candidate_fingerprint ?? state.reviewedPresentation.presentation_fingerprint)) fail('READING_SESSION_REVIEWED_CANDIDATE_CHANGED');
      state.presentation = restored.candidate;
    }
    if (!state.presentation) {
      if (!state.resources || !state.renderOptions) return {action:'provide-input',kind:'render-assets'};
      const restored=await materializeConfiguredReadingCandidate({prepared:state.prepared,controller:state.reading,handoff:state.handoff,resources:state.resources,...state.renderOptions,candidateRevision:current.candidate_revision,reuseExisting:true});
      state.presentation=restored.candidate;
    }
    const source = await captureReadingFirstPublicationSource({ controller: state.reading, presentation: state.presentation,
      runtimeBinding: snapshotBinding(state.runtimeBinding) ? state.runtimeBinding : undefined });
    let resourceHandoff;
    if (supportsScopedRevision(bindingOf(state).configured_setup.revision_submission_profile)) {
      const { persistReadingResourceHandoff } = await import('./reading-resource-handoff.mjs');
      const {repoRoot, runId, runRoot} = runtimeLocation(state);
      resourceHandoff = await persistReadingResourceHandoff({source, vaultRoot:repoRoot, run:runId, runRoot});
    }
    return { action: 'complete', status: current.status, publication_source: source, publishable: false,
      ...(resourceHandoff ? { resource_handoff:resourceHandoff } : {}) };
  }
  let pending = getReadingFirstPendingRequests(state.reading);
  if (!pending.length) {
    if (state.nextCheckpoint >= state.checkpoints.length - 1) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
    const boundaryToPrepare = current.status === 'pending_review' && current.review_rounds === 0 ? 'before-review'
      : ['drafting', 'ready_to_draft'].includes(current.status) && !current.enrichment?.pending ? 'before-writer' : null;
    if (boundaryToPrepare && missingCompactionPause(state, boundaryToPrepare)
      && (availableSessionSlots(state) < 2 || state.checkpoints.length - state.nextCheckpoint < 5)
      && (boundaryToPrepare !== 'before-writer'
        || !snapshotReadingFirstRuntime(state.reading).state.views[bindingOf(state).source_language])) return checkpointCapacity();
    if (current.enrichment?.pending && (current.enrichment.round === 'initial' || current.enrichment.round === 'late' && current.status === 'revision_required')) {
      try { createReadingFirstEnrichmentRequests({ controller: state.reading }); }
      catch (error) { if (error.code === 'READING_FIRST_CALL_BUDGET_EXHAUSTED') return { action: 'reconcile', code: error.code }; throw error; }
    } else if (current.status === 'drafting' || current.status === 'ready_to_draft') createReadingFirstDraftRequests({ controller: state.reading });
    else if (current.status === 'pending_presentation') createReadingFirstPresentationRequest({ controller: state.reading });
    else if (current.status === 'pending_review') {
      const rendererRepair = current.review_rounds && current.review?.issues?.some(issue => issue.severity === 'material' && issue.repair_owner === 'renderer');
      if (rendererRepair && !state.rendererRepairReady) return { action: 'provide-input', kind: 'renderer-repair', review: current.review };
      if (!state.resources || !state.renderOptions) return { action: 'provide-input', kind: 'render-assets' };
      const result = await materializeConfiguredReadingCandidate({ prepared: state.prepared, controller: state.reading, handoff: state.handoff, resources: state.resources, ...state.renderOptions, candidateRevision: current.candidate_revision + 1, reuseExisting: true,
        ...(rendererRepair ? { onDependencyBoundary: ({ phase, candidate }) => { if (phase === 'before-finalize') validateReadingFirstRenderRepair({ controller: state.reading, presentation: candidate }); } } : {}) });
      state.presentation = result.candidate;
      if (current.user_revision?.scientific===false) {
        await finalizeReadingFirstUserRevision({controller:state.reading,presentation:state.presentation});
        await saveReading(state);
        return nextSessionAction(session);
      }
      createReadingFirstReviewRequest({ controller: state.reading, presentation: state.presentation, ...(rendererRepair ? { renderRepair: true } : {}) });
    } else if (current.status === 'revision_required' || current.status === 'revising') {
      const material = current.review?.issues?.filter(issue => issue.severity === 'material') ?? [];
      if (material.length && material.every(issue => issue.repair_owner === 'renderer')) {
        if (!state.rendererRepairReady) return { action: 'provide-input', kind: 'renderer-repair', review: current.review };
        if (!state.resources || !state.renderOptions) return { action: 'provide-input', kind: 'render-assets' };
        const result = await materializeConfiguredReadingCandidate({ prepared: state.prepared, controller: state.reading, handoff: state.handoff, resources: state.resources, ...state.renderOptions, candidateRevision: current.candidate_revision + 1, reuseExisting: true,
          ...(current.user_revision?.scientific===false ? {} : {onDependencyBoundary: ({ phase, candidate }) => { if (phase === 'before-finalize') validateReadingFirstRenderRepair({ controller: state.reading, presentation: candidate }); } }) });
        state.presentation = result.candidate;
        if (current.user_revision?.scientific===false) await finalizeReadingFirstUserRevision({controller:state.reading,presentation:state.presentation});
        else createReadingFirstReviewRequest({ controller: state.reading, presentation: state.presentation, renderRepair: true });
        await saveReading(state);
        return nextSessionAction(session);
      }
      try { createReadingFirstRevisionRequests({ controller: state.reading }); }
      catch (error) {
        if (error.code==='READING_FIRST_CALL_BUDGET_EXHAUSTED') return {action:'reconcile',code:error.code};
        if (error.code !== 'READING_FIRST_REVISION_UNAVAILABLE') throw error;
        try { createReadingFirstPresentationRequest({ controller: state.reading }); }
        catch (editorError) { if (editorError.code==='READING_FIRST_CALL_BUDGET_EXHAUSTED') return {action:'reconcile',code:editorError.code}; if (editorError.code === 'READING_FIRST_EDITOR_UNAVAILABLE') return { action: 'provide-input', kind: 'repair', review: current.review }; throw editorError; }
      }
    } else return { action: 'reconcile', code: 'READING_SESSION_STAGE_UNAVAILABLE', status: current.status };
    await saveReading(state);
    pending = getReadingFirstPendingRequests(state.reading);
  }
  const request = pending[0], events = getReadingFirstRequestEvents({ controller: state.reading, request });
  if (events.intent) {
    if (state.resumed && request.task.source_root) {
      try {
        if ((await readdir(join(state.prepared.paths.runRoot, request.task.source_root))).length) return { action: 'reconcile', stage: 'reading', action_id: request.emittedStep.action_id, code: 'READING_SESSION_ENRICHMENT_RESULT_PENDING' };
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (!events.host_observation || events.host_observation.payload?.status === 'outcome_unknown') return { action: 'reconcile', stage: 'reading', action_id: request.emittedStep.action_id, code: 'HOST_OBSERVATION_OUTCOME_UNKNOWN' };
    const observed = ingestObservedRunStep({ packet: request.packet, emittedStep: request.emittedStep, run: { run_id: state.prepared.runControl.run_id }, observation: events.host_observation.payload });
    if (stopsNativeRoleAcceptance(observed)) return { action: 'reconcile', stage: 'reading', action_id: request.emittedStep.action_id,
      code: observed.blocked_reason, host_handle: observed.agent_id, model_identity: observed.model_identity, observed_model: observed.observed_model };
    const scope = request.packet.host_action_scope;
    const handle = scope.dispatch && !scope.dispatch.result_handle ? null : observed.agent_id;
    return handle ? { action: 'wait', stage: 'reading', action_id: request.emittedStep.action_id, host_handle: handle } : { action: 'reconcile', stage: 'reading', action_id: request.emittedStep.action_id, code: 'HOST_HANDLE_UNKNOWN' };
  }
  if (request.packet.backend.configuration.host_api_visual_read) {
    const preflight = evaluateSessionPreflight(state, [request.task.role]);
    if (preflight.status !== 'pass') return { action: 'provide-input', kind: 'runtime-evidence', preflight };
  }
  // Reserve the intent, initial host return, result event and terminal snapshot.
  if (state.nextCheckpoint >= state.checkpoints.length - 3) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
  const boundaryId = initialReadingBoundary(state.prepared.runControl.reading_first_binding, current, request);
  if (boundaryId === 'before-review' && !state.presentation && state.reviewedPresentation && !durableCompaction(bindingOf(state))) {
    if (!state.resources || !state.renderOptions) return { action: 'provide-input', kind: 'render-assets' };
    const restored = await materializeConfiguredReadingCandidate({ prepared: state.prepared, controller: state.reading, handoff: state.handoff, resources: state.resources, ...state.renderOptions, candidateRevision: current.candidate_revision, reuseExisting: true });
    if (restored.candidate.presentation_fingerprint !== (current.candidate_fingerprint ?? state.reviewedPresentation.presentation_fingerprint)) fail('READING_SESSION_REVIEWED_CANDIDATE_CHANGED');
    state.presentation = restored.candidate;
  }
  if (boundaryId) {
    if (boundaryId === 'before-review' && durableCompaction(bindingOf(state))
      && (reply || state.compactionPauses?.some(pause => pause.boundary_id === boundaryId && pause.reply))) {
      const saved = await inspectReadingFirstSavedCandidate({ controller: state.reading, revision: current.candidate_revision });
      if (saved.status !== 'passed') return { action: 'reconcile', code: 'READING_SESSION_REVIEWED_CANDIDATE_CHANGED' };
    }
    const pause = await compactionPause(state, getReadingCompactionReminder({ controller: state.reading, boundaryId, checkpointReceipt: state.checkpointReceipt,
      ...(boundaryId === 'before-review' ? { presentation: state.presentation ?? state.reviewedPresentation } : {}) }), reply, request);
    if (pause) return pause;
  }
  const args = getConfiguredReadingDispatchArguments({ prepared: state.prepared, request, hostTransfer: state.hostTransfer });
  const intent = { action_id: request.emittedStep.action_id, host_action: request.emittedStep.action, arguments: args };
  recordReadingFirstRequestEvent({ controller: state.reading, request, eventKey: 'intent', payload: intent });
  await saveReading(state);
  return { action: 'dispatch', stage: 'reading', ...intent, input_fingerprint: request.emittedStep.input_fingerprint, run_id: state.prepared.runControl.run_id, port: request.emittedStep.port };
}

function translationAcceptanceAction({ action_id, decision, final_rejection }) {
  return { ...clone(decision), action: 'provide-input', kind: 'accept-translation', action_id,
    code: final_rejection ? 'READING_TRANSLATION_FINALIZE_REQUIRED' : 'READING_TRANSLATION_RESULT_REQUIRED',
    ...(final_rejection?.code === translationEnrichmentError ? { final_rejection: publicTranslationRejection(final_rejection) } : {}),
    message: final_rejection
      ? 'The controller must resume the original Translation task once to correct the rejected final draft.'
      : 'The controller must collect the original Translation result for validation.' };
}

function publicTranslationRejection({ native_fields_fingerprint, ...diagnostic }) {
  return diagnostic;
}

function translationFinalInvalid(action_id, final_rejection) {
  return { action: 'reconcile', code: 'READING_TRANSLATION_FINAL_INVALID', action_id,
    ...(final_rejection ? {
      final_rejection: publicTranslationRejection(final_rejection),
      message: 'The original Translation has used its one finalization attempt. Latest validation code: ' + final_rejection.code,
    } : {}) };
}

async function readNativeTranslation(state, entry) {
  try {
    const bytes = await readFile(join(state.prepared.paths.runRoot, entry.request.task.native_path));
    return { nativeOutput: JSON.parse(bytes.toString('utf8')),
      nativeOutputFingerprint: 'sha256:' + createHash('sha256').update(bytes).digest('hex') };
  } catch (error) { if (error.code !== 'ENOENT') fail('READING_TRANSLATION_PROGRESS_RECONCILE'); }
  return {};
}

async function translationProgressOptions(state, entry) {
  return { artifactRoot: state.prepared.paths.runRoot, task: entry.request.task, runId: state.prepared.runControl.run_id,
    instructionProfile: state.prepared.runControl.reading_first_binding.configured_setup?.instruction_profile,
    sourceView: entry.payload.source_view, input: entry.request.packet.backend.configuration.translation_inputs,
    ...await readNativeTranslation(state, entry) };
}

async function inspectFinalTranslationKnowledgeRejection(state, actionId, knowledgeId) {
  const profile = state.prepared.runControl.reading_first_binding.configured_setup?.instruction_profile;
  if (!isContentCompleteReadingProfile(profile) || !text(knowledgeId)) return;
  const entry = snapshotReadingFirstRuntime(state.reading).state.request_entries.find(row => row.request.emittedStep.action_id === actionId);
  if (!entry) return;
  const { nativeOutput } = await readNativeTranslation(state, entry);
  const sourceView = entry.payload.source_view;
  const issue = findTranslationKnowledgeLinkIssue({ sourceView, nativeOutput, knowledgeId });
  if (!issue) return;
  const progress = checkTranslationProgress({ artifactRoot: state.prepared.paths.runRoot, task: entry.request.task,
    runId: state.prepared.runControl.run_id, instructionProfile: profile, sourceView, nativeOutput });
  const decision = evaluateTranslationContinuation({ progress });
  if (decision.action === 'complete' && progress.completed_sections[issue.section_id]) {
    return { decision, finalRejection: { code: translationKnowledgeApplicationError, ...issue } };
  }
}

async function continuationIntent(state, event) {
  const binding = state.prepared.runControl.reading_first_binding;
  if (state.preflight.status !== 'pass') return { action: 'provide-input', kind: 'runtime-evidence', preflight: clone(state.preflight) };
  if (![event.action_id, event.execution_id, event.message].every(text)) fail('READING_SESSION_CONTINUATION_INVALID');
  const requestIdentity = { action_id: event.action_id, message: event.message };
  const existing = continuationRow(state, event.execution_id);
  if (existing) {
    if (!same(existing.context?.continuation_request, requestIdentity)) fail('READING_SESSION_CONTINUATION_CONFLICT');
    return { recorded: true, execution_id: existing.execution_id, status: existing.status };
  }
  const continuation = state.hostProfile?.capabilities?.task_continuation?.continuation;
  const requiresParentSession = continuation?.requires_same_parent_session === true;
  let handle, taskId, role, entry, readingCheckpoint, progress, translationDecision, translationRecovery, scopeOutput, editorRetry, originalDispatchArguments, originalParentSessionId;
  if (state.reading) {
    readingCheckpoint=snapshotReadingFirstRuntime(state.reading).state;
    entry = readingCheckpoint.request_entries.find(row => row.request.emittedStep.action_id === event.action_id);
    if (entry?.request.emittedStep.port === OPENCODE_GO_BACKEND) fail('READING_EXTERNAL_API_LOCAL_RECOVERY_REQUIRED');
    const current=getReadingFirstState(state.reading);
    if (current.status==='review_unroutable' && entry?.consumed && entry.request.task.role==='independent-verifier') scopeOutput='native/'+entry.request.task.task_id+'-scope.json';
    if (current.status === 'completed_with_limits' && entry?.consumed && entry.request.task.role === 'reading-editor') {
      const previous = pendingEditorCollection(state);
      if (previous?.context.continuation_request.action_id === event.action_id) {
        return waitForEditorRetry(previous);
      }
      editorRetry = inspectReadingFirstEditorRetry({ controller: state.reading, actionId: event.action_id });
    }
    if (!entry || (entry.consumed && !scopeOutput && !editorRetry) || !entry.events?.host_observation
      || entry.events.host_observation.payload?.status === 'outcome_unknown') fail('READING_SESSION_CONTINUATION_INVALID');
    const observed = ingestObservedRunStep({ packet: entry.request.packet, emittedStep: entry.request.emittedStep,
      run: { run_id: state.prepared.runControl.run_id }, observation: entry.events.host_observation.payload });
    if (stopsNativeRoleAcceptance(observed)) fail(observed.blocked_reason);
    handle = observed.agent_id; taskId = entry.request.task.task_id;
    originalDispatchArguments = observed.tool_call?.arguments;
    originalParentSessionId = entry.events.host_observation.payload.parent_session_id;
  } else {
    const found = Object.entries(getScienceState(state.science).roles).find(([, item]) => item.action_id === event.action_id);
    if (!found || found[1].status !== 'observed') fail('READING_SESSION_CONTINUATION_INVALID');
    if (actionForScience(state, found[0]).request.emittedStep.port === OPENCODE_GO_BACKEND) fail('READING_EXTERNAL_API_LOCAL_RECOVERY_REQUIRED');
    role = found[0]; handle = found[1].agent_id;
    if (continuation?.from_dispatch_arguments || requiresParentSession) {
      const original = getScienceRequest({ controller: state.science, role });
      const observed = original.observations.findLast(row => row.validated?.status === 'observed' && row.validated.agent_id === handle);
      originalDispatchArguments = observed?.validated.tool_call?.arguments ?? original.intent?.arguments;
      originalParentSessionId = observed?.raw?.parent_session_id;
    }
  }
  const editorRecovery = entry?.events?.host_observation?.payload?.editor_dispatch_recovery;
  let message = event.message;
  if (editorRecovery) {
    if (event.message !== entry.request.emittedStep.arguments.message) fail('READING_EDITOR_CORRECTION_REQUIRED');
    try {
      await lstat(join(state.prepared.paths.runRoot, entry.request.task.native_path));
      fail('READING_EDITOR_RECOVERY_NATIVE_PRESENT');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  } else {
    message += '\nContinue only the original task, output ownership, model and authorized scope. Desktop control and native observation require explicit user authorization.';
  }
  if (scopeOutput) {
    const routing=getReadingFirstState(state.reading).routing;
    message+='\nSupply only the missing fields for these existing issue IDs. Preserve the original review file and all scientific judgments. Write an array of {issue_id, fields} to '+join(state.prepared.paths.runRoot,scopeOutput)+'\n'+JSON.stringify(routing);
  }
  if (editorRetry) message += '\n' + editorRetry.feedback + '\nOutput file: ' + join(state.prepared.paths.runRoot, editorRetry.native_path);
  const revisionRejection = Object.entries(entry?.events ?? {}).findLast(([key]) => key.startsWith('revision_rejection:'))?.[1].payload;
  const scopeAmendment=readingCheckpoint?.repairScopeAmendments?.findLast(row=>row.proposal.action_id===event.action_id);
  let repairFeedbackFingerprint;
  if (revisionRejection && supportsEvidenceRevision(binding.configured_setup?.revision_submission_profile)) {
    repairFeedbackFingerprint=fingerprintReadingFirst({rejection:revisionRejection,scope:scopeAmendment?.scope_fingerprint ?? null});
    if (readingCheckpoint.executionLedger.some(row=>row.kind==='continuation' && row.task_id===taskId
      && row.context?.repair_feedback_fingerprint===repairFeedbackFingerprint)) {
      return {action:'reconcile',code:'READING_FIRST_REPAIR_FEEDBACK_UNCHANGED',action_id:event.action_id,
        rejection_code:revisionRejection.code};
    }
  }
  if (scopeAmendment) message += '\nYour original assignment now has amended targets. Read the current scope for the original action and preserve the staged draft. Scope fingerprint: '+scopeAmendment.scope_fingerprint;
  if (revisionRejection) {
    const { code, fields, gap_ids, knowledge_id, section_ids, visual_id, panels, validation, diagnostics } = revisionRejection;
    message += '\nThe previous output was rejected. Correct the original output using these frozen validation diagnostics:\n'
      + JSON.stringify({ code, fields, gap_ids, knowledge_id, section_ids, visual_id, panels, validation, diagnostics });
    if (code === 'READING_FIRST_ORIGINAL_PAGE_RESULTS_REPAIR_INVALID' && revisionRejection.results_chart_repair) {
      message += '\nRemove the listed top-level fields. Do not resubmit an unchanged visual as visual_corrections. If the source supports the current chart, use chart_registration with status "unchanged" in its resolution, retain source_refs and describe the remaining knowledge explanation for the Writer.';
    }
    if (validation) message += '\nApply the method-index rule to all affected entries in both languages before submitting.';
  }
  if (entry?.request.task.role === 'translation') {
    const sourceConflict = state.translationStop?.action_id === event.action_id ? state.translationStop.decision : undefined;
    if (sourceConflict?.code === translationEnrichmentSourceConflict) return clone(sourceConflict);
    const finalized = finalizeContinuations(state, taskId).at(-1);
    const previousRejection = finalized?.context.translation_decision.final_rejection;
    if (previousRejection?.code === translationEnrichmentError) {
      return translationFinalInvalid(event.action_id, state.translationStop?.final_rejection ?? previousRejection);
    }
    let options;
    try {
      options = await translationProgressOptions(state, entry);
      progress = checkTranslationProgress(options);
    } catch (error) {
      if (error.message !== 'READING_TRANSLATION_PROGRESS_RECONCILE') throw error;
      const conflict = options && inspectTranslationLockedConflict(options);
      if (!conflict) return { action: 'reconcile', code: error.message, action_id: event.action_id };
      progress = conflict.progress;
      translationRecovery = { locked_conflicts: conflict.lockedConflicts, native_output_fingerprint: options.nativeOutputFingerprint };
      message += '\nThe previous revision conflicts with locked translation fragments. Omit every locked fragment from the owned output. Keep valid edits and checkpoint the corrected output.';
    }
    const rows = (snapshotReadingFirstRuntime(state.reading).state.executionLedger ?? []).filter(row => row.kind === 'continuation' && row.task_id === taskId && row.status === 'observed');
    translationDecision = evaluateTranslationContinuation({ progress, previousProgress: rows.at(-1)?.context?.translation_progress, priorUnknownZeroProgress: rows.filter(row => row.context?.translation_decision?.unknown_zero_progress_retry).length, stopReason: event.stop_reason });
    // A complete manifest whose final output was rejected allows one finalize-only continuation.
    const rejection = !translationRecovery && translationDecision.action === 'complete' && state.translationStop?.action_id === event.action_id ? state.translationStop.final_rejection : undefined;
    if (rejection) {
      if (finalized) return translationFinalInvalid(event.action_id, rejection);
      translationDecision = { ...translationDecision, finalize_only: true, final_rejection: clone(rejection) };
      message += '\nThe previous final output was rejected (' + rejection.code + '). Validate and finalize the complete original output JSON.';
    } else if (translationDecision.action !== 'continue' && !(translationRecovery && translationDecision.action === 'complete')) {
      state.translationStop = { action_id: event.action_id, execution_id: event.execution_id, decision: clone(translationDecision), stop_reason: clone(event.stop_reason ?? { kind: 'unknown' }) };
      await saveSessionMetadata(state);
      return translationDecision.action === 'complete' ? translationAcceptanceAction(state.translationStop) : translationDecision;
    }
    const scopedLink = rejection?.code === translationKnowledgeApplicationError && text(rejection.knowledge_id);
    const scopedEnrichment = rejection?.code === translationEnrichmentError;
    message += '\nRead the original frozen input references from ' + entry.request.instruction_file.path
      + (scopedLink
        ? '. In section ' + rejection.section_id + ', paragraph ' + (rejection.paragraph_index + 1) + ', restore the source Markdown link target apa-knowledge:' + rejection.knowledge_id
          + ' around the corresponding existing translated label. If the host provides restore-translation-link, call it with that exact translated label. Preserve every character of the translated text and all other fields. Write only the original translation output JSON and do not call translation-checkpoint or rewrite the progress manifest.\n'
        : scopedEnrichment
          ? '. Modify only the top-level enrichment_consumption array in the existing owned JSON. Submit one entry for each listed gap_id using the specified section_heading exactly, or choose the existing translated heading that incorporates the resolution from section_headings. If the host provides restore-translation-enrichment, send those entries as a JSON array in content. The tool removes the listed unknown or malformed entries. Preserve every other field and the progress manifest. Do not call translation-checkpoint.\n'
          : translationRecovery
            ? '. Submit the view metadata and only the following remaining IDs. The Controller adds the immutable locked fragments. Keep enrichment_consumption gap IDs and their exact translated section headings from the accepted source view.\n'
            : '. Preserve every completed translation fragment. Translate only the following remaining IDs, then finalize and validate the complete original output JSON.\n')
      + JSON.stringify({ remaining_sections: progress.remaining_sections, remaining_knowledge: progress.remaining_knowledge,
        ...(progress.remaining_presentation_text === undefined ? {} : { remaining_presentation_text: progress.remaining_presentation_text }),
        ...(translationRecovery ? { locked_conflicts: translationRecovery.locked_conflicts } : {}),
        ...(scopedEnrichment ? publicTranslationRejection(rejection) : {}),
        progress_path: join(state.prepared.paths.runRoot, entry.request.task.progress_path), source_fingerprint: progress.source_fingerprint });
  }
  const transfer = entry?.request.packet.backend.configuration.host_transfer_authorization_id;
  const hostName = transfer ? state.hostTransfer?.host.name : binding.host?.name;
  const host = resolveHostContinuation(state.hostProfile, { hostName: hostName ?? state.hostProfile?.host, handle, message,
    originalDispatchArguments, originalParentSessionId, currentParentSessionId: state.evidence.current_host?.session_id });
  if (host.status !== 'detected') return { action: 'provide-input', kind: 'host-continuation', code: host.code,
    ...(host.original_parent_session_id ? { original_parent_session_id: host.original_parent_session_id } : {}),
    ...(host.missing_arguments ? { missing_arguments: host.missing_arguments } : {}), ...(host.reason ? { reason: host.reason } : {}) };
  const input = { executionId: event.execution_id, actionId: `${event.action_id}:continuation:${event.execution_id}`, handle, tool: host.host_action,
    arguments: host.arguments, context: { continuation_request: requestIdentity, host_evidence: host.evidence,
      ...(repairFeedbackFingerprint ? { repair_feedback_fingerprint:repairFeedbackFingerprint } : {}),
      ...(requiresParentSession ? { parent_session_id: originalParentSessionId } : {}), ...(scopeOutput ? {review_scope_output:scopeOutput} : {}),
      ...(editorRetry ? { editor_repair_output: editorRetry.native_path } : {}),
      ...(progress ? { translation_progress: progress } : {}), ...(translationRecovery ? { translation_recovery: translationRecovery } : {}),
      ...(translationDecision ? { translation_decision: translationDecision, stop_reason: clone(event.stop_reason ?? { kind: 'unknown' }) } : {}) } };
  let row;
  if (state.reading) {
    if (state.nextCheckpoint >= state.checkpoints.length - 3) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
    row = reserveReadingContinuation({ controller: state.reading, taskId, ...input });
    await saveReading(state);
    // The stop (and any final rejection) is released only once the continuation is actually reserved.
    if (state.translationStop) { state.translationStop = null; await saveSessionMetadata(state); }
  } else row = await reserveScienceContinuation({ controller: state.science, role, ...input });
  return { recorded: true, execution_id: row.execution_id, status: row.status };
}

async function continuationReceipt(state, event) {
  if (!text(event.execution_id) || !event.observation) fail('READING_SESSION_CONTINUATION_INVALID');
  const row = continuationRow(state, event.execution_id);
  if (!row) fail('READING_SESSION_CONTINUATION_INVALID');
  if (row.context?.translation_progress && event.observation.status === 'observed') {
    const entry = snapshotReadingFirstRuntime(state.reading).state.request_entries.find(item => item.request.task.task_id === row.task_id);
    const { translation_decision: decision, translation_progress: expectedCompleted, translation_recovery: recovery } = row.context;
    const options = await translationProgressOptions(state, entry);
    try { checkTranslationProgress({ ...options, expectedCompleted, finalRejection: decision?.finalize_only ? decision.final_rejection : undefined }); }
    catch (error) {
      if (error.message !== 'READING_TRANSLATION_PROGRESS_RECONCILE' || !recovery
        || options.nativeOutputFingerprint !== recovery.native_output_fingerprint) throw error;
      // A native host can acknowledge the handle before the child replaces the rejected output.
      const conflict = inspectTranslationLockedConflict(options);
      if (conflict?.progress.progress_fingerprint !== expectedCompleted.progress_fingerprint
        || !isDeepStrictEqual(conflict?.lockedConflicts, recovery.locked_conflicts)) throw error;
    }
  }
  if (!state.reading) return recordScienceContinuationReceipt({ controller: state.science, executionId: event.execution_id, receipt: event.observation });
  if (state.nextCheckpoint >= state.checkpoints.length - 1) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
  const unchanged = row.receipt !== undefined && same(row.receipt, event.observation);
  const result = recordReadingContinuationReceipt({ controller: state.reading, executionId: event.execution_id, receipt: event.observation });
  if (!unchanged) await saveReading(state);
  return result;
}

/** Execute or recover the original local executor task after its dispatch intent is durable. */
export async function executeReadingExternalAction(session, { actionId } = {}) {
  const delegated = delegatedSessions.get(session);
  if (delegated) return delegated.api.executeReadingExternalAction(session, { actionId });
  const state = stateOf(session);
  return sessionQueue(state, () => withSessionConsumer(state, async () => {
    await refreshPauseSession(state);
    if (!text(actionId) || state.readOnly || !state.science || state.preflight.status !== 'pass'
      || runtimeInspection(state).status !== 'current') fail('READING_EXTERNAL_API_PREFLIGHT_REQUIRED');
    readOnlySessionSources(state)?.forEach(assertReadingSourceUnchanged);
    let request, intent, existing;
    if (state.reading) {
      const entry = snapshotReadingFirstRuntime(state.reading).state.request_entries.find(item => item.request.emittedStep.action_id === actionId);
      if (entry?.consumed && entry.events?.terminal && entry.request.emittedStep.port === OPENCODE_GO_BACKEND) {
        return { status: 'observed', action_id: actionId, result: clone(entry.events.terminal.payload) };
      }
      request = findReadingRequest(state, actionId);
      const events = request && getReadingFirstRequestEvents({ controller: state.reading, request });
      intent = events?.intent?.payload;
      existing = events?.host_observation?.payload;
    } else {
      const role = Object.entries(getScienceState(state.science).roles).find(([, row]) => row.action_id === actionId)?.[0];
      const entry = role && actionForScience(state, role);
      request = entry?.request;
      intent = entry?.intent;
      existing = entry?.observations?.at(-1)?.raw;
    }
    if (!intent || request?.emittedStep.port !== OPENCODE_GO_BACKEND) fail('READING_EXTERNAL_API_ACTION_INVALID');
    const args = getConfiguredReadingDispatchArguments({ prepared: state.prepared, request, hostTransfer: state.hostTransfer });
    const step = request.emittedStep, scope = request.packet.host_action_scope;
    const configuration = request.packet.backend.configuration;
    if (configuration.external_visual && state.reading) {
      const preflight = evaluateSessionPreflight(state, [scope.role]);
      if (preflight.status !== 'pass') return { status: 'blocked', reason: 'READING_EXTERNAL_API_VISUAL_PREFLIGHT_REQUIRED', action_id: actionId, preflight };
    }
    const { executeOpenCodeGoRole } = await import('./opencode-go-executor.mjs');
    const runRoot = state.prepared.paths.runRoot;
    const returned = await executeOpenCodeGoRole({ runRoot, repoRoot: runtimeLocation(state).repoRoot, taskId: actionId, role: scope.role,
      route: { model: args.model, ...(args.reasoning_effort === undefined ? {} : { reasoning_effort: args.reasoning_effort }),
        external_api: { provider: OPENCODE_GO_BACKEND, credential_env: args.credential_env, ...(args.capabilities ? { capabilities: args.capabilities } : {}) } },
      translationBinding: configuration.external_translation,
      resultsAssignment: configuration.external_results,
      resultsEnrichment: isExternalResultsEnrichment(scope.role, configuration) ? true : undefined,
      visualAssignment: configuration.external_visual,
      instruction: request.instruction_file, readPaths: args.read_paths, outputPath: scope.output_path,
      maxRequests: args.execution.max_requests, maxTokens: args.execution.max_tokens });
    if (returned.artifact_paths?.length) {
      await registerReadingRuntimeCleanupFiles({ ...runtimeLocation(state), files: returned.artifact_paths.map(path => ({ path, kind: 'host' })) });
    }
    const { status, reason, request_index, http_status, retry_at, transport_failure, transport_error_code, request_timeout_ms } = returned;
    if (status !== 'observed' && status !== 'outcome_unknown') {
      return { status, reason, action_id: actionId, request_index, http_status, retry_at };
    }
    const observation = { status, action_id: actionId, run_id: step.run_id, input_fingerprint: step.input_fingerprint, port: step.port,
      tool_call: { name: step.action, arguments: args }, agent_id: status === 'observed' ? returned.agent_id : null,
      raw_result_text: returned.raw_result_text ?? '', ...(returned.evidence ? { evidence: returned.evidence } : {}) };
    if (!existing || !same(existing, observation)) await recordSessionEvent(session, { kind: 'host_observation', action_id: actionId, observation });
    if (status !== 'observed') {
      await saveBatchProgress(state, { action: 'reconcile', action_id: actionId, code: 'HOST_OBSERVATION_OUTCOME_UNKNOWN' });
      return { status, reason, action_id: actionId, request_index, http_status,
        ...(transport_failure ? { transport_failure, request_timeout_ms } : {}), ...(transport_error_code ? { transport_error_code } : {}) };
    }
    const result = await recordSessionEvent(session, { kind: 'result', action_id: actionId, observation });
    await saveBatchProgress(state, result, undefined, undefined, { clearActionId: actionId });
    return { status, action_id: actionId, result };
  }));
}

/** Record observed host events or explicit runtime inputs without invoking a host tool. */
export async function recordReadingEvent(session, event = {}) {
  const delegated = delegatedSessions.get(session);
  if (delegated) {
    if (event.kind === 'terminate' || event.kind === 'close-with-limits') {
      const terminal = await readReadingRuntimeTerminal(delegated.execution);
      if (terminal) return retryReadingSessionCleanup({ ...delegated.execution, terminal }, event);
    }
    const result = await delegated.api.recordReadingEvent(session, event);
    if (result?.cleanup_pending !== true) return result;
    const cleanup = await cleanupReadingRuntimeRun(delegated.execution);
    return { ...result, cleanup_pending: false, cleanup };
  }
  const state = stateOf(session);
  return sessionQueue(state, () => withSessionConsumer(state, async () => {
    await refreshPauseSession(state);
    if (['host_observation', 'result', 'host_update'].includes(event.kind)) {
      const request = state.reading ? findReadingRequest(state, event.action_id)
        : state.science && Object.entries(getScienceState(state.science).roles).find(([, row]) => row.action_id === event.action_id)?.[0];
      const port = typeof request === 'string' ? actionForScience(state, request).request.emittedStep.port : request?.emittedStep.port;
      if (port === OPENCODE_GO_BACKEND) fail('READING_EXTERNAL_API_EXECUTOR_REQUIRED');
    }
    const result = await recordSessionEvent(session, event);
    const evidence = event.observation?.evidence;
    const path = evidence?.source_reference, hash = evidence?.sha256 ?? evidence?.source_sha256;
    if (snapshotBinding(state.runtimeBinding) && isAbsolute(path ?? '') && /^(?:sha256:)?[a-f0-9]{64}$/.test(hash ?? '')) {
      const location = runtimeLocation(state), suffix = relative(location.runRoot, path);
      if (suffix && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep)) {
        await registerReadingRuntimeCleanupFiles({ ...location, files: [{ path, kind: 'host', sha256: hash.startsWith('sha256:') ? hash : 'sha256:' + hash }] });
      }
    }
    if (!event.kind?.startsWith('inspect-')) {
      const pause = currentCompactionPause(state.compactionPauses);
      if (event.kind === 'runtime-evidence') {
        const progress = readingPauseBlocker(state, pause) ?? (pause ? showCompactionPause(pause) : {});
        await saveBatchProgress(state, progress, undefined, undefined, { clearDecisionKind: 'runtime-evidence' });
      } else {
        const clearedAction = event.kind === 'result' || event.kind === 'continuation-receipt'
          ? (event.action_id ?? event.execution_id) : undefined;
        await saveBatchProgress(state, result, undefined, undefined, { clearActionId: clearedAction });
      }
    }
    return result;
  }));
}

async function inspectRuntimeRebind(state) {
  if (!snapshotBinding(state.runtimeBinding)) fail('READING_SESSION_RUNTIME_REBIND_UNAVAILABLE');
  const location = runtimeLocation(state);
  const previous = state.runtimeBinding;
  const current = previewReadingRuntimeSnapshot({ ...location, codeRoot: previous.source_code_root });
  return { previous_runtime_fingerprint: previous.fingerprint, current_runtime_fingerprint: current.fingerprint,
    checkpoint_fingerprint: await runtimeCheckpoint(state), changed_files: describeReadingRuntimeChanges(previous, current), current_snapshot_hash: current.snapshot_hash };
}

/** Inspect or apply an exact runtime approval without restoring any reading controller. */
export async function maintainReadingRuntimeBinding(execution, event) {
  const inspection = event?.kind === 'inspect-runtime-rebind';
  if ((!inspection && event?.kind !== 'rebind') || !snapshotBinding(execution?.manifest)
    || resolve(execution.manifest.source_code_root) !== CODE_ROOT) fail('READING_SESSION_RUNTIME_REBIND_UNAVAILABLE');
  return withReadingRuntimeConsumer(execution, async () => {
    if (await readReadingRuntimeTerminal(execution)) fail('READING_SESSION_TERMINATED');
    const session = await resumeSession({ runRoot: execution.runRoot, readOnly: inspection, maintenanceOnly: true }, { ...execution, consumerHeld: true });
    const state = stateOf(session);
    if (state.runtimeRestartRequired) fail('READING_SESSION_RUNTIME_RESTART_REQUIRED');
    runtimeInspection(state);
    return inspection ? inspectRuntimeRebind(state) : rebindRuntime(state, event.approval);
  });
}

async function inspectHostTransfer(state) {
  if (!state.reading) fail('READING_SESSION_HOST_TRANSFER_UNAVAILABLE');
  if (state.hostTransfer) return { can_transfer: false, reason: 'READING_SESSION_HOST_TRANSFER_ALREADY_RECORDED',
    authorization: clone(state.hostTransfer.authorization), target_host: state.hostTransfer.host.name };
  return inspectReadingFirstHostTransfer({ controller: state.reading, checkpointReceipt: state.checkpointReceipt });
}

async function authorizeHostTransfer(state, { authorization, hostProfile, evidence } = {}) {
  if (!validHostTransferAuthorization(authorization) || !hostProfile || !evidence) fail('READING_SESSION_HOST_TRANSFER_INVALID');
  if (state.hostTransfer) {
    if (!same(authorization, state.hostTransfer.authorization)) fail('READING_SESSION_HOST_TRANSFER_CONFLICT');
    return { recorded: true, target_host: state.hostTransfer.host.name };
  }
  const inspection = await inspectHostTransfer(state);
  if (!inspection.can_transfer) fail(inspection.reason);
  if (inspection.checkpoint_fingerprint !== authorization.checkpoint_fingerprint) fail('READING_SESSION_HOST_TRANSFER_CHECKPOINT_INVALID');
  if (!state.sessionCheckpoints[state.nextSessionCheckpoint]) fail('CONTROL_CHECKPOINT_CAPACITY');
  const { repoRoot } = runtimeLocation(state);
  const config = inspectApaConfig({ repoRoot, hostProfile });
  if (!validCodexTransferHost(config.config.host) || config.host_check?.host !== 'match'
    || !text(hostProfile.session?.model) || !hostProfile.sources?.session || hostProfile.sources.session === 'unavailable') fail('READING_SESSION_HOST_TRANSFER_TARGET_INVALID');
  const mainSession = hostProfile.session;
  const sourceBinding = state.prepared.runControl.reading_first_binding;
  const { roles } = resolveApaConfig({ repoRoot, config: config.config, mainSession, hostProfile,
    sourceLanguage: sourceBinding.source_language });
  for (const [role, model] of Object.entries(roles)) {
    if (!isActiveReadingRole(role, sourceBinding.source_language, sourceBinding.presentation_mode)) continue;
    const frozen = sourceBinding.role_model_policy.roles?.[role];
    if ((frozen?.host_api || model.host_api) && (frozen?.host_api?.provider !== model.host_api?.provider
      || frozen.model !== model.model || frozen.reasoning_effort !== model.reasoning_effort)) {
      fail('READING_SESSION_HOST_TRANSFER_ROLE_ROUTE_CHANGED', { role });
    }
  }
  const hostTransfer = { authorization: clone(authorization), host: clone(config.config.host),
    role_model_policy: createConfiguredApaRoleModelPolicy(mainSession, roles), config_fingerprint: 'sha256:' + config.fingerprint,
    source_checkpoint: { artifact_id: state.checkpointReceipt.artifact_id, sha256: state.checkpointReceipt.sha256 } };
  const runtimeEvidence = { ...clone(evidence), control_write: state.evidence.control_write };
  const preflight = evaluateSessionPreflight({ ...state, hostTransfer, hostProfile, evidence: runtimeEvidence });
  if (preflight.status !== 'pass') fail('READING_SESSION_HOST_TRANSFER_PREFLIGHT_REQUIRED', { preflight });
  await saveSessionMetadata(state, { ...sessionMetadata(state), host_transfer: hostTransfer });
  state.hostTransfer = hostTransfer;
  state.hostProfile = clone(hostProfile);
  state.evidence = runtimeEvidence;
  state.preflight = preflight;
  setReadingFirstHostTransfer(state.reading, hostTransfer);
  return { recorded: true, target_host: hostTransfer.host.name, checkpoint_fingerprint: inspection.checkpoint_fingerprint };
}

async function rebindRuntime(state, approval) {
  if (!snapshotBinding(state.runtimeBinding)) fail('READING_SESSION_RUNTIME_REBIND_UNAVAILABLE');
  const task = state.sessionCheckpoints[state.nextSessionCheckpoint];
  if (!task) fail('CONTROL_CHECKPOINT_CAPACITY');
  if (await existingControl(state, task)) fail('READING_SESSION_METADATA_CONFLICT');
  const location = runtimeLocation(state), previous = state.runtimeBinding, codeRoot = previous.source_code_root;
  const runtime_checkpoint = await runtimeCheckpointBasis(state);
  const checkpointFingerprint = fingerprintReadingFirst(runtime_checkpoint);
  const proposed = previewReadingRuntimeSnapshot({ ...location, codeRoot });
  if (!validateRuntimeRebindApproval({ approval, ...location, codeRoot, checkpointFingerprint, previous, current: proposed }).valid) fail('READING_SESSION_APPROVAL_INVALID');
  const testEvidence = [...state.approvals.flatMap(item => item.approval.test_evidence), ...approval.test_evidence];
  let metadata;
  const current = prepareReadingRuntimeSnapshot({ ...location, codeRoot, reference: manifest => {
    if (manifest.fingerprint !== proposed.fingerprint) fail('READING_SESSION_RUNTIME_REBIND_CHANGED');
    metadata = sessionMetadata(state, [...state.approvals, { approval, previous, current: manifest, runtime_checkpoint, restart_process_id: process.pid }]);
    const bytes = Buffer.from(JSON.stringify(metadata));
    const pendingCheckpoint = { artifact_id: task.artifact_id, sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), byte_length: bytes.length };
    return { expectedFingerprint: previous.fingerprint, pending: true, pendingCheckpoint, testEvidence };
  } });
  await saveSessionMetadata(state, metadata);
  registerReadingRuntimeSnapshotReference({ ...location, manifest: current, expectedFingerprint: previous.fingerprint });
  state.approvals = metadata.approvals;
  state.runtimeBinding = current;
  state.runtimeRestartRequired = true;
  return { recorded: true, runtime_fingerprint: current.fingerprint, action: 'reconcile', code: 'READING_SESSION_RUNTIME_RESTART_REQUIRED' };
}

async function terminateRuntime(state, event) {
  if (!snapshotBinding(state.runtimeBinding) || !state.science) fail('READING_SESSION_TERMINAL_UNAVAILABLE');
  const reading = state.reading && getReadingFirstState(state.reading);
  if (event.kind === 'close-with-limits' && reading?.status !== 'completed_with_limits') fail('READING_SESSION_TERMINAL_STATUS_INVALID');
  const hostRunning = reading
    ? snapshotReadingFirstRuntime(state.reading).state.request_entries.some(entry => entry.events?.intent && !entry.consumed)
    : Object.values(getScienceState(state.science).roles).some(role => ['outcome_unknown', 'observed'].includes(role.status));
  if (hostRunning || pendingEditorCollection(state) || pendingContinuations(state).some(row => row.status !== 'prepared')) fail('READING_SESSION_TERMINAL_HOST_ACTIVE');
  return closeReadingRuntimeRun({ ...runtimeLocation(state), manifest: state.runtimeBinding, consumerHeld: true, deferCleanup: true,
    terminal: { status: event.kind === 'terminate' ? 'terminated' : 'completed_with_limits', authorization_id: event.authorization_id, user_reply: event.user_reply } });
}

async function recordSessionEvent(session, event = {}) {
  const state = stateOf(session);
  if (state.poisoned) fail('READING_SESSION_RESTORE_REQUIRED');
  if (event.kind === 'runtime-repair-approval') {
    if (snapshotBinding(state.runtimeBinding)) fail('READING_SESSION_RUNTIME_REBIND_REQUIRED');
    const drift = runtimeInspection(state);
    const checkpointFingerprint = await runtimeCheckpoint(state);
    const checked = validateRuntimeRepairApproval({ approval: event.approval, runId: state.prepared.runControl.run_id, checkpointFingerprint, previous: state.runtimeBinding, current: drift.current });
    if (!checked.valid) fail('READING_SESSION_APPROVAL_INVALID');
    const restart = drift.changed_files.some(row => /\.[cm]?js$/i.test(row.path));
    state.approvals.push({ approval: clone(event.approval), previous: clone(state.runtimeBinding), current: clone(drift.current), ...(restart ? { restart_process_id: process.pid } : {}) });
    await saveSessionMetadata(state); state.runtimeBinding = drift.current; state.runtimeRestartRequired = restart;
    if (!state.science && !restart) { const resumed = await resumeReadingSession({ runRoot: state.prepared.paths.runRoot }); sessions.set(session, stateOf(resumed)); }
    return { recorded: true, runtime_fingerprint: drift.current.fingerprint, ...(restart ? { action: 'reconcile', code: 'READING_SESSION_RUNTIME_RESTART_REQUIRED' } : {}) };
  }
  if (state.runtimeRestartRequired) fail('READING_SESSION_RUNTIME_RESTART_REQUIRED');
  if (event.kind !== 'runtime-evidence' || snapshotBinding(state.runtimeBinding)) {
    const drift = runtimeInspection(state);
    if (drift.status === 'drift') fail('READING_SESSION_RUNTIME_DRIFT');
  }
  if (event.kind === 'inspect-runtime-rebind') return inspectRuntimeRebind(state);
  if (event.kind === 'rebind') return rebindRuntime(state, event.approval);
  if (event.kind === 'inspect-host-transfer') return inspectHostTransfer(state);
  if (event.kind === 'authorize-host-transfer') return authorizeHostTransfer(state, event);
  if (event.kind === 'terminate' || event.kind === 'close-with-limits') return terminateRuntime(state, event);
  if (['host_observation', 'continuation-receipt'].includes(event.kind)) event = { ...event, observation: normalizeHostReceipt(event.observation, { strict: true }) };
  if (['host_update', 'result'].includes(event.kind)) { validateHostReceiptEvidence(event.observation, { strict: true }); if (event.observation?.status === 'outcome_unknown') fail('READING_SESSION_EVENT_OBSERVATION_REQUIRED'); }
  if (event.kind === 'continuation-intent') return continuationIntent(state, event);
  if (event.kind === 'render-knowledge-excerpt') {
    if (!state.reading || state.preflight.status !== 'pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    if (state.nextCheckpoint >= state.checkpoints.length - 3) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
    const { recordKnowledgeApplicationExcerpt } = await import('./reading-first-runtime.mjs');
    const result = recordKnowledgeApplicationExcerpt({ controller:state.reading, selection:event.selection });
    await saveReading(state);
    return result;
  }
  if (event.kind === 'repair-prepared-results-feedback') {
    if (!state.reading || state.preflight.status !== 'pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    if (state.nextCheckpoint >= state.checkpoints.length - 3) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
    const before = snapshotReadingFirstRuntime(state.reading);
    const result = await repairPreparedReadingResultsFeedback({ controller: state.reading,
      checkpointReceipt: state.checkpointReceipt, approval: event.approval });
    if (snapshotReadingFirstRuntime(state.reading).checkpoint_fingerprint !== before.checkpoint_fingerprint) await saveReading(state);
    return result;
  }
  if (event.kind === 'continuation-receipt') return continuationReceipt(state, event);
  if (event.kind === 'computer-control-observation') return recordScienceComputerControlObservation({ controller: state.science, observation: event.observation });
  if (event.kind === 'runtime-evidence') {
    if (!event.hostProfile || !event.evidence) fail('READING_SESSION_INPUT_INVALID');
    state.hostProfile = clone(event.hostProfile); state.evidence = { ...clone(event.evidence), control_write: state.evidence.control_write };
    state.preflight = evaluateSessionPreflight(state);
    await sealInitialPreflight(state);
    return clone(state.preflight);
  }
  if (event.kind==='inspect-candidate') {
    if (!state.reading) fail('READING_SESSION_CANDIDATE_UNAVAILABLE');
    return inspectReadingFirstSavedCandidate({controller:state.reading,revision:event.revision});
  }
  if (event.kind==='retain-reviewed-candidate') {
    if (!state.reading || state.preflight.status!=='pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    if (state.nextCheckpoint>=state.checkpoints.length-1) return {action:'reconcile',code:'CONTROL_CHECKPOINT_CAPACITY'};
    const result=retainReviewedReadingFirstCandidate({controller:state.reading,revisionId:event.revision_id});
    await saveReading(state);
    return result;
  }
  if (event.kind==='user-revision') {
    if (!state.reading || state.preflight.status!=='pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    if (state.nextCheckpoint>=state.checkpoints.length-1) return {action:'reconcile',code:'CONTROL_CHECKPOINT_CAPACITY'};
    const result=await registerReadingFirstUserRevision({controller:state.reading,request:event.request});
    state.rendererRepairReady=false;
    await saveReading(state);
    return result;
  }
  if (event.kind==='inspect-repair-scope' || event.kind==='amend-repair-scope') {
    if (!state.reading) fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    const {amendReadingFirstRepairScope,inspectReadingFirstRepairScope}=await import('./reading-first-runtime.mjs');
    if (event.kind==='inspect-repair-scope') {
      return inspectReadingFirstRepairScope({controller:state.reading,actionId:event.action_id});
    }
    if (state.preflight.status!=='pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    const before=snapshotReadingFirstRuntime(state.reading);
    if (state.nextCheckpoint>=state.checkpoints.length-1
      && !before.state.repairScopeAmendments?.some(row=>row.proposal.event_id===event.amendment?.event_id)) {
      return {action:'reconcile',code:'CONTROL_CHECKPOINT_CAPACITY'};
    }
    const result=amendReadingFirstRepairScope({controller:state.reading,amendment:event.amendment});
    if (result.recorded) await saveReading(state);
    return result;
  }
  if (event.kind === 'annotate-review-scope' || event.kind === 'accept-review-scope') {
    if (!state.reading || state.preflight.status!=='pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    if (state.nextCheckpoint>=state.checkpoints.length-1) return {action:'reconcile',code:'CONTROL_CHECKPOINT_CAPACITY'};
    if (event.kind==='accept-review-scope' && !text(event.execution_id)) fail('READING_SESSION_CONTINUATION_INVALID');
    const result=annotateReadingFirstReviewScope({controller:state.reading,
      ...(event.kind==='accept-review-scope' ? {executionId:event.execution_id} : {annotations:event.annotations})});
    await saveReading(state);
    return result;
  }
  if (event.kind === 'inspect-continuation') {
    if (!state.reading) fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    const currentEditor = pendingEditorCollection(state);
    if (currentEditor) return { ...waitForEditorRetry(currentEditor), can_continue: false, reason: 'READING_SESSION_EDITOR_RETRY_AWAITS_COLLECTION' };
    return inspectReadingFirstContinuation({controller:state.reading,checkpointReceipt:state.checkpointReceipt,originalPageChartRepair:event.original_page_chart_repair});
  }
  if (event.kind === 'authorize-continuation') {
    if (!state.reading || state.preflight.status!=='pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    const currentEditor = pendingEditorCollection(state);
    if (currentEditor) return waitForEditorRetry(currentEditor);
    const before=snapshotReadingFirstRuntime(state.reading);
    if (state.nextCheckpoint>=state.checkpoints.length-1 && !before.state.continuationAuthorizations?.some(row=>row.authorization.authorization_id===event.authorization?.authorization_id)) return {action:'reconcile',code:'CONTROL_CHECKPOINT_CAPACITY'};
    const result=await authorizeReadingFirstContinuation({controller:state.reading,checkpointReceipt:state.checkpointReceipt,authorization:event.authorization});
    if (snapshotReadingFirstRuntime(state.reading).checkpoint_fingerprint!==before.checkpoint_fingerprint) {
      await saveReading(state);
      state.presentation=null;
    }
    return result;
  }
  if (event.kind === 'recover-rejected-editor') {
    if (!state.reading || state.preflight.status!=='pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    if (state.nextCheckpoint>=state.checkpoints.length-1) return { action:'reconcile', code:'CONTROL_CHECKPOINT_CAPACITY' };
    const result=await recoverReadingFirstRejectedEditor({controller:state.reading,checkpointReceipt:state.checkpointReceipt,authorization:event.authorization,saveCheckpoint:snapshot=>saveReading(state,snapshot)});
    state.presentation=null;
    return result;
  }
  if (event.kind === 'accept-editor-repair') return acceptSessionEditorRetry(state, event);
  if (event.kind === 'knowledge-identity-resolution') {
    if (!state.reading || state.preflight.status !== 'pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    if (state.nextCheckpoint >= state.checkpoints.length - 1) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
    const result = await recordReadingFirstKnowledgeIdentityResolution({ controller: state.reading, resolution: event.resolution });
    if (result.recorded) await saveReading(state);
    return result;
  }
  if (event.kind === 'identity-correction') {
    if (!state.reading || state.preflight.status !== 'pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
    if (state.nextCheckpoint >= state.checkpoints.length - 1
      && !snapshotReadingFirstRuntime(state.reading).state.paperIdentityCorrection) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
    const result = await recordReadingFirstPaperIdentityCorrection({ controller: state.reading,
      authorization: event.authorization, checkpointReceipt: state.checkpointReceipt });
    if (result.recorded) await saveReading(state);
    return result;
  }
  if (event.kind === 'render-assets') {
    if (event.resources !== undefined || !validRenderOptions(event.renderOptions ?? {})) fail('READING_SESSION_RESOURCE_INPUT_INVALID');
    state.renderOptions = clone(event.renderOptions ?? {}); await saveSessionMetadata(state); return { recorded: true };
  }
  if (event.kind === 'renderer-repair') {
    if (event.resources !== undefined || event.renderOptions !== undefined && !validRenderOptions(event.renderOptions)) fail('READING_SESSION_RESOURCE_INPUT_INVALID');
    if (event.knowledgeResolutions !== undefined) {
      if (event.resourceRepair !== undefined) fail('READING_SESSION_RESOURCE_INPUT_INVALID');
      if (!state.reading || state.preflight.status !== 'pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
      if (state.nextCheckpoint >= state.checkpoints.length - 1) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
      const result = await recordReadingFirstRendererKnowledgeRepair({ controller: state.reading, resolutions: event.knowledgeResolutions });
      if (result.recorded) await saveReading(state);
    }
    if (event.resourceRepair !== undefined) {
      if (!state.reading || state.preflight.status !== 'pass') fail('READING_SESSION_RECOVERY_PREFLIGHT_REQUIRED');
      const result = await recordReadingFirstResourceRepair({ controller: state.reading, repair: event.resourceRepair });
      if (result.recorded) await saveReading(state);
      await refreshSessionResources(state);
    }
    if (event.renderOptions !== undefined) state.renderOptions = clone(event.renderOptions);
    state.rendererRepairReady = true;
    await saveSessionMetadata(state);
    return { recorded: true };
  }
  if (!text(event.action_id) || !['host_observation', 'host_update', 'result'].includes(event.kind)) fail('READING_SESSION_EVENT_INVALID');
  if (event.instruction_hash_recovery !== undefined && (event.kind !== 'result' || state.reading || state.preflight.status !== 'pass')) fail('READING_SESSION_EVENT_INVALID');
  if (event.kind === 'result' && pendingContinuations(state).some(row => row.context?.continuation_request?.action_id === event.action_id)) fail('READING_SESSION_CONTINUATION_OUTCOME_UNKNOWN');
  if (!state.reading) {
    const found = Object.entries(getScienceState(state.science).roles).find(([, item]) => item.action_id === event.action_id);
    if (!found) fail('READING_SESSION_EVENT_ACTION_INVALID');
    const role = found[0];
    if (event.kind === 'result') return acceptScienceResult({ controller: state.science, role, instructionHashRecovery: event.instruction_hash_recovery });
    return recordScienceHostObservation({ controller: state.science, role, observation: event.kind === 'host_update' ? { ...event.observation, kind: 'host_update', ...(event.host_event_id ? { host_event_id: event.host_event_id } : {}) } : event.observation });
  }
  const request = findReadingRequest(state, event.action_id);
  if (!request) {
    const snapshot = snapshotReadingFirstRuntime(state.reading);
    const entry = snapshot.state.request_entries.find(item => item.request.emittedStep.action_id === event.action_id);
    if (event.kind === 'result' && entry?.consumed && entry.events?.result) {
      if (!same(entry.events.result.payload, event.observation)) fail('READING_FIRST_REQUEST_EVENT_CONFLICT');
      if (entry.events.terminal) return clone(entry.events.terminal.payload);
      if (snapshot.state.rejection?.task_id === entry.request.task.task_id) return { receipt: clone(snapshot.state.rejection.receipt), status: 'completed_with_limits', rejection: clone(snapshot.state.rejection), checkpoint_required: false, publishable: false };
      fail('READING_SESSION_RESULT_RECONCILE_REQUIRED');
    }
    const previous = entry?.events?.[requestEventKey(event)];
    if (entry?.consumed && previous) {
      if (!same(previous.payload, event.observation)) fail('READING_FIRST_REQUEST_EVENT_CONFLICT');
      return clone(previous.payload);
    }
    fail('READING_SESSION_EVENT_ACTION_INVALID');
  }
  if (event.observation?.editor_dispatch_recovery !== undefined
    && request.task.task_id !== state.prepared.runControl.reading_first_binding.task_bindings.presentation?.task_id) fail('READING_SESSION_EVENT_INVALID');
  const prior = getReadingFirstRequestEvents({ controller: state.reading, request });
  if (!prior.intent) fail('READING_SESSION_EVENT_INTENT_REQUIRED');
  const key = requestEventKey(event), payload = event.observation;
  const upgradeUnknown = key === 'host_observation' && prior[key]?.payload?.status === 'outcome_unknown' && payload?.status !== 'outcome_unknown';
  if (prior[key] && !upgradeUnknown) {
    if (!same(prior[key].payload, payload)) fail('READING_FIRST_REQUEST_EVENT_CONFLICT');
    if (event.kind !== 'result') return clone(prior[key].payload);
  }
  if (event.kind === 'result' && (!prior.host_observation || prior.host_observation.payload?.status === 'outcome_unknown')) fail('READING_SESSION_EVENT_OBSERVATION_REQUIRED');
  if (event.kind === 'result' && !same(prior.host_observation.payload, payload)) fail('READING_SESSION_OBSERVATION_CONFLICT');
  let checked;
  if ((event.kind === 'host_observation' || event.kind === 'result') && payload?.status !== 'outcome_unknown') {
    checked = ingestObservedRunStep({ packet: request.packet, emittedStep: request.emittedStep, run: { run_id: state.prepared.runControl.run_id }, observation: payload });
    if (checked.status !== 'observed' && !(event.kind === 'host_observation' && stopsNativeRoleAcceptance(checked))) fail(checked.blocked_reason);
    if (prior.host_observation && prior.host_observation.payload?.status !== 'outcome_unknown') {
      const original = ingestObservedRunStep({ packet: request.packet, emittedStep: request.emittedStep, run: { run_id: state.prepared.runControl.run_id }, observation: prior.host_observation.payload });
      if (original.agent_id !== checked.agent_id) fail('READING_SESSION_HOST_HANDLE_MISMATCH');
    }
  }
  if (event.kind === 'host_update') {
    const original = prior.host_observation && ingestObservedRunStep({ packet: request.packet, emittedStep: request.emittedStep, run: { run_id: state.prepared.runControl.run_id }, observation: prior.host_observation.payload });
    const dispatch = request.packet.host_action_scope.dispatch;
    if (!original || original.status !== 'observed' || !original.agent_id || dispatch && !dispatch.result_handle || payload?.action_id !== event.action_id || payload?.agent_id !== original.agent_id || typeof payload?.raw_result_text !== 'string' || !text(payload?.tool_call?.name) || !payload?.tool_call?.arguments) fail('READING_SESSION_HOST_UPDATE_INVALID');
  }
  if (state.nextCheckpoint >= state.checkpoints.length - (event.kind === 'result' ? 1 : 2)) return { action: 'reconcile', code: 'CONTROL_CHECKPOINT_CAPACITY' };
  if (!prior[key] || upgradeUnknown) {
    recordReadingFirstRequestEvent({ controller: state.reading, request, eventKey: key, payload });
    await saveReading(state);
  }
  if (event.kind !== 'result') return clone(checked?.model_identity ? checked : payload);
  let result;
  try { result = await acceptReadingFirstResult({ controller: state.reading, request, observation: payload, capability: () => capability(state, request.task), terminalCheckpoint: snapshot => saveReading(state, snapshot) }); }
  catch (error) {
    const stopped = state.translationStop?.action_id === event.action_id && state.translationStop.decision?.action === 'complete';
    const translation = request.task.role === 'translation';
    const finalized = translation ? finalizeContinuations(state, request.task.task_id).at(-1) : undefined;
    const code = error.code ?? error.message, content = /^READING_FIRST_(?:VIEW|TRANSLATION)_/.test(code);
    let decision = stopped ? state.translationStop.decision : finalized?.context.translation_decision;
    let finalRejection = content ? { code } : undefined;
    if (translation && code === translationEnrichmentError) {
      finalRejection = { code, ...error.details, native_fields_fingerprint: error.translationFieldsFingerprint };
      if (!decision && !finalized) {
        try {
          const entry = snapshotReadingFirstRuntime(state.reading).state.request_entries.find(item => item.request.emittedStep.action_id === event.action_id);
          const options = await translationProgressOptions(state, entry);
          decision = evaluateTranslationContinuation({ progress: checkTranslationProgress(options) });
        } catch (cause) { error.cause ??= cause; }
      }
    }
    if (finalized?.context.translation_decision.final_rejection?.code === translationEnrichmentError
      && ['READING_FIRST_REPAIR_SCOPE_EXCEEDED', 'READING_TRANSLATION_PROGRESS_RECONCILE'].includes(code)) {
      finalRejection = { code, ...error.details };
    }
    if (translation && code === translationKnowledgeApplicationError) {
      if (finalized) finalRejection = { code };
      else {
        const repair = await inspectFinalTranslationKnowledgeRejection(state, event.action_id, error.knowledge_id).catch(cause => { error.cause ??= cause; });
        if (repair) {
          decision = repair.decision;
          finalRejection = repair.finalRejection;
        }
      }
    }
    const translationFinal = translation && decision?.action === 'complete';
    const repeated = stopped && finalRejection && state.translationStop.final_rejection !== undefined && same(state.translationStop.final_rejection, finalRejection);
    if (translationFinal && finalRejection && !repeated) {
      state.translationStop = { ...(stopped ? state.translationStop : { action_id: event.action_id,
        ...(finalized ? { execution_id: finalized.execution_id } : {}), decision: clone(decision), stop_reason: { kind: 'unknown' } }), final_rejection: finalRejection };
      try { await saveSessionMetadata(state); }
      catch (saveError) { error.cause = saveError; }
    }
    const scopedRecovery = finalRejection?.knowledge_id || finalRejection?.code === translationEnrichmentError;
    if (translation && code === translationEnrichmentSourceConflict) {
      error.recovery = { action: 'reconcile', action_id: event.action_id, code, ...error.details };
      if (!state.translationStop?.decision || !same(state.translationStop.decision, error.recovery)) {
        state.translationStop = { action_id: event.action_id, decision: clone(error.recovery) };
        try { await saveSessionMetadata(state); }
        catch (saveError) { error.cause ??= saveError; }
      }
    } else if (translationFinal && finalized && finalRejection) {
      error.recovery = translationFinalInvalid(event.action_id, finalRejection);
    } else if ((!translationFinal || scopedRecovery) && (resumableResultCodes.has(code)
      || ['READING_FIRST_ORIGINAL_PAGE_RESULTS_REPAIR_INVALID','READING_FIRST_VISUAL_CORRECTION_INVALID',
        'READING_FIRST_CHART_LINK_DECISION_INVALID'].includes(code) && error.resultsChartRepair)) {
      error.recovery = { action: 'continuation-intent', action_id: event.action_id, code, ...(scopedRecovery ? publicTranslationRejection(finalRejection) : {}) };
      const attempt = error.writerRevision ?? error.resultsChartRepair ?? error.editorValidation;
      if (attempt) {
        const diagnostic = { ...error.recovery,
          ...(error.writerRevision ? { writer_revision:true } : {}),
          ...(error.resultsChartRepair ? { results_chart_repair:true } : {}),
          ...(error.editorValidation ? { validation:attempt.validation } : {}),
          ...(Array.isArray(error.details?.fields) ? { fields: error.details.fields } : {}),
          ...(Array.isArray(error.details?.gap_ids) ? { gap_ids: error.details.gap_ids } : {}),
          ...(text(error.knowledge_id) ? { knowledge_id:error.knowledge_id } : {}),
          ...(Array.isArray(attempt.section_ids) ? { section_ids:attempt.section_ids } : {}),
          ...(text(error.details?.visual_id) ? { visual_id:error.details.visual_id } : {}),
          ...(Array.isArray(error.details?.panels) ? { panels:error.details.panels } : {}),
          ...(Array.isArray(error.details?.diagnostics) ? { diagnostics:error.details.diagnostics } : {}),
        };
        error.recovery = diagnostic;
        const eventKey = 'revision_rejection:' + attempt.sha256;
        if (!prior[eventKey]) {
          recordReadingFirstRequestEvent({ controller:state.reading, request, eventKey, payload:{...diagnostic, ...attempt} });
          await saveReading(state);
        }
      }
    }
    throw error;
  }
  if (result.checkpoint_required === false && result.status === 'completed_with_limits') return result;
  recordReadingFirstRequestEvent({ controller: state.reading, request, eventKey: 'terminal', payload: result });
  await saveReading(state);
  if (state.translationStop?.action_id === event.action_id) { state.translationStop = null; await saveSessionMetadata(state); }
  return result;
}
