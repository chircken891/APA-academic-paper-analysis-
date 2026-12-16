import { validateExecutionLedger, reserveExecution, markExecutionDispatched, recordExecutionReceipt, executionBudgetSummary } from './reading-execution-budget.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, writeFile, link, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createConfiguredScienceRequest, getConfiguredReadingDispatchArguments, validateConfiguredReadingDispatch } from './configured-reading.mjs';
import { createOwnedArtifactBroker, commitOwnedArtifact, readOwnedArtifact, repairOwnedArtifactReceipt } from './owned-artifact-store.mjs';
import { ingestObservedRunStep, stopsNativeRoleAcceptance } from './phase21-runner.mjs';
import { fingerprintReadingFirst, assertReadingBindingCurrent, buildReadingFirstHandoff, createReadingFirstRequests, snapshotReadingFirstRuntime, restoreReadingFirstRuntime } from './reading-first-runtime.mjs';
import { compactionBoundaryEnabled, compactionReminder } from './reading-compaction.mjs';
import { normalizeHostReceipt, validateHostReceiptEvidence } from './reading-host-evidence.mjs';
import { validateReadingResources } from './reading-resources.mjs';
import { assertSourceOnlyContent, readingPresentationSourceText, sourceOnlyLanguage } from './reading-language-handoff.mjs';
import { normalizeReadingFirstMap } from './reading-first-obsidian.mjs';
import { assertEvidenceAbstract, assertEvidenceResultCoverage, assertMethodsFirstScience, assertResultModules, evidenceResultInventory } from './methods-first-handoff.mjs';
import { assertResultWorkspaceCurrent } from './results-module-workspace.mjs';
import { APA_SCIENCE_ROLES as roles, extractHostTaskHandle } from '../apa-model-policy.mjs';
import { supportsStrictRevision, supportsRevisionSubmission, isContentCompleteReadingProfile, isMethodsFirstReadingProfile } from '../lib/reading-profiles.mjs';
import { prepareReadingKnowledgeCatalog, readReadingKnowledgeCatalog } from './reading-first-knowledge-registry.mjs';
import { validateReadingScienceKnowledgeHandoff } from './reading-first-knowledge.mjs';

