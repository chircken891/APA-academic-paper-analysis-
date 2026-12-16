import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evidenceCapabilities, evidenceDependencies, evidenceRevision } from './revision-contracts.mjs';

// The plugin cannot attest to source bytes returned by the host's JS loader.
// Keep its executed protocol declaration separate from disk observations.
const release = Object.freeze({ id:'apa-reading-session-permissions/0.1.18', version:'0.1.18',
  revision_profile:evidenceRevision, capabilities:evidenceCapabilities });
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const packageRoot = fileURLToPath(new URL('.', import.meta.url));
const keyModules = ['package.json','index.ts','session.mjs','bridge.mjs','bridge-review-worker.mjs',
  'roles.mjs','roles-materials.mjs','roles-tools.mjs','role-revisions.mjs','writer-application-check.mjs',
  'revision-contracts.mjs','package-evidence.mjs'];

function measure(root, path) {
  try {
    const file = join(root, path);
    if (!lstatSync(file).isFile()) return { status:'unavailable', reason:'not-a-regular-file' };
    const data = readFileSync(file);
    return { status:'observed', sha256:sha(data), byte_length:data.length,
      ...(path === 'package.json' ? { version:JSON.parse(data).version } : {}) };
  } catch (error) {
    return { status:error.code === 'ENOENT' ? 'missing' : 'unavailable',
      ...(error.code && error.code !== 'ENOENT' ? { reason:error.code } : {}) };
  }
}

const initializedAt = new Date().toISOString();
const instanceId = randomUUID();
const startup = new Map(keyModules.map(path => [path, measure(packageRoot, path)]));

export function getPluginInstanceEvidence() {
  return {
    status:'observed', instance_id:instanceId, initialized_at:initializedAt, entry_module:'index.ts',
    entry_loaded_bytes:'unknown', release, declaration_sha256:sha(JSON.stringify(release)),
    modules:keyModules.map(path => ({
      path, loaded_bytes:'unknown', startup_disk:startup.get(path), current_disk:measure(packageRoot, path),
    })),
  };
}

export function assertFrozenPluginCapabilities(profile, manifest) {
  if (profile !== evidenceRevision) return;
  const paths = new Set(manifest?.files?.map(row => row.path));
  const missing = evidenceDependencies.filter(path => !paths.has(path));
  const changed = ['writer-application-check.mjs','bridge-review-worker.mjs','roles-materials.mjs','revision-contracts.mjs']
    .filter(path => {
      const original = startup.get(path), current = measure(packageRoot, path);
      return original.status !== 'observed' || current.sha256 !== original.sha256;
    });
  if (missing.length || changed.length) {
    const explanation = [missing.length && '冻结快照缺少 ' + missing.join('、'),
      changed.length && '插件执行文件与启动时的指纹不同 ' + changed.join('、')].filter(Boolean).join('。');
    throw Object.assign(new Error('APA_OPENCODE_REVISION_CAPABILITIES_MISSING：' + explanation), {
      code:'APA_OPENCODE_REVISION_CAPABILITIES_MISSING',
      details:{profile, frozen_snapshot:manifest?.snapshot_hash, missing_frozen_files:missing, changed_plugin_modules:changed},
    });
  }
}

/** Inventory the package declaration and its local runtime files. */
export function inspectPackageFiles(root) {
  let declared;
  try { declared = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')); }
  catch (error) { return { root, status:'unavailable', reason:error.code ?? 'invalid-package-json', files:[] }; }
  const files = new Set(['package.json','index.ts',
    ...Object.values(declared.exports ?? {}).filter(v => typeof v === 'string').map(v => v.replace(/^\.\//u,''))]);
  const staticDependency = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?)['"](\.\/[\w.-]+\.(?:mjs|ts))['"]/gu;
  const runtimeWorker = /\bnew\s+URL\(\s*['"](\.\/[\w.-]+\.(?:mjs|ts))['"]\s*,\s*import\.meta\.url\)/gu;
  for (const entry of readdirSync(root, { withFileTypes:true })) {
    if (entry.isFile() && entry.name.endsWith('.mjs')) files.add(entry.name);
  }
  for (const path of files) {
    if (!/^[\w.-]+\.(?:ts|mjs)$/u.test(path)) continue;
    try {
      const code = readFileSync(join(root,path), 'utf8');
      for (const pattern of [staticDependency,runtimeWorker]) {
        for (const match of code.matchAll(pattern)) files.add(match[1].slice(2));
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const inventory = [...files].sort().map(path => ({ path, ...measure(root, path) }));
  return { root, version:declared.version, status:inventory.every(row => row.status === 'observed') ? 'complete' : 'missing-files',
    files:inventory, required_for_frozen_1_4:evidenceDependencies };
}

export function comparePackageFiles(reference, candidate) {
  const baseline = new Map(reference.files.map(row => [row.path,row]));
  const actual = new Map(candidate.files.map(row => [row.path,row]));
  return [...new Set([...baseline.keys(), ...actual.keys()])].flatMap(path => {
    const a = baseline.get(path), b = actual.get(path);
    if (a?.status === b?.status && a?.sha256 === b?.sha256) return [];
    return [{ path, reference:a?.sha256 ?? a?.status ?? 'missing', candidate:b?.sha256 ?? b?.status ?? 'missing' }];
  });
}
