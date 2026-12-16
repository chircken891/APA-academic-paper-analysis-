import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import MarkdownIt from 'markdown-it';
import { supportsScopedRevision, supportsRevisionSubmission, isContentCompleteReadingProfile } from '../lib/reading-profiles.mjs';
import { assertPresentationTranslationText } from './reading-language-handoff.mjs';

const legacyProfile = 'translation-progress-1.0';
const structureProfile = 'reading-translation-progress-1.1';
const knowledgeApplicationCode = 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID';
const knowledgeLink = /\[([^\[\]\r\n]+)\]\((apa-knowledge:[^)\s]+)\)/gu;
const markdown = new MarkdownIt();
const fingerprint = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = () => { throw new Error('READING_TRANSLATION_PROGRESS_RECONCILE'); };
const invalidStructure = details => {
  const code = 'READING_FIRST_TRANSLATION_STRUCTURE_INVALID';
  throw Object.assign(new Error(code), { code, details });
};
const pathFor = (root, path) => {
  if (typeof path !== 'string' || !path || isAbsolute(path)) fail();
  const full = resolve(root, path), rel = relative(resolve(root), full);
  if (!rel || rel === '..' || rel.startsWith('..\\') || rel.startsWith('../') || isAbsolute(rel)) fail();
  return full;
};
const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { fail(); } };
const writeJson = (path, value, options) => { mkdirSync(dirname(path), { recursive:true }); writeFileSync(path, JSON.stringify(value, null, 2) + '\n', options); };
const items = (view, key, invalid = fail) => {
  const rows = view?.[key] ?? [];
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.id !== 'string' || !row.id) || new Set(rows.map(row=>row.id)).size !== rows.length) invalid({ collection: key, field: 'id' });
  return new Map(rows.map(row=>[row.id,row]));
};
const pairs = (source, target, key) => {
  const originals = items(source,key), translated = items(target,key), result = {};
  for (const [id, row] of translated) {
    if (!originals.has(id)) fail();
    result[id] = { source_fingerprint:fingerprint(originals.get(id)), translation_fingerprint:fingerprint(row) };
  }
  return result;
};

function knowledgeTargets(paragraph) {
  if (typeof paragraph !== 'string' || !paragraph.includes('](apa-knowledge:')) return [];
  return (markdown.parseInline(paragraph, {})[0]?.children ?? [])
    .filter(token => token.type === 'link_open')
    .map(token => token.attrGet('href'))
    .filter(href => href?.startsWith('apa-knowledge:'));
}

function* missingKnowledgeLinks(sourceView, nativeOutput, knowledgeId) {
  const sections = items(nativeOutput, 'sections');
  for (const original of sourceView?.sections ?? []) {
    const translated = sections.get(original.id);
    if (!translated || !Array.isArray(translated.paragraphs)) continue;
    const used = new Set(translated.paragraphs.flatMap(knowledgeTargets));
    const applications = new Set((sourceView.knowledge_content ?? [])
      .filter(row => (knowledgeId === undefined || row.id === knowledgeId) && row.application_section_ids?.includes(original.id))
      .map(row => row.id));
    for (const [paragraph_index, paragraph] of original.paragraphs.entries()) {
      for (const href of new Set(knowledgeTargets(paragraph))) {
        const knowledge_id = href.slice('apa-knowledge:'.length);
        if (applications.has(knowledge_id) && !used.has(href)) yield { knowledge_id, section_id: original.id, paragraph_index };
      }
    }
  }
}

export function findTranslationKnowledgeLinkIssue({ sourceView, nativeOutput, knowledgeId } = {}) {
  const matches = [...missingKnowledgeLinks(sourceView, nativeOutput, knowledgeId)];
  return matches.length === 1 ? matches[0] : undefined;
}

