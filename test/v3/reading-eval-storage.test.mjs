import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { reclaimEvalFiles } from '../../scripts/v3/reading-eval-storage.mjs';

const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const runId = 'sample';
const allow = async () => true;

async function fixture(t) {
  const repoRoot = await realpath(await mkdtemp(join(tmpdir(), 'apa-eval-storage-')));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const evalRoot = join(repoRoot, 'Eval', 'apa-v3');
  const runRoot = join(evalRoot, 'runs', runId);
  const retentionRoot = join(runRoot, 'eval-retention');
  await mkdir(runRoot, { recursive: true });
  const put = async (root, file, kind, content = 'retained evidence\n'.repeat(10000)) => {
    const path = join(root, file);
    const bytes = Buffer.from(content);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
    return { path, kind, sha256: sha(bytes), byte_length: bytes.length };
  };
  return {
    repoRoot, runRoot, retentionRoot,
    checkpoint: (number, content) => put(runRoot, `control/reading-checkpoint-${number}.json`, 'checkpoint', content),
    put,
    reclaim: (files, options = {}) => reclaimEvalFiles({ repoRoot, runRoot, runId, files, ...options }),
  };
}

test('preview verifies the source without writing an archive or deleting the original', async t => {
  const f = await fixture(t), row = await f.checkpoint(2);
  const result = await f.reclaim([row]);
  assert.equal(result.status, 'preview');
  assert.equal(result.rows[0].status, 'eligible');
  assert.equal(result.removed, 0);
  assert.ok(result.peak_additional_bytes > row.byte_length);
  await assert.rejects(readdir(f.retentionRoot), { code: 'ENOENT' });
  assert.equal(sha(await readFile(row.path)), row.sha256);
});

test('verified gzip is stored once and removed rows replay without repeated deletion', async t => {
  const f = await fixture(t);
  const checkpoint = await f.checkpoint(2);
  const preview = await f.put(join(f.repoRoot, 'Eval', 'apa-v3', 'reading', runId + '-r2'), 'preview.md', 'preview');
  const parse = await f.put(join(f.repoRoot, 'Eval', 'apa-v3', 'parse', runId), 'resource/png.txt', 'parse');
  const host = await f.put(f.runRoot, 'host/return.json', 'host');
  const files = [checkpoint, preview, parse, host];
  const result = await f.reclaim(files, { execute: true, checkGuard: allow });
  assert.equal(result.status, 'complete');
  assert.equal(result.removed, 4);
  assert.equal(result.newly_removed, 4);
  assert.equal(result.removed_bytes, 4 * checkpoint.byte_length);
  assert.ok(result.archive_bytes > 0 && result.archive_bytes < checkpoint.byte_length);
  assert.equal(result.newly_archived_bytes, result.archive_bytes);
  assert.equal(new Set(result.rows.map(row => row.archive_path)).size, 1);
  for (const row of result.rows) {
    const archive = await readFile(join(f.repoRoot, row.archive_path));
    assert.equal(sha(archive), row.archive_sha256);
    assert.equal(sha(gunzipSync(archive)), row.sha256);
    assert.equal(gunzipSync(archive).length, row.byte_length);
    await assert.rejects(readFile(row.path), { code: 'ENOENT' });
  }
  const retry = await f.reclaim(files, { execute: true, checkGuard: allow });
  assert.equal(retry.status, 'complete');
  assert.equal(retry.removed, 4);
  assert.equal(retry.newly_removed, 0);
  assert.equal(retry.newly_archived_bytes, 0);
  assert.equal(retry.archive_bytes, result.archive_bytes);
});

