const referenceKey = ({ review_receipt_fingerprint, issue_id }) => JSON.stringify([review_receipt_fingerprint, issue_id]);

export function advanceReviewIssueLedger(ledger, { review, receiptFingerprint, round }) {
  const current = review.issues.map((issue, index) => ({
    review_receipt_fingerprint: receiptFingerprint, issue_id: 'issue-' + (index + 1), review_round: round, issue,
  }));
  const byId = new Map(current.map(ref => [ref.issue_id, ref]));
  const outcomes = new Map((review.issue_outcomes ?? []).map(outcome => [referenceKey(outcome), outcome]));
  const continued = new Set();
  const updated = ledger.map(row => {
    const verifications = [];
    const pending = row.pending_references.flatMap(ref => {
      const outcome = outcomes.get(referenceKey(ref));
      if (!outcome) return [ref];
      verifications.push({ ...outcome, verifier_receipt_fingerprint: receiptFingerprint, verifier_round: round });
      for (const id of outcome.issue_ids) continued.add(id);
      return outcome.issue_ids.map(id => byId.get(id));
    });
    if (!verifications.length) return row;
    const pendingReferences = [...new Map(pending.map(ref => [referenceKey(ref), ref])).values()];
    return { ...row, status: pendingReferences.length ? 'pending' : 'resolved',
      pending_references: pendingReferences, verifications: [...row.verifications, ...verifications] };
  });
  for (const ref of current) {
    if (continued.has(ref.issue_id)) continue;
    const { issue, ...identity } = ref;
    updated.push({ ...identity, kind: issue.kind, severity: issue.severity, detail: issue.detail,
      evidence_location: issue.evidence_location ?? null, repair_owner: issue.repair_owner ?? null,
      impact: issue.impact ?? null, status: 'pending', pending_references: [ref], verifications: [] });
  }
  return updated;
}

export function unresolvedReviewIssues(ledger, severity) {
  return (ledger ?? []).filter(row => row.pending_references.some(ref => ref.issue.severity === severity));
}

export function unresolvedMinorIssueDisclosures(ledger) {
  const disclosures = new Map();
  for (const row of unresolvedReviewIssues(ledger, 'minor')) {
    for (const ref of row.pending_references) {
      const { issue, ...identity } = ref;
      if (issue.severity !== 'minor') continue;
      disclosures.set(referenceKey(ref), { ...identity, kind: issue.kind, severity: issue.severity, detail: issue.detail,
        evidence_location: issue.evidence_location ?? row.evidence_location, repair_owner: issue.repair_owner ?? row.repair_owner,
        impact: issue.impact ?? row.impact, status: 'pending' });
    }
  }
  return [...disclosures.values()];
}
