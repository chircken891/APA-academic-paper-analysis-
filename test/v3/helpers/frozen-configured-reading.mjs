import assert from 'node:assert/strict';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createReadingSession } from '../../../scripts/v3/reading-session.mjs';

const codeRoot = fileURLToPath(new URL('../../../', import.meta.url));
const frozenProfile = 'configured-reading-2.2';
const currentProfile = 'configured-reading-2.4';
const template = 'Templates/apa-v3/研究导图模板.canvas';

/** Keep the boundary contract at its original version in a synthetic frozen checkout. */
export async function freezeLegacyCompaction(destination) {
  const file = join(destination, 'scripts/v3/configured-reading.mjs');
  const current = await readFile(file, 'utf8');
  const historical = current.replace('compactionPolicy: COMPACTION_POLICY,', "compactionPolicy: 'boundary-reminders-2.0',");
  assert.notEqual(historical, current, `Expected the default compaction policy at ${file}`);
  await writeFile(file, historical);
}

/** Build a synthetic pre-cutover checkout inside an existing test fixture. */
export async function copyFrozenReading22(destination) {
  for (const path of ['scripts', 'Schema', 'prompts', 'docs/apa-v3', 'package.json']) {
    await cp(join(codeRoot, path), join(destination, path), { recursive: true });
  }
  await mkdir(join(destination, 'Templates/apa-v3'), { recursive: true });
  await cp(join(codeRoot, template), join(destination, template));
  return enableFrozenReading22(destination);
}

export async function enableFrozenReading22(destination) {
  const file = join(destination, 'scripts/lib/reading-profiles.mjs');
  const current = await readFile(file, 'utf8');
  const historical = current
    .replace(/^export const DEFAULT_CONFIGURED_INSTRUCTION_PROFILE = .+;/m,
      `export const DEFAULT_CONFIGURED_INSTRUCTION_PROFILE = '${frozenProfile}';`)
    .replace(/('configured-reading-2\.2': Object\.freeze\(\{\s+allowCreation: )false,/, '$1true,');
  assert.notEqual(historical, current, `Expected the active ${currentProfile} profile at ${file}`);
  await writeFile(file, historical);
  // Frozen 2.2 prepared sources before the read-only binding and previews were introduced.
  const configuredFile = join(destination, 'scripts/v3/configured-reading.mjs');
  const configured = await readFile(configuredFile, 'utf8');
  const legacyConfigured = configured.replace('sourceOptions.sourceAccess === undefined ? READ_ONLY_SOURCE_ACCESS : sourceOptions.sourceAccess',
    'sourceOptions.sourceAccess === undefined ? null : sourceOptions.sourceAccess');
  assert.notEqual(legacyConfigured, configured);
  await writeFile(configuredFile, legacyConfigured);
  const batchFile = join(destination, 'scripts/v3/reading-batch.mjs');
  const batch = await readFile(batchFile, 'utf8');
  const legacyBatch = batch.replace('}, sourceMatchMetadata: metadata });', '}, sourceMatchMetadata: metadata, sourceAccess: null });')
    .replace('sources: prepared.scientificInput.sources, source_access: READ_ONLY_SOURCE_ACCESS, source_locations: prepared.source_locations,',
      'sources: prepared.scientificInput.sources,');
  assert.ok(legacyBatch.includes('sourceAccess: null') && !legacyBatch.includes('source_access: READ_ONLY_SOURCE_ACCESS'));
  await writeFile(batchFile, legacyBatch);
  await freezeLegacyCompaction(destination);
  return destination;
}

export async function createFrozenReading22(options) {
  const checkout = await copyFrozenReading22(join(options.repoRoot, 'frozen-reading-22'));
  const { prepareReadingSessionExecution } = await import(pathToFileURL(join(checkout, 'scripts/v3/reading-session-cli.mjs')).href);
  const input = { ...options, instructionProfile: frozenProfile };
  return createReadingSession(input, await prepareReadingSessionExecution(input));
}

/** Synthetic 2.3 checkout; only the historical creation policy is restored. */
export async function copyFrozenReading23(destination) {
  for (const path of ['scripts', 'Schema', 'prompts', 'docs/apa-v3', 'Templates/apa-v3', 'package.json']) {
    await cp(join(codeRoot, path), join(destination, path), { recursive: true });
  }
  const file = join(destination, 'scripts/lib/reading-profiles.mjs');
  const current = await readFile(file, 'utf8');
  const historical = current.replace(/(\[METHODS_FIRST_READING_PROFILE\]: Object\.freeze\(\{\s+allowCreation: )(?:false|true),/, '$1true,');
  assert.match(historical, /\[METHODS_FIRST_READING_PROFILE\]: Object\.freeze\(\{\s+allowCreation: true,/);
  await writeFile(file, historical);
  await freezeLegacyCompaction(destination);
  return destination;
}

export async function createFrozenReading23(options) {
  const checkout = await copyFrozenReading23(join(options.repoRoot, 'frozen-reading-23'));
  const { prepareReadingSessionExecution } = await import(pathToFileURL(join(checkout, 'scripts/v3/reading-session-cli.mjs')).href);
  const input = { ...options, instructionProfile: 'configured-reading-2.3' };
  return createReadingSession(input, await prepareReadingSessionExecution(input));
}

export async function createFrozenRevision11Reading24(options) {
  const checkout = join(options.repoRoot, 'frozen-reading-24-revision-11');
  for (const path of ['scripts', 'Schema', 'prompts', 'docs/apa-v3', 'Templates/apa-v3', 'package.json']) {
    await cp(join(codeRoot,path),join(checkout,path),{recursive:true});
  }
  const file = join(checkout,'scripts/lib/reading-profiles.mjs');
  const source = await readFile(file,'utf8');
  const frozen = source.replace(/^(export const CURRENT_REVISION_SUBMISSION = )'reading-revision-1\.2';/m,"$1'reading-revision-1.1';");
  assert.notEqual(frozen,source);
  await writeFile(file,frozen);
  const {prepareReadingSessionExecution} = await import(pathToFileURL(join(checkout,'scripts/v3/reading-session-cli.mjs')).href);
  const input = {...options,instructionProfile:currentProfile};
  return createReadingSession(input,await prepareReadingSessionExecution(input));
}
