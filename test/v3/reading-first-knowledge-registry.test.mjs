import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readCommittedReadingFirstKnowledgeRegistry, assertCommittedReadingFirstKnowledgeRegistry, inspectCommittedReadingFirstRegistry, readCommittedReadingFirstRegistryResource, readKnowledgeRegistryRow, prepareReadingKnowledgeCatalog, readReadingKnowledgeCatalog, readReadingKnowledgeCatalogEntry, searchReadingKnowledgeCatalog } from '../../scripts/v3/reading-first-knowledge-registry.mjs';
import { readingFirstIndexFixture } from './helpers/reading-first-index-fixtures.mjs';
import { saveReadingFirstPair } from './helpers/reading-first-index-fixtures.mjs';
import { fingerprintV3Json } from '../../scripts/v3/semantic-package-validator.mjs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runKnowledgeRoleTool } from '../../scripts/opencode-apa-plugin/bridge-review-worker.mjs';

test('current registry consumes edited shared content and preserves it in a later candidate', async t => {
  const f = await readingFirstIndexFixture(t), built = await f.build();
  await f.save(built);
  const nodePath = f.manifest.targets.support[0].path;
  const nodeFile = join(f.vaultRoot, nodePath);
  const edited = (await readFile(nodeFile, 'utf8')).replace('Only sharedknowledgeneedle is explained here.', 'Human revised explanation remains.');
  await writeFile(nodeFile, edited);
  const registry = await readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.vaultRoot, policy: 'current-shared-nodes-1.0' });
  assert.equal(registry[0].content, edited);
  assert.match(registry[0].content_sha256, /^sha256:[a-f0-9]{64}$/);
  const later = await readingFirstIndexFixture(t, { suffix: 'b', vaultRoot: f.vaultRoot, knowledgeRegistry: registry });
  assert.match(later.rendered.supportNotes[0].content, /Human revised explanation remains\./);
  assert.ok(!later.rendered.supportNotes[0].content.includes('Only sharedknowledgeneedle is explained here.'));
  assert.equal(await readFile(nodeFile, 'utf8'), edited);
});

test('editing an unrelated node after registry capture leaves the actual reused node usable', async t => {
  const f = await readingFirstIndexFixture(t), built = await f.build();
  await f.save(built);
  const first = f.manifest.targets.support[0].path, second = 'Wiki/methods/another.md';
  const bytes = Buffer.from((await readFile(join(f.vaultRoot, first), 'utf8'))
    .replace('knowledge_id: rate', 'knowledge_id: other').replace('canonical_key: synthetic-rate', 'canonical_key: other-key'));
  await writeFile(join(f.vaultRoot, second), bytes);
  const generation = structuredClone(built.generation);
  generation.shared_nodes.push({ entity_id: 'other', path: second });
  generation.objects.push({ kind: 'support', path: second, sha256: 'sha256:' + createHash('sha256').update(bytes).digest('hex') });
  const index = structuredClone(built.index); index.active_fingerprint = fingerprintV3Json(generation);
  await saveReadingFirstPair(f.vaultRoot, generation, index);
  const registry = await readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.vaultRoot, policy: 'current-shared-nodes-1.0' });
  await writeFile(join(f.vaultRoot, second), Buffer.concat([bytes, Buffer.from('\nUnrelated user edit.\n')]));
  assert.doesNotThrow(() => assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.vaultRoot, registry, paths: [first] }));
  assert.throws(() => assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.vaultRoot, registry, paths: [second] }), /P23_CURRENT_CHANGED/);
  await writeFile(join(f.vaultRoot, second), 'invalid metadata');
  const partial = await readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.vaultRoot, policy: 'current-shared-nodes-1.0' });
  assert.equal(partial.find(row => row.path === second).unavailable, true);
  assert.equal((await readingFirstIndexFixture(t, { suffix: 'b', vaultRoot: f.vaultRoot, knowledgeRegistry: partial })).rendered.supportNotes[0].path, first);
});

