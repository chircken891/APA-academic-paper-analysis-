import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { checkTranslationProgress, prepareTranslationProgressUpdate, verifyTranslationInputReferences } from './reading-translation-progress.mjs';

const tool = (name, description, properties = {}) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } },
});

export const OPEN_CODE_GO_TRANSLATION_TOOLS = [
  tool('checkpoint_translation', 'Save one or more complete new translated segments in the native translation view and its progress manifest.',
    { json: { type: 'string', description: 'Partial view JSON with complete sections, knowledge_content or presentation_text entries, preserving their source IDs.' } }),
  tool('read_translation_progress', 'Read the translation progress and remaining IDs.'),
];

export const OPEN_CODE_GO_TRANSLATION_INSTRUCTION =
  'Use checkpoint_translation for completed translation segments. It implements the frozen instruction’s local checkpoint command and locks those segments. Read the source view and translation context with read_assigned_text. Use read_translation_progress for remaining IDs. For submit_owned_json, submit the normal translation view or final metadata and any remaining segments; the executor adds unchanged checkpointed segments and requires every ID.';

const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const encode = value => JSON.stringify(value, null, 2) + '\n';
const fail = (code = 'OPENCODE_GO_TRANSLATION_CHECKPOINT_CONFLICT') => { throw Object.assign(new Error(code), { code }); };
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const hasRemaining = progress => progress.remaining_sections.length || progress.remaining_knowledge.length || progress.remaining_presentation_text?.length;
const eventId = /^(?:[1-9]|1[0-2])-(?:\d|1[0-5])$/;
const fileLimit = 2 * 1024 * 1024;

function inRun(root, path) {
  if (!isAbsolute(path ?? '') || resolve(path) !== path) fail();
  const name = relative(root, path);
  if (!name || name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) fail();
  return name;
}

function readRegular(path) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || relative(path, realpathSync(path))) fail();
    return readFileSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

const hashFile = bytes => bytes === null ? null : digest(bytes);

function readObject(path) {
  const bytes = readRegular(path);
  if (bytes === null) return null;
  const value = JSON.parse(bytes);
  if (!isObject(value)) fail();
  return value;
}

/** Called under the session's one-run consumer lock. Each change is a durable same-volume rename. */
function replace(path, text, staging) {
  mkdirSync(dirname(path), { recursive: true });
  if (relative(dirname(path), realpathSync(dirname(path)))) fail();
  const prior = readRegular(staging), expected = Buffer.from(text);
  if (prior === null) writeFileSync(staging, expected, { flag: 'wx', flush: true });
  else if (!prior.equals(expected)) {
    if (!expected.subarray(0, prior.length).equals(prior)) fail();
    writeFileSync(staging, expected, { flush: true });
  }
  renameSync(staging, path);
}

function mergeRows(source, prior, next) {
  if (prior !== undefined && !Array.isArray(prior) || next !== undefined && !Array.isArray(next)) fail('OPENCODE_GO_TRANSLATION_SEGMENT_INVALID');
  const allowed = new Set((source ?? []).map(row => row.id));
  const rows = new Map((prior ?? []).map(row => [row.id, row]));
  const seen = new Set();
  for (const row of next ?? []) {
    if (!allowed.has(row?.id) || seen.has(row.id)) fail('OPENCODE_GO_TRANSLATION_SEGMENT_INVALID');
    if (rows.has(row.id)) {
      if (!isDeepStrictEqual(rows.get(row.id), row)) fail('OPENCODE_GO_TRANSLATION_SEGMENT_LOCKED');
    } else rows.set(row.id, row);
    seen.add(row.id);
  }
  return [...allowed].filter(id => rows.has(id)).map(id => rows.get(id));
}

function mergeViews(source, prior, next) {
  const view = { ...prior, ...next };
  view.sections = mergeRows(source.sections, prior?.sections, next.sections);
  if (prior?.knowledge_content !== undefined || next.knowledge_content !== undefined || source.knowledge_content?.length) {
    view.knowledge_content = mergeRows(source.knowledge_content, prior?.knowledge_content, next.knowledge_content);
  }
  if (view.presentation_text !== undefined) {
    if (next.presentation_text !== undefined && !isObject(next.presentation_text)) fail('OPENCODE_GO_TRANSLATION_SEGMENT_INVALID');
    for (const [id, text] of Object.entries(next.presentation_text ?? {})) {
      if (Object.hasOwn(prior?.presentation_text ?? {}, id) && prior.presentation_text[id] !== text) fail('OPENCODE_GO_TRANSLATION_SEGMENT_LOCKED');
    }
    view.presentation_text = { ...prior?.presentation_text, ...next.presentation_text };
  }
  return view;
}

/**
 * The frozen scope supplies source and context references and the two owned paths.
 * The file pair is recovered by replaying original tool calls before any new provider request.
 */
