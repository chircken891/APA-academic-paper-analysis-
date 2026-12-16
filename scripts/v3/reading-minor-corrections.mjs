import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import MarkdownIt from 'markdown-it';
import { assertRegisteredCommit, normalizeIndexPath, readRegisteredCommit, readRegisteredObject, readRegular } from './phase22-active-version.mjs';
import { inspectCurrentRegisteredNote } from './current-vault-content.mjs';
import { inspectBilingualPublicationRecovery, withBilingualPublicationTextLock } from './phase22-publication.mjs';
import { parseRegisteredResearchMap, verifyReadingFirstPresentation } from './reading-first-index.mjs';
import { evaluateReconciliationIssue, readReconciliationTarget, RECONCILIATION_PROFILE,
  verifyRetainedReconciliationProof } from './reading-minor-reconciliation.mjs';

const BASE = 'Eval/apa-v3/post-publication-corrections';
const PROFILE = 'reading-first-minor-corrections-1.0';
const POLICY = '- 本库启用 APA 发布后默认修正。';
const markdown = new MarkdownIt();
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const TEXT_PATH = /^Wiki\/(sources|translations|methods|concepts)\/[^/]+\.md$/;
const SOURCE_PATH = /^(Clippings|Raw)\/.+\.(?:pdf|docx)$/i;
const TYPES = new Set(['typo', 'omitted_translation', 'caption', 'page_reference', 'figure_reference',
  'link', 'overview_wording', 'source_transcription']);
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const stamp = value => sha(json(value));
const fail = (code, details = {}) => { throw Object.assign(new Error(code), { code, details }); };
const hasText = value => typeof value === 'string' && /\S/u.test(value);
const diagnostic = error => ({ code: error.code ?? error.message, ...error.details });
const issueKey = ({ run, review_receipt_fingerprint, review_round, issue_id }) =>
  JSON.stringify([run, review_receipt_fingerprint ?? null, review_round ?? null, issue_id]);
const disclosed = member => member.unresolved_minor_issues?.map(issue => ({ ...issue, run: member.run }));
const rootPath = value => normalizeIndexPath(value) === value && value;

async function rootFor(vaultRoot, mode) {
  const root = resolve(vaultRoot);
  const entry = await lstat(root);
  if (await realpath(root) !== root || entry.isSymbolicLink() || !entry.isDirectory()) fail('RF_MINOR_VAULT_INVALID');
  if (mode === 'synthetic') {
    const local = relative(await realpath(tmpdir()), root);
    if (!local || local === '..' || local.startsWith('..' + sep) || isAbsolute(local)) fail('P22_SYNTHETIC_PUBLICATION_SCOPE');
  }
  return root;
}

