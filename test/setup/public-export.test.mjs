import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { exportPublicApa, checkPublicApa } from '../../scripts/setup/export-public-apa.mjs';

function requireGit(t) {
  try {
    execFileSync('git', ['--version'], { stdio: 'pipe' });
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    t.skip('Git executable is unavailable');
    return false;
  }
}

async function fixture(t, files = { 'entry.mjs': 'export const ready = true;\n' }) {
  const root = await mkdtemp(join(tmpdir(), 'apa-public-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = join(root, 'source');
  await mkdir(sourceRoot);
  for (const [path, value] of Object.entries(files)) {
    await mkdir(join(sourceRoot, path, '..'), { recursive: true });
    await writeFile(join(sourceRoot, path), value);
  }
  const allowlist = { version: 1, files: Object.keys(files), directories: ['Raw', 'Wiki', 'Figures'], templates: [] };
  return { root, sourceRoot, outputRoot: join(root, 'public'), allowlist };
}

test('clean explicit export excludes private roots, personal config and Git; manifest is portable', async t => {
  const f = await fixture(t);
  for (const path of ['Raw/paper.pdf', 'Wiki/human.md', 'Figures/real.png', 'Eval/private.json', '.planning/private.md', '.git/config', 'config/apa.local.json']) {
    await mkdir(join(f.sourceRoot, path, '..'), { recursive: true });
    await writeFile(join(f.sourceRoot, path), 'PRIVATE');
  }
  const result = await exportPublicApa(f);
  assert.equal(result.ok, true);
  const manifest = JSON.parse(await readFile(join(f.outputRoot, 'apa-public-manifest.json')));
  assert.deepEqual(manifest.files.map(row => row.path), ['entry.mjs', 'Figures/.gitkeep', 'Raw/.gitkeep', 'Wiki/.gitkeep']);
  assert.ok(manifest.files.every(row => /^[a-f0-9]{64}$/.test(row.sha256)));
  assert.equal(JSON.stringify(manifest).includes(f.sourceRoot), false);
  assert.equal((await checkPublicApa({ root: f.outputRoot })).ok, true);
  await writeFile(join(f.outputRoot, 'entry.mjs'), 'changed');
  assert.equal((await checkPublicApa({ root: f.outputRoot })).ok, false);
});

test('declared empty directories receive hashed Git placeholders without replacing declared files', async t => {
  const f = await fixture(t, { 'entry.mjs': 'export {};', 'assets/.gitkeep': 'declared marker\n' });
  f.allowlist.directories.push('Clippings', 'Wiki/methods', 'assets');
  await exportPublicApa(f);
  const manifest = JSON.parse(await readFile(join(f.outputRoot, 'apa-public-manifest.json')));
  for (const path of ['Raw/.gitkeep', 'Wiki/methods/.gitkeep', 'Figures/.gitkeep', 'Clippings/.gitkeep']) {
    assert.equal(await readFile(join(f.outputRoot, path), 'utf8'), '');
    assert.match(manifest.files.find(row => row.path === path)?.sha256 ?? '', /^[a-f0-9]{64}$/);
  }
  assert.equal(await readFile(join(f.outputRoot, 'assets/.gitkeep'), 'utf8'), 'declared marker\n');
  assert.equal((await checkPublicApa({ root: f.outputRoot })).ok, true);
  await writeFile(join(f.outputRoot, 'Raw', 'private.pdf'), 'private');
  assert.equal((await checkPublicApa({ root: f.outputRoot })).ok, false);
});

test('existing output and missing declared source fail before export writes', async t => {
  const f = await fixture(t);
  await mkdir(f.outputRoot);
  await assert.rejects(exportPublicApa(f), /OUTPUT_EXISTS/);
  const other = { ...f, outputRoot: join(f.root, 'other'), allowlist: { ...f.allowlist, files: ['missing.mjs'] } };
  await assert.rejects(exportPublicApa(other), /SOURCE_MISSING/);
  await assert.rejects(readFile(join(other.outputRoot, 'apa-public-manifest.json')), /ENOENT/);
});

test('relative imports, schema refs and required local Markdown links must close', async t => {
  for (const [name, contents] of [
    ['entry.mjs', "import './missing.mjs';"],
    ['README.md', '[guide](docs/missing.md)'],
    ['Views/graph/entry.md', '![[Views/indexes/missing]]'],
    ['Schema/test.schema.json', '{"$id":"test","$ref":"missing#/value"}'],
  ]) {
    const f = await fixture(t, { [name]: contents });
    await assert.rejects(exportPublicApa(f), /DEPENDENCY_MISSING/);
  }
});

test('unsafe allowlist paths and private source selections are refused', async t => {
  const f = await fixture(t);
  for (const path of ['../secret', '.git/config', 'config/apa.local.json', 'config/backups/example-owner/adapters/example-patch/entry.mjs', 'config/backups/claude/claude.json', 'Raw/paper.pdf']) {
    await assert.rejects(exportPublicApa({ ...f, allowlist: { ...f.allowlist, files: [path] } }), /UNSAFE_PATH|PRIVATE_PATH/);
  }
});

test('public export refuses private backup directory as a directory or template target', async t => {
  const f = await fixture(t);
  for (const allowlist of [
    { ...f.allowlist, directories: [...f.allowlist.directories, 'config/backups'] },
    { ...f.allowlist, templates: [{ path: 'config/backups/claude/snapshot.json', source: 'entry.mjs' }] },
  ]) await assert.rejects(exportPublicApa({ ...f, allowlist }), /PRIVATE_PATH/);
});

test('export package defaults to the allowlisted test files in order and leaves source package unchanged', async t => {
  const original = JSON.stringify({ name: 'synthetic-export', scripts: { test: 'node --test test/**/*.test.mjs', 'test:v3': 'node --test test/v3/*.test.mjs', apa: 'node entry.mjs' } });
  const f = await fixture(t, {
    'package.json': original,
    'entry.mjs': 'export {};',
    'test/v3/z.test.mjs': 'export {};',
    'test/setup/setup.test.mjs': 'export {};',
    'test/v3/a.test.mjs': 'export {};',
  });
  await exportPublicApa(f);
  const projected = JSON.parse(await readFile(join(f.outputRoot, 'package.json')));
  assert.equal(projected.scripts.test, 'node --test test/v3/z.test.mjs test/setup/setup.test.mjs test/v3/a.test.mjs');
  assert.equal(projected.scripts['test:v3'], 'node --test test/v3/z.test.mjs test/v3/a.test.mjs');
  assert.equal(projected.scripts.apa, 'node entry.mjs');
  assert.equal(await readFile(join(f.sourceRoot, 'package.json'), 'utf8'), original);
});

test('an explicit test selection retains its order and can be empty', async t => {
  const f = await fixture(t, {
    'package.json': '{"scripts":{}}',
    'test/v3/a.test.mjs': 'export {};',
    'test/setup/setup.test.mjs': 'export {};',
    'test/v3/z.test.mjs': 'export {};',
  });
  f.allowlist.tests = ['test/v3/z.test.mjs', 'test/v3/a.test.mjs'];
  await exportPublicApa(f);
  const selected = JSON.parse(await readFile(join(f.outputRoot, 'package.json')));
  assert.equal(selected.scripts.test, 'node --test test/v3/z.test.mjs test/v3/a.test.mjs');
  assert.equal(selected.scripts['test:v3'], 'node --test test/v3/z.test.mjs test/v3/a.test.mjs');

  f.allowlist.tests = [];
  const emptyRoot = join(f.root, 'public-empty');
  await exportPublicApa({ ...f, outputRoot: emptyRoot });
  const empty = JSON.parse(await readFile(join(emptyRoot, 'package.json')));
  assert.equal(empty.scripts.test, 'node --test ');
  assert.equal(empty.scripts['test:v3'], 'node --test ');
});

test('current public export includes query and topic entries with their regression suites without personal answers', async t => {
  const root = await mkdtemp(join(tmpdir(), 'apa-public-query-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
  const outputRoot = join(root, 'public');
  await exportPublicApa({ sourceRoot, outputRoot });
  const manifest = JSON.parse(await readFile(join(outputRoot, 'apa-public-manifest.json'), 'utf8'));
  const paths = new Set(manifest.files.map(row => row.path));
  for (const path of ['.gitattributes', 'Templates/apa-public/.gitattributes', '.agents/skills/apa-query/SKILL.md', '.agents/skills/apa-query/agents/openai.yaml',
    '.agents/skills/apa-query/references/query.md', '.agents/skills/apa-query/references/topics.md',
    '.agents/skills/apa-query/references/contracts-and-tools.md', '.agents/skills/apa-query/references/writing.md',
    '.agents/skills/apa-query/references/configuration.md',
    'scripts/apa-query.mjs', 'scripts/v3/library-query.mjs', 'scripts/v3/current-vault-content.mjs',
    'scripts/v3/obsidian-graph-sync.mjs', 'test/v3/current-vault-content.test.mjs',
    'prompts/v3/role-reply-1.0.md', 'prompts/v3/science-index-1.0.md', 'prompts/v3/translation-1.0.md', 'scripts/v3/role-reply-contract.mjs',
    'scripts/v3/science-controller.mjs', 'test/v3/science-controller.test.mjs',
    'scripts/lib/apa-host-capabilities.mjs', 'scripts/lib/apa-host-achievement.mjs', 'test/setup/apa-host-capabilities.test.mjs',
    'scripts/lib/apa-setup-issues.mjs', 'test/setup/apa-setup-issues.test.mjs',
    'test/v3/library-query.test.mjs', 'test/v3/library-query-cli.test.mjs',
    'test/v3/library-query-request.test.mjs', 'test/v3/library-query-request-cli.test.mjs',
    'scripts/v3/topic-library.mjs', 'scripts/v3/topic-publication.mjs', 'Schema/phase24/topic.schema.json',
    'test/v3/helpers/topic-fixtures.mjs', 'test/v3/topic-saving.test.mjs', 'test/v3/topic-publication.test.mjs',
    'test/v3/topic-update.test.mjs', 'test/v3/topic-cancellation.test.mjs']) {
    assert.ok(paths.has(path), 'Export is missing query dependency: ' + path);
  }
  const pkg = JSON.parse(await readFile(join(outputRoot, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.test, /test\/v3\/library-query\.test\.mjs/);
  assert.match(pkg.scripts.test, /test\/v3\/library-query-cli\.test\.mjs/);
  assert.match(pkg.scripts.test, /test\/v3\/library-query-request\.test\.mjs/);
  assert.match(pkg.scripts.test, /test\/v3\/library-query-request-cli\.test\.mjs/);
  assert.match(pkg.scripts.test, /test\/v3\/topic-saving\.test\.mjs/);
  assert.match(pkg.scripts.test, /test\/v3\/topic-publication\.test\.mjs/);
  assert.match(pkg.scripts.test, /test\/v3\/topic-update\.test\.mjs/);
  assert.match(pkg.scripts.test, /test\/v3\/topic-cancellation\.test\.mjs/);
  assert.match(pkg.scripts.test, /test\/v3\/science-controller\.test\.mjs/);
  assert.match(pkg.scripts.test, /test\/setup\/apa-host-capabilities\.test\.mjs/);
  assert.equal(paths.has('config/apa.local.json'), false);
  assert.equal([...paths].some(path => path.startsWith('config/backups/')), false);
  assert.equal([...paths].some(path => /^(?:Eval\/|\.planning\/|\.apa-v3\/)/.test(path)), false);
  for (const name of ['academic-paper-analysis', 'apa-query', 'apa-setup']) assert.ok(paths.has(`.claude/skills/${name}/SKILL.md`), 'Export is missing Claude Code entry: ' + name);
  assert.equal([...paths].some(path => /^\.claude\/skills\/apa-(?:push|review)\//.test(path)), false);
  for (const [path, recovery] of [
    ['AGENTS.md', /Recover existing 2\.2, 2\.3 and 2\.4 runs and prepared batches from their own frozen bindings and snapshots/],
    ['README.md', /已有 2\.2／2\.3／2\.4 运行与已准备批次继续使用各自冻结的版本、模型、预算和代码快照/],
    ['docs/apa-v3/current-contracts.md', /已有 2\.2／2\.3／2\.4 运行及已准备批次按各自冻结版本恢复/]
  ]) {
    const text = await readFile(join(outputRoot, path), 'utf8');
    assert.match(text, /configured-reading-2\.4/, path);
    assert.match(text, /reading-editor-1\.5/, path);
    assert.match(text, recovery, path);
    assert.doesNotMatch(text, /(?:freeze|使用|冻结) `configured-reading-2\.[01]`/, path);
  }
  for (const path of [...paths].filter(path => path.startsWith('Wiki/'))) {
    assert.match(path, /\/\.gitkeep$/);
    assert.equal((await readFile(join(outputRoot, path))).length, 0, 'Only empty directory placeholders may be exported from Wiki');
  }
  assert.equal((await checkPublicApa({ root: outputRoot })).ok, true);
});

test('public Git checkout preserves manifest-bound LF and CRLF bytes with autocrlf enabled', async t => {
  if (!requireGit(t)) return;
  const f = await fixture(t, { 'README.md': 'Synthetic public guide.\n', 'config/environment.json': '{"version":1}\r\n' });
  const template = await readFile(new URL('../../Templates/apa-public/.gitattributes', import.meta.url));
  await writeFile(join(f.sourceRoot, 'attributes.template'), template);
  f.allowlist.templates.push({ source: 'attributes.template', path: '.gitattributes' });
  await exportPublicApa(f);
  const git = (...args) => execFileSync('git', ['-c', 'core.autocrlf=true', '-c', 'core.safecrlf=false', ...args], { cwd: f.outputRoot, stdio: 'pipe' });
  git('init', '--quiet');
  git('add', '--all');
  const checkoutRoot = join(f.root, 'checkout');
  await mkdir(checkoutRoot);
  git('checkout-index', '--all', '--prefix=' + checkoutRoot.replaceAll('\\', '/') + '/');
  for (const name of ['README.md', 'config/environment.json', 'apa-public-manifest.json']) {
    assert.deepEqual(await readFile(join(checkoutRoot, name)), await readFile(join(f.outputRoot, name)), name);
  }
  assert.equal((await checkPublicApa({ root: checkoutRoot })).ok, true);
});

test('public allowlist runs every exported test suite', async t => {
  const root = await mkdtemp(join(tmpdir(), 'apa-public-tests-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outputRoot = join(root, 'public');
  await exportPublicApa({ outputRoot });
  const spec = JSON.parse(await readFile(new URL('../../config/apa-public-files.json', import.meta.url), 'utf8'));
  const manifest = JSON.parse(await readFile(join(outputRoot, 'apa-public-manifest.json'), 'utf8'));
  const packageJson = JSON.parse(await readFile(join(outputRoot, 'package.json'), 'utf8'));
  const tests = new Set(manifest.files.filter(row => row.path.endsWith('.test.mjs')).map(row => row.path));
  const ordered = spec.files.filter(path => tests.has(path));
  assert.equal(ordered.length, tests.size);
  assert.deepEqual(packageJson.scripts.test.split(' '), ['node', '--test', ...ordered]);
  assert.deepEqual(packageJson.scripts['test:v3'].split(' '), ['node', '--test', ...ordered.filter(path => path.startsWith('test/v3/'))]);
});

test('public export permits only new 2.4 readings and retains frozen compatibility prompts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'apa-public-prompts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outputRoot = join(root, 'public');
  await exportPublicApa({ outputRoot });
  const prompts = await readdir(join(outputRoot, 'prompts', 'v3'));
  for (const file of ['reading-editor-1.4.md', 'reading-editor-1.5.md', 'reading-configured-2.2.md', 'science-configured-2.2.md', 'reading-configured-2.3.md', 'science-configured-2.3.md', 'reading-configured-2.4.md', 'science-configured-2.4.md', 'science-index-1.0.md', 'science-index-1.1.md']) assert.ok(prompts.includes(file), file);
  assert.ok(!prompts.includes('reading-editor-1.3.md'));
  for (const file of ['AGENTS.md', 'CLAUDE.md', '.agents/skills/academic-paper-analysis/SKILL.md']) {
    const rules = await readFile(join(outputRoot, file), 'utf8');
    assert.match(rules, /readings use `configured-reading-2\.4` exclusively/);
    assert.doesNotMatch(rules, /(?:explicitly select|Explicit selection of) `configured-reading-2\.3`/);
  }
  const { pathToFileURL } = await import('node:url');
  const policy = await import(pathToFileURL(join(outputRoot, 'scripts/lib/reading-profiles.mjs')).href);
  assert.equal(policy.DEFAULT_CONFIGURED_INSTRUCTION_PROFILE, 'configured-reading-2.4');
  assert.equal(policy.configuredReadingProfile('configured-reading-2.4', { creating: true }).editor, 'reading-editor-1.5');
  for (const version of ['2.2', '2.3']) {
    assert.throws(() => policy.configuredReadingProfile('configured-reading-' + version, { creating: true }),
      { code: 'READING_BINDING_RETIRED' });
    assert.ok(policy.configuredReadingProfile('configured-reading-' + version));
  }
});

test('public Git clone preserves source placeholders without tracking local papers and process files', async t => {
  if (!requireGit(t)) return;
  const root = await mkdtemp(join(tmpdir(), 'apa-public-git-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const outputRoot = join(root, 'public');
  await exportPublicApa({ outputRoot });
  for (const path of ['Clippings/a.pdf', 'Raw/a.pdf', 'Eval/x.json', '.planning/x.md',
    '.apa-v3/phase22/history/x.json', '.apa-v3/phase22/runs/x.json', '.apa-v3/phase22/transactions/x.json']) {
    await mkdir(join(outputRoot, path, '..'), { recursive: true });
    await writeFile(join(outputRoot, path), 'Synthetic local file');
  }
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' });
  git(outputRoot, 'init', '--quiet');
  git(outputRoot, 'add', '-A');
  const staged = git(outputRoot, 'ls-files', '-z').split('\0');
  assert.deepEqual(staged.filter(path => /^(?:Clippings|Raw|Eval|\.planning|\.apa-v3)\//.test(path)), ['Clippings/.gitkeep', 'Raw/.gitkeep']);
  git(outputRoot, '-c', 'user.name=APA export test', '-c', 'user.email=apa-test@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=' + join(root, 'hooks'), 'commit', '--quiet', '-m', 'Synthetic public export');
  const cloneRoot = join(root, 'clone.git');
  const checkoutRoot = join(root, 'checkout');
  // Keep Git metadata beside the checkout so the exporter can check just the distributable tree.
  git(root, 'clone', '--quiet', '--bare', outputRoot, cloneRoot);
  await mkdir(checkoutRoot);
  git(checkoutRoot, '--git-dir=' + cloneRoot, '--work-tree=' + checkoutRoot, 'checkout', '--force', 'HEAD');
  const checked = await checkPublicApa({ root: checkoutRoot });
  assert.equal(checked.ok, true, checked.errors.join('\n'));
});
