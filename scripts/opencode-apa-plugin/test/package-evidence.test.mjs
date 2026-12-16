import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { comparePackageFiles, inspectPackageFiles } from '../package-evidence.mjs';
import { evidenceDependencies, evidenceRevision } from '../revision-contracts.mjs';

const source = dirname(import.meta.dirname);

async function isolatedPackage(t) {
  const root = await mkdtemp(join(tmpdir(),'apa-plugin-package-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await cp(source,root,{recursive:true});
  return root;
}

test('package inventory locates a missing worker and differing bytes at the same declared version', async t => {
  const root = await isolatedPackage(t);
  const reference = inspectPackageFiles(source);
  assert.equal(reference.status,'complete');
  assert.deepEqual(comparePackageFiles(reference,inspectPackageFiles(root)),[]);
  await rm(join(root,'bridge-review-worker.mjs'));
  const roles = join(root,'roles-tools.mjs');
  await writeFile(roles,(await readFile(roles,'utf8')) + '\n// package comparison fixture\n');
  const measured = inspectPackageFiles(root);
  assert.equal(measured.version,reference.version);
  assert.equal(measured.status,'missing-files');
  assert.deepEqual(comparePackageFiles(reference,measured).map(({path})=>path),
    ['bridge-review-worker.mjs','roles-tools.mjs']);
});

test('loaded plugin instance keeps its own release and startup evidence when installed files change', async t => {
  const root = await isolatedPackage(t);
  const loaded = await import(pathToFileURL(join(root,'package-evidence.mjs')));
  const before = loaded.getPluginInstanceEvidence();
  const manifest = {files:evidenceDependencies.map(path=>({path}))};
  assert.equal(before.release.version,inspectPackageFiles(root).version);
  assert.equal(before.modules.every(row=>row.loaded_bytes==='unknown'),true);
  assert.doesNotThrow(()=>loaded.assertFrozenPluginCapabilities(evidenceRevision,manifest));
  assert.throws(()=>loaded.assertFrozenPluginCapabilities(evidenceRevision,{files:manifest.files.slice(0,2)}),{
    code:'APA_OPENCODE_REVISION_CAPABILITIES_MISSING',
    details:{profile:evidenceRevision, frozen_snapshot:undefined, missing_frozen_files:evidenceDependencies.slice(2),
      changed_plugin_modules:[]},
  });
  assert.doesNotThrow(()=>loaded.assertFrozenPluginCapabilities('reading-revision-1.3',{files:[]}));
  const worker = join(root,'writer-application-check.mjs');
  await writeFile(worker,(await readFile(worker,'utf8')) + '\n// replacement while plugin is loaded\n');
  const packageJsonPath = join(root,'package.json');
  const declaration = JSON.parse(await readFile(packageJsonPath,'utf8'));
  declaration.version = '0.1.99';
  await writeFile(packageJsonPath,JSON.stringify(declaration));
  const after = loaded.getPluginInstanceEvidence();
  assert.equal(after.instance_id,before.instance_id);
  assert.deepEqual(after.release,before.release);
  assert.equal(after.declaration_sha256,before.declaration_sha256);
  assert.deepEqual(after.modules.map(row=>row.startup_disk),before.modules.map(row=>row.startup_disk));
  assert.equal(after.modules.find(row=>row.path==='package.json').current_disk.version,'0.1.99');
  const workerRow=after.modules.find(row=>row.path==='writer-application-check.mjs');
  assert.equal(workerRow.loaded_bytes,'unknown');
  assert.notEqual(workerRow.current_disk.sha256,workerRow.startup_disk.sha256);
  assert.throws(()=>loaded.assertFrozenPluginCapabilities(evidenceRevision,manifest),error=>
    error.code === 'APA_OPENCODE_REVISION_CAPABILITIES_MISSING' &&
    error.details.changed_plugin_modules.includes('writer-application-check.mjs'));
  assert.doesNotThrow(()=>loaded.assertFrozenPluginCapabilities('reading-revision-1.2',{files:[]}));
});
