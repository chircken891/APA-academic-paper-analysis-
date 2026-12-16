import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { lstat, mkdir, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectApaConfig, resolveApaConfig } from '../lib/apa-config.mjs';
import { CURRENT_REVISION_SUBMISSION, DEFAULT_CONFIGURED_INSTRUCTION_PROFILE, configuredReadingProfile, isContentCompleteReadingProfile } from '../lib/reading-profiles.mjs';
import { classifyReadingIntakePaper, identifyReadingIntakeSource } from './reading-intake-sources.mjs';
import { INTAKE_PROFILE, readIntakeMarker } from './reading-intake.mjs';
import { SOURCE_ONLY_LANGUAGE_HANDOFF } from './reading-language-handoff.mjs';
import { evalRetentionPolicy } from './reading-eval-policy.mjs';
import { deriveConfiguredMaxCalls } from './configured-reading.mjs';
import { createConfiguredApaRoleModelPolicy, validHostApiAuthorization, validExternalApiBudget } from '../apa-model-policy.mjs';
import { readReadingFirstPublicationQueue } from './reading-first-publication-queue.mjs';
import { withReadingRuntimeConsumer } from './reading-runtime-cleanup.mjs';
import { copyReadingRuntimeSnapshotBinding, prepareReadingRuntimeSnapshot, readReadingRuntimeSnapshotReference, verifyReadingRuntimeSnapshot } from './reading-runtime-snapshot.mjs';
import { assertReadingSourceOutputPath, prepareReadingSources, READ_ONLY_SOURCE_ACCESS, readRegisteredSourceMatchMetadata } from './reading-source-policy.mjs';
import { BATCH_RUN_FILE, readBatchRun, batchRecordHash, projectBatchCheckpoint, readBatchCheckpoint, readBatchJson, replaceBatchJson } from './reading-batch-summary.mjs';

const CODE_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const PROFILE = 'reading-batch-1.0';
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
const fail = (code, details) => { throw Object.assign(new Error(code), { code, details }); };
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const normalize = value => typeof value === 'string' ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') : '';
const errorCode = error => typeof error.code === 'string' ? error.code : 'READING_BATCH_PREPARATION_FAILED';
const missing = error => error.code === 'ENOENT';
const batchRecord = value => JSON.stringify(value) + '\n';
const inside = (root, path) => {
  const suffix = relative(root, path);
  return !!suffix && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
};

async function directory(path, create = false) {
  if (create) await mkdir(path).catch(error => { if (error.code !== 'EEXIST') throw error; });
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) fail('READING_BATCH_RECORD_PATH_INVALID', { path });
  return path;
}

async function vaultPath(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) fail('READING_BATCH_ROOT_REQUIRED');
  return directory(await realpath(value));
}

async function batchLocation(root, batchId, create = false) {
  if (!identifier(batchId)) fail('READING_BATCH_ID_INVALID');
  const runtime = await directory(join(root, '.runtime'), create);
  const base = await directory(join(runtime, 'apa-reading-batches'), create);
  return join(base, batchId + '.json');
}

function budgetOptions(paper, defaults, presentationMode) {
  const { authorizationId, maxTotalCalls, maxCalls, includeRepairs, sessionContext, enrichmentPolicy, hostApiAuthorization, externalApiAuthorization, sourceLanguage,
    instructionProfile = DEFAULT_CONFIGURED_INSTRUCTION_PROFILE } = { ...defaults, ...paper };
  configuredReadingProfile(instructionProfile, { creating: true });
  const cap = presentationMode === 'reading-editor' ? 8 : 6;
  const min = presentationMode === 'reading-editor' ? 4 : 3;
  const count = maxCalls ?? deriveConfiguredMaxCalls({ maxTotalCalls, presentationMode });
  if (typeof authorizationId !== 'string' || !authorizationId.trim() || !Number.isSafeInteger(maxTotalCalls)
    || !Number.isSafeInteger(count) || count < min || count > cap || maxTotalCalls < count + 6) fail('READING_BATCH_BUDGET_INVALID');
  const effort = sessionContext?.effort ?? sessionContext?.reasoning_effort ?? undefined;
  if (typeof sessionContext?.model !== 'string' || !sessionContext.model.trim()
    || sessionContext.reasoning_effort !== undefined && sessionContext.effort !== undefined && sessionContext.reasoning_effort !== sessionContext.effort) {
    fail('READING_BATCH_SESSION_CONTEXT_INVALID');
  }
  if (hostApiAuthorization !== undefined && !validHostApiAuthorization(hostApiAuthorization)) fail('HOST_ROLE_API_AUTHORIZATION_INVALID');
  if (externalApiAuthorization !== undefined && !validExternalApiBudget(externalApiAuthorization)) fail('HOST_EXTERNAL_API_AUTHORIZATION_INVALID');
  if (sourceLanguage !== undefined && !['en', 'zh-CN'].includes(sourceLanguage)) fail('READING_BATCH_SOURCE_LANGUAGE_INVALID');
  return { authorizationId, maxCalls: count, maxTotalCalls, includeRepairs: includeRepairs === true, instructionProfile,
    sessionContext: { model: sessionContext.model, ...(effort === undefined ? {} : { reasoning_effort: effort }) },
    ...(externalApiAuthorization === undefined ? {} : { externalApiAuthorization }),
    ...(hostApiAuthorization === undefined ? {} : { hostApiAuthorization }),
    ...(sourceLanguage === undefined ? {} : { sourceLanguage }),
    ...(enrichmentPolicy === undefined ? {} : { enrichmentPolicy }) };
}

