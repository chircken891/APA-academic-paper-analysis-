import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { readRegular } from './phase22-active-version.mjs';
import { inspectBilingualPublicationRecovery } from './phase22-publication.mjs';
import { parseRegisteredResearchMap } from './reading-first-index.mjs';

export const RECONCILIATION_PROFILE = 'reading-first-minor-reconciliation-1.0';
const languages = ['en', 'zh-CN'];
const identifier = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u;
const digest = /^sha256:[a-f0-9]{64}$/u;
const hasText = value => typeof value === 'string' && /\S/u.test(value);
export const reconciliationHash = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const fail = (code, details = {}) => { throw Object.assign(new Error(code), { code, details }); };
const diagnostic = error => ({ code: error.code ?? error.message, ...error.details });
const occurrence = (text, excerpt) => {
  const first = text.indexOf(excerpt);
  return first >= 0 && text.indexOf(excerpt, first + 1) < 0 ? first : -1;
};

function normalizeTarget(target) {
  const { id, kind, path, language, anchor, before, after, evidence } = target ?? {};
  if (!identifier.test(id ?? '') || !['body', 'heading', 'canvas'].includes(kind)
    || !hasText(path) || !languages.includes(language) || (anchor !== null && !hasText(anchor))
    || (kind !== 'body' && !anchor) || !hasText(before) || !hasText(after)
    || before === after || before.length > 8192 || after.length > 8192) {
    fail('RF_MINOR_RECONCILE_TARGET_INVALID', { id, path });
  }
  return { id, kind, path, language, anchor, before, after, evidence: evidence ?? { kind: 'missing' } };
}

function validateGroups(groups, targets) {
  if (!Array.isArray(groups) || !groups.length || new Set(groups.map(group => group?.id)).size !== groups.length) {
    fail('RF_MINOR_RECONCILE_REQUIREMENTS_REQUIRED');
  }
  const grouped = [];
  const byId = new Map(targets.map(target => [target.id, target]));
  for (const group of groups) {
    const { id, goal, target_ids: ids, required_languages: expected } = group ?? {};
    if (!identifier.test(id ?? '') || !hasText(goal) || !Array.isArray(ids) || !ids.length
      || !Array.isArray(expected) || !expected.length || expected.some(language => !languages.includes(language))
      || ids.some(target => !byId.has(target))
      || expected.some(language => !ids.some(target => byId.get(target).language === language))) {
      fail('RF_MINOR_RECONCILE_REQUIREMENT_INCOMPLETE', { id });
    }
    grouped.push(...ids);
  }
  if (grouped.length !== targets.length || new Set(grouped).size !== targets.length) {
    fail('RF_MINOR_RECONCILE_REQUIREMENT_INCOMPLETE');
  }
}

function assertTargetOwned(target, context) {
  const { path, kind, language } = target;
  if (kind === 'canvas') {
    if (!context.manifest.presentation_assets?.some(asset => asset.path === path && asset.language === language)) {
      fail('RF_MINOR_RECONCILE_TARGET_UNRELATED', { path });
    }
    return;
  }
  const support = context.manifest.targets.support.some(row => row.path === path);
  if (context.paper.paths[language] !== path && !(support && kind === 'body' && target.anchor)) {
    fail('RF_MINOR_RECONCILE_TARGET_UNRELATED', { path });
  }
}

