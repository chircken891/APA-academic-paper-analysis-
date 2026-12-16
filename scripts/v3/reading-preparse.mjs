import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { APA_SCIENCE_ROLES } from '../apa-model-policy.mjs';
import { loadApaConfig } from '../lib/apa-config.mjs';
import { checkMineruRuntime } from '../lib/mineru-runtime.mjs';
import { BATCH_RUN_FILE } from './reading-batch-summary.mjs';
import { configuredMineruConfiguration, createConfiguredMineruPort } from './configured-reading.mjs';
import { verifyMineruOutputInventory } from './reading-eval-outputs.mjs';
import { readReadingRuntimeTerminal, withReadingRuntimeConsumer } from './reading-runtime-cleanup.mjs';
import { readReadingRuntimeSnapshotReference } from './reading-runtime-snapshot.mjs';
import { assertReadingSourceOutputPath, assertReadingSourceUnchanged, READ_ONLY_SOURCE_ACCESS } from './reading-source-policy.mjs';
import { fingerprintV3Json as fingerprint } from './semantic-package-validator.mjs';

export const READING_PREPARSE_PROFILE = 'reading-preparse-1.0';
const digits = /^[1-9]\d{0,14}$/u;
const identifier = /^[a-z0-9][a-z0-9_-]{0,95}$/u;
const languageValue = value => value === 'en' || value === 'zh-CN';
const nonempty = value => typeof value === 'string' && !!value.trim();
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const validSha = value => /^sha256:[a-f0-9]{64}$/u.test(value ?? '');
const iso = () => new Date().toISOString();
const fail = (code, details) => { throw Object.assign(new Error(code), { code, details }); };
const inside = (root, path) => {
  const child = relative(root, path);
  return child && !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
};

async function physical(path, type, create = false) {
  if (create) await mkdir(path).catch(error => { if (error.code !== 'EEXIST') throw error; });
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !(type === 'file' ? info.isFile() : info.isDirectory()) || await realpath(path) !== path) {
      fail('READING_PREPARSE_PATH_INVALID', { path });
    }
    return info;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function jsonFile(path) {
  if (!await physical(path, 'file')) return null;
  const bytes = await readFile(path);
  try { return { data: JSON.parse(bytes), sha256: sha(bytes) }; }
  catch { fail('READING_PREPARSE_RECORD_INVALID', { path }); }
}

// Use exclusive installation so readers never observe a half-written result.
async function saveRecord(path, body) {
  const staging = path + '.' + randomUUID() + '.tmp';
  await writeFile(staging, JSON.stringify({ fingerprint: fingerprint(body), body }) + '\n', { flag: 'wx' });
  try {
    await link(staging, path);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  } finally {
    await unlink(staging);
  }
}

async function recordAt(path) {
  const file = await jsonFile(path);
  if (!file) return null;
  if (!file.data?.body || file.data.fingerprint !== fingerprint(file.data.body)) fail('READING_PREPARSE_RECORD_INVALID', { path });
  return { data: file.data.body, sha256: file.sha256 };
}