function identifySource(path, id, primary, root, metadata) {
  if (typeof path !== 'string' || !isAbsolute(path) || !(primary ? /\.pdf$/i : /\.(?:pdf|docx)$/i).test(path)) {
    fail('READING_BATCH_SOURCE_PATH_INVALID', { path });
  }
  const located = identifyReadingIntakeSource({ vaultRoot: root, path, registry: metadata });
  if (located.status === 'unavailable') fail(located.reason, located.details ?? { path });
  const { path: actual, sha256, byte_length } = located;
  return { source: { id, path: actual, sha256, byte_length }, located };
}

function rejectDuplicateMember(row, earlierRows, metadata) {
  const main = row.sourceLocations[0];
  const decision = classifyReadingIntakePaper({ main, identity: row.input, registry: metadata,
    earlierPapers: earlierRows.map(item => ({ ...item.input, pdf: item.sourceLocations[0].original_path, main: item.sources[0] })) });
  if (decision.status === 'new-reading') {
    for (const source of row.sourceLocations.slice(1)) {
      if (source.status === 'registration-unavailable') {
        fail('READING_INTAKE_IDENTITY_UNRESOLVED', { source: source.path, matches: source.matches });
      }
    }
    for (const earlier of earlierRows) {
      const earlierSupplement = earlier.sources.slice(1).find(source => source.sha256 === main.sha256 && source.byte_length === main.byte_length);
      const supplement = row.sources.slice(1).find(source => source.sha256 === earlier.sources[0].sha256 && source.byte_length === earlier.sources[0].byte_length);
      if (earlierSupplement || supplement) fail('READING_INTAKE_IDENTITY_UNRESOLVED', {
        source: (supplement ?? main).path, existing: (earlierSupplement ?? earlier.sources[0]).path, basis: 'inconsistent-source-role',
      });
    }
    return;
  }
  const first = decision.matches[0];
  fail(decision.status === 'await-identity-check' ? 'READING_INTAKE_IDENTITY_UNRESOLVED' : 'READING_BATCH_DUPLICATE_SOURCE', {
    source: main.path, existing: first?.path ?? first?.paper_id, basis: first?.basis, matches: decision.matches,
    ...(row.sources.length > 1 ? { attachments: row.sources.slice(1) } : {}),
  });
}

export { INTAKE_PROFILE };

export function prepareReadingBatch(input = {}) {
  return prepareRuns(input, false);
}

export async function prepareSingleReading({ vaultRoot, paper, defaults, origin } = {}) {
  const result = await prepareRuns({ vaultRoot, papers: [paper], defaults, origin }, true);
  const row = result.papers[0];
  if (row.error) fail(row.error.code, row.error.details);
  return row;
}

