import { spawn } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join } from 'node:path';
import { authorizeRolePath, normalizedPath, plainFile, roleError, validateRoleSource, within } from './roles-materials.mjs';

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

export async function runRoleTool(scope, operation, args, assertFile) {
  if (operation === 'read-assignment' || operation === 'write-output') {
    const path = normalizedPath(args.directory, args.path);
    const writing = operation === 'write-output';
    if (!await authorizeRolePath(args.directory, scope, path, { write: writing })) throw roleError('APA_ROLE_PATH_DENIED');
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
      return textResult({ status: 'written', path });
    }
    if (extension === '.pdf') throw roleError('APA_ROLE_USE_READ_PAGE');
    await assertFile('read', path);
    const bytes = await readFile(path);
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[extension];
    if (mime) return { content: [{ type: 'file', uri: `data:${mime};base64,${bytes.toString('base64')}`, mime, name: basename(path) }] };
    const start = (args.offset ?? 1) - 1;
    const limit = Math.min(args.limit ?? 2000, 2000);
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit <= 0) throw roleError('APA_ROLE_OFFSET_INVALID');
    const lines = bytes.toString('utf8').split(/\r?\n/);
    const window = lines.slice(start, start + limit);
    return textResult({ path, start: start + 1, next: start + window.length < lines.length ? start + window.length + 1 : null, text: window.join('\n') });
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
    if (scope.role !== 'results' || !scope.resultRoot || !Array.isArray(args.regions) || !args.regions.length || args.regions.length > 30) throw roleError('APA_ROLE_RESULTS_SCOPE');
    const source = await validateRoleSource(scope, args.source);
    await assertFile('read', source.path);
    const regions = [];
    for (const region of args.regions) {
      if (!region || typeof region.path !== 'string' || /[\\/:]/.test(region.path) || !/\.png$/i.test(region.path)
        || typeof region.id !== 'string' || !Array.isArray(region.bbox) || region.bbox.length !== 4 || !region.bbox.every(Number.isFinite)
        || !Number.isSafeInteger(region.page) || region.page < 1) throw roleError('APA_ROLE_RESULTS_SCOPE');
      const path = normalizedPath(scope.resultRoot, region.path);
      if (!within(scope.resultRoot, path) || !await plainFile(path, { write: true })) throw roleError('APA_ROLE_RESULTS_SCOPE');
      await assertFile('edit', path);
      regions.push({ id: region.id, path: region.path, page: region.page, bbox: region.bbox, ...(region.dpi === undefined ? {} : { dpi: region.dpi }), ...(region.rotation === undefined ? {} : { rotation: region.rotation }) });
    }
    const renderer = scope.codeRoot && join(scope.codeRoot, 'scripts', 'v3', 'render-pdf-regions.py');
    if (!await plainFile(renderer)) throw roleError('APA_ROLE_RUNTIME_UNAVAILABLE');
    const results = await runJson(scope.python, ['-I', '-B', '-X', 'utf8', '-c', pdfRegionProgram, renderer], { source: source.path, regions, output_root: scope.resultRoot }, scope.runRoot);
    return textResult(results);
  }

  if (operation === 'translation-checkpoint') {
    if (scope.role !== 'translation') throw roleError('APA_ROLE_TRANSLATION_SCOPE');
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
    return textResult(await runJson(scope.nodePath, [checkpoint, 'checkpoint', runRoot, args.runId, task.task_id, task.source_view_path, task.native_path, task.progress_path, task.translation_context_path], undefined, runRoot));
  }
  throw roleError('APA_ROLE_OPERATION_UNKNOWN');
}

export function nativeResource(directory, path) {
  return (within(directory, path) ? path.slice(directory.length + Number(!directory.endsWith('\\') && !directory.endsWith('/'))) : path).replaceAll('\\', '/');
}

export function externalResource(path) {
  return `${dirname(path).replaceAll('\\', '/').replace(/\/$/, '')}/*`;
}
