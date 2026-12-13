import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, linkSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { validateReadingResources } from '../../scripts/v3/reading-resources.mjs';

const hash = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
test('resource registry validates source and image fingerprints and unique targets', async () => {
  const module = await import('../../scripts/v3/reading-resources.mjs').catch(() => ({}));
  assert.equal(typeof module.validateReadingResources, 'function');
  const root = mkdtempSync(join(tmpdir(), 'apa-resources-'));
  const output = join(root, 'output'); mkdirSync(output);
  const parent = join(root, 'source.docx'), image = join(output, 'figure.png');
  writeFileSync(parent, 'source'); writeFileSync(image, 'image');
  const source = { id: 'supplement', path: parent, sha256: hash('source'), byte_length: 6 };
  const row = { id: 'fig-s4', source_id: source.id, locator: { kind: 'docx-figure', figure: 'S4', paragraph: 4 }, source_path: image, path: 'Figures/paper/fig-s4.png', sha256: hash('image'), byte_length: 5, parent: { path: parent, sha256: source.sha256, byte_length: 6 } };
  const args = { manifest: { version: 'reading-resources-1.0', resources: [row] }, resourcesRoot: output, sources: [source] };
  assert.equal(module.validateReadingResources(args).length, 1);
  const bytes = JSON.stringify(args.manifest);
  const ref = { path: join(root, 'resources.json'), resources_root: output, byte_length: Buffer.byteLength(bytes), sha256: hash(bytes) };
  writeFileSync(ref.path, bytes);
  const presentation = { sources: [{ id: source.id, path: 'source.docx' }], visuals: [structuredClone(row)] };
  const resolve = (overrides = {}) => module.resolveVisualSources({ presentation, ref, sources: [source],
    vaultRoot: root, originals: presentation.visuals, ...overrides });
  assert.equal(resolve().visuals[0].source_path, 'source.docx');
  assert.equal(presentation.visuals[0].source_path, image);
  assert.throws(() => resolve({ ref: { ...ref, sha256: hash('changed') } }), /RF_RESOURCE_INVALID/);
  for (const patch of [{ source_path: parent }, { source_id: 'other' }, { path: 'Figures/b.png' },
    { locator: { ...row.locator, paragraph: 6 } }]) {
    const visuals = [{ ...row, ...patch }];
    assert.throws(() => resolve({ originals: visuals, presentation: { ...presentation, visuals } }), /RF_RESOURCE_INVALID/);
  }
  assert.throws(() => module.validateReadingResources({ ...args, manifest: { ...args.manifest, resources: [row, { ...row, id: 'fig-s5' }] } }));
  assert.throws(() => module.validateReadingResources({ ...args, manifest: { ...args.manifest, resources: [{ ...row, source_path: parent }] } }));
  assert.throws(() => module.validateReadingResources({ ...args, manifest: { ...args.manifest, resources: [{ ...row, locator:{kind:'pdf-page',page:1} }] } }));
  const external = join(root,'external.png'); writeFileSync(external,'image');
  const linked = join(output,'hardlink.png'); linkSync(external,linked);
  assert.throws(() => module.validateReadingResources({ ...args, manifest: { ...args.manifest, resources: [{ ...row, source_path:linked }] } }));
  const link = join(output, 'link');
  try {
    symlinkSync(root, link, 'junction');
    assert.throws(() => module.validateReadingResources({ ...args, manifest: { ...args.manifest, resources: [{ ...row, source_path: join(link, 'source.docx'), sha256: source.sha256, byte_length: 6 }] } }));
  } catch (error) {
    if (error.code !== 'EPERM') throw error;
  }
  writeFileSync(parent, 'drift');
  assert.throws(() => module.validateReadingResources(args));
});