function restoresLockedKnowledgeLink({ sourceView, nativeOutput, finalRejection }, id, stored, current) {
  const { code, knowledge_id, section_id, paragraph_index } = finalRejection ?? {};
  if (code !== knowledgeApplicationCode || section_id !== id || !stored || !current || stored.source_fingerprint !== current.source_fingerprint) return false;
  const section = items(nativeOutput, 'sections').get(id);
  const paragraphs = section?.paragraphs;
  const paragraph = paragraphs?.[paragraph_index];
  if (!Number.isSafeInteger(paragraph_index) || typeof paragraph !== 'string' || typeof knowledge_id !== 'string') return false;
  const href = 'apa-knowledge:' + knowledge_id;
  const links = [...paragraph.matchAll(knowledgeLink)].filter(match => match[2] === href);
  if (links.length !== 1 || knowledgeTargets(paragraph).filter(target => target === href).length !== 1) return false;
  const [[markup, label]] = links;
  const index = links[0].index;
  const before = { ...section, paragraphs: paragraphs.with(paragraph_index, paragraph.slice(0, index) + label + paragraph.slice(index + markup.length)) };
  if (fingerprint(before) !== stored.translation_fingerprint) return false;
  const draft = { ...nativeOutput, sections: nativeOutput.sections.map(row => row === section ? before : row) };
  const issue = findTranslationKnowledgeLinkIssue({ sourceView, nativeOutput: draft, knowledgeId: knowledge_id });
  return issue?.section_id === section_id && issue.paragraph_index === paragraph_index;
}

/** Compare complete segments by ID. During checkpointing a present ID represents a whole segment. */
export function assertTranslationStructure(source, value, { partial = false } = {}) {
  const text = value => typeof value === 'string' && value.trim().length > 0;
  const paragraphs = list => Array.isArray(list) && list.length > 0 && list.every(text);
  const sameParagraphs = (original, translated) => paragraphs(original) && paragraphs(translated) && original.length === translated.length;
  for (const key of ['sections', 'knowledge_content']) {
    const originals = items(source, key, invalidStructure), translated = items(value, key, invalidStructure);
    if (!partial && originals.size !== translated.size) invalidStructure({ collection: key, field: 'id' });
    for (const [id, row] of translated) {
      const original = originals.get(id);
      if (!original) invalidStructure({ collection: key, id, field: 'id' });
      if (!sameParagraphs(original.paragraphs, row.paragraphs)) invalidStructure({ collection: key, id, field: 'paragraphs' });
      if (key === 'sections') {
        if (!text(row.heading)) invalidStructure({ collection: key, id, field: 'heading' });
        if (original.module_id !== undefined && original.module_id !== row.module_id) invalidStructure({ collection: key, id, field: 'module_id' });
        continue;
      }
      if (!isDeepStrictEqual(original.application_section_ids, row.application_section_ids)) {
        invalidStructure({ collection: key, id, field: 'application_section_ids' });
      }
      const sourceSections = original.sections === undefined ? [] : original.sections;
      const targetSections = row.sections === undefined ? [] : row.sections;
      if (!Array.isArray(sourceSections) || !Array.isArray(targetSections) || sourceSections.length !== targetSections.length) {
        invalidStructure({ collection: key, id, field: 'sections' });
      }
      for (const [index, section] of sourceSections.entries()) {
        const target = targetSections[index];
        if (!sameParagraphs(section?.paragraphs, target?.paragraphs)) {
          invalidStructure({ collection: key, id, field: 'sections.paragraphs', index });
        }
        if (!text(target.heading)) invalidStructure({ collection: key, id, field: 'sections.heading', index });
      }
    }
  }
}

function boundProgressManifest({ artifactRoot, task, instructionProfile }) {
  const path = pathFor(artifactRoot, task.progress_path);
  const manifest = existsSync(path) ? readJson(path) : null;
  const profile = manifest?.profile;
  if (isContentCompleteReadingProfile(instructionProfile)) {
    if (profile !== structureProfile) fail();
  } else if (manifest && profile !== legacyProfile && !(instructionProfile === undefined && profile === structureProfile)) fail();
  const context = task.translation_context_path === undefined ? undefined
    : readJson(pathFor(artifactRoot,task.translation_context_path));
  const reuse = context?.translation_reuse;
  if (reuse && (manifest?.profile !== structureProfile || manifest.reuse_fingerprint !== fingerprint(reuse))) fail();
  if (!reuse && manifest?.reuse_fingerprint !== undefined) fail();
  return { path, manifest, presentationText: context?.translation_context?.presentation_text, reuse };
}