async function readContext(repoRoot, runId) {
  const reference = readReadingRuntimeSnapshotReference({ repoRoot, runId });
  const runRoot = reference?.run_root;
  if (!runRoot || !isAbsolute(repoRoot) || resolve(repoRoot) !== repoRoot || !inside(repoRoot, runRoot)
    || !await physical(repoRoot, 'directory') || !await physical(runRoot, 'directory') || reference.pending_manifest) {
    fail('READING_PREPARSE_REFERENCE_INVALID', { run_id: runId });
  }
  const batch = reference.batch_run_sha256 !== undefined;
  const path = batch ? join(runRoot, BATCH_RUN_FILE) : join(runRoot, 'control', 'reading-intake.json');
  const saved = await jsonFile(path);
  const marker = saved?.data;
  if (!marker || saved.sha256 !== (batch ? reference.batch_run_sha256 : reference.intake_sha256)
    || marker.run_id !== runId || marker.run_root !== runRoot || marker.vault_root !== repoRoot
    || marker.intake_profile !== READING_PREPARSE_PROFILE || batch !== Boolean(marker.batch_id)
    || marker.snapshot_fingerprint !== reference.fingerprint || marker.snapshot_hash !== reference.snapshot_hash
    || marker.code_root !== reference.manifest.repo_root || !/^[a-f0-9]{64}$/u.test(marker.configuration_fingerprint ?? '')
    || !nonempty(marker.origin?.sessionID) || !nonempty(marker.origin?.activationMessageID)
    || !nonempty(marker.options?.authorizationId) || !isAbsolute(marker.parse_root ?? '')
    || resolve(marker.parse_root) !== marker.parse_root || !inside(repoRoot, marker.parse_root)
    || !marker.parser || Object.keys(marker.parser).sort().join(',') !== 'configPath,python,runtimeHome'
    || Object.values(marker.parser).some(value => typeof value !== 'string' || !isAbsolute(value))
    || marker.source_access !== READ_ONLY_SOURCE_ACCESS || !Array.isArray(marker.sources)
    || marker.sources[0]?.id !== 'paper' || !marker.sources[0]?.path?.match(/\.pdf$/iu)
    || !Array.isArray(marker.source_locations) || marker.source_locations.length !== marker.sources.length
    || new Set(marker.sources.map(source => source.id)).size !== marker.sources.length) {
    fail('READING_PREPARSE_MARKER_INVALID', { path });
  }
  for (const [index, source] of marker.sources.entries()) {
    const location = marker.source_locations[index];
    if (!identifier.test(source.id) || location.source_id !== source.id || source.path !== location.path
      || !validSha(source.sha256) || source.sha256 !== location.sha256 || source.byte_length !== location.byte_length
      || !Number.isSafeInteger(source.byte_length) || source.byte_length < 0) {
      fail('READING_PREPARSE_SOURCE_BINDING_INVALID', { path: source.path, source_id: source.id });
    }
  }
  const control = join(runRoot, 'control');
  return { marker, markerSha256: saved.sha256, reference, control, base: join(control, 'preparse'), location: { repoRoot, runRoot, runId } };
}

export async function readPreparseContext({ repoRoot, runId }) {
  return readContext(repoRoot, runId);
}

async function context(marker) {
  if (!marker || !isAbsolute(marker.vault_root ?? '') || !nonempty(marker.run_id)) fail('READING_PREPARSE_MARKER_INVALID');
  const ctx = await readContext(marker?.vault_root, marker?.run_id);
  if (fingerprint(ctx.marker) !== fingerprint(marker)) fail('READING_PREPARSE_MARKER_CHANGED', { run_id: marker.run_id });
  return ctx;
}

function attemptPaths(ctx, attempt) {
  const job = join(ctx.base, String(attempt));
  return { attempt, job, result_path: join(job, 'result.json'), requestPath: join(job, 'request.json'),
    startedPath: join(job, 'started.json'), handoffPath: join(job, 'handoff.json'),
    decisionPath: join(job, 'language.json'), processLog: join(job, 'process.log'),
    parseRoot: attempt === 1 ? ctx.marker.parse_root : join(ctx.marker.parse_root, '.preparse-attempts', String(attempt)) };
}

function matchFields(row, expected, path) {
  if (Object.entries(expected).some(([key, value]) => !Object.hasOwn(row, key) || fingerprint(row[key]) !== fingerprint(value))) {
    fail('READING_PREPARSE_RECORD_MISMATCH', { path });
  }
}

function requestScope(ctx, paths) {
  const { marker, markerSha256 } = ctx;
  return { profile: READING_PREPARSE_PROFILE, run_id: marker.run_id, batch_id: marker.batch_id ?? null,
    attempt: paths.attempt, marker_sha256: markerSha256, origin: marker.origin, parse_root: paths.parseRoot,
    authorization_id: marker.options.authorizationId, configuration_fingerprint: marker.configuration_fingerprint,
    snapshot_fingerprint: marker.snapshot_fingerprint, parser: marker.parser,
    sources: marker.sources.map(({ id, path, sha256, byte_length }) => ({ id, path, sha256, byte_length })) };
}

async function readRequest(ctx, paths) {
  const request = await recordAt(paths.requestPath);
  if (request) matchFields(request.data, requestScope(ctx, paths), paths.requestPath);
  return request;
}

async function readAttempt(ctx, attempt) {
  const paths = attemptPaths(ctx, attempt);
  if (!await physical(paths.job, 'directory')) return { paths, request: null };
  return { paths, request: await readRequest(ctx, paths) };
}