test('resource registry requires one filename in the assigned run directory and preserves legacy layouts', async t => {
  const { validateReadingResources } = await import('../../scripts/v3/reading-resources.mjs');
  const root = mkdtempSync(join(tmpdir(), 'apa-run-figures-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parentPath = join(root, 'source.pdf'), resourcesRoot = join(root, 'output');
  mkdirSync(resourcesRoot);
  const imagePath = join(resourcesRoot, 'figure.png');
  writeFileSync(parentPath, 'source'); writeFileSync(imagePath, 'image');
  const parent = { path: parentPath, sha256: hash('source'), byte_length: 6 };
  const row = { id: 'fig-1', source_id: 'paper', source_path: imagePath, sha256: hash('image'), byte_length: 5,
    parent, locator: { kind: 'pdf-page', page: 1 } };
  const args = path => ({ manifest: { version: 'reading-resources-1.0', resources: [{ ...row, path }] },
    resourcesRoot, sources: [{ id: 'paper', ...parent }] });
  const figuresDir = 'Figures/run-a/';
  assert.equal(validateReadingResources({ ...args(figuresDir + '图.png'), figuresDir })[0].path, figuresDir + '图.png');
  for (const path of ['Figures/figure.png', 'Figures/run-ab/figure.png', 'Figures/run-a/nested/figure.png']) {
    assert.throws(() => validateReadingResources({ ...args(path), figuresDir }), /RF_RESOURCE_INVALID/);
    assert.equal(validateReadingResources(args(path))[0].path, path);
  }
});

test('resource tool crops arbitrary PDF pages and rejects out-of-bounds crop', () => {
  const root = mkdtempSync(join(tmpdir(), 'apa-pdf-'));
  const source = join(root, 'source.pdf'), output = join(root, 'out'); mkdirSync(output);
  const create = spawnSync('python', ['-c', 'import fitz,sys; d=fitz.open(); d.new_page(width=100,height=100); d.new_page(width=100,height=100); d.save(sys.argv[1])', source], { encoding: 'utf8' });
  assert.equal(create.status, 0, create.stderr);
  const request = { source_id: 'paper', source_path: source, resources_root: output, items: [{ id: 'fig-2', locator: { kind: 'pdf-page', page: 2 }, rect: [0, 0, 50, 50], filename: 'fig-2.png', path: 'Figures/paper/fig-2.png' }] };
  const run = () => spawnSync('python', ['scripts/lib/reading-resource-tool.py'], { input: JSON.stringify(request), encoding: 'utf8' });
  const result = run(); assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).resources[0].locator.page, 2);
  request.items[0].filename = 'bad.png'; request.items[0].rect = [0, 0, 101, 50];
  assert.notEqual(run().status, 0);
});