function presentationPairs(source, nativeOutput) {
  const translated = nativeOutput?.presentation_text ?? {};
  assertPresentationTranslationText(source, translated, { partial: true });
  return Object.fromEntries(Object.entries(translated).map(([id, translation]) =>
    [id, { source_fingerprint: fingerprint(source[id]), translation_fingerprint: fingerprint(translation) }]));
}

const segmentCollections = ['sections', 'knowledge_content', 'presentation_text'];
const manifestCollections = ['completed_sections', 'completed_knowledge', 'completed_presentation_text'];

function segmentMap(view, key) {
  return key === 'presentation_text' ? new Map(Object.entries(view?.presentation_text ?? {})) : items(view, key);
}

function writeSegments(view, key, entries) {
  view[key] = key === 'presentation_text' ? Object.fromEntries(entries) : [...entries.values()];
}

function presentationIdentityIndex(context) {
  const index = new Map();
  for (const [id, identity] of Object.entries(context?.presentation_identities ?? {})) {
    const key = fingerprint(identity);
    index.set(key, index.has(key) ? null : id);
  }
  return index;
}

function translationReuse(payload, previous, retranslate) {
  const { source_view: source, translation_context: context } = payload;
  const { source_view: oldSource, translation_view: target, translation_context: oldContext } = previous;
  const segments = {};
  const priorIdentity = presentationIdentityIndex(oldContext);
  const currentIdentity = presentationIdentityIndex(context);
  for (const key of segmentCollections) {
    const current = segmentMap(key === 'presentation_text' ? context : source, key);
    const old = segmentMap(key === 'presentation_text' ? oldContext : oldSource, key);
    const translated = segmentMap(target, key);
    const excluded = new Set(retranslate?.[key]);
    const presentation = key === 'presentation_text';
    const reused = new Map();
    for (const [id, value] of current) {
      if (excluded.has(id)) continue;
      const identity = presentation ? context?.presentation_identities?.[id] : undefined;
      const identityKey = identity && fingerprint(identity);
      const priorId = presentation ? currentIdentity.get(identityKey) === id && priorIdentity.get(identityKey) : id;
      if (!priorId || !old.has(priorId) || !translated.has(priorId) || !isDeepStrictEqual(value, old.get(priorId))) continue;
      const translation = translated.get(priorId);
      reused.set(id, { previous_id: priorId, source_fingerprint: fingerprint(value), translation_fingerprint: fingerprint(translation), translation });
    }
    segments[key] = Object.fromEntries(reused);
  }
  return { source_receipt: previous.source_receipt, translation_receipt: previous.translation_receipt, segments };
}

function reusedFragments(reuse, sourceView, presentationText) {
  const view = {};
  for (const key of segmentCollections) {
    if (key === 'presentation_text' && presentationText === undefined) continue;
    const source = segmentMap(key === 'presentation_text' ? { presentation_text: presentationText } : sourceView, key);
    const fragments = new Map();
    for (const [id, saved] of Object.entries(reuse.segments[key])) {
      if (!source.has(id) || fingerprint(source.get(id)) !== saved.source_fingerprint
        || fingerprint(saved.translation) !== saved.translation_fingerprint) fail();
      fragments.set(id, saved.translation);
    }
    writeSegments(view, key, fragments);
  }
  return view;
}