const dependencies = { evidence: [], methods: ['evidence'], results: ['evidence'], interpretation: ['evidence', 'methods', 'results'], 'scientific-reading': ['evidence', 'methods', 'results', 'interpretation'], integration: ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading'] };
const controllers = new WeakMap();
const copy = value => structuredClone(value);
const hash = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const same = (a, b) => fingerprintReadingFirst(a) === fingerprintReadingFirst(b);
const fail = code => { const error = new Error(code); error.code = code; throw error; };
const catalogRoles = new Set(['methods', 'results', 'integration']);
const usesKnowledgeCatalog = data => supportsStrictRevision(data.prepared.runControl.reading_first_binding.configured_setup.revision_submission_profile);
function configuredPromptFiles(prepared) {
  const setup = prepared.runControl.reading_first_binding.configured_setup;
  if (!Array.isArray(setup.prompt_files) || !setup.prompt_files.length
    || setup.prompt_files.some(file => !isAbsolute(file.path ?? '') || !/^sha256:[a-f0-9]{64}$/.test(file.sha256 ?? '')
      || !Number.isSafeInteger(file.byte_length) || file.byte_length < 1)) fail('SCIENCE_PROMPT_BINDING_INVALID');
  return setup.prompt_files;
}
function ownedPath(root, path) {
  if (typeof path !== 'string' || !path || isAbsolute(path)) fail('SCIENCE_PATH_INVALID');
  const target = resolve(root, path), rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) fail('SCIENCE_PATH_INVALID');
  return target;
}
// A role whose payload names the committed registry input reads that file; it must exist before the request is emitted or dispatched.
async function assertRegistryInput(data, role) {
  if (catalogRoles.has(role) && usesKnowledgeCatalog(data)) {
    await readReadingKnowledgeCatalog({ runRoot: data.prepared.paths.runRoot, runId: data.prepared.runControl.run_id,
      descriptor: data.knowledge_catalog });
    return;
  }
  const path = data.payloads[role]?.committed_knowledge_registry;
  if (path === undefined) return;
  let info = null;
  if (typeof path === 'string' && path) {
    try { info = await lstat(resolve(data.prepared.paths.runRoot, path)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!info?.isFile()) fail('SCIENCE_KNOWLEDGE_REGISTRY_INPUT_REQUIRED');
}
function controllerState(controller) {
  const state = controllers.get(controller);
  if (!state) fail('SCIENCE_CONTROLLER_REQUIRED');
  return state;
}
function receiptMatches(receipt, state, task) {
  return receipt && receipt.schema_version === 'phase21-owned-artifact-receipt-1.0' && receipt.run_id === state.data.prepared.runControl.run_id && receipt.artifact_id === task.artifact_id
    && receipt.owner_actor_id === task.owner_actor_id && receipt.role === task.role && receipt.path === task.artifact_path.replaceAll('\\', '/')
    && receipt.revision === task.revision;
}
const activeEntry = (data, role) => data.entries[role]?.correction ?? data.entries[role];
const activeTask = (data, role) => data.entries[role]?.correction?.task ?? data.tasks[role];
const migrationOf = data => data.prepared.scientificInput.science_migration;
const migratedRole = (data, role) => migrationOf(data)?.artifacts.find(item => item.receipt.role === role);
const scienceCalls = data => roles.reduce((total, role) => total + (data.entries[role].intent || migratedRole(data, role) ? 1 : 0) + (data.entries[role].correction?.intent ? 1 : 0), 0);
const unpreparedRole = (data, role) => !activeEntry(data, role).request && !activeEntry(data, role).receipt;

function claudeStopProof(records, entry) {
  const [call, reply] = records.map(line => JSON.parse(line));
  const handle = entry.observation.agent_id;
  const tool = call.message?.content?.find(item => item.type === 'tool_use' && item.name === 'TaskStop' && item.input?.task_id === handle);
  const result = reply.message?.content?.find(item => item.type === 'tool_result' && item.tool_use_id === tool?.id);
  const response = typeof result?.content === 'string' ? JSON.parse(result.content) : null;
  if (call.type !== 'assistant' || reply.type !== 'user' || !call.sessionId || call.sessionId !== reply.sessionId || !call.uuid || reply.parentUuid !== call.uuid
    || !tool?.id || !result || result.is_error || response?.task_id !== handle || response.task_type !== 'local_agent'
    || typeof response.message !== 'string' || !response.message.startsWith(`Successfully stopped task: ${handle}`)
    || !(Date.parse(reply.timestamp) >= Date.parse(call.timestamp)) || !(Date.parse(call.timestamp) >= Date.parse(entry.observation.observed_at))) fail('SCIENCE_MIGRATION_STOP_INVALID');
}

export async function prepareScienceHostMigration({ repoRoot, runsPath, runId, authorizationId, scienceMigration, maxTotalCalls, host, instructionProfile }) {
  const { sourceRunId, sourceCheckpoint, transcript, stopResultLine, userReply } = scienceMigration;
  if (host?.name !== 'codex' || host.dispatch?.tool !== 'collaboration.spawn_agent' || !/^[a-zA-Z0-9_-]+$/.test(sourceRunId ?? '')
    || runId !== `${sourceRunId}-codex` || typeof userReply !== 'string' || !userReply.trim() || !isAbsolute(transcript ?? '')) fail('SCIENCE_MIGRATION_INPUT_INVALID');
  const root = resolve(repoRoot, runsPath, sourceRunId);
  if (await realpath(root) !== root) fail('SCIENCE_MIGRATION_INPUT_INVALID');
  const path = join(root, 'control', 'science-state.json');
  const { data, fingerprint } = await readState(path);
  const binding = data.prepared.runControl.reading_first_binding;
  const frozenProfile = binding.configured_setup?.instruction_profile;
  if (instructionProfile !== undefined && instructionProfile !== frozenProfile) fail('SCIENCE_MIGRATION_INPUT_INVALID');
  if (fingerprint !== sourceCheckpoint || data.prepared.runControl.run_id !== sourceRunId || data.prepared.paths.runRoot !== root
    || binding.configured_setup?.knowledge_registry?.vault_root !== resolve(repoRoot) || binding.host?.name !== 'claude-code'
    || binding.host.dispatch?.tool !== 'Agent' || binding.max_total_calls !== maxTotalCalls || data.handoff || migrationOf(data)
    || roles.some(role => data.entries[role].correction || (['evidence', 'methods'].includes(role) ? !data.entries[role].receipt
      : role === 'results' ? data.entries[role].receipt || data.entries[role].content_base64 || data.entries[role].observation?.status !== 'observed' || !data.entries[role].observation.agent_id
      : data.entries[role].request)) || data.executionLedger.some(row => row.status !== 'observed')) fail('SCIENCE_MIGRATION_SOURCE_INVALID');
  if (!Number.isSafeInteger(stopResultLine) || stopResultLine < 2) fail('SCIENCE_MIGRATION_STOP_INVALID');
  const lines = (await readFile(transcript, 'utf8')).split(/\r?\n/);
  const records = lines.slice(stopResultLine - 2, stopResultLine);
  try { claudeStopProof(records, data.entries.results); } catch { fail('SCIENCE_MIGRATION_STOP_INVALID'); }
  for (const output of [data.tasks.results.native_path, binding.configured_setup.results_resources.manifest_task.native_path]) {
    try { await lstat(ownedPath(root, output)); fail('SCIENCE_MIGRATION_RESULT_AVAILABLE'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const controller = await restoreScienceController({ prepared: data.prepared, tasks: data.tasks, payloads: data.payloads, brokerConfig: data.brokerConfig, statePath: path });
  const budget = getScienceBudgetSummary({ controller });
  if (budget.remaining_total < 4 + (binding.presentation_mode === 'reading-editor' ? 4 : 3)) fail('SCIENCE_BUDGET_EXHAUSTED');
  const identity = { ...data.prepared.scientificInput.identity, run_id: runId };
  const artifacts = ['evidence', 'methods'].map(role => ({ artifact_root: root, receipt: data.entries[role].receipt }));
  const science_migration = { source_run_id: sourceRunId, source_checkpoint: fingerprint, artifacts, authorization_id: authorizationId, user_reply: userReply,
    stopped_action_id: data.entries.results.intent.action_id, stop: { transcript, result_line: stopResultLine, records } };
  const sciencePayloads = Object.fromEntries(Object.entries(data.payloads).map(([role, payload]) => [role,
    { ...payload, ...(payload.identity ? { identity: { ...payload.identity, run_id: runId } } : {}) }]));
  return { scientificInput: { ...data.prepared.scientificInput, identity, science_migration }, sciencePayloads,
    instructionProfile: frozenProfile,
    languageHandoff: binding.configured_setup.language_handoff,
    revisionSubmissionProfile: binding.configured_setup.revision_submission_profile,
    sourceLanguage: binding.source_language, maxCalls: binding.max_calls, presentationMode: binding.presentation_mode,
    includeRepairs: !!binding.task_bindings['review-r2'], enrichmentPolicy: binding.enrichment_policy };
}

async function migratedLedger(data) {
  const migration = migrationOf(data);
  if (!migration) return [];
  const root = migration.artifacts[0].artifact_root;
  const { data: source, fingerprint } = await readState(join(root, 'control', 'science-state.json'));
  if (fingerprint !== migration.source_checkpoint) fail('SCIENCE_MIGRATION_SOURCE_CHANGED');
  return source.executionLedger.map(row => row.action_id === migration.stopped_action_id ? { ...row, superseded_by_host_migration: true } : row);
}

async function scienceArtifact(data, role) {
  const migrated = migratedRole(data, role);
  return readOwnedArtifact({ artifactRoot: migrated?.artifact_root ?? data.prepared.paths.runRoot, artifactId: migrated?.receipt.artifact_id ?? data.tasks[role].artifact_id });
}

async function acceptedResultModuleInputs(data, role) {
  const resultRoles = ['results', 'interpretation'];
  if (role === 'results' && supportsRevisionSubmission(data.prepared.runControl.reading_first_binding.configured_setup.revision_submission_profile)) resultRoles.push('evidence');
  const entries = await Promise.all(resultRoles.filter(dep => dependencies[role].includes(dep)).map(async dep => {
    const saved = await scienceArtifact(data, dep);
    if (!saved || !same(saved.receipt, activeEntry(data, dep).receipt)) fail('SCIENCE_RECEIPT_INVALID');
    return [dep, JSON.parse(saved.bytes.toString('utf8'))];
  }));
  return Object.fromEntries(entries);
}
async function checkInstructionHashRecovery(state, entry, task, recovery) {
  const invalid = () => fail('SCIENCE_INSTRUCTION_HASH_RECOVERY_INVALID');
  const { prepared } = state.data;
  const binding = prepared.runControl.reading_first_binding;
  const request = entry?.request, original = entry?.raw_observation, instructions = request?.instruction_file;
  if (binding.configured_setup.dispatch_message_profile !== undefined
    || binding.host?.name !== 'codex' || request?.emittedStep.action !== 'collaboration.spawn_agent' || !instructions
    || entry.observation?.status !== 'blocked' || entry.observation.blocked_reason !== 'OBSERVATION_CORRELATION_MISMATCH'
    || original?.tool_call?.name !== request.emittedStep.action || original.port !== request.emittedStep.port
    || original.action_id !== entry.intent?.action_id || original.run_id !== request.emittedStep.run_id
    || original.input_fingerprint !== request.emittedStep.input_fingerprint
    || typeof recovery?.authorization_id !== 'string' || !recovery.authorization_id.trim() || recovery.authorization_id === binding.authorization_id) invalid();
  const key = binding.host.dispatch.instruction_argument;
  const actual = original.tool_call.arguments, message = actual?.[key], expected = request.emittedStep.arguments;
  const hashLine = /^Verify SHA-256 before (?:following|using) it: sha256:[a-f0-9]+$/im;
  if (typeof message !== 'string' || message === expected[key] || !hashLine.test(message)
    || !same({ ...actual, [key]: message.replace(hashLine, 'Verify SHA-256 before following it: ' + instructions.sha256) }, expected)) invalid();

  const handle = extractHostTaskHandle(original.raw_result_text, binding.host.dispatch);
  const { verification, completion } = recovery;
  if (!handle || verification?.agent_id !== handle || completion?.agent_id !== handle || completion.action_id !== entry.intent.action_id
    || completion.tool_call?.name !== 'collaboration.list_agents' || !completion.tool_call.arguments || !same(completion.tool_call.arguments, {})) invalid();
  for (const proof of [verification, completion]) {
    validateHostReceiptEvidence(proof, { strict: true });
    if (proof.evidence?.kind !== 'raw' || proof.status === 'outcome_unknown') invalid();
  }
  if (!verification.raw_result_text.toLowerCase().match(/\b[a-f0-9]{64}\b/g)?.includes(instructions.sha256.slice(7))) invalid();
  let status;
  try { status = JSON.parse(completion.raw_result_text); } catch { invalid(); }
  if (!Array.isArray(status?.agents) || !status.agents.some(agent => agent?.agent_name === handle && typeof agent.agent_status?.completed === 'string')) invalid();
  const bytes = await readFile(ownedPath(prepared.paths.runRoot, task.native_path));
  if (hash(bytes) !== recovery.native_sha256) invalid();
  return { bytes, ledgerReceipt: { ...original, agent_id: handle, instruction_hash_recovery: recovery.authorization_id } };
}
function validateCorrection(data, statePath, role, correction) {
  const entry = data.entries[role], original = data.tasks[role], task = correction?.task;
  const binding = data.prepared.runControl.reading_first_binding;
  const auth = correction?.authorization;
  if (!auth || typeof auth.authorizationId !== 'string' || !auth.authorizationId.trim() || auth.authorizationId === binding.authorization_id
    || auth.maxScienceCalls !== 7 || auth.maxTotalCalls !== binding.max_total_calls
    || auth.maxTotalCalls - auth.maxScienceCalls < (binding.presentation_mode === 'reading-editor' ? 4 : 3)) fail('SCIENCE_CORRECTION_UNAUTHORIZED');
  if (!entry?.intent || !entry.raw_observation || entry.observation?.status !== 'blocked' || entry.observation.blocked_reason !== 'OBSERVATION_CORRELATION_MISMATCH'
    || entry.receipt || entry.instruction_hash_recovery || roles.some(key => !data.entries[key].intent || key !== role && !data.entries[key].receipt)
    || roles.some(key => key !== role && data.entries[key].correction)) fail('SCIENCE_CORRECTION_UNAVAILABLE');
  if (!task || !['task_id', 'task_name', 'owner_actor_id', 'role', 'artifact_id', 'artifact_path', 'native_path', 'instruction_path', 'revision'].every(key => typeof task[key] === 'string' && task[key].trim())
    || !['owner_actor_id', 'role', 'artifact_id', 'artifact_path', 'revision'].every(key => task[key] === original[key])
    || task.task_id === original.task_id || task.task_name === original.task_name
    || !/^[a-z0-9_]+$/.test(task.task_name)) fail('SCIENCE_CORRECTION_TASK_INVALID');
  const otherTasks = [...Object.values(data.tasks), ...Object.values(binding.task_bindings ?? {})];
  if (otherTasks.some(other => other.task_id === task.task_id || other.task_name === task.task_name)) fail('SCIENCE_CORRECTION_TASK_INVALID');
  const occupied = new Set(otherTasks.flatMap(other => [other.artifact_path, other.native_path, other.instruction_path].filter(Boolean).map(p => ownedPath(data.prepared.paths.runRoot, p).normalize('NFC').toLowerCase())));
  occupied.add(resolve(statePath).normalize('NFC').toLowerCase());
  const targets = [task.native_path, task.instruction_path].map(p => ownedPath(data.prepared.paths.runRoot, p));
  if (targets.some(p => occupied.has(p.normalize('NFC').toLowerCase()) || relative(data.prepared.paths.runRoot, p).split(sep)[0].toLowerCase() === '.phase21-receipts')
    || targets[0].normalize('NFC').toLowerCase() === targets[1].normalize('NFC').toLowerCase()) fail('SCIENCE_CORRECTION_TASK_INVALID');
}
function validateComputerControlObservations(rows) {
  if (!Array.isArray(rows)) fail('SCIENCE_COMPUTER_CONTROL_INVALID');
  const ids=new Set();
  for (const row of rows) {
    if (!row || typeof row.event_id!=='string' || !row.event_id.trim() || ids.has(row.event_id) || !['complete','partial','unknown'].includes(row.coverage) || !Array.isArray(row.operations) || typeof row.source_reference!=='string' || !row.source_reference.trim() || row.operations.some(op=>!op || !['operation','application','raw_result_text','occurred_at'].every(key=>typeof op[key]==='string') || !op.operation.trim() || !op.application.trim() || !Number.isFinite(Date.parse(op.occurred_at)) || typeof op.tool_call?.name!=='string' || !op.tool_call.name.trim() || !op.tool_call.arguments || typeof op.tool_call.arguments!=='object' || Array.isArray(op.tool_call.arguments))) fail('SCIENCE_COMPUTER_CONTROL_INVALID');
    ids.add(row.event_id);
  }
}
async function validateCurrent(state) {
  const { data } = state, binding = data.prepared.runControl.reading_first_binding;
  {
    validateExecutionLedger(data.executionLedger,binding.max_total_calls,{strict:true});
    validateComputerControlObservations(data.computer_control_observations ?? []);
    const previous = await migratedLedger(data);
    if (!same(data.executionLedger.slice(0, previous.length), previous)) fail('SCIENCE_EXECUTION_LEDGER_INVALID');
    const current = data.executionLedger.slice(previous.length);
    if (current.some(row => row.superseded_by_host_migration)) fail('SCIENCE_EXECUTION_LEDGER_INVALID');
    const entries=roles.flatMap(role=>[data.entries[role],...(data.entries[role].correction ? [data.entries[role].correction] : [])]);
    if (current.filter(row=>row.kind==='initial').length !== entries.filter(entry=>entry.request).length) fail('SCIENCE_EXECUTION_LEDGER_INVALID');
    for (const role of roles) { const original=data.entries[role]; for (const entry of [original,...(original.correction ? [original.correction] : [])]) if (entry.request) {
      const task=entry===original ? data.tasks[role] : entry.task;
      const row=data.executionLedger.find(item=>item.execution_id===entry.request.emittedStep.action_id);
      if (!row || row.kind!=='initial' || row.task_id!==task.task_id || row.action_id!==entry.request.emittedStep.action_id || row.tool!==entry.request.emittedStep.action || !same(row.arguments,entry.request.emittedStep.arguments) || !!entry.intent !== (row.status!=='prepared')) fail('SCIENCE_EXECUTION_LEDGER_INVALID');
    }}
    for (const row of current.filter(item=>item.kind==='continuation')) { const role=roles.find(key=>activeTask(data,key).task_id===row.task_id); if (!role || activeEntry(data,role).observation?.agent_id!==row.handle) fail('SCIENCE_EXECUTION_LEDGER_INVALID'); }
  }
  if (!same(data.prompt_files, configuredPromptFiles(data.prepared))) fail('SCIENCE_PROMPT_BINDING_INVALID');
  for (const source of data.prepared.scientificInput.sources) {
    const bytes = await readFile(source.path);
    if (hash(bytes) !== source.sha256 || bytes.length !== source.byte_length) fail('SCIENCE_SOURCE_CHANGED');
  }
  for (const role of roles) {
    const original = data.entries[role];
    const imported = migratedRole(data, role);
    if (imported) {
      const saved = await scienceArtifact(data, role);
      if (!saved || !same(original, { receipt: imported.receipt }) || !same(saved.receipt, imported.receipt)) fail('SCIENCE_RECEIPT_INVALID');
      continue;
    }
    if (original.correction) validateCorrection(data, state.path, role, original.correction);
    for (const entry of [original, ...(original.correction ? [original.correction] : [])]) {
      const task = entry === original ? data.tasks[role] : entry.task;
      if (entry.request) {
        validateConfiguredReadingDispatch({ prepared: data.prepared, request: entry.request });
        const args = entry.request.emittedStep.arguments;
        if (entry !== original) {
          const nameArgument = binding.host ? binding.host.dispatch.task_name_argument : 'task_name';
          if (entry.request.packet.host_action_scope.output_path !== ownedPath(data.prepared.paths.runRoot, task.native_path)
            || nameArgument !== null && args[nameArgument] !== task.task_name
            || entry.request.instruction_file?.path !== ownedPath(data.prepared.paths.runRoot, task.instruction_path)) fail('SCIENCE_CORRECTION_TASK_INVALID');
        }
        if (entry.intent && (entry.intent.action_id !== entry.request.emittedStep.action_id || entry.intent.action !== entry.request.emittedStep.action || !same(entry.intent.arguments, args))) fail('SCIENCE_INTENT_INVALID');
      }
      if (entry.observation) {
        if (!entry.intent || !entry.raw_observation) fail('SCIENCE_OBSERVATION_INVALID');
        validateHostReceiptEvidence(entry.raw_observation, {strict:true});
        for (const update of entry.host_updates ?? []) validateHostReceiptEvidence(update, {strict:true});
        // Replay historical source-envelope rejections with their original comparison;
        // a newly recorded return is validated by the corrected canonical comparison.
        const checked = entry.raw_observation.status === 'outcome_unknown'
          ? {status:'outcome_unknown',action_id:entry.intent.action_id,agent_id:null}
          : ingestObservedRunStep({ packet: entry.request.packet, emittedStep: entry.request.emittedStep, observation: entry.raw_observation, run: { run_id: data.prepared.runControl.run_id }, legacySourceComparison: entry.observation.status === 'blocked' && entry.observation.blocked_reason === 'EMITTED_STEP_PACKET_SCOPE_MISMATCH', now: entry.observation.observed_at });
        if (!same(checked, entry.observation)) fail('SCIENCE_OBSERVATION_INVALID');
      }
      if (entry.instruction_hash_recovery) {
        const { ledgerReceipt } = await checkInstructionHashRecovery(state, entry, task, entry.instruction_hash_recovery);
        const execution = data.executionLedger.find(row => row.action_id === entry.intent.action_id);
        if (execution?.status !== 'observed' || !same(execution.receipt, ledgerReceipt)) fail('SCIENCE_EXECUTION_LEDGER_INVALID');
      }
      if (entry.content_base64) {
        const expected = Buffer.from(entry.content_base64, 'base64'), actual = await readFile(ownedPath(data.prepared.paths.runRoot, task.native_path));
        if (hash(expected) !== entry.content_sha256 || !actual.equals(expected)) fail('SCIENCE_NATIVE_CHANGED');
      }
      if (entry.receipt) {
        const saved = await readOwnedArtifact({ artifactRoot: data.prepared.paths.runRoot, artifactId: task.artifact_id });
        if (!saved || !receiptMatches(saved.receipt, state, task) || !same(saved.receipt, entry.receipt)) fail('SCIENCE_RECEIPT_INVALID');
      }
    }
  }
  if (data.results_resources) {
    const pending=data.results_resources, spec=binding.configured_setup.results_resources, bytes=Buffer.from(pending.manifest_base64 ?? '', 'base64');
    if (hash(bytes)!==pending.manifest_sha256 || pending.manifest_sha256!==pending.resource_manifest?.sha256
      || bytes.length!==pending.resource_manifest?.byte_length || !bytes.equals(await readFile(ownedPath(data.prepared.paths.runRoot,spec.manifest_task.native_path)))) fail('SCIENCE_RESOURCE_MANIFEST_CHANGED');
    validateReadingResources({manifest:JSON.parse(bytes.toString('utf8')),resourcesRoot:ownedPath(data.prepared.paths.runRoot,spec.output_root),sources:data.prepared.scientificInput.sources,figuresDir:spec.figures_dir});
    if (pending.receipt) await checkedResultsResources(state);
  }
}
async function checkedResultsResources(state) {
  const data = state.data, spec = data.prepared.runControl.reading_first_binding.configured_setup.results_resources;
  const task = spec.manifest_task, root = data.prepared.paths.runRoot, saved = await readOwnedArtifact({artifactRoot:root,artifactId:task.artifact_id});
  const entry = data.results_resources;
  if (!saved || !receiptMatches(saved.receipt,state,task) || !same(saved.receipt,entry.receipt)) fail('SCIENCE_RESOURCE_RECEIPT_INVALID');
  const ref = {path:ownedPath(root,task.artifact_path),resources_root:ownedPath(root,spec.output_root),sha256:saved.receipt.sha256,byte_length:saved.receipt.byte_length};
  if (!same(ref,entry.resource_manifest)) fail('SCIENCE_RESOURCE_RECEIPT_INVALID');
  const resources = validateReadingResources({manifest:JSON.parse(saved.bytes.toString('utf8')),resourcesRoot:ref.resources_root,sources:data.prepared.scientificInput.sources,figuresDir:spec.figures_dir});
  return {resource_manifest:ref,receipt:copy(saved.receipt),sources:copy(data.prepared.scientificInput.sources),resources};
}
function envelope(data) { return { schema_version: 'science-controller-state-1.0', data, fingerprint: fingerprintReadingFirst(data) }; }
async function readState(path) {
  const saved = JSON.parse(await readFile(path, 'utf8'));
  if (saved.schema_version !== 'science-controller-state-1.0' || !saved.data || saved.fingerprint !== fingerprintReadingFirst(saved.data) || !Number.isInteger(saved.data.version) || saved.data.version < 1) fail('SCIENCE_STATE_INVALID');
  return saved;
}
async function save(state, initial = false) {
  const data = copy(state.data); data.version += 1;
  const path = state.path, temp = path + '.' + randomUUID() + '.tmp';
  await mkdir(dirname(path), { recursive: true });
  if (!initial) {
    const disk = await readState(path);
    if (disk.data.version !== state.saved.version || !same(disk.data, state.saved)) fail('SCIENCE_STATE_CONFLICT');
  }
  await writeFile(temp, JSON.stringify(envelope(data)) + '\n', { flag: 'wx' });
  if (initial) {
    try { await link(temp, path); }
    catch (error) { if (error.code === 'EEXIST') fail('SCIENCE_STATE_CONFLICT'); throw error; }
    await unlink(temp);
  } else await rename(temp, path);
  state.data = data; state.saved = copy(data);
}
function serial(state, fn) {
  const operation = state.queue.then(async () => {
    if (state.poisoned) fail('SCIENCE_CONTROLLER_RESTORE_REQUIRED');
    try { return await fn(); } catch (error) { if (!same(state.data, state.saved)) state.poisoned = true; throw error; }
  });
  state.queue = operation.catch(() => {});
  return operation;
}
function validateSetup(prepared, tasks, brokerConfig, statePath) {
  const binding = prepared?.runControl?.reading_first_binding, runId = prepared?.runControl?.run_id;
  if (binding?.configured_setup) assertReadingBindingCurrent(binding);
  if (!binding?.configured_setup || binding.profile !== 'reading-first-1.0' || binding.prior_calls !== 6 || !Number.isInteger(binding.max_total_calls) || binding.max_total_calls < binding.max_calls + 6) fail('SCIENCE_BINDING_INVALID');
  if (prepared.scientificInput?.profile !== 'reading-first-1.0' || prepared.scientificInput.identity?.run_id !== runId || !Array.isArray(prepared.scientificInput.sources) || !prepared.scientificInput.sources.length || !same(prepared.scientificInput, { ...prepared.scientificInput, profile: 'reading-first-1.0' }) || fingerprintReadingFirst(prepared.scientificInput) !== binding.input_fingerprint) fail('SCIENCE_INPUT_INVALID');
  if (!Array.isArray(prepared.scientificInput.role_artifacts) || prepared.scientificInput.role_artifacts.length !== roles.length || new Set(prepared.scientificInput.role_artifacts).size !== roles.length) fail('SCIENCE_INPUT_INVALID');
  if (binding.configured_setup.config_fingerprint !== prepared.configurationFingerprint || !same(binding.configured_setup.paths, prepared.paths)) fail('SCIENCE_BINDING_INVALID');
  if (resolve(brokerConfig?.artifact_root ?? '') !== resolve(prepared.paths.runRoot) || brokerConfig.control_actor_id !== binding.controller_actor_id || !Array.isArray(brokerConfig.authorized_bindings) || !Array.isArray(brokerConfig.run_controls) || brokerConfig.run_controls.filter(control => control.run_id === runId && same(control, prepared.runControl)).length !== 1) fail('SCIENCE_BROKER_INVALID');
  const paths = new Set(), ids = new Set();
  for (const role of roles) {
    const task = tasks?.[role];
    if (!task || task.role !== role || !['task_id', 'task_name', 'owner_actor_id', 'artifact_id', 'artifact_path', 'native_path', 'revision'].every(key => typeof task[key] === 'string' && task[key])) fail('SCIENCE_TASK_INVALID');
    if (!prepared.scientificInput.role_artifacts?.includes(task.artifact_id)) fail('SCIENCE_TASK_INVALID');
    for (const path of [task.artifact_path, task.native_path, ...(task.instruction_path ? [task.instruction_path] : [])]) {
      const target = ownedPath(prepared.paths.runRoot, path).normalize('NFC').toLowerCase();
      if (paths.has(target)) fail('SCIENCE_OUTPUT_CONFLICT'); paths.add(target);
    }
    if (ids.has(task.artifact_id)) fail('SCIENCE_OUTPUT_CONFLICT'); ids.add(task.artifact_id);
    if (!brokerConfig.authorized_bindings.some(row => row.run_id === runId && row.actor_id === task.owner_actor_id && row.role === role && row.artifact_path === task.artifact_path && row.revision === task.revision)) fail('SCIENCE_TASK_UNAUTHORIZED');
  }
  for (const task of Object.values(binding.task_bindings ?? {})) {
    for (const path of [task.artifact_path, task.native_path, ...(task.instruction_path ? [task.instruction_path] : [])]) {
      const target = ownedPath(prepared.paths.runRoot, path).normalize('NFC').toLowerCase();
      if (paths.has(target)) fail('SCIENCE_OUTPUT_CONFLICT'); paths.add(target);
    }
    if (ids.has(task.artifact_id)) fail('SCIENCE_OUTPUT_CONFLICT'); ids.add(task.artifact_id);
  }
  {
    const spec = binding.configured_setup.results_resources, task = spec?.manifest_task;
    if (!task || task.role !== 'results' || task.owner_actor_id !== tasks.results.owner_actor_id || !['artifact_id','artifact_path','native_path','revision'].every(key => typeof task[key] === 'string' && task[key]) || ids.has(task.artifact_id)
      || !brokerConfig.authorized_bindings.some(row => row.run_id === runId && row.actor_id === task.owner_actor_id && row.role === task.role && row.artifact_path === task.artifact_path && row.revision === task.revision)) fail('SCIENCE_RESOURCE_TASK_INVALID');
    for (const path of [task.artifact_path,task.native_path]) { const target=ownedPath(prepared.paths.runRoot,path).normalize('NFC').toLowerCase(); if(paths.has(target)) fail('SCIENCE_OUTPUT_CONFLICT'); paths.add(target); }
    ownedPath(prepared.paths.runRoot,spec.output_root);
  }
  const stateTarget = resolve(statePath);
  const stateRelative = relative(resolve(prepared.paths.runRoot), stateTarget);
  if (!stateRelative || stateRelative === '..' || stateRelative.startsWith('..' + sep) || isAbsolute(stateRelative) || stateRelative.split(sep)[0].toLowerCase() === '.phase21-receipts' || paths.has(stateTarget.normalize('NFC').toLowerCase())) fail('SCIENCE_STATE_PATH_INVALID');
}
function makeController(path, data) {
  const controller = Object.freeze({ profile: 'science-controller-1.0' });
  controllers.set(controller, { path: resolve(path), data, saved: copy(data), broker: createOwnedArtifactBroker(data.brokerConfig), queue: Promise.resolve() });
  return controller;
}
export async function createScienceController({ prepared, tasks, payloads = {}, brokerConfig, statePath } = {}) {
  validateSetup(prepared, tasks, brokerConfig, statePath);
  // Same shape the later handoff requires; failing here spends no science call.
  if (typeof prepared.scientificInput.context !== 'string' || !prepared.scientificInput.context.trim()) fail('READING_FIRST_CONTEXT_TEXT_REQUIRED');
  const promptFiles = configuredPromptFiles(prepared);
  const data = { version: 0, prepared: copy(prepared), tasks: copy(tasks), payloads: copy(payloads), brokerConfig: copy(brokerConfig),
    prompt_files: copy(promptFiles), entries: Object.fromEntries(roles.map(role => [role, {}])), executionLedger:[], handoff: null };
  data.executionLedger = await migratedLedger(data);
  for (const artifact of migrationOf(data)?.artifacts ?? []) data.entries[artifact.receipt.role] = { receipt: copy(artifact.receipt) };
  const controller = makeController(statePath, data), state = controllerState(controller);
  await validateCurrent(state); await save(state, true); return controller;
}
export async function restoreScienceController({ statePath, prepared, tasks, payloads = {}, brokerConfig } = {}) {
  const saved = await readState(statePath);
  validateSetup(prepared, tasks, brokerConfig, statePath);
  if (!same(saved.data.prepared, prepared) || !same(saved.data.tasks, tasks) || !same(saved.data.payloads, payloads) || !same(saved.data.brokerConfig, brokerConfig)) fail('SCIENCE_BINDING_CHANGED');
  const controller = makeController(statePath, saved.data), state = controllerState(controller);
  await validateCurrent(state); return controller;
}
function scienceBudget(data) { const b=data.prepared.runControl.reading_first_binding; return {...executionBudgetSummary(data.executionLedger,b.max_total_calls),task_calls_used:scienceCalls(data)}; }
export async function recordScienceComputerControlObservation({controller,observation} = {}) {
  const state=controllerState(controller); return serial(state,async()=>{ await validateCurrent(state);
    validateComputerControlObservations([observation]);
    const rows=state.data.computer_control_observations ?? [], prior=rows.find(row=>row.event_id===observation.event_id);
    if (prior) { if (!same(prior,observation)) fail('SCIENCE_COMPUTER_CONTROL_CONFLICT'); return copy(prior); }
    state.data.computer_control_observations=[...rows,copy(observation)]; await save(state); return copy(observation);
  });
}
export function getScienceComputerControlReport({controller} = {}) { const observations=copy(controllerState(controller).data.computer_control_observations ?? []); return {coverage:observations.at(-1)?.coverage ?? 'unknown',observations}; }
export function getScienceBudgetSummary({controller} = {}) { return copy(scienceBudget(controllerState(controller).data)); }
export function getScienceContinuation({controller,executionId} = {}) { return copy((controllerState(controller).data.executionLedger ?? []).find(row=>row.kind==='continuation' && row.execution_id===executionId) ?? null); }
export function getSciencePendingContinuations({controller} = {}) { return copy((controllerState(controller).data.executionLedger ?? []).filter(row=>row.kind==='continuation' && row.status!=='observed')); }
export async function reserveScienceContinuation({controller,role,executionId,actionId,handle,tool,arguments:args,context} = {}) {
  const state=controllerState(controller); return serial(state,async()=>{ await validateCurrent(state); const data=state.data,b=data.prepared.runControl.reading_first_binding,entry=activeEntry(data,role),task=activeTask(data,role);
    if (!entry?.intent || entry.receipt || entry.observation?.status!=='observed' || !entry.observation?.agent_id || entry.observation.agent_id!==handle) fail('EXECUTION_CONTINUATION_INVALID');
    const remainingScience=roles.filter(key=>unpreparedRole(data,key)).length;
    const remainingReading=3+(b.presentation_mode==='reading-editor'?1:0);
    if (!data.executionLedger.some(row=>row.execution_id===executionId) && data.executionLedger.length+1+remainingScience+remainingReading>b.max_total_calls) fail('SCIENCE_BUDGET_EXHAUSTED');
    const result=reserveExecution(data.executionLedger,{execution_id:executionId,task_id:task.task_id,action_id:actionId,handle,tool,arguments:args,kind:'continuation',...(context === undefined ? {} : {context:copy(context)})},b.max_total_calls); await save(state); return result; });
}
export async function markScienceContinuationDispatched({controller,executionId} = {}) { const s=controllerState(controller); return serial(s,async()=>{ await validateCurrent(s); const row=s.data.executionLedger?.find(x=>x.execution_id===executionId); if (row?.kind!=='continuation' || row.status!=='prepared') fail('EXECUTION_INTENT_INVALID'); const result=markExecutionDispatched(s.data.executionLedger,executionId); await save(s); return result; }); }
export async function recordScienceContinuationReceipt({controller,executionId,receipt} = {}) { const s=controllerState(controller); return serial(s,async()=>{ await validateCurrent(s); if (s.data.executionLedger?.find(row=>row.execution_id===executionId)?.kind!=='continuation') fail('EXECUTION_RECEIPT_INVALID'); const normalized=normalizeHostReceipt(receipt,{strict:true}); const result=recordExecutionReceipt(s.data.executionLedger,executionId,normalized,{strict:true}); await save(s); return result; }); }
export function getScienceState(controller) {
  const state = controllerState(controller), { data, path } = state;
  return copy({ version: data.version, run_id: data.prepared.runControl.run_id, state_path: path,
    reserved_calls: scienceCalls(data) - (migrationOf(data)?.artifacts.length ?? 0), observed_calls: roles.reduce((total, role) => total + (data.entries[role].observation?.status === 'observed' ? 1 : 0) + (data.entries[role].correction?.observation?.status === 'observed' ? 1 : 0), 0),
    accepted_results: roles.filter(role => activeEntry(data, role).receipt).length,
    next_actions: data.handoff?.status === 'transferred' ? [{action:'continue_downstream'}] : roles.every(role => activeEntry(data, role).receipt) ? [{action: scienceCalls(data) > data.prepared.runControl.reading_first_binding.prior_calls ? 'prepare_adopted_reading' : data.handoff ? 'continue_handoff' : 'create_handoff'}] : roles.flatMap(role => { const e = activeEntry(data, role); return e.receipt ? [] : e.observation?.status === 'observed' ? (e.content_base64 ? [{role,action:'accept_result'}] : [{role,action:'wait_or_query_host'},{role,action:'accept_result_if_complete'}]) : e.intent ? [{role,action:'reconcile_host'}] : e.request ? [{role,action:'record_dispatch_intent'}] : dependencies[role].every(dep => activeEntry(data, dep).receipt) ? [{role,action:'prepare_request'}] : []; }),
    roles: Object.fromEntries(roles.map(role => {
      const e = activeEntry(data, role), stopped = stopsNativeRoleAcceptance(e.observation);
      return [role, { status: e.receipt ? 'accepted' : stopped ? 'blocked' : e.observation?.status === 'observed' ? 'observed' : e.intent ? 'outcome_unknown' : e.request ? 'prepared' : 'waiting',
        action_id: e.request?.emittedStep.action_id ?? null, agent_id: e.observation?.agent_id ?? null, receipt: e.receipt ?? null,
        ...(stopped ? { code: e.observation.blocked_reason, model_identity: e.observation.model_identity, observed_model: e.observation.observed_model } : {}) }];
    })),
    handoff: data.handoff ? { status: data.handoff.status, checkpoint_receipt: data.handoff.checkpointReceipt ?? null } : null });
}
function scienceCompactionBoundary(state) {
  const { data } = state;
  const accepted = role => Boolean(activeEntry(data, role).receipt);
  const pending = role => { const entry = activeEntry(data, role); return Boolean(entry.intent && !entry.receipt); };
  const id = accepted('methods') && accepted('results') && !activeEntry(data, 'interpretation').intent ? 'methods-results-accepted'
    : accepted('evidence') && !accepted('methods') && !activeEntry(data, 'methods').intent && !activeEntry(data, 'results').intent ? 'evidence-accepted' : null;
  if (!id) return null;
  return { id, saved: same(state.data, state.saved), running_count: roles.filter(pending).length };
}
/** Build the forced stage reminder from saved state; nothing is recorded. */
export function getScienceCompactionReminder({ controller } = {}) {
  const state = controllerState(controller), data = state.data, binding = data.prepared.runControl.reading_first_binding;
  const boundary = scienceCompactionBoundary(state);
  if (!boundary || !compactionBoundaryEnabled(binding, boundary.id) || !boundary.saved || boundary.running_count !== 0) return null;
  return compactionReminder(boundary.id, { run_id: data.prepared.runControl.run_id, paper_id: data.prepared.scientificInput.identity.paper_id,
    run_root: data.prepared.paths.runRoot, checkpoint_path: state.path, binding_source: state.path + '#data.prepared.runControl.reading_first_binding',
    binding, calls_used: scienceCalls(data), budget_summary: scienceBudget(data), sources: data.prepared.scientificInput.sources,
    accepted_artifacts: roles.filter(role => activeEntry(data, role).receipt).map(role => {
      const receipt = activeEntry(data, role).receipt;
      return { role, path: resolve(migratedRole(data, role)?.artifact_root ?? data.prepared.paths.runRoot, receipt.path), sha256: receipt.sha256 };
    }) });
}
/** Retrieve the immutable original action and actual observation history for host reconciliation. */
export function getScienceRequest({ controller, role } = {}) {
  const data = controllerState(controller).data, entry = activeEntry(data, role);
  if (!entry?.request) fail('SCIENCE_REQUEST_UNAVAILABLE');
  const original = data.entries[role];
  return copy({ request: entry.request, intent: entry.intent ?? null, observations: entry.observations ?? [], host_updates: entry.host_updates ?? [],
    ...(entry.instruction_hash_recovery ? { instruction_hash_recovery: entry.instruction_hash_recovery } : {}),
    ...(original.correction ? { original: { request: original.request, intent: original.intent ?? null, observations: original.observations ?? [], host_updates: original.host_updates ?? [] } } : {}) });
}
/** Register one explicitly authorized correction before its instruction or native output is written. */
export async function prepareScienceCorrection({ controller, role, task, authorizationId, maxScienceCalls, maxTotalCalls } = {}) {
  const state = controllerState(controller);
  return serial(state, async () => {
    await validateCurrent(state);
    if (!roles.includes(role) || migratedRole(state.data, role) || roles.some(key => state.data.entries[key].correction)) fail('SCIENCE_CORRECTION_UNAVAILABLE');
    const correction = { task: copy(task), authorization: { authorizationId, maxScienceCalls, maxTotalCalls } };
    validateCorrection(state.data, state.path, role, correction);
    if (scienceCalls(state.data) !== 6) fail('SCIENCE_CORRECTION_UNAVAILABLE');
    for (const p of [task.native_path, task.instruction_path]) {
      try { await lstat(ownedPath(state.data.prepared.paths.runRoot, p)); fail('SCIENCE_CORRECTION_TASK_INVALID'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    state.data.entries[role].correction = correction;
    await save(state);
    return copy({ role, task, authorization: correction.authorization });
  });
}
export async function prepareScienceRequests({ controller } = {}) {
  const state = controllerState(controller);
  return serial(state, async () => {
    await validateCurrent(state);
    const selected = roles.filter(role => unpreparedRole(state.data, role) && dependencies[role].every(dep => activeEntry(state.data, dep).receipt));
    const { data } = state;
    if (usesKnowledgeCatalog(data) && selected.some(role => catalogRoles.has(role)) && !data.knowledge_catalog) {
      data.knowledge_catalog = await prepareReadingKnowledgeCatalog({ runRoot: data.prepared.paths.runRoot, runId: data.prepared.runControl.run_id,
        vaultRoot: data.prepared.runControl.reading_first_binding.configured_setup.knowledge_registry.vault_root });
    }
    for (const role of selected) await assertRegistryInput(state.data, role);
    if (selected.length) { const b=state.data.prepared.runControl.reading_first_binding; if (state.data.executionLedger.length+roles.filter(role=>unpreparedRole(state.data,role)).length+3+(b.presentation_mode==='reading-editor'?1:0)>b.max_total_calls) fail('SCIENCE_BUDGET_EXHAUSTED'); }
    if (selected.length) {
      for (const role of selected) {
        const upstream = {};
        for (const dep of dependencies[role]) {
          const record = await scienceArtifact(state.data, dep);
          const inherited = migratedRole(state.data, dep);
          upstream[dep] = { receipt: record.receipt, content: JSON.parse(record.bytes.toString('utf8')), ...(inherited ? { artifact_root: inherited.artifact_root } : {}) };
        }
        let resourcePayload = {};
        {
          const root=state.data.prepared.paths.runRoot, spec=state.data.prepared.runControl.reading_first_binding.configured_setup.results_resources;
          if (role === 'results') {
            const output=ownedPath(root,spec.output_root); await mkdir(output,{recursive:true});
            resourcePayload={results_resources:{resources_root:output,native_manifest_path:ownedPath(root,spec.manifest_task.native_path),owned_manifest_path:ownedPath(root,spec.manifest_task.artifact_path),sources:copy(state.data.prepared.scientificInput.sources),
              ...(typeof spec.python === 'string' ? {python:spec.python} : {}),...(typeof spec.figures_dir === 'string' ? {figures_dir:spec.figures_dir} : {})}};
          } else if (role === 'integration') resourcePayload={results_resources:await checkedResultsResources(state)};
        }
        if (role === 'results' && supportsRevisionSubmission(state.data.prepared.runControl.reading_first_binding.configured_setup.revision_submission_profile)) {
          resourcePayload.result_module_inventory = evidenceResultInventory(upstream.evidence.content, state.data.prepared.scientificInput.sources);
        }
        const catalog = usesKnowledgeCatalog(data) && catalogRoles.has(role) ? data.knowledge_catalog : null;
        const request = createConfiguredScienceRequest({ prepared: state.data.prepared, role, task: activeTask(state.data, role), dispatchContext: state.broker.dispatchContext, payload: { ...(state.data.payloads[role] ?? {}),
          ...(catalog ? { committed_knowledge_registry: catalog.reference.path, knowledge_catalog: catalog } : {}),
          upstream, ...resourcePayload } });
        reserveExecution(state.data.executionLedger,{execution_id:request.emittedStep.action_id,task_id:activeTask(state.data,role).task_id,action_id:request.emittedStep.action_id,handle:null,tool:request.emittedStep.action,arguments:request.emittedStep.arguments,kind:'initial'},state.data.prepared.runControl.reading_first_binding.max_total_calls);
        activeEntry(state.data, role).request = copy(request);
      }
      await save(state);
    }
    return roles.filter(role => activeEntry(state.data, role).request && !activeEntry(state.data, role).intent)
      .map(role => ({ role, request: copy(activeEntry(state.data, role).request) }));
  });
}
export async function recordScienceDispatchIntent({ controller, role } = {}) {
  const state = controllerState(controller);
  return serial(state, async () => {
    await validateCurrent(state);
    const entry = activeEntry(state.data, role);
    if (!entry?.request || entry.intent) fail('SCIENCE_DISPATCH_UNAVAILABLE');
    await assertRegistryInput(state.data, role);
    const maxScienceCalls = roles.map(key => state.data.entries[key].correction?.authorization.maxScienceCalls).find(Boolean) ?? 6;
    if (scienceCalls(state.data) >= maxScienceCalls) fail('SCIENCE_BUDGET_EXHAUSTED');
    const args = getConfiguredReadingDispatchArguments({ prepared: state.data.prepared, request: entry.request });
    markExecutionDispatched(state.data.executionLedger,entry.request.emittedStep.action_id);
    entry.intent = { action_id: entry.request.emittedStep.action_id, action: entry.request.emittedStep.action, arguments: args, recorded_at: new Date().toISOString() };
    await save(state); return copy(entry.intent);
  });
}
export async function recordScienceHostObservation({ controller, role, observation } = {}) {
  const state = controllerState(controller);
  return serial(state, async () => {
    await validateCurrent(state);
    const entry = activeEntry(state.data, role);
    if (!entry?.intent) fail('SCIENCE_OBSERVATION_UNAVAILABLE');
    observation = normalizeHostReceipt(observation, {strict:true});
    if (observation?.kind === 'host_update') {
      if (entry.observation?.status !== 'observed' || observation.action_id !== entry.intent.action_id || observation.agent_id !== entry.observation.agent_id || typeof observation.raw_result_text !== 'string' || !observation.tool_call || typeof observation.tool_call.name !== 'string' || !observation.tool_call.arguments || typeof observation.tool_call.arguments !== 'object') fail('SCIENCE_HOST_UPDATE_INVALID');
      const previous = (entry.host_updates ?? []).find(update => observation.host_event_id
        ? update.host_event_id === observation.host_event_id : !update.host_event_id && same(update, observation));
      if (previous) {
        if (!same(previous, observation)) fail('SCIENCE_HOST_EVENT_CONFLICT');
        return copy(previous);
      }
      if (entry.receipt) fail('SCIENCE_OBSERVATION_UNAVAILABLE');
      const update = copy(observation); (entry.host_updates ??= []).push(update); await save(state); return update;
    }
    if ((entry.observation?.status === 'observed' || stopsNativeRoleAcceptance(entry.observation)) && same(entry.raw_observation, observation)) return copy(entry.observation);
    if (entry.observation?.status === 'observed' || stopsNativeRoleAcceptance(entry.observation) || entry.instruction_hash_recovery) fail('SCIENCE_HOST_EVENT_CONFLICT');
    if (entry.receipt) fail('SCIENCE_OBSERVATION_UNAVAILABLE');
    const request = entry.request;
    if (observation.status === 'outcome_unknown') {
      const checked = {status:'outcome_unknown',action_id:entry.intent.action_id,agent_id:null};
      recordExecutionReceipt(state.data.executionLedger,request.emittedStep.action_id,observation,{strict:true});
      entry.raw_observation=copy(observation); entry.observation=checked;
      (entry.observations ??= []).push({raw:copy(observation),validated:copy(checked)});
      await save(state); return copy(checked);
    }
    const checked = ingestObservedRunStep({ packet: request.packet, emittedStep: request.emittedStep, observation, run: { run_id: state.data.prepared.runControl.run_id } });
    if (entry.raw_observation && same(entry.raw_observation, observation) && same(entry.observation, checked)) {
      if (checked.status !== 'observed') fail('SCIENCE_OBSERVATION_INVALID');
      return copy(checked);
    }
    if (entry.observation?.agent_id && checked.agent_id && entry.observation.agent_id !== checked.agent_id) fail('SCIENCE_HOST_HANDLE_MISMATCH');
    const stopped = stopsNativeRoleAcceptance(checked);
    if (checked.status === 'observed' || stopped) recordExecutionReceipt(state.data.executionLedger,request.emittedStep.action_id,observation,{strict:true});
    entry.raw_observation = copy(observation); entry.observation = copy(checked);
    (entry.observations ??= []).push({ raw: copy(observation), validated: copy(checked) });
    await save(state);
    if (checked.status !== 'observed' && !stopped) fail('SCIENCE_OBSERVATION_INVALID');
    return copy(checked);
  });
}
export async function acceptScienceResult({ controller, role, instructionHashRecovery } = {}) {
  const state = controllerState(controller);
  return serial(state, async () => {
    await validateCurrent(state);
    const entry = activeEntry(state.data, role), task = activeTask(state.data, role), root = state.data.prepared.paths.runRoot;
    if (stopsNativeRoleAcceptance(entry?.observation)) fail(entry.observation.blocked_reason);
    if (!entry?.intent || entry.observation?.status !== 'observed' && !entry.instruction_hash_recovery && instructionHashRecovery === undefined) fail('SCIENCE_RESULT_UNAVAILABLE');
    if (entry.instruction_hash_recovery && instructionHashRecovery !== undefined && !same(entry.instruction_hash_recovery, instructionHashRecovery)) fail('SCIENCE_INSTRUCTION_HASH_RECOVERY_CONFLICT');
    // Keep the rejected spawn observation intact. The separate proof can recover only its owned result.
    const recovered = instructionHashRecovery !== undefined && !entry.instruction_hash_recovery
      ? await checkInstructionHashRecovery(state, entry, task, instructionHashRecovery) : null;
    if (entry.receipt) return copy(entry.receipt);
    const { scientificInput, runControl } = state.data.prepared;
    const setup = runControl.reading_first_binding.configured_setup;
    const sourceLanguage = sourceOnlyLanguage(runControl.reading_first_binding);
    const checkModules = isContentCompleteReadingProfile(setup.instruction_profile)
      && ['results', 'interpretation', 'integration'].includes(role);
    const checkEvidence = role === 'evidence' && supportsRevisionSubmission(setup.revision_submission_profile);
    let nativeResult = recovered?.bytes;
    if (sourceLanguage || role === 'results' || role === 'integration' || checkModules || checkEvidence) {
      nativeResult ??= await readFile(ownedPath(root, task.native_path));
      const value = JSON.parse(nativeResult.toString('utf8'));
      assertSourceOnlyContent(value, sourceLanguage);
      if (checkEvidence) {
        assertEvidenceAbstract(value, scientificInput.sources);
        evidenceResultInventory(value, scientificInput.sources);
      }
      if (checkModules) {
        const upstream = await acceptedResultModuleInputs(state.data, role);
        assertResultModules(value, scientificInput.sources, { role, upstream });
        if (role === 'results' && supportsRevisionSubmission(setup.revision_submission_profile)) {
          const inventory = evidenceResultInventory(upstream.evidence, scientificInput.sources);
          assertEvidenceResultCoverage(value, inventory);
          await assertResultWorkspaceCurrent({ runRoot: root, taskID: task.task_id, actionID: entry.intent.action_id, inventory }, value);
        }
      }
      if (role === 'results') {
        const spec=setup.results_resources, mt=spec.manifest_task;
        const native=ownedPath(root,mt.native_path), stat=await lstat(native);
        if (!stat.isFile() || stat.isSymbolicLink() || await realpath(native) !== native) fail('SCIENCE_RESOURCE_MANIFEST_INVALID');
        const bytes=await readFile(native), ref={path:ownedPath(root,mt.artifact_path),resources_root:ownedPath(root,spec.output_root),sha256:hash(bytes),byte_length:bytes.length};
        if (!same(value.resource_manifest,ref)) fail('SCIENCE_RESOURCE_MANIFEST_INVALID');
        const manifest = JSON.parse(bytes.toString('utf8'));
        assertSourceOnlyContent(manifest, sourceLanguage);
        validateReadingResources({manifest,resourcesRoot:ref.resources_root,sources:scientificInput.sources,figuresDir:spec.figures_dir});
        const pending={resource_manifest:ref,manifest_base64:bytes.toString('base64'),manifest_sha256:hash(bytes)};
        if (state.data.results_resources) {
          const {receipt:ignored,...saved}=state.data.results_resources;
          if (!same(saved,pending)) fail('SCIENCE_RESOURCE_MANIFEST_CHANGED');
        } else {
          entry.content_base64=nativeResult.toString('base64'); entry.content_sha256=hash(nativeResult);
          state.data.results_resources=pending; await save(state);
        }
        let existing=await readOwnedArtifact({artifactRoot:root,artifactId:mt.artifact_id});
        if (!existing) {
          const issue=()=>state.broker.issueCapability({runId:state.data.prepared.runControl.run_id,actorId:mt.owner_actor_id,role:mt.role,artifactPath:mt.artifact_path,revision:mt.revision});
          const artifact={artifact_id:mt.artifact_id,path:mt.artifact_path,content:bytes};
          let receipt;
          try { receipt=await commitOwnedArtifact({artifactRoot:root,dispatchContext:state.broker.dispatchContext,capability:issue(),artifact,expectedRevision:mt.revision}); }
          catch (error) {
            if (error.code!=='ARTIFACT_ALREADY_EXISTS') throw error;
            receipt=await repairOwnedArtifactReceipt({artifactRoot:root,dispatchContext:state.broker.dispatchContext,capability:issue(),artifact,expectedRevision:mt.revision,statePath:state.path,role:'results-resources'});
          }
          existing={receipt,bytes};
        }
        if (!receiptMatches(existing.receipt,state,mt) || !existing.bytes.equals(bytes)) fail('SCIENCE_RESOURCE_RECEIPT_INVALID');
        state.data.results_resources={...pending,receipt:copy(existing.receipt)}; await save(state);
      } else if (role === 'integration') {
        const handoff=await checkedResultsResources(state), visuals=value.presentation?.visuals ?? value.visual_resources;
        if (!same(value.visual_handoff?.resource_manifest,handoff.resource_manifest) || !Array.isArray(visuals)
          || visuals.some(visual=>!handoff.resources.some(row=>row.id===visual.id && row.path===visual.path && row.source_id===visual.source_id && same(row.locator,visual.locator)))) fail('SCIENCE_RESOURCE_HANDOFF_INVALID');
        // Check the research map here so a malformed map returns to the Integrator instead of failing at final render.
        if (isMethodsFirstReadingProfile(setup.instruction_profile)) {
          assertMethodsFirstScience(value, scientificInput.sources, { sourceLanguage });
          if (sourceLanguage) readingPresentationSourceText(value.presentation, sourceLanguage);
          if (usesKnowledgeCatalog(state.data)) {
            const catalog = await readReadingKnowledgeCatalog({ runRoot: state.data.prepared.paths.runRoot,
              runId: runControl.run_id, descriptor: state.data.knowledge_catalog });
            validateReadingScienceKnowledgeHandoff({ handoff: value.knowledge_handoff, presentation: value.presentation, catalog });
          }
        } else if (value.presentation?.map != null) {
          const sectionIds=Array.isArray(value.presentation.sections) ? new Set(value.presentation.sections.map(section=>section?.id)) : undefined;
          try { normalizeReadingFirstMap(value.presentation.map,sectionIds); } catch (cause) { throw Object.assign(new Error('SCIENCE_CONTENT_INVALID'),{code:'SCIENCE_CONTENT_INVALID',details:{field:'presentation.map',cause:cause.code ?? cause.message}}); }
        }
      }
    }
    if (!entry.content_base64) {
      const bytes = nativeResult ?? await readFile(ownedPath(root, task.native_path));
      const parsed = JSON.parse(bytes.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.keys(parsed).length) fail('SCIENCE_CONTENT_INVALID');
      entry.content_base64 = bytes.toString('base64'); entry.content_sha256 = hash(bytes);
      if (!recovered) await save(state);
    }
    if (recovered) {
      if (entry.content_sha256 !== hash(recovered.bytes)) fail('SCIENCE_CONTENT_INVALID');
      recordExecutionReceipt(state.data.executionLedger, entry.intent.action_id, recovered.ledgerReceipt, { strict: true });
      entry.instruction_hash_recovery = copy(instructionHashRecovery);
      await save(state);
    }
    const bytes = Buffer.from(entry.content_base64, 'base64');
    if (hash(bytes) !== entry.content_sha256) fail('SCIENCE_CONTENT_INVALID');
    let existing = await readOwnedArtifact({ artifactRoot: root, artifactId: task.artifact_id });
    if (existing) {
      if (!receiptMatches(existing.receipt, state, task) || !existing.bytes.equals(bytes)) fail('SCIENCE_RECEIPT_INVALID');
    } else {
      const capability = state.broker.issueCapability({ runId: state.data.prepared.runControl.run_id, actorId: task.owner_actor_id, role, artifactPath: task.artifact_path, revision: task.revision });
      const artifact = { artifact_id: task.artifact_id, path: task.artifact_path, content: bytes };
      let receipt;
      try { receipt = await commitOwnedArtifact({ artifactRoot: root, dispatchContext: state.broker.dispatchContext, capability, artifact, expectedRevision: task.revision }); }
      catch (error) {
        if (error.code !== 'ARTIFACT_ALREADY_EXISTS') throw error;
        const recovery = state.broker.issueCapability({ runId: state.data.prepared.runControl.run_id, actorId: task.owner_actor_id, role, artifactPath: task.artifact_path, revision: task.revision });
        receipt = await repairOwnedArtifactReceipt({ artifactRoot: root, dispatchContext: state.broker.dispatchContext, capability: recovery, artifact, expectedRevision: task.revision, statePath: state.path, role });
      }
      existing = { receipt, bytes };
    }
    activeEntry(state.data, role).receipt = copy(existing.receipt); await save(state); return copy(existing.receipt);
  });
}
/** Freeze the first downstream request and owned checkpoint before science is transferred. */
export async function createScienceHandoff({ controller, checkpointTask } = {}) {
  const state = controllerState(controller);
  return serial(state, async () => {
    await validateCurrent(state);
    if (scienceCalls(state.data) > state.data.prepared.runControl.reading_first_binding.prior_calls) fail('SCIENCE_READING_BUDGET_REBIND_REQUIRED');
    if (roles.some(role => !state.data.entries[role].receipt)) fail('SCIENCE_HANDOFF_INCOMPLETE');
    const binding = state.data.prepared.runControl.reading_first_binding, runId = state.data.prepared.runControl.run_id, root = state.data.prepared.paths.runRoot;
    if (!checkpointTask || checkpointTask.role !== 'control' || checkpointTask.owner_actor_id !== binding.controller_actor_id
      || !['artifact_id','artifact_path','revision'].every(key => typeof checkpointTask[key] === 'string' && checkpointTask[key])
      || !state.data.brokerConfig.authorized_bindings.some(row => row.run_id === runId && row.actor_id === checkpointTask.owner_actor_id && row.role === 'control' && row.artifact_path === checkpointTask.artifact_path && row.revision === checkpointTask.revision)) fail('SCIENCE_CHECKPOINT_UNAUTHORIZED');
    const checkpointPath = ownedPath(root, checkpointTask.artifact_path);
    const occupied = [state.path, ...Object.values(state.data.tasks).flatMap(task => [task.artifact_path,task.native_path,...(task.instruction_path ? [task.instruction_path] : [])].map(path => ownedPath(root,path))),
      ...Object.values(binding.task_bindings).flatMap(task => [task.artifact_path,task.native_path,...(task.instruction_path ? [task.instruction_path] : [])].map(path => ownedPath(root,path)))];
    if (occupied.some(path => path.normalize('NFC').toLowerCase() === checkpointPath.normalize('NFC').toLowerCase())
      || roles.some(role => state.data.tasks[role].artifact_id === checkpointTask.artifact_id)
      || Object.values(binding.task_bindings).some(task => task.artifact_id === checkpointTask.artifact_id)) fail('SCIENCE_OUTPUT_CONFLICT');
    if (state.data.handoff && !same(state.data.handoff.checkpointTask, checkpointTask)) fail('SCIENCE_CHECKPOINT_CHANGED');
    const runControl = { runId, artifactRoot: root, dispatchContext: state.broker.dispatchContext };
    const handoff = await buildReadingFirstHandoff({ run: { run_id: runId }, dispatchContext: state.broker.dispatchContext, artifactRoot: root, scientificInput: state.data.prepared.scientificInput });
    const visualHandoff = await checkedResultsResources(state);
    if (state.data.handoff?.status === 'transferred') {
      const saved = await readOwnedArtifact({ artifactRoot: root, artifactId: checkpointTask.artifact_id });
      if (!saved || !receiptMatches(saved.receipt, state, checkpointTask) || !same(saved.receipt, state.data.handoff.checkpointReceipt) || !saved.bytes.equals(Buffer.from(JSON.stringify(state.data.handoff.snapshot)))) fail('SCIENCE_CHECKPOINT_INVALID');
      return { status: 'transferred', handoff, checkpointReceipt: copy(saved.receipt), runControl, broker: state.broker, ...(visualHandoff ? {visual_handoff:visualHandoff} : {}) };
    }
    if (!state.data.handoff) {
      state.data.handoff = { status: 'request_preparing', checkpointTask: copy(checkpointTask), instructionToken: randomUUID() };
      await save(state);
    }
    if (!state.data.handoff.snapshot) {
      const initial = createReadingFirstRequests({ handoff, runControl, reuseInitialInstruction: true, initialInstructionToken: state.data.handoff.instructionToken, executionLedger:state.data.executionLedger });
      if (!initial.ok) fail(initial.errors[0]?.code ?? 'SCIENCE_HANDOFF_FAILED');
      const snapshot = snapshotReadingFirstRuntime(initial.controller);
      state.data.handoff = { ...state.data.handoff, status: 'checkpoint_pending', snapshot: copy(snapshot) };
      await save(state);
    }
    let entry = state.data.handoff, bytes = Buffer.from(JSON.stringify(entry.snapshot));
    let existing = await readOwnedArtifact({ artifactRoot: root, artifactId: checkpointTask.artifact_id });
    if (existing) {
      if (!receiptMatches(existing.receipt, state, checkpointTask) || !existing.bytes.equals(bytes)) fail('SCIENCE_CHECKPOINT_INVALID');
    } else {
      const issue = () => state.broker.issueCapability({ runId, actorId: checkpointTask.owner_actor_id, role: 'control', artifactPath: checkpointTask.artifact_path, revision: checkpointTask.revision });
      const artifact = { artifact_id: checkpointTask.artifact_id, path: checkpointTask.artifact_path, content: bytes };
      let receipt;
      try { receipt = await commitOwnedArtifact({ artifactRoot: root, dispatchContext: state.broker.dispatchContext, capability: issue(), artifact, expectedRevision: checkpointTask.revision }); }
      catch (error) {
        if (error.code !== 'ARTIFACT_ALREADY_EXISTS') throw error;
        receipt = await repairOwnedArtifactReceipt({ artifactRoot: root, dispatchContext: state.broker.dispatchContext, capability: issue(), artifact, expectedRevision: checkpointTask.revision, statePath: state.path, role: 'checkpoint' });
      }
      existing = { receipt, bytes };
    }
    const restored = await restoreReadingFirstRuntime({ handoff, runControl, checkpointReceipt: existing.receipt });
    if (!restored.ok) fail(restored.errors[0]?.code ?? 'SCIENCE_CHECKPOINT_INVALID');
    if (entry.status !== 'transferred') {
      state.data.handoff.checkpointReceipt = copy(existing.receipt); state.data.handoff.status = 'transferred'; await save(state);
    }
    return { status: 'transferred', handoff, controller: restored.controller, requests: restored.requests, checkpointReceipt: copy(existing.receipt), runControl, broker: state.broker, ...(visualHandoff ? {visual_handoff:visualHandoff} : {}) };
  });
}
