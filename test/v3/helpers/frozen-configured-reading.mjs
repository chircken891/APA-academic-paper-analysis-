import assert from 'node:assert/strict';
import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createReadingSession } from '../../../scripts/v3/reading-session.mjs';
import { claimFixtureReading } from './preparse-fixture.mjs';

const codeRoot = fileURLToPath(new URL('../../../', import.meta.url));
const frozenProfile = 'configured-reading-2.2';
const currentProfile = 'configured-reading-2.4';
const template = 'Templates/apa-v3/研究导图模板.canvas';

export async function freezeLegacyIntake(destination) {
  const cli = join(destination, 'scripts/v3/reading-session-cli.mjs');
  const current = await readFile(cli, 'utf8');
  const legacy = current.replace(/^  if \(!existing && !scienceMigration\) fail\('READING_INTAKE_REQUIRED'\);\r?\n/m, '');
  assert.notEqual(legacy, current);
  await writeFile(cli, legacy);
  const continuation = join(destination, 'scripts/v3/reading-session-continuation.mjs');
  const source = await readFile(continuation, 'utf8');
  const former = source.replace(/  \} else if \(!migration && \(!reference \|\| reference\.manifest\?\.files\.some\(row => row\.path === 'scripts\/v3\/reading-intake\.mjs'\)\)\) \{\s+fail\('READING_INTAKE_REQUIRED'\);\r?\n/u, '');
  assert.notEqual(former, source);
  await writeFile(continuation, former);
}

export async function createPreIntakeFixtureReading(options) {
  const checkout = join(options.repoRoot, 'pre-intake-fixture-' + options.runId);
  for (const path of ['scripts', 'Schema', 'prompts', 'docs/apa-v3', 'Templates/apa-v3', 'package.json']) {
    await cp(join(codeRoot, path), join(checkout, path), { recursive: true });
  }
  await freezeLegacyIntake(checkout);
  await freezeReadingRevision(checkout, 'reading-revision-1.2');
  await freezeLegacyCompaction(checkout, 'boundary-reminders-3.0');
  const { prepareReadingSessionExecution } = await import(pathToFileURL(join(checkout, 'scripts/v3/reading-session-cli.mjs')).href);
  return createReadingSession(options, await prepareReadingSessionExecution(options));
}

/** Keep the boundary contract at its original version in a synthetic frozen checkout. */
export async function freezeLegacyCompaction(destination, profile = 'boundary-reminders-2.0') {
  const file = join(destination, 'scripts/v3/configured-reading.mjs');
  const current = await readFile(file, 'utf8');
  const historical = current.replace('compactionPolicy: COMPACTION_POLICY,', `compactionPolicy: '${profile}',`);
  assert.notEqual(historical, current, `Expected the default compaction policy at ${file}`);
  await writeFile(file, historical);
}

export async function freezeReadingRevision(checkout, revision) {
  const file = join(checkout, 'scripts/lib/reading-profiles.mjs');
  const source = await readFile(file, 'utf8');
  const frozen = source.replace(/^(export const CURRENT_REVISION_SUBMISSION = )'reading-revision-1\.[0-9]+';/m, `$1'${revision}';`);
  assert.match(frozen, new RegExp("CURRENT_REVISION_SUBMISSION = '" + revision + "'"));
  await writeFile(file, frozen);
}

export async function copyFrozenRevision12Reading24(checkout) {
  for (const path of ['scripts', 'Schema', 'prompts', 'docs/apa-v3', 'Templates/apa-v3', 'package.json']) {
    await cp(join(codeRoot, path), join(checkout, path), { recursive: true });
  }
  await freezeReadingRevision(checkout, 'reading-revision-1.2');
  await freezeLegacyCompaction(checkout, 'boundary-reminders-3.0');
  return checkout;
}

export async function createFrozenRevision12Reading24(options) {
  const checkout = await copyFrozenRevision12Reading24(join(options.repoRoot, 'frozen-reading-24-revision-12-' + options.runId));
  return createReadingSession(await claimFixtureReading({ ...options, instructionProfile: currentProfile }, { checkout }));
}

export const createFixtureReadingV12 = createFrozenRevision12Reading24;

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
  await freezeLegacyIntake(destination);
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
  const legacyBatch = batch.replace('sourceMatchMetadata: { ...metadata, originals: [...metadata.originals, ...existingOriginals] } });',
    'sourceMatchMetadata: { ...metadata, originals: [...metadata.originals, ...existingOriginals] }, sourceAccess: null });')
    .replace('sources: prepared.scientificInput.sources, source_access: READ_ONLY_SOURCE_ACCESS, source_locations: prepared.source_locations,',
      'sources: prepared.scientificInput.sources,')
    .replaceAll('intake_profile: INTAKE_PROFILE, origin,', 'origin,')
    .replace("from './reading-intake.mjs';", "from './reading-legacy-fixture-support.mjs';");
  assert.ok(legacyBatch.includes('sourceAccess: null') && !legacyBatch.includes('source_access: READ_ONLY_SOURCE_ACCESS'));
  assert.ok(!legacyBatch.includes('intake_profile: INTAKE_PROFILE'));
  await rename(join(destination, 'scripts/v3/reading-intake.mjs'), join(destination, 'scripts/v3/reading-legacy-fixture-support.mjs'));
  await writeFile(batchFile, legacyBatch);
  for (const name of ['reading-session.mjs', 'reading-session-cli.mjs', 'reading-session-continuation.mjs', 'reading-intake-cli.mjs', 'reading-first-publication-discovery.mjs']) {
    const file = join(destination, 'scripts/v3', name);
    const source = await readFile(file, 'utf8');
    await writeFile(file, source.replaceAll("'./reading-intake.mjs'", "'./reading-legacy-fixture-support.mjs'"));
  }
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
  await freezeLegacyIntake(destination);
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
  await freezeLegacyIntake(checkout);
  await freezeReadingRevision(checkout, 'reading-revision-1.1');
  await freezeLegacyCompaction(checkout, 'boundary-reminders-3.0');
  const {prepareReadingSessionExecution} = await import(pathToFileURL(join(checkout,'scripts/v3/reading-session-cli.mjs')).href);
  const input = {...options,instructionProfile:currentProfile};
  return createReadingSession(input,await prepareReadingSessionExecution(input));
}
