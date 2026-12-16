import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { supportsEvidenceRevision, supportsRevisionSubmission, supportsScopedRevision, supportsStrictRevision } from './revision-contracts.mjs';

const visualRoles = new Set(['evidence', 'methods', 'results']);
const scientificRoles = new Set([...visualRoles, 'interpretation', 'scientific-reading', 'integration']);
const parseTextTypes = new Set(['.md', '.txt', '.json', '.jsonl', '.csv', '.tsv']);
const imageTypes = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const named = value => typeof value === 'string' && Boolean(value);
const digestRef = value => /^sha256:[a-f0-9]{64}$/u.test(value ?? '');
export const stagedRoleRevision = supportsScopedRevision;
export const roleError = (code, message) => Object.assign(new Error(message ? code + '：' + message : code), { code });
export const translationKnowledgeCode = 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID';
export const translationEnrichmentCode = 'READING_FIRST_ENRICHMENT_CONSUMPTION_REQUIRED';

export function translationRepairDetails(rejection) {
  if (rejection?.code === translationKnowledgeCode && /^[\w.-]+$/u.test(rejection.knowledge_id ?? '')
      && named(rejection.section_id) && Number.isSafeInteger(rejection.paragraph_index) && rejection.paragraph_index >= 0) {
    const { knowledge_id, section_id, paragraph_index } = rejection;
    return { knowledge_id, section_id, paragraph_index };
  }
  if (rejection?.code !== translationEnrichmentCode || !Array.isArray(rejection.gap_ids)) return;
  const gap_ids = [...new Set(rejection.gap_ids.filter(named))];
  const enrichment_consumption = [];
  for (const row of Array.isArray(rejection.enrichment_consumption) ? rejection.enrichment_consumption : []) {
    if (!gap_ids.includes(row?.gap_id)) continue;
    if (named(row.section_heading)) enrichment_consumption.push({ gap_id: row.gap_id, section_heading: row.section_heading });
    else if (Array.isArray(row.section_headings) && row.section_headings.some(named)) {
      enrichment_consumption.push({ gap_id: row.gap_id, section_headings: row.section_headings.filter(named) });
    }
  }
  if (enrichment_consumption.length !== gap_ids.length) return;
  const details = { gap_ids, enrichment_consumption };
  for (const field of ['missing_gap_ids', 'misplaced_gap_ids', 'duplicate_gap_ids', 'unknown_gap_ids']) {
    if (Array.isArray(rejection[field])) details[field] = rejection[field].filter(named);
  }
  if (Array.isArray(rejection.invalid_consumption_indexes)) {
    details.invalid_consumption_indexes = rejection.invalid_consumption_indexes.filter(index => Number.isSafeInteger(index) && index >= 0);
  }
  return details;
}

export function normalizedPath(root, value) {
  if (!named(value) || value.includes('\0') || /^[\\/]{2}/.test(value)) return null;
  if (process.platform === 'win32') {
    if (value.replace(/^[a-z]:[\\/]/i, '').includes(':') || /(^|[\\/])(?:con|aux|nul|prn|com[1-9¹²³]|lpt[1-9¹²³])(?:[. ][^\\/]*)?(?=$|[\\/])/i.test(value)) return null;
    if (value.split(/[\\/]/).some(part => part !== '.' && part !== '..' && /[. ]$/.test(part))) return null;
  }
  return resolve(root, value);
}