function optional(root, path) {
  try { return readRegular(root, path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function ensureDirectory(root, path) {
  if (!rootPath(path)) fail('RF_MINOR_SCOPE_INVALID', { path });
  let current = root;
  for (const part of path.split('/')) {
    current = join(current, part);
    try { await mkdir(current); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const entry = await lstat(current);
    if (!entry.isDirectory() || entry.isSymbolicLink() || await realpath(current) !== current) fail('RF_MINOR_EVIDENCE_PATH', { path });
  }
}

async function immutable(root, path, bytes, { reconcile = false } = {}) {
  await ensureDirectory(root, posix.dirname(path));
  try { await writeFile(join(root, path), bytes, { flag: 'wx', flush: true }); }
  catch (error) {
    if (error.code !== 'EEXIST' || !reconcile || !optional(root, path)?.equals(bytes)) throw error;
  }
}

async function save(root, path, value) {
  const next = path + '.' + randomUUID() + '.writing';
  await immutable(root, next, json(value));
  optional(root, path);
  await rename(join(root, next), join(root, path));
}

const reconciliationName = /^RECONCILIATION-([a-f0-9]{64})-([a-f0-9]{64})\.json$/u;

function scopeFolder(id) { return BASE + '/' + sha(id).slice(7); }
const scopeRecordPath = folder => folder + '/SCOPE.json';
const planPath = folder => folder + '/PLAN.json';
const resultPath = (folder, planHash) => folder + '/RESULT-' + planHash.slice(7) + '.json';
const archivedPlanPath = (folder, planHash) => folder + '/PLAN-' + planHash.slice(7) + '.json';

const skipsCorrections = reply => /(?:只发布|仅发布|暂不(?:处理|修正|修复)|不(?:做|进行)?发布后修正)/u.test(reply);
const approvesContentConfirmation = reply => typeof reply === 'string'
  && /^(?:我)?(?:批准|确认|同意)[^\r\n]*$/u.test(reply.trim()) && !/(?:[?？]|吗)[。！!]?$/u.test(reply.trim());

function policyFor(root, reply) {
  if (skipsCorrections(reply)) return 'skip';
  if (/(?:发布后(?:直接|统一|再)?(?:处理|修改|修正|修复)|(?:轻微|小)问题(?:留到|放到)发布后)/u.test(reply)) return 'authorized';
  const policy = optional(root, 'AGENTS.md');
  return policy?.toString('utf8').split(/\r?\n/u).includes(POLICY) ? 'authorized' : 'not_authorized';
}

function validateMembers(members) {
  if (!Array.isArray(members) || !members.length
    || members.some(row => !IDENTIFIER.test(row?.run ?? '') || row.unresolved_minor_issues !== undefined
      && (!Array.isArray(row.unresolved_minor_issues)
        || row.unresolved_minor_issues.some(issue => issue?.severity !== 'minor' || !hasText(issue.issue_id)
          || !hasText(issue.detail))))
    || new Set(members.map(row => row.run)).size !== members.length) fail('RF_MINOR_SCOPE_INVALID');
  return members.map(({ run, unresolved_minor_issues }) => ({ run,
    ...(unresolved_minor_issues === undefined ? {} : { unresolved_minor_issues }) }));
}

/** Keep original order and blocked members even when only part of the request can be approved now. */
export async function recordReadingMinorPublicationScope({ vaultRoot, authorization, members, evidenceMode = 'actual',
  replacesAuthorizationId } = {}) {
  if (!hasText(authorization?.authorization_id) || !hasText(authorization?.user_reply)
    || !['actual', 'synthetic'].includes(evidenceMode)) fail('RF_MINOR_SCOPE_INVALID');
  const root = await rootFor(vaultRoot, evidenceMode);
  const authorizationId = authorization.authorization_id;
  const folder = scopeFolder(authorizationId);
  if (replacesAuthorizationId && optional(root, scopeRecordPath(scopeFolder(replacesAuthorizationId)))) {
    return { authorization_id: replacesAuthorizationId, status: 'retained_scope' };
  }
  const requested = validateMembers(members);
  const previous = optional(root, scopeRecordPath(folder));
  const value = { schema_version: PROFILE, vault_root: root, evidence_mode: evidenceMode,
    authorization: { authorization_id: authorizationId, user_reply: authorization.user_reply },
    members: requested, policy: previous ? JSON.parse(previous).policy : policyFor(root, authorization.user_reply) };
  await immutable(root, scopeRecordPath(folder), json(value), { reconcile: true });
  return { authorization_id: authorizationId, status: 'recorded', policy: value.policy };
}

function loadScope(root, folder) {
  const bytes = optional(root, scopeRecordPath(folder));
  if (!bytes) return null;
  const value = JSON.parse(bytes);
  if (value?.schema_version !== PROFILE || value.vault_root !== root
    || !hasText(value.authorization?.authorization_id) || !hasText(value.authorization.user_reply)
    || scopeFolder(value.authorization.authorization_id) !== folder
    || !['actual', 'synthetic'].includes(value.evidence_mode)
    || !['skip', 'authorized', 'not_authorized'].includes(value.policy)) fail('RF_MINOR_SCOPE_INVALID');
  validateMembers(value.members);
  return { ...value, scope_sha256: sha(bytes), folder };
}

async function scopes(root, { authorizationId, run } = {}) {
  if (authorizationId) return [loadScope(root, scopeFolder(authorizationId))].filter(Boolean);
  const folder = join(root, BASE);
  let entries;
  try {
    if (await realpath(folder) !== folder || !(await lstat(folder)).isDirectory()) fail('RF_MINOR_EVIDENCE_PATH');
    entries = await readdir(folder);
  } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return entries.filter(entry => /^[a-f0-9]{64}$/.test(entry)).map(entry => loadScope(root, BASE + '/' + entry))
    .filter(scope => scope && (!run || scope.members.some(member => member.run === run)));
}

async function queue(root) {
  const { readReadingFirstPublicationQueue } = await import('./reading-first-publication-queue.mjs');
  return readReadingFirstPublicationQueue({ vaultRoot: root });
}

function absoluteEvidence(root, run, path) {
  if (!isAbsolute(path ?? '') || resolve(path) !== path) fail('RF_MINOR_PUBLICATION_EVIDENCE_INVALID', { run, path });
  const file = relative(root, path).split(sep).join('/');
  if (!file.startsWith('Eval/apa-v3/runs/' + run + '/publication/') || !rootPath(file)) {
    fail('RF_MINOR_PUBLICATION_EVIDENCE_INVALID', { run, path });
  }
  return readRegular(root, file);
}

async function memberProof(root, scope, member, state) {
  const { run } = member;
  const original = state.approvals.find(row => row.authorization.authorization_id === scope.authorization.authorization_id);
  const originalEntry = original?.proposal.entries.find(entry => entry.input.run === run);
  const disclosedOriginal = originalEntry?.original.summary.unresolved_minor_issues ?? member.unresolved_minor_issues;
  if (!original || !same(original.authorization, scope.authorization) || original.proposal.evidence_mode !== scope.evidence_mode) {
    return { run, publication_status: 'approval_pending', issues: disclosed(member) ?? [] };
  }
  const originalMembers = original.proposal.members?.map(row => row.run) ?? original.proposal.entries.map(entry => entry.input.run);
  if (!same(originalMembers, scope.members.map(row => row.run))) fail('RF_MINOR_APPROVED_SCOPE_MISMATCH', { run });
  const item = state.entries.find(row => row.run === run);
  if (!item || item.status !== 'published') return { run, publication_status: item?.status ?? 'not_ready', issues: disclosed(member) ?? [] };
  const matching = state.approvals.find(row => row.authorization.authorization_id === item.authorization_id);
  const entry = matching?.proposal.entries.find(entry => entry.input.run === run);
  if (!entry || matching.proposal.evidence_mode !== scope.evidence_mode
    || originalEntry && !same(entry.original.summary.unresolved_minor_issues ?? [], disclosedOriginal ?? [])) {
    fail('RF_MINOR_APPROVED_SCOPE_MISMATCH', { run });
  }
  const { result } = item;
  const verificationPath = 'Eval/apa-v3/runs/' + run + '/publication/VERIFICATION.json';
  const bytes = readRegular(root, verificationPath);
  const record = JSON.parse(bytes);
  const final = record.unresolved_minor_issues ?? [];
  const recordChecks = { path: result?.verification_path === join(root, verificationPath), verified: record.status === 'passed',
    transaction: record.transaction_id === result?.transaction_id, generation: record.generation === result?.generation,
    hashes: same(result?.hashes, record.hashes), disclosed_issues: same(final, entry.original.summary.unresolved_minor_issues ?? []) };
  const invalid = Object.keys(recordChecks).filter(key => !recordChecks[key]);
  if (invalid.length) {
    fail('RF_MINOR_PUBLICATION_EVIDENCE_INVALID', { run, path: verificationPath, invalid });
  }
  const approval = JSON.parse(absoluteEvidence(root, run, record.approval_record));
  const inventoryBytes = absoluteEvidence(root, run, approval.inventory_path);
  const inventory = JSON.parse(inventoryBytes);
  if (approval.authorization_id !== item.authorization_id || approval.vault_root !== root || approval.run_id !== run
    || !same(matching.authorization.user_reply, approval.user_reply) || approval.inventory_sha256 !== sha(inventoryBytes)
    || !same(inventory.hashes, record.hashes) || !same(inventory.unresolved_minor_issues ?? [], final)
    || !same(record.verified_files, inventory.files.map(({ path, byte_sha256, byte_length }) => ({ path, sha256: byte_sha256, byte_length })))) {
    fail('RF_MINOR_PUBLICATION_EVIDENCE_INVALID', { run, path: record.approval_record });
  }
  const receipt = await inspectBilingualPublicationRecovery({ vaultRoot: root, run, transactionId: record.transaction_id,
    trustAnchor: item.attempt?.registration.trust_anchor, requireJournal: true,
    approvalRecord: record.approval_record, maintenanceWindowRecord: record.maintenance_window_record });
  if (receipt.status !== 'committed' || receipt.generation !== record.generation
    || receipt.hashes.review_hash !== record.hashes.review_hash || receipt.hashes.output_inventory_hash !== record.hashes.output_inventory_hash) {
    fail('RF_MINOR_PUBLICATION_EVIDENCE_INVALID', { run, path: verificationPath, stage: 'transaction',
      transaction_status: receipt.status, expected_hashes: record.hashes, actual_hashes: receipt.hashes });
  }
  return { run, publication_status: 'verified', authorization_id: item.authorization_id, transaction_id: record.transaction_id,
    generation: record.generation, verification_path: verificationPath, verification_sha256: sha(bytes),
    paper_id: entry.original.paper_id, issues: disclosed({ run, unresolved_minor_issues: final }),
    ...(skipsCorrections(matching.authorization.user_reply) ? { skip: true } : {}) };
}

async function publicationProofs(root, scope, providedQueue) {
  const state = providedQueue ?? await queue(root);
  const members = [];
  for (const member of scope.members) {
    try { members.push(await memberProof(root, scope, member, state)); }
    catch (error) {
      members.push({ run: member.run, publication_status: 'evidence_required', issues: disclosed(member) ?? [],
        error: diagnostic(error) });
    }
  }
  return { members, ready: members.every(row => row.publication_status === 'verified'),
    applying: state.entries.some(row => row.status === 'applying') };
}

function pendingReason(issue) {
  if (!DIGEST.test(issue.review_receipt_fingerprint ?? '') || !Number.isSafeInteger(issue.review_round)) {
    return { code: 'RF_MINOR_ISSUE_ORIGIN_AMBIGUOUS', reason: '需要唯一对应的原审查回执与轮次。' };
  }
  if (!hasText(issue.evidence_location)) return { code: 'RF_MINOR_SOURCE_LOCATION_REQUIRED', reason: '需要原意见所指的原文、图或表的定位。' };
  return { code: 'RF_MINOR_PROPOSAL_REQUIRED', reason: '需要核对来源并提出唯一定位的最小修改。' };
}

function memberStatus(scope, proofs, results = []) {
  const outcomes = new Map(results.map(row => [issueKey(row), row]));
  const members = proofs.members.map(({ issues, ...member }) => {
    const counts = { original: issues.length, corrected: 0, already_resolved: 0, pending: 0, skipped: 0 };
    const rows = issues.map(issue => {
      const outcome = (scope.policy === 'skip' || member.skip) ? { status: 'skipped', reason: '按本次发布指令跳过。' }
        : outcomes.get(issueKey(issue)) ?? { status: 'pending', ...pendingReason(issue) };
      counts[outcome.status]++;
      return { ...issue, ...outcome };
    });
    return { ...member, counts, issues: rows };
  });
  const rows = members.flatMap(row => row.issues);
  const stillPending = rows.some(row => row.status === 'pending');
  return { members, status: !proofs.ready ? 'waiting_publication'
    : !stillPending ? 'complete' : rows.some(row => ['corrected', 'already_resolved'].includes(row.status)) ? 'partial' : 'published_pending' };
}

function targetNote(root, snapshot, path, planned) {
  if (!TEXT_PATH.test(path) || !rootPath(path)) fail('RF_MINOR_TARGET_PATH_INVALID', { path });
  const bytes = planned?.get(path) ?? readRegular(root, path);
  const note = inspectCurrentRegisteredNote(snapshot, path, bytes);
  return { ...note, bytes, text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
}

function memberContext(root, snapshot, member) {
  const paper = snapshot.generation.papers.find(row => row.paper_id === member.paper_id && row.run_id === member.run);
  if (!paper) fail('RF_MINOR_PAPER_NOT_CURRENT', { run: member.run, paper_id: member.paper_id });
  const bytes = readRegisteredObject(snapshot, paper.reader_presentation.path).bytes;
  const manifest = verifyReadingFirstPresentation(paper, bytes, snapshot.generation);
  return { paper, manifest };
}

function uniquePosition(text, value, path) {
  const start = text.indexOf(value);
  if (start < 0 || text.indexOf(value, start + 1) >= 0) fail('RF_MINOR_PREIMAGE_NOT_UNIQUE', { path });
  return start;
}

function markdownStructure(text) {
  const front = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u.exec(text);
  if (!front) fail('RF_MINOR_TARGET_MISSING_YAML');
  const start = front[0].length;
  const body = text.slice(start), lineStarts = [start];
  for (const match of body.matchAll(/\n/gu)) lineStarts.push(start + match.index + 1);
  const headings = [], protectedRanges = [[0, start]];
  for (const token of markdown.parse(body, {})) {
    if (!token.map || !['heading_open', 'fence', 'code_block', 'html_block'].includes(token.type)) continue;
    const from = lineStarts[token.map[0]], to = lineStarts[token.map[1]] ?? text.length;
    protectedRanges.push([from, to]);
    if (token.type === 'heading_open') {
      const line = text.slice(from, to).trim();
      const name = line.replace(/^#{1,6}\s+/u, '').replace(/\s+#+$/u, '').trim();
      headings.push({ from, to, name, level: Number(token.tag.slice(1)) });
      if (/^(?:Personal Notes|个人备注|个人笔记)$/u.test(name)) protectedRanges.push([from, text.length]);
    }
  }
  for (const match of text.matchAll(/<!--[\s\S]*?-->|(?:^|[ \t])\^[\w-]+[ \t]*(?=\r?$)/gmu)) {
    protectedRanges.push([match.index, match.index + match[0].length]);
  }
  const anchors = [...headings.map(row => row.name), ...[...text.matchAll(/(?:^|[ \t])(\^[\w-]+)[ \t]*(?=\r?$)/gmu)].map(row => row[1])];
  return { headings, protectedRanges, anchors };
}

function supportsPaperAddition(note, context, anchor, language) {
  const state = /<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/u.exec(note.text);
  const additions = state ? JSON.parse(Buffer.from(state[1], 'base64')).item?.paper_additions : [];
  const addition = additions?.find(row => row.paper_id === context.paper.paper_id);
  if (!addition) return false;
  const title = typeof addition.title === 'string' ? addition.title : addition.title?.[language] ?? addition.paper_id;
  const prefix = (language === 'en' ? 'Addition from ' : '论文增补：') + title;
  return anchor === prefix || anchor.startsWith(prefix + ' · ');
}

function validateEdit({ root, snapshot, context, change, already }) {
  const { path, before, after, anchor, language } = change ?? {};
  if (!hasText(before) || !hasText(after) || before.length > 4096 || after.length > 4096
    || /[\x00-\x08\x0B\x0C\x0E-\x1F]/u.test(before + after)
    || !['en', 'zh-CN'].includes(language) || !hasText(anchor)) fail('RF_MINOR_EDIT_INVALID', { path });
  const note = targetNote(root, snapshot, path);
  const shared = context.manifest.targets.support.some(row => row.path === path);
  if (context.paper.paths[language] !== path && !(shared && supportsPaperAddition(note, context, anchor, language))) {
    fail('RF_MINOR_TARGET_UNRELATED', { path, anchor });
  }
  if (already && before !== after && note.text.includes(before)) fail('RF_MINOR_STILL_PRESENT', { path, anchor });
  const input = already ? after : before;
  const from = uniquePosition(note.text, input, path), to = from + input.length;
  const structure = markdownStructure(note.text);
  const section = structure.headings.filter(row => row.name === anchor);
  const end = structure.headings.find(row => row.from >= section[0]?.to && row.level <= section[0]?.level)?.from ?? note.text.length;
  if (section.length !== 1 || from < section[0].to || to > end
    || structure.protectedRanges.some(([a, b]) => from < b && to > a)) fail('RF_MINOR_PROTECTED_OR_OUTSIDE_SECTION', { path, anchor });
  return { path, before: input, after, anchor, language, from, to, preimage: sha(note.bytes) };
}

function evidenceFor(root, snapshot, context, issue, proposal) {
  const { evidence, kind } = proposal;
  if (!TYPES.has(kind)) fail('RF_MINOR_OUTSIDE_TEXT_SCOPE', { resource_id: proposal.resource_id });
  if (evidence?.basis !== 'explicit' || !hasText(evidence.location) || !hasText(evidence.quote)
    || evidence.issue_location !== issue.evidence_location
    || !SOURCE_PATH.test(evidence.path) || !DIGEST.test(evidence.sha256 ?? '')) {
    fail('RF_MINOR_SOURCE_EVIDENCE_REQUIRED', { reason: '需要原文明确记载与唯一定位。' });
  }
  const binding = context.manifest.citation?.sources.find(row => row.path === evidence.path);
  const registered = snapshot.generation.objects.find(row => row.kind === 'asset' && row.path === evidence.path);
  if (!(binding || context.manifest.targets.assets.includes(evidence.path)) || registered?.sha256 !== evidence.sha256
    || binding && binding.sha256 !== evidence.sha256 || sha(readRegular(root, evidence.path)) !== evidence.sha256) {
    fail('RF_MINOR_SOURCE_CHANGED', { path: evidence.path });
  }
  return { path: evidence.path, sha256: evidence.sha256, issue_location: evidence.issue_location,
    location: evidence.location, quote: evidence.quote, basis: evidence.basis };
}

function explicitFact(haystack, fact) {
  if (!haystack.includes(fact)) return false;
  if (!/^[+-]?\d+(?:[.,]\d+)*$/u.test(fact)) return true;
  for (let at = haystack.indexOf(fact); at >= 0; at = haystack.indexOf(fact, at + 1)) {
    if (!/[\d.,+\-]$/u.test(haystack.slice(0, at))
      && !/^(?:\d|[.,]\d)/u.test(haystack.slice(at + fact.length))) return true;
  }
  return false;
}

function validateIssue(root, snapshot, context, issue, proposal) {
  if (proposal.disposition === 'pending') {
    if (!hasText(proposal.reason) || !hasText(proposal.required_evidence)) fail('RF_MINOR_PENDING_REASON_REQUIRED');
    return { ...issue, status: 'pending', reason: proposal.reason, required_evidence: proposal.required_evidence,
      ...(hasText(proposal.resource_id) ? { resource_id: proposal.resource_id } : {}) };
  }
  if (pendingReason(issue).code !== 'RF_MINOR_PROPOSAL_REQUIRED') fail(pendingReason(issue).code);
  const already = proposal.disposition === 'already_resolved';
  const { edits } = proposal;
  if ((!already && proposal.disposition !== 'correct') || !Array.isArray(edits) || !edits.length
    || !hasText(proposal.conclusion) || !['en', 'zh-CN'].every(language => edits.some(change => change.language === language))) {
    fail('RF_MINOR_BILINGUAL_BASIS_REQUIRED');
  }
  const evidence = evidenceFor(root, snapshot, context, issue, proposal);
  const changesNumber = edits.some(({ before, after }) => !same(String(before).match(/\d+(?:[.,]\d+)*/gu), String(after).match(/\d+(?:[.,]\d+)*/gu)));
  if (changesNumber && !['page_reference', 'figure_reference', 'source_transcription', 'link'].includes(proposal.kind)) {
    fail('RF_MINOR_TRANSCRIPTION_EVIDENCE_REQUIRED');
  }
  if (proposal.kind === 'source_transcription' && (!hasText(proposal.fact) || !explicitFact(evidence.quote, proposal.fact)
    || edits.some(change => change.before !== change.after && !explicitFact(change.after, proposal.fact)))) {
    fail('RF_MINOR_TRANSCRIPTION_EVIDENCE_REQUIRED');
  }
  const ranges = edits.map(change => validateEdit({ root, snapshot, context, change, already }));
  if (!already && !ranges.some(row => row.before !== row.after)) fail('RF_MINOR_NO_CHANGE');
  return { ...issue, status: already ? 'already_resolved' : 'pending', intent: already ? 'confirm' : 'correct',
    correction_kind: proposal.kind, conclusion: proposal.conclusion, evidence,
    ...(proposal.fact ? { fact: proposal.fact } : {}), ranges };
}

function conflictingRanges(rows) {
  const conflicts = new Set(), byPath = new Map();
  for (const row of rows) {
    for (const range of row.ranges ?? []) {
      if (range.before === range.after) continue;
      const others = byPath.get(range.path) ?? [];
      for (const [other, prior] of others) {
        if (range.from < prior.to && range.to > prior.from
          && !(range.from === prior.from && range.to === prior.to && range.after === prior.after)) {
          conflicts.add(issueKey(row)); conflicts.add(issueKey(other));
        }
      }
      others.push([row, range]);
      byPath.set(range.path, others);
    }
  }
  return conflicts;
}

function plannedChangeRanges(rows) {
  const byPath = new Map();
  for (const row of rows) for (const range of row.ranges ?? []) {
    if (range.before === range.after) continue;
    const ranges = byPath.get(range.path) ?? [];
    if (!ranges.some(prior => prior.from === range.from && prior.to === range.to && prior.after === range.after)) ranges.push(range);
    byPath.set(range.path, ranges);
  }
  return byPath;
}

function makeWrites(root, snapshot, rows) {
  const contents = new Map(), writes = [];
  for (const [path, edits] of plannedChangeRanges(rows)) {
    const before = targetNote(root, snapshot, path);
    const text = applyRanges(before.text, edits);
    const result = Buffer.from(text);
    assertTextDiff(before.text, text, path);
    targetNote(root, snapshot, path, new Map([[path, result]]));
    contents.set(path, result);
    writes.push({ path, preimage: sha(before.bytes), postimage: sha(result), edits });
  }
  return { writes, contents };
}

function applyRanges(text, edits) {
  for (const row of [...edits].sort((a, b) => b.from - a.from)) {
    if (text.slice(row.from, row.to) !== row.before) fail('RF_MINOR_PLAN_PREIMAGE_CHANGED', { path: row.path });
    text = text.slice(0, row.from) + row.after + text.slice(row.to);
  }
  return text;
}

function reverseRanges(edits) {
  let adjustment = 0;
  return [...edits].sort((a, b) => a.from - b.from).map(row => {
    const from = row.from + adjustment;
    adjustment += row.after.length - row.before.length;
    return { path: row.path, from, to: from + row.after.length, before: row.after, after: row.before };
  });
}

function assertTextDiff(before, after, path) {
  const protectedText = text => markdownStructure(text).protectedRanges.map(([from, to]) => text.slice(from, to));
  if (!same(markdownStructure(before).anchors, markdownStructure(after).anchors)
    || !same(protectedText(before), protectedText(after))) fail('RF_MINOR_PROTECTED_REGION_CHANGED', { path });
}

function localLinks(text) {
  const links = [];
  for (const match of text.matchAll(/!?\[\[([^\]|\n]+)(?:\|[^\]\n]+)?\]\]/gu)) links.push({ target: match[1], wiki: true });
  for (const token of markdown.parse(text, {})) for (const child of token.children ?? []) {
    if (child.type === 'link_open' || child.type === 'image') links.push({ target: child.attrGet(child.type === 'image' ? 'src' : 'href'), wiki: false });
  }
  return links.filter(row => row.target && !/^(?:https?:|mailto:)/iu.test(row.target));
}

function linkPath(paths, from, { target, wiki }) {
  const [raw] = target.split('#');
  const name = decodeURIComponent(raw);
  if (!name) return from;
  let path = wiki && /^(Wiki|Figures|Raw|Clippings)\//u.test(name)
    ? name : posix.normalize(posix.join(posix.dirname(from), name));
  if (wiki && !paths.includes(path)) {
    if (paths.includes(path + '.md')) return path + '.md';
    if (!name.includes('/')) {
      const matches = paths.filter(entry => [posix.basename(entry), posix.basename(entry, '.md')].includes(name));
      if (matches.length === 1) path = matches[0];
    }
  }
  return path;
}

function checkLinks(root, snapshot, from, links, contents) {
  const paths = snapshot.generation.objects.map(row => row.path);
  for (const { target, wiki } of links) {
    const [, fragment] = target.split('#');
    const anchor = fragment && decodeURIComponent(fragment);
    const path = linkPath(paths, from, { target, wiki });
    if (!paths.includes(path)) fail('RF_MINOR_LINK_UNREGISTERED', { from, target });
    if (anchor && path.endsWith('.md')) {
      const bytes = contents?.get(path) ?? readRegular(root, path);
      inspectCurrentRegisteredNote(snapshot, path, bytes);
      const matches = markdownStructure(bytes.toString('utf8')).anchors.filter(heading => heading === anchor);
      if (matches.length !== 1) fail('RF_MINOR_ANCHOR_INVALID', { from, target });
    }
  }
}

function verifyAffectedNavigation(root, snapshot, contexts, edits, contents) {
  assertRegisteredCommit(snapshot);
  if (!edits.length) return;
  for (const { path, preimage, postimage, edits: ranges } of edits) {
    const output = contents?.get(path) ?? readRegular(root, path);
    const after = output.toString('utf8');
    const before = applyRanges(after, reverseRanges(ranges));
    if (sha(output) !== postimage || sha(before) !== preimage) fail('RF_MINOR_NAVIGATION_PREIMAGE_CHANGED', { path });
    const beforeLinks = new Set(localLinks(before).map(row => JSON.stringify(row)));
    const afterLinks = localLinks(after).filter(row => !beforeLinks.has(JSON.stringify(row)));
    checkLinks(root, snapshot, path, afterLinks, contents);
    if (!snapshot.index.documents.some(row => row.path === path)
      || !snapshot.generation.objects.some(row => row.path === path && ['v3-note', 'support'].includes(row.kind))) {
      fail('RF_MINOR_INDEX_OR_GRAPH_IDENTITY', { path });
    }
  }
  const paths = new Set(edits.map(row => row.path));
  const registeredPaths = snapshot.generation.objects.map(row => row.path);
  const manifests = [...contexts.values()].map(row => row.manifest).filter(manifest =>
    [...Object.values(manifest.targets.notes), ...manifest.targets.support].some(row => paths.has(row.path)));
  for (const manifest of manifests) for (const asset of manifest.presentation_assets ?? []) {
    const canvas = parseRegisteredResearchMap(readRegular(root, asset.path), asset.path);
    const links = canvas.nodes.flatMap(node => {
      const references = typeof node.text === 'string' ? localLinks(node.text) : [];
      if (node.type === 'file' && node.file) references.push({ target: node.file + (node.subpath ?? ''), wiki: true });
      return references;
    }).filter(link => paths.has(linkPath(registeredPaths, asset.path, link)));
    checkLinks(root, snapshot, asset.path, links, contents);
  }
}

function approvedPlan(root, scope, expectedSha) {
  const bytes = optional(root, planPath(scope.folder));
  if (!bytes) return null;
  if (expectedSha && sha(bytes) !== expectedSha) fail('RF_MINOR_PLAN_CHANGED');
  const plan = JSON.parse(bytes);
  if (plan.schema_version !== PROFILE || plan.scope_sha256 !== scope.scope_sha256) fail('RF_MINOR_PLAN_CHANGED');
  return { plan, plan_sha256: sha(bytes) };
}

function planResult(root, scope, planned) {
  if (!planned) return null;
  const bytes = optional(root, resultPath(scope.folder, planned.plan_sha256));
  if (!bytes) return null;
  const result = JSON.parse(bytes);
  if (result.plan_sha256 !== planned.plan_sha256 || result.scope_sha256 !== scope.scope_sha256) fail('RF_MINOR_RESULT_BINDING_CHANGED');
  return result;
}

function previousResult(root, scope, plan) {
  if (!plan.previous_plan_sha256) return null;
  const fingerprint = plan.previous_plan_sha256;
  if (!DIGEST.test(fingerprint)) fail('RF_MINOR_PLAN_BINDING_CHANGED');
  const archive = readRegular(root, archivedPlanPath(scope.folder, fingerprint));
  if (sha(archive) !== fingerprint) fail('RF_MINOR_PLAN_BINDING_CHANGED');
  const result = planResult(root, scope, { plan_sha256: fingerprint });
  if (!result || result.status === 'correcting') fail('RF_MINOR_RESULT_BINDING_CHANGED');
  return result;
}

function carriedOutcomes(result) {
  return new Map((result?.outcomes ?? []).filter(row => row.status !== 'pending').map(row => [issueKey(row), row]));
}

function requiredScope(matches) {
  if (matches.length !== 1) fail(matches.length ? 'RF_MINOR_SCOPE_AMBIGUOUS' : 'RF_MINOR_SCOPE_NOT_FOUND',
    { authorization_ids: matches.map(row => row.authorization.authorization_id) });
  return matches[0];
}

function originalOutcomes(root, scope) {
  const planned = approvedPlan(root, scope);
  const saved = planResult(root, scope, planned);
  const prior = planned && previousResult(root, scope, planned.plan);
  return { planned, saved, outcomes: saved?.outcomes?.length ? saved.outcomes : [...carriedOutcomes(prior).values()] };
}

// Match a prior lock-protected text correction only when its plan, backup and
// write result independently bind the same published run and requested span.
async function lockedReconciliationEvidence({ root, scope, proofs, context, issue }, target, evidence, current) {
  const { plan_sha256: planHash } = evidence;
  if (!DIGEST.test(planHash ?? '') || evidence.authorization_id !== scope.authorization.authorization_id
    || target.kind !== 'body') fail('RF_MINOR_RECONCILE_LOCKED_APPROVAL_REQUIRED');
  const planned = approvedPlan(root, scope);
  const bytes = readRegular(root, planned?.plan_sha256 === planHash ? planPath(scope.folder) : archivedPlanPath(scope.folder, planHash));
  const plan = JSON.parse(bytes);
  if (sha(bytes) !== planHash || plan.scope_sha256 !== scope.scope_sha256 || !same(plan.members, proofs.members)) {
    fail('RF_MINOR_RECONCILE_LOCKED_APPROVAL_REQUIRED');
  }
  const result = planResult(root, scope, { plan_sha256: planHash });
  const write = plan.writes.find(row => row.path === target.path);
  const planIssue = plan.rows.find(row => issueKey(row) === issueKey(issue));
  const range = planIssue?.ranges?.find(row => row.path === target.path && row.anchor === target.anchor
    && row.language === target.language && row.before === target.before && row.after === target.after);
  const backupPath = scope.folder + '/backup/' + sha(target.path).slice(7) + '.bin';
  if (!write || !range || !result || result.status === 'correcting' || result.verified_files[target.path] !== 'verified'
    || write.preimage !== result.backup_hashes[target.path] || write.preimage !== range.preimage
    || !write.edits.some(edit => same(edit, range))) fail('RF_MINOR_RECONCILE_LOCKED_WRITE_REQUIRED');
  const backup = readRegular(root, backupPath);
  if (sha(backup) !== write.preimage || backup.toString('utf8').slice(range.from, range.to) !== target.before) {
    fail('RF_MINOR_RECONCILE_PREIMAGE_CHANGED', { path: target.path });
  }
  const postimage = Buffer.from(applyRanges(backup.toString('utf8'), write.edits));
  if (sha(postimage) !== write.postimage) fail('RF_MINOR_RECONCILE_POSTIMAGE_CHANGED', { path: target.path });
  if (context.paper.paths[target.language] !== target.path
    && !supportsPaperAddition(targetNote(root, context.snapshot, target.path), context, target.anchor, target.language)) {
    fail('RF_MINOR_RECONCILE_TARGET_UNRELATED', { path: target.path });
  }
  return { kind: 'minor-result', authorization_id: evidence.authorization_id, plan_sha256: planHash,
    result_sha256: sha(readRegular(root, resultPath(scope.folder, planHash))), before_sha256: write.preimage,
    after_sha256: write.postimage, before_target_sha256: sha(target.before), after_target_sha256: current.target_sha256 };
}

function verifyReconciledHeadingReferences(root, snapshot, context, targets) {
  const headings = targets.filter(target => target.kind === 'heading');
  if (!headings.length) return;
  const paths = snapshot.generation.objects.map(row => row.path);
  for (const heading of headings) {
    const refs = (from, text, anchor) => localLinks(text).filter(link => {
      const [, fragment] = link.target.split('#');
      return fragment && decodeURIComponent(fragment) === anchor && linkPath(paths, from, link) === heading.path;
    }).length;
    const requireLinks = (path, text, candidates, card) => {
      if (refs(path, text, heading.before)) fail('RF_MINOR_RECONCILE_OLD_ANCHOR_PRESENT', { path, anchor: heading.before, card });
      if (refs(path, text, heading.after) !== candidates.reduce((total, target) => total + refs(path, target.after, heading.after), 0)) {
        fail('RF_MINOR_RECONCILE_ANCHOR_TARGET_MISSING', { path, anchor: heading.after, card });
      }
    };
    for (const path of Object.values(context.paper.paths)) {
      const note = targetNote(root, snapshot, path);
      requireLinks(path, note.text, targets.filter(target => target.kind === 'body' && target.path === path));
    }
    for (const { path } of context.manifest.presentation_assets ?? []) {
      const map = parseRegisteredResearchMap(readRegular(root, path), path);
      for (const node of map.nodes) {
        const text = node.type === 'file' ? '[[' + node.file + (node.subpath ?? '') + ']]' : node.text;
        if (text) requireLinks(path, text, targets.filter(target => target.kind === 'canvas'
          && target.path === path && target.anchor === node.id), node.id);
      }
    }
  }
}

function reconciliationTools(root, scope, snapshot, proofs, member, issue, transactionCache = new Map()) {
  const context = { ...memberContext(root, snapshot, member), snapshot };
  return { root, context, markdownStructure, evidenceMode: scope.evidence_mode, transactionCache,
    readNote: path => targetNote(root, snapshot, path),
    verifyLinks: (path, text) => checkLinks(root, snapshot, path, localLinks(text)),
    verifyHeadingReferences: targets => verifyReconciledHeadingReferences(root, snapshot, context, targets),
    lockedEvidence: (target, evidence, current) =>
      lockedReconciliationEvidence({ root, scope, proofs, context, issue }, target, evidence, current) };
}

async function reconciliationRecords(root, scope) {
  const names = await readdir(join(root, scope.folder));
  return names.sort().flatMap(name => {
    const match = reconciliationName.exec(name);
    if (!match) return [];
    try {
      const file = scope.folder + '/' + name;
      const bytes = readRegular(root, file);
      if (sha(bytes) !== 'sha256:' + match[2]) fail('RF_MINOR_RECONCILE_RECORD_CHANGED');
      const record = JSON.parse(bytes);
      if (record.schema_version !== RECONCILIATION_PROFILE || record.plan_sha256 !== 'sha256:' + match[1]
        || record.scope_sha256 !== scope.scope_sha256 || stamp(record.plan) !== record.plan_sha256
        || !same(record.plan.authorization, scope.authorization) || record.plan.scope_sha256 !== scope.scope_sha256
        || !Array.isArray(record.plan.issues)
        || !same(record.authorization, scope.authorization)) fail('RF_MINOR_RECONCILE_RECORD_CHANGED');
      const issues = record.plan.issues.filter(row => row.status === 'ready' || row.status === 'confirmation_required');
      if (!issues.length) fail('RF_MINOR_RECONCILE_RECORD_CHANGED');
      return [{ file, record: { ...record, issues } }];
    } catch (error) {
      return [{ file: scope.folder + '/' + name, error: diagnostic(error) }];
    }
  });
}

async function effectiveMinorStatus(root, scope, proofs, rawOutcomes) {
  const records = await reconciliationRecords(root, scope);
  const outcomes = new Map(rawOutcomes.map(row => [issueKey(row), row]));
  const errors = records.filter(row => row.error);
  const raw = memberStatus(scope, proofs, rawOutcomes);
  const original = new Map(raw.members.map(member => [member.run, member.counts]));
  if (records.some(row => row.record) && proofs.ready) {
    const snapshot = await readRegisteredCommit({ vaultRoot: root });
    const transactionCache = new Map();
    for (const { file, record } of records) {
      if (!record) continue;
      for (const row of record.issues) {
        const key = issueKey(row);
        const member = proofs.members.find(({ run }) => run === row.run);
        const disclosed = member?.issues.find(issue => issueKey(issue) === key);
        if (!disclosed || member.skip || outcomes.has(key) && outcomes.get(key).status !== 'pending') continue;
        try {
          if (!snapshot.ok || snapshot.evidence_mode !== scope.evidence_mode || row.paper_id !== member.paper_id
            || row.verification_sha256 !== member.verification_sha256 || row.transaction_id !== member.transaction_id
            || !row.targets?.length || !['ready', 'confirmation_required'].includes(row.status)
            || row.status === 'confirmation_required' && (!approvesContentConfirmation(record.confirmation?.user_reply)
              || record.confirmation.plan_sha256 !== record.plan_sha256)) {
            fail('RF_MINOR_RECONCILE_BASELINE_CHANGED');
          }
          const tools = reconciliationTools(root, scope, snapshot, proofs, member, disclosed, transactionCache);
          for (const target of row.targets) {
            const current = readReconciliationTarget(target, tools);
            if (target.status !== 'matched' || current.target_sha256 !== target.target_sha256) {
              fail('RF_MINOR_RECONCILE_TARGET_CHANGED', { path: target.path, anchor: target.anchor });
            }
            await verifyRetainedReconciliationProof(target, current, tools);
          }
          tools.verifyHeadingReferences(row.targets);
          outcomes.set(key, { ...disclosed, status: 'already_resolved', reconciliation: {
            record_path: file, method: row.status === 'ready' ? 'verified_history' : 'approved_current_content',
            targets: row.targets.map(({ path, anchor, language, target_sha256 }) => ({ path, anchor, language, target_sha256 })),
          } });
        } catch (error) {
          errors.push({ file, run: row.run, issue_id: row.issue_id, review_round: row.review_round, error: diagnostic(error) });
        }
      }
    }
  }
  const effective = memberStatus(scope, proofs, [...outcomes.values()]);
  for (const member of effective.members) {
    member.raw_counts = original.get(member.run);
    member.effective_counts = member.counts;
  }
  return { ...effective, ...(errors.length ? { reconciliation_diagnostics: errors } : {}) };
}

async function reconciliationPreview(root, scope, proposals, currentChecks) {
  if (scope.policy !== 'authorized') fail('RF_MINOR_CORRECTION_NOT_AUTHORIZED');
  if (!Array.isArray(proposals) || !proposals.length) fail('RF_MINOR_RECONCILE_PROPOSALS_REQUIRED');
  const proofs = await publicationProofs(root, scope);
  const { outcomes, saved } = originalOutcomes(root, scope);
  if (!proofs.ready || proofs.applying || saved?.status === 'correcting') fail('RF_MINOR_PUBLICATION_PENDING', memberStatus(scope, proofs));
  const snapshot = await readRegisteredCommit({ vaultRoot: root });
  if (!snapshot.ok || snapshot.evidence_mode !== scope.evidence_mode) fail('RF_MINOR_REGISTRY_UNAVAILABLE', { errors: snapshot.errors });
  const seen = new Set();
  const transactionCache = new Map();
  const rows = [];
  for (const proposal of proposals) {
    const key = issueKey(proposal ?? {});
    if (seen.has(key)) fail('RF_MINOR_RECONCILE_DUPLICATE_ISSUE');
    seen.add(key);
    const member = proofs.members.find(({ run }) => run === proposal?.run);
    const issue = member?.issues.find(row => issueKey(row) === key);
    const base = { run: proposal?.run, issue_id: proposal?.issue_id, review_round: proposal?.review_round,
      review_receipt_fingerprint: proposal?.review_receipt_fingerprint };
    if (!issue || member.skip || pendingReason(issue).code === 'RF_MINOR_ISSUE_ORIGIN_AMBIGUOUS') {
      rows.push({ ...base, status: 'pending', code: 'RF_MINOR_ISSUE_NOT_IN_SCOPE' });
      continue;
    }
    const original = outcomes.find(row => issueKey(row) === key);
    if (original && original.status !== 'pending') {
      rows.push({ ...base, status: 'originally_resolved', original_status: original.status });
      continue;
    }
    const binding = { ...base, detail: issue.detail, evidence_location: issue.evidence_location, paper_id: member.paper_id,
      transaction_id: member.transaction_id, verification_sha256: member.verification_sha256 };
    try {
      const tools = reconciliationTools(root, scope, snapshot, proofs, member, issue, transactionCache);
      const evaluation = await evaluateReconciliationIssue(proposal, issue, tools);
      rows.push({ ...binding, ...evaluation });
      if (currentChecks && ['ready', 'confirmation_required'].includes(evaluation.status)) currentChecks.push(() => {
        for (const target of evaluation.targets) {
          if (readReconciliationTarget(target, tools).target_sha256 !== target.target_sha256) {
            fail('RF_MINOR_RECONCILE_TARGET_CHANGED', { path: target.path, anchor: target.anchor });
          }
        }
        tools.verifyHeadingReferences(evaluation.targets);
      });
    } catch (error) { rows.push({ ...binding, status: 'pending', ...diagnostic(error) }); }
  }
  const plan = { schema_version: RECONCILIATION_PROFILE, scope_sha256: scope.scope_sha256,
    authorization: scope.authorization, issues: rows };
  return { plan, plan_sha256: stamp(plan), observed_generation: snapshot.generation_id };
}

/** Prepare an exact preview without creating a plan, lock, or result file. */
export async function previewReadingMinorReconciliation({ vaultRoot, authorizationId, run, proposals } = {}) {
  const root = await rootFor(vaultRoot);
  const scope = requiredScope(await scopes(root, { authorizationId, run }));
  return { ok: true, status: 'preview', ...await reconciliationPreview(root, scope, proposals) };
}

/** Record evidence under the publication lock. The callback never receives the text writer. */
export async function applyReadingMinorReconciliation({ vaultRoot, authorizationId, run, proposals,
  expectedPlanSha256, confirmation, onPersistentBoundary } = {}) {
  if (!DIGEST.test(expectedPlanSha256 ?? '')) fail('RF_MINOR_PLAN_HASH_REQUIRED');
  const root = await rootFor(vaultRoot);
  const scope = requiredScope(await scopes(root, { authorizationId, run }));
  await rootFor(root, scope.evidence_mode);
  if (onPersistentBoundary && scope.evidence_mode !== 'synthetic') fail('RF_MINOR_SYNTHETIC_ONLY');
  return withBilingualPublicationTextLock({ vaultRoot: root, scopeSha256: scope.scope_sha256, recover: true }, async () => {
    const current = loadScope(root, scope.folder);
    if (current?.scope_sha256 !== scope.scope_sha256) fail('RF_MINOR_RECONCILE_BASELINE_CHANGED');
    const currentChecks = [];
    const { plan, plan_sha256 } = await reconciliationPreview(root, scope, proposals, currentChecks);
    if (plan_sha256 !== expectedPlanSha256) fail('RF_MINOR_RECONCILE_PREVIEW_CHANGED', { plan_sha256 });
    const records = await reconciliationRecords(root, scope);
    const saved = records.find(row => row.record?.plan_sha256 === plan_sha256);
    if (saved) return { ok: true, status: 'recorded', already_recorded: true, record_path: saved.file, plan_sha256, writes: 0 };
    const issues = plan.issues.filter(row => row.status === 'ready' || row.status === 'confirmation_required');
    if (!issues.length) fail('RF_MINOR_RECONCILE_NO_MATCHED_ISSUE');
    const needsConfirmation = issues.some(row => row.status === 'confirmation_required');
    if (needsConfirmation && (!IDENTIFIER.test(confirmation?.authorization_id ?? '')
      || confirmation.authorization_id === scope.authorization.authorization_id || !approvesContentConfirmation(confirmation.user_reply))) {
      fail('RF_MINOR_RECONCILE_CONTENT_APPROVAL_REQUIRED', { plan_sha256 });
    }
    const record = { schema_version: RECONCILIATION_PROFILE, scope_sha256: scope.scope_sha256,
      authorization: scope.authorization, plan_sha256, plan,
      ...(needsConfirmation ? { confirmation: { authorization_id: confirmation.authorization_id,
        user_reply: confirmation.user_reply, plan_sha256 } } : {}) };
    const file = scope.folder + '/RECONCILIATION-' + plan_sha256.slice(7) + '-' + stamp(record).slice(7) + '.json';
    await onPersistentBoundary?.({ operation: 'before_record', file });
    for (const check of currentChecks) check();
    await save(root, file, record);
    await onPersistentBoundary?.({ operation: 'after_record', file });
    return { ok: true, status: 'recorded', record_path: file, plan_sha256, written_records: 1, writes: 0 };
  });
}

export async function readReadingMinorCorrectionStatus({ vaultRoot, authorizationId, run } = {}) {
  const root = await rootFor(vaultRoot);
  const selected = await scopes(root, { authorizationId, run });
  if (!selected.length) return { ok: true, status: 'no_scope', scopes: [] };
  const queueState = await queue(root);
  const summaries = [];
  for (const scope of selected) {
    const proofs = await publicationProofs(root, scope, queueState);
    const { planned, saved, outcomes } = originalOutcomes(root, scope);
    const status = await effectiveMinorStatus(root, scope, proofs, outcomes);
    summaries.push({ authorization_id: scope.authorization.authorization_id, policy: scope.policy,
      ...status, ...(planned ? { plan_sha256: planned.plan_sha256 } : {}),
      ...(saved?.status === 'correcting' && proofs.ready ? { status: 'correcting' } : {}) });
  }
  return { ok: true, status: summaries.length === 1 ? summaries[0].status : 'multiple', scopes: summaries };
}

/** Validate proposed wording against the approved disclosures and current notes, and freeze a durable plan. */
export async function planReadingMinorCorrections({ vaultRoot, authorizationId, run, proposals } = {}) {
  const root = await rootFor(vaultRoot);
  const scope = requiredScope(await scopes(root, { authorizationId, run }));
  await rootFor(root, scope.evidence_mode);
  return withBilingualPublicationTextLock({ vaultRoot: root, scopeSha256: scope.scope_sha256 }, async () => {
    const proofs = await publicationProofs(root, scope);
    if (!proofs.ready || proofs.applying) fail('RF_MINOR_PUBLICATION_PENDING', memberStatus(scope, proofs));
    if (scope.policy !== 'authorized') fail('RF_MINOR_CORRECTION_NOT_AUTHORIZED');
    if (!Array.isArray(proposals)) fail('RF_MINOR_PROPOSALS_INVALID');
    const previous = approvedPlan(root, scope);
    const priorResult = planResult(root, scope, previous);
    const pending = new Map(priorResult?.outcomes.filter(row => row.status === 'pending').map(row => [issueKey(row), row]));
    if (priorResult?.status === 'complete') fail('RF_MINOR_NO_PENDING_ISSUE');
    if (priorResult?.status === 'correcting' || previous?.plan.rows.some(row => pending.has(issueKey(row))
      && row.ranges?.some(range => range.before !== range.after && priorResult.verified_files[range.path] === 'verified'))) {
      fail('RF_MINOR_USE_SAVED_PLAN_OR_RECOVER');
    }
    const lastCompleted = priorResult ?? (previous && previousResult(root, scope, previous.plan));
    const carried = carriedOutcomes(lastCompleted);
    const effective = await effectiveMinorStatus(root, scope, proofs, [...carried.values()]);
    const reconciled = new Map(effective.members.flatMap(row => row.issues).filter(row => row.reconciliation).map(row => [issueKey(row), row]));
    const issues = proofs.members.flatMap(row => row.issues);
    const byKey = new Map(proposals.map(row => [issueKey(row ?? {}), row]));
    if (byKey.size !== proposals.length || [...byKey.keys()].some(key => carried.has(key) || reconciled.has(key)
      || !issues.some(issue => issueKey(issue) === key))) {
      fail('RF_MINOR_ISSUE_NOT_IN_SCOPE');
    }
    const snapshot = await readRegisteredCommit({ vaultRoot: root });
    if (!snapshot.ok || snapshot.evidence_mode !== scope.evidence_mode) fail('RF_MINOR_REGISTRY_UNAVAILABLE', { errors: snapshot.errors });
    const contexts = new Map();
    let rows = [];
    for (const member of proofs.members) {
      for (const issue of member.issues) {
        if (carried.has(issueKey(issue))) { rows.push(carried.get(issueKey(issue))); continue; }
        if (reconciled.has(issueKey(issue))) { rows.push({ ...issue, status: 'pending', ...pendingReason(issue) }); continue; }
        if (member.skip) { rows.push({ ...issue, status: 'skipped' }); continue; }
        const proposal = byKey.get(issueKey(issue));
        if (!proposal) { rows.push(pending.get(issueKey(issue)) ?? { ...issue, status: 'pending', ...pendingReason(issue) }); continue; }
        try {
          if (!contexts.has(member.run)) contexts.set(member.run, memberContext(root, snapshot, member));
          rows.push(validateIssue(root, snapshot, contexts.get(member.run), issue, proposal));
        } catch (error) {
          rows.push({ ...issue, status: 'pending', ...diagnostic(error),
            reason: diagnostic(error).reason ?? '请根据错误位置核查本次意见的修改条件。' });
        }
      }
    }
    const conflicts = conflictingRanges(rows);
    rows = rows.map(row => conflicts.has(issueKey(row)) ? { ...issues.find(issue => issueKey(issue) === issueKey(row)),
      status: 'pending', code: 'RF_MINOR_OVERLAPPING_EDITS', reason: '同一位置存在不相容的前像或修正文字。' } : row);
    // Reject each unsafe issue without losing separate admissible corrections in the same request.
    rows = rows.map(row => {
      try {
        const output = makeWrites(root, snapshot, [row]);
        verifyAffectedNavigation(root, snapshot, contexts, output.writes, output.contents);
        return row;
      } catch (error) {
        return { ...issues.find(issue => issueKey(issue) === issueKey(row)), status: 'pending',
          ...diagnostic(error), reason: '涉及受保护内容、无效链接或无法验证的登记对象。' };
      }
    });
    const { writes, contents } = makeWrites(root, snapshot, rows);
    verifyAffectedNavigation(root, snapshot, contexts, writes, contents);
    if (priorResult) await immutable(root, archivedPlanPath(scope.folder, previous.plan_sha256), json(previous.plan), { reconcile: true });
    const plan = { schema_version: PROFILE, scope_sha256: scope.scope_sha256, members: proofs.members,
      planned_generation: snapshot.generation_id, rows, writes,
      ...(lastCompleted ? { previous_plan_sha256: lastCompleted.plan_sha256 } : {}) };
    await save(root, planPath(scope.folder), plan);
    return { ok: true, status: 'planned', authorization_id: scope.authorization.authorization_id,
      plan_sha256: stamp(plan), plan_path: join(root, planPath(scope.folder)), planned_files: writes.map(({ path, preimage, postimage }) => ({ path, preimage, postimage })),
      members: (await effectiveMinorStatus(root, scope, proofs,
        rows.map(row => row.intent === 'confirm' ? { ...row, status: 'pending' } : row))).members };
  });
}

function verifyPlanRecords(plan, proofs, carried) {
  const issues = proofs.members.flatMap(row => row.issues);
  if (!same(plan.rows.map(issueKey), issues.map(issueKey))
    || plan.rows.some((row, index) => row.detail !== issues[index].detail || row.evidence_location !== issues[index].evidence_location
      || ['corrected', 'already_resolved'].includes(row.status) && !row.ranges?.length && !same(row, carried.get(issueKey(row))))
    || conflictingRanges(plan.rows).size) fail('RF_MINOR_PLAN_BINDING_CHANGED');
  const planned = plannedChangeRanges(plan.rows);
  if (plan.writes.length !== planned.size || plan.writes.some(({ path, edits, preimage, postimage }) => !same(edits, planned.get(path))
    || !edits.every(row => row.preimage === preimage) || !DIGEST.test(postimage) || postimage === preimage)) {
    fail('RF_MINOR_PLAN_BINDING_CHANGED');
  }
}

function verifyRowAfter(root, snapshot, row, fileProgress) {
  if (!row.ranges?.length) return false;
  if (sha(readRegular(root, row.evidence.path)) !== row.evidence.sha256) fail('RF_MINOR_SOURCE_CHANGED', { path: row.evidence.path });
  for (const range of row.ranges) {
    if (range.before !== range.after && fileProgress[range.path] !== 'verified') return false;
    const note = targetNote(root, snapshot, range.path);
    const { headings } = markdownStructure(note.text);
    const at = uniquePosition(note.text, range.after, range.path);
    const heading = headings.find(item => item.name === range.anchor);
    const end = headings.find(item => item.from >= heading?.to && item.level <= heading?.level)?.from ?? note.text.length;
    if (!heading || at < heading.to || at + range.after.length > end) return false;
  }
  return true;
}

/** Resume an interrupted text-only operation without reenacting a release transaction. */
export async function applyReadingMinorCorrections({ vaultRoot, authorizationId, run, expectedPlanSha256,
  recover = false, onPersistentBoundary } = {}) {
  const root = await rootFor(vaultRoot);
  const scope = requiredScope(await scopes(root, { authorizationId, run }));
  await rootFor(root, scope.evidence_mode);
  if (scope.policy !== 'authorized') fail('RF_MINOR_CORRECTION_NOT_AUTHORIZED');
  if (!recover && !DIGEST.test(expectedPlanSha256 ?? '')) fail('RF_MINOR_PLAN_HASH_REQUIRED');
  if (onPersistentBoundary && scope.evidence_mode !== 'synthetic') fail('RF_MINOR_SYNTHETIC_ONLY');
  const applied = await withBilingualPublicationTextLock({ vaultRoot: root, scopeSha256: scope.scope_sha256, recover }, async replace => {
    const proofs = await publicationProofs(root, scope);
    if (!proofs.ready || proofs.applying) fail('RF_MINOR_PUBLICATION_PENDING', memberStatus(scope, proofs));
    const planned = approvedPlan(root, scope, expectedPlanSha256);
    if (!planned || !same(planned.plan.members, proofs.members)) fail('RF_MINOR_PLAN_BINDING_CHANGED');
    const { plan, plan_sha256 } = planned;
    const prior = previousResult(root, scope, plan);
    const carried = carriedOutcomes(prior);
    verifyPlanRecords(plan, proofs, carried);
    const resultFile = resultPath(scope.folder, plan_sha256);
    const saved = planResult(root, scope, planned);
    const result = saved ?? { schema_version: PROFILE, scope_sha256: scope.scope_sha256,
      plan_sha256, status: 'correcting', verified_files: {}, backup_hashes: { ...prior?.backup_hashes }, conflicts: {}, outcomes: [...carried.values()] };
    const before = await effectiveMinorStatus(root, scope, proofs, result.outcomes);
    if (result.status === 'complete' || (saved?.status !== 'correcting' && before.status === 'complete')) {
      return { ok: true, ...before, writes: 0 };
    }
    const reconciled = new Set(before.members.flatMap(row => row.issues).filter(row => row.reconciliation).map(issueKey));
    if (plan.writes.some(row => plan.rows.some(issue => reconciled.has(issueKey(issue))
      && issue.ranges?.some(range => range.path === row.path)))) fail('RF_MINOR_USE_UPDATED_PLAN');
    const snapshot = await readRegisteredCommit({ vaultRoot: root });
    if (!snapshot.ok || snapshot.evidence_mode !== scope.evidence_mode) fail('RF_MINOR_REGISTRY_UNAVAILABLE', { errors: snapshot.errors });
    const contexts = new Map(proofs.members.map(row => [row.run, memberContext(root, snapshot, row)]));
    let writes = 0;
    result.status = 'correcting';
    await save(root, resultFile, result);
    for (const row of plan.writes) {
      try {
        const current = targetNote(root, snapshot, row.path);
        const digest = sha(current.bytes);
        const backupPath = scope.folder + '/backup/' + sha(row.path).slice(7) + '.bin';
        const backup = optional(root, backupPath);
        const dependencies = plan.rows.filter(issue => issue.ranges?.some(range => range.path === row.path));
        for (const issue of dependencies) {
          const context = contexts.get(issue.run);
          evidenceFor(root, snapshot, context, issue, { ...issue, kind: issue.correction_kind });
          for (const change of issue.ranges) {
            const currentTarget = targetNote(root, snapshot, change.path);
            if (context.paper.paths[change.language] !== change.path && !(context.manifest.targets.support.some(target => target.path === change.path)
              && supportsPaperAddition(currentTarget, context, change.anchor, change.language))) fail('RF_MINOR_TARGET_UNRELATED', { path: change.path });
          }
        }
        if (digest !== row.postimage) {
          if (digest !== row.preimage || result.verified_files[row.path]) fail('RF_MINOR_CONCURRENT_EDIT', { path: row.path });
          for (const issue of dependencies) for (const change of issue.ranges) {
            const related = targetNote(root, snapshot, change.path);
            const relatedSha = sha(related.bytes);
            const relatedWrite = plan.writes.find(file => file.path === change.path);
            if (relatedSha !== change.preimage && relatedSha !== relatedWrite?.postimage) fail('RF_MINOR_CONCURRENT_EDIT', { path: change.path });
          }
          for (const issue of dependencies) for (const change of issue.ranges.filter(range => range.path === row.path)) {
            const validated = validateEdit({ root, snapshot, context: contexts.get(issue.run), change, already: issue.intent === 'confirm' });
            if (!same(validated, change)) fail('RF_MINOR_PLAN_BINDING_CHANGED', { path: change.path });
          }
          const text = applyRanges(current.text, row.edits);
          assertTextDiff(current.text, text, row.path);
          const bytes = Buffer.from(text);
          if (sha(bytes) !== row.postimage) fail('RF_MINOR_PLAN_BINDING_CHANGED', { path: row.path });
          verifyAffectedNavigation(root, snapshot, contexts, [row], new Map([[row.path, bytes]]));
          await onPersistentBoundary?.({ operation: 'before_write', path: row.path });
          if (sha(readRegular(root, row.path)) !== row.preimage) fail('RF_MINOR_CONCURRENT_EDIT', { path: row.path });
          const retainedHash = result.backup_hashes[row.path];
          if (retainedHash && (!backup || sha(backup) !== retainedHash)) fail('RF_MINOR_BACKUP_REQUIRED', { path: row.path });
          if (!retainedHash) {
            await immutable(root, backupPath, current.bytes, { reconcile: true });
            result.backup_hashes[row.path] = row.preimage;
            await save(root, resultFile, result);
          }
          await replace({ path: row.path, expectedSha256: row.preimage, bytes });
          writes++;
          await onPersistentBoundary?.({ operation: 'after_write', path: row.path });
        } else if (!backup || sha(backup) !== result.backup_hashes[row.path]) {
          fail('RF_MINOR_BACKUP_REQUIRED', { path: row.path });
        }
        result.verified_files[row.path] = 'verified';
        delete result.conflicts[row.path];
      } catch (error) {
        result.conflicts[row.path] = diagnostic(error);
        delete result.verified_files[row.path];
      }
      await save(root, resultFile, result);
    }
    const outcomes = [];
    const verified = plan.writes.filter(row => result.verified_files[row.path] === 'verified');
    let navigationError;
    try { verifyAffectedNavigation(root, snapshot, contexts, verified); }
    catch (error) { navigationError = diagnostic(error); }
    for (const row of plan.rows) {
      const { ranges, intent, ...issue } = row;
      if (!ranges) { outcomes.push(issue); continue; }
      try {
        if (!navigationError && verifyRowAfter(root, snapshot, row, result.verified_files)) {
          outcomes.push({ ...issue, status: intent === 'confirm' ? 'already_resolved' : 'corrected',
            targets: ranges.map(({ path, anchor, language }) => ({ path, anchor, language })) });
          continue;
        }
        const conflicts = ranges.map(change => result.conflicts[change.path]).filter(Boolean);
        outcomes.push({ ...issue, status: 'pending', reason: '仍需完成关联的双语修改或导航核验。',
          ...(conflicts.length ? { conflicts } : {}), ...(navigationError ? { navigation: navigationError } : {}) });
      } catch (error) { outcomes.push({ ...issue, status: 'pending', ...diagnostic(error), reason: '写入后的正文或来源核验未通过。' }); }
    }
    const summary = memberStatus(scope, proofs, outcomes);
    result.outcomes = outcomes;
    result.status = summary.status;
    await save(root, resultFile, result);
    return { ok: true, ...await effectiveMinorStatus(root, scope, proofs, outcomes), writes, result_path: join(root, resultFile) };
  });
  try {
    const { advanceEvalRetention } = await import('./reading-eval-retention.mjs');
    const eval_retention = await advanceEvalRetention({ vaultRoot: root, authorizationIds: [scope.authorization.authorization_id],
      evidenceMode: scope.evidence_mode });
    return { ...applied, eval_retention };
  } catch (error) {
    return { ...applied, eval_retention: [{ status: 'retryable', error: diagnostic(error) }] };
  }
}

/** Called after the publisher releases its queue lock. Semantic decisions remain with the publishing conversation. */
export async function advanceReadingMinorCorrections({ vaultRoot, authorizationId, propose, evidenceMode } = {}) {
  const root = await rootFor(vaultRoot, evidenceMode);
  const status = await readReadingMinorCorrectionStatus({ vaultRoot: root, authorizationId });
  const outcomes = [];
  for (const scope of status.scopes) {
    const id = scope.authorization_id;
    const saved = loadScope(root, scopeFolder(id));
    if (!saved || evidenceMode && saved.evidence_mode !== evidenceMode || scope.policy !== 'authorized'
      || ['complete', 'waiting_publication'].includes(scope.status)) { outcomes.push(scope); continue; }
    try {
      if (scope.plan_sha256) outcomes.push({ authorization_id: id,
        ...await applyReadingMinorCorrections({ vaultRoot: root, authorizationId: id, recover: true }) });
      else if (typeof propose === 'function') {
        const proposals = await propose(scope);
        if (Array.isArray(proposals)) {
          const plan = await planReadingMinorCorrections({ vaultRoot: root, authorizationId: id, proposals });
          outcomes.push({ authorization_id: id, ...await applyReadingMinorCorrections({
            vaultRoot: root, authorizationId: id, expectedPlanSha256: plan.plan_sha256 }) });
        } else outcomes.push(scope);
      } else outcomes.push(scope);
    } catch (error) { outcomes.push({ ...scope, error: diagnostic(error) }); }
  }
  return outcomes;
}
