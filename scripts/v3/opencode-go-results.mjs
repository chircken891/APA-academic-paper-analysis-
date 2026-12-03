import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { validateReadingResources } from './reading-resources.mjs';

const hash = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const jsonBytes = value => Buffer.from(JSON.stringify(value) + '\n');
const fail = code => { throw Object.assign(new Error(code), { code }); };
const sha256 = /^sha256:[0-9a-f]{64}$/;
const identifier = /^[a-z][a-z0-9-]{0,79}$/;
const visualFile = path => /\.(?:pdf|docx)$/i.test(path ?? '');
const extractor = fileURLToPath(new URL('./opencode-go-results-resource.py', import.meta.url));
const formats = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const tool = (name, description, required, properties) => ({
  type: 'function', function: { name, description, parameters: { type: 'object', additionalProperties: false, required, properties } },
});
const sourceFields = {
  source_id: { type: 'string' },
  page: { type: 'integer', minimum: 1, description: 'Physical PDF page, starting at 1.' },
  rect: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: 'PDF crop [x0,y0,x1,y1] in page points.' },
  media: { type: 'string', description: 'Exact assigned DOCX embedded image path under word/media/.' },
  figure: { type: 'string', description: 'DOCX figure label.' },
  paragraph: { type: 'integer', minimum: 0, description: 'DOCX figure paragraph number.' },
};

export const OPEN_CODE_GO_VISUAL_READ_TOOL = tool('inspect_assigned_visual',
  'Render the assigned source page, crop or DOCX figure and send the actual image for your review.', ['source_id'], sourceFields);

export const OPEN_CODE_GO_RESULTS_TOOLS = [
  OPEN_CODE_GO_VISUAL_READ_TOOL,
  tool('produce_results_resources', 'Render and register one selected page or figure in the assigned Results resources directory.', ['source_id', 'id', 'filename'], {
    ...sourceFields, id: { type: 'string' }, filename: { type: 'string', description: 'A unique filename with its image extension and no directory.' },
  }),
  tool('finalize_results_resources', 'Write the complete manifest for registered images. Returns the resource_manifest value for the Results JSON.', [], {}),
];

export const OPEN_CODE_GO_RESULTS_INSTRUCTION =
  'Use inspect_assigned_visual for visual review of the original source, produce_results_resources to create each final resource, and finalize_results_resources to write their manifest. These are the available equivalents of the local visual/resource tools listed in the frozen instruction. Include the returned resource_manifest object unchanged in the submitted Results JSON. After finalization no additional resource can be produced.';

function inside(root, child) {
  const part = relative(root, child);
  return !!part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

function absolute(value) {
  if (typeof value !== 'string' || !isAbsolute(value) || value.includes('\0')) fail('OPENCODE_GO_RESULTS_ASSIGNMENT_INVALID');
  return resolve(value);
}

function under(root, candidate) {
  const path = absolute(candidate);
  if (!inside(root, path)) fail('OPENCODE_GO_RESULTS_ASSIGNMENT_INVALID');
  return path;
}

export function assignOpenCodeGoVisualSources(sources, sourceIds, python) {
  if (sourceIds === undefined) return undefined;
  if (!Array.isArray(sourceIds) || sourceIds.some(id => typeof id !== 'string' || !id.trim())
    || new Set(sourceIds).size !== sourceIds.length) fail('APA_EXTERNAL_API_VISUAL_SOURCE_IDS_INVALID');
  if (!sourceIds.length) return undefined;
  const assigned = sources.filter(source => sourceIds.includes(source.id) && visualFile(source.path));
  if (assigned.length !== sourceIds.length) fail('APA_EXTERNAL_API_VISUAL_SOURCE_NOT_ASSIGNED');
  return { sources: structuredClone(assigned), python };
}

export function normalizeOpenCodeGoVisualAssignment(assignment) {
  if (!Array.isArray(assignment?.sources)) fail('OPENCODE_GO_RESULTS_ASSIGNMENT_INVALID');
  const sources = assignment.sources.filter(source => visualFile(source.path)).map(source => {
    if (typeof source.id !== 'string' || !source.id.trim() || !sha256.test(source.sha256) || !Number.isSafeInteger(source.byte_length) || source.byte_length < 1
      || source.page !== undefined && (!/\.pdf$/i.test(source.path) || !Number.isSafeInteger(source.page) || source.page < 1)) {
      fail('OPENCODE_GO_RESULTS_ASSIGNMENT_INVALID');
    }
    return { id: source.id, path: absolute(source.path), sha256: source.sha256, byte_length: source.byte_length,
      ...(source.page === undefined ? {} : { page: source.page }) };
  });
  if (!sources.length || new Set(sources.map(source => source.id)).size !== sources.length) fail('OPENCODE_GO_RESULTS_ASSIGNMENT_INVALID');
  return { sources, python: absolute(assignment.python) };
}

export function normalizeOpenCodeGoResultsAssignment({ assignment, runRoot, outputPath }) {
  const root = absolute(runRoot);
  if (!/^Figures\/[A-Za-z0-9_-]+\/$/.test(assignment?.figures_dir ?? '')) fail('OPENCODE_GO_RESULTS_ASSIGNMENT_INVALID');
  const resourcesRoot = under(root, assignment.resources_root);
  const native = under(root, assignment.native_manifest_path), owned = under(root, assignment.owned_manifest_path);
  const output = under(root, outputPath), journalRoot = join(root, '.opencode-go');
  if (!native.endsWith('.json') || !owned.endsWith('.json') || new Set([native, owned, output]).size !== 3
    || [native, owned, output].some(path => inside(resourcesRoot, path) || path === resourcesRoot)
    || [resourcesRoot, native, owned].some(path => path === journalRoot || inside(journalRoot, path))) fail('OPENCODE_GO_RESULTS_ASSIGNMENT_INVALID');
  return { resources_root: resourcesRoot, native_manifest_path: native, owned_manifest_path: owned,
    ...normalizeOpenCodeGoVisualAssignment(assignment), figures_dir: assignment.figures_dir };
}

function ensureDirectory(path) {
  let parent = path;
  while (!existsSync(parent)) parent = dirname(parent);
  if (relative(realpathSync(parent), parent) || !lstatSync(parent).isDirectory()) fail('OPENCODE_GO_RESULTS_PATH_INVALID');
  mkdirSync(path, { recursive: true });
  if (relative(realpathSync(path), path)) fail('OPENCODE_GO_RESULTS_PATH_INVALID');
}

function readRegular(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || relative(realpathSync(path), path)) fail('OPENCODE_GO_RESULTS_PATH_INVALID');
  return readFileSync(path);
}