const key = path => process.platform === 'win32' ? path.toLowerCase() : path;
export const samePath = (a, b) => Boolean(a && b && key(a) === key(b));
export function within(root, path) {
  if (!root || !path) return false;
  const rel = relative(root, path);
  return Boolean(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// Compare the resolved filesystem path at the actual tool boundary. This also rejects junctions
// and symlink targets which a lexical string match alone would have admitted.
export async function plainFile(path, { write = false } = {}) {
  if (!path) return false;
  let current = path;
  for (;;) {
    let info;
    try { info = await lstat(current); }
    catch (error) {
      if (!write || error.code !== 'ENOENT') return false;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
      continue;
    }
    if (info.isSymbolicLink() || (current === path ? !info.isFile() || write && info.nlink > 1 : !info.isDirectory())) return false;
    try { return samePath(current, await realpath(current)); } catch { return false; }
  }
}

function frozenPath(root, ref) {
  return normalizedPath(root, typeof ref === 'string' ? ref : ref?.path);
}

// These documents are named by the configured scientific prompts and reside in the verified runtime snapshot.
export function roleReferenceDocuments({ role, codeRoot, task }) {
  if (!scientificRoles.has(role) || task?.source_root || !isAbsolute(codeRoot ?? '')) return [];
  const docs = [resolve(codeRoot, 'docs', 'apa-v3', 'current-contracts.md')];
  if (role === 'integration') docs.push(resolve(codeRoot, 'docs', 'apa-v3', 'reading-first-obsidian.md'));
  return docs;
}

export async function frozenPayload(descriptor) {
  const reference = descriptor.request?.instruction_file ?? descriptor.request?.packet?.backend?.configuration?.instruction_file;
  const instruction = frozenPath(descriptor.runRoot, reference);
  if (!within(descriptor.runRoot, instruction) || !await plainFile(instruction)) throw roleError('APA_ROLE_INSTRUCTION_UNAVAILABLE');
  const bytes = await readFile(instruction);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (reference.byte_length !== bytes.length || reference.sha256?.replace(/^sha256:/, '') !== sha256) throw roleError('APA_ROLE_INSTRUCTION_CHANGED');
  if (descriptor.payload && !(descriptor.assignment?.role === 'independent-verifier'
      && stagedRoleRevision(descriptor.payload.revision_submission_profile))) {
    return { instruction, payload: await restoreValidationInputs(descriptor.runRoot, descriptor.payload) };
  }
  const chunks = bytes.toString('utf8').trimEnd().split(/\r?\n\r?\n/);
  // The two maintained builders serialize the assignment in one JSON block. The scientific
  // builder follows it with an owned-output instruction. Prose and unrecognized keys grant no access.
  const data = chunks.at(-1)?.startsWith('Write only the assigned complete JSON to: ') ? chunks.at(-2) : chunks.at(-1);
  let payload;
  try { payload = JSON.parse(data); } catch { throw roleError('APA_ROLE_ASSIGNMENT_INVALID'); }
  if (!payload || Array.isArray(payload) || typeof payload !== 'object') throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
  if (descriptor.payload) payload = verifiedReviewAssignment(descriptor, payload);
  return { instruction, payload: await restoreValidationInputs(descriptor.runRoot,payload) };
}

function verifiedReviewAssignment({payload, assignment, action, request}, instruction) {
  const invalid = field => {
    throw Object.assign(roleError('APA_ROLE_REVIEW_ASSIGNMENT_CONFLICT', field), {details:{field}});
  };
  if (!isDeepStrictEqual(assignment, request.task)) invalid('task');
  if (request.emittedStep?.action_id !== (action.original_action_id ?? action.action_id)) invalid('action_id');
  if (instruction.identity?.run_id !== action.run_id) invalid('identity.run_id');
  if (!digestRef(instruction.input_fingerprint)
      || payload.handoff?.input_fingerprint && payload.handoff.input_fingerprint !== instruction.input_fingerprint) invalid('input_fingerprint');
  if (instruction.revision_submission_profile !== payload.revision_submission_profile) invalid('revision_submission_profile');
  if (instruction.review_scope !== payload.review_scope) invalid('review_scope');
  if (payload.review_scope === 'local') {
    for (const key of ['review_source_refs','review_issue_refs','review_source_scope']) {
      if (!isDeepStrictEqual(instruction[key] ?? [],payload[key] ?? [])) invalid(key);
    }
    const sourceIds = new Set((payload.review_source_refs ?? []).map(row=>row.source_id));
    const sources = (payload.sources ?? []).filter(row=>sourceIds.has(row.id));
    if (!isDeepStrictEqual(instruction.sources ?? [],sources)) invalid('sources');
  } else if (!isDeepStrictEqual(instruction.support_note_files ?? [],payload.support_note_files ?? [])) {
    invalid('support_note_files');
  }
  const assigned = payload.review_baseline?.assigned;
  if (payload.review_scope === 'local' && !Array.isArray(assigned)) invalid('review_baseline.assigned');
  const projected = payload.review_scope === 'local' && assigned
    ? assigned.map(({fragments, fragment_count, unchanged_excerpt, truncated, omitted_fragments, ...ref}) => ref)
    : payload.review_read_targets ?? [];
  const issues = new Set((payload.review_issue_refs ?? []).map(ref => JSON.stringify([ref.review_receipt_fingerprint, ref.issue_id])));
  const unknownIssue = projected.findIndex(ref => !issues.has(JSON.stringify([ref.review_receipt_fingerprint, ref.issue_id])));
  if (unknownIssue >= 0) invalid(`review_read_targets[${unknownIssue}].issue_id`);
  for (const [key, expected] of [['review_read_targets', projected], ['review_materials', payload.review_materials ?? []]]) {
    const actual = instruction[key] ?? [];
    if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) invalid(key + '.length');
    const mismatch = expected.findIndex((row, index) => !isDeepStrictEqual(row, actual[index]));
    if (mismatch >= 0) invalid(`${key}[${mismatch}]`);
  }
  if (supportsEvidenceRevision(payload.revision_submission_profile)) {
    for (const key of ['review_checklist','review_sources','evidence_baseline']) {
      if (!isDeepStrictEqual(instruction[key],payload[key])) invalid(key);
    }
  }
  return {...payload, review_read_targets:projected};
}

function indexedReviewReads(runRoot, rows, targeted) {
  const keys = new Set();
  if (!Array.isArray(rows)) throw roleError('APA_ROLE_ASSIGNMENT_INVALID', '审查材料目录必须为数组。');
  for (const row of rows) {
    const ref = row?.content_ref;
    const valid = targeted ? named(row?.issue_id) && named(row.target_id) && digestRef(row.review_receipt_fingerprint) : named(row?.id);
    const key = targeted ? JSON.stringify([row?.review_receipt_fingerprint, row?.issue_id, row?.target_id]) : row?.id;
    if (!valid || keys.has(key) || !within(runRoot, frozenPath(runRoot, ref)) || !digestRef(ref?.sha256)
        || !Number.isSafeInteger(ref.byte_length) || ref.byte_length < 0) {
      throw roleError('APA_ROLE_ASSIGNMENT_INVALID', '审查材料目录中有重复或无法核对的对象 ' + key);
    }
    keys.add(key);
  }
  return rows;
}

export async function readFrozenRoleJson(runRoot,ref,code) {
  const path = frozenPath(runRoot,ref);
  if (!within(runRoot,path) || !await plainFile(path)) throw roleError(code);
  const bytes = await readFile(path);
  if (bytes.length!==ref.byte_length || 'sha256:'+createHash('sha256').update(bytes).digest('hex')!==ref.sha256) throw roleError(code);
  return JSON.parse(bytes);
}

async function restoreValidationInputs(runRoot,payload) {
  const ref = payload.editor_validation_input;
  if (!ref) return payload;
  const {views,prior_editor,...extra} = await readFrozenRoleJson(runRoot,ref,'APA_ROLE_EDITOR_BASELINE_CHANGED');
  if (!Array.isArray(views) || Object.keys(extra).length) throw roleError('APA_ROLE_EDITOR_BASELINE_INVALID');
  return {...payload,views,...(prior_editor === undefined ? {} : {prior_editor})};
}

function sourceGrant(source, root, page) {
  const path = frozenPath(root, source);
  if (!path || !named(source?.id) || !/^[a-f0-9]{64}$/i.test(source.sha256?.replace(/^sha256:/, '') ?? '')) return null;
  return { id: source.id, path, sha256: source.sha256.replace(/^sha256:/, ''), byteLength: source.byte_length, ...(page ? { page } : {}) };
}

function scopedPdfPages(references, registered, root) {
  if (!Array.isArray(references) || !Array.isArray(registered)) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
  const grants = new Map();
  for (const reference of references) {
    const { source_id: id, locator } = reference ?? {};
    if (!named(id) || locator?.kind !== 'pdf-page' || !Number.isSafeInteger(locator.page) || locator.page < 1) {
      throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
    }
    if (!grants.has(id)) {
      const matches = registered.filter(source => source.id === id);
      const grant = matches.length === 1 && sourceGrant(matches[0], root, matches[0].page);
      if (!grant || extname(grant.path).toLowerCase() !== '.pdf') throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
      grants.set(id, { ...grant, pages: [] });
    }
    const grant = grants.get(id);
    if (grant.page !== undefined && grant.page !== locator.page) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
    if (!grant.pages.includes(locator.page)) grant.pages.push(locator.page);
  }
  return [...grants.values()].map(grant => ({ ...grant, pages: grant.pages.sort((first, second) => first - second) }));
}

export async function deriveRoleScope(directory, descriptor) {
  const { runRoot, codeRoot, parseRoot, candidateRoot, assignment, action } = descriptor;
  if (!assignment || !runRoot || !action?.action_id) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
  const { instruction, payload } = await projectedRolePayload(descriptor);
  const revisionProfile = payload.revision_submission_profile;
  if (revisionProfile !== undefined && !supportsRevisionSubmission(revisionProfile)) {
    throw roleError('APA_ROLE_REVISION_PROFILE_UNSUPPORTED');
  }
  const stagedRevision = stagedRoleRevision(revisionProfile);
  const currentRevision = supportsStrictRevision(revisionProfile);
  const out = frozenPath(runRoot, assignment.native_path);
  if (!within(runRoot, out) || !samePath(out, frozenPath(runRoot, descriptor.request.packet?.host_action_scope?.output_path))) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
  const role = assignment.role;
  if (role === 'independent-verifier' && supportsEvidenceRevision(revisionProfile)
      && (!Array.isArray(payload.review_checklist) || !Array.isArray(payload.review_sources) || !digestRef(payload.evidence_baseline))) {
    const fields = [['review_checklist',Array.isArray],['review_sources',Array.isArray],['evidence_baseline',digestRef]]
      .filter(([key,valid])=>!valid(payload[key])).map(([key])=>key);
    throw Object.assign(roleError('APA_OPENCODE_REVISION_CAPABILITIES_MISSING','冻结的审查任务缺少有效字段 ' + fields.join('、')),
      {details:{profile:revisionProfile,missing_assignment_fields:fields}});
  }
  const referenceDocuments = roleReferenceDocuments({ role, codeRoot, task: assignment });
  const reads = [instruction, out, ...referenceDocuments], writes = [out];
  const readTrees = [], writeTrees = [], acceptedReads = [];
  const add = (ref, root = runRoot, accepted = false) => {
    const path = frozenPath(root, ref);
    if (!path) return;
    reads.push(path);
    if (accepted) acceptedReads.push(path);
  };
  for (const row of Object.values(payload.upstream ?? {})) add(row.receipt?.path, row.artifact_root ?? runRoot, true);
  for (const row of payload.handoff?.science_index ?? []) add(row,runRoot,true);
  for (const row of payload.view_receipts ?? []) add(row,runRoot,true);
  for (const row of payload.support_note_files ?? []) add(row);

  if (role === 'independent-verifier') {
    for (const row of [...(payload.presentation?.notes ?? []), ...(payload.presentation?.generated_assets ?? [])]) {
      if (!row.content_ref) continue;
      const path = frozenPath(runRoot, row.content_ref);
      if (!within(runRoot, path)) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
      add(path);
    }
  }
  const enrichment = Boolean(assignment.source_root);
  const sourceSources = enrichment ? payload.original_sources ?? [] : payload.sources ?? descriptor.sources ?? [];
  const repairPage = payload.original_page_chart_repair?.visual?.locator?.page;
  const repairSource = payload.original_page_chart_repair?.scope?.source_id;
  const gaps = payload.gaps ?? [];
  const pageResultsRepair = enrichment && role === 'results' ? payload.original_page_results_repair : undefined;
  const gapIds = pageResultsRepair
    ? pageResultsRepair.scope.flatMap(row => row.source_ids)
    : gaps.filter(row => row.source_kind === 'original_page').flatMap(row => row.source_ids ?? []);
  const pageScopedResults = pageResultsRepair?.scope.some(row => Object.hasOwn(row, 'source_refs'));
  if (pageScopedResults && pageResultsRepair.scope.some(row => !Array.isArray(row.source_ids)
    || !Array.isArray(row.source_refs) || !row.source_refs.length
    || row.source_refs.some(ref => !row.source_ids.includes(ref?.source_id)))) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
  const sources = [];
  if (pageScopedResults) sources.push(...scopedPdfPages(pageResultsRepair.scope.flatMap(row => row.source_refs), sourceSources, directory));
  else if (visualRoles.has(role)) sources.push(...sourceSources
    .filter(source => !enrichment || repairSource === source.id || gapIds.includes(source.id)
      || !pageResultsRepair && gaps.some(gap => gap.source_kind === 'original_page' && !gap.source_ids?.length))
    .map(source => sourceGrant(source, directory, repairPage ?? source.page)).filter(Boolean));

  if (role === 'independent-verifier') {
    const verifierSources = payload.review_scope === 'overall' ? payload.handoff?.sources : payload.review_scope === 'local' ? payload.sources : undefined;
    if (payload.review_scope === 'local' && Object.hasOwn(payload, 'review_source_refs')) {
      sources.push(...scopedPdfPages(payload.review_source_refs, verifierSources ?? [], directory));
    } else {
      for (const source of verifierSources ?? []) {
        const grant = sourceGrant(source, directory, source?.page);
        if (grant && extname(grant.path).toLowerCase() === '.pdf') sources.push(grant);
      }
    }
  }

  if ((visualRoles.has(role) || role === 'interpretation') && !enrichment) {
    const root = frozenPath(directory, parseRoot);
    for (const item of [...(payload.parser_files ?? []), ...(payload.external_api_parser_files ?? [])]) {
      const path = root && frozenPath(root, item);
      if (!within(root, path)) continue;
      const type = extname(path).toLowerCase();
      if (parseTextTypes.has(type) || visualRoles.has(role) && imageTypes.has(type)) add(path);
    }
  }
  if ((visualRoles.has(role) || role === 'integration' || role === 'independent-verifier' && currentRevision) && !enrichment) {
    const registry = frozenPath(runRoot, payload.committed_knowledge_registry ?? payload.knowledge_catalog?.reference);
    if (within(runRoot, registry)) add(registry);
  }
  if (enrichment && !pageResultsRepair) {
    const root = frozenPath(runRoot, assignment.source_root);
    if (!within(runRoot, root)) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
    const ownedSources = { root, types: ['.pdf', '.md', '.txt', '.json', '.html'] };
    readTrees.push(ownedSources);
    writeTrees.push(ownedSources);
    for (const approved of payload.enrichment_policy?.sources ?? []) {
      const applies = gaps.some(gap => gap.source_kind === approved.kind && gap.source_ids?.includes(approved.id));
      if (!applies) continue;
      if (approved.kind === 'original_page') {
        const parent = sourceSources.find(source => source.id === approved.parent_source_id);
        const match = /^(?:apa-source:([^#]+)#)?page=([1-9]\d*)$/.exec(approved.locator);
        const page = Number(match?.[2]);
        if (!parent || !Number.isSafeInteger(page) || match[1] && match[1] !== parent.id) continue;
        const source = sourceGrant({ ...parent, id: approved.id }, directory, page);
        if (source) sources.push(source);
      } else {
        const source = sourceGrant(approved, directory);
        if (!source) continue;
        if (extname(source.path).toLowerCase() === '.pdf') sources.push(source);
        else if (parseTextTypes.has(extname(source.path).toLowerCase()) || extname(source.path).toLowerCase() === '.html') add(source.path);
      }
    }
  }

  const results = payload.results_resources;
  const scopedReview = stagedRevision && role === 'independent-verifier' && payload.review_scope === 'local';
  const resourceReference = scopedReview ? undefined : results?.resource_manifest ?? descriptor.resultsManifest;
  let integrationManifest = null;
  const registeredResults = resolve(runRoot, 'resources', 'results');
  const addImages = catalogue => {
    for (const visual of catalogue?.visuals ?? []) {
      if (!named(visual.path) || !imageTypes.has(extname(visual.path).toLowerCase())) continue;
      const base = candidateRoot && frozenPath(candidateRoot, visual.path);
      if (within(candidateRoot, base)) add(base);
      const original = frozenPath(registeredResults, visual.resource_path);
      if (within(registeredResults, original)) add(original);
    }
  };
  if (['integration', 'english-writer', 'chinese-writer', 'reading-editor', 'independent-verifier'].includes(role)) {
    addImages(payload.presentation);
    addImages(payload.handoff?.presentation);
    for (const reference of [...(payload.presentation?.assetPaths ?? []), ...(payload.presentation?.notes ?? []).map(row => row.path)]) {
      const path = candidateRoot && frozenPath(candidateRoot, reference);
      if (within(candidateRoot, path) && /\.(?:md|png|jpe?g|webp)$/i.test(path)) add(path);
    }
    if (role === 'independent-verifier') {
      for (const asset of payload.presentation?.generated_assets ?? []) {
        const path = candidateRoot && frozenPath(candidateRoot, asset);
        if (within(candidateRoot, path) && extname(path).toLowerCase() === '.canvas') add(path);
      }
    }
    for (const row of payload.handoff?.presentation_assets ?? []) {
      const path = frozenPath(runRoot, row);
      if (path && imageTypes.has(extname(path).toLowerCase())) add(path);
    }
    for (const item of results?.resources ?? []) {
      const image = frozenPath(registeredResults, item.source_path);
      if (within(registeredResults, image) && imageTypes.has(extname(image).toLowerCase())) add(image);
    }
    const manifest = frozenPath(runRoot, resourceReference);
    if (within(runRoot, manifest) && await plainFile(manifest)) {
      const bytes = await readFile(manifest);
      if (resourceReference.byte_length !== bytes.length || resourceReference.sha256?.replace(/^sha256:/, '') !== createHash('sha256').update(bytes).digest('hex')) {
        throw roleError('APA_ROLE_RESULTS_MANIFEST_CHANGED');
      }
      add(manifest);
      if (role === 'integration' && !enrichment) integrationManifest = resourceReference;
      for (const item of JSON.parse(bytes.toString('utf8')).resources ?? []) {
        const image = frozenPath(registeredResults, item.source_path);
        if (within(registeredResults, image) && imageTypes.has(extname(image).toLowerCase())) add(image);
      }
    }
  }
  let resultRoot;
  if (role === 'results' && !enrichment && results?.resources_root && results?.native_manifest_path) {
    resultRoot = frozenPath(runRoot, results.resources_root);
    const manifest = frozenPath(runRoot, results.native_manifest_path);
    if (!samePath(registeredResults, resultRoot) || !within(runRoot, manifest)) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
    reads.push(manifest);
    writes.push(manifest);
    readTrees.push({ root: resultRoot, types: [...imageTypes] });
  }
  if (role === 'translation') {
    for (const field of ['source_view_path', 'translation_context_path', 'progress_path']) {
      const path = frozenPath(runRoot, assignment[field]);
      if (!within(runRoot, path)) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
      reads.push(path);
    }
  }
  const continuation = descriptor.continuation;
  const decision = continuation?.context?.translation_decision;
  const rejection = decision?.final_rejection;
  const progressFingerprint = continuation?.context?.translation_progress?.progress_fingerprint;
  const translationFinalization = role === 'translation' && !enrichment && action.kind === 'continuation'
    && continuation?.kind === 'continuation' && continuation.task_id === assignment.task_id
    && continuation.execution_id === action.execution_id && continuation.action_id === action.action_id
    && continuation.handle === action.host_handle && decision?.finalize_only === true
    && [translationKnowledgeCode, translationEnrichmentCode].includes(rejection?.code);
  const repairDetails = translationFinalization && /^sha256:[a-f0-9]{64}$/u.test(progressFingerprint ?? '')
    ? translationRepairDetails(rejection) : undefined;
  const translationRepair = repairDetails && { rejection: { code: rejection.code, ...repairDetails }, progressFingerprint,
    ...(rejection.native_fields_fingerprint ? { nativeFieldsFingerprint: rejection.native_fields_fingerprint } : {}) };
  const translationInput = role === 'translation'
    ? descriptor.request.packet.backend?.configuration?.translation_inputs
      ?? (payload.source_view_ref && payload.translation_context_ref ? {
        source_view_ref: payload.source_view_ref, translation_context_ref: payload.translation_context_ref,
        reuse_fingerprint: payload.reuse_fingerprint,
      } : null)
    : undefined;
  const reviewScope = action.kind === 'continuation' && role === 'independent-verifier' && descriptor.continuation?.context?.review_scope_output;
  if (reviewScope) {
    const output = frozenPath(runRoot, reviewScope);
    if (!samePath(output, resolve(runRoot, 'native', `${assignment.task_id}-scope.json`))) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
    writes.splice(0, writes.length, output);
    reads.push(output);
  }
  const editorRepairPath = continuation?.context?.editor_repair_output;
  let editorRepair;
  if (editorRepairPath !== undefined) {
    const output = frozenPath(runRoot, editorRepairPath);
    const name = output && basename(output, '.json');
    const retry = name?.startsWith(assignment.task_id + '-retry-') ? name.slice((assignment.task_id + '-retry-').length) : '';
    if (role !== 'reading-editor' || action.kind !== 'continuation' || continuation.kind !== 'continuation'
      || continuation.task_id !== assignment.task_id || continuation.execution_id !== action.execution_id
      || continuation.action_id !== action.action_id || continuation.handle !== action.host_handle
      || !/^[1-9]\d*$/u.test(retry) || !samePath(output, resolve(runRoot, 'native', name + '.json'))) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
    writes.splice(0, writes.length, output);
    reads.push(output);
    editorRepair = { ...assignment, artifact_id: 'reading-' + name, artifact_path: 'reading/' + name + '.json' };
  }
  const python = frozenPath(directory, results?.python ?? descriptor.python);
  const writerRevision = ['english-writer', 'chinese-writer'].includes(role)
    && payload.writer_repair_scope?.profile === 'reading-writer-repair-1.0';
  const scienceRevision = currentRevision && enrichment && payload.gaps?.length
    && payload.gaps.every(gap=>gap.source_kind === 'original_page');
  const catalog = ['english-writer', 'chinese-writer'].includes(role) && !payload.writer_repair_scope
    && (!revisionProfile || stagedRevision) && payload.handoff?.presentation;
  const checkedOutput = stagedRevision && !translationFinalization && !reviewScope && !editorRepair;
  const draftPath = checkedOutput ? out.slice(0, -'.json'.length) + '.draft.json' : undefined;
  if (checkedOutput) {
    writes.splice(writes.indexOf(out), 1, draftPath);
    reads.push(draftPath);
  }
  const boundedWriter = Boolean(stagedRevision && writerRevision);
  if (boundedWriter) {
    const previousView = frozenPath(runRoot, payload.writer_repair_scope.prior_view_receipt);
    if (currentRevision) {
      if (within(runRoot,previousView)) add(previousView,runRoot,true);
    } else {
      for (let index = reads.length - 1; index >= 0; index--) {
        if (samePath(reads[index], instruction) || samePath(reads[index], previousView)
          || samePath(reads[index],draftPath) || samePath(reads[index],out)) reads.splice(index, 1);
      }
    }
  }
  const reviewReadTargets = stagedRevision && role === 'independent-verifier'
    ? indexedReviewReads(runRoot, payload.review_read_targets ?? [], true) : [];
  const reviewMaterials = currentRevision && role === 'independent-verifier'
    ? indexedReviewReads(runRoot, payload.review_materials ?? [], false) : [];
  const translationContext = stagedRevision && role === 'translation' && payload.translation_context_ref
    ? await readFrozenRoleJson(runRoot,payload.translation_context_ref,'APA_ROLE_TRANSLATION_CONTEXT_CHANGED') : undefined;
  for (const { content_ref: ref } of [...reviewReadTargets, ...reviewMaterials]) {
    const path = frozenPath(runRoot, ref);
    if (!within(runRoot, path)) throw roleError('APA_ROLE_ASSIGNMENT_INVALID');
    for (let index = reads.length - 1; index >= 0; index--) {
      if (samePath(reads[index], path)) reads.splice(index, 1);
    }
  }
  return {
    actionID: action.original_action_id ?? action.action_id, instruction, role, runRoot, runId:action.run_id, codeRoot, nodePath: descriptor.nodePath,
    task: assignment, nativePath: reviewScope || editorRepair ? writes[0] : out, reviewScope: Boolean(reviewScope), referenceDocuments,
    reads, writes, readTrees, writeTrees, sources, python, resultRoot, ...(currentRevision ? {acceptedReads} : {}),
    revisionProfile, boundedWriter, draftPath,
    ...(descriptor.repairScopeAmendments?.length ? {repairScopeAmendments:descriptor.repairScopeAmendments} : {}),
    ...(role === 'independent-verifier' ? {reviewReadTargets, reviewMaterials, reviewPermissionsVerified:true} : {}),
    ...(role === 'independent-verifier' && supportsEvidenceRevision(revisionProfile) ? {
      reviewChecklist:payload.review_checklist, reviewSources:payload.review_sources, evidenceBaseline:payload.evidence_baseline,
    } : {}),
    ...(payload.knowledge_catalog && ['methods','results','integration','independent-verifier'].includes(role) ? {
      knowledgeCatalog:payload.knowledge_catalog, knowledgeComparisons:payload.knowledge_comparisons_ref, vaultRoot:descriptor.vaultRoot,
    } : {}),
    scienceRevision:Boolean(scienceRevision),
    structuredRevision: currentRevision && (scienceRevision || writerRevision || role === 'reading-editor' && Boolean(payload.prior_editor)
      || role === 'translation' && Boolean(translationInput?.reuse_fingerprint)),
    repairRequirements: stagedRevision ? payload.repair_requirements ?? translationContext?.repair_requirements ?? [] : [],
    instructionRef: descriptor.request.instruction_file ?? descriptor.request.packet.backend.configuration.instruction_file,
    ...(catalog?.layout === 'writer-modules-1.0' ? { writerLayout: {
      sections: (catalog.sections ?? []).map(({ id, module_id }) => ({ id, module_id })),
      modules: (catalog.modules ?? []).map(row => row.id),
      visuals: (catalog.visuals ?? []).map(row => row.id),
      knowledge_content: catalog.knowledge_layout === 'shared-bilingual-1.0' ? (catalog.knowledge ?? []).map(row => row.id) : [],
    } } : {}),
    ...(role === 'results' && !enrichment && Array.isArray(payload.result_module_inventory) ? {
      resultModules: { inventory: payload.result_module_inventory, sources: results.sources },
    } : {}),
    ...(revisionProfile && (scienceRevision || ['english-writer', 'chinese-writer', 'reading-editor', 'translation'].includes(role)
      && (!stagedRevision || writerRevision || role === 'reading-editor' || role === 'translation' && translationInput?.reuse_fingerprint))
      ? { revisionInstruction: descriptor.request.instruction_file ?? descriptor.request.packet.backend.configuration.instruction_file } : {}),
    ...(editorRepair ? { editorRepair } : {}),
    ...(writerRevision ? { writerRevision: descriptor.request.instruction_file ?? descriptor.request.packet.backend.configuration.instruction_file } : {}),
    ...(role === 'translation' ? { translationFinalization, translationInput } : {}),
    ...(translationRepair?.rejection.code === translationKnowledgeCode ? { translationLinkRepair: translationRepair } : {}),
    ...(translationRepair?.rejection.code === translationEnrichmentCode ? { translationEnrichmentRepair: translationRepair } : {}),
    ...(role === 'integration' ? { integrationManifest, mapLanguage: payload.source_language ?? null } : {}),
    ...(resultRoot ? { resultManifest: {
      native: frozenPath(runRoot, results.native_manifest_path), owned: frozenPath(runRoot, results.owned_manifest_path),
      figuresDir: results.figures_dir,
    }, resultSources: results.sources } : {}),
  };
}

export async function projectedRolePayload(descriptor) {
  const frozen = await frozenPayload(descriptor);
  const { repairScopeAmendments, codeRoot, action } = descriptor;
  if (!supportsEvidenceRevision(frozen.payload.revision_submission_profile) || !repairScopeAmendments?.length) return frozen;
  const { projectRepairScopePayload } = await import(pathToFileURL(resolve(codeRoot,'scripts/v3/reading-review-lineage.mjs')).href);
  return { instruction:frozen.instruction,
    payload:projectRepairScopePayload(frozen.payload,repairScopeAmendments,action.original_action_id ?? action.action_id) };
}

export async function authorizeRolePath(directory, scope, inputPath, { write = false } = {}) {
  const path = normalizedPath(directory, inputPath);
  if (!path) return false;
  const exact = write ? scope.writes : scope.reads;
  const trees = write ? scope.writeTrees : scope.readTrees;
  if (!exact.some(item => samePath(item, path)) && !trees.some(({ root, types }) => within(root, path) && types.includes(extname(path).toLowerCase()))) return false;
  return plainFile(path, { write });
}

export async function validateRoleSource(scope, sourceID, { page } = {}) {
  const source = scope.sources.find(row => row.id === sourceID);
  if (!source || source.page !== undefined && source.page !== page || source.pages && !source.pages.includes(page)
    || extname(source.path).toLowerCase() !== '.pdf' || !await plainFile(source.path)) {
    throw roleError('APA_ROLE_SOURCE_DENIED');
  }
  const bytes = await readFile(source.path);
  if (source.byteLength !== bytes.length || source.sha256 !== createHash('sha256').update(bytes).digest('hex')) throw roleError('APA_ROLE_SOURCE_CHANGED');
  return source;
}