async function currentAttempt(ctx) {
  if (!await physical(ctx.base, 'directory')) return { paths: attemptPaths(ctx, 1), request: null };
  const numbers = (await readdir(ctx.base)).filter(name => digits.test(name)).map(Number).sort((a, b) => b - a);
  for (const attempt of numbers) {
    const found = await readAttempt(ctx, attempt);
    if (found.request) return found;
  }
  return { paths: attemptPaths(ctx, 1), request: null };
}

async function resultFor({ paths, request }) {
  const result = await recordAt(paths.result_path);
  if (!result) return null;
  const row = result.data;
  matchFields(row, { attempt: paths.attempt, request_sha256: request.sha256 }, paths.result_path);
  if (!['complete', 'parse-failed'].includes(row.status) || !Number.isFinite(Date.parse(row.finished_at))
    || !Array.isArray(row.receipts) || row.status === 'complete' && !row.receipts.length
    || row.status === 'parse-failed' && !nonempty(row.reason)) fail('READING_PREPARSE_RESULT_INVALID', { path: paths.result_path });
  if (row.failed_receipt) {
    const ref = row.failed_receipt;
    if (row.status !== 'parse-failed' || !request.data.sources.some(source => source.id === ref.source_id) || row.source_id !== ref.source_id) {
      fail('READING_PREPARSE_RESULT_INVALID', { path: paths.result_path });
    }
    const packetPath = join(paths.job, ref.source_id + '-request.json');
    const receiptPath = join(paths.job, ref.source_id + '-receipt.json');
    const packet = await recordAt(packetPath), saved = await recordAt(receiptPath);
    if (!saved || !packet || packet.sha256 !== ref.packet_sha256 || saved.sha256 !== ref.receipt_sha256
      || saved.data.packet_sha256 !== packet.sha256 || !nonempty(saved.data.failure?.message)) {
      fail('READING_PREPARSE_RECEIPT_MISMATCH', { path: receiptPath, source_id: ref.source_id });
    }
  }
  return result;
}

async function verifiedFor(paths, result, ctx) {
  const stored = await recordAt(paths.handoffPath);
  if (!stored) return null;
  if (!result || result.data.status !== 'complete') fail('READING_PREPARSE_HANDOFF_INVALID', { path: paths.handoffPath });
  matchFields(stored.data, { ...requestScope(ctx, paths), result_sha256: result.sha256 }, paths.handoffPath);
  if (!languageValue(stored.data.source_language) || !Array.isArray(stored.data.receipts)
    || !Number.isFinite(Date.parse(stored.data.verified_at))) fail('READING_PREPARSE_HANDOFF_INVALID', { path: paths.handoffPath });
  return stored;
}

async function readState(ctx, current) {
  const selected = current ?? await currentAttempt(ctx);
  const { paths, request } = selected;
  const { attempt, job, result_path } = paths;
  const short = { attempt, job, result_path,
    ...(request && await physical(paths.processLog, 'file') ? { process_log_path: paths.processLog } : {}) };
  if (await readReadingRuntimeTerminal(ctx.location)) return { ...short, status: 'stopped', safe_to_close: true };
  if (!request) return { ...short, status: 'prepared', safe_to_close: true };
  const result = await resultFor(selected);
  if (result) {
    const { finished_at, status, source_id, reason } = result.data;
    const terminal = { ...short, completed_at: finished_at, safe_to_close: true };
    if (status === 'parse-failed') return { ...terminal, status, reason, ...(source_id ? { source_id } : {}) };
    const handoff = await verifiedFor(paths, result, ctx);
    if (handoff) return { ...terminal, status: 'verified', sourceLanguage: handoff.data.source_language,
      handoff_path: paths.handoffPath, handoff_sha256: handoff.sha256 };
    const decision = await recordAt(paths.decisionPath);
    if (decision) {
      matchFields(decision.data, { result_sha256: result.sha256 }, paths.decisionPath);
      return { ...terminal, status: 'source-language-required', reason: decision.data.reason };
    }
    return { ...terminal, status: 'result-pending-verification' };
  }
  const started = await recordAt(paths.startedPath);
  if (started) {
    matchFields(started.data, { request_sha256: request.sha256 }, paths.startedPath);
    if (!Number.isSafeInteger(started.data.pid) || started.data.pid <= 0) fail('READING_PREPARSE_RECORD_INVALID', { path: paths.startedPath });
    try { process.kill(started.data.pid, 0); } catch (error) {
      if (error.code === 'ESRCH') {
        if (await resultFor(selected)) return readState(ctx, selected);
        return { ...short, status: 'reconcile', reason: 'READING_PREPARSE_PROCESS_EXITED', safe_to_close: false };
      }
      if (error.code !== 'EPERM') throw error;
    }
  } else if (Date.now() - Date.parse(request.data.requested_at) > 30000) {
    return { ...short, status: 'reconcile', reason: 'READING_PREPARSE_START_UNCONFIRMED', safe_to_close: false };
  }
  return { ...short, status: 'await-parse', safe_to_close: false, parser_active: started ? true : 'unknown' };
}

