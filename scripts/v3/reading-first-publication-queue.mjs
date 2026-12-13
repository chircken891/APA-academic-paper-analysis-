import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { normalizeIndexPath } from './phase22-active-version.mjs';
import { assertReadingFirstRegisteredSourcesCurrent, projectReadingFirstPublicationQueue } from './reading-first-publication.mjs';
import { inspectReadingFirstQueueCandidate, isReadingFirstPublicationAuthorization, persistReadingFirstQueueApproval,
  publishReadingFirstCandidate, recoverRegisteredReadingFirstPublication } from './reading-first-publish.mjs';
import { createReadingLockWait, withReadingRuntimeConsumer } from './reading-runtime-cleanup.mjs';
import { readBilingualPublicationLock } from './phase22-publication.mjs';
import { captureCompletedReadingSessionPublicationSource } from './reading-session.mjs';
import { readReadingSessionExecution } from './reading-session-cli.mjs';
import { inspectReadingFirstPublicationSource } from './reading-first-runtime.mjs';
import { inspectReadingFirstPublicationRun, locateReadingFirstPublicationRuns } from './reading-first-publication-discovery.mjs';

const PROFILE = 'reading-first-publication-queue-1.0';
const PROPOSAL = 'reading-first-publication-queue-proposal-1.0';
const FILE = 'publication-queue.json';
const kinds = new Set(['paper', 'support', 'asset', 'reader-presentation', 'active', 'index', 'manifest', 'commit']);
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
const digest = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const sha = value => 'sha256:' + createHash('sha256').update(json(value)).digest('hex');
const fail = (code, details) => { throw Object.assign(new Error(code), { code, details }); };
const errorData = error => ({ code: error?.code ?? error?.message, ...(error?.details ? { details: error.details } : {}) });
const vaultFault = code => typeof code === 'string' && (/^RF_PUBLICATION_PREVIOUS_/.test(code)
  || /^(?:P22_COMMIT_PAIR|P22_GENERATION_CHANGED|RF_PUBLICATION_EVIDENCE_MODE_MISMATCH|RF_QUEUE_PREPARATION_BASE_CHANGED)/.test(code));

async function rootFor(vaultRoot, evidenceMode) {
  if (!isAbsolute(vaultRoot ?? '') || !['actual', 'synthetic'].includes(evidenceMode)) fail('RF_QUEUE_SCOPE_INVALID');
  const root = await realpath(vaultRoot);
  if (resolve(vaultRoot) !== root || !(await lstat(root)).isDirectory()) fail('RF_QUEUE_SCOPE_INVALID');
  if (evidenceMode === 'synthetic') {
    const path = relative(await realpath(tmpdir()), root);
    if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) fail('P22_SYNTHETIC_PUBLICATION_SCOPE');
  }
  return root;
}

