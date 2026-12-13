import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { authorizeRolePath, normalizedPath, plainFile, roleError, samePath, validateRoleSource } from './roles-materials.mjs';

const pdfPage = `
import base64, json, math, sys
import fitz

def invalid(code, **details):
    print(json.dumps({'error': code, **details}))
    sys.exit(0)

req = json.load(sys.stdin)
with fitz.open(req['source']) as document:
    if not 1 <= req['page'] <= len(document):
        invalid('APA_ROLE_PDF_PAGE_INVALID')
    page = document[req['page'] - 1]
    box = page.rect
    if req.get('bbox') is not None:
        box = fitz.Rect(req['bbox'])
        if box.is_empty or not page.rect.contains(box):
            invalid('APA_ROLE_REGION_OUTSIDE_PAGE')
    dpi = req['dpi']
    # The rotated page rectangle is in the same coordinates as get_pixmap's
    # clip. Use MuPDF's integer bounds before allocating an image.
    def bounds(resolution):
        scale = resolution / 72
        return (box * fitz.Matrix(scale, scale)).irect
    pixels = bounds(dpi)
    if pixels.width * pixels.height > 8_000_000:
        suggested = min(dpi - 1, math.floor(dpi * math.sqrt(8_000_000 / (pixels.width * pixels.height))))
        while suggested >= 72:
            size = bounds(suggested)
            if size.width * size.height <= 8_000_000:
                break
            suggested -= 1
        invalid('APA_ROLE_PIXEL_LIMIT', field='dpi', width=pixels.width, height=pixels.height,
                max_pixels=8_000_000, suggested_dpi=suggested if suggested >= 72 else None)
    image = page.get_pixmap(dpi=dpi, clip=box, alpha=False)
    print(json.dumps({'text': page.get_text(clip=box * page.derotation_matrix),
                      'image': base64.b64encode(image.tobytes('png')).decode('ascii')}))
`;

export function checkPageImageArguments(bbox, dpi, field = 'bbox') {
  if (!Number.isInteger(dpi) || dpi < 72 || dpi > 600) {
    throw Object.assign(roleError('APA_ROLE_REGION_INVALID', 'dpi 取 72 至 600 的整数。'), {
      details: { field: field === 'bbox' ? 'dpi' : field.replace(/bbox$/u, 'dpi'), actual_type: typeof dpi },
    });
  }
  if (bbox === undefined) return;
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)
      || bbox[0] < 0 || bbox[1] < 0 || bbox[2] <= bbox[0] || bbox[3] <= bbox[1]) {
    throw Object.assign(roleError('APA_ROLE_REGION_INVALID', 'bbox 取四个 PDF 点坐标 [x0,y0,x1,y1]，右下坐标须大于左上坐标。'), {
      details: { field, actual_type: Array.isArray(bbox) ? 'array' : typeof bbox, example: [0, 0, 100, 100] },
    });
  }
  const width = bbox[2] - bbox[0], height = bbox[3] - bbox[1], maxPixels = 8_000_000;
  // The float bound is a cheap early rejection. Python checks the real page
  // frame and MuPDF rounding before allocating pixels.
  if (width * height * (dpi / 72) ** 2 > maxPixels + 2 * (width + height) * dpi / 72) {
    const suggested = Math.floor((Math.sqrt(maxPixels / (width * height)) * 72) - 1);
    throw Object.assign(roleError('APA_ROLE_PIXEL_LIMIT', '缩小 bbox，或将 dpi 降至建议值。'), {
      details: { field, max_pixels: maxPixels, suggested_dpi: suggested >= 72 ? suggested : null },
    });
  }
}

