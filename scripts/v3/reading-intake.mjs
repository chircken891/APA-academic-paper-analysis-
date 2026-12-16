import { randomUUID } from 'node:crypto';
import { link, lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { inspectApaConfig } from '../lib/apa-config.mjs';
import { isActiveReadingRole } from '../lib/reading-preflight.mjs';
import { validExternalApiBudget, validHostApiAuthorization } from '../apa-model-policy.mjs';
import { batchRecordHash, readBatchJson, readBatchRun, readBatchCheckpoint } from './reading-batch-summary.mjs';
import { closeReadingRuntimeRun, withReadingRuntimeConsumer } from './reading-runtime-cleanup.mjs';
import { readReadingRuntimeSnapshotReference, verifyReadingRuntimeSnapshot } from './reading-runtime-snapshot.mjs';
import { assertReadingSourceUnchanged } from './reading-source-policy.mjs';

export const INTAKE_PROFILE = 'reading-preparse-1.0';
const fail = (code, details) => { throw Object.assign(new Error(code), { code, details }); };
const id = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/i.test(value);
const text = value => typeof value === 'string' && value.trim();
const hash = value => batchRecordHash(JSON.stringify(value));
const control = (marker, name) => join(marker.run_root, 'control', name);
const runtime = marker => ({ repoRoot: marker.vault_root, runId: marker.run_id, runRoot: marker.run_root });
const now = () => new Date().toISOString();
const exists = path => lstat(path).then(stat => stat.isFile(), error => { if (error.code !== 'ENOENT') throw error; return false; });
const ended = new Set(['verified', 'parse-failed', 'stopped']);
const completed = new Set([...ended, 'result-pending-verification', 'source-language-required']);

// A reader sees the whole receipt, including when two host processes race to claim it.
async function once(path, data) {
  const temporary = path + '.' + randomUUID();
  await writeFile(temporary, JSON.stringify(data), { flag: 'wx' });
  try { await link(temporary, path); return true; }
  catch (error) { if (error.code !== 'EEXIST') throw error; return false; }
  finally { await unlink(temporary); }
}

export async function readIntakeMarker(vaultRoot, runRoot, reference) {
  if (!isAbsolute(runRoot ?? '') || !id(basename(runRoot)) || await realpath(runRoot) !== runRoot) fail('READING_INTAKE_PATH_INVALID');
  const runId = basename(runRoot);
  const ref = reference ?? readReadingRuntimeSnapshotReference({ repoRoot: vaultRoot, runId });
  if (!ref || ref.run_root !== runRoot) fail('READING_INTAKE_REFERENCE_INVALID', { runId });
  const started = await exists(join(runRoot, 'control', 'science-state.json'));
  if (!started && ref.pending_manifest) fail('READING_INTAKE_REFERENCE_INVALID', { runId });
  let marker;
  if (ref.intake_sha256) {
    const path = join(runRoot, 'control', 'reading-intake.json');
    if (await realpath(path) !== path || !(await lstat(path)).isFile()) fail('READING_INTAKE_PATH_INVALID');
    const bytes = await readFile(path);
    if (batchRecordHash(bytes) !== ref.intake_sha256) fail('READING_INTAKE_RECORD_INVALID');
    marker = JSON.parse(bytes);
    if (marker.batch_id || marker.schema_version !== 'reading-intake-1.0') fail('READING_INTAKE_RECORD_INVALID');
  } else marker = readBatchRun(runRoot, runId, ref.batch_run_sha256);
  const initial = [ref.manifest, ...(started ? ref.previous_manifests ?? [] : [])]
    .find(item => item.fingerprint === marker?.snapshot_fingerprint);
  if (marker?.intake_profile !== INTAKE_PROFILE || marker.run_id !== runId || marker.run_root !== runRoot
    || marker.vault_root !== vaultRoot || !initial || marker.code_root !== initial.code_root || marker.snapshot_hash !== initial.snapshot_hash
    || !marker.origin?.sessionID) fail('READING_INTAKE_RECORD_INVALID', { runId });
  return marker;
}

async function loadScope({ vaultRoot, batchId, runRoot }) {
  if (!isAbsolute(vaultRoot ?? '')) fail('READING_BATCH_ROOT_REQUIRED');
  const root = await realpath(vaultRoot);
  const target = runRoot && await readIntakeMarker(root, runRoot);
  if (target && batchId && target.batch_id !== batchId) fail('READING_INTAKE_MEMBER_INVALID');
  batchId ??= target?.batch_id;
  if (!batchId) {
    if (!target) fail('READING_INTAKE_TARGET_REQUIRED');
    return { root, target, markers: [target], origin: target.origin, base: control(target, 'intake-event') };
  }
  if (!id(batchId)) fail('READING_BATCH_ID_INVALID');
  const path = join(root, '.runtime', 'apa-reading-batches', batchId + '.json');
  const batch = await readBatchJson(path);
  if (batch?.schema_version !== 'reading-batch-1.0' || batch.intake_profile !== INTAKE_PROFILE || batch.batch_id !== batchId
    || batch.vault_root !== root || !batch.papers?.length || batch.members_hash !== hash(batch.papers.map(({ run_id, source_hashes }) => ({ run_id, source_hashes })))
    || batch.papers.some(row => !id(row.run_id) || row.run_root !== join(batch.runs_root, row.run_id))) fail('READING_BATCH_RECORD_INVALID');
  const markers = await Promise.all(batch.papers.map(async row => {
    if (row.status !== 'prepared') fail('READING_BATCH_PREPARATION_INCOMPLETE', { runId: row.run_id, status: row.status });
    const terminal = await readBatchJson(join(row.run_root, 'runtime-terminal.json'), 8192);
    if (terminal) {
      if (terminal.run_id !== row.run_id || !['terminated','completed_with_limits','published'].includes(terminal.status)
        || terminal.profile !== 'reading-runtime-cleanup-1.0') fail('READING_RUNTIME_TERMINAL_INVALID');
      return { ...row, terminal, vault_root: root };
    }
    const marker = await readIntakeMarker(root, row.run_root);
    if (marker.batch_id !== batchId || marker.members_hash !== batch.members_hash || marker.request_hash !== batch.request_hash
      || marker.snapshot_hash !== batch.snapshot_hash || !isDeepStrictEqual(marker.origin, batch.origin)
      || !isDeepStrictEqual(row.source_hashes, marker.sources.map(source => source.sha256))) fail('READING_INTAKE_MEMBER_INVALID');
    return marker;
  }));
  if (target && !markers.some(row => row.run_root === runRoot)) fail('READING_INTAKE_MEMBER_INVALID');
  return { root, batchId, target, markers, origin: batch.origin, base: path + '.event' };
}

async function parserFor(scope, write) {
  let first;
  for (const marker of scope.markers) {
    if (!marker.terminal && !await exists(control(marker, 'science-state.json'))) { first = marker; break; }
  }
  if (!first) return null;
  if (!write) return import('./reading-preparse.mjs');
  const ref = readReadingRuntimeSnapshotReference(runtime(first));
  verifyReadingRuntimeSnapshot({ ...runtime(first), manifest: ref.manifest });
  const config = inspectApaConfig({ repoRoot: scope.root });
  if (first.configuration_fingerprint !== config.fingerprint) fail('READING_INTAKE_CONFIG_CHANGED');
  return import(pathToFileURL(join(first.code_root, 'scripts', 'v3', 'reading-preparse.mjs')).href);
}

async function authorization(marker, language, supplement) {
  const path = control(marker, 'intake-authorization.json');
  const original = marker.options;
  const saved = await readBatchJson(path);
  if (saved && (saved.run_id !== marker.run_id || saved.original !== original.authorizationId || saved.source_hash !== marker.members_hash)) {
    fail('READING_INTAKE_APPROVAL_CONFLICT');
  }
  const extra = supplement ?? saved?.approval;
  if (extra && (!text(extra.messageID) || extra.hostApiAuthorization && !validHostApiAuthorization(extra.hostApiAuthorization)
    || extra.externalApiAuthorization && !validExternalApiBudget(extra.externalApiAuthorization))) fail('READING_INTAKE_APPROVAL_INVALID');
  const options = { ...original };
  for (const key of ['hostApiAuthorization','externalApiAuthorization']) if (extra?.[key]) options[key] = extra[key];
  const roles = Object.entries(marker.role_model_policy.roles).filter(([role]) => isActiveReadingRole(role, language, marker.presentation_mode));
  const host = roles.filter(([,route]) => route.host_api);
  const missing_roles = roles.filter(([role,route]) => route.inactive_host_api
    || route.host_api && !options.hostApiAuthorization?.roles.includes(role)
    || route.external_api && !options.externalApiAuthorization?.roles.includes(role)).map(([role]) => role);
  const missing_paths = host.length ? marker.sources.filter(row => !options.hostApiAuthorization?.read_paths.includes(row.path)).map(row => row.path) : [];
  if (missing_roles.length || missing_paths.length) return { status: 'authorization-required', missing_roles, missing_paths };
  if (supplement) {
    const record = { run_id: marker.run_id, original: original.authorizationId, source_hash: marker.members_hash, approval: supplement };
    if (!await once(path, record) && !isDeepStrictEqual(await readBatchJson(path), record)) fail('READING_INTAKE_APPROVAL_CONFLICT');
  }
  return { options };
}

function prompt(marker, attempt) {
  return ['请在独立会话认领这篇已核验的 APA 阅读，使用原授权、预算与代码快照。主文与附件归属已确认，沿用解析交接。',
    '先用 reading-intake-cli.mjs claim 绑定本会话，再按回执调用 reading-session-cli.mjs create 完成预检。遇到限流沿原动作恢复。',
    JSON.stringify({ batch_id: marker.batch_id, run_id: marker.run_id, run_root: marker.run_root, attempt,
      run_record: join(marker.run_root, 'reading-batch-run.json'), cli: join(marker.code_root, 'scripts', 'v3', 'reading-session-cli.mjs') })].join('\n');
}

async function inspectMember(marker, parser, action, input) {
  const row = { run_id: marker.run_id, run_root: marker.run_root };
  if (marker.terminal) return { ...row, status: 'stopped', terminal: marker.terminal.status };
  const claim = await readBatchJson(control(marker, 'intake-claim.json'));
  const checkpoint = await readBatchCheckpoint(marker.run_root, marker.run_id);
  const started = await exists(control(marker, 'science-state.json'));
  if (started) {
    if (claim?.run_id !== marker.run_id || claim.snapshot !== marker.snapshot_fingerprint) fail('READING_INTAKE_OWNER_CONFLICT');
    return { ...row, status: checkpoint?.status ?? 'science-started', parse_status: 'verified', attempt: claim.attempt,
      stage: checkpoint?.stage ?? 'science', science_started: true, claimed_by: claim.sessionID, checkpoint,
      source_paths: marker.sources.map(source => source.path) };
  }
  let state = await parser.readPreparse(marker);
  const stop = await readBatchJson(control(marker, 'intake-stop.json'));
  if (stop) {
    if (stop.run_id !== marker.run_id || stop.marker_hash !== hash(marker) || !text(stop.approval?.authorization_id)
      || !text(stop.approval?.user_reply)) fail('READING_INTAKE_APPROVAL_CONFLICT');
    return { ...row, status: state.safe_to_close ? 'stopped' : 'stop-pending', attempt: state.attempt,
      result_path: state.result_path, cleanup_pending: true };
  }
  if (action === 'start' && state.status === 'prepared') {
    marker.source_locations.forEach(assertReadingSourceUnchanged);
    state = await parser.startPreparse(marker);
  }
  if (action === 'next' && !started && ['result-pending-verification','source-language-required','verified'].includes(state.status)) {
    try {
      state = await parser.advancePreparse(marker, { confirmation: input.confirmations?.[marker.run_id] });
    } catch (error) {
      state = { ...state, status: 'reconcile', reason: error.code ?? error.message, details: error.details };
    }
  }
  const { status, attempt, result_path, sourceLanguage, reason, source_id, completed_at, details, job } = state;
  Object.assign(row, { status, attempt, result_path, sourceLanguage, reason, source_id, completed_at, details, job,
    parser_active: state.parser_active, process_log_path: state.process_log_path,
    sourceSha256: marker.sources[0].sha256, source_paths: marker.sources.map(source => source.path),
    ...(claim ? { claimed_by: claim.sessionID } : {}) });
  if (status === 'verified') {
    const permission = await authorization(marker, sourceLanguage, action === 'next' ? input.authorizations?.[marker.run_id] : undefined);
    if (permission.status) Object.assign(row, { ...permission, parse_status: 'verified' });
  }
  return row;
}

function intakeEventId(scope, papers) {
  const attempts = papers.map(row => [row.run_id, row.attempt ?? 1]);
  return hash([scope.root, scope.origin, scope.batchId, attempts]).slice(7);
}

async function eventState(base) {
  for (const stage of ['advanced','cancelled','failed','unknown','accepted','delivering','pending']) {
    const record = await readBatchJson(base + '.' + stage + '.json');
    if (record) return record;
  }
}

function withEventReceipt(result, delivery) {
  if (delivery?.delivery !== 'cancelled') return { ...result, delivery, wake: delivery };
  const { intake_profile, origin, batch_id, event_id, complete, papers } = result;
  return { intake_profile, origin, batch_id, status: 'cancelled', event_id, complete, ready: false, delivery, wake: delivery,
    papers: papers.map(({ dispatch_ready, startup_prompt, ...paper }) => paper) };
}

async function project(scope, parser, action, input) {
  if (action === 'next' && scope.batchId && input.authorizations) {
    const grants = new Map();
    for (const marker of scope.markers) {
      const approval = input.authorizations[marker.run_id];
      const grant = approval?.externalApiAuthorization;
      if (!grant || marker.terminal) continue;
      if (!validExternalApiBudget(grant) || !text(approval.messageID)) fail('READING_INTAKE_APPROVAL_INVALID');
      const evidence = approval.evidence?.externalApiAuthorization ?? approval;
      const explicitlyPerPaper = /^授权每篇 OpenCode Go 角色 /u.test(evidence.user_reply ?? '');
      const owner = explicitlyPerPaper ? { messageID: evidence.messageID, user_reply: evidence.user_reply }
        : { run_id: marker.run_id };
      const key = grant.authorization_id;
      if (scope.markers.some(row => row.run_id !== marker.run_id && row.options?.externalApiAuthorization?.authorization_id === key)
        || grants.has(key) && !isDeepStrictEqual(grants.get(key), owner)) fail('READING_BATCH_EXTERNAL_PER_PAPER_REQUIRED');
      grants.set(key, owner);
    }
    // A second request may arrive in another host process after the first member has started.
    for (const [key, owner] of grants) {
      const path = scope.base + '-external-' + hash(key).slice(7) + '.json';
      if (!await once(path, owner) && !isDeepStrictEqual(await readBatchJson(path), owner)) {
        fail('READING_BATCH_EXTERNAL_PER_PAPER_REQUIRED');
      }
    }
  }
  const papers = await Promise.all(scope.markers.map(marker => inspectMember(marker, parser, action, input)));
  const event_id = intakeEventId(scope, papers);
  const base = scope.base + '-' + event_id;
  const complete = papers.every(row => completed.has(row.parse_status ?? row.status));
  const ready = papers.every(row => ended.has(row.parse_status ?? row.status));
  const delivery = await eventState(base);
  const result = { intake_profile: INTAKE_PROFILE, origin: scope.origin, batch_id: scope.batchId, event_id, complete, papers };
  if (delivery?.delivery === 'cancelled') return withEventReceipt(result, delivery);
  const verified = ready && await readBatchJson(base + '.verified.json');
  if (ready && (action === 'next' || verified?.event_id === event_id)) {
    for (const [i,row] of papers.entries()) {
      if (scope.batchId && row.status === 'verified' && !row.science_started) {
        row.dispatch_ready = true;
        if (action === 'next' && !row.claimed_by) row.startup_prompt = prompt(scope.markers[i], row.attempt);
      }
    }
    if (action === 'next' && !verified) await once(base + '.verified.json', { event_id, verified_at: now() });
  }
  const status = !scope.batchId ? papers[0].status : papers.every(row => row.status === 'prepared') ? 'prepared'
    : papers.find(row => ['reconcile','source-language-required','authorization-required'].includes(row.status))?.status
    ?? (ready ? papers.some(row => (row.parse_status ?? row.status) === 'verified') ? 'verified' : papers.every(row => row.status === 'stopped') ? 'stopped' : 'parse-failed' : complete ? 'result-pending-verification' : 'await-parse');
  const file_count = new Set(papers.flatMap(row => row.source_paths ?? [])).size;
  const counts = { claimed: papers.filter(row => row.claimed_by).length, science_started: papers.filter(row => row.science_started).length };
  for (const paper of papers) counts[paper.status] = (counts[paper.status] ?? 0) + 1;
  return withEventReceipt({ ...result, ...(!scope.batchId ? papers[0] : {}), status, ready, counts, file_count }, delivery);
}

function eventRecord(scope, result, stage, fields = {}) {
  return { event_id: result.event_id, origin: scope.origin, vault_root: scope.root, batch_id: scope.batchId,
    members: result.papers.map(row => ({ run_id: row.run_id, attempt: row.attempt ?? 1 })),
    delivery: stage, at: now(), ...fields };
}

async function recordEvent(scope, result, stage, fields) {
  return once(scope.base + '-' + result.event_id + '.' + stage + '.json', eventRecord(scope, result, stage, fields));
}

async function claimMember(scope, parser, input, creating) {
  const marker = scope.target;
  if (!marker || !text(input.sessionID) || (scope.batchId ? input.sessionID === scope.origin.sessionID : input.sessionID !== scope.origin.sessionID)) {
    fail('READING_INTAKE_OWNER_INVALID');
  }
  const result = await project(scope, parser, 'status', input);
  const row = result.papers.find(item => item.run_id === marker.run_id);
  if (!result.ready || row.status !== 'verified' || scope.batchId && !row.dispatch_ready || row.science_started) {
    fail('READING_INTAKE_NOT_READY', { status: row.status, ready: result.ready, runId: row.run_id });
  }
  const state = await parser.verifyPreparse(marker);
  if (state.status !== 'verified') fail('READING_INTAKE_NOT_READY', { status: state.status });
  const permission = await authorization(marker, state.sourceLanguage);
  if (!permission.options) fail('READING_INTAKE_APPROVAL_REQUIRED', permission);
  const path = control(marker, 'intake-claim.json');
  const claim = { run_id: marker.run_id, attempt: state.attempt, sessionID: input.sessionID, snapshot: marker.snapshot_fingerprint };
  if (scope.batchId && !creating) {
    const owner = scope.base + '-session-' + hash(input.sessionID).slice(7) + '.json';
    if (!await once(owner, claim) && !isDeepStrictEqual(await readBatchJson(owner), claim)) fail('READING_INTAKE_OWNER_CONFLICT');
  }
  if (!creating) await once(path, { ...claim, claimed_at: now() });
  const saved = await readBatchJson(path);
  if (!saved || Object.keys(claim).some(key => saved[key] !== claim[key])) fail('READING_INTAKE_OWNER_CONFLICT');
  return { ...permission.options, status: 'verified', runId: marker.run_id, repoRoot: scope.root, runRoot: marker.run_root,
    intakeSessionID: input.sessionID, codeRoot: marker.code_root, sourceLanguage: state.sourceLanguage,
    scientificInput: state.scientificInput, sciencePayloads: state.sciencePayloads, parseRoot: state.parseRoot };
}

export async function validateIntakeCreation(marker, options) {
  const scope = await loadScope({ vaultRoot: marker.vault_root, runRoot: marker.run_root });
  const binding = await claimMember(scope, await parserFor(scope, true), { sessionID: options.intakeSessionID }, true);
  for (const key of ['sourceLanguage','scientificInput','sciencePayloads']) {
    if (!isDeepStrictEqual(binding[key], options[key])) fail('READING_INTAKE_HANDOFF_CHANGED', { key });
  }
  const approved = { ...marker.options };
  for (const key of ['hostApiAuthorization','externalApiAuthorization']) if (binding[key]) approved[key] = binding[key];
  return { ...marker, options: approved, parse_root: binding.parseRoot ?? marker.parse_root };
}

export async function runReadingIntake(action, input = {}) {
  if (action === 'prepare-selection') {
    const { prepareReadingIntakeSelection } = await import('./reading-intake-sources.mjs');
    return prepareReadingIntakeSelection(input);
  }
  if (action === 'prepare-single') {
    const { prepareSingleReading } = await import('./reading-batch.mjs');
    let row;
    try { row = await prepareSingleReading(input); }
    catch (error) {
      if (error.code !== 'APA_SKILL_UNAVAILABLE') throw error;
      return { status: 'setup-required', ...error.details, code: error.code, reason: error.code };
    }
    return runReadingIntake('status', { vaultRoot: input.vaultRoot, runRoot: row.run_root });
  }
  if (action === 'resume') action = 'next';
  if (['close','status','wake','ack','next'].includes(action) && input.runRoot) {
    const terminal = await readBatchJson(join(input.runRoot, 'runtime-terminal.json'), 8192);
    if (terminal) {
      const marker = await readBatchJson(join(input.runRoot, 'control', 'reading-intake.json')) ?? await readBatchJson(join(input.runRoot, 'reading-batch-run.json'));
      if (marker?.vault_root !== await realpath(input.vaultRoot) || marker.run_root !== input.runRoot
        || terminal.run_id !== marker.run_id || terminal.profile !== 'reading-runtime-cleanup-1.0') fail('READING_RUNTIME_TERMINAL_CONFLICT');
      if (action !== 'close') return { status: 'stopped', terminal, deliver: false, complete: true, ready: false,
        papers: [{ run_root: input.runRoot, run_id: marker.run_id, status: 'stopped', terminal: terminal.status }] };
      if (marker.origin.sessionID !== input.sessionID || terminal.authorization_id !== input.approval?.authorization_id
        || terminal.user_reply !== input.approval?.user_reply) fail('READING_RUNTIME_TERMINAL_CONFLICT');
      return closeReadingRuntimeRun({ ...runtime(marker), terminal });
    }
  }
  const scope = await loadScope(input);
  if (action !== 'status' && action !== 'claim' && scope.origin.sessionID !== input.sessionID) fail('READING_INTAKE_OWNER_INVALID');
  const parser = await parserFor(scope, !['status', 'ack', 'close'].includes(action));
  if (action === 'claim') return claimMember(scope, parser, input, false);
  if (action === 'close' || action === 'retry') {
    const marker = scope.target;
    if (!marker || !text(input.approval?.authorization_id) || !text(input.approval?.user_reply)) fail('READING_INTAKE_APPROVAL_REQUIRED');
    const options = runtime(marker);
    if (await exists(control(marker, 'science-state.json'))) fail('READING_INTAKE_SCIENCE_STARTED');
    const stopPath = control(marker, 'intake-stop.json');
    if (action === 'close') {
      const stop = { run_id: marker.run_id, marker_hash: hash(marker), approval: input.approval };
      if (!await once(stopPath, stop) && !isDeepStrictEqual(await readBatchJson(stopPath), stop)) fail('READING_RUNTIME_TERMINAL_CONFLICT');
      const previous = await project(scope, parser, 'status', input);
      if (!scope.batchId && previous.delivery?.delivery !== 'advanced') await recordEvent(scope, previous, 'cancelled');
      const pending = { status: 'stop-pending', run_id: marker.run_id, cleanup_pending: true };
      if (!(await parser.readPreparse(marker)).safe_to_close) return pending;
      return withReadingRuntimeConsumer(options, async () => {
        const state = await parser.readPreparse(marker);
        if (!state.safe_to_close || await exists(control(marker, 'science-state.json'))) fail('READING_INTAKE_BUSY');
        await once(control(marker, 'intake-close.json'), { run_id: marker.run_id, attempt: state.attempt, result_path: state.result_path,
          marker_hash: hash(marker), status: state.status, approval: input.approval, at: now() });
        return closeReadingRuntimeRun({ ...options, consumerHeld: true, terminal: { status: 'terminated',
          authorization_id: input.approval.authorization_id, user_reply: input.approval.user_reply } });
      }).catch(error => {
        if (error.code === 'READING_RUNTIME_CONSUMER_ACTIVE') return pending;
        throw error;
      });
    }
    if (await exists(stopPath)) fail('READING_SESSION_TERMINATED');
    const previous = await project(scope, parser, 'status', input);
    if (previous.status === 'cancelled') fail('READING_SESSION_TERMINATED');
    const failed = previous.papers.find(row => row.run_id === marker.run_id);
    if (failed?.status === 'parse-failed' && failed.attempt === input.approval.attempt) {
      failed.attempt++;
      previous.event_id = intakeEventId(scope, previous.papers);
      await recordEvent(scope, previous, 'pending');
    }
    await parser.retryPreparse(marker, { sessionID: input.sessionID, authorizationId: input.approval.authorization_id,
      userReply: input.approval.user_reply, attempt: input.approval.attempt });
    return project(scope, parser, 'status', input);
  }
  if (!['start','status','wake','ack','next'].includes(action)) fail('READING_INTAKE_ACTION_INVALID');
  if (action === 'start' || action === 'next') {
    const initial = await project(scope, parser, 'status', input);
    if (initial.status === 'cancelled') return initial;
    if (action === 'start' && !initial.delivery) await recordEvent(scope, initial, 'pending');
  }
  const result = await project(scope, parser, action, input);
  if (action === 'wake' || action === 'ack') {
    if (result.event_id !== input.event_id || !result.delivery) return { ...result, deliver: false, stale: true };
    let claimed = false;
    if (action === 'wake') {
      claimed = result.complete && result.delivery.delivery === 'pending' && result.papers.some(row => !row.science_started && row.status !== 'stopped')
        && await recordEvent(scope, result, 'delivering');
    } else {
      if (!['accepted','advanced','failed','unknown','cancelled'].includes(input.delivery)) fail('READING_INTAKE_RECEIPT_INVALID');
      await recordEvent(scope, result, input.delivery, { messageID: input.messageID, reason: input.reason });
    }
    const delivery = await eventState(scope.base + '-' + result.event_id);
    const response = withEventReceipt(result, delivery);
    return action === 'wake' ? { ...response, deliver: claimed && delivery?.delivery === 'delivering' } : response;
  }
  return result;
}