async function queueLocation(root, { create = false } = {}) {
  let directory = root;
  for (const name of ['.runtime', 'apa-publication-queue']) {
    directory = join(directory, name);
    if (create) {
      try { await mkdir(directory); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    try {
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(directory) !== directory) fail('RF_QUEUE_PATH_INVALID');
    } catch (error) {
      if (!create && error.code === 'ENOENT') return null;
      throw error;
    }
  }
  return directory;
}

function entryInput(row) {
  const { run, runRoot, generation, resources, presentationAssetRegistrations, user_corrections, paperOverwrite } = row ?? {};
  if (!identifier(run) || !isAbsolute(runRoot ?? '') || resolve(runRoot) !== runRoot
    || generation !== undefined && !identifier(generation) || !Array.isArray(resources)
    || presentationAssetRegistrations !== undefined && !Array.isArray(presentationAssetRegistrations)
    || user_corrections !== undefined && !Array.isArray(user_corrections)
    || paperOverwrite !== undefined && (!paperOverwrite || typeof paperOverwrite.paper_id !== 'string'
      || !digest(paperOverwrite.before_sha256?.en) || !digest(paperOverwrite.before_sha256?.['zh-CN']))) fail('RF_QUEUE_ENTRY_INVALID', { run });
  return { run, runRoot, resources, ...(generation === undefined ? {} : { generation }),
    ...(presentationAssetRegistrations === undefined ? {} : { presentationAssetRegistrations }),
    ...(user_corrections === undefined ? {} : { user_corrections }),
    ...(paperOverwrite === undefined ? {} : { paperOverwrite }) };
}

function validPublicationTools(summary) {
  const tools = summary.publication_tool_bindings;
  const filesystem = summary.publication_filesystem_basis;
  if (tools === undefined) return summary.historical_canvas_overrides === undefined && filesystem === undefined;
  const validTools = rows => Array.isArray(rows) && rows.length > 0
    && new Set(rows.map(row => row?.path)).size === rows.length
    && rows.every(row => isAbsolute(row?.path ?? '') && resolve(row.path) === row.path && digest(row.sha256)
      && Number.isSafeInteger(row.byte_length) && row.byte_length >= 0);
  const overrides = summary.historical_canvas_overrides;
  return tools && validTools(tools.publication) && validTools(tools.runtime)
    && digest(filesystem?.objects) && filesystem.parents && !Array.isArray(filesystem.parents) && typeof filesystem.parents === 'object'
    && Object.values(filesystem.parents).every(row => typeof row?.dev === 'string' && typeof row.ino === 'string')
    && overrides && typeof overrides === 'object' && !Array.isArray(overrides) && Object.values(overrides).every(digest);
}

function validateProposal(proposal, root) {
  if (proposal?.schema_version !== PROPOSAL || proposal.vault_root !== root
    || !['actual', 'synthetic'].includes(proposal.evidence_mode) || !Array.isArray(proposal.entries) || !proposal.entries.length) {
    fail('RF_QUEUE_PROPOSAL_INVALID');
  }
  if (proposal.queue_policy !== undefined && !['strict', 'independent'].includes(proposal.queue_policy)) {
    fail('RF_QUEUE_POLICY_INVALID');
  }
  if (proposal.members !== undefined && (!proposal.selection || !['runs', 'batch', 'all'].includes(proposal.selection.type)
    || !Array.isArray(proposal.members) || new Set(proposal.members.map(row => row?.run)).size !== proposal.members.length
    || proposal.members.some(row => !identifier(row?.run) || typeof row.status !== 'string'
      || row.unresolved_minor_issues !== undefined && !Array.isArray(row.unresolved_minor_issues))
    || !same(proposal.members.filter(row => row.status === 'ready').map(row => row.run),
      proposal.entries.map(row => row.input.run)))) fail('RF_QUEUE_SELECTION_INVALID');
  const runs = new Set(), papers = new Set(), generations = new Set();
  for (const { input, original } of proposal.entries) {
    const { run, user_corrections, paperOverwrite } = entryInput(input);
    const { summary, original_source: source } = original ?? {};
    const paths = new Set();
    if (runs.has(run) || typeof original?.paper_id !== 'string' || papers.has(original.paper_id)
      || summary?.run_id !== run || !same(summary.user_corrections ?? [], user_corrections ?? [])
      || !same(summary.paper_overwrite?.request, paperOverwrite)
      || !identifier(summary.generation) || generations.has(summary.generation)
      || !validPublicationTools(summary)
      || !digest(summary.hashes?.review_hash) || !digest(summary.hashes?.output_inventory_hash)
      || !digest(source?.recipe_fingerprint) || !digest(source?.candidate_fingerprint) || !digest(source?.reading_review_fingerprint)
      || !Array.isArray(summary.files) || !summary.files.length || summary.files.some(row => {
        const key = normalizeIndexPath(row.path).normalize('NFC').toLowerCase();
        const invalid = paths.has(key) || !kinds.has(row.kind) || !digest(row.byte_sha256)
          || row.before_sha256 !== null && !digest(row.before_sha256)
          || !Number.isSafeInteger(row.byte_length) || row.byte_length < 0;
        paths.add(key);
        return invalid;
      })) fail('RF_QUEUE_PROPOSAL_INVALID', { run });
    runs.add(run);
    papers.add(original.paper_id);
    generations.add(summary.generation);
  }
  return proposal;
}

function validateAuthorization(authorization, count) {
  if (!isReadingFirstPublicationAuthorization(authorization, count)) fail('RF_QUEUE_APPROVAL_REQUIRED');
}

function verifyApproval(record, root) {
  if (!record || record.proposal_sha256 !== sha(record.proposal)
    || !Number.isFinite(Date.parse(record.approved_at))) fail('RF_QUEUE_APPROVAL_CHANGED');
  validateProposal(record.proposal, root);
  validateAuthorization(record.authorization, record.proposal.entries.length);
  return record;
}

async function readState(root, directory) {
  const empty = { schema_version: PROFILE, vault_root: root, approvals: [], entries: [] };
  if (!directory) return empty;
  const path = join(directory, FILE);
  let bytes;
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || await realpath(path) !== path) fail('RF_QUEUE_PATH_INVALID');
    bytes = await readFile(path);
  } catch (error) { if (error.code === 'ENOENT') return empty; throw error; }
  const state = JSON.parse(bytes);
  if (state.schema_version !== PROFILE || state.vault_root !== root
    || !Array.isArray(state.entries) || !Array.isArray(state.approvals)) fail('RF_QUEUE_STATE_INVALID');
  const latest = new Map(), origin = new Map(), ids = new Set();
  for (const approval of state.approvals) {
    verifyApproval(approval, root);
    const id = approval.authorization.authorization_id;
    if (ids.has(id)) fail('RF_QUEUE_APPROVAL_CHANGED', { id });
    ids.add(id);
    for (const { input: { run } } of approval.proposal.entries) {
      latest.set(run, { id, approval_sha256: sha(approval) });
      if (!origin.has(run)) origin.set(run, approval);
    }
  }
  if (!same(state.entries.map(row => row.run), [...latest.keys()])) fail('RF_QUEUE_APPROVED_ORDER_CHANGED');
  const pending = [], positions = new Set();
  for (const [position, row] of state.entries.entries()) {
    const approval = latest.get(row.run);
    const predecessors = row.bypassed_runs ?? [];
    const allowsBypass = origin.get(row.run).proposal.queue_policy === 'independent';
    const illegalBypass = !Array.isArray(predecessors) || new Set(predecessors).size !== predecessors.length
      || predecessors.some(run => origin.get(run) !== origin.get(row.run))
      || predecessors.some(run => !state.entries.slice(0, position).some(previous => previous.run === run))
      || predecessors.length && !allowsBypass
      || predecessors.length && skipDependencies(origin.get(row.run), row.run, predecessors.map(run => ({ run }))).length > 0
      || !['published', 'applying'].includes(row.status) && row.status !== 'queued' && predecessors.length > 0
      || pending.length && ['published', 'applying'].includes(row.status)
        && pending.some(member => !predecessors.includes(member.run));
    if (row.authorization_id !== approval.id || row.approval_sha256 !== approval.approval_sha256
      || !['queued', 'deferred', 'applying', 'awaiting_reapproval', 'published'].includes(row.status)
      || row.status === 'applying' && !row.attempt
      || row.status === 'published' && row.result?.status !== 'committed'
      || row.status === 'deferred' && (!row.error?.code || row.attempt)
      || illegalBypass) {
      fail('RF_QUEUE_STATE_INVALID', { run: row.run });
    }
    if (row.actual_position !== undefined) {
      if (!allowsBypass || row.status !== 'published' || !Number.isSafeInteger(row.actual_position)
        || row.actual_position < 1 || positions.has(row.actual_position)) fail('RF_QUEUE_STATE_INVALID', { run: row.run });
      positions.add(row.actual_position);
    }
    if (row.status !== 'published') pending.push(row);
  }
  if (state.entries.filter(row => row.status === 'applying').length > 1) fail('RF_QUEUE_STATE_INVALID');
  return state;
}