function publishOnce(path, bytes) {
  ensureDirectory(dirname(path));
  if (existsSync(path)) {
    if (!readRegular(path).equals(bytes)) fail('OPENCODE_GO_RESULTS_OUTPUT_CONFLICT');
    return;
  }
  const staging = path + '.' + randomUUID() + '.tmp';
  writeFileSync(staging, bytes, { flag: 'wx' });
  try {
    try { linkSync(staging, path); } catch (error) {
      if (error.code !== 'EEXIST' || !readRegular(path).equals(bytes)) fail('OPENCODE_GO_RESULTS_OUTPUT_CONFLICT');
    }
  } finally {
    unlinkSync(staging);
  }
}

function details(assignment, args, preview) {
  const allowed = [...Object.keys(sourceFields), ...(preview ? [] : ['id', 'filename'])];
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(key => !allowed.includes(key))) fail('OPENCODE_GO_RESULTS_ARGUMENT_INVALID');
  const source = assignment.sources.find(item => item.id === args.source_id);
  if (!source) fail('OPENCODE_GO_RESULTS_SOURCE_NOT_ASSIGNED');
  if (source.page !== undefined && args.page !== source.page) fail('OPENCODE_GO_RESULTS_PAGE_NOT_ASSIGNED');
  const pdf = extname(source.path).toLowerCase() === '.pdf';
  const validPdf = () => Number.isSafeInteger(args.page) && args.page >= 1
    && [args.media, args.figure, args.paragraph].every(value => value === undefined)
    && (args.rect === undefined || Array.isArray(args.rect) && args.rect.length === 4 && args.rect.every(Number.isFinite));
  const validDocx = () => args.page === undefined && args.rect === undefined
    && typeof args.media === 'string' && /^word\/media\/[A-Za-z0-9_.-]+\.[A-Za-z0-9]+$/.test(args.media)
    && typeof args.figure === 'string' && args.figure.trim() && args.figure.length <= 100
    && Number.isSafeInteger(args.paragraph) && args.paragraph >= 0;
  if (!(pdf ? validPdf() : validDocx())) fail('OPENCODE_GO_RESULTS_LOCATOR_INVALID');
  const extension = pdf ? '.png' : extname(args.media).toLowerCase();
  if (!formats[extension]) fail('OPENCODE_GO_RESULTS_FORMAT_UNSUPPORTED');
  const filename = preview ? 'preview' + extension : args.filename;
  const id = preview ? 'preview' : args.id;
  if (typeof filename !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(filename)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(filename)
    || extname(filename).toLowerCase() !== extension || typeof id !== 'string' || !identifier.test(id)) {
    fail('OPENCODE_GO_RESULTS_FILENAME_INVALID');
  }
  const locator = pdf ? { kind: 'pdf-page', page: args.page } : { kind: 'docx-figure', figure: args.figure, paragraph: args.paragraph };
  return { source, item: { id, filename, path: preview ? filename : assignment.figures_dir + filename, locator,
    ...(args.rect ? { rect: args.rect } : {}), ...(args.media ? { media: args.media } : {}) }, mime: formats[extension] };
}

