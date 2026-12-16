import { lstat, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { loadApaConfig } from '../lib/apa-config.mjs';
import { isSupportedConfiguredReadingProfile } from '../lib/reading-profiles.mjs';
import { readBatchCheckpoint, readBatchJson } from './reading-batch-summary.mjs';
import { inspectBilingualPublicationRecovery } from './phase22-publication.mjs';
import { readReadingRuntimeSnapshotReference } from './reading-runtime-snapshot.mjs';

const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
const digest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const hashes = value => ({ review_hash: value?.review_hash, output_inventory_hash: value?.output_inventory_hash });
const fail = (code, details) => { throw Object.assign(new Error(code), { code, details }); };
const inside = (root, path) => {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) return false;
  const suffix = relative(root, path);
  return suffix !== '' && suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix);
};
const referenceRoot = root => join(root, '.runtime', 'apa-code-refs');

async function directory(path) {
  try {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(path) !== path) {
      fail('RF_QUEUE_DISCOVERY_PATH_INVALID', { path });
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function entries(path) {
  return await directory(path) ? readdir(path, { withFileTypes: true }) : [];
}

function resultError(error) {
  return { code: error.code ?? error.message, ...(error.details ? { details: error.details } : {}) };
}

/** Return a location list. Binding and approval evidence are checked independently of filenames. */
export async function locateReadingFirstPublicationRuns({ root, runs, batchId, all }) {
  const selected = [runs !== undefined, batchId !== undefined, all === true].filter(Boolean);
  if (selected.length !== 1 || all !== undefined && typeof all !== 'boolean') fail('RF_QUEUE_SELECTION_INVALID');
  if (batchId !== undefined) {
    if (!identifier(batchId)) fail('READING_BATCH_ID_INVALID', { batch_id: batchId });
    const path = join(root, '.runtime', 'apa-reading-batches', batchId + '.json');
    const record = await readBatchJson(path);
    if (record?.schema_version !== 'reading-batch-1.0' || record.vault_root !== root
      || record.batch_id !== batchId || !inside(root, record.runs_root) || !Array.isArray(record.papers)
      || record.papers.some(row => !identifier(row?.run_id) || row.run_root !== join(record.runs_root, row.run_id))
      || new Set(record.papers.map(row => row.run_id)).size !== record.papers.length) {
      fail('READING_BATCH_RECORD_INVALID', { batch_id: batchId, path });
    }
    return { selection: { type: 'batch', batch_id: batchId }, locations: record.papers.map(row => ({
      run: row.run_id, paths: [row.run_root], batch_state: row.status, batch_error: row.error, intake_profile: record.intake_profile,
    })) };
  }
  if (runs !== undefined && (!Array.isArray(runs) || !runs.length || runs.some(id => !identifier(id))
    || new Set(runs).size !== runs.length)) fail('RF_QUEUE_SELECTION_INVALID');
  const defaultRoot = join(root, 'Eval', 'apa-v3', 'runs');
  let configured, configuration_error;
  try { configured = loadApaConfig({ repoRoot: root }).config.paths?.runs; }
  catch (error) { configuration_error = resultError(error); }
  const searchRoots = [...new Set([defaultRoot, configured && resolve(root, configured)].filter(path => inside(root, path)))];
  const runIds = new Set(runs);
  if (all) {
    for (const path of searchRoots) for (const entry of await entries(path)) {
      if ((entry.isDirectory() || entry.isSymbolicLink()) && identifier(entry.name)) runIds.add(entry.name);
    }
    for (const entry of await entries(referenceRoot(root))) {
      if (!entry.isDirectory() && entry.name.endsWith('.json') && identifier(entry.name.slice(0, -5))) {
        runIds.add(entry.name.slice(0, -5));
      }
    }
  }
  const locations = [];
  for (const run of all ? [...runIds].sort() : runIds) {
    try {
      const paths = new Set(), reference = readReadingRuntimeSnapshotReference({ repoRoot: root, runId: run });
      if (reference) {
        if (!inside(root, reference.run_root) || join(dirname(reference.run_root), run) !== reference.run_root) {
          fail('RF_QUEUE_DISCOVERY_PATH_INVALID', { run, path: reference.run_root });
        }
        paths.add(reference.run_root);
      }
      for (const parent of searchRoots) {
        const path = join(parent, run);
        if (await directory(path)) paths.add(path);
      }
      locations.push({ run, paths: [...paths] });
    } catch (error) {
      locations.push({ run, paths: [], location_error: resultError(error) });
    }
  }
  return { selection: all ? { type: 'all' } : { type: 'runs', runs: [...runIds] }, locations, configuration_error };
}

async function inspectUnfinishedPublication(root, run) {
  const pointerPath = join(root, '.apa-v3', 'phase22', 'runs', run, 'CURRENT.json');
  const pointer = await readBatchJson(pointerPath);
  if (!pointer) return null;
  const folder = join(root, 'Eval', 'apa-v3', 'runs', run, 'publication');
  const approval = pointer.authority?.approval_record?.path;
  if (pointer.schema_version !== 'phase22-publication-registration-1.0' || pointer.run_id !== run
    || pointer.vault_root !== root || !inside(folder, approval)) {
    return { status: 'recovery_required', error: { code: 'RF_QUEUE_DISCOVERY_REGISTRATION_INVALID', details: { path: pointerPath } } };
  }
  const registration = await readBatchJson(join(dirname(approval), 'REGISTRATION.json'));
  if (registration?.run !== run || !identifier(registration.transaction_id) || !registration.trust_anchor) {
    return { status: 'recovery_required', error: { code: 'RF_QUEUE_DISCOVERY_REGISTRATION_INCOMPLETE', details: { path: pointerPath } } };
  }
  const transaction = await inspectBilingualPublicationRecovery({ vaultRoot: root, run, transactionId: registration.transaction_id,
    trustAnchor: registration.trust_anchor, approvalRecord: approval });
  return transaction.status === 'rolled_back' ? null : { status: 'recovery_required',
    transaction_id: transaction.transaction_id, generation: transaction.generation, transaction_status: transaction.status };
}

async function publicationEvidence(root, run, expected, active, evidenceMode) {
  const folder = join(root, 'Eval', 'apa-v3', 'runs', run, 'publication');
  const verificationPath = join(folder, 'VERIFICATION.json');
  const verified = await readBatchJson(verificationPath);
  if (!verified) return null;
  const transaction = verified.transaction_id;
  const approval = verified.approval_record;
  if (!identifier(transaction) || !identifier(verified.generation) || verified.ok !== true || verified.status !== 'passed'
    || verified.evidence_mode !== evidenceMode || !digest(verified.hashes?.review_hash)
    || !digest(verified.hashes?.output_inventory_hash) || !inside(folder, approval) || !Array.isArray(verified.verified_files)
    || !verified.verified_files.length || verified.verified_files.some(file => !digest(file?.sha256)
      || typeof file.path !== 'string' || !Number.isSafeInteger(file.byte_length) || file.byte_length < 0)
    || expected && (expected.transaction_id !== transaction || expected.generation !== verified.generation
      || !same(expected.hashes, verified.hashes))) fail('RF_QUEUE_DISCOVERY_VERIFICATION_INVALID', { run, path: verificationPath });
  const approvalRow = await readBatchJson(approval);
  const registrationPath = join(dirname(approval), 'REGISTRATION.json');
  const registration = await readBatchJson(registrationPath);
  if (approvalRow?.run_id !== run || approvalRow.vault_root !== root || approvalRow.review_hash !== verified.hashes.review_hash
    || approvalRow.output_inventory_hash !== verified.hashes.output_inventory_hash || registration?.run !== run
    || registration.transaction_id !== transaction || !same(hashes(registration.hashes), verified.hashes)) {
    fail('RF_QUEUE_DISCOVERY_VERIFICATION_INVALID', { run, path: registrationPath });
  }
  const journal = await inspectBilingualPublicationRecovery({ vaultRoot: root, run, transactionId: transaction,
    trustAnchor: registration.trust_anchor, requireJournal: true, approvalRecord: approval,
    maintenanceWindowRecord: verified.maintenance_window_record });
  if (journal.status !== 'committed' || journal.generation !== verified.generation
    || !same(hashes(journal.hashes), verified.hashes)) fail('RF_QUEUE_DISCOVERY_VERIFICATION_INVALID', { run, path: verificationPath });
  return { status: 'published', paper_id: active?.paper_id, registered_current: Boolean(active), transaction_id: transaction,
    generation: verified.generation, verification_path: verificationPath, unresolved_minor_issues: verified.unresolved_minor_issues ?? [] };
}

/** Inspect only the metadata needed to select candidates. The frozen session still has the final say. */
export async function inspectReadingFirstPublicationRun({ root, location, queue, registered, evidenceMode, testCapture = false }) {
  const { run, paths, location_error, batch_state, batch_error } = location;
  const active = registered?.generation.papers.find(row => row.run_id === run);
  const index = queue.entries.findIndex(row => row.run === run);
  const queued = queue.entries[index];
  const result = (status, extra = {}) => ({ run, status, ...extra });
  try {
    if (queued && queued.status !== 'published') {
      return result(queued.attempt ? 'recovery_required' : queued.status, { position: index + 1,
        authorization_id: queued.authorization_id, ...(queued.error ? { error: queued.error } : {}) });
    }
    const verified = await publicationEvidence(root, run, queued?.result, active, evidenceMode);
    if (verified) return result('published', verified);
    if (active || queued?.status === 'published') return result('recovery_required', {
      error: { code: 'RF_QUEUE_DISCOVERY_VERIFICATION_MISSING' },
    });
    const unfinished = await inspectUnfinishedPublication(root, run);
    if (unfinished) return result('recovery_required', unfinished);
    if (location_error) return result('unavailable', { error: location_error });
    if (batch_state !== undefined && batch_state !== 'prepared') return result('not_ready', {
      run_root: paths[0], batch_status: batch_state, ...(batch_error ? { error: batch_error } : {}),
    });
    if (paths.length !== 1 || !await directory(paths[0])) return result(paths.length > 1 ? 'conflict' : 'unavailable', {
      error: { code: paths.length > 1 ? 'RF_QUEUE_DISCOVERY_MULTIPLE_RUN_ROOTS' : 'RF_QUEUE_DISCOVERY_RUN_MISSING',
        details: { paths } },
    });
    const runRoot = paths[0];
    const terminal = await readBatchJson(join(runRoot, 'runtime-terminal.json'), 8192);
    if (terminal) {
      if (terminal.profile !== 'reading-runtime-cleanup-1.0' || terminal.run_id !== run) {
        fail('READING_RUNTIME_TERMINAL_INVALID', { run });
      }
      return result(terminal.status === 'published' ? 'recovery_required' : 'excluded', {
        run_root: runRoot, terminal_status: terminal.status,
      });
    }
    if (testCapture) return result('candidate', { run_root: runRoot });
    const checkpoint = await readBatchCheckpoint(runRoot, run);
    const control = await readBatchJson(join(runRoot, 'control', 'science-state.json'));
    if (!control && location.intake_profile === 'reading-preparse-1.0') {
      const { readIntakeMarker } = await import('./reading-intake.mjs');
      const { readPreparse } = await import('./reading-preparse.mjs');
      const marker = await readIntakeMarker(root, runRoot);
      const parse = await readPreparse(marker);
      return result('not_ready', { run_root: runRoot, batch_status: batch_state, parse_status: parse.status,
        ...(parse.reason ? { error: { code: parse.reason, source_id: parse.source_id, result_path: parse.result_path } } : {}) });
    }
    if (!control) return result('excluded', { run_root: runRoot, error: { code: 'RF_QUEUE_DISCOVERY_READING_CONTROL_MISSING' } });
    const prepared = control.data?.prepared;
    const runControl = prepared?.runControl;
    const setup = runControl?.reading_first_binding?.configured_setup;
    if (!setup?.instruction_profile) return result('excluded', { run_root: runRoot,
      error: { code: 'RF_QUEUE_DISCOVERY_NOT_CONFIGURED_READING' } });
    if (!isSupportedConfiguredReadingProfile(setup.instruction_profile)) {
      fail('RF_QUEUE_DISCOVERY_PROFILE_UNSUPPORTED', { instruction_profile: setup.instruction_profile });
    }
    if (runControl.run_id !== run || prepared.paths?.runRoot !== runRoot || setup.knowledge_registry?.vault_root !== root) {
      fail('RF_ONE_STEP_RUN_MISMATCH', { run, run_root: runRoot });
    }
    if (evidenceMode === 'actual' && (control.evidence_mode === 'synthetic' || setup.evidence_mode === 'synthetic'
      || prepared.scientificInput?.evidence_mode === 'synthetic')) return result('excluded', { run_root: runRoot,
      error: { code: 'RF_QUEUE_DISCOVERY_SYNTHETIC_READING' } });
    if (checkpoint && (checkpoint.status !== 'reading_complete' || checkpoint.pending_decision)) {
      return result('not_ready', { run_root: runRoot, reading_status: checkpoint.status,
        pending_decision: checkpoint.pending_decision, profile: setup.instruction_profile });
    }
    return result('candidate', { run_root: runRoot, profile: setup.instruction_profile });
  } catch (error) {
    return result(active || queued?.status === 'published' ? 'recovery_required' : 'unavailable', {
      error: resultError(error),
    });
  }
}