async function prepareRuns({ vaultRoot, batchId = 'batch-' + randomUUID(), papers, pdfPaths, defaults = {}, origin } = {}, single) {
  const root = await vaultPath(vaultRoot);
  if (!identifier(batchId) || papers !== undefined && pdfPaths !== undefined
    || pdfPaths !== undefined && !Array.isArray(pdfPaths)) fail('READING_BATCH_INPUT_INVALID');
  const inputs = papers ?? pdfPaths?.map(pdf => ({ pdf }));
  if (!Array.isArray(inputs) || !inputs.length || inputs.some(row => !row || typeof row.pdf !== 'string'
    || row.supplements !== undefined && !Array.isArray(row.supplements)
    || row.paperId !== undefined && !/^pap_[a-f0-9]{32}$/.test(row.paperId))) fail('READING_BATCH_INPUT_INVALID');
  // Explicit CLI manifests use their approval identity when there is no chat session.
  const explicitId = defaults.authorizationId ?? inputs[0].authorizationId;
  origin ??= { sessionID: 'cli-' + (single ? inputs[0].runId ?? explicitId : batchId), activationMessageID: explicitId };
  if (![origin.sessionID, origin.activationMessageID].every(value => typeof value === 'string' && value.trim())) fail('READING_INTAKE_ORIGIN_REQUIRED');
  if (inputs.length > 1 && defaults.externalApiAuthorization !== undefined) fail('READING_BATCH_EXTERNAL_PER_PAPER_REQUIRED');
  const externalApprovals = inputs.map(row => row.externalApiAuthorization?.authorization_id).filter(Boolean);
  if (new Set(externalApprovals).size !== externalApprovals.length) fail('READING_BATCH_EXTERNAL_PER_PAPER_REQUIRED');
  const location = single ? null : await batchLocation(root, batchId, false).catch(error => {
    if (!missing(error)) throw error;
    return null;
  });
  const prior = location && await readBatchJson(location);
  const requestHash = sha(JSON.stringify({ origin, inputs, defaults }));
  if (prior && (prior.request_hash !== requestHash || prior.vault_root !== root || prior.batch_id !== batchId
    || prior.papers?.length !== inputs.length || prior.intake_profile !== INTAKE_PROFILE)) fail('READING_BATCH_ALREADY_EXISTS', { path: location });
  const metadata = await readRegisteredSourceMatchMetadata({ vaultRoot: root, intake: true });
  const inspection = inspectApaConfig({ repoRoot: root });
  if (!inspection.exists) fail('APA_LOCAL_CONFIG_REQUIRED');
  if (!inspection.validation.complete) fail('APA_CONFIG_INCOMPLETE');
  const rows = [];
  for (const [index, input] of inputs.entries()) {
    const runId = input.runId ?? prior?.papers[index]?.run_id ?? (single ? 'reading-' : 'batch-') + randomUUID();
    if (!identifier(runId) || rows.some(row => row.runId === runId)) fail('READING_BATCH_RUN_ID_INVALID', { run_id: runId });
    const row = { input, runId, runRoot: resolve(root, inspection.config.paths.runs, runId), sources: [], sourceLocations: [] };
    rows.push(row);
    try {
      const main = identifySource(input.pdf, 'paper', true, root, metadata);
      row.sources.push(main.source);
      row.sourceLocations.push(main.located);
      for (const path of new Set(input.supplements ?? [])) {
        const { source: supplement, located } = identifySource(path, 'supplement-' + row.sources.length, false, root, metadata);
        if (supplement.sha256 === row.sources[0].sha256 && supplement.byte_length === row.sources[0].byte_length) fail('READING_BATCH_DUPLICATE_SOURCE',
          { source: supplement.path, existing: row.sources[0].path, basis: 'sha256' });
        if (!row.sources.some(item => item.sha256 === supplement.sha256 && item.byte_length === supplement.byte_length)) {
          row.sources.push(supplement);
          row.sourceLocations.push(located);
        }
      }
      rejectDuplicateMember(row, rows.slice(0, index).filter(earlier => !earlier.error), metadata);
      row.options = budgetOptions(input, defaults, inspection.config.reading.presentation_mode);
      const { roles } = resolveApaConfig({ config: inspection.config, repoRoot: root, mainSession: row.options.sessionContext,
        hostProfile: input.hostProfile ?? defaults.hostProfile, sourceLanguage: row.options.sourceLanguage, preparingIntake: true });
      row.frozenRolePolicy = createConfiguredApaRoleModelPolicy(row.options.sessionContext, roles);
    } catch (error) {
      row.error = { code: errorCode(error), ...(error.details ? { details: error.details } : {}) };
    }
  }
  let manifest, firstRunRoot;
  const runsRoot = resolve(root, inspection.config.paths.runs);
  const evalRetention = evalRetentionPolicy(root);
  const members = rows.map(row => ({ run_id: row.runId, source_hashes: row.sources.map(source => source.sha256) }));
  const memberHash = sha(JSON.stringify(members));
  const result = prior ?? { schema_version: PROFILE, intake_profile: INTAKE_PROFILE, origin, request_hash: requestHash,
    members_hash: memberHash, configuration_fingerprint: inspection.fingerprint, batch_id: batchId, vault_root: root, runs_root: runsRoot, snapshot_hash: null,
    papers: rows.map((row, index) => ({ run_id: row.runId, run_root: row.runRoot, status: 'preparing',
      source_hashes: members[index].source_hashes, source_paths: [row.input.pdf, ...new Set(row.input.supplements ?? [])],
      ...(row.input.sourceMessageId ? {source_message_id: row.input.sourceMessageId} : {}) })) };
  if (prior && (prior.members_hash !== memberHash || prior.configuration_fingerprint !== inspection.fingerprint)) fail('READING_BATCH_INPUT_CHANGED');
  // A shared dependency can be fixed before freezing any run or configuration.
  if (!single && !prior && rows.every(row => row.error?.code === 'APA_SKILL_UNAVAILABLE')) {
    return { ...result, papers: result.papers.map((item, i) => ({ ...item, status: 'preparation_failed', error: rows[i].error })) };
  }
  const target = single ? null : location ?? await batchLocation(root, batchId, true);
  if (target && !prior) try {
    await writeFile(target, batchRecord(result), { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') fail('READING_BATCH_ALREADY_EXISTS', { path: target });
    throw error;
  }
  for (const [index, row] of rows.entries()) {
    const { input, runId, runRoot, sources, options } = row;
    const item = result.papers[index];
    if (single && readReadingRuntimeSnapshotReference({ repoRoot: root, runId })) {
      const saved = await readIntakeMarker(root, runRoot);
      if (row.error || saved.batch_id || saved.request_hash !== requestHash || saved.members_hash !== memberHash
        || saved.configuration_fingerprint !== inspection.fingerprint) fail('READING_INTAKE_INPUT_CHANGED');
      Object.assign(item, { status: 'prepared', snapshot_hash: saved.snapshot_hash,
        source_paths: saved.sources.map(source => source.path), budget: { max_calls: options.maxCalls, max_total_calls: options.maxTotalCalls } });
      continue;
    }
    if (prior) {
      if (item.run_id !== runId || item.run_root !== runRoot) fail('READING_BATCH_INPUT_CHANGED');
      if (item.status === 'preparation_failed') continue;
      const ref = readReadingRuntimeSnapshotReference({ repoRoot: root, runId });
      if (ref) {
        const saved = readBatchRun(runRoot, runId, ref.batch_run_sha256);
        if (row.error || ref.run_root !== runRoot || saved?.batch_id !== batchId || saved.members_hash !== memberHash
          || saved.request_hash !== requestHash || saved.snapshot_fingerprint !== ref.fingerprint
          || saved.configuration_fingerprint !== inspection.fingerprint || JSON.stringify(saved.options) !== JSON.stringify(options)
          || manifest && manifest.fingerprint !== ref.fingerprint) fail('READING_BATCH_INPUT_CHANGED');
        if (!manifest) {
          manifest = verifyReadingRuntimeSnapshot({ manifest: ref.manifest, runRoot, repoRoot: root });
          firstRunRoot = runRoot;
          result.snapshot_hash = manifest.snapshot_hash;
        }
        if (item.status === 'preparing') {
          Object.assign(item, { status: 'prepared', snapshot_hash: manifest.snapshot_hash,
            source_paths: saved.sources.map(source => source.path), budget: { max_calls: options.maxCalls, max_total_calls: options.maxTotalCalls } });
          await replaceBatchJson(target, batchRecord(result));
        }
        continue;
      }
      if (item.status !== 'preparing' || await lstat(runRoot).catch(error => { if (!missing(error)) throw error; })) {
        fail('READING_BATCH_RECOVERY_UNCERTAIN', { runRoot });
      }
    }
    try {
      if (row.error) throw row.error;
      const existingOriginals = row.sourceLocations.filter(source => source.path !== source.original_path)
        .map(source => ({ path: source.original_path, sha256: source.sha256, byte_length: source.byte_length }));
      const prepared = prepareReadingSources({ repoRoot: root, scientificInput: { sources: sources.map(
        (source, index) => index === 0 ? { ...source, doi: input.doi, title: input.title } : source) },
      sourceMatchMetadata: { ...metadata, originals: [...metadata.originals, ...existingOriginals] } });
      if (input.groupingIdentity !== undefined && (typeof input.groupingIdentity !== 'string'
        || normalize(input.groupingIdentity).length < 8) || (input.groupingHashes !== undefined || input.groupingIdentity !== undefined)
        && (!Array.isArray(input.groupingHashes) || input.groupingHashes.length !== prepared.scientificInput.sources.length
        || prepared.scientificInput.sources.some((item, i) => item.sha256 !== input.groupingHashes[i]))) {
        fail('APA_OPENCODE_GROUPED_SOURCE_CHANGED');
      }
      assertReadingSourceOutputPath(runRoot, prepared.source_locations, { tree: true, vaultRoot: root });
      await mkdir(runsRoot, { recursive: true });
      await directory(runsRoot);
      await mkdir(runRoot);
      await mkdir(join(runRoot, 'control'));
      const selected = key => inspection.dependencies.find(row => row.key === key)?.path;
      const parser = { runtimeHome: selected('parser.runtime_home'), python: selected('parser.python'), configPath: selected('parser.config_path') };
      const parseRoot = resolve(root, inspection.config.paths.parse, runId);
      assertReadingSourceOutputPath(parseRoot, prepared.source_locations, { tree: true, vaultRoot: root });
      const marker = await withReadingRuntimeConsumer({ repoRoot: root, runId, runRoot }, () => {
        let marker;
        const reference = captured => {
          marker = { schema_version: single ? 'reading-intake-1.0' : 'reading-batch-run-1.0', vault_root: root,
            intake_profile: INTAKE_PROFILE, origin, request_hash: requestHash, members_hash: memberHash, presentation_mode: inspection.config.reading.presentation_mode,
            ...(single ? {} : { batch_id: batchId }), code_root: captured.code_root, parser, parse_root: parseRoot,
            ...(input.identity_evidence ? { identity_evidence: input.identity_evidence } : {}),
            ...(input.doi ? { doi: input.doi } : {}), ...(input.title ? { title: input.title } : {}),
            run_id: runId, run_root: runRoot, snapshot_hash: captured.snapshot_hash, snapshot_fingerprint: captured.fingerprint,
            configuration_fingerprint: inspection.fingerprint, options,
            eval_retention: evalRetention,
            ...(row.frozenRolePolicy ? { role_model_policy: row.frozenRolePolicy } : {}),
            ...(input.sourceMessageId ? {source_message_id: input.sourceMessageId} : {}),
            source_grouping: input.groupingIdentity ? { basis: 'first-page', identity: input.groupingIdentity,
              ...(['en', 'zh-CN'].includes(input.firstPageHint) ? {language_hint:input.firstPageHint} : {}) }
              : { basis: input.identity_evidence?.basis ?? 'explicit' },
            sources: prepared.scientificInput.sources, source_access: READ_ONLY_SOURCE_ACCESS, source_locations: prepared.source_locations,
            ...(isContentCompleteReadingProfile(options.instructionProfile) ? { language_handoff: SOURCE_ONLY_LANGUAGE_HANDOFF, revision_submission_profile: CURRENT_REVISION_SUBMISSION } : {}),
            ...(input.paperId ? { paper_id: input.paperId } : {}) };
          const bytes = batchRecord(marker);
          if (single) {
            writeFileSync(join(runRoot, 'control', 'reading-intake.json'), bytes, { flag: 'wx' });
            return { intakeSha256: batchRecordHash(bytes) };
          }
          writeFileSync(join(runRoot, BATCH_RUN_FILE), bytes, { flag: 'wx' });
          return { batchRunSha256: batchRecordHash(bytes) };
        };
        if (manifest) copyReadingRuntimeSnapshotBinding({ manifest, fromRunRoot: firstRunRoot, runRoot, runId, reference });
        else {
          manifest = prepareReadingRuntimeSnapshot({ repoRoot: root, codeRoot: CODE_ROOT, runRoot, runId, reference });
          firstRunRoot = runRoot;
          result.snapshot_hash = manifest.snapshot_hash;
        }
        item.snapshot_hash = manifest.snapshot_hash;
        return marker;
      });
      Object.assign(item, { status: 'prepared', budget: { max_calls: options.maxCalls, max_total_calls: options.maxTotalCalls },
        source_paths: marker.sources.map(source => source.path), raw_source_matches: prepared.raw_source_matches });
    } catch (error) {
      item.status = 'preparation_failed';
      item.error = { code: errorCode(error), ...(error.details ? { details: error.details } : {}) };
    }
    if (target) await replaceBatchJson(target, batchRecord(result));
  }
  return result;
}

function rawRows(record) {
  return (record?.publication_sources?.raw_supplements ?? []).map(row => ({
    path: row.path, title: row.title, doi: row.doi ?? null, trace_reason: row.trace_reason, notes: row.notes,
  })).filter(row => typeof row.path === 'string' && row.path.startsWith('Raw/'));
}

async function paperStatus(root, row, queue, batchId) {
  const initial = projectBatchCheckpoint({ runId: row.run_id, stage: 'prepare', status: row.status, budget: {
    total_limit: row.budget?.max_total_calls, total_used: row.status === 'prepared' ? 0 : null,
    observed_calls: row.status === 'prepared' ? 0 : null, issued_unconfirmed: row.status === 'prepared' ? 0 : null,
    remaining_total: row.budget?.max_total_calls,
  } });
  const queueIndex = queue.findIndex(item => item.run === row.run_id);
  const entry = queue[queueIndex];
  let summary = initial, raw = [], publication = null, verification = null, terminalStatus = null;
  if (row.status === 'prepared') {
    try {
      if (!isAbsolute(row.run_root) || await realpath(row.run_root) !== row.run_root) fail('READING_BATCH_RUN_RECORD_INVALID');
      summary = await readBatchCheckpoint(row.run_root, row.run_id) ?? initial;
      if (row.snapshot_hash && summary === initial && !await readBatchJson(join(row.run_root, 'runtime-terminal.json'), 8192)) {
        const ref = readReadingRuntimeSnapshotReference({ repoRoot: root, runId: row.run_id });
        if (ref?.batch_run_sha256 && ref.manifest.files.some(file => file.path === 'scripts/v3/reading-intake.mjs')) {
          const marker = await readIntakeMarker(root, row.run_root, ref);
          const { readPreparse } = await import('./reading-preparse.mjs');
          const parse = await readPreparse(marker);
          const owner = await readBatchJson(join(row.run_root, 'control', 'intake-claim.json'), 8192);
          summary = { ...initial, status: parse.status, parse_status: parse.status, attempt: parse.attempt,
            stage: parse.status === 'prepared' ? 'prepare' : 'parse', ...(parse.reason ? { reason: parse.reason } : {}),
            ...(owner ? { claimed_by: owner.sessionID } : {}) };
        }
      }
      const verified = await readBatchJson(join(root, 'Eval', 'apa-v3', 'runs', row.run_id, 'publication', 'VERIFICATION.json'));
      if (verified?.status === 'passed') {
        if (verified.ok === true && verified.transaction_id && verified.generation
          && /^sha256:[0-9a-f]{64}$/u.test(verified.hashes?.review_hash)
          && /^sha256:[0-9a-f]{64}$/u.test(verified.hashes?.output_inventory_hash)
          && (!entry || entry.status === 'published' && entry.result?.transaction_id === verified.transaction_id
            && entry.result?.generation === verified.generation)
          && Array.isArray(verified.verified_files) && verified.verified_files.length
          && verified.verified_files.every(file => typeof file?.path === 'string' && /^sha256:[0-9a-f]{64}$/u.test(file.sha256)
            && Number.isSafeInteger(file.byte_length) && file.byte_length >= 0)) {
          verification = { transaction_id: verified.transaction_id, generation: verified.generation, status: 'passed',
            verified_file_count: verified.verified_files.length, review_hash: verified.hashes?.review_hash,
            output_inventory_hash: verified.hashes?.output_inventory_hash, derived_approval: Boolean(verified.rebase_record_path), path: 'Eval/apa-v3/runs/' + row.run_id + '/publication/VERIFICATION.json' };
        }
        raw = rawRows(verified);
        publication = 'published';
      }
      const terminal = await readBatchJson(join(row.run_root, 'runtime-terminal.json'), 8192);
      if (terminal && terminal.run_id === row.run_id && ['published', 'terminated', 'completed_with_limits'].includes(terminal.status)) {
        terminalStatus = terminal.status;
      }
    } catch (error) {
      summary = { ...initial, status: 'status_unavailable', error: errorCode(error) };
    }
  }
  if (entry?.status === 'published') {
    raw = rawRows(entry.result);
    publication = 'published';
  }
  if (publication || terminalStatus) {
    delete summary.action_id;
    summary = { ...summary, ...(publication ? { stage: 'publication' } : {}), status: publication ?? terminalStatus,
      pending_decision: null, next_action: null, task: null };
  } else if (['queued', 'deferred', 'applying'].includes(entry?.status)) {
    delete summary.action_id;
    summary = { ...summary, stage: 'publication', status: entry.status, task: null, pending_decision: null,
      next_action: entry.status === 'deferred' ? 'resolve-dependency' : 'wait', error: entry.error?.code ?? null };
  } else if (entry?.status === 'awaiting_reapproval') {
    delete summary.action_id;
    summary = { ...summary, stage: 'publication', status: entry.status, next_action: 'await-user', task: null,
      pending_decision: { action: 'await-user', kind: 'publication-reapproval',
        code: typeof entry.error?.code === 'string' ? [...entry.error.code].slice(0, 128).join('') : null,
        authorization_id: [...entry.authorization_id].slice(0, 128).join(''),
        approval_sha256: entry.approval_sha256 } };
  }
  const error = row.error?.code;
  return { ...summary,
    ...(error ? { error, ...(row.error.details ? { error_details_ref: '.runtime/apa-reading-batches/' + batchId + '.json',
      match_basis: row.error.details.basis } : {}) } : {}), verification,
    publication_queue: entry ? { status: entry.status, approval_sha256: entry.approval_sha256, authorization_id: entry.authorization_id,
      ...(entry.error?.code ? {reason: String(entry.error.code).slice(0,128)} : {}),
      ...(entry.actual_position ? {actual_position:entry.actual_position} : {}),
      ...(entry.bypassed_runs?.length ? {bypassed_count:entry.bypassed_runs.length} : {}),
      ...(entry.error?.details?.dependencies?.length ? {dependency_count:entry.error.details.dependencies.length} : {}),
      ...(entry.origin_authorization_id ? {origin_authorization_id: entry.origin_authorization_id} : {}),
      proposal_sha256: entry.proposal_sha256, hashes: entry.hashes, position: entry.status === 'published' ? null
      : queue.slice(0, queueIndex + 1).filter(item => item.status !== 'published').length } : null,
    raw_supplement_count: raw.length, raw,
  };
}

/** Aggregate only the run checkpoint projection and queue/publication metadata. */
export async function readReadingBatchStatus({ vaultRoot, batchId } = {}) {
  const root = await vaultPath(vaultRoot);
  const location = await batchLocation(root, batchId).catch(error => { if (missing(error)) return null; throw error; });
  const batch = location && await readBatchJson(location);
  if (batch?.schema_version !== PROFILE || batch.vault_root !== root || batch.batch_id !== batchId
    || !isAbsolute(batch.runs_root ?? '') || !inside(root, batch.runs_root) || !Array.isArray(batch.papers)
    || batch.papers.some(row => !identifier(row.run_id) || row.run_root !== join(batch.runs_root, row.run_id))) {
    fail('READING_BATCH_RECORD_INVALID', { batch_id: batchId });
  }
  const { entries, approvals } = await readReadingFirstPublicationQueue({ vaultRoot: root });
  const byApproval = new Map(approvals.map(approval => [approval.authorization.authorization_id, approval]));
  const queue = entries.map(entry => {
    const approval = byApproval.get(entry.authorization_id);
    const approved = approval?.proposal.entries.find(row => row.input.run === entry.run);
    return {...entry, proposal_sha256: approval?.proposal_sha256, hashes: approved?.original.summary.hashes};
  });
  const papers = await Promise.all(batch.papers.map(row => paperStatus(root, row, queue, batchId)));
  const raw_supplements = papers.flatMap(row => row.raw.map(item => ({ run_id: row.run_id, ...item })));
  const summaries = papers.map(({ raw, ...row }) => row);
  if (summaries.some(row => Buffer.byteLength(JSON.stringify(row), 'utf8') > 8192)) fail('READING_BATCH_SUMMARY_SIZE_EXCEEDED');
  return { schema_version: PROFILE, batch_id: batchId, snapshot_hash: batch.snapshot_hash,
    ...(batch.intake_profile ? { intake_profile: batch.intake_profile } : {}),
    publication_complete: summaries.length > 0 && summaries.every(row => row.verification?.status === 'passed'), papers: summaries, raw_supplements };
}
