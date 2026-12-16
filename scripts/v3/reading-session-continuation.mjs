import { configuredReadingProfile, supportsRevisionSubmission } from '../lib/reading-profiles.mjs';
import { assertBatchRunOptions, readBatchRun } from './reading-batch-summary.mjs';
import { READ_ONLY_SOURCE_ACCESS } from './reading-source-policy.mjs';
import { SOURCE_ONLY_LANGUAGE_HANDOFF } from './reading-language-handoff.mjs';
import { isDeepStrictEqual } from 'node:util';
import { validateApaRoleModelPolicy } from '../apa-model-policy.mjs';

const verifiedContinuations = new WeakMap();
const fail = code => { throw Object.assign(new Error(code), { code }); };

/** Re-read saved evidence in the process that will consume it. */
export async function resolveReadingSessionContinuation({ options, inspection, runRoot, reference, manifest = reference?.manifest }) {
  let migration, languageHandoff, migratedRevisionProfile;
  if (options.scienceMigration) {
    if (['scientificInput', 'sciencePayloads', 'sourceLanguage', 'maxCalls', 'presentationMode', 'includeRepairs', 'enrichmentPolicy', 'scienceTaskOverrides'].some(key => options[key] !== undefined)) fail('SCIENCE_MIGRATION_INPUT_INVALID');
    const { prepareScienceHostMigration } = await import('./science-controller.mjs');
    ({ languageHandoff, revisionSubmissionProfile: migratedRevisionProfile, ...migration } = await prepareScienceHostMigration({
      ...options, runsPath: inspection.config.paths.runs, host: inspection.config.host,
    }));
    options = { ...options, ...migration };
  } else if (options.scientificInput?.science_migration !== undefined) fail('SCIENCE_MIGRATION_INPUT_INVALID');

  let batchRun = runRoot && readBatchRun(runRoot, options.runId, reference?.batch_run_sha256);
  if (!migration && (reference?.intake_sha256 || batchRun?.intake_profile)) {
    const { readIntakeMarker, validateIntakeCreation } = await import('./reading-intake.mjs');
    batchRun = await validateIntakeCreation(await readIntakeMarker(options.repoRoot, runRoot, reference), options);
  } else if (!migration && (!reference || reference.manifest?.files.some(row => row.path === 'scripts/v3/reading-intake.mjs'))) {
    fail('READING_INTAKE_REQUIRED');
  }
  if (!batchRun && !migration) return null;
  const instructionProfile = batchRun
    ? assertBatchRunOptions(batchRun, options, { manifest, configurationFingerprint: inspection.fingerprint })
    : migration.instructionProfile;
  configuredReadingProfile(instructionProfile);
  const revisionSubmissionProfile = batchRun ? batchRun.revision_submission_profile : migratedRevisionProfile;
  supportsRevisionSubmission(revisionSubmissionProfile);
  const context = {};
  if (batchRun?.source_access !== undefined && (batchRun.source_access !== READ_ONLY_SOURCE_ACCESS
    || !Array.isArray(batchRun.source_locations))) fail('READING_BATCH_RUN_RECORD_INVALID');
  if (batchRun?.language_handoff !== undefined && batchRun.language_handoff !== SOURCE_ONLY_LANGUAGE_HANDOFF) fail('READING_BATCH_RUN_RECORD_INVALID');
  if (batchRun?.role_model_policy !== undefined && (!validateApaRoleModelPolicy(batchRun.role_model_policy)
    || !batchRun.role_model_policy.roles || !isDeepStrictEqual(batchRun.role_model_policy.main_session, batchRun.options.sessionContext))) {
    fail('READING_BATCH_RUN_RECORD_INVALID');
  }
  verifiedContinuations.set(context, { runId: options.runId, repoRoot: options.repoRoot, instructionProfile, batchRun, revisionSubmissionProfile,
    languageHandoff: batchRun?.language_handoff ?? languageHandoff });
  return { options: { ...options, instructionProfile }, batchRun, context };
}

export function readingSessionIntake(context) {
  const marker = verifiedContinuations.get(context)?.batchRun;
  if (marker?.intake_profile) return { profile: marker.intake_profile, parseRoot: marker.parse_root };
}

export function readingSessionFrozenLanguageHandoff(context) {
  return verifiedContinuations.get(context)?.languageHandoff;
}

export function readingSessionFrozenRevisionProfile(context) {
  return verifiedContinuations.get(context)?.revisionSubmissionProfile;
}

export function readingSessionFrozenEvalRetention(context) {
  return verifiedContinuations.get(context)?.batchRun?.eval_retention;
}

export function readingSessionFrozenRolePolicy(context) {
  return verifiedContinuations.get(context)?.batchRun?.role_model_policy;
}

export function readingSessionSourcePreparation(context) {
  const batch = verifiedContinuations.get(context)?.batchRun;
  if (!batch) return {};
  return batch.source_access === READ_ONLY_SOURCE_ACCESS
    ? { sourceAccess: batch.source_access, frozenLocations: batch.source_locations } : { sourceAccess: null };
}

export function hasReadingSessionContinuation(context, { runId, instructionProfile, repoRoot }) {
  const admitted = verifiedContinuations.get(context);
  return admitted !== undefined && admitted.runId === runId && admitted.instructionProfile === instructionProfile
    && (repoRoot === undefined || repoRoot === admitted.repoRoot);
}
