import { checkPageImageArguments, handleResultModuleTool, readRolePage, validateResultDraft } from './results-tools.mjs';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { controlFile } from './bridge-runtime.mjs';
import { runKnowledgeRoleTool } from './bridge-review-worker.mjs';
import { revisionFingerprint, revisionWork, nativeRevisionFingerprint, persistRevision, materializeRevision, applyFieldUpdates } from './role-revisions.mjs';
import { translationLinkIssue } from './translation-links.mjs';
import { supportsEvidenceRevision, supportsStrictRevision } from './revision-contracts.mjs';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { authorizeRolePath, projectedRolePayload, normalizedPath, plainFile, roleError, samePath, validateRoleSource, within } from './roles-materials.mjs';

const presentationCorrectionKeys = ['gap_id', 'visual_id', 'panel', 'address', 'before', 'after'];
const presentationCorrectionShape = '每项只允许 ' + presentationCorrectionKeys.join('、') + ' 六个字段。';

export function parseRoleOutput(content, scope) {
  let draft;
  try {
    draft = JSON.parse(content);
  } catch (error) {
    const position = /\bposition (\d+)/u.exec(error.message);
    let diagnostic = error.message.slice(0, 160);
    if (position && typeof content === 'string') {
      const index = Number(position[1]);
      diagnostic += '。附近内容为 ' + JSON.stringify(content.slice(Math.max(0, index - 40), index + 24));
    }
    throw roleError('APA_ROLE_OUTPUT_INVALID', diagnostic);
  }
  const corrections = draft?.presentation_text_corrections;
  if (scope?.role !== 'results' || !scope.task.source_root || corrections === undefined) return draft;
  const reject = message => { throw roleError('READING_FIRST_SCOPED_PRESENTATION_TEXT_INVALID', message + presentationCorrectionShape); };
  if (!Array.isArray(corrections) || !corrections.length) {
    reject('presentation_text_corrections 必须是非空对象数组。没有修正时省略该字段。');
  }
  for (const [index, item] of corrections.entries()) {
    const location = `presentation_text_corrections[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) reject(location + ' 必须是对象。');
    const missing = presentationCorrectionKeys.filter(key => !Object.hasOwn(item, key));
    const extra = Object.keys(item).filter(key => !presentationCorrectionKeys.includes(key));
    const diagnostics = [];
    if (missing.length) diagnostics.push('缺少字段 ' + missing.join('、') + '。');
    if (extra.length) diagnostics.push('多余字段 ' + extra.slice(0, 6).map(key => JSON.stringify(key.slice(0, 64))).join('、') + '。');
    if (diagnostics.length) reject(location + ' ' + diagnostics.join(''));
  }
  return draft;
}

const pdfRegionProgram = `
import json, runpy, sys

request = json.load(sys.stdin)
render_regions = runpy.run_path(sys.argv[1])['render_regions']
try:
    print(json.dumps(render_regions(request['source'], request['regions'], request['output_root']), ensure_ascii=True))
except ValueError as error:
    print(json.dumps({'error': str(error), 'details': getattr(error, 'details', {})}, ensure_ascii=True))
`;

const translationProgressCheck = `
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { validator, nativeFieldsFingerprint, ...options } = JSON.parse(readFileSync(0, 'utf8'));
const { checkTranslationProgress, verifyTranslationInputReferences } = await import(pathToFileURL(validator));
if (options.input) verifyTranslationInputReferences(options.input);
checkTranslationProgress(options);
if (nativeFieldsFingerprint) {
  const { fingerprintV3Json } = await import(pathToFileURL(join(dirname(validator), 'semantic-package-validator.mjs')));
  const { enrichment_consumption, ...fields } = options.nativeOutput;
  if (fingerprintV3Json(fields) !== nativeFieldsFingerprint) throw new Error('READING_FIRST_REPAIR_SCOPE_EXCEEDED');
}
process.stdout.write('true');
`;

const translationProgressDiagnostic = `
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { validator, sourcePath, nativePath, ...options } = JSON.parse(readFileSync(0, 'utf8'));
const { inspectTranslationLockedConflict } = await import(pathToFileURL(validator));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const result = inspectTranslationLockedConflict({ ...options, sourceView: read(sourcePath), nativeOutput: read(nativePath) });
process.stdout.write(JSON.stringify(result?.lockedConflicts ?? null));
`;

export async function checkTranslationLocks(scope, content) {
  if (scope.role !== 'translation' || scope.translationInput?.reuse_fingerprint || scope.translationFinalization
      || !scope.task.progress_path) return;
  const path = normalizedPath(scope.runRoot, scope.task.progress_path);
  if (!within(scope.runRoot, path) || !await plainFile(path, { write: true })) throw roleError('APA_ROLE_TRANSLATION_SCOPE');
  const bytes = await readFile(path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (bytes === undefined) return;
  const progress = JSON.parse(bytes);
  if (progress.profile !== 'reading-translation-progress-1.1') return;
  const draft = parseRoleOutput(content);
  for (const [key, rows] of [['sections', progress.completed_sections], ['knowledge_content', progress.completed_knowledge],
    ['presentation_text', progress.completed_presentation_text]]) {
    for (const [id, lock] of Object.entries(rows ?? {})) {
      const values = draft?.[key];
      const matches = key === 'presentation_text' ? [values?.[id]] : Array.isArray(values) ? values.filter(row => row?.id === id) : [];
      if (matches.length !== 1 || matches[0] === undefined
          || 'sha256:' + createHash('sha256').update(JSON.stringify(matches[0])).digest('hex') !== lock.translation_fingerprint) {
        throw roleError('APA_ROLE_TRANSLATION_PROGRESS_CONFLICT', key + ' 的 ' + id + ' 已登记。请保留原片段，只补齐剩余 ID。');
      }
    }
  }
}

async function runJson(executable, args, data, cwd) {
  if (!isAbsolute(executable ?? '')) throw roleError('APA_ROLE_RUNTIME_UNAVAILABLE');
  const binary = await realpath(executable).catch(() => null);
  if (!await plainFile(binary)) throw roleError('APA_ROLE_RUNTIME_UNAVAILABLE');
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, windowsHide: true, stdio: 'pipe' });
    const parts = [];
    let length = 0;
    const timer = setTimeout(() => { child.kill(); reject(roleError('APA_ROLE_RUNTIME_TIMEOUT')); }, 60_000);
    child.on('error', () => { clearTimeout(timer); reject(roleError('APA_ROLE_RUNTIME_UNAVAILABLE')); });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    child.stdout.on('data', chunk => {
      length += chunk.length;
      if (length > 32 * 1024 * 1024) { child.kill(); reject(roleError('APA_ROLE_RESULT_TOO_LARGE')); }
      else parts.push(chunk);
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) return reject(roleError('APA_ROLE_RUNTIME_FAILED'));
      try { resolve(JSON.parse(Buffer.concat(parts).toString('utf8'))); }
      catch { reject(roleError('APA_ROLE_RUNTIME_RESULT_INVALID')); }
    });
    child.stdin.end(data === undefined ? undefined : JSON.stringify(data));
  });
}

export const textResult = value => ({ content: typeof value === 'string' ? value : JSON.stringify(value) });

const escapedBytes = value => Buffer.byteLength(JSON.stringify(value)) - 2;

async function replaceRoleOutput(scope, args, assertFile, before, draft, label, verify = async () => {}) {
  const output = scope.nativePath;
  if (!await authorizeRolePath(args.directory, scope, output, { write: true })) throw roleError('APA_ROLE_PATH_DENIED');
  await assertFile('edit', output);
  const staging = join(args.directory, '.tmp', 'opencode-apa-plugin', args.runId);
  const file = await controlFile(args.directory, staging, label + '-' + randomUUID(), draft);
  try {
    await verify();
    if (!await plainFile(output, { write: true }) || !(await readFile(output)).equals(before)) throw roleError('APA_ROLE_OUTPUT_CHANGED');
    await rename(file, output);
  } finally {
    await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function readTranslationRepair(scope, args, assertFile, repair) {
  const { task, runRoot, nativePath } = scope;
  const sourcePath = normalizedPath(runRoot, task.source_view_path);
  const progressPath = normalizedPath(runRoot, task.progress_path);
  const contextPath = normalizedPath(runRoot, task.translation_context_path);
  for (const path of [sourcePath, progressPath, contextPath, nativePath]) {
    if (!await authorizeRolePath(args.directory, scope, path)) throw roleError('APA_ROLE_PATH_DENIED');
    await assertFile('read', path);
  }
  const [sourceBytes, progressBytes, before] = await Promise.all([readFile(sourcePath), readFile(progressPath), readFile(nativePath)]);
  try {
    const progress = JSON.parse(progressBytes);
    if (progress.profile === 'reading-translation-progress-1.1'
        && 'sha256:' + createHash('sha256').update(JSON.stringify(progress)).digest('hex') === repair.progressFingerprint) {
      return { before, draft: JSON.parse(before), sourceView: JSON.parse(sourceBytes), progressPath, progressBytes };
    }
  } catch { /* A damaged repair input cannot grant a write. */ }
  throw roleError('APA_ROLE_TRANSLATION_PROGRESS_CONFLICT');
}

async function saveTranslationRepair(scope, args, assertFile, repair, state, operation, changed) {
  const { task, runRoot } = scope;
  const { before, draft, sourceView, progressPath, progressBytes } = state;
  const validator = scope.codeRoot && join(scope.codeRoot, 'scripts', 'v3', 'reading-translation-progress.mjs');
  if (!await plainFile(validator)) throw roleError('APA_ROLE_RUNTIME_UNAVAILABLE');
  try {
    await runJson(scope.nodePath, ['--input-type=module', '--eval', translationProgressCheck], {
      validator, artifactRoot: runRoot, task, runId: args.runId, sourceView, nativeOutput: draft,
      input: scope.translationInput, finalRejection: repair.rejection, nativeFieldsFingerprint: repair.nativeFieldsFingerprint,
    }, runRoot);
  } catch (error) {
    if (error.code !== 'APA_ROLE_RUNTIME_FAILED') throw error;
    throw roleError('APA_ROLE_TRANSLATION_PROGRESS_CONFLICT', '修复无法与原进度清单及已登记字段核对，请保留原稿。');
  }
  if (changed) await replaceRoleOutput(scope, args, assertFile, before, draft, operation, async () => {
    if (!await plainFile(progressPath) || !(await readFile(progressPath)).equals(progressBytes)) throw roleError('APA_ROLE_TRANSLATION_PROGRESS_CONFLICT');
  });
}

async function restoreTranslationLink(scope, args, assertFile) {
  const repair = scope.translationLinkRepair;
  if (!repair) throw roleError('APA_ROLE_OPERATION_DENIED');
  const { knowledge_id, section_id, paragraph_index } = repair.rejection;
  const label = args.content;
  if (typeof label !== 'string' || !label || label !== label.trim() || label.length > 256 || /[\x00-\x1f\[\]\\<>]/u.test(label)) {
    throw roleError('APA_ROLE_TRANSLATION_LINK_LABEL_INVALID');
  }
  const state = await readTranslationRepair(scope, args, assertFile, repair);
  const { draft } = state;
  const section = draft.sections?.find(row => row.id === section_id);
  const paragraph = section?.paragraphs?.[paragraph_index];
  if (typeof paragraph !== 'string') throw roleError('APA_ROLE_TRANSLATION_PROGRESS_CONFLICT');
  const link = `[${label}](apa-knowledge:${knowledge_id})`;
  const changed = !paragraph.includes(link);
  if (changed) {
    const start = paragraph.indexOf(label);
    if (start < 0 || paragraph.indexOf(label, start + 1) >= 0) throw roleError('APA_ROLE_TRANSLATION_LINK_LABEL_INVALID', '请填写该译段中唯一出现的原有展示词。');
    section.paragraphs[paragraph_index] = paragraph.slice(0, start) + link + paragraph.slice(start + label.length);
  }
  await saveTranslationRepair(scope, args, assertFile, repair, state, 'restore-translation-link', changed);
  return textResult({ status: changed ? 'updated' : 'unchanged', knowledge_id, section_id, paragraph_index });
}

async function restoreTranslationEnrichment(scope, args, assertFile) {
  const repair = scope.translationEnrichmentRepair;
  if (!repair) throw roleError('APA_ROLE_OPERATION_DENIED');
  const { gap_ids, enrichment_consumption, unknown_gap_ids = [], invalid_consumption_indexes = [] } = repair.rejection;
  const allowed = new Map(enrichment_consumption.map(row => [row.gap_id, row.section_headings ?? [row.section_heading]]));
  const invalid = () => roleError('APA_ROLE_TRANSLATION_ENRICHMENT_INVALID', '请按 describe-assignment 为本次每个获准的 gap_id 提交一个候选译标题。');
  let rows;
  try { rows = JSON.parse(args.content); } catch { throw invalid(); }
  if (!Array.isArray(rows) || rows.length !== gap_ids.length) throw invalid();
  const updates = new Map();
  for (const row of rows) {
    if (!row || Object.keys(row).length !== 2 || updates.has(row.gap_id) || !allowed.get(row.gap_id)?.includes(row.section_heading)) {
      throw invalid();
    }
    updates.set(row.gap_id, { gap_id: row.gap_id, section_heading: row.section_heading });
  }
  const state = await readTranslationRepair(scope, args, assertFile, repair);
  const prior = state.draft.enrichment_consumption;
  const next = [];
  for (const [index, row] of (Array.isArray(prior) ? prior : []).entries()) {
    if (unknown_gap_ids.includes(row?.gap_id) || invalid_consumption_indexes.includes(index)
        && (typeof row?.gap_id !== 'string' || !row.gap_id.trim())) continue;
    if (allowed.has(row?.gap_id)) {
      if (updates.has(row.gap_id)) next.push(updates.get(row.gap_id));
      updates.delete(row.gap_id);
    } else next.push(row);
  }
  next.push(...updates.values());
  const changed = !isDeepStrictEqual(prior, next);
  state.draft.enrichment_consumption = next;
  await saveTranslationRepair(scope, args, assertFile, repair, state, 'restore-translation-enrichment', changed);
  return textResult({ status: changed ? 'updated' : 'unchanged', gap_ids });
}

const writerGapInstructions = '补核登记用 section_updates，每项可只填 section_id 和 gap_ids 数组。同一小节合并提交，每个 gap_id 只登记一次，从 target_sections 中选一个实际承载该结论的小节。插件自动取当前标题并保留其他登记，无需重写 enrichment_consumption。';

export function roleInstructions(scope) {
  const overview = '先用 apa_reading_role 的 describe-assignment 查看本任务的指令、必读资料及指定产物。用 read-assignment 分页读取，下一页使用回执的 next 和 next_column。';
  if (!scope) return overview;
  const submission = scope.translationLinkRepair
    ? '用 restore-translation-link 在指定译段恢复知识链接，content 填段内唯一出现的原有展示词。'
    : scope.translationEnrichmentRepair
      ? '用 restore-translation-enrichment 更新顶层 enrichment_consumption，content 填每个获准 gap_id 和一个候选 section_heading 组成的 JSON 数组。工具按拒收诊断移除未知项及无效项，保留正文和进度清单。'
      : scope.translationFinalization
        ? '由主会话核对最终修正范围。'
        : scope.writerRevision
          ? '用 submit-output 提交并校验本次定点修订。'
          : scope.role === 'translation'
            ? '用 write-output 保存指定译稿。确认片段为正式译文后，单独调用 translation-checkpoint，参数仅填 operation。登记会锁定磁盘上所有已写片段，后续保持其内容，只补齐剩余 ID。'
            : '用 write-output 提交到登记的产物路径，content 填完整内容。';
  const completion = scope.draftPath
    ? (scope.structuredRevision ? '用 submit-output 更新获准字段并保存工作稿。' : '普通 write 及 write-output 使用 draft_path。先保存待核对草稿。')
      + '调用 check-output 核对草稿。任务有逐项修订要求时，按回执补充 repair_declarations。仅 ready-for-collection 时交回主会话。'
    : '完成后交回主会话 collect。';
  if (scope.resultModules) return overview + '用 result-module-status 查询版本与缺失 ID，submit-result-module 提交单模块，assemble-results 从当前版本组装。' + completion;
  if (scope.revisionInstruction && !scope.translationFinalization) {
    const fields = scope.scienceRevision ? 'field_updates 只提交获准的补核、图表或面板对象。describe-assignment 的 science_revision_targets 给出各字段允许的 path。已收件的科学回执保持原样。'
      : scope.role === 'translation' ? 'fragment 填 {collection,id,value}，collection 取 sections、knowledge_content 或 presentation_text。若派发时所有 ID 都已复用，省略 fragment 即可组装。'
      : 'field_updates 填改动字段的 path 数组与 value。' + (scope.writerRevision ? writerGapInstructions : '');
    const draft = scope.role==='reading-editor' && !scope.structuredRevision ? '若 describe-assignment 返回 draft_required，先用 write-output 写入首稿，再查询版本。' : '';
    const staged = scope.draftPath && scope.role !== 'translation';
    const recovery = staged && scope.role === 'reading-editor' && !scope.structuredRevision
      ? '遇到 APA_ROLE_NATIVE_DRAFT_CHANGED 时，重新查询版本并核对草稿。确认保留该稿时，用 submit-output 仅传 base_fingerprint（revision_base）和 completion_fingerprint，再核对回执。' : '';
    return overview + draft + '用 submit-output 分次提交，base_fingerprint 使用 revision_base 或上次 result_fingerprint。' + fields
      + (staged ? '提交后只用 submit-output 修订。' + recovery + '完成后调用 check-output。有修订要求时用 submit-output 登记 repair_declarations。仅 ready-for-collection 时交回主会话。' : completion);
  }
  const draftCheck = !scope.draftPath && !scope.writerRevision && !scope.translationFinalization
    ? '若已用宿主 write 保存 output_path 的 JSON 草稿，调用 write-output 时只传该 path，即可核对语法并保留原文件。'
    : '';
  const presentationCorrection = scope.role === 'results' && scope.task.source_root
    ? '若任务允许提交 presentation_text_corrections，' + presentationCorrectionShape + 'after 使用原文语言。' : '';
  return overview + submission + draftCheck + presentationCorrection
    + (scope.sources.length ? '需要核对原页时用 read-page，source 填登记的来源 ID。' : '') + completion;
}

function readTextWindow(path, bytes, { offset = 1, column = 1, limit = 2000 }, metadata = {}) {
  if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(column) || column < 1 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw roleError('APA_ROLE_OFFSET_INVALID');
  const lines = bytes.toString('utf8').split(/\r?\n/);
  if (column > (lines[offset - 1]?.length ?? 0) + 1) throw roleError('APA_ROLE_OFFSET_INVALID');
  const end = Math.min(offset - 1 + limit, lines.length);
  let remaining = 16 * 1024 - escapedBytes(path) - escapedBytes(metadata) - 256;
  if (remaining < 8) throw roleError('APA_ROLE_RESULT_TOO_LARGE');
  const parts = [];
  const result = (next, nextColumn) => textResult({
    path, start: offset, column, next, next_column: next === null ? null : nextColumn, text: parts.join(''),
    ...metadata,
  });
  for (let row = offset - 1; row < end; row++) {
    const start = row === offset - 1 ? column - 1 : 0;
    const separator = row === offset - 1 ? '' : '\n';
    const capacity = remaining - escapedBytes(separator);
    const line = lines[row];
    let length = 0;
    let used = 0;
    // A bounded slice also avoids copying the entire remaining line for each page.
    for (const character of line.slice(start, start + Math.max(capacity, 0) + 1)) {
      const size = escapedBytes(character);
      if (used + size > capacity) break;
      used += size;
      length += character.length;
    }
    if (capacity < 0 || length === 0 && start < line.length) return result(row + 1, start + 1);
    parts.push(separator, line.slice(start, start + length));
    remaining = capacity - used;
    if (start + length < line.length) return result(row + 1, start + length + 1);
  }
  return result(end < lines.length ? end + 1 : null, 1);
}

async function writerRevisionPayload(scope, assertFile) {
  if (!scope.writerRevision) throw roleError('APA_ROLE_OPERATION_DENIED');
  await assertFile('read', scope.instruction);
  const { payload } = await projectedRolePayload(rolePayloadInputs(scope, scope.writerRevision));
  return payload;
}

function rolePayloadInputs(scope, instruction = scope.instructionRef) {
  return {runRoot:scope.runRoot,request:{instruction_file:instruction},codeRoot:scope.codeRoot,
    action:{action_id:scope.actionID},repairScopeAmendments:scope.repairScopeAmendments};
}

const amendmentInput = scope => scope.repairScopeAmendments?.length
  ? {repairScopeAmendments:scope.repairScopeAmendments,actionId:scope.actionID} : {};

async function revisionPayload(scope,assertFile) {
  await assertFile('read',scope.instruction);
  return (await projectedRolePayload(rolePayloadInputs(scope,scope.revisionInstruction))).payload;
}

const scienceRevisionBase = (scope,payload) => payload.prior_view ?? payload.prior_editor ??
  (scope.scienceRevision ? {run_id:scope.runId,role:scope.role,resolutions:[]} : undefined);

function scienceRevisionTargets(payload) {
  const visualIDs = new Set([
    ...(payload.original_page_results_repair?.scope ?? []).flatMap(row=>row.visual_ids),
    ...(payload.chart_registration?.visuals ?? []).map(row=>row.visual_id),
    payload.original_page_chart_repair?.scope?.visual_id,
  ].filter(Boolean));
  const targets = payload.chart_registration?.targets ?? [];
  return {
    resolutions:(payload.gaps ?? []).map(row=>row.id),
    visual_corrections:[...visualIDs],
    presentation_text_corrections:(payload.chart_registration?.presentation_text_targets ?? []).map(row=>[row.gap_id,row.address].join('#')),
    chart_link_decisions:targets.map(row=>[row.gap_id,row.visual_id,row.panel ?? 'figure'].join('#')),
    ...(payload.original_page_chart_repair ? {chart_knowledge:['whole-object']} : {}),
  };
}

function applyScienceRevision(draft,updates,payload) {
  const targets = scienceRevisionTargets(payload);
  const allowed = new Set();
  for (const [field,ids] of Object.entries(targets)) {
    for (const id of ids) allowed.add(JSON.stringify(field === 'chart_knowledge' ? [field] : [field,id]));
  }
  if (!Array.isArray(updates) || !updates.length) throw roleError('APA_ROLE_REVISION_FIELD_INVALID');
  const seen = new Set();
  const identity = {
    resolutions:row=>row.gap_id, visual_corrections:row=>row.visual_id,
    presentation_text_corrections:row=>[row.gap_id,row.address].join('#'),
    chart_link_decisions:row=>[row.gap_id,row.visual_id,row.panel ?? 'figure'].join('#'),
  };
  for (const {path,value,...extra} of updates) {
    const key = JSON.stringify(path);
    const [field,id] = Array.isArray(path) ? path : [];
    const validObject = value && typeof value === 'object' && !Array.isArray(value);
    if (!allowed.has(key) || seen.has(key) || Object.keys(extra).length || value !== null && !validObject
      || value !== null && identity[field] && identity[field](value)!==id) {
      throw Object.assign(roleError('APA_ROLE_REVISION_FIELD_INVALID','提交对象必须对应冻结的补核、图表或面板。'),{
        details:{field:id ? field+'['+id+']' : field ?? 'field_updates',actual:id,allowed_ids:targets[field] ?? Object.keys(targets)},
      });
    }
    seen.add(key);
    if (field === 'chart_knowledge') {
      if (value === null) delete draft[field];
      else draft[field]=structuredClone(value);
      continue;
    }
    const collection = draft[field] ?? [];
    const index = collection.findIndex(row=>identity[field](row)===id);
    if (value === null && index >= 0) collection.splice(index,1);
    if (value !== null && index >= 0) collection[index]=structuredClone(value);
    if (value !== null && index < 0) collection.push(structuredClone(value));
    if (field === 'resolutions' || collection.length) draft[field]=collection;
    else delete draft[field];
  }
}

async function revisionStatus(scope,args,assertFile) {
  const payload = await revisionPayload(scope,assertFile);
  if (scope.role === 'translation') {
    const path = normalizedPath(scope.runRoot,scope.task.progress_path);
    await assertFile('read',path);
    const manifest = JSON.parse(await readFile(path,'utf8'));
    return { revision_base: revisionFingerprint(manifest), remaining_ids: Object.fromEntries(
      [['sections','completed_sections'],['knowledge','completed_knowledge'],['presentation_text','completed_presentation_text']].map(([name,key])=>
        [name,(payload['remaining_'+name] ?? []).filter(id=>!Object.hasOwn(manifest[key] ?? {},id))])) };
  }
  const work = await revisionWork(scope,args.directory,scienceRevisionBase(scope,payload));
  return work ? {revision_base:work.version,...(scope.scienceRevision ? {science_revision_targets:scienceRevisionTargets(payload)} : {})}
    : {draft_required:true};
}

const bytesFingerprint = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const rolePathMissing = path => lstat(path).then(() => false, error => error.code === 'ENOENT');
function readIndexEntry({content_ref, ...target}, progress) {
  const key = JSON.stringify(target.id !== undefined ? ['material',target.id] :
    [target.review_receipt_fingerprint,target.issue_id,target.target_id]);
  const previous = progress?.[key];
  const page = previous?.content_fingerprint === content_ref.sha256 ? previous :
    {read_state:previous ? 'changed' : 'unread'};
  return {...target,content_fingerprint:content_ref.sha256,byte_length:content_ref.byte_length,...page};
}
const repairReceiptPath = scope => join(scope.runRoot,'control','repair-declarations',
  createHash('sha256').update(scope.actionID).digest('hex') + '.json');

async function existingRepairReceipt(scope) {
  const path = repairReceiptPath(scope);
  if (!await plainFile(path,{write:true})) throw roleError('APA_ROLE_PATH_DENIED');
  const bytes = await readFile(path,'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
  return bytes === undefined ? null : JSON.parse(bytes);
}

export async function assertCheckedRoleOutput(scope, bytes) {
  if (!scope.draftPath) return;
  const receipt = await existingRepairReceipt(scope);
  if (receipt?.format !== 'reading-repair-declarations-1.0' || receipt.action_id !== scope.actionID
    || receipt.task_id !== scope.task.task_id || receipt.artifact_fingerprint !== bytesFingerprint(bytes)) {
    throw roleError('APA_ROLE_OUTPUT_PRECHECK_REQUIRED','请用 check-output 对当前草稿完成检查。');
  }
  if (!await plainFile(scope.draftPath) || receipt.draft_fingerprint !== bytesFingerprint(await readFile(scope.draftPath))) {
    throw roleError('APA_ROLE_DRAFT_CHANGED','草稿在上次检查后已变化，需重新核对。');
  }
  if (scope.repairScopeAmendments?.length &&
      receipt.repair_scope_fingerprint !== bytesFingerprint(JSON.stringify(scope.repairScopeAmendments))) {
    throw roleError('APA_ROLE_REPAIR_SCOPE_CHANGED','本任务的范围已增补。请查看 describe-assignment 后重新提交当前草稿。');
  }
  await validateResultDraft(scope,parseRoleOutput(bytes.toString('utf8'),scope));
}

async function checkRoleOutput(scope, args, assertFile) {
  if (!scope.draftPath) throw roleError('APA_ROLE_OPERATION_DENIED');
  if (args.action_id !== undefined && args.action_id !== scope.actionID) throw roleError('APA_ROLE_ACTION_DENIED');
  if (args.path && !samePath(normalizedPath(args.directory,args.path),scope.draftPath)) throw roleError('APA_ROLE_PATH_DENIED');
  const edits = ['content','fragment','section_updates','field_updates'].filter(key=>args[key]!==undefined);
  if (edits.length) throw Object.assign(roleError('APA_ROLE_REVISION_FIELD_INVALID','先保存修改，再检查当前草稿。'),
    {details:{field:edits[0],conflicts:edits,example:{operation:'check-output'}}});
  if (!await plainFile(scope.draftPath)) {
    throw Object.assign(roleError('APA_ROLE_OUTPUT_MISSING', '已登记草稿尚未生成。'), {details:{
      field:'draft_path',path:scope.draftPath,next_operation:scope.structuredRevision ? 'submit-output' : 'write-output',
    }});
  }
  await assertFile('read',scope.draftPath);
  const before = await readFile(scope.draftPath);
  const value = parseRoleOutput(before.toString('utf8'),scope);
  const fingerprint = revisionFingerprint(value);
  if (args.base_fingerprint !== undefined && args.base_fingerprint !== fingerprint) {
    return textResult({status:'rejected',code:'APA_ROLE_REVISION_STALE',revision_base:fingerprint,field:'base_fingerprint'});
  }
  if (scope.revisionInstruction && scope.role !== 'translation') {
    const payload = await revisionPayload(scope,assertFile);
    const work = await revisionWork(scope,args.directory,scienceRevisionBase(scope,payload));
    if ((work?.history.size || scope.structuredRevision && work) && work.version !== fingerprint) {
      return textResult({status:'rejected',code:'APA_ROLE_NATIVE_DRAFT_CHANGED',revision_base:work.version,
        message:'草稿与最新定点提交不同。请调用 describe-assignment 核对版本和恢复说明。'});
    }
  }
  const declarations = args.repair_declarations ?? [];
  if (declarations.length && !scope.repairRequirements.length) throw roleError('APA_ROLE_REPAIR_DECLARATIONS_OUTSIDE_SCOPE');
  if (declarations.length && args.base_fingerprint === undefined) throw Object.assign(roleError('APA_ROLE_REVISION_STALE'),
    {details:{field:'base_fingerprint',revision_base:fingerprint}});
  const previous = await existingRepairReceipt(scope);
  const draftFingerprint = bytesFingerprint(before);
  let currentDeclarations = args.repair_declarations ?? (previous?.draft_fingerprint === draftFingerprint ? previous.declarations ?? [] : []);
  const validator = join(scope.codeRoot,'scripts','v3','reading-first-runtime.mjs');
  const check = fileURLToPath(new URL('./writer-application-check.mjs',import.meta.url));
  const checked = await runJson(scope.nodePath,[check,'--verify-output',validator],{
    runRoot:scope.runRoot,instruction:scope.instructionRef,view:value,role:scope.role,task:scope.task,runId:args.runId,declarations:currentDeclarations,
    ...amendmentInput(scope),
    ...(supportsStrictRevision(scope.revisionProfile) ? {infer_declarations:true} : {}),
  },scope.runRoot);
  if (checked.code) return textResult({status:'rejected',...checked,revision_base:fingerprint});
  currentDeclarations = checked.declarations ?? currentDeclarations;
  await checkTranslationLocks(scope, before.toString('utf8'));
  await validateResultDraft(scope,value);
  const outputFingerprint = bytesFingerprint(JSON.stringify(value));
  const receipt = {format:'reading-repair-declarations-1.0',action_id:scope.actionID,task_id:scope.task.task_id,
    artifact_fingerprint:outputFingerprint,draft_fingerprint:draftFingerprint,declarations:currentDeclarations,
    ...(scope.repairScopeAmendments?.length
      ? {repair_scope_fingerprint:bytesFingerprint(JSON.stringify(scope.repairScopeAmendments))} : {})};
  if (!await plainFile(scope.nativePath,{write:true}) || !before.equals(await readFile(scope.draftPath))) throw roleError('APA_ROLE_DRAFT_CHANGED');
  if (!isDeepStrictEqual(previous,receipt)) {
    const path = repairReceiptPath(scope);
    await mkdir(dirname(path),{recursive:true});
    await materializeRevision({nativePath:path},receipt);
  }
  const output = await readFile(scope.nativePath).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!output || bytesFingerprint(output) !== outputFingerprint) await materializeRevision(scope,value);
  return textResult({status:'ready-for-collection',path:scope.nativePath,result_fingerprint:outputFingerprint,
    revision_base:fingerprint,declarations:currentDeclarations.length,
    ...(checked.baseline_fingerprint ? {baseline_fingerprint:checked.baseline_fingerprint} : {})});
}

// Native write has no compare-and-set argument. Once the role confirms a
// version, only a versioned submission can advance it.
export async function checkNativeRevision(scope,directory,content,{collect=false}={}) {
  if (!scope.revisionInstruction || scope.translationFinalization || scope.role==='translation') return;
  const {payload} = await projectedRolePayload(rolePayloadInputs(scope,scope.revisionInstruction));
  const work = await revisionWork(scope,directory,payload.prior_view ?? payload.prior_editor);
  if (!work || !work.history.size && (collect || scope.draftPath || !payload.prior_editor && !payload.prior_view)) return;
  const value = parseRoleOutput(content);
  if (work.history.size && revisionFingerprint(value)!==work.version) throw roleError('APA_ROLE_NATIVE_DRAFT_CHANGED','请使用最新确认版本及 submit-output 修改目标字段。');
  if (collect || work.history.size) return;
  const validator = join(scope.codeRoot,'scripts','v3','reading-first-runtime.mjs');
  const check = fileURLToPath(new URL('./writer-application-check.mjs',import.meta.url));
  const checked = await runJson(scope.nodePath,[check,'--verify-revision',validator],{runRoot:scope.runRoot,instruction:scope.revisionInstruction,view:value,...amendmentInput(scope)},scope.runRoot);
  if (checked.code) throw roleError(checked.code,JSON.stringify(checked));
}

const translationFragmentRunner = `
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const {validator,...options} = JSON.parse(readFileSync(0,'utf8'));
const {submitTranslationFragment} = await import(pathToFileURL(validator));
try { const p=submitTranslationFragment(options); process.stdout.write(JSON.stringify({status:'saved',result_fingerprint:p.progress_fingerprint,
remaining_sections:p.remaining_sections,remaining_knowledge:p.remaining_knowledge,remaining_presentation_text:p.remaining_presentation_text})); }
catch(error) { process.stdout.write(JSON.stringify({status:'rejected',code:error.code ?? error.message,...error.details,collection:options.fragment?.collection,id:options.fragment?.id})); }`;

async function submitVersionedRevision(scope,args,assertFile) {
  const payload = await revisionPayload(scope,assertFile);
  if (args.action_id !== undefined && args.action_id !== scope.actionID) throw roleError('APA_ROLE_ACTION_DENIED');
  const target = scope.draftPath ?? scope.nativePath;
  if (args.path && !samePath(normalizedPath(args.directory,args.path),target)) throw roleError('APA_ROLE_PATH_DENIED');
  const changes = ['content','section_updates','field_updates','fragment'].filter(key=>args[key]!==undefined);
  const recover = args.completion_fingerprint !== undefined;
  if (scope.structuredRevision && (recover || args.content !== undefined)) {
    throw Object.assign(roleError('APA_ROLE_REVISION_FIELD_INVALID','修订需按已登记目标分次提交。'), {
      details:{field:recover ? 'completion_fingerprint' : 'content',
        allowed:scope.role === 'translation' ? ['fragment'] : scope.writerRevision ? ['section_updates','field_updates'] : ['field_updates']},
    });
  }
  if (recover && (scope.role !== 'reading-editor' || !scope.draftPath || changes.length || args.repair_declarations !== undefined)) {
    throw roleError('APA_ROLE_REVISION_FIELD_INVALID','恢复 Editor 草稿只传 base_fingerprint 和 completion_fingerprint。');
  }
  if (scope.draftPath && args.repair_declarations !== undefined) {
    if (changes.length) throw Object.assign(roleError('APA_ROLE_REVISION_FIELD_INVALID','先提交改动，再使用当前版本登记修复声明。'),
      {details:{field:'repair_declarations',conflicts:changes}});
    return checkRoleOutput(scope,args,assertFile);
  }
  if (scope.role === 'translation') {
    if (scope.translationFinalization || !payload.reuse_fingerprint) throw roleError('APA_ROLE_OPERATION_DENIED');
    if (changes.some(key=>key!=='fragment')) throw roleError('APA_ROLE_REVISION_FIELD_INVALID','翻译片段仅使用 fragment 参数。');
    for (const path of [target, normalizedPath(scope.runRoot,scope.task.progress_path)]) {
      if (!await plainFile(path,{write:true})) throw roleError('APA_ROLE_PATH_DENIED');
      await assertFile('edit',path);
    }
    const validator = join(scope.codeRoot,'scripts','v3','reading-translation-progress.mjs');
    return textResult(await runJson(scope.nodePath,['--input-type=module','--eval',translationFragmentRunner],
      {validator,input:payload,artifactRoot:scope.runRoot,task:scope.draftPath?{...scope.task,native_path:relative(scope.runRoot,target)}:scope.task,
        runId:args.runId,fragment:args.fragment,base_fingerprint:args.base_fingerprint},scope.runRoot));
  }
  const work = await revisionWork(scope,args.directory,scienceRevisionBase(scope,payload));
  if (!work) throw roleError('APA_ROLE_EDITOR_DRAFT_REQUIRED');
  const request = revisionFingerprint(recover
    ? [scope.actionID,args.base_fingerprint,'recover-editor-draft',args.completion_fingerprint]
    : [scope.actionID,args.base_fingerprint,args.content,args.section_updates,args.field_updates]);
  const native = await nativeRevisionFingerprint(scope);
  const previous = work.history.get(request);
  if (previous) {
    if (previous.result_fingerprint === work.version && native !== work.version) {
      if (native !== null && native !== previous.base_fingerprint && native !== previous.completion_fingerprint) return textResult({status:'rejected',code:'APA_ROLE_NATIVE_DRAFT_CHANGED',revision_base:work.version});
      await assertFile('edit',target);
      await materializeRevision({nativePath:target},work.value);
    }
    return textResult(previous);
  }
  if (args.base_fingerprint !== work.version) return textResult({status:'rejected',code:'APA_ROLE_REVISION_STALE',revision_base:work.version,
    ...(scope.structuredRevision ? {field:'base_fingerprint',actual:args.base_fingerprint,expected:work.version,
      next_operation:'describe-assignment',latest_diff:[...work.history.values()].at(-1)?.changed_fields ?? [],
      ...(scope.writerRevision ? {read_section_ids:allowedWriterSections(payload)} : {}),
      ...(native ? {draft_path:target} : {})} : {})});
  if (recover) {
    if (!work.history.size || !native || native === work.version || native !== args.completion_fingerprint) {
      return textResult({status:'rejected',code:'APA_ROLE_NATIVE_DRAFT_CHANGED',revision_base:work.version});
    }
    await assertFile('read',target);
    const content = await readFile(target,'utf8');
    if (revisionFingerprint(parseRoleOutput(content,scope)) !== native) throw roleError('APA_ROLE_NATIVE_DRAFT_CHANGED');
    args = {...args,content};
    changes.push('content');
  } else if ((work.history.size || scienceRevisionBase(scope,payload) === undefined) && native !== work.version) return textResult({status:'rejected',code:'APA_ROLE_NATIVE_DRAFT_CHANGED',revision_base:work.version});
  let value = structuredClone(work.value);
  if (changes.length!==1 || changes[0]==='fragment') throw Object.assign(roleError('APA_ROLE_REVISION_FIELD_INVALID','选择一个提交字段。'), {
    details:{field:'submit-output',conflicts:changes,allowed:['content','section_updates','field_updates'],
      example:scope.writerRevision ? {base_fingerprint:work.version,section_updates:[{section_id:allowedWriterSections(payload)[0] ?? '<目标 ID>',paragraphs:['<修订正文>']}]} : undefined}});
  if (args.content !== undefined) value=parseRoleOutput(args.content);
  if (args.section_updates !== undefined) {
    if (!scope.writerRevision) throw roleError('APA_ROLE_OPERATION_DENIED');
    applyWriterSectionUpdates(value,args.section_updates,scope.boundedWriter ? allowedWriterSections(payload) : undefined,
      scope.structuredRevision ? payload : undefined);
  }
  if (args.field_updates !== undefined) {
    if (scope.structuredRevision && scope.writerRevision && args.field_updates.some(row=>row?.path?.[0] === 'enrichment_consumption')) {
      throw Object.assign(roleError('APA_ROLE_WRITER_UPDATES_INVALID', writerGapInstructions),{
        details:{field:'enrichment_consumption',next_operation:'submit-output',allowed:['section_updates']},
      });
    }
    if (scope.scienceRevision) applyScienceRevision(value,args.field_updates,payload);
    else applyFieldUpdates(value,args.field_updates);
    if (scope.structuredRevision && scope.writerRevision) syncWriterGapHeadings(work.value,value,allowedWriterSections(payload));
  }
  if (scope.role==='reading-editor') value.views_fingerprint=payload.views_fingerprint;
  const validator = join(scope.codeRoot,'scripts','v3','reading-first-runtime.mjs');
  const check = fileURLToPath(new URL('./writer-application-check.mjs', import.meta.url));
  const checked = scope.scienceRevision ? {} : await runJson(scope.nodePath,[check,'--verify-revision',validator],
    {runRoot:scope.runRoot,instruction:scope.revisionInstruction,view:value,partial:true,...amendmentInput(scope)},scope.runRoot);
  const pendingDependency = scope.draftPath && (checked.code === 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID'
    || checked.code === 'READING_FIRST_VIEW_LAYOUT_INVALID' || checked.code?.startsWith('READING_FIRST_EDITOR_'));
  if (checked.code && !pendingDependency) {
    const gapConflict = scope.writerRevision && checked.fields?.some(field=>typeof field==='string' && field.startsWith('enrichment_consumption'));
    return textResult({status:'rejected',...checked,revision_base:work.version,
      ...(gapConflict ? {instructions:writerGapInstructions} : {})});
  }
  const receipt = {status:scope.draftPath || checked.pending_gap_ids ? 'saved' : 'ready-for-collection',run_id:args.runId,action_id:scope.actionID,
    base_fingerprint:work.version,result_fingerprint:revisionFingerprint(value),
    ...(recover ? {completion_fingerprint:native} : {}),
    changed_fields:args.field_updates?.map(row=>row.path) ?? checked.changed_fields,
    ...(checked.pending_gap_ids ? {pending_gap_ids:checked.pending_gap_ids} : {}),
    ...(pendingDependency ? {pending_dependencies:[checked]} : {}),
    pending_review_issues:(payload.review_issue_refs ?? []).map(({issue_id,review_receipt_fingerprint})=>({issue_id,review_receipt_fingerprint})),
    input_bytes:Buffer.byteLength(JSON.stringify(args.field_updates ?? args.section_updates ?? args.content)),
    output_bytes:Buffer.byteLength(JSON.stringify(value))};
  if (recover && await nativeRevisionFingerprint(scope) !== native) throw roleError('APA_ROLE_NATIVE_DRAFT_CHANGED');
  await persistRevision(work,scope,request,value,receipt,assertFile);
  return textResult(receipt);
}

function writerIssues({ issues, language }) {
  return issues.filter(issue => issue.severity === 'material' && issue.repair_scope?.status === 'located'
    && (!issue.affected_languages?.length || issue.affected_languages.includes(language)));
}

export function writerKnowledgeOrigins(payload) {
  const origins = new Map();
  const add = (id, origin) => origins.set(id,[...(origins.get(id) ?? []),origin]);
  for (const id of new Set(payload.writer_repair_scope.knowledge_ids ?? [])) add(id,{kind:'direct-assignment'});
  const applicable = writerIssues(payload);
  const refs = writerIssues({...payload,issues:payload.review_issue_refs ?? []});
  for (const ref of refs) {
    const {issue_id,review_receipt_fingerprint,review_round} = ref;
    for (const id of new Set(ref.repair_scope.knowledge_ids ?? [])) {
      if (!applicable.some(row => row.detail === ref.detail && row.repair_owner === ref.repair_owner &&
          row.repair_scope.knowledge_ids?.includes(id))) continue;
      const requirements = (payload.repair_requirements ?? []).filter(row =>
        row.issue_id === issue_id && row.review_receipt_fingerprint === review_receipt_fingerprint &&
        row.target?.kind === 'knowledge' && row.target.id === id &&
        (!row.target.language || row.target.language === payload.language));
      add(id,{kind:'material-issue',issue_id,review_receipt_fingerprint,review_round,
        requirement_ids:[...new Set(requirements.map(row=>row.requirement_id))]});
    }
  }
  for (const issue of applicable) {
    for (const id of new Set(issue.repair_scope.knowledge_ids ?? [])) {
      if (refs.some(ref=>ref.detail===issue.detail && ref.repair_owner===issue.repair_owner &&
          ref.repair_scope.knowledge_ids?.includes(id))) continue;
      add(id,{kind:'material-issue',issue_index:payload.issues.indexOf(issue),repair_owner:issue.repair_owner,
        receipt_reference:'unavailable',requirement_ids:[]});
    }
  }
  return [...origins].map(([id,sources])=>({id,sources}));
}

export function writerAssignedKnowledgeIds(payload) {
  return [...new Set([...(payload.writer_repair_scope.knowledge_ids ?? []),
    ...writerIssues(payload).flatMap(issue => issue.repair_scope.knowledge_ids ?? [])])];
}

function allowedWriterSections(payload) {
  return [...new Set(writerIssues(payload).flatMap(issue=>issue.repair_scope.section_ids))];
}

function syncWriterGapHeadings(before, after, allowed) {
  const sections = new Map();
  for (const section of before.sections) {
    if (sections.has(section.heading)) sections.set(section.heading,null);
    else sections.set(section.heading,section.id);
  }
  for (const row of after.enrichment_consumption ?? []) {
    const id = sections.get(row.section_heading);
    if (!id || !allowed.includes(id)) continue;
    const current = after.sections.find(section=>section.id===id);
    if (current) row.section_heading = current.heading;
  }
}

function applyWriterSectionUpdates(view, updates, allowed, payload) {
  if (!Array.isArray(updates) || !updates.length) throw roleError('APA_ROLE_WRITER_UPDATES_INVALID');
  const before = payload && structuredClone(view);
  const edited = new Set(), consumed = new Map((view.enrichment_consumption ?? []).map(row => [row.gap_id, row]));
  const addedGaps = new Set();
  for (const [index, update] of updates.entries()) {
    const { section_id, heading, paragraphs, gap_ids = [] } = update ?? {};
    if (allowed && (!allowed.includes(section_id) || Object.keys(update).some(key => !['section_id','heading','paragraphs','gap_ids'].includes(key)))) {
      throw Object.assign(roleError('APA_ROLE_WRITER_UPDATES_INVALID'),{details:{field:`section_updates[${index}]`,allowed_ids:allowed,
        allowed:['section_id','heading','paragraphs','gap_ids']}});
    }
    const section = view.sections.find(row => row.id === section_id);
    if (!section || edited.has(section_id) || !Array.isArray(gap_ids) || paragraphs === undefined && heading === undefined && !gap_ids.length) {
      throw roleError('APA_ROLE_WRITER_UPDATES_INVALID');
    }
    edited.add(section_id);
    if (heading !== undefined) section.heading = heading;
    if (paragraphs !== undefined) section.paragraphs = paragraphs;
    if (!payload) {
      for (const gap_id of gap_ids) {
        if (addedGaps.has(gap_id)) throw roleError('APA_ROLE_WRITER_UPDATES_INVALID');
        addedGaps.add(gap_id);
        consumed.set(gap_id, { ...consumed.get(gap_id), gap_id, section_heading: section.heading });
      }
    }
  }
  if (payload) {
    syncWriterGapHeadings(before,view,allowed);
    const permitted = new Set([...payload.writer_repair_scope.enrichment_gap_ids ?? [],
      ...writerIssues(payload).map(issue=>issue.scientific_gap?.id).filter(Boolean)]);
    const aliases = new Map((payload.enrichment_context?.gap_aliases ?? []).map(({alias,canonical})=>[alias,canonical]));
    for (const gap of permitted) if (aliases.has(gap)) permitted.add(aliases.get(gap));
    for (const {section_id,gap_ids = []} of updates) {
      for (const id of gap_ids) {
        const gap_id = aliases.get(id) ?? id;
        const answer = payload.enrichment_context?.resolutions?.find(row=>row.gap_id===gap_id && row.status==='recovered');
        const section = view.sections.find(row=>row.id===section_id);
        const old = before.enrichment_consumption?.find(row=>row.gap_id===gap_id);
        const origins = old ? before.sections.filter(row=>row.heading===old.section_heading) : [];
        const fail = (message, extra = {}) => {
          throw Object.assign(roleError('APA_ROLE_WRITER_UPDATES_INVALID',message),{details:{
            field:'enrichment_consumption['+gap_id+'].section_heading',gap_id,requested_section_id:section_id,
            actual:old?.section_heading,allowed_ids:allowed,...extra,
          }});
        };
        if (addedGaps.has(gap_id) || !permitted.has(gap_id) || !answer) fail('补核登记须属于当前已恢复且获准的目标，每项登记一次。');
        const targets = (answer.target_sections ?? []).flatMap(target=>{
          const idMatch = view.sections.find(row=>row.id===target);
          return idMatch ? [idMatch.id] : view.sections.filter(row=>row.heading===target).map(row=>row.id);
        });
        if (!targets.includes(section_id) || !section.paragraphs.some(paragraph=>typeof paragraph === 'string' && paragraph.trim())) {
          fail('请选择获准且已写入正文的承载小节。',{allowed_ids:targets.filter(id=>allowed.includes(id))});
        }
        if (old && (origins.length !== 1 || !allowed.includes(origins[0].id))) {
          fail('已有登记留在原位置，需由负责原小节的 Writer 按原范围处理。',{
            previous_section_ids:origins.map(row=>row.id),next_owner:'writer',
          });
        }
        addedGaps.add(gap_id);
        consumed.set(gap_id,{...consumed.get(gap_id),gap_id,section_heading:section.heading});
      }
    }
  }
  if (addedGaps.size) view.enrichment_consumption = [...consumed.values()];
  return view;
}

export async function runRoleTool(scope, operation, args, assertFile) {
  if (['search-knowledge','read-knowledge','compare-knowledge'].includes(operation)) {
    return textResult(await runKnowledgeRoleTool(scope,operation,args,assertFile));
  }
  if (operation === 'check-output') return checkRoleOutput(scope,args,assertFile);
  if (scope.structuredRevision && operation === 'write-output') {
    throw Object.assign(roleError('APA_ROLE_STRUCTURED_REVISION_REQUIRED','请在当前任务内用 submit-output 更新获准目标。'),
      {details:{field:'operation',next_operation:'submit-output'}});
  }
  if (scope.draftPath && operation === 'submit-output' && !scope.revisionInstruction) {
    if (args.content !== undefined || args.section_updates !== undefined || args.field_updates !== undefined || args.fragment !== undefined) {
      throw roleError('APA_ROLE_REVISION_FIELD_INVALID','先用 write-output 保存草稿，然后用 submit-output 登记当前版本的修复声明。');
    }
    return checkRoleOutput(scope,args,assertFile);
  }
  if (operation === 'write-output' && (args.field_updates !== undefined || args.section_updates !== undefined)) {
    if (!(scope.role === 'integration' && scope.integrationManifest || scope.writerLayout) || args.content !== undefined || args.section_updates !== undefined) {
      throw roleError('APA_ROLE_REVISION_FIELD_INVALID', 'write-output 的字段修改仅支持整合与原文 Writer 初稿的 field_updates。定点修订请用 submit-output。');
    }
    const expected = scope.draftPath ?? scope.nativePath;
    const output = normalizedPath(args.directory, args.path);
    if (!samePath(output, expected) || !await authorizeRolePath(args.directory, scope, output)) throw roleError('APA_ROLE_PATH_DENIED');
    await assertFile('read', output);
    const before = await readFile(output);
    const draft = parseRoleOutput(before.toString('utf8'));
    if (scope.writerLayout?.knowledge_content.length && draft.knowledge_content === undefined
      && args.field_updates.some(row => row.path?.[0] === 'knowledge_content')) draft.knowledge_content = [];
    applyFieldUpdates(draft, args.field_updates);
    await replaceRoleOutput({...scope,nativePath:expected}, args, assertFile, before, draft, 'draft-fields');
    return textResult({ status: 'updated', path: output, changed_fields: args.field_updates.map(row => row.path) });
  }
  const handled = await handleResultModuleTool({scope,args,operation,runJson,assertFile});
  if (handled) return handled;
  const localized = scope.revisionInstruction && !scope.translationFinalization;
  if (localized && operation === 'submit-output') return submitVersionedRevision(scope,args,assertFile);
  if (operation === 'describe-assignment') {
    const start = args.offset ?? 1;
    if (!Number.isSafeInteger(start) || start < 1) throw roleError('APA_ROLE_OFFSET_INVALID');
    const paths = [...new Set(scope.reads)];
    const readable = paths.slice(start - 1, start + 18);
    const currentRevision = supportsStrictRevision(scope.revisionProfile);
    const materialStart = args.material_offset ?? 1;
    if (!Number.isSafeInteger(materialStart) || materialStart < 1) throw roleError('APA_ROLE_OFFSET_INVALID');
    const evidenceRevision = supportsEvidenceRevision(scope.revisionProfile);
    const checklistStart = args.checklist_offset ?? 1;
    if (!Number.isSafeInteger(checklistStart) || checklistStart < 1) throw roleError('APA_ROLE_OFFSET_INVALID');
    const checklist = scope.reviewChecklist ?? [];
    const checklistPage = checklist.slice(checklistStart-1,checklistStart+3);
    const materialIndex = [...(scope.reviewMaterials ?? []), ...(scope.reviewReadTargets ?? [])];
    const materialPage = materialIndex.slice(materialStart - 1, materialStart + (evidenceRevision ? 7 : 19));
    const listPaths = currentRevision ? await Promise.all(readable.map(async path => ({
      path, state: await plainFile(path) ? scope.acceptedReads?.some(ref=>samePath(path,ref)) ? 'accepted' : 'readable'
        : await rolePathMissing(path) ? 'not_generated' : 'unavailable',
    }))) : [];
    const writer = scope.writerRevision && await writerRevisionPayload(scope, assertFile);
    const origins = writer && evidenceRevision ? writerKnowledgeOrigins(writer) : [];
    if (writer && args.knowledge_id !== undefined) {
      if (!evidenceRevision || !writerAssignedKnowledgeIds(writer).includes(args.knowledge_id)) throw roleError('APA_ROLE_WRITER_KNOWLEDGE_DENIED');
      return textResult({role:scope.role,task_id:scope.task.task_id,knowledge_id:args.knowledge_id,
        sources:origins.find(row=>row.id===args.knowledge_id)?.sources ?? [], language:writer.language});
    }
    return textResult({
      role: scope.role, task_id: scope.task.task_id, instruction_path: scope.instruction,
      output_path: scope.draftPath ?? scope.nativePath, ...(scope.draftPath ? {draft_path:scope.draftPath,accepted_path:scope.nativePath} : {}),
      writable_paths: scope.translationFinalization || scope.structuredRevision ? [] : scope.writes, reference_documents: scope.referenceDocuments ?? [],
      ...(currentRevision ? {path_states:listPaths, ...(scope.draftPath ? {output_states:[
        {path:scope.draftPath,state:await plainFile(scope.draftPath) ? 'draft' : 'not_generated',
          submit_with:scope.structuredRevision ? 'submit-output' : 'write-output',read_with:'read-assignment'},
        {path:scope.nativePath,state:await plainFile(scope.nativePath) ? 'pending_collection' : 'submission_only'}]} : {})} : {}),
      instructions: roleInstructions(scope),
      ...(scope.writerLayout ? { writer_layout: scope.writerLayout,
        writer_instructions: '沿用目录的小节 id 和 module_id，保留结果模块与导图引用的小节。knowledge_content 为数组，逐个覆盖所列知识 ID，应用小节同步正文链接或 placements.knowledge。已有初稿用 write-output 传 path 和 field_updates 修改指定字段，按 changed_fields 核对。' } : {}),
      ...(localized ? await revisionStatus(scope,args,assertFile) : {}),
      ...(scope.draftPath && await plainFile(scope.draftPath) ? {completion_fingerprint:await nativeRevisionFingerprint(scope)} : {}),
      ...(scope.repairRequirements?.length ? {repair_requirements:scope.repairRequirements} : {}),
      ...(scope.reviewReadTargets?.length && !currentRevision ? {review_read_targets:scope.reviewReadTargets.map(({content_ref,...target})=>target),
        review_read_instructions:'read-assignment 传 review_receipt_fingerprint、issue_id、target_id 和 reason，可按回执续页。'} : {}),
      ...(currentRevision && scope.role === 'independent-verifier' ? {
        review_materials:materialPage.filter(row=>row.id !== undefined).map(row=>readIndexEntry(row,scope.readProgress)),
        review_read_targets:materialPage.filter(row=>row.target_id !== undefined).map(row=>readIndexEntry(row,scope.readProgress)),
        review_material_count:materialIndex.length,
        next_material_offset:materialStart - 1 + materialPage.length < materialIndex.length ? materialStart + materialPage.length : null,
        review_read_instructions:'read-assignment 传 material_id 或 review_receipt_fingerprint、issue_id、target_id，注明 reason。续页沿用回执的 content_fingerprint、next 和 next_column。',
      } : {}),
      ...(evidenceRevision && scope.role==='independent-verifier' ? {
        review_checklist:checklistPage, review_checklist_count:checklist.length,
        next_checklist_offset:checklistStart-1+checklistPage.length<checklist.length ? checklistStart+checklistPage.length : null,
        review_sources:scope.reviewSources, baseline_fingerprint:scope.evidenceBaseline,
      } : {}),
      ...(scope.knowledgeCatalog ? {knowledge_catalog:scope.knowledgeCatalog} : {}),
      readable_paths: readable, next: start - 1 + readable.length < paths.length ? start + readable.length : null,
      ...(scope.integrationManifest ? { visual_handoff_instructions: '写完草稿后调用 sync-visual-handoff，从已验收的 Results 清单按 id 和 path 同步每张图的 source_id、locator 及清单引用。导图节点和步骤连线的 label 使用原文语言对象，工具按冻结语言补齐纯字符串的语言键。修改整合草稿的已有字段时，用 write-output 传 output_path 对应的 path 和 field_updates，核对 changed_fields。' } : {}),
      ...(scope.translationLinkRepair ? { translation_link_repair: { ...scope.translationLinkRepair.rejection,
        instructions: '读取原译稿指定段落。调用 restore-translation-link，content 填该段唯一出现的原有展示词。完成后交回主会话验收。' } } : {}),
      ...(scope.translationEnrichmentRepair ? { translation_enrichment_repair: scope.translationEnrichmentRepair.rejection } : {}),
      ...(writer ? { writer_revision: {
        issues: writerIssues(writer),
        enrichment_resolutions: writer.enrichment_context?.resolutions ?? [],
        knowledge_ids: writerAssignedKnowledgeIds(writer),
        ...(evidenceRevision ? {
          knowledge_target_origins:Object.fromEntries(origins.slice(0,8).map(({id,sources})=>[id,sources])),
          knowledge_origin_count:origins.length,
          knowledge_origin_lookup:'describe-assignment 传 knowledge_id 核对一个 ID 的全部归属。',
        } : {}),
      }, writer_revision_instructions: localized ? '用 read-assignment 读取最新确认的小节。先传 revision_base 作为 base_fingerprint，再用 section_updates 或 field_updates 提交，后续使用 result_fingerprint。' : '用 read-assignment 和 section_id 读取该小节的冻结基线。只修改小节时，用 submit-output 的 section_updates 提交改动，每项含 section_id、改后的 heading 或 paragraphs。引用补核结论时，在实际承载结论的小节填写 gap_ids。引擎沿用基线的其他字段。需要调整知识内容或展示位置时，提交完整 JSON。通过后交回主会话验收。' } : {}),
      ...(scope.readTrees?.length ? { readable_trees: scope.readTrees } : {}),
      ...(scope.writeTrees?.length ? { writable_trees: scope.writeTrees } : {}),
      ...(scope.resultRoot ? { render_output_dir: scope.resultRoot,
        render_instructions: '用 render-regions，source 取下方登记的 id。regions 每项填 id、path（仅 PNG 文件名）、page（原 PDF 页码，从 1 起）、bbox（四个 PDF 点坐标）。用 write-output 将回执的 resource 条目写入指定清单，格式为 {"version":"reading-resources-1.0","resources":[…]}。已有清单只传清单 path 可补齐缺失版本。将返回的 resource_manifest 纳入 Results JSON。已有完整模块稿仅更新清单引用时，用 assemble-results 传当前 base_revision 和仅含 resource_manifest 的 JSON 对象字符串。' } : {}),
      ...(scope.scopeRecovery === 'original_only' ? { scope_recovery: scope.scopeRecovery,
        message: '无法根据原登记动作核验更新后的材料范围。本子会话仅可使用原已登记的文件和操作。' } : {}),
      sources: scope.sources.map(({ id, page, pages }) => ({ id, ...(pages ? { pages } : page === undefined ? {} : { page }) })),
    });
  }

  if (operation === 'read-assignment' && args.knowledge_id !== undefined) {
    if (!scope.writerRevision || !supportsEvidenceRevision(scope.revisionProfile) ||
        ['path','section_id','target_id','material_id'].some(key=>args[key]!==undefined)) {
      throw roleError('APA_ROLE_WRITER_KNOWLEDGE_DENIED');
    }
    const writer = await writerRevisionPayload(scope,assertFile);
    if (!writerAssignedKnowledgeIds(writer).includes(args.knowledge_id)) throw roleError('APA_ROLE_WRITER_KNOWLEDGE_DENIED');
    const work = await revisionWork(scope,args.directory,writer.prior_view);
    const row = (work?.value ?? writer.prior_view)?.knowledge_content?.find(item=>item.id===args.knowledge_id);
    const bytes = Buffer.from(JSON.stringify(row ?? null,null,2));
    const fingerprint = bytesFingerprint(bytes);
    if ((args.offset > 1 || args.column > 1 || args.content_fingerprint !== undefined) && args.content_fingerprint !== fingerprint) {
      throw Object.assign(roleError('APA_ROLE_REVISION_STALE'),{details:{field:'content_fingerprint',expected:fingerprint}});
    }
    return readTextWindow(args.knowledge_id,bytes,args,{knowledge_id:args.knowledge_id,
      content_fingerprint:fingerprint,...(work ? {revision_base:work.version} : {})});
  }

  if (operation === 'submit-output') {
    if (!scope.writerRevision) throw roleError('APA_ROLE_OPERATION_DENIED');
    const path = normalizedPath(args.directory, args.path ?? scope.nativePath);
    if (!samePath(path, scope.nativePath) || !await authorizeRolePath(args.directory, scope, path, { write: true })) {
      throw roleError('APA_ROLE_PATH_DENIED', '请提交本任务指定路径的修订稿。');
    }
    const validator = scope.codeRoot && join(scope.codeRoot, 'scripts', 'v3', 'reading-first-runtime.mjs');
    if (!await plainFile(validator)) throw roleError('APA_ROLE_RUNTIME_UNAVAILABLE');
    let content = args.content;
    if (args.section_updates !== undefined) {
      if (content !== undefined) throw roleError('APA_ROLE_WRITER_UPDATES_INVALID');
      const { prior_view } = await writerRevisionPayload(scope, assertFile);
      content = JSON.stringify(applyWriterSectionUpdates(prior_view, args.section_updates));
    }
    if (content === undefined) {
      if (!await authorizeRolePath(args.directory, scope, path)) throw roleError('APA_ROLE_PATH_DENIED', '指定输出路径尚无可读取的草稿。');
      await assertFile('read', path);
      content = await readFile(path, 'utf8');
    }
    const view = parseRoleOutput(content);
    const check = fileURLToPath(new URL('./writer-application-check.mjs', import.meta.url));
    const validated = await runJson(scope.nodePath, [check, '--verify-revision', validator],
      { runRoot: scope.runRoot, instruction: scope.writerRevision, view }, scope.runRoot);
    if (validated.code) return textResult({ status: 'rejected', ...validated });
    if (args.content !== undefined || args.section_updates !== undefined) {
      await runRoleTool(scope, 'write-output', { directory: args.directory, runId: args.runId, content, path }, assertFile);
    }
    return textResult({ status: 'ready-for-collection', path, changed_fields: validated.changed_fields });
  }

  if (operation === 'read-assignment' && args.section_id !== undefined) {
    if (args.path !== undefined || args.target_id !== undefined || args.material_id !== undefined) throw Object.assign(roleError('APA_ROLE_WRITER_SECTION_DENIED','只传一种材料定位。'),
      {details:{field:'section_id',conflicts:['path','target_id','material_id'].filter(key=>args[key]!==undefined)}});
    const payload = await writerRevisionPayload(scope, assertFile);
    const working = localized ? (await revisionWork(scope,args.directory,payload.prior_view)).value : payload.prior_view;
    const section = working.sections.find(row => row.id === args.section_id);
    const allowed = allowedWriterSections(payload);
    if (scope.boundedWriter && !supportsStrictRevision(scope.revisionProfile) && (!section || !allowed.includes(section.id))) {
      throw Object.assign(roleError(section ? 'APA_ROLE_WRITER_SECTION_OUT_OF_SCOPE' : 'APA_ROLE_WRITER_SECTION_UNKNOWN'), {
        details:{field:'section_id',allowed_ids:allowed,example:{operation:'read-assignment',section_id:allowed[0] ?? '<目标 ID>'}},
      });
    }
    if (!section || !supportsStrictRevision(scope.revisionProfile) && !allowed.includes(section.id)) {
      throw roleError('APA_ROLE_WRITER_SECTION_DENIED');
    }
    return readTextWindow(scope.instruction, Buffer.from(JSON.stringify(section, null, 2)), args);
  }

  if (operation === 'read-assignment' && (args.target_id !== undefined || args.material_id !== undefined)) {
    const material = args.material_id !== undefined;
    const conflictingField = ['path', ...(material ? ['target_id','issue_id','review_receipt_fingerprint'] : [])].find(key=>args[key] !== undefined);
    if (conflictingField || typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 512) {
      throw Object.assign(roleError('APA_ROLE_REVIEW_READ_INPUT_INVALID'),{details:{field:conflictingField ?? 'reason'}});
    }
    const target = material ? scope.reviewMaterials?.find(row=>row.id===args.material_id) :
      scope.reviewReadTargets?.find(row=>row.target_id===args.target_id
      && row.issue_id===args.issue_id && row.review_receipt_fingerprint===args.review_receipt_fingerprint);
    if (!target) throw Object.assign(roleError('APA_ROLE_REVIEW_READ_TARGET_DENIED'),{
      details:{field:material ? 'material_id' : 'target_id',next_operation:'describe-assignment',
        ...(!material ? {allowed_ids:(scope.reviewReadTargets ?? []).filter(row=>row.issue_id===args.issue_id
          && row.review_receipt_fingerprint===args.review_receipt_fingerprint).map(row=>row.target_id)} : {})},
    });
    const { content_ref:ref } = target;
    const object = material ? {material_id:target.id} : {target_id:target.target_id,issue_id:target.issue_id};
    const changed = () => Object.assign(roleError('APA_ROLE_REVIEW_READ_TARGET_CHANGED'),{details:{...object,
      content_fingerprint:ref.sha256,next_operation:'describe-assignment'}});
    const path = normalizedPath(scope.runRoot,ref.path);
    if (!within(scope.runRoot,path)) throw roleError('APA_ROLE_REVIEW_READ_TARGET_DENIED');
    const continuing = supportsEvidenceRevision(scope.revisionProfile) && (args.offset > 1 || args.column > 1);
    if ((continuing || args.content_fingerprint !== undefined) && args.content_fingerprint !== ref.sha256) {
      throw Object.assign(roleError('APA_ROLE_REVIEW_READ_TARGET_CHANGED'),{details:{...object,
        field:'content_fingerprint',expected:ref.sha256,next_operation:'describe-assignment'}});
    }
    if (!await plainFile(path)) {
      if (await rolePathMissing(path) && supportsStrictRevision(scope.revisionProfile)) {
        throw Object.assign(roleError('APA_ROLE_REVIEW_READ_TARGET_MISSING'),{details:{...object,read_state:'unavailable',content_fingerprint:ref.sha256,
          next_operation:'describe-assignment',message:'已登记材料无法读取。先核对同一任务内可用的相关材料，仍不足时记录待核。'}});
      }
      throw changed();
    }
    await assertFile('read',path);
    const bytes = await readFile(path);
    if (bytes.length !== ref.byte_length || bytesFingerprint(bytes) !== ref.sha256) throw changed();
    return readTextWindow(args.material_id ?? args.target_id, bytes,args,{...object,content_fingerprint:ref.sha256,byte_length:ref.byte_length});
  }

  if (operation === 'read-assignment' && scope.boundedWriter && !supportsStrictRevision(scope.revisionProfile)
    && (args.path === undefined || samePath(normalizedPath(args.directory,args.path),scope.instruction))) {
    const payload = await writerRevisionPayload(scope,assertFile);
    const {prior_view,view_receipts,...rest} = payload;
    const bounded = {...rest,prior_view:{language:prior_view.language,sections:prior_view.sections.filter(row=>allowedWriterSections(payload).includes(row.id))}};
    // Verify the actual frozen instruction before projecting the role's read view.
    const instruction = await readFile(scope.instruction,'utf8');
    const blocks = instruction.trimEnd().split(/\r?\n\r?\n/);
    const prose = blocks.slice(0,blocks.at(-1)?.startsWith('Write only the assigned complete JSON to: ') ? -2 : -1).join('\n\n');
    return readTextWindow(scope.instruction,Buffer.from(prose+'\n\n'+JSON.stringify(bounded,null,2)),args);
  }

  if (operation === 'read-assignment' || operation === 'write-output') {
    const writing = operation === 'write-output';
    if (writing && scope.translationFinalization) throw roleError('APA_ROLE_TRANSLATION_FINALIZE_SCOPE');
    const path = normalizedPath(args.directory, writing ? args.path ?? scope.draftPath : args.path ?? scope.instruction);
    if (!await authorizeRolePath(args.directory, scope, path, { write: writing })) {
      if (!writing && supportsStrictRevision(scope.revisionProfile)
          && scope.reads.some(allowed=>samePath(allowed,path)) && await rolePathMissing(path)) {
        throw Object.assign(roleError('APA_ROLE_READ_NOT_GENERATED'),{details:{field:'path',path,next_operation:'describe-assignment'}});
      }
      const reason = writing ? '该路径不属于本任务的可写产物。' : '该路径不属于本任务的可读文件，或文件无法核对。';
      throw roleError('APA_ROLE_PATH_DENIED', reason + '请用 describe-assignment 查看已登记路径。');
    }
    const extension = extname(path).toLowerCase();
    if (writing) {
      let normalization;
      const isManifest = scope.role === 'results' && scope.resultManifest?.owned && samePath(path, scope.resultManifest.native);
      if (isManifest && args.content === undefined) {
        if (!await authorizeRolePath(args.directory, scope, path)) throw roleError('APA_ROLE_OUTPUT_MISSING');
        await assertFile('read', path);
        args = { ...args, content: await readFile(path, 'utf8') };
      }
      if (args.content === undefined) {
        if (scope.draftPath && samePath(path,scope.draftPath)) return checkRoleOutput(scope,args,assertFile);
        if (scope.writerRevision) throw roleError('APA_ROLE_OPERATION_DENIED', '已有 Writer 定点修订稿请用 submit-output 提交。');
        if (extension !== '.json' || !samePath(path, scope.nativePath)) {
          throw roleError('APA_ROLE_OUTPUT_INVALID', '省略 content 仅用于校验任务 output_path 的已有 JSON 草稿。写入其他登记产物时请提供 content。');
        }
        if (!await authorizeRolePath(args.directory, scope, path)) {
          throw roleError('APA_ROLE_OUTPUT_MISSING', '指定输出路径暂无可读取的草稿。请提供 content，或先用宿主 write 保存完整 JSON。');
        }
        await assertFile('read', path);
        parseRoleOutput(await readFile(path, 'utf8'), scope);
        return textResult({ status: 'validated', path, message: '已有草稿的 JSON 语法有效。完成后交回主会话 collect。' });
      }
      if (typeof args.content !== 'string' || extension === '.pdf') throw roleError('APA_ROLE_OUTPUT_INVALID');
      if (isManifest) {
        const manifest = parseRoleOutput(args.content);
        if (!Array.isArray(manifest?.resources) || (manifest.version !== undefined && manifest.version !== 'reading-resources-1.0')) {
          throw roleError('APA_ROLE_OUTPUT_INVALID', '资源清单需要 version 为 reading-resources-1.0 和 resources 数组。');
        }
        if (manifest.version === undefined) {
          const content = JSON.stringify({ version: 'reading-resources-1.0', ...manifest });
          normalization = {field:'version',before:bytesFingerprint(args.content),after:bytesFingerprint(content)};
          args = {...args,content};
        }
      } else if (extension === '.json') {
        parseRoleOutput(args.content, samePath(path,scope.draftPath ?? scope.nativePath) ? scope : undefined);
      }
      if (localized && samePath(path,scope.draftPath ?? scope.nativePath)) await checkNativeRevision(scope,args.directory,args.content);
      if (samePath(path,scope.draftPath ?? scope.nativePath)) await checkTranslationLocks(scope, args.content);
      await assertFile('edit', path);
      await mkdir(dirname(path), { recursive: true });
      if (!await plainFile(path, { write: true })) throw roleError('APA_ROLE_PATH_DENIED');
      await writeFile(path, args.content, 'utf8');
      if (isManifest) {
        const bytes = Buffer.from(args.content, 'utf8');
        return textResult({ status: 'written', path, resource_manifest: { path: scope.resultManifest.owned,
          resources_root: scope.resultRoot, sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), byte_length: bytes.length },
          ...(normalization && scope.draftPath ? {normalization} : {}) });
      }
      return textResult({ status: scope.draftPath && samePath(path,scope.draftPath) ? 'saved' : 'written', path });
    }
    if (extension === '.pdf') throw roleError('APA_ROLE_USE_READ_PAGE');
    await assertFile('read', path);
    const bytes = await readFile(path);
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[extension];
    if (mime) return { content: [{ type: 'file', uri: `data:${mime};base64,${bytes.toString('base64')}`, mime, name: basename(path) }] };
    return readTextWindow(path, bytes, args);
  }

  if (operation === 'read-page') return readRolePage({scope,args,runJson,assertFile});

  if (operation === 'render-regions') {
    if (scope.role !== 'results' || !scope.resultRoot) throw roleError('APA_ROLE_RESULTS_SCOPE');
    if (!Array.isArray(args.regions) || !args.regions.length || args.regions.length > 30) throw roleError('APA_ROLE_REGION_INVALID', 'regions 需要 1 至 30 个区域。');
    const source = await validateRoleSource(scope, args.source);
    await assertFile('read', source.path);
    const regions = [];
    for (const [index, region] of args.regions.entries()) {
      if (!region || typeof region.path !== 'string' || typeof region.id !== 'string' || !Array.isArray(region.bbox)
        || region.bbox.length !== 4 || !region.bbox.every(Number.isFinite) || !Number.isSafeInteger(region.page) || region.page < 1) {
        throw roleError('APA_ROLE_REGION_INVALID', 'regions 每项需要 id、path（PNG 文件名）、page（从 1 起）、bbox（四个 PDF 点坐标）。');
      }
      checkPageImageArguments(region.bbox, region.dpi ?? 200, `regions[${index}].bbox`);
      if (source.page !== undefined && region.page !== source.page || source.pages && !source.pages.includes(region.page)) {
        throw roleError('APA_ROLE_SOURCE_PAGE_DENIED');
      }
      if (/[\\/:]/.test(region.path) || !/\.png$/i.test(region.path)) throw roleError('APA_ROLE_RESULTS_SCOPE');
      const path = normalizedPath(scope.resultRoot, region.path);
      if (!within(scope.resultRoot, path) || !await plainFile(path, { write: true })) throw roleError('APA_ROLE_RESULTS_SCOPE');
      await assertFile('edit', path);
      regions.push({ id: region.id, path: region.path, page: region.page, bbox: region.bbox, ...(region.dpi === undefined ? {} : { dpi: region.dpi }), ...(region.rotation === undefined ? {} : { rotation: region.rotation }) });
    }
    const renderer = scope.codeRoot && join(scope.codeRoot, 'scripts', 'v3', 'render-pdf-regions.py');
    if (!await plainFile(renderer)) throw roleError('APA_ROLE_RUNTIME_UNAVAILABLE');
    const results = await runJson(scope.python, ['-I', '-B', '-X', 'utf8', '-c', pdfRegionProgram, renderer], { source: source.path, regions, output_root: scope.resultRoot }, scope.runRoot);
    if (results.error) throw Object.assign(roleError(results.error), { details: results.details });
    return textResult(results.map(row => ({ ...row, resource: {
      id: row.id, source_id: source.id, locator: { kind: 'pdf-page', page: row.page },
      path: (scope.resultManifest?.figuresDir ?? 'Figures/') + row.path, source_path: join(scope.resultRoot, row.path),
      sha256: 'sha256:' + row.sha256, byte_length: row.byte_length,
      parent: { path: source.path, sha256: 'sha256:' + row.source_sha256, byte_length: source.byteLength },
    } })));
  }

  if (operation === 'sync-visual-handoff') {
    const ref = scope.integrationManifest;
    if (scope.role !== 'integration' || !ref) throw roleError('APA_ROLE_OPERATION_DENIED');
    const manifestPath = normalizedPath(scope.runRoot, ref.path);
    const output = scope.draftPath ?? scope.nativePath;
    for (const file of [manifestPath, output]) {
      if (!await authorizeRolePath(args.directory, scope, file)) throw roleError('APA_ROLE_PATH_DENIED');
      await assertFile('read', file);
    }
    const bytes = await readFile(manifestPath);
    if (bytes.length !== ref.byte_length || 'sha256:' + createHash('sha256').update(bytes).digest('hex') !== ref.sha256) {
      throw roleError('APA_ROLE_RESULTS_MANIFEST_CHANGED');
    }
    const rows = JSON.parse(bytes).resources;
    const before = await readFile(output);
    const draft = JSON.parse(before);
    const visuals = draft.presentation?.visuals ?? draft.visual_resources;
    if (!Array.isArray(visuals) || !Array.isArray(rows)) throw roleError('APA_ROLE_VISUAL_HANDOFF_INVALID');
    let changed = !isDeepStrictEqual(draft.visual_handoff?.resource_manifest, ref);
    for (const visual of visuals) {
      const matches = rows.filter(row => row.id === visual?.id && row.path === visual?.path);
      if (matches.length !== 1) throw roleError('APA_ROLE_VISUAL_IDENTITY_MISMATCH', '请核对草稿图件的 id 和 path：' + String(visual?.id));
      const [row] = matches;
      // The crop path belongs to the resource manifest. The visual cites the document by source_id.
      if (row.source_path && visual.source_path === row.source_path) {
        delete visual.source_path;
        changed = true;
      }
      if (visual.source_id !== row.source_id || !isDeepStrictEqual(visual.locator, row.locator)) changed = true;
      Object.assign(visual, { source_id: row.source_id, locator: row.locator });
    }
    let labels = 0;
    if (['en', 'zh-CN'].includes(scope.mapLanguage)) {
      for (const key of ['steps', 'findings', 'step_links']) {
        const items = draft.presentation?.map?.[key];
        if (!Array.isArray(items)) continue;
        for (const item of items) {
          if (typeof item?.label !== 'string' || !item.label.trim()) continue;
          item.label = { [scope.mapLanguage]: item.label };
          labels++;
        }
      }
    }
    if (!changed && !labels) return textResult({ status: 'unchanged', visuals: visuals.length });
    draft.visual_handoff = { ...draft.visual_handoff, resource_manifest: ref };
    await replaceRoleOutput({...scope,nativePath:output}, args, assertFile, before, draft, 'visual-handoff');
    return textResult({ status: 'updated', visuals: visuals.length, map_labels_updated: labels });
  }

  if (operation === 'restore-translation-link') return restoreTranslationLink(scope, args, assertFile);
  if (operation === 'restore-translation-enrichment') return restoreTranslationEnrichment(scope, args, assertFile);

  if (operation === 'translation-checkpoint') {
    if (scope.role !== 'translation') throw roleError('APA_ROLE_TRANSLATION_SCOPE');
    if (scope.translationFinalization) throw roleError('APA_ROLE_TRANSLATION_FINALIZE_SCOPE');
    if (['content', 'fragment', 'field_updates', 'section_updates', 'section_id'].some(key => args[key] !== undefined)) {
      throw roleError('APA_ROLE_TRANSLATION_CHECKPOINT_INPUT', '只传 operation。此操作会锁定指定译稿文件中所有已写片段，先核对文件内容。');
    }
    const { task, runRoot } = scope;
    const nativeDraft = scope.draftPath ? relative(runRoot,scope.draftPath) : task.native_path;
    const paths = [task.source_view_path, nativeDraft, task.translation_context_path, task.progress_path].map(path => normalizedPath(runRoot, path));
    if (paths.some(path => !within(runRoot, path))) throw roleError('APA_ROLE_TRANSLATION_SCOPE');
    for (const path of paths.slice(0, -1)) {
      if (!await plainFile(path)) throw roleError('APA_ROLE_TRANSLATION_SCOPE');
      await assertFile('read', path);
    }
    const progress = paths.at(-1);
    if (!await plainFile(progress, { write: true })) throw roleError('APA_ROLE_TRANSLATION_SCOPE');
    await assertFile('edit', progress);
    const checkpoint = scope.codeRoot && join(scope.codeRoot, 'scripts', 'v3', 'reading-translation-progress.mjs');
    if (!await plainFile(checkpoint)) throw roleError('APA_ROLE_RUNTIME_UNAVAILABLE');
    const diagnose = async () => {
      if (!scope.translationInput?.reuse_fingerprint) return;
      const locked_conflicts = await runJson(scope.nodePath, ['--input-type=module', '--eval', translationProgressDiagnostic],
        { validator: checkpoint, input: scope.translationInput, artifactRoot: runRoot, task, runId: args.runId,
          sourcePath: paths[0], nativePath: paths[1] }, runRoot).catch(() => null);
      if (locked_conflicts) return textResult({ status: 'rejected', code: 'READING_TRANSLATION_PROGRESS_RECONCILE',
        locked_conflicts, recovery: 'omit-locked-fragments-and-retry-checkpoint' });
    };
    const issue = await translationLinkIssue(scope.draftPath ? {...scope,nativePath:scope.draftPath,task:{...task,native_path:scope.draftPath}} : scope)
      .catch(() => { throw roleError('APA_ROLE_RUNTIME_FAILED'); });
    if (issue) {
      const diagnosis = await diagnose();
      if (diagnosis) return diagnosis;
      throw roleError('APA_TRANSLATION_KNOWLEDGE_LINK_MISSING', issue.message);
    }
    try {
      return textResult(await runJson(scope.nodePath, [checkpoint, 'checkpoint', runRoot, args.runId, task.task_id, task.source_view_path, nativeDraft, task.progress_path, task.translation_context_path], undefined, runRoot));
    } catch (error) {
      if (error.code === 'APA_ROLE_RUNTIME_FAILED') {
        const diagnosis = await diagnose();
        if (diagnosis) return diagnosis;
      }
      throw error;
    }
  }
  throw roleError('APA_ROLE_OPERATION_UNKNOWN');
}

export function nativeResource(directory, path) {
  return (within(directory, path) ? path.slice(directory.length + Number(!directory.endsWith('\\') && !directory.endsWith('/'))) : path).replaceAll('\\', '/');
}

export function externalResource(path) {
  return `${dirname(path).replaceAll('\\', '/').replace(/\/$/, '')}/*`;
}
