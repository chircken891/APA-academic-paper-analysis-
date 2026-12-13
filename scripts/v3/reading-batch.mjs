import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectApaConfig, resolveApaConfig } from '../lib/apa-config.mjs';
import { CURRENT_REVISION_SUBMISSION, DEFAULT_CONFIGURED_INSTRUCTION_PROFILE, configuredReadingProfile, isContentCompleteReadingProfile } from '../lib/reading-profiles.mjs';
import { SOURCE_ONLY_LANGUAGE_HANDOFF } from './reading-language-handoff.mjs';
import { evalRetentionPolicy } from './reading-eval-policy.mjs';
import { deriveConfiguredMaxCalls } from './configured-reading.mjs';
import { createConfiguredApaRoleModelPolicy, validHostApiAuthorization } from '../apa-model-policy.mjs';
import { assertReadingFirstRegisteredSourcesCurrent } from './reading-first-publication.mjs';
import { readReadingFirstPublicationQueue } from './reading-first-publication-queue.mjs';
import { withReadingRuntimeConsumer } from './reading-runtime-cleanup.mjs';
import { copyReadingRuntimeSnapshotBinding, prepareReadingRuntimeSnapshot } from './reading-runtime-snapshot.mjs';
import { assertReadingSourceOutputPath, prepareReadingSources, READ_ONLY_SOURCE_ACCESS, readRegisteredSourceMatchMetadata } from './reading-source-policy.mjs';
import { BATCH_RUN_FILE, batchRecordHash, projectBatchCheckpoint, readBatchCheckpoint, readBatchJson, replaceBatchJson } from './reading-batch-summary.mjs';

const CODE_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const PROFILE = 'reading-batch-1.0';
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
const fail = (code, details) => { throw Object.assign(new Error(code), { code, details }); };
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const normalize = value => typeof value === 'string' ? value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '') : '';
const doi = value => String(value ?? '').match(/10\.\d{4,9}\/\S+/i)?.[0].toLowerCase();
const titles = value => (value && typeof value === 'object' ? Object.values(value) : [value]).map(normalize).filter(Boolean);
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
  const { authorizationId, maxTotalCalls, maxCalls, includeRepairs, sessionContext, enrichmentPolicy, hostApiAuthorization, sourceLanguage,
    instructionProfile = DEFAULT_CONFIGURED_INSTRUCTION_PROFILE } = { ...defaults, ...paper };
  configuredReadingProfile(instructionProfile, { creating: true });
  const cap = presentationMode === 'reading-editor' ? 8 : 6;
  const min = presentationMode === 'reading-editor' ? 4 : 3;
  const count = maxCalls ?? deriveConfiguredMaxCalls({ maxTotalCalls, presentationMode });
  if (typeof authorizationId !== 'string' || !authorizationId.trim() || !Number.isSafeInteger(maxTotalCalls)
    || !Number.isSafeInteger(count) || count < min || count > cap || maxTotalCalls < count + 6) fail('READING_BATCH_BUDGET_INVALID');
  const effort = sessionContext?.reasoning_effort ?? sessionContext?.effort;
  if (typeof sessionContext?.model !== 'string' || !sessionContext.model.trim()
    || sessionContext.reasoning_effort !== undefined && sessionContext.effort !== undefined && sessionContext.reasoning_effort !== sessionContext.effort) {
    fail('READING_BATCH_SESSION_CONTEXT_INVALID');
  }
  if (hostApiAuthorization !== undefined && !validHostApiAuthorization(hostApiAuthorization)) fail('HOST_ROLE_API_AUTHORIZATION_INVALID');
  if (sourceLanguage !== undefined && !['en', 'zh-CN'].includes(sourceLanguage)) fail('READING_BATCH_SOURCE_LANGUAGE_INVALID');
  return { authorizationId, maxCalls: count, maxTotalCalls, includeRepairs: includeRepairs === true, instructionProfile,
    sessionContext: { model: sessionContext.model, ...(effort === undefined ? {} : { reasoning_effort: effort }) },
    ...(hostApiAuthorization === undefined ? {} : { hostApiAuthorization }),
    ...(sourceLanguage === undefined ? {} : { sourceLanguage }),
    ...(enrichmentPolicy === undefined ? {} : { enrichmentPolicy }) };
}

async function identifySource(path, id, primary) {
  if (typeof path !== 'string' || !isAbsolute(path) || !(primary ? /\.pdf$/i : /\.(?:pdf|docx)$/i).test(path)) {
    fail('READING_BATCH_SOURCE_PATH_INVALID', { path });
  }
  const physical = await realpath(path);
  if (!(await lstat(physical)).isFile()) fail('READING_BATCH_SOURCE_PATH_INVALID', { path });
  const bytes = await readFile(physical);
  return { id, path: resolve(path), sha256: sha(bytes), byte_length: bytes.length };
}

function sameBibliography(a, b) {
  if (doi(a.doi) && doi(a.doi) === doi(b.doi)) return 'doi';
  if (titles(a.title).some(title => titles(b.title).includes(title))) return 'title';
  return null;
}

