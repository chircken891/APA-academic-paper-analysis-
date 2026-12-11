import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';
import { controlFile } from './bridge-runtime.mjs';
import { translationLinkIssue } from './translation-links.mjs';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { authorizeRolePath, frozenPayload, normalizedPath, plainFile, roleError, samePath, validateRoleSource, within } from './roles-materials.mjs';

const pdfPageProgram = `
import base64, json, sys
import fitz

request = json.load(sys.stdin)
with fitz.open(request['source']) as document:
    number = request['page']
    if not 1 <= number <= len(document):
        raise ValueError('PDF_REGION_PAGE_INVALID')
    page = document[number - 1]
    image = page.get_pixmap(dpi=135, alpha=False)
    print(json.dumps({'text': page.get_text(), 'image': base64.b64encode(image.tobytes('png')).decode('ascii')}))
`;

const pdfRegionProgram = `
import json, runpy, sys

request = json.load(sys.stdin)
render_regions = runpy.run_path(sys.argv[1])['render_regions']
print(json.dumps(render_regions(request['source'], request['regions'], request['output_root']), ensure_ascii=True))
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
            ? '用 write-output 保存指定译稿，用 translation-checkpoint 登记已完成片段。'
            : '用 write-output 提交到登记的产物路径。';
  return overview + submission + (scope.sources.length ? '需要核对原页时用 read-page，source 填登记的来源 ID。' : '') + '完成后交回主会话 collect。';
}

function readTextWindow(path, bytes, { offset = 1, column = 1, limit = 2000 }) {
  if (!Number.isSafeInteger(offset) || offset < 1 || !Number.isSafeInteger(column) || column < 1 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 2000) throw roleError('APA_ROLE_OFFSET_INVALID');
  const lines = bytes.toString('utf8').split(/\r?\n/);
  if (column > (lines[offset - 1]?.length ?? 0) + 1) throw roleError('APA_ROLE_OFFSET_INVALID');
  const end = Math.min(offset - 1 + limit, lines.length);
  let remaining = 16 * 1024 - escapedBytes(path) - 256;
  if (remaining < 8) throw roleError('APA_ROLE_RESULT_TOO_LARGE');
  const parts = [];
  const result = (next, nextColumn) => textResult({
    path, start: offset, column, next, next_column: next === null ? null : nextColumn, text: parts.join(''),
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
  const { payload } = await frozenPayload({ runRoot: scope.runRoot, request: { instruction_file: scope.writerRevision } });
  return payload;
}

function writerIssues({ issues, language }) {
  return issues.filter(issue => issue.severity === 'material' && issue.repair_scope?.status === 'located'
    && (!issue.affected_languages?.length || issue.affected_languages.includes(language)));
}

function applyWriterSectionUpdates(view, updates) {
  if (!Array.isArray(updates) || !updates.length) throw roleError('APA_ROLE_WRITER_UPDATES_INVALID');
  const edited = new Set(), consumed = new Map((view.enrichment_consumption ?? []).map(row => [row.gap_id, row]));
  const addedGaps = new Set();
  for (const { section_id, heading, paragraphs, gap_ids = [] } of updates) {
    const section = view.sections.find(row => row.id === section_id);
    if (!section || edited.has(section_id) || paragraphs === undefined && heading === undefined && !gap_ids.length) {
      throw roleError('APA_ROLE_WRITER_UPDATES_INVALID');
    }
    edited.add(section_id);
    if (heading !== undefined) section.heading = heading;
    if (paragraphs !== undefined) section.paragraphs = paragraphs;
    for (const gap_id of gap_ids) {
      if (addedGaps.has(gap_id)) throw roleError('APA_ROLE_WRITER_UPDATES_INVALID');
      addedGaps.add(gap_id);
      consumed.set(gap_id, { ...consumed.get(gap_id), gap_id, section_heading: section.heading });
    }
  }
  if (addedGaps.size) view.enrichment_consumption = [...consumed.values()];
  return view;
}

export async function runRoleTool(scope, operation, args, assertFile) {
  if (operation === 'describe-assignment') {
    const start = args.offset ?? 1;
    if (!Number.isSafeInteger(start) || start < 1) throw roleError('APA_ROLE_OFFSET_INVALID');
    const paths = [...new Set(scope.reads)];
    const readable = paths.slice(start - 1, start + 18);
    const writer = scope.writerRevision && await writerRevisionPayload(scope, assertFile);
    return textResult({
      role: scope.role, task_id: scope.task.task_id, instruction_path: scope.instruction,
      output_path: scope.nativePath, writable_paths: scope.translationFinalization ? [] : scope.writes, reference_documents: scope.referenceDocuments ?? [],
      instructions: roleInstructions(scope),
      readable_paths: readable, next: start - 1 + readable.length < paths.length ? start + readable.length : null,
      ...(scope.integrationManifest ? { visual_handoff_instructions: '写完草稿后调用 sync-visual-handoff，从已验收的 Results 清单按 id 和 path 同步每张图的 source_id、locator 及清单引用。' } : {}),
      ...(scope.translationLinkRepair ? { translation_link_repair: { ...scope.translationLinkRepair.rejection,
        instructions: '读取原译稿指定段落。调用 restore-translation-link，content 填该段唯一出现的原有展示词。完成后交回主会话验收。' } } : {}),
      ...(scope.translationEnrichmentRepair ? { translation_enrichment_repair: scope.translationEnrichmentRepair.rejection } : {}),
      ...(writer ? { writer_revision: {
        issues: writerIssues(writer),
        enrichment_resolutions: writer.enrichment_context?.resolutions ?? [],
        knowledge_ids: writer.writer_repair_scope.knowledge_ids ?? [],
      }, writer_revision_instructions: '用 read-assignment 和 section_id 读取该小节的冻结基线。只修改小节时，用 submit-output 的 section_updates 提交改动，每项含 section_id、改后的 heading 或 paragraphs。引用补核结论时，在实际承载结论的小节填写 gap_ids。引擎沿用基线的其他字段。需要调整知识内容或展示位置时，提交完整 JSON。通过后交回主会话验收。' } : {}),
      ...(scope.readTrees?.length ? { readable_trees: scope.readTrees } : {}),
      ...(scope.writeTrees?.length ? { writable_trees: scope.writeTrees } : {}),
      ...(scope.resultRoot ? { render_output_dir: scope.resultRoot,
        render_instructions: '用 render-regions，source 取下方登记的 id。regions 每项填 id、path（仅 PNG 文件名）、page（原 PDF 页码，从 1 起）、bbox（四个 PDF 点坐标）。把回执中的 resource 条目写入任务指定的资源清单，再将 write-output 返回的 resource_manifest 纳入 Results JSON。' } : {}),
      ...(scope.scopeRecovery === 'original_only' ? { scope_recovery: scope.scopeRecovery,
        message: '无法根据原登记动作核验更新后的材料范围。本子会话仅可使用原已登记的文件和操作。' } : {}),
      sources: scope.sources.map(({ id, page, pages }) => ({ id, ...(pages ? { pages } : page === undefined ? {} : { page }) })),
    });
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
    let view;
    try { view = JSON.parse(content); } catch { throw roleError('APA_ROLE_OUTPUT_INVALID'); }
    const check = fileURLToPath(new URL('./writer-application-check.mjs', import.meta.url));
    const validated = await runJson(scope.nodePath, [check, '--verify-revision', validator],
      { runRoot: scope.runRoot, instruction: scope.writerRevision, view }, scope.runRoot);
    if (validated.code) return textResult({ status: 'rejected', ...validated });
    if (args.content !== undefined || args.section_updates !== undefined) {
      await runRoleTool(scope, 'write-output', { ...args, content, path }, assertFile);
    }
    return textResult({ status: 'ready-for-collection', path, changed_fields: validated.changed_fields });
  }

  if (operation === 'read-assignment' && args.section_id !== undefined) {
    if (args.path !== undefined) throw roleError('APA_ROLE_WRITER_SECTION_DENIED');
    const payload = await writerRevisionPayload(scope, assertFile);
    const section = payload.prior_view.sections.find(row => row.id === args.section_id);
    if (!section || !writerIssues(payload).some(issue => issue.repair_scope.section_ids.includes(section.id))) {
      throw roleError('APA_ROLE_WRITER_SECTION_DENIED');
    }
    return readTextWindow(scope.instruction, Buffer.from(JSON.stringify(section, null, 2)), args);
  }

  if (operation === 'read-assignment' || operation === 'write-output') {
    const writing = operation === 'write-output';
    if (writing && scope.translationFinalization) throw roleError('APA_ROLE_TRANSLATION_FINALIZE_SCOPE');
    const path = normalizedPath(args.directory, writing ? args.path : args.path ?? scope.instruction);
    if (!await authorizeRolePath(args.directory, scope, path, { write: writing })) {
      const reason = writing ? '该路径不属于本任务的可写产物。' : '该路径不属于本任务的可读文件，或文件无法核对。';
      throw roleError('APA_ROLE_PATH_DENIED', reason + '请用 describe-assignment 查看已登记路径。');
    }
    const extension = extname(path).toLowerCase();
    if (writing) {
      if (typeof args.content !== 'string' || extension === '.pdf') throw roleError('APA_ROLE_OUTPUT_INVALID');
      if (extension === '.json') {
        try { JSON.parse(args.content); } catch { throw roleError('APA_ROLE_OUTPUT_INVALID'); }
      }
      await assertFile('edit', path);
      await mkdir(dirname(path), { recursive: true });
      if (!await plainFile(path, { write: true })) throw roleError('APA_ROLE_PATH_DENIED');
      await writeFile(path, args.content, 'utf8');
      if (scope.resultManifest?.owned && samePath(path, scope.resultManifest.native)) {
        const bytes = Buffer.from(args.content, 'utf8');
        return textResult({ status: 'written', path, resource_manifest: { path: scope.resultManifest.owned,
          resources_root: scope.resultRoot, sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), byte_length: bytes.length } });
      }
      return textResult({ status: 'written', path });
    }
    if (extension === '.pdf') throw roleError('APA_ROLE_USE_READ_PAGE');
    await assertFile('read', path);
    const bytes = await readFile(path);
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[extension];
    if (mime) return { content: [{ type: 'file', uri: `data:${mime};base64,${bytes.toString('base64')}`, mime, name: basename(path) }] };
    return readTextWindow(path, bytes, args);
  }

  if (operation === 'read-page') {
    if (!Number.isSafeInteger(args.page) || args.page < 1) throw roleError('APA_ROLE_PDF_PAGE_INVALID');
    const source = await validateRoleSource(scope, args.source, { page: args.page });
    await assertFile('read', source.path);
    const result = await runJson(scope.python, ['-I', '-B', '-X', 'utf8', '-c', pdfPageProgram], { source: source.path, page: args.page }, scope.runRoot);
    return { content: [
      { type: 'text', text: `原文第 ${args.page} 页\n${result.text}` },
      { type: 'file', uri: `data:image/png;base64,${result.image}`, mime: 'image/png', name: `page-${args.page}.png` },
    ] };
  }

  if (operation === 'render-regions') {
    if (scope.role !== 'results' || !scope.resultRoot) throw roleError('APA_ROLE_RESULTS_SCOPE');
    if (!Array.isArray(args.regions) || !args.regions.length || args.regions.length > 30) throw roleError('APA_ROLE_REGION_INVALID', 'regions 需要 1 至 30 个区域。');
    const source = await validateRoleSource(scope, args.source);
    await assertFile('read', source.path);
    const regions = [];
    for (const region of args.regions) {
      if (!region || typeof region.path !== 'string' || typeof region.id !== 'string' || !Array.isArray(region.bbox)
        || region.bbox.length !== 4 || !region.bbox.every(Number.isFinite) || !Number.isSafeInteger(region.page) || region.page < 1) {
        throw roleError('APA_ROLE_REGION_INVALID', 'regions 每项需要 id、path（PNG 文件名）、page（从 1 起）、bbox（四个 PDF 点坐标）。');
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
    const output = scope.nativePath;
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
      if (visual.source_id !== row.source_id || !isDeepStrictEqual(visual.locator, row.locator)) changed = true;
      Object.assign(visual, { source_id: row.source_id, locator: row.locator });
    }
    if (!changed) return textResult({ status: 'unchanged', visuals: visuals.length });
    draft.visual_handoff = { ...draft.visual_handoff, resource_manifest: ref };
    await replaceRoleOutput(scope, args, assertFile, before, draft, 'visual-handoff');
    return textResult({ status: 'updated', visuals: visuals.length });
  }

  if (operation === 'restore-translation-link') return restoreTranslationLink(scope, args, assertFile);
  if (operation === 'restore-translation-enrichment') return restoreTranslationEnrichment(scope, args, assertFile);

  if (operation === 'translation-checkpoint') {
    if (scope.role !== 'translation') throw roleError('APA_ROLE_TRANSLATION_SCOPE');
    if (scope.translationFinalization) throw roleError('APA_ROLE_TRANSLATION_FINALIZE_SCOPE');
    const { task, runRoot } = scope;
    const paths = [task.source_view_path, task.native_path, task.translation_context_path, task.progress_path].map(path => normalizedPath(runRoot, path));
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
    const issue = await translationLinkIssue(scope).catch(() => { throw roleError('APA_ROLE_RUNTIME_FAILED'); });
    if (issue) {
      const diagnosis = await diagnose();
      if (diagnosis) return diagnosis;
      throw roleError('APA_TRANSLATION_KNOWLEDGE_LINK_MISSING', issue.message);
    }
    try {
      return textResult(await runJson(scope.nodePath, [checkpoint, 'checkpoint', runRoot, args.runId, task.task_id, task.source_view_path, task.native_path, task.progress_path, task.translation_context_path], undefined, runRoot));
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