function joinFragments({ sourceView, presentationText }, locked, submitted, conflicts) {
  const value = { ...submitted };
  for (const key of segmentCollections) {
    if (key === 'presentation_text' && presentationText === undefined) continue;
    const source = segmentMap(key === 'presentation_text' ? { presentation_text: presentationText } : sourceView, key);
    const saved = segmentMap(locked, key), next = segmentMap(submitted, key);
    for (const [id, fragment] of next) {
      if (!source.has(id)) fail();
      if (saved.has(id) && fingerprint(saved.get(id)) !== fingerprint(fragment)) {
        if (!conflicts) fail();
        (conflicts[key] ??= []).push(id);
        next.delete(id);
      }
    }
    const ids = [...source.keys()].filter(id => saved.has(id) || next.has(id));
    writeSegments(value, key, new Map(ids.map(id => [id, next.has(id) ? next.get(id) : saved.get(id)])));
  }
  return value;
}

function resolveRevisionProgress(options, { manifest, presentationText, reuse }, conflicts) {
  if (!reuse) return options.nativeOutput;
  const withPresentation = { ...options, presentationText };
  const baseline = reusedFragments(reuse, options.sourceView, presentationText);
  if (!manifest.segment_archive || typeof manifest.segment_archive !== 'object') fail();
  const saved = joinFragments(withPresentation, baseline, manifest.segment_archive);
  const locked = [pairs(options.sourceView, saved, 'sections'), pairs(options.sourceView, saved, 'knowledge_content'),
    ...(presentationText === undefined ? [] : [presentationPairs(presentationText, saved)])];
  for (const [index, rows] of locked.entries()) {
    if (!isDeepStrictEqual(manifest[manifestCollections[index]], rows)) fail();
  }
  return joinFragments(withPresentation, saved, options.nativeOutput, conflicts);
}

function checkProgress(manifest, { task, runId, sourceView, nativeOutput, expectedCompleted, presentationText, finalRejection }) {
  const source_fingerprint = fingerprint(sourceView);
  const sourceSections = items(sourceView,'sections'), sourceKnowledge = items(sourceView,'knowledge_content');
  let completed_sections = {}, completed_knowledge = {}, completed_presentation_text = {};
  if (manifest) {
    const strict = manifest.profile === structureProfile;
    if (manifest.run_id !== runId || manifest.task_id !== task.task_id || manifest.source_fingerprint !== source_fingerprint || !strict && !nativeOutput) fail();
    const currentSections = pairs(sourceView,nativeOutput,'sections'), currentKnowledge = pairs(sourceView,nativeOutput,'knowledge_content');
    for (const [key,stored,current] of [['sections',manifest.completed_sections,currentSections],['knowledge',manifest.completed_knowledge,currentKnowledge]]) {
      if (!stored || typeof stored !== 'object' || Array.isArray(stored)) fail();
      for (const [id, value] of Object.entries(stored)) {
        if (JSON.stringify(current[id]) === JSON.stringify(value)) continue;
        // Reconstruct the exact previously locked section; the progress manifest is never rewritten.
        if (!strict || key !== 'sections' || !restoresLockedKnowledgeLink({ sourceView, nativeOutput, finalRejection }, id, value, current[id])) fail();
      }
    }
    completed_sections = manifest.completed_sections; completed_knowledge = manifest.completed_knowledge;
    if (presentationText !== undefined) {
      completed_presentation_text = manifest.completed_presentation_text;
      if (!completed_presentation_text || typeof completed_presentation_text !== 'object' || Array.isArray(completed_presentation_text)) fail();
      const translated = nativeOutput?.presentation_text ?? {};
      const locked = Object.fromEntries(Object.keys(completed_presentation_text).filter(id => Object.hasOwn(translated,id)).map(id => [id, translated[id]]));
      const current = presentationPairs(presentationText, { presentation_text: locked });
      for (const [id, value] of Object.entries(completed_presentation_text)) if (JSON.stringify(current[id]) !== JSON.stringify(value)) fail();
    }
    if (strict) {
      // Unlocked draft fragments can still be corrected by the original task.
      const locked = (key, complete) => (nativeOutput?.[key] ?? []).filter(row => Object.hasOwn(complete, row.id));
      assertTranslationStructure(sourceView, { sections: locked('sections', completed_sections), knowledge_content: locked('knowledge_content', completed_knowledge) }, { partial: true });
    }
  }
  if (expectedCompleted) {
    if (source_fingerprint !== expectedCompleted.source_fingerprint) fail();
    for (const [oldRows,newRows] of [[expectedCompleted.completed_sections,completed_sections],[expectedCompleted.completed_knowledge,completed_knowledge],
      [expectedCompleted.completed_presentation_text,completed_presentation_text]])
      for (const [id,value] of Object.entries(oldRows ?? {})) if (JSON.stringify(newRows[id]) !== JSON.stringify(value)) fail();
  }
  return { source_fingerprint, progress_fingerprint:manifest ? fingerprint(manifest) : null, completed_sections, completed_knowledge,
    remaining_sections:[...sourceSections.keys()].filter(id=>!Object.hasOwn(completed_sections,id)), remaining_knowledge:[...sourceKnowledge.keys()].filter(id=>!Object.hasOwn(completed_knowledge,id)),
    ...(presentationText === undefined ? {} : { completed_presentation_text,
      remaining_presentation_text: Object.keys(presentationText).filter(id=>!Object.hasOwn(completed_presentation_text,id)) }) };
}