function rejectDuplicateMember(row, earlierRows, registered, metadata) {
  const published = [...metadata.sources, ...metadata.rawSources];
  const objects = registered?.generation.objects.filter(row => row.kind === 'asset' && row.path.startsWith('Clippings/')) ?? [];
  const { input, sources = [] } = row;
  for (const source of sources) {
    const match = [...objects, ...published].find(item => item.sha256 === source.sha256);
    if (match) fail('READING_BATCH_DUPLICATE_SOURCE', { source: source.path, existing: match.path, basis: 'sha256' });
  }
  const paper = registered?.generation.papers.find(item => item.paper_id === input.paperId);
  if (paper) fail('READING_BATCH_DUPLICATE_SOURCE', { source: input.pdf, existing: paper.paper_id, basis: 'paper_id' });
  for (const existing of published) {
    const basis = sameBibliography(input, existing);
    if (basis) fail('READING_BATCH_DUPLICATE_SOURCE', { source: input.pdf, existing: existing.path, basis });
  }
  for (const earlier of earlierRows) {
    const basis = input.pdf === earlier.input.pdf ? 'path'
      : input.paperId && input.paperId === earlier.input.paperId ? 'paper_id'
      : sameBibliography(input, earlier.input);
    if (basis) fail('READING_BATCH_DUPLICATE_SOURCE', { source: input.pdf, existing: earlier.input.pdf, basis });
    for (const source of sources) {
      const duplicate = earlier.sources?.find(item => item.sha256 === source.sha256
        && (source.id === 'paper' || item.id === 'paper'));
      if (duplicate) fail('READING_BATCH_DUPLICATE_SOURCE', { source: source.path, existing: duplicate.path, basis: 'sha256' });
    }
  }
}

function startupPrompt(marker, cli) {
  return [
    '请在独立会话继续此篇已批准的 APA 阅读。读取准备记录中的来源路径、SHA-256、预算、模型身份及已选指令版本。',
    '本篇主文与附件归属已确认。核对来源指纹与本宿主能力，沿用分组，按需预读。依据正式解析的主文核验语言。',
    '如宿主限流，保留会话、原检查点及宿主回传，按宿主允许的时间从原动作恢复。未知派发结果先核对原调用。',
    '准备完成后调用冻结代码中的 reading-session CLI create，传入冻结参数、实际宿主证据和科学输入。',
    JSON.stringify({ run_id: marker.run_id, run_root: marker.run_root, run_record: join(marker.run_root, BATCH_RUN_FILE), cli }),
  ].join('\n');
}