test('archive and deletion interruptions recover from immutable mappings', async t => {
  const f = await fixture(t);
  const first = await f.checkpoint(2, 'archive before interruption');
  const second = await f.checkpoint(3, 'rename before interruption');
  const third = await f.checkpoint(4, 'remove before result');
  for (const [row, interruption] of [[first, 'archived'], [second, 'claimed'], [third, 'removed']]) {
    const interrupted = await f.reclaim([row], {
      execute: true, checkGuard: allow,
      onBoundary(name) { if (name === interruption) throw new Error('test interruption'); },
    });
    assert.equal(interrupted.status, 'retryable', interruption);
    if (interruption === 'archived') assert.equal(sha(await readFile(row.path)), row.sha256);
    else await assert.rejects(readFile(row.path), { code: 'ENOENT' });
    const resumed = await f.reclaim([row], { execute: true, checkGuard: allow });
    assert.equal(resumed.status, 'complete', interruption);
    assert.equal(resumed.removed, 1);
    assert.equal(resumed.newly_removed, interruption === 'removed' ? 0 : 1);
    await assert.rejects(readFile(row.path), { code: 'ENOENT' });
  }
});

test('missing originals without a claim and changed archives remain retryable', async t => {
  const f = await fixture(t);
  const row = await f.checkpoint(1);
  const gone = { ...row, path: join(dirname(row.path), 'reading-checkpoint-2.json') };
  const missing = await f.reclaim([gone], { execute: true, checkGuard: allow });
  assert.equal(missing.status, 'retryable');
  assert.equal(missing.rows[0].code, 'READING_EVAL_SOURCE_MISSING');
  assert.equal(missing.removed, 0);

  const interrupted = await f.reclaim([row], {
    execute: true, checkGuard: allow,
    onBoundary(name) { if (name === 'archived') throw new Error('test interruption'); },
  });
  assert.equal(interrupted.status, 'retryable');
  await writeFile(join(f.repoRoot, interrupted.rows[0].archive_path), Buffer.from('broken archive'));
  const failed = await f.reclaim([row], { execute: true, checkGuard: allow });
  assert.equal(failed.status, 'retryable');
  assert.equal(failed.rows[0].code, 'READING_EVAL_ARCHIVE_CHANGED');
  assert.equal(sha(await readFile(row.path)), row.sha256);
});

test('guard denial preserves originals and preimage drift blocks retirement', async t => {
  const f = await fixture(t), row = await f.checkpoint(2);
  await assert.rejects(f.reclaim([row], { execute: true }), { code: 'READING_EVAL_GUARD_REQUIRED' });
  const denied = await f.reclaim([row], { execute: true, checkGuard: async () => false });
  assert.equal(denied.status, 'pending');
  assert.equal(sha(await readFile(row.path)), row.sha256);
  await assert.rejects(readdir(f.retentionRoot), { code: 'ENOENT' });
  const drift = await f.reclaim([row], {
    execute: true, checkGuard: allow,
    async onBoundary(name) { if (name === 'archived') await writeFile(row.path, 'new consumer output'); },
  });
  assert.equal(drift.status, 'retryable');
  assert.equal(drift.rows[0].code, 'READING_EVAL_SOURCE_CHANGED');
  assert.equal(await readFile(row.path, 'utf8'), 'new consumer output');
});

test('a new consumer restores a claim left by an interrupted process', async t => {
  const f = await fixture(t), row = await f.checkpoint(2);
  const interrupted = await f.reclaim([row], {
    execute: true, checkGuard: allow,
    onBoundary(name) { if (name === 'claimed') throw new Error('test interruption'); },
  });
  assert.equal(interrupted.status, 'retryable');
  await assert.rejects(readFile(row.path), { code: 'ENOENT' });
  const denied = await f.reclaim([row], { execute: true, checkGuard: async () => false });
  assert.equal(denied.status, 'pending');
  assert.equal(sha(await readFile(row.path)), row.sha256);
  const retried = await f.reclaim([row], { execute: true, checkGuard: allow });
  assert.equal(retried.removed, 1);
  assert.equal(retried.newly_archived_bytes, 0);
});