export function checkTranslationProgress(options = {}) {
  const bound = boundProgressManifest(options);
  const nativeOutput = resolveRevisionProgress(options, bound);
  return checkProgress(bound.manifest, { ...options, nativeOutput, presentationText: bound.presentationText });
}

/** Diagnose a rejected local revision for the original handle. Collection never uses this result. */
export function inspectTranslationLockedConflict({ input, ...options } = {}) {
  if (!input?.reuse_fingerprint) return;
  try {
    verifyTranslationInputReferences(input);
    const bound = boundProgressManifest(options);
    if (bound.manifest?.reuse_fingerprint !== input.reuse_fingerprint) return;
    const lockedConflicts = {};
    const nativeOutput = resolveRevisionProgress(options, bound, lockedConflicts);
    if (!Object.keys(lockedConflicts).length) return;
    const progress = checkProgress(bound.manifest, { ...options, nativeOutput, presentationText: bound.presentationText });
    assertUnlockedTranslation(options.sourceView, nativeOutput, progress);
    if (bound.presentationText !== undefined) presentationPairs(bound.presentationText, nativeOutput);
    return { progress, lockedConflicts };
  } catch (error) {
    if (!['READING_TRANSLATION_PROGRESS_RECONCILE', 'READING_FIRST_TRANSLATION_STRUCTURE_INVALID'].includes(error.code ?? error.message)) throw error;
  }
}

function assertUnlockedTranslation(sourceView, nativeOutput, checked) {
  assertTranslationStructure(sourceView, nativeOutput, { partial: true });
  const unlocked = { sections: (nativeOutput?.sections ?? []).filter(section => !Object.hasOwn(checked.completed_sections, section.id)) };
  const issue = missingKnowledgeLinks(sourceView, unlocked).next().value;
  if (issue) invalidStructure({ collection: 'sections', id: issue.section_id, field: 'knowledge_link', ...issue });
}

