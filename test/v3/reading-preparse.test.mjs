import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { prepareReadingBatch, prepareSingleReading } from '../../scripts/v3/reading-batch.mjs';
import { runReadingIntake } from '../../scripts/v3/reading-intake.mjs';
import { advancePreparse, readPreparse, retryPreparse, runPreparseWorker, verifyPreparse } from '../../scripts/v3/reading-preparse.mjs';
import { mockPreparse, simulatePreparse } from './helpers/preparse-fixture.mjs';

const dispatch = { tool: 'Agent', model_argument: 'model', effort_argument: 'effort', instruction_argument: 'prompt',
  task_name_argument: 'description', fresh_context: null, result_handle: { source: 'text', pattern: '"agent_id":"([^"]+)"' } };

async function fixture(t, { parse = 'parse' } = {}) {
  const base = await realpath(tmpdir());
  const vaultRoot = await mkdtemp(join(base, 'apa-preparse-'));
  t.after(async () => {
    assert.equal(await realpath(vaultRoot), vaultRoot);
    assert.equal(dirname(vaultRoot), base);
    await rm(vaultRoot, { recursive: true, force: true });
  });
  await mkdir(join(vaultRoot, 'config'));
  await mkdir(join(vaultRoot, 'Clippings'));
  const runtime = join(vaultRoot, 'mineru');
  const bin = join(runtime, 'venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, process.platform === 'win32' ? 'python.exe' : 'python'), 'fixture');
  await writeFile(join(runtime, 'config.yaml'), 'fixture');
  const choice = { mode: 'explicit', model: 'test-model', reasoning_effort: 'high' };
  const config = {
    schema_version: 'apa-local-config-1.0',
    models: { science: choice, overrides: {}, roles: Object.fromEntries(
      ['english-writer', 'chinese-writer', 'translation', 'reading-editor', 'independent-verifier'].map(role => [role, choice])) },
    paths: { runs: 'runs', parse, candidates: 'candidates' },
    parser: { runtime_home: runtime },
    reading: { source_language: 'en', presentation_mode: 'reading-editor' },
    writing_skills: Object.fromEntries(['nature-writing', 'nature-polishing', 'nature-shared', 'humanizer', 'humanizer-zh', 'stss']
      .map(key => [key, { enabled: false }])),
    host: { name: 'test-host', dispatch },
  };
  await writeFile(join(vaultRoot, 'config', 'apa.local.json'), JSON.stringify(config));
  const defaults = { authorizationId: 'approval-original', maxTotalCalls: 14, sessionContext: { model: 'test-model', effort: 'high' } };
  const origin = { sessionID: 'origin-session', activationMessageID: 'activation-message' };
  async function paper(runId, extra = {}) {
    const pdf = join(vaultRoot, 'Clippings', runId + '.pdf');
    const docx = join(vaultRoot, 'Clippings', runId + ' 补充.docx');
    await writeFile(pdf, 'synthetic main ' + runId);
    await writeFile(docx, 'synthetic DOCX ' + runId);
    return { runId, pdf, supplements: [docx], ...extra };
  }
  return { vaultRoot, defaults, origin, paper };
}

const read = async path => JSON.parse(await readFile(path));
const singleMarker = row => read(join(row.run_root, 'control', 'reading-intake.json'));
const batchMarker = row => read(join(row.run_root, 'reading-batch-run.json'));

test('preparse binds one PDF and its DOCX, keeps status read-only, and rejects tampered outputs', async t => {
  const { paper, ...base } = await fixture(t);
  const marker = await singleMarker(await prepareSingleReading({ ...base, paper: await paper('single') }));
  assert.equal((await readPreparse(marker)).status, 'prepared');
  assert.equal((await verifyPreparse(marker)).status, 'prepared');
  const calls = [];
  const complete = await simulatePreparse(marker, { calls });
  assert.equal(complete.status, 'result-pending-verification', JSON.stringify(complete));
  assert.deepEqual(calls, marker.sources.map(row => row.path));
  const resultBytes = await readFile(complete.result_path);
  assert.equal((await readPreparse(marker)).status, 'result-pending-verification');
  assert.deepEqual(await readFile(complete.result_path), resultBytes);
  await assert.rejects(readFile(join(complete.job, 'handoff.json')), { code: 'ENOENT' });
  const result = await advancePreparse(marker);
  assert.equal(result.status, 'verified');
  assert.equal(result.sourceLanguage, 'en');
  assert.deepEqual(result.scientificInput.sources, marker.sources);
  assert.deepEqual(result.sciencePayloads.evidence.external_api_parser_files, ['paper/content_list.json', 'supplement-1/content_list.json']);
  assert.deepEqual(await verifyPreparse(marker), result);
  assert.equal((await simulatePreparse(marker, { calls })).status, 'verified');
  assert.equal(calls.length, 2);
  assert.equal((await read(join(complete.job, 'paper-request.json'))).body.packet.user_approval_id, base.defaults.authorizationId);
  assert.equal((await read(join(complete.job, 'handoff.json'))).body.receipts[0].eval_output_registration.reason, 'parse-root-outside-eval-retention');
  for (const file of ['content_list.json', 'middle_json.json', 'images/panel.png']) {
    const path = join(result.parseRoot, 'supplement-1', file);
    const prior = await readFile(path);
    await writeFile(path, 'tampered');
    await assert.rejects(verifyPreparse(marker), error => error.code === 'READING_PREPARSE_OUTPUT_INVALID' && error.details.path === path);
    await writeFile(path, prior);
  }
  const extra = join(result.parseRoot, 'supplement-1', 'extra.json');
  await writeFile(extra, '{}');
  await assert.rejects(verifyPreparse(marker), error => error.code === 'READING_PREPARSE_OUTPUT_INVALID' && error.details.path === extra);
});

test('batch members retain their own receipts and failure attempt history', async t => {
  const { paper, ...base } = await fixture(t);
  const batch = await prepareReadingBatch({ ...base, batchId: 'mixed-batch',
    papers: [await paper('mixed-en'), await paper('mixed-zh', { sourceLanguage: 'en' })] });
  assert.deepEqual(batch.papers.map(row => row.status), ['prepared', 'prepared'], JSON.stringify(batch.papers));
  assert.equal(batch.papers[0].startup_prompt, undefined);
  const [first, second] = await Promise.all(batch.papers.map(batchMarker));
  await simulatePreparse(first);
  const state1 = await advancePreparse(first);
  assert.equal(state1.status, 'verified');
  const failed = await simulatePreparse(second, { failure: second.sources[1].path, language: 'zh-CN' });
  assert.equal(failed.status, 'parse-failed');
  assert.equal(failed.source_id, 'supplement-1');
  assert.equal(failed.reason, 'FIXTURE_MINERU_FAILED');
  const failedReceipt = await read(join(failed.job, 'supplement-1-receipt.json'));
  assert.equal(failedReceipt.body.failure.code, 'FIXTURE_MINERU_FAILED');
  assert.equal((await read(failed.result_path)).body.failed_receipt.packet_sha256, failedReceipt.body.packet_sha256);
  const failureBytes = await readFile(failed.result_path);
  const approval = { authorizationId: 'retry-approval', userReply: '重试第二篇', sessionID: base.origin.sessionID, attempt: 1 };
  const launch = (_ctx, { attempt }) => runPreparseWorker(second, attempt, { dependencies: mockPreparse({ language: 'zh-CN' }) });
  await assert.rejects(retryPreparse(second, { ...approval, sessionID: 'not-origin' }, { launch }), { code: 'READING_PREPARSE_RETRY_AUTHORIZATION_REQUIRED' });
  assert.equal((await retryPreparse(second, approval, { launch })).status, 'result-pending-verification');
  assert.equal((await retryPreparse(second, approval, { launch })).attempt, 2);
  assert.equal((await advancePreparse(second)).status, 'source-language-required');
  const confirmation = { sessionID: base.origin.sessionID, messageID: 'actual-user-confirmation',
    sourceSha256: second.sources[0].sha256, sourceLanguage: 'zh-CN' };
  await assert.rejects(advancePreparse(second, { confirmation: { ...confirmation, sourceSha256: first.sources[0].sha256 } }),
    { code: 'READING_PREPARSE_LANGUAGE_CONFIRMATION_INVALID' });
  const result2 = await advancePreparse(second, { confirmation });
  assert.equal(result2.sourceLanguage, 'zh-CN');
  assert.equal(result2.parseRoot, join(second.parse_root, '.preparse-attempts', '2'));
  assert.deepEqual(await readFile(failed.result_path), failureBytes);
  assert.deepEqual(await verifyPreparse(first), state1);
  assert.deepEqual(await verifyPreparse(second), result2);
  assert.equal((await read(join(result2.job, 'paper-request.json'))).body.packet.user_approval_id, base.defaults.authorizationId);
  const firstReceipt = await readFile(join(state1.job, 'paper-receipt.json'));
  await writeFile(join(result2.job, 'paper-receipt.json'), firstReceipt);
  await assert.rejects(verifyPreparse(second), { code: 'READING_PREPARSE_RECEIPT_MISMATCH' });
});

test('a pre-registered retry receipt cannot deliver until its request exists', async t => {
  const { paper, ...base } = await fixture(t);
  const modules = fileURLToPath(new URL('../', import.meta.resolve('ajv/package.json')));
  await symlink(modules, join(base.vaultRoot, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const batch = await prepareReadingBatch({ ...base, batchId: 'retry-batch',
    papers: [await paper('kept'), await paper('retry-target')] });
  const [first, second] = await Promise.all(batch.papers.map(batchMarker));
  const calls = [];
  await simulatePreparse(first, { calls });
  const failed = await simulatePreparse(second, { calls, failure: true });
  const target = { vaultRoot: base.vaultRoot, batchId: batch.batch_id, sessionID: base.origin.sessionID };
  const old = await runReadingIntake('start', target);
  const expected = attempt => createHash('sha256').update(JSON.stringify([base.vaultRoot, base.origin,
    batch.batch_id, [[first.run_id, 1], [second.run_id, attempt]]])).digest('hex');
  assert.equal(old.event_id, expected(1));
  const event_id = expected(2);
  const preRegistered = join(base.vaultRoot, '.runtime', 'apa-reading-batches', batch.batch_id + '.json.event-' + event_id + '.pending.json');
  const attemptTwo = join(dirname(failed.job), '2');
  const retry = { ...target, runRoot: second.run_root,
    approval: { authorization_id: 'retry-approved', user_reply: '重试第二篇', attempt: 1 } };

  const source = second.sources[0].path;
  const withheld = source + '.withheld';
  await rename(source, withheld);
  try {
    await assert.rejects(runReadingIntake('retry', retry), { code: 'READING_FIRST_SOURCE_CHANGED' });
  } finally {
    await rename(withheld, source);
  }
  const pendingBytes = await readFile(preRegistered);
  const pending = JSON.parse(pendingBytes);
  assert.equal(pending.event_id, event_id);
  assert.equal(pending.delivery, 'pending');
  assert.deepEqual(pending.members.map(row => [row.run_id, row.attempt]), [[first.run_id, 1], [second.run_id, 2]]);
  await assert.rejects(readFile(join(attemptTwo, 'request.json')), { code: 'ENOENT' });
  const unchanged = await runReadingIntake('status', target);
  assert.equal(unchanged.event_id, old.event_id);
  assert.deepEqual(unchanged.papers.map(row => row.attempt), [1, 1]);
  const premature = await runReadingIntake('wake', { ...target, event_id });
  assert.equal(premature.stale, true);
  assert.equal(premature.deliver, false);

  // Exercise the frozen retry reservation and substitute a synthetic worker for its process launch.
  const workers = [];
  const spawn = t.mock.method(childProcess, 'spawn', (command, args) => {
    assert.equal(command, process.execPath);
    assert.ok(args[0].endsWith('reading-preparse-worker.mjs'));
    assert.deepEqual(args.slice(1), [base.vaultRoot, second.run_id, '2']);
    const child = new EventEmitter();
    child.unref = () => {};
    workers.push(runPreparseWorker(second, 2, { dependencies: mockPreparse({ calls }) }));
    process.nextTick(() => child.emit('spawn'));
    return child;
  });
  syncBuiltinESMExports();
  try {
    const resumed = await runReadingIntake('retry', retry);
    assert.equal(resumed.event_id, event_id);
    assert.deepEqual(resumed.papers.map(row => row.attempt), [1, 2]);
    const stale = await runReadingIntake('wake', { ...target, event_id: old.event_id });
    assert.equal(stale.stale, true);
    assert.equal(stale.deliver, false);
    const repeated = await runReadingIntake('retry', retry);
    assert.equal(repeated.event_id, event_id);
    assert.equal(workers.length, 1);
    await Promise.all(workers);
    assert.equal((await runReadingIntake('status', target)).event_id, event_id);
    assert.deepEqual(await readFile(preRegistered), pendingBytes);
    assert.deepEqual(calls, [...first.sources, second.sources[0], ...second.sources].map(row => row.path));
    const wake = await runReadingIntake('wake', { ...target, event_id });
    assert.equal(wake.deliver, true);
    assert.equal((await runReadingIntake('wake', { ...target, event_id })).deliver, false);
    assert.equal(spawn.mock.callCount(), 1);
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
    await Promise.allSettled(workers);
  }
});

test('default Eval outputs record each parser scope and a missing referenced image blocks handoff', async t => {
  const { paper, ...base } = await fixture(t, { parse: 'Eval/apa-v3/parse' });
  const marker = await singleMarker(await prepareSingleReading({ ...base, paper: await paper('eval-records') }));
  const status = await simulatePreparse(marker, { image: 'images/unwritten.png' });
  assert.equal(status.status, 'result-pending-verification');
  const registrations = join(marker.run_root, 'control', 'eval-output-registrations');
  for (const source of marker.sources) {
    const { data } = await read(join(registrations, 'parse-' + source.id + '.json'));
    assert.equal(data.sourceId, source.id);
    assert.equal(data.packet.source_id, source.id);
    assert.equal(data.packet.allowed_output_root, join(marker.parse_root, source.id));
  }
  await assert.rejects(advancePreparse(marker), error => error.code === 'READING_PREPARSE_OUTPUT_INVALID'
    && error.details.path === join(marker.parse_root, 'paper', 'images', 'unwritten.png'));
  await assert.rejects(readFile(join(status.job, 'handoff.json')), { code: 'ENOENT' });
});