test('registry metadata and resource access bind only current registered assets', async t => {
  const f = await readingFirstIndexFixture(t), built = await f.build();
  await f.save(built);
  const registry = await readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.vaultRoot, policy: 'current-shared-nodes-1.0' });
  const meta = inspectCommittedReadingFirstRegistry({ vaultRoot: f.vaultRoot, registry });
  assert.equal(meta.generation_id, f.generation.generation_id);
  assert.deepEqual(meta.paper_paths.sort(), Object.values(f.paper.paths).sort());
  const asset = f.files.find(row => row.kind === 'asset');
  assert.deepEqual(meta.asset_paths.sort(), f.files.filter(row => row.kind === 'asset').map(row => row.path).sort());
  assert.deepEqual(readCommittedReadingFirstRegistryResource({ vaultRoot: f.vaultRoot, registry, path: asset.path }).bytes, asset.bytes);
  assert.throws(() => readCommittedReadingFirstRegistryResource({ vaultRoot: f.vaultRoot, registry, path: f.paper.paths.en }), /RF_KNOWLEDGE_REGISTRY_ASSET_UNREGISTERED/);
  assert.throws(() => assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.vaultRoot, registry, policy: 'committed-generation-1.0' }), /RF_KNOWLEDGE_REGISTRY_NOT_TRUSTED/);
  await writeFile(join(f.vaultRoot, asset.path), 'changed');
  assert.throws(() => readCommittedReadingFirstRegistryResource({ vaultRoot: f.vaultRoot, registry, path: asset.path }), error => error.code === 'P22_OBJECT_HASH_MISMATCH' && error.details.path === asset.path);
});

test('registry snapshot rejects stale pair bytes', async t => {
  const f = await readingFirstIndexFixture(t), built = await f.build();
  await f.save(built);
  const original = await readFile(join(f.vaultRoot, '.apa-v3/phase22/COMMITTED.json'));
  const registry = await readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.vaultRoot, policy: 'current-shared-nodes-1.0' });
  const index = JSON.parse(original.toString()).index.path;
  await writeFile(join(f.vaultRoot, index), 'broken');
  assert.throws(() => inspectCommittedReadingFirstRegistry({ vaultRoot: f.vaultRoot, registry }), /P22_COMMIT_PAIR_HASH_MISMATCH/);
  await assert.rejects(readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.vaultRoot, policy: 'current-shared-nodes-1.0' }), /RF_KNOWLEDGE_REGISTRY_COMMITTED_INVALID/);
});

test('registry reads only verified committed shared nodes and is consumable by a later reading', async t => {
  const f = await readingFirstIndexFixture(t), built = await f.build();
  await f.save(built);
  const orphan = join(f.vaultRoot, 'Wiki/methods/orphan.md');
  await mkdir(dirname(orphan), { recursive: true });
  await writeFile(orphan, '---\nknowledge_id: orphan\npipeline_version: "3.0"\n---\n');

  const registry = await readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: f.vaultRoot });
  assert.equal(registry.length, 1);
  const row = registry[0], old = f.rendered.supportNotes[0];
  assert.equal(row.path, old.path);
  assert.equal(row.id, 'rate');
  assert.equal(row.canonical_key, 'synthetic-rate');
  assert.equal(row.language, 'multilingual');
  assert.ok(row.aliases.includes('SyntheticRateAlias'));
  assert.equal(row.content, old.content);
  assert.ok(!registry.some(item => item.id === 'orphan'));

  const later = await readingFirstIndexFixture(t, { suffix: 'b', vaultRoot: f.vaultRoot, knowledgeRegistry: registry });
  assert.equal(later.rendered.supportNotes[0].path, old.path);
  assert.match(later.rendered.supportNotes[0].content, /Only sharedknowledgeneedle is explained here/);
  assert.match(later.rendered.supportNotes[0].content, /这里专门解释共享知识检索词/);
});