export function prepareTranslationProgressUpdate(options = {}) {
  const bound = boundProgressManifest(options);
  const { path, manifest: saved, presentationText, reuse } = bound;
  const { task, runId, sourceView } = options;
  const nativeOutput = resolveRevisionProgress(options, bound);
  const checked = checkProgress(saved, { ...options, nativeOutput, presentationText });
  const profile = saved?.profile ?? legacyProfile;
  if (profile === structureProfile) assertUnlockedTranslation(sourceView, nativeOutput, checked);
  const manifest = {profile, run_id:runId, task_id:task.task_id, source_fingerprint:fingerprint(sourceView), completed_sections:pairs(sourceView,nativeOutput,'sections'), completed_knowledge:pairs(sourceView,nativeOutput,'knowledge_content'),
    ...(presentationText === undefined ? {} : { completed_presentation_text: presentationPairs(presentationText,nativeOutput) })};
  if (reuse) {
    manifest.reuse_fingerprint = saved.reuse_fingerprint;
    manifest.segment_archive = {};
    for (const key of segmentCollections) {
      if (key === 'presentation_text' && presentationText === undefined) continue;
      const fragments = segmentMap(nativeOutput, key);
      writeSegments(manifest.segment_archive, key, new Map([...fragments].filter(([id]) => !Object.hasOwn(reuse.segments[key], id))));
    }
  }
  return { path, manifest, progress: checkProgress(manifest, { ...options, nativeOutput, presentationText }) };
}

/** Leave consumed host bytes in the owned native and receipt paths. */
export function completeTranslationResult({ input, expectedProgressFingerprint, ...options } = {}) {
  if (!input?.reuse_fingerprint) return { value: options.nativeOutput };
  verifyTranslationInputReferences(input);
  const bound = boundProgressManifest(options);
  if (bound.manifest?.reuse_fingerprint !== input.reuse_fingerprint) fail();
  const value = resolveRevisionProgress(options, bound);
  const progress = checkProgress(bound.manifest, { ...options, nativeOutput: value, presentationText: bound.presentationText });
  if (expectedProgressFingerprint !== undefined && expectedProgressFingerprint !== progress.progress_fingerprint) fail();
  assertTranslationStructure(options.sourceView, value);
  if (bound.presentationText !== undefined) assertPresentationTranslationText(bound.presentationText, value.presentation_text);
  return { value, progress_fingerprint: progress.progress_fingerprint };
}

export function writeTranslationProgress(options = {}) {
  const { path, manifest } = prepareTranslationProgressUpdate(options);
  writeJson(path, manifest);
  return checkTranslationProgress(options);
}

function replaceJson(path,value) {
  const temp = path + '.' + randomUUID();
  try { writeJson(temp,value,{flag:'wx'}); renameSync(temp,path); }
  finally { rmSync(temp,{force:true}); }
}

/** Accept a single translated object against the original action's immutable inputs. */
export function submitTranslationFragment({input, artifactRoot, task, runId, fragment, base_fingerprint}) {
  verifyTranslationInputReferences(input);
  const context = readJson(input.translation_context_ref.path);
  if (!supportsRevisionSubmission(context.revision_submission_profile) || !input.reuse_fingerprint
    || fingerprint(context.translation_reuse) !== input.reuse_fingerprint) fail();
  const sourceView = readJson(input.source_view_ref.path);
  const path = pathFor(artifactRoot,task.native_path);
  const {collection,id,value} = fragment ?? {};
  if (fragment !== undefined && (!segmentCollections.includes(collection) || typeof id !== 'string' || !id
    || value === undefined || collection !== 'presentation_text' && value?.id !== id)) {
    invalidStructure({collection,id,field:'id'});
  }
  const previous = existsSync(path) ? readJson(path) : undefined;
  const options = {artifactRoot,task,runId,sourceView,nativeOutput:previous,instructionProfile:'configured-reading-2.4'};
  const progress = checkTranslationProgress(options);
  const key = manifestCollections[segmentCollections.indexOf(collection)];
  if (fragment === undefined && (progress.remaining_sections.length || progress.remaining_knowledge.length || progress.remaining_presentation_text?.length))
    invalidStructure({field:'remaining_ids'});
  if (fragment && progress[key]?.[id]?.translation_fingerprint === fingerprint(value)) return progress;
  if (base_fingerprint !== progress.progress_fingerprint) invalidStructure({collection,id,field:'base_fingerprint',current:progress.progress_fingerprint});
  if (Object.hasOwn(progress[key] ?? {},id)) invalidStructure({collection,id,field:'locked'});
  const {sections, knowledge_content, presentation_text, enrichment_consumption, ...metadata} = context.prior_view;
  const submitted = {...metadata,placements:sourceView.placements,
    ...(fragment === undefined ? {} : collection==='presentation_text' ? {presentation_text:{[id]:value}} : {[collection]:[value]})};
  const updated = prepareTranslationProgressUpdate({...options,nativeOutput:submitted});
  const assembled = resolveRevisionProgress({...options,nativeOutput:submitted},boundProgressManifest(options));
  if (sourceView.enrichment_consumption) {
    const targets = sourceView.enrichment_consumption.map(row=>{
      const matches = sourceView.sections.filter(s=>s.heading===row.section_heading);
      const target = matches.length===1 && assembled.sections.find(s=>s.id===matches[0].id);
      if (!target) return null;
      return {...row,section_heading:target.heading};
    });
    if (targets.every(Boolean)) submitted.enrichment_consumption=targets;
    else if (!updated.progress.remaining_sections.length) invalidStructure({collection,id,field:'enrichment_consumption'});
  }
  // A restart before the manifest rename can safely repeat this same fragment.
  replaceJson(path,submitted);
  replaceJson(updated.path,updated.manifest);
  return updated.progress;
}

