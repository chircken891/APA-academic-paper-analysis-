import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const fail = () => { throw Object.assign(new Error('RF_RESOURCE_INVALID'), { code: 'RF_RESOURCE_INVALID' }); };
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
function checkedFile(path, expected, owned = false) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== realpathSync(path)) fail();
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || owned && stat.nlink !== 1) fail();
  const bytes = readFileSync(path);
  if (sha(bytes) !== expected.sha256 || bytes.length !== expected.byte_length) fail();
}

export function validateReadingResources({ manifest, resourcesRoot, sources, figuresDir } = {}) {
  if (manifest?.version !== 'reading-resources-1.0' || !Array.isArray(manifest.resources)
    || !Array.isArray(sources) || typeof resourcesRoot !== 'string' || !isAbsolute(resourcesRoot)
    || resolve(resourcesRoot) !== realpathSync(resourcesRoot) || !lstatSync(resourcesRoot).isDirectory()) fail();
  if (figuresDir !== undefined && (typeof figuresDir !== 'string' || !/^Figures\/[A-Za-z0-9_-]+\/$/.test(figuresDir))) fail();
  const ids = new Set(), paths = new Set();
  for (const row of manifest.resources) {
    if (!row || typeof row.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(row.id) || ids.has(row.id)
      || typeof row.path !== 'string' || !/^Figures\//.test(row.path)
      || /[\\\x00-\x1f<>:"|?*]/.test(row.path) || row.path.split('/').some(part => !part || part === '.' || part === '..')
      || figuresDir !== undefined && (!row.path.startsWith(figuresDir) || row.path.slice(figuresDir.length).includes('/'))
      || paths.has(row.path)) fail();
    ids.add(row.id); paths.add(row.path);
    const source = sources.find(item => item.id === row.source_id);
    if (!source || sources.filter(item => item.id === row.source_id).length !== 1 || !row.parent
      || row.parent.path !== source.path || row.parent.sha256 !== source.sha256 || row.parent.byte_length !== source.byte_length) fail();
    const locator = row.locator;
    if (!locator || !((locator.kind === 'pdf-page' && Number.isSafeInteger(locator.page) && locator.page > 0)
      || (locator.kind === 'docx-figure' && typeof locator.figure === 'string' && locator.figure.trim()
        && Number.isSafeInteger(locator.paragraph) && locator.paragraph >= 0))) fail();
    if (extname(source.path).toLowerCase() !== (locator.kind === 'pdf-page' ? '.pdf' : '.docx')) fail();
    if (typeof row.source_path !== 'string' || !isAbsolute(row.source_path)) fail();
    const rel = relative(resourcesRoot, row.source_path);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) fail();
    checkedFile(row.source_path, row, true); checkedFile(source.path, source);
  }
  return structuredClone(manifest.resources);
}

// A resource row names the cropped image. The rendered visual cites its parent document.
export function resolveVisualSources({ presentation, ref, sources, figuresDir, vaultRoot, originals }) {
  const bytes = readFileSync(ref.path);
  if (bytes.length !== ref.byte_length || sha(bytes) !== ref.sha256) fail();
  const rows = validateReadingResources({ manifest: JSON.parse(bytes), resourcesRoot: ref.resources_root, sources, figuresDir });
  const result = structuredClone(presentation);
  for (const visual of result.visuals) {
    if (!visual.source_path || !isAbsolute(visual.source_path)) continue;
    const row = rows.find(item => item.id === visual.id);
    const original = originals.find(item => item.id === visual.id);
    const source = result.sources?.find(item => item.id === visual.source_id);
    if (!row || !source || original?.path !== row.path || visual.source_id !== row.source_id
      || visual.source_path !== row.source_path || !isDeepStrictEqual(original.locator, row.locator)
      || relative(vaultRoot, row.parent.path).split(sep).join('/') !== source.path) fail();
    visual.source_path = source.path;
  }
  return result;
}