export function openOpenCodeGoTranslation({ runRoot, journal, binding, outputPath, safeText, onCheckpoint } = {}) {
  if (!isObject(binding) || !binding.runId || !binding.taskId || !binding.instructionProfile || typeof safeText !== 'function') fail();
  const { sourceViewRef, contextRef, progressPath, instructionProfile } = binding;
  const root = resolve(runRoot);
  const paths = [sourceViewRef?.path, contextRef?.path, progressPath, outputPath];
  const scopes = paths.map(path => inRun(root, path));
  const journalName = inRun(root, journal);
  const executorDir = '.opencode-go' + sep;
  if (!journalName.startsWith(executorDir) || scopes.some(name => name.startsWith(executorDir))
      || new Set(scopes.map(name => process.platform === 'win32' ? name.toLowerCase() : name)).size !== scopes.length) fail();
  for (const path of paths.slice(0, 2)) if (readRegular(path) === null) fail();
  verifyTranslationInputReferences({ source_view_ref: sourceViewRef, translation_context_ref: contextRef });
  const sourceView = readObject(sourceViewRef.path);
  if (!sourceView) fail();
  const task = { task_id: binding.taskId, progress_path: scopes[2], translation_context_path: scopes[1] };
  const options = { artifactRoot: root, task, runId: binding.runId, sourceView, instructionProfile };
  const readProgress = () => checkTranslationProgress({ ...options, nativeOutput: readObject(outputPath) ?? undefined });

  function update(id, content, final = false) {
    if (typeof content !== 'string' || Buffer.byteLength(content) > fileLimit || !safeText(content)) fail('OPENCODE_GO_TRANSLATION_SEGMENT_INVALID');
    let fragment;
    try { fragment = JSON.parse(content); } catch { fail('OPENCODE_GO_TRANSLATION_SEGMENT_INVALID'); }
    if (!isObject(fragment) || !safeText(JSON.stringify(fragment))) fail('OPENCODE_GO_TRANSLATION_SEGMENT_INVALID');
    const request = digest(content);
    const stem = join(journal, 'translation-' + id);
    const planPath = stem + '-plan.json';
    const donePath = stem + '-done.json';
    let plan = readObject(planPath);
    if (!plan) {
      if (readRegular(donePath) !== null) fail();
      const nativeBefore = readRegular(outputPath);
      const progressBefore = readRegular(progressPath);
      const value = mergeViews(sourceView, nativeBefore === null ? undefined : JSON.parse(nativeBefore), fragment);
      const native = encode(value);
      if (!safeText(native) || Buffer.byteLength(native) > fileLimit) fail('OPENCODE_GO_TRANSLATION_SEGMENT_INVALID');
      let computed;
      try { computed = prepareTranslationProgressUpdate({ ...options, nativeOutput: value }); }
      catch (error) {
        if (error.code === 'READING_FIRST_TRANSLATION_STRUCTURE_INVALID') fail('OPENCODE_GO_TRANSLATION_SEGMENT_INVALID');
        throw error;
      }
      if (final && hasRemaining(computed.progress)) fail('OPENCODE_GO_TRANSLATION_INCOMPLETE');
      plan = { request, before_native: hashFile(nativeBefore), before_progress: hashFile(progressBefore),
        native, manifest: encode(computed.manifest), progress: computed.progress };
      if (!safeText(encode(plan))) fail('OPENCODE_GO_TRANSLATION_SEGMENT_INVALID');
      replace(planPath, encode(plan), stem + '.plan.tmp');
      onCheckpoint?.('translation_plan_persisted');
    }
    if (plan.request !== request || typeof plan.native !== 'string' || typeof plan.manifest !== 'string' || !isObject(plan.progress)
        || !safeText(plan.native) || !safeText(plan.manifest) || final && hasRemaining(plan.progress)) fail();
    const planHash = digest(encode(plan));
    const done = readObject(donePath);
    if (done) {
      if (done.plan_sha256 !== planHash) fail();
      return plan;
    }
    const replacements = [
      [outputPath, plan.before_native, plan.native, 'native', 'translation_native_written'],
      [progressPath, plan.before_progress, plan.manifest, 'progress', 'translation_progress_written'],
    ].filter(([path, previous, after]) => {
      const current = hashFile(readRegular(path));
      if (current === digest(after)) return false;
      if (current !== previous) fail();
      return true;
    });
    for (const [path, , after, stage, point] of replacements) {
      replace(path, after, stem + '.' + stage + '.tmp');
      onCheckpoint?.(point);
    }
    if (!isDeepStrictEqual(readProgress(), plan.progress)) fail();
    replace(donePath, encode({ plan_sha256: planHash }), stem + '.done.tmp');
    return plan;
  }

  return {
    readProgress,
    checkpoint(args, id) {
      if (!eventId.test(id ?? '') || !isObject(args) || Object.keys(args).join() !== 'json') fail('OPENCODE_GO_TRANSLATION_SEGMENT_INVALID');
      return update(id, args.json).progress;
    },
    finalize(content) {
      return update('final', content, true).native;
    },
  };
}
