import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, lstatSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { mkdir, open, readFile, statfs, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';

const PROFILE = 'reading-eval-retention-file-1.0';
const digest = /^sha256:[a-f0-9]{64}$/u;
const identifier = /^[a-z0-9][a-z0-9_-]{0,95}$/iu;
const sha = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const json = value => JSON.stringify(value) + '\n';
const fail = (code, path) => { throw Object.assign(new Error(code), { code, path }); };

function components(root, path) {
  const part = relative(root, path);
  const names = part.split(sep);
  if (!part || isAbsolute(part) || names.some(name => !name || name === '.' || name === '..'
    || !name.isWellFormed() || /[<>:"/\\|?*\x00-\x1f\x7f]/u.test(name) || /[ .]$/u.test(name)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name))) fail('READING_EVAL_PATH', path);
  return names;
}

function state(root, path, directory = false) {
  const names = components(root, path);
  let cursor = root;
  let info;
  for (const [index, name] of names.entries()) {
    cursor = join(cursor, name);
    try { info = lstatSync(cursor, { bigint: true }); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    const folder = directory || index < names.length - 1;
    if (info.isSymbolicLink() || (folder ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)) {
      fail('READING_EVAL_PATH', cursor);
    }
  }
  if (realpathSync(path) !== path) fail('READING_EVAL_PATH', path);
  const identity = `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  return { identity, version: `${identity}:${info.size}:${info.ctimeNs}:${info.mtimeNs}`, size: Number(info.size) };
}

function bind({ repoRoot, runRoot, runId }) {
  if (typeof repoRoot !== 'string' || !isAbsolute(repoRoot) || resolve(repoRoot) !== repoRoot
    || typeof runId !== 'string' || !identifier.test(runId) || runRoot !== join(repoRoot, 'Eval', 'apa-v3', 'runs', runId)
    || realpathSync(repoRoot) !== repoRoot || !state(repoRoot, runRoot, true)) fail('READING_EVAL_RUN', runRoot);
  return { repoRoot, runRoot, runId, storage: join(runRoot, 'eval-retention') };
}

function target(ctx, row) {
  const { path, kind, sha256, byte_length } = row ?? {};
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path || /\.pdf$/iu.test(path)
    || !digest.test(sha256 ?? '') || !Number.isSafeInteger(byte_length) || byte_length < 0) fail('READING_EVAL_PATH', path);
  const names = components(ctx.repoRoot, path);
  const compare = (root, n) => names.slice(0, n).join(sep) === root;
  const runs = join('Eval', 'apa-v3', 'runs', ctx.runId);
  const valid = kind === 'checkpoint' && compare(join(runs, 'control'), 5)
      && names.length === 6 && /^reading-checkpoint-[1-9][0-9]*\.json$/u.test(names[5])
    || kind === 'host' && compare(join(runs, 'host'), 5) && names.length >= 6
      && names[5].toLowerCase() !== 'runtime-cleanup'
    || kind === 'parse' && compare(join('Eval', 'apa-v3', 'parse', ctx.runId), 4) && names.length >= 5
    || kind === 'preview' && compare(join('Eval', 'apa-v3', 'reading'), 3) && names.length >= 5
      && (names[3] === ctx.runId || names[3].startsWith(ctx.runId + '-r')
        && /^[1-9][0-9]*$/u.test(names[3].slice(ctx.runId.length + 2)));
  if (!valid) fail('READING_EVAL_PATH', path);
  if (kind === 'preview' && names[3] !== ctx.runId
    && state(ctx.repoRoot, join(ctx.repoRoot, 'Eval', 'apa-v3', 'runs', names[3]), true)) {
    fail('READING_EVAL_SHARED_PATH', path);
  }
  return Object.freeze({ path, kind, sha256, byte_length, original_path: names.join('/') });
}

async function ensureDirectory(ctx, path) {
  let cursor = ctx.repoRoot;
  for (const name of components(ctx.repoRoot, path)) {
    cursor = join(cursor, name);
    if (state(ctx.repoRoot, cursor, true)) continue;
    try { await mkdir(cursor); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (!state(ctx.repoRoot, cursor, true)) fail('READING_EVAL_PATH', cursor);
  }
}

function observeBytes({ limit = Infinity, code, path, forward = false }) {
  const hash = createHash('sha256');
  let length = 0;
  function absorb(chunk, done) {
    length += chunk.length;
    if (length > limit) return done(Object.assign(new Error(code), { code, path }));
    hash.update(chunk);
    return done(null, forward ? chunk : undefined);
  }
  return {
    stream: forward ? new Transform({ transform: (chunk, encoding, done) => absorb(chunk, done) })
      : new Writable({ write: (chunk, encoding, done) => absorb(chunk, done) }),
    result: () => ({ sha256: 'sha256:' + hash.digest('hex'), byte_length: length }),
  };
}

function matchBytes(observed, row, code, path) {
  if (observed.sha256 !== row.sha256 || observed.byte_length !== row.byte_length) fail(code, path);
}

async function verifySource(ctx, path, row) {
  const before = state(ctx.repoRoot, path);
  if (!before) fail('READING_EVAL_SOURCE_MISSING', path);
  const code = 'READING_EVAL_SOURCE_CHANGED';
  if (before.size !== row.byte_length) fail(code, path);
  const bytes = observeBytes({ limit: row.byte_length, code, path });
  await pipeline(createReadStream(path), bytes.stream);
  matchBytes(bytes.result(), row, code, path);
  if (state(ctx.repoRoot, path)?.version !== before.version) fail(code, path);
  return before;
}

async function verifyArchive(ctx, path, row, recorded, encoding = 'gzip') {
  const before = state(ctx.repoRoot, path);
  const code = 'READING_EVAL_ARCHIVE_CHANGED';
  if (!before) fail(code, path);
  const compressed = observeBytes({ path, code, forward: true, limit: before.size });
  const content = observeBytes({ path, code, limit: row.byte_length });
  const decoder = encoding === 'gzip' ? [createGunzip()] : [];
  try { await pipeline(createReadStream(path), compressed.stream, ...decoder, content.stream); }
  catch { fail(code, path); }
  const { sha256: archive_sha256, byte_length: archive_byte_length } = compressed.result();
  matchBytes(content.result(), row, code, path);
  if (state(ctx.repoRoot, path)?.version !== before.version
      || recorded && (archive_sha256 !== recorded.archive_sha256 || archive_byte_length !== recorded.archive_byte_length)) fail(code, path);
  return { archive_sha256, archive_byte_length, version: before.version };
}

const peakBytes = size => size + Math.ceil(size / 100) + 64 * 1024;

async function syncFile(path) {
  const handle = await open(path, 'r+');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function readRecord(ctx, path) {
  const before = state(ctx.repoRoot, path);
  if (!before) return null;
  const bytes = await readFile(path, 'utf8');
  if (state(ctx.repoRoot, path)?.version !== before.version) fail('READING_EVAL_RECORD_CONFLICT', path);
  try { return JSON.parse(bytes); } catch { fail('READING_EVAL_RECORD_CONFLICT', path); }
}

async function writeRecord(ctx, path, record) {
  const previous = await readRecord(ctx, path);
  if (previous) {
    if (json(previous) !== json(record)) fail('READING_EVAL_RECORD_CONFLICT', path);
    return;
  }
  const staging = path + '.' + randomUUID() + '.tmp';
  const handle = await open(staging, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(json(record), 'utf8');
      await handle.sync();
    } finally { await handle.close(); }
    if (state(ctx.repoRoot, path)) fail('READING_EVAL_RECORD_CONFLICT', path);
    renameSync(staging, path);
  } finally {
    try { await unlink(staging); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

async function archiveSource(ctx, row, archive, source) {
  if (state(ctx.repoRoot, archive)) return 0;
  const staging = archive + '.' + randomUUID() + '.tmp';
  const filesystem = await statfs(ctx.storage, { bigint: true });
  if (filesystem.bavail * filesystem.bsize < BigInt(peakBytes(row.byte_length))) {
    fail('READING_EVAL_DISK_SPACE_REQUIRED', archive);
  }
  const code = 'READING_EVAL_SOURCE_CHANGED';
  const bytes = observeBytes({ limit: row.byte_length, code, path: row.path, forward: true });
  try {
    await pipeline(createReadStream(row.path), bytes.stream, createGzip({ level: 3 }),
      createWriteStream(staging, { flags: 'wx', mode: 0o600 }));
    matchBytes(bytes.result(), row, code, row.path);
    if (state(ctx.repoRoot, row.path)?.version !== source.version) fail(code, row.path);
    await syncFile(staging);
    const verified = await verifyArchive(ctx, staging, row);
    if (state(ctx.repoRoot, archive)) return 0;
    renameSync(staging, archive);
    return verified.archive_byte_length;
  } finally {
    try { await unlink(staging); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function pathsFor(ctx, row) {
  const key = sha(row.original_path).slice(7);
  const byPath = name => join(ctx.storage, key + name);
  return {
    archive: join(ctx.storage, row.sha256.slice(7) + '.gz'),
    mapping: byPath('.archive.json'),
    retired: byPath('.retired'),
    claim: byPath('.retired.json'),
    receipt: byPath('.result.json'),
  };
}

async function existingArchive(ctx, row) {
  const records = await readRecord(ctx, join(ctx.runRoot, 'runtime-cleanup.json'));
  if (records?.profile !== 'reading-runtime-cleanup-1.0' || records.status !== 'complete'
      || records.run_id !== ctx.runId || !Array.isArray(records.archives)) return null;
  const base = components(ctx.repoRoot, join(ctx.runRoot, 'host', 'runtime-cleanup')).join('/');
  for (const [ext, encoding] of [['.gz', 'gzip'], ['.bin', 'raw']]) {
    const archive_path = base + '/' + row.sha256.slice(7) + ext;
    const proof = records.archives.find(member => member?.archive_path === archive_path
      && member.sha256 === row.sha256 && member.byte_length === row.byte_length
      && digest.test(member.archive_sha256 ?? '') && member.encoding === encoding);
    if (proof) return { path: join(ctx.repoRoot, archive_path), encoding, sha256: proof.archive_sha256 };
  }
  return null;
}

function validateMapping(ctx, row, archive, encoding, record) {
  const expected = {
    profile: PROFILE, run_id: ctx.runId, kind: row.kind, original_path: row.original_path,
    sha256: row.sha256, byte_length: row.byte_length, encoding,
    archive_path: components(ctx.repoRoot, archive).join('/'),
  };
  if (record && (Object.entries(expected).some(([key, value]) => record[key] !== value)
      || !digest.test(record.archive_sha256 ?? '') || !Number.isSafeInteger(record.archive_byte_length)
      || record.archive_byte_length < 0)) fail('READING_EVAL_RECORD_CONFLICT', row.path);
  return expected;
}

function restoreClaim(ctx, row, retired, observed) {
  if (state(ctx.repoRoot, row.path) || !observed || state(ctx.repoRoot, retired)?.version !== observed.version) {
    fail('READING_EVAL_RECORD_CONFLICT', row.path);
  }
  renameSync(retired, row.path);
}

async function reclaimOne(ctx, row, { execute, checkGuard, onBoundary }, detail) {
  const paths = pathsFor(ctx, row);
  let mapping = await readRecord(ctx, paths.mapping);
  const previous = !mapping || mapping.archive_path !== components(ctx.repoRoot, paths.archive).join('/')
    ? await existingArchive(ctx, row) : null;
  if (previous) paths.archive = previous.path;
  const encoding = previous?.encoding ?? 'gzip';
  const base = validateMapping(ctx, row, paths.archive, encoding, mapping);
  if (mapping) Object.assign(detail, mapping);

  const source = state(ctx.repoRoot, row.path);
  const retired = state(ctx.repoRoot, paths.retired);
  const retiredRecord = await readRecord(ctx, paths.claim);
  const result = await readRecord(ctx, paths.receipt);
  if ((retired || retiredRecord || result) && !mapping || source && retired) fail('READING_EVAL_RECORD_CONFLICT', row.path);
  const verify = async () => {
    const seal = await verifyArchive(ctx, paths.archive, row, mapping, encoding);
    if (previous && seal.archive_sha256 !== previous.sha256) fail('READING_EVAL_ARCHIVE_CHANGED', paths.archive);
    return seal;
  };
  let archiveState;
  if (mapping || previous) {
    try {
      archiveState = await verify();
      detail.recovery_verified = true;
    }
    catch (error) {
      if (execute && retired && !source && !result) {
        restoreClaim(ctx, row, paths.retired, await verifySource(ctx, paths.retired, row));
      }
      throw error;
    }
  }
  const retirement = mapping && { profile: PROFILE, run_id: ctx.runId, original_path: row.original_path,
    archive_record_sha256: sha(json(mapping)), retired_path: components(ctx.repoRoot, paths.retired).join('/') };
  if (retiredRecord && json(retiredRecord) !== json(retirement)) fail('READING_EVAL_RECORD_CONFLICT', paths.claim);
  const removal = retirement && { ...retirement, status: 'removed' };
  if (result && (json(result) !== json(removal) || !retiredRecord || source || retired)) {
    fail('READING_EVAL_RECORD_CONFLICT', paths.receipt);
  }
  if (!source && !retired) {
    if (!retiredRecord) fail('READING_EVAL_SOURCE_MISSING', row.path);
    if (execute && !result) await writeRecord(ctx, paths.receipt, removal);
    return result || execute ? 'removed' : 'pending';
  }
  const observed = await verifySource(ctx, retired ? paths.retired : row.path, row);
  if (!execute) return retired ? 'pending' : 'eligible';
  if (await checkGuard(row) !== true) {
    if (retired) restoreClaim(ctx, row, paths.retired, observed);
    return 'pending';
  }
  if (!mapping) {
    await ensureDirectory(ctx, ctx.storage);
    if (!previous) detail.newly_archived_bytes = await archiveSource(ctx, row, paths.archive, observed);
    archiveState = await verify();
    const { archive_sha256, archive_byte_length } = archiveState;
    mapping = { ...base, archive_sha256, archive_byte_length };
    await writeRecord(ctx, paths.mapping, mapping);
    Object.assign(detail, mapping, { recovery_verified: true });
    await onBoundary?.('archived', Object.freeze({ ...detail }));
  }

  if (await checkGuard(row) !== true) {
    if (retired) restoreClaim(ctx, row, paths.retired, observed);
    return 'pending';
  }
  if (state(ctx.repoRoot, paths.archive)?.version !== archiveState.version) fail('READING_EVAL_ARCHIVE_CHANGED', paths.archive);
  const sourcePath = retired ? paths.retired : row.path;
  if (state(ctx.repoRoot, sourcePath)?.version !== observed.version) fail('READING_EVAL_SOURCE_CHANGED', sourcePath);
  if (!retired) {
    if (state(ctx.repoRoot, paths.retired)) fail('READING_EVAL_RECORD_CONFLICT', paths.retired);
    renameSync(row.path, paths.retired);
    if (state(ctx.repoRoot, paths.retired)?.identity !== observed.identity) {
      restoreClaim(ctx, row, paths.retired, state(ctx.repoRoot, paths.retired));
      fail('READING_EVAL_SOURCE_CHANGED', row.path);
    }
    await onBoundary?.('claimed', Object.freeze({ ...detail }));
  }

  const held = await verifySource(ctx, paths.retired, row);
  const claim = retirement ?? { profile: PROFILE, run_id: ctx.runId, original_path: row.original_path,
    archive_record_sha256: sha(json(mapping)), retired_path: components(ctx.repoRoot, paths.retired).join('/') };
  if (await checkGuard(row) !== true) {
    restoreClaim(ctx, row, paths.retired, held);
    return 'pending';
  }
  if (state(ctx.repoRoot, paths.archive)?.version !== archiveState.version) {
    restoreClaim(ctx, row, paths.retired, held);
    fail('READING_EVAL_ARCHIVE_CHANGED', paths.archive);
  }
  await writeRecord(ctx, paths.claim, claim);
  if (await checkGuard(row) !== true) {
    restoreClaim(ctx, row, paths.retired, held);
    return 'pending';
  }
  if (state(ctx.repoRoot, paths.retired)?.version !== held.version || state(ctx.repoRoot, row.path)) {
    fail('READING_EVAL_SOURCE_CHANGED', row.path);
  }
  if (state(ctx.repoRoot, paths.archive)?.version !== archiveState.version) {
    restoreClaim(ctx, row, paths.retired, held);
    fail('READING_EVAL_ARCHIVE_CHANGED', paths.archive);
  }
  unlinkSync(paths.retired);
  detail.newly_removed = true;
  await onBoundary?.('removed', Object.freeze({ ...detail }));
  await writeRecord(ctx, paths.receipt, { ...claim, status: 'removed' });
  return 'removed';
}

/** The caller binds file ownership and holds the run's consumer lock. */
export async function reclaimEvalFiles({ repoRoot, runRoot, runId, files, execute = false, checkGuard, onBoundary } = {}) {
  const ctx = bind({ repoRoot, runRoot, runId });
  if (!Array.isArray(files) || typeof execute !== 'boolean') fail('READING_EVAL_INPUT', runRoot);
  if (execute && typeof checkGuard !== 'function') fail('READING_EVAL_GUARD_REQUIRED', runRoot);
  const paths = new Set(), rows = [];
  let peak_additional_bytes = 0;
  for (const input of files) {
    const detail = { path: input?.path, kind: input?.kind, newly_archived_bytes: 0, newly_removed: false };
    try {
      const row = target(ctx, input);
      if (paths.has(row.path)) fail('READING_EVAL_INPUT', row.path);
      paths.add(row.path);
      Object.assign(detail, row);
      if (!state(ctx.repoRoot, pathsFor(ctx, row).archive)) {
        peak_additional_bytes = Math.max(peak_additional_bytes, peakBytes(row.byte_length));
      }
      detail.status = await reclaimOne(ctx, row, { execute, checkGuard, onBoundary }, detail);
    } catch (error) {
      Object.assign(detail, { status: 'retryable', code: error.code ?? error.message, blocked_path: error.path });
    }
    rows.push(detail);
  }
  const removed = rows.filter(row => row.status === 'removed' || row.newly_removed);
  const archiveSizes = new Map(rows.filter(row => row.recovery_verified && row.archive_path)
    .map(row => [row.archive_path, row.archive_byte_length]));
  const sum = (items, size) => items.reduce((total, row) => total + size(row), 0);
  return {
    status: rows.some(row => row.status === 'retryable') ? 'retryable'
      : rows.some(row => row.status === 'pending') ? 'pending' : execute ? 'complete' : 'preview',
    rows, removed: removed.length, retained: rows.length - removed.length,
    removed_bytes: sum(removed, row => row.byte_length),
    newly_removed: removed.filter(row => row.newly_removed).length,
    newly_removed_bytes: sum(removed.filter(row => row.newly_removed), row => row.byte_length),
    archive_bytes: sum([...archiveSizes.values()], size => size),
    newly_archived_bytes: sum(rows, row => row.newly_archived_bytes),
    peak_additional_bytes,
  };
}