async function writeState(directory, state, filename = FILE) {
  const temporary = join(directory, filename + '.' + randomUUID() + '.tmp');
  try {
    const handle = await open(temporary, 'wx');
    try { await handle.writeFile(json(state)); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, join(directory, filename));
  } finally {
    try { await unlink(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

async function lockedQueue(root, onWait, callback) {
  const directory = await queueLocation(root, { create: true });
  return withReadingRuntimeConsumer({ repoRoot: root, runId: 'publication-queue', runRoot: directory, onWait }, async () => {
    const state = await readState(root, directory);
    return callback(state, () => writeState(directory, state));
  });
}

async function waitForPublication(root, wait, recoverTransactionId) {
  for (;;) {
    const owner = await readBilingualPublicationLock(root);
    if (!owner) return;
    const { live, ...identity } = owner;
    if (!live) {
      if (owner.transaction_id === recoverTransactionId) return;
      fail('P22_VAULT_LOCKED', { ...identity, stale: true });
    }
    await wait({ lock: 'publication', ...identity });
  }
}

function captureFor(evidenceMode, captureSource) {
  if (captureSource !== undefined && (evidenceMode !== 'synthetic' || typeof captureSource !== 'function')) fail('RF_QUEUE_SCOPE_INVALID');
  return captureSource ?? captureCompletedReadingSessionPublicationSource;
}

const preparationName = id => 'preparation-' + id + '.json';
const preparationFile = /^preparation-[0-9a-f]{64}\.json$/;

async function preparationProgress(root, scope, evidenceMode, members) {
  const directory = await queueLocation(root, { create: true });
  const id = sha({ scope, evidenceMode }).slice(7);
  const filename = preparationName(id), path = join(directory, filename);
  const started = Date.now();
  const history = new Map();
  try {
    const stat = await lstat(path);
    if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && await realpath(path) === path) {
      const previous = JSON.parse(await readFile(path));
      if (previous.scope_sha256 === id && previous.vault_root === root && Array.isArray(previous.members)) {
        for (const row of previous.members) if (identifier(row.run) && row.basis) history.set(row.run, row.basis);
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  const state = { schema_version: 'reading-first-publication-preparation-1.0', vault_root: root, scope, scope_sha256: id,
    evidence_mode: evidenceMode, pid: process.pid, started_at: new Date(started).toISOString(), status: 'preparing' };
  const update = async ({ phase, run_id, status, error } = {}) => {
    Object.assign(state, { phase, run_id, status: status ?? 'preparing', ...(error ? { error } : {}),
      updated_at: new Date().toISOString(), elapsed_ms: Date.now() - started,
      members: members.map(({ run, status, paper_id, basis, error, previous_preparation }) =>
        ({ run, status, paper_id, basis, error, previous_preparation })) });
    await writeState(directory, state, filename);
  };
  return { id, history, update };
}

export async function readReadingFirstPreparationProgress({ vaultRoot, preparationId } = {}) {
  const root = await rootFor(vaultRoot, 'actual'), directory = await queueLocation(root);
  if (preparationId !== undefined && !/^[0-9a-f]{64}$/.test(preparationId)) fail('RF_QUEUE_PREPARATION_ID_INVALID');
  if (!directory) return [];
  const names = preparationId ? [preparationName(preparationId)] : (await readdir(directory)).filter(name => preparationFile.test(name));
  const checked = [];
  for (const name of names) {
    const path = join(directory, name);
    try {
      const stat = await lstat(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || await realpath(path) !== path) continue;
      checked.push({ path, updated: stat.mtimeMs, id: name.slice(12, -5) });
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  checked.sort((a, b) => b.updated - a.updated);
  const rows = [];
  for (const record of checked.slice(0, 8)) {
    let value;
    try { value = JSON.parse(await readFile(record.path)); }
    catch (error) {
      if (error instanceof SyntaxError || error.code === 'ENOENT') continue;
      throw error;
    }
    if (value.schema_version !== 'reading-first-publication-preparation-1.0'
      || value.vault_root !== root || value.scope_sha256 !== record.id) continue;
    rows.push(value);
  }
  return rows;
}

/** Prepare exact inventories against current committed bytes and advisory inventories against preceding projected writes. */
export async function prepareReadingFirstPublicationQueue({ vaultRoot, entries, runs, batchId, all, queuePolicy,
  evidenceMode = 'actual', captureSource, onWait = () => {}, onPreparation = () => {} } = {}) {
  const root = await rootFor(vaultRoot, evidenceMode), capture = captureFor(evidenceMode, captureSource);
  const explicit = entries !== undefined;
  if (explicit && (runs !== undefined || batchId !== undefined || all !== undefined)) fail('RF_QUEUE_SELECTION_INVALID');
  if (explicit && (!Array.isArray(entries) || !entries.length)) fail('RF_QUEUE_PROPOSAL_INVALID');
  if (queuePolicy !== undefined && !['strict', 'independent'].includes(queuePolicy)) fail('RF_QUEUE_POLICY_INVALID');
  await waitForPublication(root, createReadingLockWait(onWait));
  const registered = await assertReadingFirstRegisteredSourcesCurrent({ vaultRoot: root });
  const queue = await readState(root, await queueLocation(root));
  const scope = explicit ? null : await locateReadingFirstPublicationRuns({ root, runs, batchId, all });
  const members = [], captured = [], rows = [], requests = [], metrics = [];
  let progress, progressError;
  if (scope) {
    try { progress = await preparationProgress(root, scope.selection, evidenceMode, members); }
    catch (error) { progressError = errorData(error); }
  }
  const updateProgress = async report => {
    try { await progress?.update(report); }
    catch (error) { progressError = errorData(error); progress = undefined; }
  };
  const chosen = explicit ? entries.map(entryInput) : scope.locations;
  const start = performance.now();
  let peakRss = process.memoryUsage.rss();
  const measure = async (run, phase, task) => {
    await updateProgress({ phase, run_id: run });
    await onPreparation({ run_id: run, phase, elapsed_ms: performance.now() - start,
      ...(progress ? { preparation_id: progress.id } : {}) });
    const phaseStart = performance.now();
    try { return await task(); } finally {
      peakRss = Math.max(peakRss, process.memoryUsage.rss());
      metrics.push({ run_id: run, phase, elapsed_ms: performance.now() - phaseStart });
    }
  };
  for (const selected of chosen) {
    const { run } = selected;
    const member = explicit ? { run, status: 'candidate', run_root: selected.runRoot }
      : await measure(run, 'discover', () => inspectReadingFirstPublicationRun({ root, location: selected,
        queue, registered, evidenceMode, testCapture: Boolean(captureSource) }));
    members.push(member);
    if (member.status !== 'candidate') continue;
    try {
      const source = await measure(run, 'restore_checkpoint', () => capture({ run, runRoot: member.run_root, vaultRoot: root }));
      const data = await inspectReadingFirstPublicationSource(source);
      if (data.origin !== 'live' || data.identity.run_id !== run) fail('RF_ONE_STEP_RUN_MISMATCH', { run });
      const paperId = data.identity.paper_id;
      member.paper_id = paperId;
      member.basis = { candidate: data.candidate.presentation_fingerprint, review: data.reading_review_fingerprint,
        recipe: data.recipe.recipe_fingerprint };
      member.unresolved_minor_issues = data.unresolved_minor_issues ?? [];
      if (!explicit && queue.approvals.some(approval => approval.proposal.entries.some(item => item.original.paper_id === paperId
        && item.input.run !== run && queue.entries.some(row => row.run === item.input.run && row.status !== 'published')))) {
        member.status = 'conflict';
        member.error = { code: 'RF_QUEUE_PAPER_ALREADY_ENQUEUED', details: { paper_id: paperId } };
        continue;
      }
      const existing = registered?.generation.papers.find(row => row.paper_id === paperId);
      if (existing && (existing.run_id === run || !explicit || !selected.paperOverwrite)) {
        member.status = 'conflict';
        member.error = { code: existing.run_id === run ? 'RF_QUEUE_RUN_ALREADY_PUBLISHED' : 'RF_QUEUE_REGISTERED_PAPER_REQUIRES_OVERWRITE',
          details: { paper_id: paperId, registered_run: existing.run_id } };
        continue;
      }
      captured.push({ member, source, input: explicit ? selected : { run, runRoot: member.run_root } });
    } catch (error) {
      if (vaultFault(error.code)) throw error;
      member.status = error.code === 'READING_FIRST_PUBLICATION_NOT_READY' ? 'not_ready' : 'unavailable';
      member.error = errorData(error);
    }
  }
  const byPaper = new Map();
  for (const row of captured) {
    const group = byPaper.get(row.member.paper_id) ?? [];
    group.push(row.member.run);
    byPaper.set(row.member.paper_id, group);
  }
  const resolved = [];
  for (const { source, member, input: selected } of captured) {
    const conflicting = byPaper.get(member.paper_id);
    if (conflicting.length > 1) {
      member.status = 'conflict';
      member.error = { code: 'RF_QUEUE_MULTIPLE_CANDIDATES_FOR_PAPER', details: { paper_id: member.paper_id, runs: conflicting } };
      continue;
    }
    try {
      let resources = selected.resources;
      if (!captureSource || !explicit) {
        const { resolvePublicationResources } = await import('./reading-resource-handoff.mjs');
        const result = await measure(member.run, 'resource_preflight', () => resolvePublicationResources({
          source, vaultRoot: root, run: member.run, resources, presentationAssetRegistrations: selected.presentationAssetRegistrations,
        }));
        resources = result.resources;
        if (result.metrics) metrics.push({ run_id: member.run, phase: 'resource_handoff', ...result.metrics });
      }
      const input = entryInput({ ...selected, resources });
      member.basis.resource_inventory = sha(resources);
      const { run, runRoot, ...request } = input;
      resolved.push({ member, source, input, request });
    } catch (error) {
      if (vaultFault(error.code)) throw error;
      member.status = 'unavailable';
      member.error = errorData(error);
    }
  }
  const assertExplicitReady = () => {
    if (!explicit) return;
    const failures = members.filter(row => row.error);
    if (failures.length === 1) fail(failures[0].error.code, failures[0].error.details);
    if (failures.length) fail('RF_QUEUE_MEMBER_PREPARATION_FAILED', { members: failures });
  };
  assertExplicitReady();
  for (const { member, source, input, request } of resolved) {
    try {
      const original = await measure(member.run, 'exact_dry_run', () => inspectReadingFirstQueueCandidate({
        source, vaultRoot: root, evidenceMode, ...request, onPreparationPhase: metric => metrics.push({ run_id: member.run, ...metric }),
      }));
      if (original.summary.run_id !== member.run || original.paper_id !== member.paper_id) {
        fail('RF_ONE_STEP_RUN_MISMATCH', { run: member.run });
      }
      member.status = 'ready';
      member.unresolved_minor_issues = original.summary.unresolved_minor_issues ?? [];
      member.basis.approved_candidate_sha256 = sha(original.original_source);
      member.basis.previous_generation = original.summary.previous_generation;
      member.basis.publication_tools = sha(original.summary.publication_tool_bindings?.publication);
      member.basis.output_inventory = original.summary.hashes.output_inventory_hash;
      if (progress?.history.has(member.run)) {
        const oldBasis = progress.history.get(member.run);
        const fields = Object.keys(member.basis);
        const changed = fields.filter(key => Object.hasOwn(oldBasis, key) && oldBasis[key] !== member.basis[key]);
        const unfinished = fields.filter(key => !Object.hasOwn(oldBasis, key));
        member.previous_preparation = changed.length ? { status: 'stale', changed }
          : unfinished.length ? { status: 'incomplete', unfinished } : { status: 'same_reviewed_candidate' };
      }
      rows.push({ input, original });
      requests.push({ source, run: member.run, ...request });
    } catch (error) {
      if (vaultFault(error.code)) throw error;
      member.status = 'unavailable';
      member.error = errorData(error);
    }
  }
  assertExplicitReady();
  if (rows.length > 1) {
    try {
      const projected = await measure(null, 'batch_projection', () => projectReadingFirstPublicationQueue({ vaultRoot: root,
        requests, evidenceMode, ...(queuePolicy === 'independent' ? { checkDependencies: true } : {}),
        ...(!explicit ? { onMemberFailure: ({ run }, error) => {
          if (vaultFault(error.code)) return false;
          const member = members.find(row => row.run === run);
          member.status = 'unavailable';
          member.error = errorData(error);
          return true;
        } } : {}),
      }));
      const first = projected.find(Boolean);
      if (first && rows.some(row => row.original.summary.previous_generation !== first.summary.previous_generation)) {
        fail('RF_QUEUE_PREPARATION_BASE_CHANGED');
      }
      for (let index = rows.length - 1; index >= 0; index--) {
        if (projected[index]) rows[index].projected = projected[index];
        else rows.splice(index, 1);
      }
    } catch (error) {
      await updateProgress({ status: 'failed', phase: 'batch_projection', error: errorData(error) });
      throw error;
    }
  }
  await updateProgress({ status: rows.length ? 'awaiting_approval' : 'no_ready_candidates' });
  const basis = { ...(scope ? { selection: scope.selection, members,
    ...(scope.configuration_error ? { configuration_error: scope.configuration_error } : {}) } : {}), preparation_metrics: {
    elapsed_ms: performance.now() - start, observed_peak_rss_bytes: peakRss, stages: metrics,
  }, ...(progress ? { preparation_id: progress.id } : {}), ...(progressError ? { preparation_progress_error: progressError } : {}),
  business_writes: 0, model_calls: 0 };
  if (!rows.length) return { ok: true, status: 'no_ready_candidates', ...basis };
  const scopeMembers = members.filter(member => member.status !== 'published' && (!all || member.paper_id))
    .map(({ basis: _basis, previous_preparation: _previous, ...member }) => member);
  const proposal = validateProposal({ schema_version: PROPOSAL, vault_root: root, evidence_mode: evidenceMode, entries: rows,
    ...(scope ? { selection: scope.selection, members: scopeMembers } : {}), ...(queuePolicy ? { queue_policy: queuePolicy } : {}) }, root);
  return { ok: true, status: 'awaiting_approval', proposal, proposal_sha256: sha(proposal), ...basis };
}

function originApproval(state, run) {
  return state.approvals.find(item => item.proposal.entries.some(entry => entry.input.run === run));
}

async function recordMinorScope(root, record, originId) {
  const { recordReadingMinorPublicationScope } = await import('./reading-minor-corrections.mjs');
  const members = record.proposal.members ?? record.proposal.entries.map(({ input, original }) => ({
    run: input.run, unresolved_minor_issues: original.summary.unresolved_minor_issues ?? [],
  }));
  return recordReadingMinorPublicationScope({ vaultRoot: root, authorization: record.authorization, members,
    evidenceMode: record.proposal.evidence_mode, replacesAuthorizationId: originId });
}

function precedingMinorScope(state, record) {
  const approvedRuns = new Set(record.proposal.entries.map(row => row.input.run));
  return state.approvals.find(item => (item.proposal.members ?? item.proposal.entries.map(row => ({ run: row.input.run })))
    .some(row => approvedRuns.has(row.run)))?.authorization.authorization_id;
}

async function advanceMinorScope(root, result, { evidenceMode, proposeMinorCorrections, authorizationId }) {
  const selected = new Set(authorizationId ? [authorizationId] : []);
  try {
    if (result.published?.length) {
      const state = await readState(root, await queueLocation(root));
      for (const row of result.published) {
        const origin = state.approvals.find(approval => (approval.proposal.members
          ?? approval.proposal.entries.map(({ input }) => ({ run: input.run }))).some(member => member.run === row.run_id));
        if (origin) selected.add(origin.authorization.authorization_id);
      }
    }
    const { advanceReadingMinorCorrections } = await import('./reading-minor-corrections.mjs');
    const outcomes = [];
    for (const id of selected) outcomes.push(...await advanceReadingMinorCorrections({ vaultRoot: root, evidenceMode,
      propose: proposeMinorCorrections, authorizationId: id }));
    if (selected.size) result = { ...result, minor_corrections: outcomes };
  } catch (error) {
    return { ...result, minor_corrections: { status: 'retryable', error: errorData(error) } };
  }
  try {
    const { advanceEvalRetention } = await import('./reading-eval-retention.mjs');
    const eval_retention = await advanceEvalRetention({ vaultRoot: root, authorizationIds: selected,
      evidenceMode, retryPending: !selected.size });
    return eval_retention.length ? { ...result, eval_retention } : result;
  } catch (error) {
    return { ...result, eval_retention: [{ status: 'retryable', error: errorData(error) }] };
  }
}

/** Append the approved order, or replace the precise member whose existing approval requires renewal. */
async function approveQueue({ vaultRoot, proposal, expectedProposalSha256, authorization, onWait = () => {} }, consume) {
  const root = await rootFor(vaultRoot, proposal?.evidence_mode);
  if (!digest(expectedProposalSha256) || sha(proposal) !== expectedProposalSha256) fail('RF_QUEUE_PROPOSAL_CHANGED');
  validateProposal(proposal, root);
  validateAuthorization(authorization, proposal.entries.length);
  const approved = { proposal: structuredClone(proposal), proposal_sha256: expectedProposalSha256,
    authorization: { authorization_id: authorization.authorization_id, user_reply: authorization.user_reply } };
  const { entries } = approved.proposal, authorizationId = approved.authorization.authorization_id;
  const persist = () => Promise.all(entries.map(({ input }) => persistReadingFirstQueueApproval(root, input.run, approved)));
  const approval_request_paths = await persist();
  return lockedQueue(root, onWait, async (state, save) => {
    await persist();
    const existing = state.approvals.find(row => row.authorization.authorization_id === authorizationId);
    if (existing) {
      const row = state.entries.find(item => item.run === entries[0].input.run);
      if (!consume || !same(existing.authorization, approved.authorization)
        || existing.proposal_sha256 !== expectedProposalSha256 || !row) {
        fail('RF_QUEUE_AUTHORIZATION_REUSED');
      }
      const owner = originApproval(state, row.run);
      let minor_scope;
      const priorScope = precedingMinorScope(state, existing);
      try { minor_scope = await recordMinorScope(root, existing, priorScope !== authorizationId ? priorScope : undefined); }
      catch (error) { minor_scope = { status: 'retryable', error: errorData(error) }; }
      const approvedRows = existing.proposal.entries.map(({ input }) => state.entries.find(item => item.run === input.run));
      if (approvedRows.every(item => item?.status === 'published')) return { ok: true, status: 'complete',
        published: approvedRows.map(item => ({ run_id: item.run, ...item.result })), approval_request_paths, minor_scope };
      if (row.status === 'awaiting_reapproval' && owner.proposal.queue_policy !== 'independent') {
        return { ...stop(row, row.status, row.error, []), approval_request_paths, minor_scope };
      }
      return { ...await consume(root, state, save), approval_request_paths };
    }
    const head = state.entries.find(row => row.status !== 'published');
    const target = entries.length === 1 && state.entries.find(row => row.run === entries[0].input.run);
    const originalApproval = target && originApproval(state, target.run);
    const replaced = target?.status === 'awaiting_reapproval' && !target.attempt
      && (target === head || originalApproval?.proposal.queue_policy === 'independent');
    if (replaced && (originalApproval.proposal.evidence_mode !== proposal.evidence_mode
      || originalApproval.proposal.entries.find(row => row.input.run === target.run)?.original.paper_id !== entries[0].original.paper_id)) {
      fail('RF_QUEUE_REAPPROVAL_SCOPE_CHANGED', { run: target.run });
    }
    if (!replaced && entries.some(({ input }) => state.entries.some(row => row.run === input.run))) fail('RF_QUEUE_RUN_ALREADY_ENQUEUED');
    if (entries.some(item => state.entries.some(row => row.run !== item.input.run && row.status !== 'published'
      && originApproval(state, row.run)?.proposal.entries.find(entry => entry.input.run === row.run)?.original.paper_id === item.original.paper_id))) {
      fail('RF_QUEUE_PAPER_ALREADY_ENQUEUED');
    }
    const record = { ...approved, approved_at: new Date().toISOString() };
    state.approvals.push(record);
    const approvalSha256 = sha(record);
    for (const { input: { run } } of entries) {
      const row = { run, status: 'queued', authorization_id: authorizationId, approval_sha256: approvalSha256 };
      if (replaced) state.entries[state.entries.indexOf(target)] = row;
      else state.entries.push(row);
    }
    await save();
    let minor_scope;
    const priorScope = precedingMinorScope(state, record);
    try { minor_scope = await recordMinorScope(root, record, priorScope !== authorizationId ? priorScope : undefined); }
    catch (error) { minor_scope = { status: 'retryable', error: errorData(error) }; }
    if (consume) return { ...await consume(root, state, save), approval_request_paths, minor_scope };
    return { ok: true, status: 'queued', proposal_sha256: expectedProposalSha256,
      runs: entries.map(row => row.input.run), approval_request_paths, minor_scope };
  });
}

export async function approveReadingFirstPublicationQueue(options = {}) {
  return approveQueue(options);
}

/** Record approval before waiting, then enqueue and consume under the same lock. */
export async function approveAndDrainReadingFirstPublicationQueue(options = {}) {
  let result = await approveQueue(options, (root, state, save) => drainQueue(root, state, save, {
    ...options, evidenceMode: options.proposal.evidence_mode,
  }));
  if (result.status === 'complete' && options.proposal.members?.some(member => member.status !== 'ready')) {
    const state = await readReadingFirstPublicationQueue({ vaultRoot: options.vaultRoot });
    const pending = options.proposal.members.filter(member => !state.entries.some(row => row.run === member.run && row.status === 'published'));
    if (pending.length) result = { ...result, status: 'request_incomplete', approved_scope_complete: true, pending_members: pending };
  }
  return advanceMinorScope(options.vaultRoot, result, { evidenceMode: options.proposal.evidence_mode,
    authorizationId: result.minor_scope?.authorization_id ?? options.authorization.authorization_id,
    proposeMinorCorrections: options.proposeMinorCorrections });
}

/** Read the queue without reconstructing a candidate, modifying a lock or opening any paper body. */
export async function readReadingFirstPublicationQueue({ vaultRoot } = {}) {
  const root = await rootFor(vaultRoot, 'actual');
  const directory = await queueLocation(root);
  return { ...await readState(root, directory), queue_path: directory ? join(directory, FILE) : null };
}

function stop(row, status, error, published) {
  return { ok: false, status, run_id: row.run, error: errorData(error), published };
}

const resolvedEntries = state => state.entries.filter(row => row.status === 'published').map(row => row.run);
const recoverableRunFault = code => ['ENOENT', 'EPERM', 'EBUSY', 'READING_FIRST_PUBLICATION_NOT_READY',
  'READING_RUNTIME_SNAPSHOT_MISSING', 'RF_PUBLICATION_RESOURCE_MISSING',
  'RF_PUBLICATION_RESOURCE_TARGET_CONFLICT', 'RF_PUBLICATION_RESOURCE_CHANGED',
  'READING_FIRST_PUBLICATION_DEPENDENCY_CHANGED'].includes(code);

function businessInventory(files) {
  return files.filter(row => !['active', 'index', 'manifest', 'commit'].includes(row.kind))
    .map(({ path, kind, byte_sha256, byte_length, before_sha256 }) => ({ path, kind, byte_sha256, byte_length, before_sha256 }));
}

function skipDependencies(cohort, run, blocked) {
  const intended = cohort.proposal.entries.find(row => row.input.run === run);
  if (!intended?.projected?.summary?.files || !Array.isArray(intended.projected.dependencies)) {
    return blocked.map(row => ({ run: row.run, reasons: [{ kind: 'projection_unavailable' }] }));
  }
  const dependencies = intended.projected.dependencies.filter(row => blocked.some(member => member.run === row.run));
  if (dependencies.length) return dependencies;
  // Identities, references, target preimages and output bytes must be the same
  // with or without the earlier hypothetical writes. Generation records are rebuilt under the normal apply preflight.
  if (!same(businessInventory(intended.original.summary.files), businessInventory(intended.projected.summary.files))) {
    return blocked.map(row => ({ run: row.run, reasons: [{ kind: 'business_inventory_depends_on_projection' }] }));
  }
  return [];
}

/** Run the durable head through the one-step publisher. The next row starts only after the current result is stored. */
export async function drainReadingFirstPublicationQueue({ vaultRoot, evidenceMode = 'actual', onWait = () => {}, ...options } = {}) {
  const root = await rootFor(vaultRoot, evidenceMode);
  const result = await lockedQueue(root, onWait, (state, save) => drainQueue(root, state, save, { ...options, evidenceMode, onWait }));
  return advanceMinorScope(root, result, { evidenceMode, proposeMinorCorrections: options.proposeMinorCorrections,
    authorizationId: options.authorizationId });
}

async function drainQueue(root, state, save, { evidenceMode, captureSource, onWait = () => {},
  onPrepared = () => {}, onPublished = () => {}, onPreparation = () => {} }) {
  const capture = captureFor(evidenceMode, captureSource), wait = createReadingLockWait(onWait);
  const published = [], blocked = [], skipped = [];
  const report = async (row, result) => {
    const owner = originApproval(state, row.run);
    if (owner.proposal.queue_policy === 'independent') row.actual_position = resolvedEntries(state).length + 1;
    row.status = 'published';
    row.result = result;
    delete row.error;
    await save();
    const item = { run_id: row.run, ...result };
    published.push(item);
    await onPublished(structuredClone(item));
  };
  const interrupted = state.entries.find(row => row.status === 'applying');
  // Reconcile registered attempts before opening any other transaction, including a recovered later member.
  const schedule = interrupted ? [interrupted, ...state.entries] : state.entries;
  rowLoop: for (const [index, row] of schedule.entries()) {
    if (row.status === 'published') continue;
    const cohort = originApproval(state, row.run);
    const canDefer = cohort.proposal.queue_policy === 'independent';
    if (blocked.length && blocked.some(previous => originApproval(state, previous.run) !== cohort)) break;
    if (row.status === 'awaiting_reapproval') {
      if (!canDefer) return stop(row, row.status, row.error, published);
      blocked.push(row);
      continue;
    }
    if (blocked.length && !row.attempt) {
      const dependencies = skipDependencies(cohort, row.run, blocked);
      for (const previous of blocked) {
        const current = state.approvals.find(approval => approval.authorization.authorization_id === previous.authorization_id);
        const previousInput = current.proposal.entries.find(entry => entry.input.run === previous.run);
        const originalInput = cohort.proposal.entries.find(entry => entry.input.run === previous.run);
        if (current !== cohort && !same(businessInventory(previousInput.original.summary.files), businessInventory(originalInput.original.summary.files))) {
          dependencies.push({ run: previous.run, reasons: [{ kind: 'predecessor_reapproval_changed_targets' }] });
        }
      }
      if (dependencies.length) {
        row.status = 'deferred';
        row.error = { code: 'RF_QUEUE_PREDECESSOR_DEFERRED', details: { dependencies } };
        delete row.bypassed_runs;
        await save();
        blocked.push(row);
        continue;
      }
    }
    const approval = state.approvals.find(item => item.authorization.authorization_id === row.authorization_id);
    if (approval.proposal.evidence_mode !== evidenceMode) fail('RF_QUEUE_SCOPE_INVALID');
    const { input, original } = approval.proposal.entries.find(item => item.input.run === row.run);
    const { run, runRoot, ...request } = input;
    if (row.status === 'deferred' && row.retry_generation) {
      row.status = 'queued';
      await save();
    }
    for (;;) {
      try { await waitForPublication(root, wait, row.attempt?.registration.transaction_id); }
      catch (error) { return stop(row, 'recovery_required', error, published); }
      if (row.attempt) {
        let recovery;
        try {
          recovery = await recoverRegisteredReadingFirstPublication({ vaultRoot: root, run, attempt: row.attempt,
            readExecution: async () => {
              if (captureSource) return undefined;
              return readReadingSessionExecution(runRoot);
            } });
        } catch (error) {
          if (error.code === 'P22_VAULT_LOCKED') {
            let owner;
            try { owner = await readBilingualPublicationLock(root); }
            catch (cause) { return stop(row, 'recovery_required', cause, published); }
            if (!owner || owner.live) continue;
          }
          return stop(row, 'recovery_required', error, published);
        }
        if (recovery.status === 'committed') { await report(row, recovery); break; }
        if (recovery.status !== 'rolled_back') return stop(row, 'recovery_required', { code: recovery.status, details: recovery }, published);
        (row.recovered_attempts ??= []).push({ ...row.attempt, recovery });
        delete row.attempt;
        row.status = 'queued';
        row.retry_generation = 'rf-queue-' + randomUUID();
        delete row.bypassed_runs;
        await save();
        if (row === interrupted && index === 0) continue rowLoop;
      }
      let current;
      try { current = await assertReadingFirstRegisteredSourcesCurrent({ vaultRoot: root }); }
      catch (error) { return stop(row, 'recovery_required', error, published); }
      if (current?.generation.papers.some(paper => paper.run_id === run)) {
        return stop(row, 'recovery_required', { code: 'RF_QUEUE_RUN_ALREADY_PUBLISHED' }, published);
      }
      let result;
      try {
        const source = await capture({ run, runRoot, vaultRoot: root });
        if (blocked.length) row.bypassed_runs = blocked.map(member => member.run);
        const binding = { queue_proposal_sha256: approval.proposal_sha256, queue_approval_sha256: row.approval_sha256,
          approved_position: approval.proposal.entries.findIndex(item => item.input.run === run) + 1 };
        result = await publishReadingFirstCandidate({ ...request, generation: row.retry_generation ?? original.summary.generation,
          source, vaultRoot: root, run, evidenceMode, authorization: approval.authorization,
          queuedApproval: { original, binding, count: approval.proposal.entries.length },
          onPrepared, onPreparationPhase: phase => onPreparation({ run_id: run, ...phase }), onRegistered: async attempt => {
            row.status = 'applying';
            row.attempt = attempt;
            await save();
          } });
      } catch (error) {
        if (row.attempt) return stop(row, 'recovery_required', error, published);
        result = { status: 'awaiting_reapproval', error: { code: error.code ?? error.message, details: error.details } };
      }
      if (result.status === 'committed') {
        if (row.bypassed_runs?.length) skipped.push({ run: row.run, bypassed_runs: row.bypassed_runs,
          reason: 'same_approval_independent_inventory' });
        await report(row, result);
        break;
      }
      if (result.error?.code === 'P22_VAULT_LOCKED') {
        let owner;
        try { owner = await readBilingualPublicationLock(root); }
        catch (error) { return stop(row, 'recovery_required', error, published); }
        if (owner && !owner.live) return stop(row, 'recovery_required', {
          code: 'P22_VAULT_LOCKED', details: owner,
        }, published);
        if (row.attempt) {
          // The low-level writer acquires its lock before opening a journal.
          (row.deferred_attempts ??= []).push({ ...row.attempt, error: result.error });
          delete row.attempt;
          row.retry_generation = 'rf-queue-' + randomUUID();
        }
        row.status = 'queued';
        delete row.bypassed_runs;
        await save();
        if (owner) await wait({ lock: 'publication', transaction_id: owner.transaction_id, pid: owner.pid });
        continue;
      }
      row.error = result.error;
      if (!row.attempt) {
        delete row.bypassed_runs;
        if (vaultFault(result.error?.code)) return stop(row, 'recovery_required', row.error, published);
        row.status = (canDefer || cohort.proposal.selection) && recoverableRunFault(result.error?.code) ? 'deferred' : 'awaiting_reapproval';
      }
      await save();
      if (row.attempt || !canDefer) {
        return { ...stop(row, row.attempt ? 'recovery_required' : row.status, row.error, published), result };
      }
      blocked.push(row);
      continue rowLoop;
    }
  }
  if (!blocked.length) return { ok: true, status: 'complete', published };
  return { ...stop(blocked[0], blocked[0].status, blocked[0].error, published), skipped,
    deferred: blocked.map(row => ({ run_id: row.run, status: row.status, error: row.error })) };
}