function extractVisual(assignment, { source, item }, journal) {
  const staging = mkdtempSync(join(journal, 'extract-'));
  try {
    const request = { source_path: source.path, source_id: source.id, resources_root: staging, items: [item] };
    const execution = spawnSync(assignment.python, [extractor], {
      input: JSON.stringify(request), encoding: 'utf8', timeout: 45000, maxBuffer: 128 * 1024, windowsHide: true,
      env: Object.fromEntries(['SystemRoot', 'WINDIR', 'PATH', 'TEMP', 'TMP'].flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]]])),
    });
    if (execution.error || execution.status !== 0) fail('OPENCODE_GO_RESULTS_EXTRACTION_FAILED');
    const result = JSON.parse(execution.stdout);
    const bytes = readRegular(join(staging, item.filename));
    const row = result?.resources?.[0];
    if (row?.parent?.sha256 !== source.sha256 || row.parent.byte_length !== source.byte_length
      || !isDeepStrictEqual(row.locator, item.locator) || row.sha256 !== hash(bytes) || row.byte_length !== bytes.length) {
      fail('OPENCODE_GO_RESULTS_SOURCE_CHANGED');
    }
    return { bytes, row };
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function manifestReference(assignment, bytes) {
  return { path: assignment.owned_manifest_path, resources_root: assignment.resources_root, sha256: hash(bytes), byte_length: bytes.length };
}

function visualJournal(runRoot, journalRoot) {
  const root = absolute(runRoot), journal = under(join(root, '.opencode-go'), journalRoot);
  const path = join(journal, 'results-tools');
  ensureDirectory(path);
  return path;
}

export function executeOpenCodeGoResultsTool({ assignment, journalRoot, runRoot, name, args }) {
  const preview = name === OPEN_CODE_GO_VISUAL_READ_TOOL.function.name;
  if (!preview && (!assignment.resources_root || !OPEN_CODE_GO_RESULTS_TOOLS.some(entry => entry.function.name === name))) {
    fail('OPENCODE_GO_RESULTS_TOOL_INVALID');
  }
  const journal = visualJournal(runRoot, journalRoot);
  if (name === 'finalize_results_resources') {
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) fail('OPENCODE_GO_RESULTS_ARGUMENT_INVALID');
    ensureDirectory(assignment.resources_root);
    const resources = readdirSync(journal).filter(path => /^resource-[0-9a-f]{64}\.json$/.test(path))
      .map(path => JSON.parse(readRegular(join(journal, path)).toString('utf8')))
      .sort((a, b) => a.id.localeCompare(b.id));
    const manifest = { version: 'reading-resources-1.0', resources };
    validateReadingResources({ manifest, resourcesRoot: assignment.resources_root, sources: assignment.sources, figuresDir: assignment.figures_dir });
    const bytes = jsonBytes(manifest);
    publishOnce(assignment.native_manifest_path, bytes);
    return { resource_manifest: manifestReference(assignment, bytes) };
  }
  if (!preview && existsSync(assignment.native_manifest_path)) fail('OPENCODE_GO_RESULTS_MANIFEST_FINALIZED');
  const spec = details(assignment, args, preview);
  const { bytes, row } = extractVisual(assignment, spec, journal);
  if (preview) {
    if (bytes.length > 2 * 1024 * 1024) fail('OPENCODE_GO_RESULTS_IMAGE_TOO_LARGE');
    return { source_id: row.source_id, locator: row.locator, sha256: row.sha256, byte_length: row.byte_length,
      image_data_url: 'data:' + spec.mime + ';base64,' + bytes.toString('base64') };
  }
  const { source, item } = spec;
  row.parent = { path: source.path, sha256: source.sha256, byte_length: source.byte_length };
  row.source_path = join(assignment.resources_root, item.filename);
  const receipt = join(journal, 'resource-' + hash(spec.item.filename.toLowerCase()).slice(7) + '.json');
  if (!existsSync(receipt) && existsSync(row.source_path)) fail('OPENCODE_GO_RESULTS_OUTPUT_CONFLICT');
  publishOnce(receipt, jsonBytes(row));
  publishOnce(row.source_path, bytes);
  return { resource: row };
}

export function validateOpenCodeGoResultsSubmission({ assignment, output }) {
  const bytes = readRegular(assignment.native_manifest_path);
  const manifest = JSON.parse(bytes.toString('utf8'));
  validateReadingResources({ manifest, resourcesRoot: assignment.resources_root, sources: assignment.sources, figuresDir: assignment.figures_dir });
  if (!isDeepStrictEqual(output?.resource_manifest, manifestReference(assignment, bytes))) fail('OPENCODE_GO_RESULTS_MANIFEST_INVALID');
}