/** Prepare approved source paths and independent run bindings without starting a host session. */
export async function prepareReadingBatch({ vaultRoot, batchId = 'batch-' + randomUUID(), papers, pdfPaths, defaults = {} } = {}) {
  const root = await vaultPath(vaultRoot);
  if (!identifier(batchId) || papers !== undefined && pdfPaths !== undefined
    || pdfPaths !== undefined && !Array.isArray(pdfPaths)) fail('READING_BATCH_INPUT_INVALID');
  const inputs = papers ?? pdfPaths?.map(pdf => ({ pdf }));
  if (!Array.isArray(inputs) || !inputs.length || inputs.some(row => !row || typeof row.pdf !== 'string'
    || row.supplements !== undefined && !Array.isArray(row.supplements)
    || row.paperId !== undefined && !/^pap_[a-f0-9]{32}$/.test(row.paperId))) fail('READING_BATCH_INPUT_INVALID');
  const registered = await assertReadingFirstRegisteredSourcesCurrent({ vaultRoot: root });
  const metadata = await readRegisteredSourceMatchMetadata({ vaultRoot: root, registered: registered ?? undefined });
  const inspection = inspectApaConfig({ repoRoot: root });
  if (!inspection.exists) fail('APA_LOCAL_CONFIG_REQUIRED');
  if (!inspection.validation.complete) fail('APA_CONFIG_INCOMPLETE');
  const rows = [];
  for (const [index, input] of inputs.entries()) {
    const runId = input.runId ?? 'batch-' + randomUUID();
    if (!identifier(runId) || rows.some(row => row.runId === runId)) fail('READING_BATCH_RUN_ID_INVALID', { run_id: runId });
    const row = { input, runId, runRoot: resolve(root, inspection.config.paths.runs, runId), sources: [] };
    rows.push(row);
    try {
      row.sources.push(await identifySource(input.pdf, 'paper', true));
      for (const path of new Set(input.supplements ?? [])) {
        const supplement = await identifySource(path, 'supplement-' + row.sources.length, false);
        if (supplement.sha256 === row.sources[0].sha256) fail('READING_BATCH_DUPLICATE_SOURCE',
          { source: supplement.path, existing: row.sources[0].path, basis: 'sha256' });
        if (!row.sources.some(item => item.sha256 === supplement.sha256)) row.sources.push(supplement);
      }
      rejectDuplicateMember(row, rows.slice(0, index).filter(earlier => !earlier.error), registered, metadata);
      row.options = budgetOptions(input, defaults, inspection.config.reading.presentation_mode);
      const { roles } = resolveApaConfig({ config: inspection.config, repoRoot: root, mainSession: row.options.sessionContext,
        hostProfile: input.hostProfile ?? defaults.hostProfile, sourceLanguage: row.options.sourceLanguage });
      if (Object.values(roles).some(role => role.host_api || role.inactive_host_api)) {
        row.frozenRolePolicy = createConfiguredApaRoleModelPolicy(row.options.sessionContext, roles);
      }
    } catch (error) {
      row.error = { code: errorCode(error), ...(error.details ? { details: error.details } : {}) };
    }
  }
  const location = await batchLocation(root, batchId, true);
  let manifest, firstRunRoot;
  const runsRoot = resolve(root, inspection.config.paths.runs);
  const evalRetention = evalRetentionPolicy(root);
  const result = { schema_version: PROFILE, batch_id: batchId, vault_root: root, runs_root: runsRoot, snapshot_hash: null,
    papers: rows.map(row => ({ run_id: row.runId, run_root: row.runRoot, status: 'preparing',
      source_paths: [row.input.pdf, ...new Set(row.input.supplements ?? [])],
      ...(row.input.sourceMessageId ? {source_message_id: row.input.sourceMessageId} : {}) })) };
  try {
    await writeFile(location, batchRecord(result), { flag: 'wx' });
  } catch (error) {
    if (error.code === 'EEXIST') fail('READING_BATCH_ALREADY_EXISTS', { path: location });
    throw error;
  }
  for (const [index, row] of rows.entries()) {
    const { input, runId, runRoot, sources, options } = row;
    const item = result.papers[index];
    try {
      if (row.error) throw row.error;
      const prepared = prepareReadingSources({ repoRoot: root, scientificInput: { sources: sources.map(
        (source, index) => index === 0 ? { ...source, doi: input.doi, title: input.title } : source) }, sourceMatchMetadata: metadata });
      if (input.groupingIdentity !== undefined && (typeof input.groupingIdentity !== 'string'
        || normalize(input.groupingIdentity).length < 8 || input.groupingIdentity.length > 900
        || !Array.isArray(input.groupingHashes) || input.groupingHashes.length !== prepared.scientificInput.sources.length
        || prepared.scientificInput.sources.some((item, i) => item.sha256 !== input.groupingHashes[i]))) {
        fail('APA_OPENCODE_GROUPED_SOURCE_CHANGED');
      }
      assertReadingSourceOutputPath(runRoot, prepared.source_locations, { tree: true, vaultRoot: root });
      await mkdir(runsRoot, { recursive: true });
      await directory(runsRoot);
      await mkdir(runRoot);
      const marker = await withReadingRuntimeConsumer({ repoRoot: root, runId, runRoot }, () => {
        let marker;
        const reference = captured => {
          marker = { schema_version: 'reading-batch-run-1.0', vault_root: root, batch_id: batchId,
            run_id: runId, run_root: runRoot, snapshot_hash: captured.snapshot_hash, snapshot_fingerprint: captured.fingerprint,
            configuration_fingerprint: inspection.fingerprint, options,
            eval_retention: evalRetention,
            ...(row.frozenRolePolicy ? { role_model_policy: row.frozenRolePolicy } : {}),
            ...(input.sourceMessageId ? {source_message_id: input.sourceMessageId} : {}),
            source_grouping: input.groupingIdentity ? { basis: 'first-page', identity: input.groupingIdentity,
              ...(['en', 'zh-CN'].includes(input.firstPageHint) ? {language_hint:input.firstPageHint} : {}) }
              : { basis: 'explicit' },
            sources: prepared.scientificInput.sources, source_access: READ_ONLY_SOURCE_ACCESS, source_locations: prepared.source_locations,
            ...(isContentCompleteReadingProfile(options.instructionProfile) ? { language_handoff: SOURCE_ONLY_LANGUAGE_HANDOFF, revision_submission_profile: CURRENT_REVISION_SUBMISSION } : {}),
            ...(input.paperId ? { paper_id: input.paperId } : {}) };
          const bytes = batchRecord(marker);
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
      const cli = join(manifest.repo_root, 'scripts', 'v3', 'reading-session-cli.mjs');
      Object.assign(item, { status: 'prepared', budget: { max_calls: options.maxCalls, max_total_calls: options.maxTotalCalls },
        source_paths: marker.sources.map(source => source.path), raw_source_matches: prepared.raw_source_matches,
        startup_prompt: startupPrompt(marker, cli) });
    } catch (error) {
      item.status = 'preparation_failed';
      item.error = { code: errorCode(error), ...(error.details ? { details: error.details } : {}) };
    }
    await replaceBatchJson(location, batchRecord(result));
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
    publication_complete: summaries.length > 0 && summaries.every(row => row.verification?.status === 'passed'), papers: summaries, raw_supplements };
}