export async function readPreparse(marker) {
  return readState(await context(marker));
}

function assertConfiguration(ctx) {
  if (loadApaConfig({ repoRoot: ctx.location.repoRoot }).fingerprint !== ctx.marker.configuration_fingerprint) {
    fail('READING_PREPARSE_CONFIGURATION_CHANGED', { run_id: ctx.marker.run_id });
  }
}

async function launchWorker({ marker }, paths) {
  const log = await open(paths.processLog, 'wx');
  try {
    const child = spawn(process.execPath, [join(marker.code_root, 'scripts', 'v3', 'reading-preparse-worker.mjs'),
      marker.vault_root, marker.run_id, String(paths.attempt)], {
      cwd: marker.vault_root, stdio: ['ignore', log.fd, log.fd], detached: true, windowsHide: true, shell: false,
    });
    await new Promise((yes, no) => { child.once('spawn', yes); child.once('error', no); });
    child.unref();
  } finally {
    await log.close();
  }
}

async function reserveAttempt(ctx, paths, approval) {
  assertConfiguration(ctx);
  ctx.marker.source_locations.forEach(assertReadingSourceUnchanged);
  for (const path of [paths.job, paths.parseRoot]) {
    assertReadingSourceOutputPath(path, ctx.marker.source_locations, { tree: true, vaultRoot: ctx.marker.vault_root });
  }
  await physical(ctx.control, 'directory', true);
  await physical(ctx.base, 'directory', true);
  await physical(paths.job, 'directory', true);
  const won = await saveRecord(paths.requestPath, { ...requestScope(ctx, paths), requested_at: iso(), ...(approval ? { retry_approval: approval } : {}) });
  const request = await readRequest(ctx, paths);
  if (!request || approval && fingerprint(request.data.retry_approval) !== fingerprint(approval)) {
    fail('READING_PREPARSE_ATTEMPT_CONFLICT', { path: paths.requestPath });
  }
  return { won, paths, request };
}

async function launchReserved(ctx, current, launch) {
  if (current.won) {
    try { await launch(ctx, current.paths); } catch (error) {
      await saveRecord(current.paths.result_path, { attempt: current.paths.attempt, request_sha256: current.request.sha256,
        status: 'parse-failed', receipts: [], reason: String(error.code ?? error.message).slice(0, 256), finished_at: iso() });
    }
  }
  return readState(ctx, current);
}

export async function startPreparse(marker, { launch = launchWorker } = {}) {
  const ctx = await context(marker);
  const original = await currentAttempt(ctx);
  if (original.request) return readState(ctx, original);
  const saved = await withReadingRuntimeConsumer({ ...ctx.location, onWait: () => {} }, async () => {
    const current = await currentAttempt(ctx);
    if (current.request || await readReadingRuntimeTerminal(ctx.location)) return current;
    return reserveAttempt(ctx, current.paths);
  });
  return launchReserved(ctx, saved, launch);
}

export async function retryPreparse(marker, approval, { launch = launchWorker } = {}) {
  const ctx = await context(marker);
  const { authorizationId, userReply, sessionID, attempt } = approval ?? {};
  if (!nonempty(authorizationId) || !nonempty(userReply) || sessionID !== marker.origin.sessionID
    || !Number.isSafeInteger(attempt) || attempt < 1 || attempt >= 10 ** 15 - 1) fail('READING_PREPARSE_RETRY_AUTHORIZATION_REQUIRED');
  const retry = { authorizationId, userReply, sessionID, attempt };
  const saved = await withReadingRuntimeConsumer({ ...ctx.location, onWait: () => {} }, async () => {
    const current = await currentAttempt(ctx);
    const state = await readState(ctx, current);
    if (current.paths.attempt === attempt + 1 && current.request?.data.retry_approval
      && fingerprint(current.request.data.retry_approval) === fingerprint(retry)) return current;
    if (current.paths.attempt !== attempt || state.status !== 'parse-failed') {
      fail('READING_PREPARSE_RETRY_NOT_AVAILABLE', { attempt, status: state.status });
    }
    return reserveAttempt(ctx, attemptPaths(ctx, attempt + 1), retry);
  });
  return launchReserved(ctx, saved, launch);
}