test('resource tool extracts requested DOCX media into a recorded output', () => {
  const root = mkdtempSync(join(tmpdir(), 'apa-docx-'));
  const source = join(root, 'source.docx'), output = join(root, 'out'); mkdirSync(output);
  const create = spawnSync('python', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1],"w"); z.writestr("word/media/image1.png",b"image"); z.writestr("word/media/image2.png",b"second"); z.close()', source]);
  assert.equal(create.status, 0);
  const request = { source_id: 'supplement', source_path: source, resources_root: output, items: [{ id: 'fig-s4', locator: { kind: 'docx-figure', figure: 'S4', paragraph: 4 }, media: 'word/media/image1.png', filename: 'fig-s4.png', path: 'Figures/paper/fig-s4.png' }] };
  request.items.push({ id: 'fig-s5', locator: { kind: 'docx-figure', figure: 'S5', paragraph: 5 }, media: 'word/media/image2.png', filename: 'fig-s5.png', path: 'Figures/paper/fig-s5.png' });
  const run = spawnSync('python', ['scripts/lib/reading-resource-tool.py'], { input: JSON.stringify(request), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const manifest = JSON.parse(run.stdout);
  assert.equal(manifest.resources.length, 2);
  assert.equal(manifest.resources[0].sha256, hash('image'));
});

const createPdf = (source, pages = 1) => spawnSync('python', ['-c', `import fitz,sys; d=fitz.open(); [d.new_page(width=100,height=100) for _ in range(${pages})]; d.save(sys.argv[1])`, source], { encoding: 'utf8' });

test('native CLI, bytecode-disabled import and Go runpy preserve the frozen resource tools', t => {
  const root = mkdtempSync(join(tmpdir(), 'apa-resource-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const code = join(root, 'snapshot');
  const helperFile = 'lib/reading-resource-tool.py';
  const goFile = 'v3/opencode-go-results-resource.py';
  for (const dir of ['lib', 'v3']) mkdirSync(join(code, dir), { recursive: true });
  for (const file of [helperFile, goFile]) copyFileSync(join('scripts', file), join(code, file));
  function inventory() {
    return readdirSync(code, { recursive: true, withFileTypes: true }).map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [path, entry.isDirectory() ? null : hash(readFileSync(path))];
    }).sort(([a], [b]) => a.localeCompare(b));
  }
  const baseline = inventory();
  const source = join(root, 'source.pdf');
  const created = createPdf(source);
  assert.equal(created.status, 0, created.stderr);
  const bytes = readFileSync(source);
  const sources = [{ id: 'paper', path: source, sha256: hash(bytes), byte_length: bytes.length }];
  const env = { ...process.env };
  delete env.PYTHONDONTWRITEBYTECODE;
  delete env.PYTHONPYCACHEPREFIX;
  const loadHelper = [
    'import importlib.util, sys',
    'spec = importlib.util.spec_from_file_location("reading_resource", sys.argv[1])',
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'assert callable(module.extract)',
  ].join('\n');
  const loaded = spawnSync('python', ['-B', '-c', loadHelper, join(code, helperFile)], { env, encoding: 'utf8' });
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.deepEqual(inventory(), baseline);

  for (const [name, args] of [['native', ['-B', join(code, helperFile)]], ['go', [join(code, goFile)]]]) {
    const resourcesRoot = join(root, name);
    mkdirSync(resourcesRoot);
    const item = { id: 'fig-1', locator: { kind: 'pdf-page', page: 1 }, rect: [0, 0, 50, 50],
      filename: 'fig-1.png', path: 'Figures/paper/fig-1.png' };
    const request = { source_id: 'paper', source_path: source, resources_root: resourcesRoot, items: [item] };
    const result = spawnSync('python', args, { input: JSON.stringify(request), env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    const rows = validateReadingResources({ manifest: JSON.parse(result.stdout), resourcesRoot, sources, figuresDir: 'Figures/paper/' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].path, item.path);
    assert.deepEqual(rows[0].locator, item.locator);
    const png = readFileSync(rows[0].source_path);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), 100);
    assert.equal(png.readUInt32BE(20), 100);
    assert.deepEqual(inventory(), baseline);
  }
});

test('resource tool round-trips non-ASCII paths under a non-UTF-8 locale', t => {
  const base = mkdtempSync(join(tmpdir(), 'apa-utf8-')), root = join(base, '文献资料');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const source = join(root, '主文.pdf'), output = join(root, '输出'); mkdirSync(output, { recursive: true });
  assert.equal(createPdf(source).status, 0);
  const request = { source_id: 'paper', source_path: source, resources_root: output, items: [{ id: 'fig-1', locator: { kind: 'pdf-page', page: 1 }, filename: 'figure-1.png', path: 'Figures/paper/figure-1.png' }] };
  const run = spawnSync('python', ['scripts/lib/reading-resource-tool.py'], { input: JSON.stringify(request), encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'gbk', PYTHONUTF8: '0' } });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.resources[0].source_path, join(output, 'figure-1.png'));
  assert.equal(out.resources[0].parent.path, source);
});

test('resource tool writes nothing when a later item fails', t => {
  const root = mkdtempSync(join(tmpdir(), 'apa-atomic-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source.pdf'), output = join(root, 'out'); mkdirSync(output);
  assert.equal(createPdf(source).status, 0);
  const valid = { id: 'fig-1', locator: { kind: 'pdf-page', page: 1 }, filename: 'fig-1.png', path: 'Figures/paper/fig-1.png' };
  const run = items => spawnSync('python', ['scripts/lib/reading-resource-tool.py'], { input: JSON.stringify({ source_id: 'paper', source_path: source, resources_root: output, items }), encoding: 'utf8' });
  const first = run([valid, { id: 'fig-2', locator: { kind: 'pdf-page', page: 99 }, filename: 'fig-2.png', path: 'Figures/paper/fig-2.png' }]);
  assert.notEqual(first.status, 0);
  assert.deepEqual(readdirSync(output), []);
  const second = run([valid]);
  assert.equal(second.status, 0, second.stderr);
});

test('resource tool accepts a UTF-8 BOM request', t => {
  const root = mkdtempSync(join(tmpdir(), 'apa-bom-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'source.pdf'), output = join(root, 'out'); mkdirSync(output);
  assert.equal(createPdf(source).status, 0);
  const request = { source_id: 'paper', source_path: source, resources_root: output, items: [] };
  const run = spawnSync('python', ['scripts/lib/reading-resource-tool.py'], { input: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(request))]) });
  assert.equal(run.status, 0, String(run.stderr));
});