export async function readRolePage({ scope, args, runJson, assertFile }) {
  if (!Number.isSafeInteger(args.page) || args.page < 1) throw roleError('APA_ROLE_PDF_PAGE_INVALID');
  const zoom = args.bbox !== undefined;
  const dpi = args.dpi ?? (zoom ? 300 : 135);
  if (zoom && !['results', 'independent-verifier'].includes(scope.role)) throw roleError('APA_ROLE_REGION_INVALID');
  checkPageImageArguments(args.bbox, dpi);
  const source = await validateRoleSource(scope, args.source, { page: args.page });
  await assertFile('read', source.path);
  const result = await runJson(scope.python, ['-I', '-B', '-X', 'utf8', '-c', pdfPage],
    { source: source.path, page: args.page, bbox: args.bbox, dpi }, scope.runRoot);
  if (result.error) {
    const { error, ...details } = result;
    throw Object.assign(roleError(error, error === 'APA_ROLE_PIXEL_LIMIT' ? '缩小 bbox，或将 dpi 降至建议值。' : undefined), { details });
  }
  return { content: [
    { type: 'text', text: source.id + '，原文第 ' + args.page + ' 页' + (zoom ? '，区域 ' + JSON.stringify(args.bbox) : '') + '，' + dpi + ' DPI\n' + result.text },
    { type: 'file', uri: 'data:image/png;base64,' + result.image, mime: 'image/png', name: 'page-' + args.page + '.png' },
  ] };
}

async function workspace(scope) {
  if (scope.role !== 'results' || !scope.resultModules) throw roleError('APA_ROLE_OPERATION_DENIED');
  const path = join(scope.codeRoot, 'scripts', 'v3', 'results-module-workspace.mjs');
  if (!await plainFile(path)) throw roleError('APA_ROLE_RUNTIME_UNAVAILABLE');
  return import(pathToFileURL(path).href);
}

const bindingOf = scope => ({ runRoot: scope.runRoot, taskID: scope.task.task_id, actionID: scope.actionID, ...scope.resultModules });