test('the prior runtime archive supplies recovery bytes without a second permanent copy', async t => {
  const f = await fixture(t), row = await f.checkpoint(2);
  const archive_path = `Eval/apa-v3/runs/${runId}/host/runtime-cleanup/${row.sha256.slice(7)}.bin`;
  await f.put(f.repoRoot, archive_path, 'host', await readFile(row.path));
  await writeFile(join(f.runRoot, 'runtime-cleanup.json'), JSON.stringify({
    profile: 'reading-runtime-cleanup-1.0', run_id: runId, status: 'complete',
    archives: [{ archive_path, encoding: 'raw', sha256: row.sha256,
      byte_length: row.byte_length, archive_sha256: row.sha256 }],
  }));
  const result = await f.reclaim([row], { execute: true, checkGuard: allow });
  assert.equal(result.removed, 1);
  assert.equal(result.newly_archived_bytes, 0);
  assert.equal(result.rows[0].archive_path, archive_path);
  assert.equal(result.rows[0].encoding, 'raw');
  assert.equal(sha(await readFile(join(f.repoRoot, archive_path))), row.sha256);
  assert.equal((await readdir(f.retentionRoot)).some(file => file.endsWith('.gz')), false);
  assert.equal((await f.reclaim([row], { execute: true, checkGuard: allow })).removed, 1);
});

test('insufficient disk space and a late consumer leave source bytes readable', async t => {
  const f = await fixture(t), row = await f.checkpoint(2);
  const statfs = t.mock.method(fs.promises, 'statfs', async () => ({ bavail: 0n, bsize: 4096n }));
  syncBuiltinESMExports();
  let full;
  try { full = await f.reclaim([row], { execute: true, checkGuard: allow }); }
  finally { statfs.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(full.status, 'retryable');
  assert.equal(full.rows[0].code, 'READING_EVAL_DISK_SPACE_REQUIRED');
  assert.equal(sha(await readFile(row.path)), row.sha256);
  assert.deepEqual(await readdir(f.retentionRoot), []);

  let calls = 0;
  const denied = await f.reclaim([row], { execute: true, checkGuard: async () => ++calls < 4 });
  assert.equal(denied.status, 'pending');
  assert.equal(denied.removed, 0);
  assert.equal(sha(await readFile(row.path)), row.sha256);
  assert.equal((await f.reclaim([row], { execute: true, checkGuard: allow })).removed, 1);
});

test('paths outside the run, PDFs, junctions and hard links stay in place', async t => {
  const f = await fixture(t);
  const checkpoint = await f.checkpoint(2);
  const outside = await f.put(f.repoRoot, 'Clippings/paper.md', 'preview');
  const pdf = await f.put(join(f.repoRoot, 'Eval', 'apa-v3', 'parse', runId), 'source.PDF', 'parse');
  const archive = await f.put(f.runRoot, 'host/runtime-cleanup/prior.bin', 'host');
  const previousHost = await f.put(f.runRoot, 'host/previous.bin', 'host');
  const extra = join(dirname(checkpoint.path), 'extra-link.json');
  await link(checkpoint.path, extra);
  const other = join(f.repoRoot, 'Eval', 'apa-v3', 'reading', runId);
  await mkdir(dirname(other), { recursive: true });
  await symlink(dirname(outside.path), other, 'junction');
  const linked = { ...outside, path: join(other, 'paper.md') };
  const rows = [checkpoint, outside, pdf, archive, linked];
  const blocked = await f.reclaim(rows, { execute: true, checkGuard: allow });
  assert.equal(blocked.status, 'retryable');
  assert.equal(blocked.removed, 0);
  assert.deepEqual(blocked.rows.map(row => row.code), rows.map(() => 'READING_EVAL_PATH'));
  for (const row of [...rows, previousHost]) assert.equal(sha(await readFile(row.path)), row.sha256);
});

test('a preview revision that matches a different run ID stays in place', async t => {
  const f = await fixture(t);
  await mkdir(join(dirname(f.runRoot), runId + '-r2'));
  const row = await f.put(join(f.repoRoot, 'Eval', 'apa-v3', 'reading', runId + '-r2'), 'preview.md', 'preview');
  const result = await f.reclaim([row], { execute: true, checkGuard: allow });
  assert.equal(result.status, 'retryable');
  assert.equal(result.rows[0].code, 'READING_EVAL_SHARED_PATH');
  assert.equal(sha(await readFile(row.path)), row.sha256);
});