function parserPacket(ctx, paths, request, source, runtime) {
  const configuration = configuredMineruConfiguration({ parserOptions: ctx.marker.parser });
  return {
    run_id: ctx.marker.run_id, user_approval_id: ctx.marker.options.authorizationId, intended_evidence_tier: 'local_dispatch',
    source_id: source.id, source: { path: source.path, sha256: source.sha256, byte_length: source.byte_length },
    instruction_fingerprint: request.sha256, configuration_fingerprint: fingerprint(configuration),
    allowed_output_root: join(paths.parseRoot, source.id),
    backend: { identity: 'current-mineru', version: runtime.version, runtime_configuration_version: runtime.configVersion, configuration },
    endpoint: { value: null, egress: 'denied', retention: 'local_only' },
    host_action_scope: { action: 'run_current_mineru', permitted_result_fields: ['parser_version', 'output_inventory'] },
    expected_resource_fields: ['elapsed_ms'], requested_model: null, observed_model: 'unknown',
    estimate: { value: 1, unit: 'runs' }, approved_budget_cap: { value: 1, unit: 'runs' }, retry_allowance: 0,
  };
}

export async function runPreparseWorker(marker, attempt, { dependencies } = {}) {
  const ctx = await context(marker);
  if (!Number.isSafeInteger(attempt) || attempt < 1) fail('READING_PREPARSE_REQUEST_REQUIRED');
  const current = await readAttempt(ctx, attempt);
  if (!current.request) fail('READING_PREPARSE_REQUEST_REQUIRED');
  const { paths, request } = current;
  return withReadingRuntimeConsumer({ ...ctx.location, onWait: () => {} }, async () => {
    if (await readReadingRuntimeTerminal(ctx.location) || (await currentAttempt(ctx)).paths.attempt !== attempt) return null;
    if (await resultFor(current) || !await saveRecord(paths.startedPath, { request_sha256: request.sha256, pid: process.pid, started_at: iso() })) return null;
    const prepared = { paths: { runRoot: marker.run_root, parseRoot: paths.parseRoot }, parserOptions: marker.parser,
      runControl: { run_id: marker.run_id, reading_first_binding: { authorization_id: marker.options.authorizationId,
        configured_setup: { intake_profile: READING_PREPARSE_PROFILE, source_access: marker.source_access, source_locations: marker.source_locations,
          eval_retention: marker.eval_retention, knowledge_registry: { vault_root: marker.vault_root },
          paths: { parseRoot: paths.parseRoot, runRoot: marker.run_root } } } } };
    const port = createConfiguredMineruPort({ prepared, repoRoot: marker.vault_root, dependencies });
    const receipts = [];
    const base = { attempt, request_sha256: request.sha256, receipts };
    let sourceId, result, failedReceipt;
    try {
      assertConfiguration(ctx);
      const runtime = await (dependencies?.checkMineruRuntime ?? checkMineruRuntime)({ vaultRoot: marker.vault_root, ...marker.parser });
      if (!runtime.ok) fail('READING_PREPARSE_MINERU_UNAVAILABLE', { reason: runtime.reason });
      for (const source of marker.sources) {
        sourceId = source.id;
        const packet = parserPacket(ctx, paths, request, source, runtime);
        const packetPath = join(paths.job, source.id + '-request.json');
        if (!await saveRecord(packetPath, { packet })) fail('READING_PREPARSE_PACKET_ALREADY_ISSUED');
        const packetRecord = await recordAt(packetPath);
        const receiptPath = join(paths.job, source.id + '-receipt.json');
        let observed;
        try { observed = await port.run(packet); } catch (error) {
          const failure = { name: error?.name ?? 'Error', message: error?.message || String(error),
            ...(nonempty(error?.code) ? { code: error.code } : {}) };
          if (!await saveRecord(receiptPath, { packet_sha256: packetRecord.sha256, failure })) fail('READING_PREPARSE_RECEIPT_CONFLICT');
          const receipt = await recordAt(receiptPath);
          failedReceipt = { source_id: source.id, packet_sha256: packetRecord.sha256, receipt_sha256: receipt.sha256 };
          throw error;
        }
        if (!await saveRecord(receiptPath, { packet_sha256: packetRecord.sha256, observed })) fail('READING_PREPARSE_RECEIPT_CONFLICT');
        const receipt = await recordAt(receiptPath);
        receipts.push({ source_id: source.id, packet_sha256: packetRecord.sha256, receipt_sha256: receipt.sha256 });
      }
      result = { ...base, status: 'complete', finished_at: iso() };
    } catch (error) {
      result = { ...base, status: 'parse-failed', ...(sourceId ? { source_id: sourceId } : {}),
        ...(failedReceipt ? { failed_receipt: failedReceipt } : {}),
        reason: String(error?.code ?? error?.message ?? error).slice(0, 256),
        ...(error?.details?.reason ? { parser_reason: error.details.reason } : {}), finished_at: iso() };
    }
    // Record while the attempt still owns the runtime. Closing and another
    // attempt must wait for the consumer lock even after this result appears.
    if (!await saveRecord(paths.result_path, result)) fail('READING_PREPARSE_RESULT_CONFLICT', { path: paths.result_path });
    return result;
  });
}

