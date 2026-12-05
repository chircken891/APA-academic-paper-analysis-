import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest, fail, inside } from './bridge-runtime.mjs';

const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
const exists = path => lstat(path).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; });

async function load(root, batchId, indexText) {
  const index = Number(indexText);
  if (!identifier(batchId) || !Number.isSafeInteger(index) || index < 1 || await realpath(root) !== root) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  const project = file => import(pathToFileURL(join(root, 'scripts', 'v3', file)).href);
  const { readBatchJson, readBatchRun } = await project('reading-batch-summary.mjs');
  const batch = await readBatchJson(join(root, '.runtime', 'apa-reading-batches', batchId + '.json'));
  const member = batch?.papers?.[index - 1];
  if (batch?.schema_version !== 'reading-batch-1.0' || batch.vault_root !== root || batch.batch_id !== batchId ||
    !identifier(member?.run_id) || !inside(root, member.run_root) || member.run_root !== join(batch.runs_root, member.run_id)) {
    fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  }
  if (member.status !== 'prepared') return { status: member.status, error: member.error, run_id: member.run_id };
  const terminal = await readBatchJson(join(member.run_root, 'runtime-terminal.json'), 8192);
  if (terminal?.run_id === member.run_id) return { status: terminal.status, run_id: member.run_id };
  const { readReadingRuntimeSnapshotReference, verifyReadingRuntimeSnapshot } = await project('reading-runtime-snapshot.mjs');
  const reference = readReadingRuntimeSnapshotReference({ repoRoot: root, runId: member.run_id });
  const marker = readBatchRun(member.run_root, member.run_id, reference?.batch_run_sha256);
  if (marker.batch_id !== batchId || marker.vault_root !== root || !marker.sources?.length || !marker.options ||
    reference.run_root !== member.run_root || await realpath(member.run_root) !== member.run_root) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  const started = await exists(join(member.run_root, 'control', 'science-state.json'));
  if (!started) {
    if (reference.manifest.fingerprint !== marker.snapshot_fingerprint || reference.manifest.snapshot_hash !== marker.snapshot_hash ||
      marker.snapshot_hash !== batch.snapshot_hash) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
    verifyReadingRuntimeSnapshot({ manifest: reference.manifest, repoRoot: root, runRoot: member.run_root });
  }
  return {
    status: 'prepared', run_id: member.run_id, run_root: member.run_root, sources: marker.sources, options: marker.options,
    paper_id: marker.paper_id, code_root: reference.manifest.code_root, batch_run_sha256: reference.batch_run_sha256,
    configuration_fingerprint: marker.configuration_fingerprint, started,
  };
}

async function sourceScopes(root) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const paths = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!Array.isArray(paths) || paths.some(path => !isAbsolute(path) || !/\.pdf$/i.test(path))) fail('APA_OPENCODE_BATCH_SOURCES_REQUIRED');
  const { prepareReadingSources, readRegisteredSourceMatchMetadata } = await import(pathToFileURL(join(root, 'scripts', 'v3', 'reading-source-policy.mjs')).href);
  const registry = await readRegisteredSourceMatchMetadata({ vaultRoot: root });
  return Promise.all(paths.map(async path => {
    try {
      const physical = await realpath(path);
      if (!(await lstat(physical)).isFile()) return null;
      const bytes = await readFile(physical);
      const source = { id: 'paper', path: physical, sha256: 'sha256:' + digest(bytes), byte_length: bytes.length };
      const { scientificInput } = prepareReadingSources({ repoRoot: root, scientificInput: { sources: [source] }, sourceMatchMetadata: registry });
      return scientificInput.sources[0].path;
    } catch (error) {
      // The formal manifest will report this member's preparation error without changing the others.
      if (error.code === 'ENOENT' || /^RF_CLIPPINGS_/.test(error.code ?? '')) return null;
      throw error;
    }
  }));
}

try {
  const [mode, root, ...args] = process.argv.slice(2);
  const result = await (mode === 'read' ? load(root, ...args) : mode === 'source-scopes' ? sourceScopes(root) : fail('APA_OPENCODE_BATCH_COMMAND_INVALID'));
  process.stdout.write(JSON.stringify(result));
} catch (error) {
  process.stderr.write(String(error.code ?? error.message) + '\n');
  process.exitCode = 1;
}