/** Decide only from checked fragment progress and separately attributed stop evidence. */
export function evaluateTranslationContinuation({ progress, previousProgress, priorUnknownZeroProgress = 0, stopReason } = {}) {
  if (!progress || !Array.isArray(progress.remaining_sections) || !Array.isArray(progress.remaining_knowledge)) fail();
  const kind = stopReason?.kind ?? 'unknown';
  if (!['unknown', 'role_report', 'host_confirmed'].includes(kind)
    || kind !== 'unknown' && (typeof stopReason.detail !== 'string' || !stopReason.detail.trim())
    || kind === 'host_confirmed' && (typeof stopReason.source_reference !== 'string' || !stopReason.source_reference.trim())) {
    throw new Error('READING_TRANSLATION_STOP_REASON_INVALID');
  }
  const count = value => Object.keys(value?.completed_sections ?? {}).length + Object.keys(value?.completed_knowledge ?? {}).length
    + Object.keys(value?.completed_presentation_text ?? {}).length;
  const result = { reason_kind:kind, completed_sections:progress.completed_sections, completed_knowledge:progress.completed_knowledge,
    remaining_sections:progress.remaining_sections, remaining_knowledge:progress.remaining_knowledge,
    ...(progress.remaining_presentation_text === undefined ? {} : {
      completed_presentation_text: progress.completed_presentation_text, remaining_presentation_text: progress.remaining_presentation_text }) };
  if (!progress.remaining_sections.length && !progress.remaining_knowledge.length && !progress.remaining_presentation_text?.length) return { ...result, action:'complete', unknown_zero_progress_retry:false };
  const unexplained = kind === 'unknown' && count(progress) <= count(previousProgress);
  if (unexplained && priorUnknownZeroProgress > 0) return { ...result, action:'reconcile', code:'READING_TRANSLATION_ZERO_PROGRESS', unknown_zero_progress_retry:false };
  return { ...result, action:'continue', unknown_zero_progress_retry:unexplained };
}