function parserLanguage(content) {
  let han = 0, latin = 0;
  const english = new Set();
  for (const block of content.flat(1)) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    const text = block.text;
    han += (text.match(/\p{Script=Han}/gu) ?? []).length;
    latin += (text.match(/\p{Script=Latin}/gu) ?? []).length;
    if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)) return null;
    for (const match of text.matchAll(/\b(the|and|from|with|that|were|was|this|these|which|for|of|are|our|we)\b/giu)) english.add(match[0].toLowerCase());
  }
  if (han >= 30 && han * 3 > latin) return 'zh-CN';
  if (latin >= 60 && english.size >= 4 && han * 10 < latin) return 'en';
  return null;
}

async function verifyOutputs(ctx, current, result) {
  const { paths, request } = current;
  const { marker } = ctx;
  assertConfiguration(ctx);
  marker.source_locations.forEach(assertReadingSourceUnchanged);
  if (result.data.receipts.length !== marker.sources.length) fail('READING_PREPARSE_RECEIPT_COUNT_MISMATCH', { path: paths.result_path });
  const rows = [];
  let detectedLanguage, priorRuntime;
  for (const [index, source] of marker.sources.entries()) {
    const packetPath = join(paths.job, source.id + '-request.json');
    const receiptPath = join(paths.job, source.id + '-receipt.json');
    const packet = await recordAt(packetPath), receipt = await recordAt(receiptPath);
    const ref = result.data.receipts[index];
    if (!packet || !receipt || ref?.source_id !== source.id || ref.packet_sha256 !== packet.sha256
      || ref.receipt_sha256 !== receipt.sha256 || receipt.data.packet_sha256 !== packet.sha256) {
      fail('READING_PREPARSE_RECEIPT_MISMATCH', { path: receiptPath, source_id: source.id });
    }
    const recorded = packet.data.packet;
    const runtime = { version: recorded.backend?.version, configVersion: recorded.backend?.runtime_configuration_version };
    const expected = parserPacket(ctx, paths, request, source, runtime);
    const observed = receipt.data.observed;
    if (!nonempty(runtime.version) || !nonempty(runtime.configVersion)
      || priorRuntime !== undefined && fingerprint(runtime) !== fingerprint(priorRuntime)
      || fingerprint(expected) !== fingerprint(recorded) || observed?.run_id !== marker.run_id
      || observed.port !== 'current-mineru' || observed.output_path !== expected.allowed_output_root
      || observed.parser_version !== runtime.version || observed.runtime?.version !== runtime.version
      || observed.runtime.config_version !== runtime.configVersion) fail('READING_PREPARSE_RECEIPT_MISMATCH', { path: receiptPath, source_id: source.id });
    priorRuntime = runtime;
    const { content } = await verifyMineruOutputInventory(observed.output_path, observed.output_inventory);
    if (index === 0) detectedLanguage = parserLanguage(content);
    rows.push({ ...ref, inventory_sha256: fingerprint(observed.output_inventory), ...runtime,
      eval_output_registration: observed.eval_output_registration ?? { status: 'excluded', reason: 'eval-retention-not-bound' } });
  }
  return { receipts: rows, detectedLanguage };
}