function excerptAt({ target, bytes, phase, markdownStructure, verifyLinks }) {
  const { kind, path, anchor, before, after } = target;
  const expected = phase === 'before' ? before : after;
  if (kind === 'canvas') {
    const cards = parseRegisteredResearchMap(bytes, path).nodes.filter(node => node.id === anchor && node.type === 'text');
    const text = cards[0]?.text;
    if (cards.length !== 1 || typeof text !== 'string' || occurrence(text, expected) < 0
      || (phase === 'after' && text.includes(before))) fail('RF_MINOR_RECONCILE_CARD_CHANGED', { anchor });
    if (verifyLinks) verifyLinks(path, text);
    return text;
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const structure = markdownStructure(text);
  const heading = kind === 'heading' && phase === 'before' ? before : anchor;
  const sections = structure.headings.filter(row => row.name === heading);
  const section = sections[0];
  if (heading && sections.length !== 1) fail('RF_MINOR_RECONCILE_ANCHOR_CHANGED', { anchor: heading });
  if (kind === 'heading') {
    const line = text.slice(section.from, section.to).trim();
    if (section.name !== expected || /^(?:Personal Notes|个人备注|个人笔记)$/u.test(section.name)
      || structure.headings.some(row => row.from < section.from && /^(?:Personal Notes|个人备注|个人笔记)$/u.test(row.name))
      || phase === 'after' && structure.headings.some(row => row.name === before)) {
      fail('RF_MINOR_RECONCILE_HEADING_CHANGED', { anchor });
    }
    return line;
  }
  const start = section?.to ?? structure.protectedRanges[0][1];
  const end = structure.headings.find(row => row.from >= start && row.level <= (section?.level ?? 6))?.from ?? text.length;
  const span = text.slice(start, end);
  const at = occurrence(span, expected);
  if (at < 0 || (phase === 'after' && span.includes(before))
    || structure.protectedRanges.some(([a, b]) => start + at < b && start + at + expected.length > a)) {
    fail('RF_MINOR_RECONCILE_EXCERPT_CHANGED', { anchor });
  }
  if (verifyLinks) verifyLinks(path, expected);
  return expected;
}

export function readReconciliationTarget(target, tools) {
  assertTargetOwned(target, tools.context);
  const bytes = target.kind === 'canvas' ? readRegular(tools.root, target.path) : tools.readNote(target.path).bytes;
  if (target.kind === 'body' && tools.context.manifest.targets.support.some(row => row.path === target.path)) {
    const { headings } = tools.markdownStructure(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const section = headings.find(row => row.name === target.anchor);
    const owner = section && headings.findLast(row => row.level === 2 && row.from <= section.from);
    if (owner?.name !== (target.language === 'en' ? 'English' : '中文')) {
      fail('RF_MINOR_RECONCILE_LANGUAGE_MISMATCH', { path: target.path, anchor: target.anchor, language: target.language });
    }
  }
  const excerpt = excerptAt({ target, bytes, phase: 'after', markdownStructure: tools.markdownStructure, verifyLinks: tools.verifyLinks });
  return { bytes, target_sha256: reconciliationHash(excerpt) };
}

async function loadMaintenance(root, run, mode) {
  if (!identifier.test(run ?? '')) fail('RF_MINOR_RECONCILE_TRANSACTION_INVALID', { run });
  const base = 'Eval/apa-v3/runs/' + run + '/publication/';
  const verificationBytes = readRegular(root, base + 'VERIFICATION.json');
  const verification = JSON.parse(verificationBytes);
  const transaction = verification.transaction_id;
  const journalPath = '.apa-v3/phase22/transactions/' + transaction + '/journal.json';
  if (!identifier.test(transaction ?? '') || verification.status !== 'passed' || verification.journal_path !== journalPath) {
    fail('RF_MINOR_RECONCILE_TRANSACTION_INVALID', { run });
  }
  const intentBytes = readRegular(root, base + 'INTENT.json');
  const intent = JSON.parse(intentBytes);
  if (intent.schema_version !== 'phase22-maintenance-publication-1.0' || intent.run_id !== run
    || intent.transaction_id !== transaction || !same(intent.hashes, verification.hashes)) {
    fail('RF_MINOR_RECONCILE_TRANSACTION_INVALID', { run, transaction });
  }
  const journalBytes = readRegular(root, journalPath);
  const receipt = await inspectBilingualPublicationRecovery({ vaultRoot: root, run, transactionId: transaction,
    requireJournal: true, trustAnchor: intent.trust_anchor });
  const { authority } = receipt;
  const bytes = readRegular(root, base + 'INVENTORY.json');
  const inventory = JSON.parse(bytes);
  const journal = JSON.parse(journalBytes);
  const { review_hash, output_inventory_hash } = receipt.hashes;
  const maintenanceHashes = { review_hash, output_inventory_hash };
  if (receipt.status !== 'committed' || receipt.generation !== verification.generation || inventory.generation !== receipt.generation
    || inventory.run_id !== run || inventory.evidence_mode !== mode || inventory.schema_version !== 'phase22-maintenance-publication-1.0'
    || authority.original_source?.kind !== inventory.schema_version || authority.original_source.mode !== inventory.mode
    || authority.inventory_path !== join(root, base, 'INVENTORY.json') || authority.inventory_sha256 !== reconciliationHash(bytes)
    || intent.inventory_sha256 !== authority.inventory_sha256
    || authority.original_source.options_sha256 !== inventory.options_sha256 || reconciliationHash(journalBytes) !== reconciliationHash(readRegular(root, journalPath))
    || !same(inventory.hashes, maintenanceHashes) || !same(verification.hashes, maintenanceHashes) || !same(journal.hashes, receipt.hashes)
    || journal.state !== 'committed' || !same(journal.authority, authority)) {
    fail('RF_MINOR_RECONCILE_TRANSACTION_INVALID', { run, transaction });
  }
  return { inventory, verification, journal, proof: { run, transaction_id: transaction,
    authorization_id: authority.authorization_id, generation: receipt.generation, hashes: receipt.hashes,
    approval_sha256: authority.approval_record.sha256, inventory_sha256: reconciliationHash(bytes),
    intent_sha256: reconciliationHash(intentBytes), journal_sha256: reconciliationHash(journalBytes),
    verification_sha256: reconciliationHash(verificationBytes) } };
}

async function transactionEvidence(target, evidence, current, tools, { retained = false } = {}) {
  const runs = evidence.runs;
  if (!Array.isArray(runs) || !runs.length || new Set(runs).size !== runs.length) fail('RF_MINOR_RECONCILE_TRANSACTION_REQUIRED');
  const records = [];
  for (const run of runs) {
    if (!tools.transactionCache.has(run)) tools.transactionCache.set(run, loadMaintenance(tools.root, run, tools.evidenceMode));
    const { inventory, verification, journal, proof } = await tools.transactionCache.get(run);
    const item = inventory.files.find(row => row.path === target.path);
    const signed = journal.inventory.find(row => row.path === target.path);
    const checked = verification.verified_files.find(row => row.path === target.path);
    if (!item || item.action !== 'overwrite' || !signed || signed.state !== 'completed' || !checked
      || item.before_sha256 !== signed.before_sha256 || item.byte_sha256 !== signed.byte_sha256 || item.byte_sha256 !== checked.sha256
      || item.before_byte_length !== signed.before_byte_length || item.byte_length !== signed.byte_length || item.byte_length !== checked.byte_length) {
      fail('RF_MINOR_RECONCILE_TRANSACTION_TARGET_MISSING', { run });
    }
    const backup = readRegular(tools.root, signed.backup_path);
    if (backup.length !== signed.before_byte_length || reconciliationHash(backup) !== signed.before_sha256
      || (records.length && records.at(-1).after_sha256 !== signed.before_sha256)) {
      fail('RF_MINOR_RECONCILE_PREIMAGE_CHANGED', { run });
    }
    records.push({ proof, backup, before_sha256: signed.before_sha256, after_sha256: signed.byte_sha256 });
  }
  if (!retained && reconciliationHash(current.bytes) !== records.at(-1).after_sha256) fail('RF_MINOR_RECONCILE_POSTIMAGE_CHANGED');
  const oldExcerpt = excerptAt({ target, bytes: records[0].backup, phase: 'before', markdownStructure: tools.markdownStructure });
  return { kind: 'transaction', chain: records.map(({ backup, ...row }) => row),
    before_target_sha256: reconciliationHash(oldExcerpt), after_target_sha256: current.target_sha256 };
}

export async function verifyRetainedReconciliationProof(target, current, tools) {
  const { proof } = target;
  let observed;
  if (proof?.kind === 'transaction') {
    observed = await transactionEvidence(target, { runs: proof.chain?.map(row => row.proof.run) }, current, tools, { retained: true });
  } else if (proof?.kind === 'minor-result') observed = await tools.lockedEvidence(target, proof, current);
  else if (proof?.kind === 'content' && hasText(proof.gap)) return;
  if (!same(observed, proof) || !proof) fail('RF_MINOR_RECONCILE_PROOF_CHANGED');
}

export async function evaluateReconciliationIssue(proposal, issue, tools) {
  try {
    if (!hasText(proposal.conclusion) || !Array.isArray(proposal.targets) || !proposal.targets.length || proposal.targets.length > 256) {
      fail('RF_MINOR_RECONCILE_TARGETS_REQUIRED');
    }
    const targets = proposal.targets.map(normalizeTarget);
    if (new Set(targets.map(row => row.id)).size !== targets.length || new Set(targets.map(row =>
      JSON.stringify([row.path, row.anchor, row.language, row.kind, row.after]))).size !== targets.length) {
      fail('RF_MINOR_RECONCILE_DUPLICATE_TARGET');
    }
    validateGroups(proposal.requirements, targets);
    const affected = issue.affected_languages ?? (issue.kind === 'presentation' ? languages : []);
    if (affected.some(language => !targets.some(target => target.language === language))
      || targets.some(({ path, kind }) => kind === 'body' && tools.context.manifest.targets.support.some(row => row.path === path)
        && languages.some(language => !targets.some(target => target.path === path && target.language === language)))) {
      fail('RF_MINOR_RECONCILE_BILINGUAL_REQUIRED');
    }
    const rows = [];
    for (const target of targets) {
      const { evidence, ...location } = target;
      let current;
      try {
        current = readReconciliationTarget(target, tools);
        let proof;
        if (evidence.kind === 'transaction') proof = await transactionEvidence(target, evidence, current, tools);
        else if (evidence.kind === 'minor-result') proof = await tools.lockedEvidence(target, evidence, current);
        else if (evidence.kind === 'content' && hasText(evidence.gap)) proof = { kind: 'content', gap: evidence.gap };
        else fail('RF_MINOR_RECONCILE_HISTORY_REQUIRED');
        rows.push({ ...location, target_sha256: current.target_sha256, proof, status: 'matched' });
      } catch (error) {
        rows.push({ ...location, ...(current ? { target_sha256: current.target_sha256 } : {}),
          status: 'pending', ...diagnostic(error) });
      }
    }
    const needsConfirmation = rows.some(row => row.proof?.kind === 'content');
    let navigation;
    try { tools.verifyHeadingReferences(rows); }
    catch (error) { navigation = diagnostic(error); }
    return { status: !navigation && rows.every(row => row.status === 'matched') ? needsConfirmation ? 'confirmation_required' : 'ready' : 'pending',
      conclusion: proposal.conclusion, requirements: proposal.requirements, targets: rows, ...(navigation ? { navigation } : {}) };
  } catch (error) { return { status: 'pending', ...diagnostic(error) }; }
}