test('registry distinguishes an uninitialized vault from a corrupt commit pointer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rf-knowledge-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const empty = await readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: root });
  assert.deepEqual(empty, []);
  assert.doesNotThrow(() => assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot: root, registry: empty }));
  assert.throws(() => assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot: root, registry: structuredClone(empty) }), /RF_KNOWLEDGE_REGISTRY_NOT_TRUSTED/);
  const marker = join(root, '.apa-v3/phase22/COMMITTED.json');
  await mkdir(dirname(marker), { recursive: true });
  await writeFile(marker, '{broken');
  assert.throws(() => assertCommittedReadingFirstKnowledgeRegistry({ vaultRoot: root, registry: empty }), /RF_KNOWLEDGE_REGISTRY_NOT_TRUSTED/);
  await assert.rejects(readCommittedReadingFirstKnowledgeRegistry({ vaultRoot: root }), /RF_KNOWLEDGE_REGISTRY_COMMITTED_INVALID/);
});

test('definition extraction preserves both languages and excludes markers, navigation and applications', () => {
  const content = ['---', 'knowledge_id: chart-forest-plot', 'aliases: []', '---', '# 森林图 / Forest plot', '',
    '<!-- AUTO:START shared-knowledge -->', '<!-- KNOWLEDGE_STATE eyJpdGVtIjp7InRpdGxlIjpudWxsfX0= -->',
    '[中文](#中文) · [English](#English)', '', '## 中文', '', '森林图显示估计值与区间（$x ± 2s$）。', '',
    '## English', '', 'Forest plots show condition-specific estimates and intervals.', '',
    '## Paper applications', '', 'Application must never enter the definition.'].join('\n');
  const row = readKnowledgeRegistryRow({ path: 'Wiki/methods/森林图.md', content, entityId: 'synthetic-forest' });
  assert.equal(row.definitions_by_language['zh-CN'], '森林图显示估计值与区间（$x ± 2s$）。');
  assert.equal(row.definitions_by_language.en, 'Forest plots show condition-specific estimates and intervals.');
  assert.equal(row.title_en, 'Forest plot');
  assert.ok(row.definitions.every(definition => !/KNOWLEDGE_STATE|Application must|\(#/u.test(definition)));
});

test('science catalogue pins the query, page version and registered identity to one run', async t => {
  const f = await readingFirstIndexFixture(t), built = await f.build();
  await f.save(built);
  const runRoot = join(f.vaultRoot, 'synthetic-run');
  await mkdir(runRoot);
  const args = { runRoot, runId: 'synthetic-run', vaultRoot: f.vaultRoot };
  const descriptor = await prepareReadingKnowledgeCatalog(args);
  assert.deepEqual(await prepareReadingKnowledgeCatalog(args), descriptor);
  const catalog = await readReadingKnowledgeCatalog({ ...args, descriptor });
  assert.equal(descriptor.count, 1);
  const [match] = searchReadingKnowledgeCatalog(catalog, 'SyntheticRateAlias');
  assert.ok(match.reasons.includes('alias'));
  const [ordinary] = searchReadingKnowledgeCatalog(catalog, 'sharedknowledgeneedle');
  assert.equal(ordinary.path, match.path);
  const params = { ...args, catalog, path: match.path, expectedSha256: match.content_sha256 };
  assert.match((await readReadingKnowledgeCatalogEntry(params)).content, /sharedknowledgeneedle/u);
  await assert.rejects(readReadingKnowledgeCatalogEntry({ ...params, expectedSha256: 'wrong' }), /RF_KNOWLEDGE_CATALOG_ENTRY_VERSION_REQUIRED/);
  await assert.rejects(readReadingKnowledgeCatalogEntry({ ...params, path: 'Wiki/other/private.md' }), /RF_KNOWLEDGE_CATALOG_ENTRY_UNASSIGNED/);
  await assert.rejects(readReadingKnowledgeCatalog({ ...args, runId: 'other-run', descriptor }), /RF_KNOWLEDGE_CATALOG_INVALID/);
  await writeFile(join(f.vaultRoot, match.path), match.content ?? (await readFile(join(f.vaultRoot, match.path), 'utf8')) + '\nCurrent human edit.');
  await assert.rejects(readReadingKnowledgeCatalogEntry(params), /RF_KNOWLEDGE_CATALOG_ENTRY_CHANGED/);
  await writeFile(join(runRoot, descriptor.reference.path), '{}');
  await assert.rejects(readReadingKnowledgeCatalog({ ...args, descriptor }), /RF_KNOWLEDGE_CATALOG_CHANGED/);
});

test('role lookup returns bounded queries, pinned current text and every assigned comparison page', async t => {
  const f = await readingFirstIndexFixture(t), built = await f.build();
  await f.save(built);
  const runRoot = join(f.vaultRoot, 'synthetic-knowledge-role');
  const runId = 'synthetic-role', codeRoot = fileURLToPath(new URL('../../', import.meta.url));
  await mkdir(runRoot);
  const knowledgeCatalog = await prepareReadingKnowledgeCatalog({ runRoot, runId, vaultRoot: f.vaultRoot });
  const paths = [];
  const assertFile = async (action, path) => { assert.equal(action, 'read'); paths.push(path); };
  const scope = { role: 'methods', codeRoot, runRoot, runId, vaultRoot: f.vaultRoot, knowledgeCatalog };
  const query = await runKnowledgeRoleTool(scope, 'search-knowledge', { query: 'SyntheticRateAlias' }, assertFile);
  assert.equal(query.count, 1);
  const [{ path, content_sha256 }] = query.entries;
  const args = { registered_path: path, sha256: content_sha256 };
  const first = await runKnowledgeRoleTool(scope, 'read-knowledge', { ...args, limit: 70 }, assertFile);
  assert.equal(first.status, 'partial');
  const rest = await runKnowledgeRoleTool(scope, 'read-knowledge', { ...args, offset: first.next_offset }, assertFile);
  assert.equal(rest.status, 'complete');
  assert.equal(rest.sha256, first.sha256);
  assert.match(first.text + rest.text, /Only sharedknowledgeneedle is explained here./u);
  assert.doesNotMatch(first.text + rest.text, /KNOWLEDGE_STATE/u);
  await assert.rejects(runKnowledgeRoleTool(scope, 'read-knowledge', { ...args, sha256:'wrong' }, assertFile), /RF_KNOWLEDGE_CATALOG_ENTRY_VERSION_REQUIRED/);
  const ambiguousLanguage = await runKnowledgeRoleTool({...scope,role:'independent-verifier',revisionProfile:'reading-revision-1.3'},
    'read-knowledge',{...args,query:'paper-applications'},assertFile);
  assert.equal(ambiguousLanguage.status,'unavailable');
  assert.equal(ambiguousLanguage.withheld.original_language_unresolved,1);
  assert.deepEqual(ambiguousLanguage.applications,[]);
  const report = join(runRoot, 'review-inputs', 'review', 'knowledge-comparisons.json');
  await mkdir(dirname(report), { recursive: true });
  const rows = Array.from({length: 9}, (_, i) => ({
    knowledge_id:'proposed', registered_path:'Wiki/methods/Related ' + i + '.md', candidate_definition:['Candidate definition.'],
    registered_definition:['Registered definition ' + i + '.'], reasons:['definition-bm25'],
  }));
  const bytes = Buffer.from(JSON.stringify(rows)), sha256 = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  await writeFile(report, bytes);
  const comparisonScope = {...scope, role:'independent-verifier',
    knowledgeComparisons:{path:report,sha256,byte_length:bytes.length}};
  await assert.rejects(runKnowledgeRoleTool(scope, 'compare-knowledge', {knowledge_id:'proposed'}, assertFile), /APA_ROLE_KNOWLEDGE_COMPARISONS_DENIED/);
  let offset = 1;
  const delivered = [];
  do {
    const response = await runKnowledgeRoleTool(comparisonScope, 'compare-knowledge', {knowledge_id:'proposed', offset, sha256}, assertFile);
    assert.equal(response.count, 9);
    delivered.push(...response.comparisons);
    offset = response.next_offset;
  } while (offset !== null);
  assert.deepEqual(delivered, rows);
  assert.deepEqual(new Set(paths), new Set([join(runRoot, knowledgeCatalog.reference.path), report]));
  await assert.rejects(runKnowledgeRoleTool(comparisonScope, 'compare-knowledge', {knowledge_id:'proposed', offset:3}, assertFile), /APA_ROLE_KNOWLEDGE_VERSION_REQUIRED/);
  await writeFile(report, '[]');
  await assert.rejects(runKnowledgeRoleTool(comparisonScope, 'compare-knowledge', {knowledge_id:'proposed'}, assertFile), /APA_ROLE_KNOWLEDGE_COMPARISONS_CHANGED/);
});

test('only a 1.3 Review can page managed text of a directly linked registered original paper', async t => {
  const f = await readingFirstIndexFixture(t, { sourceLanguage:'en' });
  await f.save(await f.build());
  const runRoot = join(f.vaultRoot, 'synthetic-application-review');
  const runId = 'application-review', codeRoot = fileURLToPath(new URL('../../', import.meta.url));
  await mkdir(runRoot);
  const knowledgeCatalog = await prepareReadingKnowledgeCatalog({ runRoot, runId, vaultRoot:f.vaultRoot });
  const scope = { role:'independent-verifier', revisionProfile:'reading-revision-1.3', codeRoot, runRoot, runId, vaultRoot:f.vaultRoot, knowledgeCatalog };
  const assertFile = async (action, path) => assert.deepEqual([action,path], ['read',join(runRoot,knowledgeCatalog.reference.path)]);
  const query = await runKnowledgeRoleTool(scope,'search-knowledge',{query:'SyntheticRateAlias'},assertFile);
  const [node] = query.entries;
  const parent = {registered_path:node.path, sha256:node.content_sha256};
  const listing = { ...parent, query:'paper-applications' };
  const initial = await runKnowledgeRoleTool(scope,'read-knowledge',listing,assertFile);
  assert.equal(initial.count, 1);
  const [entry] = initial.applications;
  assert.deepEqual([entry.paper_id,entry.language,entry.path], [f.identity.paper_id,'en',f.paper.paths.en]);
  const original = join(f.vaultRoot, entry.path);
  await writeFile(original, (await readFile(original,'utf8')) + '\nPersonal sentinel outside all managed ranges.\n');
  const read = { ...parent, application_path:entry.path, application_sha256:entry.sha256 };
  const first = await runKnowledgeRoleTool(scope,'read-knowledge',{...read,limit:80},assertFile);
  const rest = await runKnowledgeRoleTool(scope,'read-knowledge',{...read,offset:first.next_offset},assertFile);
  assert.equal(first.status,'partial');
  assert.equal(rest.status,'complete');
  assert.equal(rest.sha256,entry.sha256);
  assert.match(first.text + rest.text,/Connected synthetic design/u);
  assert.doesNotMatch(first.text + rest.text,/Personal sentinel|AUTO:START/u);
  await assert.rejects(runKnowledgeRoleTool({...scope,role:'methods'},'read-knowledge',listing,assertFile),/APA_ROLE_KNOWLEDGE_APPLICATIONS_DENIED/);
  await assert.rejects(runKnowledgeRoleTool({...scope,revisionProfile:'reading-revision-1.2'},'read-knowledge',read,assertFile),/APA_ROLE_KNOWLEDGE_APPLICATIONS_DENIED/);
  await assert.rejects(runKnowledgeRoleTool(scope,'read-knowledge',{...read,application_path:f.paper.paths['zh-CN']},assertFile),/RF_KNOWLEDGE_APPLICATION_UNASSIGNED/);
  await assert.rejects(runKnowledgeRoleTool(scope,'read-knowledge',{...read,application_path:'Wiki/sources/unregistered.md'},assertFile),/RF_KNOWLEDGE_APPLICATION_UNASSIGNED/);
  await assert.rejects(runKnowledgeRoleTool(scope,'read-knowledge',{...read,application_path:'../outside.md'},assertFile),/RF_KNOWLEDGE_APPLICATION_UNASSIGNED/);
  await writeFile(original, (await readFile(original,'utf8')).replace('Connected synthetic design.', 'The current edited design.'));
  await assert.rejects(runKnowledgeRoleTool(scope,'read-knowledge',{...read,offset:first.next_offset},assertFile),/RF_KNOWLEDGE_APPLICATION_VERSION_CHANGED/);
  const updated = await runKnowledgeRoleTool(scope,'read-knowledge',listing,assertFile);
  assert.notEqual(updated.applications_sha256,initial.applications_sha256);
});