function languageEvidence(ctx, detectedLanguage, confirmation) {
  const { marker } = ctx;
  const frozen = marker.options.sourceLanguage;
  if (confirmation !== undefined) {
    const { sessionID, messageID, sourceSha256, sourceLanguage } = confirmation ?? {};
    if (sessionID !== marker.origin.sessionID || !nonempty(messageID)
      || sourceSha256 !== marker.sources[0].sha256 || !languageValue(sourceLanguage)) fail('READING_PREPARSE_LANGUAGE_CONFIRMATION_INVALID');
    return { source_language: sourceLanguage, language_evidence: { basis: 'user-confirmed', detected: detectedLanguage, frozen: frozen ?? null,
      confirmation: { sessionID, messageID, sourceSha256, sourceLanguage } } };
  }
  if (frozen && detectedLanguage && frozen !== detectedLanguage) return { reason: 'READING_PREPARSE_LANGUAGE_CONFLICT' };
  if (!detectedLanguage) return { reason: 'READING_PREPARSE_LANGUAGE_UNRESOLVED' };
  return { source_language: detectedLanguage, language_evidence: { basis: 'main-mineru-content-list', detected: detectedLanguage } };
}

function projectHandoff(ctx, current, handoff, result) {
  const { marker } = ctx, { paths } = current;
  const relativeFiles = marker.sources.map(source => source.id + '/content_list.json');
  const files = relativeFiles.map(path => join(paths.parseRoot, path));
  const visualSourceIds = marker.sources.map(source => source.id);
  const scientificInput = { profile: 'reading-first-1.0', sources: marker.sources, role_artifacts: APA_SCIENCE_ROLES,
    identity: { run_id: marker.run_id, paper_id: marker.paper_id ?? 'pap_' + marker.sources[0].sha256.slice(7, 39) },
    context: 'Read the registered sources and verified MinerU content lists assigned to your role. Preserve source page and figure references.' };
  const sciencePayloads = Object.fromEntries(['evidence', 'methods', 'results', 'interpretation'].map(role => [role, {
    parser_files: files, external_api_parser_files: relativeFiles,
    ...(['evidence', 'methods'].includes(role) ? { visual_source_ids: visualSourceIds, external_api_visual_source_ids: visualSourceIds } : {}),
  }]));
  return { status: 'verified', attempt: paths.attempt, job: paths.job, result_path: paths.result_path, safe_to_close: true,
    completed_at: result.data.finished_at, handoff_path: paths.handoffPath, handoff_sha256: handoff.sha256,
    parseRoot: paths.parseRoot, sourceLanguage: handoff.data.source_language, scientificInput, sciencePayloads };
}

async function checkedHandoff(ctx, { confirmation, create = false } = {}) {
  const current = await currentAttempt(ctx);
  const status = await readState(ctx, current);
  if (!['result-pending-verification', 'source-language-required', 'verified'].includes(status.status)
    || !create && status.status !== 'verified') return status;
  const { paths } = current;
  const result = await resultFor(current);
  let handoff = await verifiedFor(paths, result, ctx);
  const { receipts, detectedLanguage } = await verifyOutputs(ctx, current, result);
  const earlier = handoff?.data.language_evidence?.confirmation;
  const language = languageEvidence(ctx, detectedLanguage, earlier ?? confirmation);
  if (earlier && confirmation && fingerprint(earlier) !== fingerprint(confirmation)) {
    fail('READING_PREPARSE_HANDOFF_ALREADY_VERIFIED', { path: paths.handoffPath });
  }
  const binding = { ...requestScope(ctx, paths), result_sha256: result.sha256 };
  if (!handoff && language.reason) {
    await saveRecord(paths.decisionPath, { result_sha256: result.sha256, reason: language.reason });
    return { ...status, status: 'source-language-required', reason: language.reason };
  }
  const proof = { ...binding, receipts, ...language };
  if (!handoff) {
    if (await readReadingRuntimeTerminal(ctx.location)) return readState(ctx, current);
    await saveRecord(paths.handoffPath, { ...proof, verified_at: iso() });
    handoff = await verifiedFor(paths, result, ctx);
  }
  matchFields(handoff.data, proof, paths.handoffPath);
  return projectHandoff(ctx, current, handoff, result);
}

export async function advancePreparse(marker, { confirmation } = {}) {
  return checkedHandoff(await context(marker), { confirmation, create: true });
}

export async function verifyPreparse(marker) {
  return checkedHandoff(await context(marker));
}
