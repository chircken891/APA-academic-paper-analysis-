// The OpenCode package is installed independently of the vault checkout. Keep its
// supported input protocols explicit and check new capabilities in the frozen run.
export const evidenceRevision = 'reading-revision-1.4';
export const supportsEvidenceRevision = profile => profile === evidenceRevision;
export const supportsStrictRevision = profile => profile === 'reading-revision-1.3' || supportsEvidenceRevision(profile);
export const supportsScopedRevision = profile => profile === 'reading-revision-1.2' || supportsStrictRevision(profile);
export const supportsRevisionSubmission = profile => profile === 'reading-revision-1.1' || supportsScopedRevision(profile);

export const evidenceDependencies = Object.freeze([
  'scripts/lib/reading-profiles.mjs',
  'scripts/v3/reading-first-runtime.mjs',
  'scripts/v3/reading-review-evidence.mjs',
  'scripts/v3/reading-review-lineage.mjs',
  'scripts/v3/reading-session-cli.mjs',
]);

export const evidenceCapabilities = Object.freeze([
  'review-evidence-directory',
  'review-baseline-validation',
  'writer-knowledge-target-origins',
  'amend-repair-scope',
]);