export function prepareTranslationInputs({artifactRoot,task,runId,payload,instructionProfile,previous,retranslate} = {}) {
  const {source_view, language, ...context} = payload;
  const ref = (name, value) => {
    const path = pathFor(artifactRoot,task[name]);
    const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
    mkdirSync(dirname(path),{recursive:true});
    if (existsSync(path)) { if (!readFileSync(path).equals(bytes)) fail(); } else writeFileSync(path,bytes,{flag:'wx'});
    return {path,sha256:'sha256:' + createHash('sha256').update(bytes).digest('hex'),byte_length:bytes.length};
  };
  const reuse = previous && isContentCompleteReadingProfile(instructionProfile) ? translationReuse(payload, previous, retranslate) : undefined;
  const source_view_ref = ref('source_view_path',source_view);
  const translation_context_ref = ref('translation_context_path',reuse ? { ...context, translation_reuse: reuse } : context);
  const progressPath = pathFor(artifactRoot, task.progress_path);
  const localizedCatalogue = context.translation_context?.presentation_text !== undefined;
  if (isContentCompleteReadingProfile(instructionProfile) && !existsSync(progressPath)) {
    const presentationText = context.translation_context?.presentation_text;
    const reused = reuse ? reusedFragments(reuse, source_view, presentationText) : undefined;
    writeJson(progressPath, { profile: structureProfile, run_id: runId, task_id: task.task_id, source_fingerprint: fingerprint(source_view),
      completed_sections: pairs(source_view, reused, 'sections'), completed_knowledge: pairs(source_view, reused, 'knowledge_content'),
      ...(localizedCatalogue ? { completed_presentation_text: presentationPairs(presentationText, reused) } : {}),
      ...(reuse ? { reuse_fingerprint: fingerprint(reuse), segment_archive: {} } : {}) }, { flag: 'wx' });
  }
  const nativePath = pathFor(artifactRoot,task.native_path);
  const nativeOutput = existsSync(nativePath) ? readJson(nativePath) : undefined;
  const progress = checkTranslationProgress({artifactRoot,task,runId,sourceView:source_view,nativeOutput,instructionProfile});
  return {instructionPayload:{language,...((reuse || supportsScopedRevision(payload.revision_submission_profile)) && payload.revision_submission_profile ? { revision_submission_profile:payload.revision_submission_profile } : {}),source_view_ref,translation_context_ref,progress_path:progressPath,progress_checkpoint:{artifact_root:resolve(artifactRoot),run_id:runId,task_id:task.task_id,source_path:task.source_view_path,native_path:task.native_path,progress_path:task.progress_path,
    ...(localizedCatalogue ? { context_path: task.translation_context_path } : {})},remaining_sections:progress.remaining_sections,remaining_knowledge:progress.remaining_knowledge,
    ...(localizedCatalogue ? { remaining_presentation_text: progress.remaining_presentation_text } : {}),
    ...(reuse ? { reuse_fingerprint: fingerprint(reuse) } : {})},progress};
}

export function verifyTranslationInputReferences(input) {
  for (const ref of [input?.source_view_ref, input?.translation_context_ref]) {
    if (!ref || !isAbsolute(ref.path ?? '') || !Number.isSafeInteger(ref.byte_length)) fail();
    let bytes;
    try { bytes = readFileSync(ref.path); } catch { fail(); }
    if (bytes.length !== ref.byte_length || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== ref.sha256) fail();
  }
}

export function validateTranslationInputPayload(input, payload) {
  verifyTranslationInputReferences(input);
  const { source_view, language, ...context } = payload;
  const saved = readJson(input.translation_context_ref.path);
  if (input.reuse_fingerprint) {
    if (!saved.translation_reuse || fingerprint(saved.translation_reuse) !== input.reuse_fingerprint) fail();
    delete saved.translation_reuse;
  }
  if (input.language !== language || !isDeepStrictEqual(readJson(input.source_view_ref.path), source_view)
    || !isDeepStrictEqual(saved, context)) fail();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, artifactRoot, runId, taskId, sourcePath, nativePath, progressPath, contextPath] = process.argv.slice(2);
  if (command !== 'checkpoint' || !progressPath) throw new Error('Usage: checkpoint <artifactRoot> <runId> <taskId> <sourcePath> <nativePath> <progressPath> [contextPath]');
  const task = {task_id:taskId,progress_path:progressPath,...(contextPath ? { translation_context_path:contextPath } : {})};
  const result = writeTranslationProgress({artifactRoot,task,runId,sourceView:readJson(pathFor(artifactRoot,sourcePath)),nativeOutput:readJson(pathFor(artifactRoot,nativePath))});
  process.stdout.write(JSON.stringify(result) + '\n');
}
