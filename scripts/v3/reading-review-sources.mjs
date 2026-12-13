const validPage = page => Number.isSafeInteger(page) && page > 0;

export function uniquePdfRefs(refs) {
  const pages = new Map();
  for (const ref of refs) if (typeof ref?.source_id === 'string' && ref.locator?.kind === 'pdf-page' && validPage(ref.locator.page)) {
    const { source_id, locator: { page } } = ref;
    pages.set(JSON.stringify([source_id, page]), { source_id, locator: { kind: 'pdf-page', page } });
  }
  return [...pages.values()];
}

function registeredPage(ref, sources) {
  if (ref?.locator?.kind !== 'pdf-page' || !validPage(ref.locator.page)) return false;
  const matches = sources.filter(source => source.id === ref.source_id);
  return matches.length === 1 && /\.pdf$/iu.test(matches[0].path)
    && (matches[0].page === undefined || matches[0].page === ref.locator.page);
}

export function validateReviewIssueSources(issues, sources) {
  for (const [index, issue] of issues.entries()) {
    if (issue.source_refs === undefined) continue;
    if (!Array.isArray(issue.source_refs) || !issue.source_refs.length
      || issue.source_refs.some(ref => !registeredPage(ref, sources))) {
      const field = `issues.${index}.source_refs`;
      const code = 'READING_FIRST_REVIEW_SOURCE_LOCATION_INVALID';
      throw Object.assign(new Error(`${code}: ${field}`), { code, details: { field } });
    }
  }
}

export function proposeLocalReviewSourceScope({ issues, receiptFingerprint, sources, resultsScope = [], visuals = [], includeIssueRefs = true }) {
  return issues.map(({ id, issue, review_receipt_fingerprint }) => {
    const fingerprint = review_receipt_fingerprint ?? receiptFingerprint;
    const approvedMatches = resultsScope.filter(row => row.issue_id === id
      && (!row.review_receipt_fingerprint ? fingerprint === receiptFingerprint : row.review_receipt_fingerprint === fingerprint));
    const [approved] = approvedMatches.length === 1 ? approvedMatches : [];
    const originalPages = approved?.source_refs ?? (approved ? visuals.filter(visual =>
      approved.visual_ids.includes(visual.id) && approved.source_ids.includes(visual.source_id)) : []);
    const source_refs = fingerprint ? uniquePdfRefs([...(includeIssueRefs ? issue.source_refs ?? [] : []), ...originalPages])
      .filter(ref => registeredPage(ref, sources)) : [];
    return { review_receipt_fingerprint: fingerprint ?? null, issue_id: id, source_refs,
      ...(!source_refs.length ? { missing_source_location: fingerprint
        ? 'No authorized original PDF source ID and physical page for this issue.'
        : 'The current issue has no unambiguous accepted review receipt.' } : {}) };
  });
}

export function freezeLocalReviewSourceScope({ scope }) {
  return { review_source_scope: scope, review_source_refs: uniquePdfRefs(scope.flatMap(row => row.source_refs)),
    review_source_limits: scope.filter(row => row.missing_source_location).map(({ source_refs, ...limit }) => limit) };
}

export function validateReviewCropFallbacks(review, required) {
  if (!required?.length) return;
  function invalid(location) {
    const code = 'READING_FIRST_REVIEW_CROP_FALLBACK_REQUIRED';
    throw Object.assign(new Error(`${code}: ${location}`), { code, details: { field: location } });
  }
  const reported = review.review_crop_fallbacks;
  if (!Array.isArray(reported) || reported.length !== required.length) invalid('review_crop_fallbacks');
  for (const ref of required) {
    const rows = reported.filter(row => row?.issue_id === ref.issue_id && row.review_receipt_fingerprint === ref.review_receipt_fingerprint);
    const [row] = rows;
    const field = `review_crop_fallbacks.${ref.issue_id}`;
    if (rows.length !== 1) invalid(field);
    if (!Array.isArray(row.crop_paths) || !row.crop_paths.length || row.crop_paths.some(path => !ref.crop_paths.includes(path))) invalid(`${field}.crop_paths`);
    if (typeof row.prior_review_evidence !== 'string' || !row.prior_review_evidence.trim()) invalid(`${field}.prior_review_evidence`);
  }
}
