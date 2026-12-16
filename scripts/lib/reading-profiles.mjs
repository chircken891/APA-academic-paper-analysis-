export const METHODS_FIRST_READING_PROFILE = 'configured-reading-2.3';
export const CONTENT_COMPLETE_READING_PROFILE = 'configured-reading-2.4';
export const DEFAULT_CONFIGURED_INSTRUCTION_PROFILE = CONTENT_COMPLETE_READING_PROFILE;

export const CURRENT_REVISION_SUBMISSION = 'reading-revision-1.4';

export function supportsEvidenceRevision(profile) {
  return profile === 'reading-revision-1.4';
}

export function supportsStrictRevision(profile) {
  return profile === 'reading-revision-1.3' || supportsEvidenceRevision(profile);
}

export function supportsScopedRevision(profile) {
  return profile === 'reading-revision-1.2' || supportsStrictRevision(profile);
}

export function supportsRevisionSubmission(profile) {
  if (profile === undefined) return false;
  if (profile === 'reading-revision-1.1' || supportsScopedRevision(profile)) return true;
  const code = 'READING_REVISION_PROFILE_UNSUPPORTED';
  throw Object.assign(new Error(code), { code });
}

const configuredProfiles = Object.freeze({
  'configured-reading-2.2': Object.freeze({
    allowCreation: false,
    editor: 'reading-editor-1.4',
    sciencePrompt: 'science-configured-2.2.md',
    readingPrompt: 'reading-configured-2.2.md',
    executionLedger: true,
    resultsToolPreflight: true,
  }),
  [METHODS_FIRST_READING_PROFILE]: Object.freeze({
    allowCreation: false,
    editor: 'reading-editor-1.5',
    sciencePrompt: 'science-configured-2.3.md',
    readingPrompt: 'reading-configured-2.3.md',
    executionLedger: true,
    resultsToolPreflight: true,
  }),
  [CONTENT_COMPLETE_READING_PROFILE]: Object.freeze({
    allowCreation: true,
    editor: 'reading-editor-1.5',
    sciencePrompt: 'science-configured-2.4.md',
    readingPrompt: 'reading-configured-2.4.md',
    executionLedger: true,
    resultsToolPreflight: true,
  }),
});

export const isSupportedConfiguredReadingProfile = profile =>
  typeof profile === 'string' && Object.hasOwn(configuredProfiles, profile);

export const canCreateConfiguredReadingProfile = profile =>
  isSupportedConfiguredReadingProfile(profile) && configuredProfiles[profile].allowCreation;

export function configuredReadingProfile(profile, { creating = false } = {}) {
  if (creating ? !canCreateConfiguredReadingProfile(profile) : !isSupportedConfiguredReadingProfile(profile)) {
    const code = 'READING_BINDING_RETIRED';
    if (creating && isSupportedConfiguredReadingProfile(profile)) {
      const message = `新阅读请使用 ${DEFAULT_CONFIGURED_INSTRUCTION_PROFILE}，也可省略版本。`;
      throw Object.assign(new Error(`${code}：${message}`), { code, details: { message, replacement: DEFAULT_CONFIGURED_INSTRUCTION_PROFILE } });
    }
    throw Object.assign(new Error(code), { code });
  }
  return configuredProfiles[profile];
}

export const configuredEditorProfile = profile => configuredReadingProfile(profile).editor;
export const isContentCompleteReadingProfile = profile => profile === CONTENT_COMPLETE_READING_PROFILE;
export const isMethodsFirstReadingProfile = profile => profile === METHODS_FIRST_READING_PROFILE || isContentCompleteReadingProfile(profile);
export const configuredReadingUsesExecutionLedger = profile =>
  isSupportedConfiguredReadingProfile(profile) && configuredProfiles[profile].executionLedger;
export const configuredReadingRequiresResultsTools = profile =>
  isSupportedConfiguredReadingProfile(profile) && configuredProfiles[profile].resultsToolPreflight;
