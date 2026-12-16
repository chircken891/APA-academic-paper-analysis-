import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest, fail, inside } from './bridge-runtime.mjs';

const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
const exists = path => lstat(path).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; });

async function loadBatch(root, batchId) {
  if (!identifier(batchId) || await realpath(root) !== root) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  const project = file => import(pathToFileURL(join(root, 'scripts', 'v3', file)).href);
  const { readBatchJson } = await project('reading-batch-summary.mjs');
  const batch = await readBatchJson(join(root, '.runtime', 'apa-reading-batches', batchId + '.json'));
  if (batch?.schema_version !== 'reading-batch-1.0' || batch.vault_root !== root || batch.batch_id !== batchId ||
    !isAbsolute(batch.runs_root ?? '') || !inside(root, batch.runs_root) || !Array.isArray(batch.papers)) {
    fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  }
  return { batch, project };
}

async function loadMember({ batch, project }, index) {
  const { vault_root: root, batch_id: batchId } = batch;
  const member = batch?.papers?.[index - 1];
  if (!Number.isSafeInteger(index) || index < 1 || !identifier(member?.run_id) ||
    member.run_root !== join(batch.runs_root, member.run_id)) {
    fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  }
  if (member.status !== 'prepared') return { status: member.status, error: member.error, run_id: member.run_id };
  const { readBatchJson, readBatchRun } = await project('reading-batch-summary.mjs');
  const terminal = await readBatchJson(join(member.run_root, 'runtime-terminal.json'), 8192);
  if (terminal?.run_id === member.run_id) return { status: terminal.status, run_id: member.run_id };
  const { readReadingRuntimeSnapshotReference, verifyReadingRuntimeSnapshot } = await project('reading-runtime-snapshot.mjs');
  const reference = readReadingRuntimeSnapshotReference({ repoRoot: root, runId: member.run_id });
  const marker = readBatchRun(member.run_root, member.run_id, reference?.batch_run_sha256);
  if (marker.batch_id !== batchId || marker.vault_root !== root || !marker.sources?.length || !marker.options ||
    reference.run_root !== member.run_root || await realpath(member.run_root) !== member.run_root) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  for (const source of marker.sources) {
    try {
      if (await realpath(source.path) !== source.path || !(await lstat(source.path)).isFile()
        || 'sha256:' + digest(await readFile(source.path)) !== source.sha256) throw new Error('changed');
    } catch {
      return { status: 'source-conflict', run_id: member.run_id, source_id: source.id,
        reason: 'APA_OPENCODE_GROUPED_SOURCE_CHANGED', message: '本篇来源路径或指纹变化，已暂停并通知统筹会话核对。' };
    }
  }
  const started = await exists(join(member.run_root, 'control', 'science-state.json'));
  if (!started) {
    if (reference.manifest.fingerprint !== marker.snapshot_fingerprint || reference.manifest.snapshot_hash !== marker.snapshot_hash ||
      marker.snapshot_hash !== batch.snapshot_hash) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
    verifyReadingRuntimeSnapshot({ manifest: reference.manifest, repoRoot: root, runRoot: member.run_root });
  }
  return {
    status: 'prepared', run_id: member.run_id, run_root: member.run_root, sources: marker.sources, options: marker.options,
    source_grouping: marker.identity_evidence ? { ...marker.source_grouping, basis: marker.identity_evidence.basis } : marker.source_grouping,
    paper_id: marker.paper_id, code_root: reference.manifest.code_root, batch_run_sha256: reference.batch_run_sha256,
    configuration_fingerprint: marker.configuration_fingerprint, started, intake_profile: marker.intake_profile,
    preparation_started: started || await exists(join(member.run_root, 'reading-batch-checkpoint.json')) ||
      marker.intake_profile === undefined && await exists(join(root, '.tmp', 'opencode-apa-prepare', member.run_id, 'request.json')),
  };
}

async function unstartedMembers(root, batchId, count) {
  const context = await loadBatch(root, batchId);
  if (context.batch.papers.length !== Number(count)) fail('APA_OPENCODE_BATCH_REGROUPING_SOURCES_CHANGED');
  const members = [];
  for (const [index] of context.batch.papers.entries()) {
    const member = await loadMember(context, index + 1);
    if (member.status !== 'prepared' || member.started || member.intake_profile ||
      await exists(join(member.run_root, 'reading-batch-checkpoint.json')) ||
      await exists(join(root, '.tmp', 'opencode-apa-prepare', member.run_id, 'request.json'))) {
      fail('APA_OPENCODE_BATCH_REGROUPING_MEMBER_ACTIVE');
    }
    if (member.sources.length !== 1) fail('APA_OPENCODE_BATCH_REGROUPING_SOURCES_CHANGED');
    members.push({ run_id: member.run_id, batch_run_sha256: member.batch_run_sha256, source_path: member.sources[0].path });
  }
  return members;
}

async function sourceScopes(root, identify = false) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const paths = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(paths) || paths.some(path => !isAbsolute(path) || !/\.(?:pdf|docx)$/i.test(path))) fail('APA_OPENCODE_BATCH_SOURCES_REQUIRED');
  const { prepareReadingSources, readRegisteredSourceMatchMetadata } = await import(pathToFileURL(join(root, 'scripts', 'v3', 'reading-source-policy.mjs')).href);
  const registry = await readRegisteredSourceMatchMetadata({ vaultRoot: root });
  return Promise.all(paths.map(async path => {
    try {
      const physical = await realpath(path);
      if (!(await lstat(physical)).isFile()) return null;
      const bytes = await readFile(physical);
      const source = { id: 'paper', path: physical, sha256: 'sha256:' + digest(bytes), byte_length: bytes.length };
      const { scientificInput } = prepareReadingSources({ repoRoot: root, scientificInput: { sources: [source] }, sourceMatchMetadata: registry });
      return identify ? {path: scientificInput.sources[0].path, sha256: source.sha256} : scientificInput.sources[0].path;
    } catch (error) {
      // The formal manifest will report this member's preparation error without changing the others.
      if (error.code === 'ENOENT' || /^RF_CLIPPINGS_/.test(error.code ?? '')) return null;
      throw error;
    }
  }));
}

try {
  const [mode, root, ...args] = process.argv.slice(2);
  let result;
  switch (mode) {
    case 'read': result = await loadMember(await loadBatch(root, args[0]), Number(args[1])); break;
    case 'unstarted-members': result = await unstartedMembers(root, ...args); break;
    case 'source-scopes': result = await sourceScopes(root); break;
    case 'source-identities': result = await sourceScopes(root, true); break;
    default: fail('APA_OPENCODE_BATCH_COMMAND_INVALID');
  }
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(String(error.code ?? error.message) + '\n');
  process.exitCode = 1;
}