function parseObject(content) {
  let parsed;
  try { parsed = JSON.parse(content); } catch { throw roleError('APA_ROLE_OUTPUT_INVALID'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw roleError('APA_ROLE_OUTPUT_INVALID');
  return parsed;
}

export async function checkpointResultWrite(scope, content) {
  const { saveResultModules } = await workspace(scope);
  const { result_modules: modules, ...envelope } = parseObject(content);
  return saveResultModules(bindingOf(scope), { modules, envelope, initialFull: true, complete: true });
}

export async function validateResultDraft(scope, value) {
  if (scope.resultModules) {
    const core = await workspace(scope);
    const handoff = await import(pathToFileURL(join(scope.codeRoot,'scripts','v3','methods-first-handoff.mjs')).href);
    handoff.assertResultModules(value,scope.resultModules.sources,{role:'results'});
    handoff.assertEvidenceResultCoverage(value,scope.resultModules.inventory);
    await core.assertResultWorkspaceCurrent(bindingOf(scope), value);
  }
  if (!scope.resultManifest || scope.role !== 'results') return;
  const { native, owned, figuresDir } = scope.resultManifest;
  const invalid = cause => Object.assign(roleError('SCIENCE_RESOURCE_MANIFEST_INVALID',
    '用 write-output 保存本任务清单，将返回的 resource_manifest 复制到 Results 的顶层字段。'), {
    details: { field: 'resource_manifest', manifest_path: native, ...(cause ? { cause } : {}) },
  });
  if (!await plainFile(native)) throw invalid('missing_or_unsafe_manifest');
  const bytes = await readFile(native);
  const ref = { path: owned, resources_root: scope.resultRoot,
    sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex'), byte_length: bytes.length };
  if (!isDeepStrictEqual(value.resource_manifest, ref)) throw Object.assign(invalid('manifest_reference_changed'), {
    details: { ...invalid().details, cause: 'manifest_reference_changed', example: ref },
  });
  const { validateReadingResources } = await import(pathToFileURL(join(scope.codeRoot,'scripts','v3','reading-resources.mjs')).href);
  try { validateReadingResources({ manifest: parseObject(bytes.toString('utf8')), resourcesRoot:scope.resultRoot,
    sources:scope.resultSources, figuresDir }); }
  catch (error) { throw invalid(error.code ?? 'resource_missing_or_changed'); }
}

export async function handleResultModuleTool(request) {
  try { return await executeModuleTool(request); }
  catch (error) {
    if (!request.scope.resultModules || !['SCIENCE_CONTENT_INVALID', 'APA_ROLE_RESULT_MODULE_ID_MISMATCH',
      'RESULT_MODULE_INCOMPLETE', 'RESULT_MODULE_UNKNOWN', 'RESULT_MODULE_MAPPING_CONFLICT', 'RESULT_MODULE_BASE_CHANGED',
      'RESULT_MODULE_INPUT_INVALID', 'RESULT_MODULE_NATIVE_CONFLICT'].includes(error.code)) throw error;
    const core = await workspace(request.scope);
    const status = await core.resultModuleStatus(bindingOf(request.scope));
    return { content: JSON.stringify({ ...status, status: 'rejected', code: error.code, ...error.details,
      rejected: error.details?.rejected ?? error.details?.unexpected_module_ids ?? [error.details?.module_id ?? request.args.module_id].filter(Boolean) }) };
  }
}

async function executeModuleTool({ scope, operation, args, assertFile }) {
  const write = operation === 'write-output' && scope.resultModules && !scope.draftPath && samePath(normalizedPath(args.directory, args.path), scope.nativePath);
  if (!write && !['result-module-status', 'submit-result-module', 'assemble-results'].includes(operation)) return;
  const core = await workspace(scope), binding = bindingOf(scope);
  const respond = value => ({ content: JSON.stringify(value) });
  if (operation === 'result-module-status') return respond(await core.resultModuleStatus(binding));
  const output = scope.draftPath ?? scope.nativePath;
  if (!await authorizeRolePath(args.directory, scope, output, { write: true })) throw roleError('APA_ROLE_PATH_DENIED');
  await assertFile('edit', output);
  let assembled;
  if (write) {
    if (args.content === undefined) {
      if (!await authorizeRolePath(args.directory, scope, scope.nativePath)) throw roleError('APA_ROLE_PATH_DENIED');
      await assertFile('read', scope.nativePath);
    }
    const content = args.content ?? await readFile(scope.nativePath, 'utf8');
    const receipt = await checkpointResultWrite(scope, content);
    if (args.content === undefined) return respond({ status: 'validated', ...receipt });
    assembled = await core.assembledResult(binding);
  } else if (operation === 'submit-result-module') {
    const module = parseObject(args.content);
    if (module.id !== args.module_id) throw roleError('APA_ROLE_RESULT_MODULE_ID_MISMATCH');
    return respond(await core.saveResultModules(binding, { baseRevision: args.base_revision, modules: [module] }));
  } else {
    if (args.content !== undefined) {
      let envelope = parseObject(args.content);
      if ('result_modules' in envelope) throw roleError('APA_ROLE_OUTPUT_INVALID');
      if (Object.keys(envelope).length === 1 && envelope.resource_manifest && args.base_revision > 0) {
        const { result_modules, ...previous } = await core.assembledResult(binding);
        envelope = { ...previous, ...envelope };
      }
      const receipt = await core.saveResultModules(binding, { baseRevision: args.base_revision, modules: [], envelope });
      if (receipt.missing.length) return respond({ status: 'collecting', ...receipt });
    }
    assembled = await core.assembledResult(binding);
  }
  await mkdir(dirname(output), { recursive: true });
  const staging = join(scope.runRoot, 'control', 'results-modules', randomUUID() + '.tmp');
  await writeFile(staging, JSON.stringify(assembled), { flag: 'wx' });
  try {
    if (!await plainFile(output, { write: true })) throw roleError('APA_ROLE_PATH_DENIED');
    await core.assertResultWorkspaceCurrent(binding, assembled);
    await rename(staging, output);
  } finally { await unlink(staging).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
  return respond({ status: scope.draftPath ? 'saved' : 'ready-for-collection', path: output, ...await core.resultModuleStatus(binding) });
}
