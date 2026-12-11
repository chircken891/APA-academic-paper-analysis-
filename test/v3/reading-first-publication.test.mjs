import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile, lstat, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';
import { buildBilingualReview } from '../../scripts/v3/phase22-review.mjs';
import { captureReadingFirstPublicationSource } from '../../scripts/v3/reading-first-runtime.mjs';
import { readingFirstPublicationFixture, applyReadingFirstFixture, readingFirstPublicationAuthority } from './helpers/reading-first-publication-fixtures.mjs';
import { applyBilingualPublication, recoverBilingualPublication, loadBilingualPublication, registerBilingualPublication, dryRunBilingualPublication } from '../../scripts/v3/phase22-publication.mjs';

test('new registrations store only signed output files and no historical snapshot', async t => {
  const first = await readingFirstPublicationFixture(t);
  await applyBilingualPublication(applyReadingFirstFixture(first));
  const next = await readingFirstPublicationFixture(t, { vaultRoot: first.vaultRoot, generation: 'simple-generation-2',
    runId: 'run_' + 'e'.repeat(32), paperId: 'pap_' + 'e'.repeat(32),
    title: { en: 'Simple publication', 'zh-CN': '简化发布' } });
  const manifest = JSON.parse(await readFile(join(next.vaultRoot, next.registration.bundle_path)));
  assert.equal(manifest.schema_version, 'phase22-registered-publication-2.0');
  assert.equal(next.plan.inventory.some(row => row.kind === 'history'), false);
  assert.equal(manifest.reading_first_recipe, undefined);
  for (const row of manifest.plan.inventory) {
    assert.equal(row.bytes_base64, undefined);
    assert.deepEqual(await readFile(join(next.vaultRoot, row.output_path)), next.plan.inventory.find(item => item.path === row.path).bytes);
  }
  const output = join(next.vaultRoot, manifest.plan.inventory[0].output_path);
  await writeFile(output, 'tampered');
  await assert.rejects(loadBilingualPublication({ vaultRoot: next.vaultRoot, run: next.run, trustAnchor: next.registration.trust_anchor }), /P22_REGISTERED_OUTPUT_CHANGED/);
  await rm(output);
  await assert.rejects(loadBilingualPublication({ vaultRoot: next.vaultRoot, run: next.run, trustAnchor: next.registration.trust_anchor }), /P22_REGISTERED_OUTPUT_CHANGED/);
});

test('publication retains backups only for overwritten targets', async t => {
  const first = await readingFirstPublicationFixture(t);
  await applyBilingualPublication(applyReadingFirstFixture(first));
  const next = await readingFirstPublicationFixture(t, { vaultRoot: first.vaultRoot, generation: 'simple-backup-2',
    runId: 'run_' + 'f'.repeat(32), paperId: 'pap_' + 'f'.repeat(32),
    title: { en: 'Backup publication', 'zh-CN': '备份发布' } });
  const previous = new Map();
  for (const row of next.plan.inventory.filter(row => row.before_sha256 !== null)) {
    previous.set(row.path, await readFile(join(next.vaultRoot, row.path)));
  }
  assert.ok(previous.size > 0);
  assert.ok(next.plan.inventory.some(row => row.before_sha256 === null));
  const result = await applyBilingualPublication(applyReadingFirstFixture(next));
  const journal = JSON.parse(await readFile(join(next.vaultRoot, result.journal_path)));
  const backupFiles = await readdir(join(next.vaultRoot, '.apa-v3/phase22/transactions', result.transaction_id, 'backup'));
  for (const [index, row] of journal.inventory.entries()) {
    assert.deepEqual(await readFile(join(next.vaultRoot, row.path)), next.plan.inventory[index].bytes);
    if (previous.has(row.path)) assert.deepEqual(await readFile(join(next.vaultRoot, row.backup_path)), previous.get(row.path));
    else assert.equal(backupFiles.includes(index + '.bin'), false);
  }
  assert.equal(backupFiles.filter(name => name.endsWith('.bin')).length, previous.size);
});
import { readCommittedGeneration } from '../../scripts/v3/phase22-active-version.mjs';
import { queryBilingualIndex } from '../../scripts/v3/phase22-search.mjs';
import { buildGraphProposal } from '../../scripts/v3/phase22-graph.mjs';
import { inspectManagedNote } from '../../scripts/v3/phase22-managed-markdown.mjs';
import { buildReadingFirstPublicationReview, rebuildRegisteredReadingFirstReview, prepareReadingFirstPublication } from '../../scripts/v3/reading-first-publication.mjs';

test('publication CLI accepts the current reading-first profile before loading a registration', async t => {
  const root = await mkdtemp(join(tmpdir(), 'apa-reading-publication-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cli = new URL('../../scripts/v3/bilingual.mjs', import.meta.url);
  const result = spawnSync(process.execPath, [fileURLToPath(cli),
    'review', '--vault-root', root, '--run', 'reading-run', '--profile', 'reading-first-obsidian-1.0'],
  { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stdout.trim(), result.stderr);
  assert.equal(JSON.parse(result.stdout).error.code, 'P22_RUN_NOT_REGISTERED');
});

test('accepted reading output registers, reloads in another process, publishes and enters both-language search and graph', async t => {
  const f = await readingFirstPublicationFixture(t);
  const url = new URL('../../scripts/v3/phase22-publication.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {loadBilingualPublication} from ${JSON.stringify(url)};const r=await loadBilingualPublication({vaultRoot:process.argv[1],run:process.argv[2],trustAnchor:JSON.parse(process.argv[3])});console.log(JSON.stringify({profile:r.reviewManifest.profile,hashes:r.plan.hashes}));`,
    f.vaultRoot, f.run, JSON.stringify(f.registration.trust_anchor)], { encoding: 'utf8', windowsHide: true });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout).hashes, f.plan.hashes);
  assert.equal(JSON.parse(child.stdout).profile, 'reading-first-obsidian-1.0');
  const result = await applyBilingualPublication(applyReadingFirstFixture(f));
  assert.equal(result.status, 'committed');
  const snapshot = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot.errors));
  for (const note of f.candidate.notes) assert.equal((await readFile(join(f.vaultRoot, note.path))).toString(), note.content);
  for (const query of ['supported', '研究结果', 'supportonlytoken', '仅知识页词']) {
    const found = queryBilingualIndex({ index: snapshot.index, activeSnapshot: snapshot, query });
    assert.ok(found.results.length, query);
    if (query === 'supportonlytoken') assert.ok(found.results.some(row => row.hits.some(hit => hit.path.startsWith('Wiki/methods/'))));
  }
  const graph = buildGraphProposal({ activeSnapshot: snapshot, entityInventory: snapshot.generation.objects.filter(row => row.path.endsWith('.md')).map(row => ({ path: row.path })) });
  assert.equal(graph.logicalPaperCount, 1); assert.equal(graph.expectedNodes.length, 2);
  assert.equal(graph.native_gui, 'not_run');
  const reloaded = await loadBilingualPublication({ vaultRoot: f.vaultRoot, run: f.run, trustAnchor: f.registration.trust_anchor });
  assert.deepEqual(reloaded.plan.hashes, f.plan.hashes, 'registration remains reconstructable after promotion');
});

test('publication refuses missing approval, unowned sources and resource drift before business writes', async t => {
  const f = await readingFirstPublicationFixture(t, { register: false });
  await assert.rejects(applyBilingualPublication({ vaultRoot: f.vaultRoot, run: f.run, plan: f.plan }), /P22_PUBLICATION_CONTROL_REQUIRED/);
  for (const note of f.candidate.notes) await assert.rejects(lstat(join(f.vaultRoot, note.path)), { code: 'ENOENT' });
  await assert.rejects(buildReadingFirstPublicationReview({ source: structuredClone(f.source), vaultRoot: f.vaultRoot,
    resources: f.resources, evidenceMode: 'synthetic' }), /READING_FIRST_PUBLICATION_SOURCE_REQUIRED/);
  await assert.rejects(registerBilingualPublication({ vaultRoot: f.vaultRoot, run: f.run, plan: f.plan, sourceInputs: {} }), /RF_PUBLICATION_LIVE_SOURCE_REQUIRED/);
  await writeFile(f.figure.path, 'changed registered image');
  await assert.rejects(registerBilingualPublication({ vaultRoot: f.vaultRoot, run: f.run, plan: f.plan, sourceInputs: f.sourceInputs }), /READING_FIRST_SOURCE_CHANGED|P22_REGISTERED_DEPENDENCY_CHANGED/);
});

test('another reading paper preserves the first paper and updates one shared bilingual node', async t => {
  const f = await readingFirstPublicationFixture(t);
  await applyBilingualPublication(applyReadingFirstFixture(f));
  const original = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
  const shared = original.generation.shared_nodes[0], knowledgeContent = await readFile(join(f.vaultRoot, shared.path), 'utf8');
  const g = await readingFirstPublicationFixture(t, { vaultRoot: f.vaultRoot, generation: 'reading-generation-2',
    runId: 'run_' + 'b'.repeat(32), paperId: 'pap_' + 'b'.repeat(32),
    title: { en: 'Another synthetic paper', 'zh-CN': '另一篇合成论文' },
    knowledgeRegistry: [{ id: 'method', canonical_key: 'synthetic-method', path: shared.path, content: knowledgeContent }] });
  assert.equal(g.review.outputInventory.filter(row => row.kind === 'support').length, 1);
  const loaded = await loadBilingualPublication({ vaultRoot: g.vaultRoot, run: g.run, trustAnchor: g.registration.trust_anchor });
  assert.deepEqual(loaded.plan.hashes, g.plan.hashes);
  await applyBilingualPublication(applyReadingFirstFixture(g));
  const result = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.generation.papers.length, 2);
  assert.deepEqual(result.generation.shared_nodes, original.generation.shared_nodes);
  for (const note of f.candidate.notes) assert.equal(await readFile(join(f.vaultRoot, note.path), 'utf8'), note.content);
  const support = await readFile(join(f.vaultRoot, shared.path), 'utf8');
  const state = JSON.parse(Buffer.from(/<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/.exec(support)[1], 'base64'));
  assert.deepEqual(state.applications.map(row => row.paper_id).sort(), [f.paperId, g.paperId].sort());
  assert.equal(queryBilingualIndex({ index: result.index, activeSnapshot: result, query: 'supportonlytoken' }).results.length, 2);
  const after = await loadBilingualPublication({ vaultRoot: g.vaultRoot, run: g.run, trustAnchor: g.registration.trust_anchor });
  assert.deepEqual(after.plan.hashes, g.plan.hashes);
});

test('enabled graph follows the next committed paper and committed recovery', async t => {
  const f = await readingFirstPublicationFixture(t, { generation: 'graph-publication-1', controlOptions: { sourceLanguage: 'en' } });
  await applyBilingualPublication(applyReadingFirstFixture(f));
  const original = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
  const proposal = buildGraphProposal({ activeSnapshot: original,
    entityInventory: original.generation.objects.filter(row => row.path.endsWith('.md')).map(({ path }) => ({ path })) });
  const policy = { search: proposal.filter, hideUnresolved: true, showOrphans: true };
  const graphPath = join(f.vaultRoot, '.obsidian/graph.json');
  const statePath = join(f.vaultRoot, '.apa-v3/phase22/graph/MANAGED.json');
  await mkdir(dirname(graphPath), { recursive: true });
  await mkdir(dirname(statePath), { recursive: true });
  const oldGraph = JSON.stringify({ ...policy, colorGroups: [{ query: 'tag:important', color: { a: 1, rgb: 123 } }], scale: 0.75 });
  const oldState = JSON.stringify({ schema_version: 'phase22-managed-graph-1.0', enabled: true,
    generation_id: original.generation.generation_id, policy });
  await writeFile(graphPath, oldGraph);
  await writeFile(statePath, oldState);
  const shared = original.generation.shared_nodes[0];
  const g = await readingFirstPublicationFixture(t, { vaultRoot: f.vaultRoot, generation: 'graph-publication-2',
    runId: 'run_' + 'd'.repeat(32), paperId: 'pap_' + 'd'.repeat(32), controlOptions: { sourceLanguage: 'en' },
    title: { en: 'Next graph paper', 'zh-CN': '新增图谱论文' },
    knowledgeRegistry: [{ id: 'method', canonical_key: 'synthetic-method', path: shared.path, content: await readFile(join(f.vaultRoot, shared.path), 'utf8') }] });
  const published = await applyBilingualPublication(applyReadingFirstFixture(g));
  assert.equal(published.status, 'committed');
  assert.equal(published.graph_sync?.status, 'synchronized');
  const current = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
  const expected = buildGraphProposal({ activeSnapshot: current,
    entityInventory: current.generation.objects.filter(row => row.path.endsWith('.md')).map(({ path }) => ({ path })) });
  const actual = JSON.parse(await readFile(graphPath));
  assert.equal(actual.search, expected.filter);
  assert.equal(actual.scale, 0.75);
  assert.deepEqual(actual.colorGroups, JSON.parse(oldGraph).colorGroups);
  const regex = new RegExp(actual.search.slice(6, -1));
  for (const paper of current.generation.papers) {
    assert.equal(regex.test(paper.paths.en), true);
    assert.equal(regex.test(paper.paths['zh-CN']), false);
  }
  assert.equal(regex.test('Wiki/sources/uncommitted.md'), false);
  // Recreate the derived state left behind when a process stops after committing its marker.
  await writeFile(graphPath, oldGraph);
  await writeFile(statePath, oldState);
  const recovered = await recoverBilingualPublication({ vaultRoot: g.vaultRoot, run: g.run,
    transactionId: published.transaction_id, trustAnchor: g.registration.trust_anchor });
  assert.equal(recovered.status, 'committed');
  assert.equal(recovered.graph_sync?.status, 'synchronized');
  assert.equal(JSON.parse(await readFile(graphPath)).search, expected.filter);
});

test('a derived graph failure is reported without rolling back a committed paper', async t => {
  const f = await readingFirstPublicationFixture(t);
  const graphPath = join(f.vaultRoot, '.obsidian/graph.json');
  const statePath = join(f.vaultRoot, '.apa-v3/phase22/graph/MANAGED.json');
  await mkdir(dirname(graphPath), { recursive: true });
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(graphPath, 'invalid graph json');
  await writeFile(statePath, JSON.stringify({ schema_version: 'phase22-managed-graph-1.0', enabled: true, policy: {} }));
  const published = await applyBilingualPublication(applyReadingFirstFixture(f));
  assert.equal(published.status, 'committed');
  assert.equal(published.graph_sync.status, 'retryable');
  assert.equal((await readCommittedGeneration({ vaultRoot: f.vaultRoot })).ok, true);
  assert.equal(await readFile(graphPath, 'utf8'), 'invalid graph json');
});

test('republication preserves both Personal Notes and manual knowledge bytes and excludes them from search', async t => {
  const sharedPath = 'Wiki/methods/合成方法.md';
  const manual = '---\ntype: method\npipeline_version: "3.0"\n---\n# 合成方法\n\nmanualknowledgeonlytoken 人工知识备注。\n';
  const f = await readingFirstPublicationFixture(t, {
    knowledgeRegistry: [{ id: 'method', canonical_key: 'synthetic-method', path: sharedPath, content: manual }],
    seedFiles: [{ path: sharedPath, bytes: Buffer.from(manual) }],
  });
  await applyBilingualPublication(applyReadingFirstFixture(f));
  const existingTargets = [];
  for (const note of f.candidate.notes) {
    const path = join(f.vaultRoot, note.path), bytes = Buffer.concat([await readFile(path), Buffer.from('\nprivatepersonalonlytoken 私人笔记。\n')]);
    await writeFile(path, bytes); existingTargets.push({ path: note.path, bytes, managedHash: inspectManagedNote(bytes).managedHash });
  }
  const committed = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
  assert.equal(committed.ok, true, JSON.stringify(committed.errors));
  const shared = committed.generation.shared_nodes[0], supportPath = join(f.vaultRoot, shared.path);
  const content = await readFile(supportPath, 'utf8');
  assert.ok(content.startsWith(manual));
  const g = await readingFirstPublicationFixture(t, { vaultRoot: f.vaultRoot, generation: 'reading-generation-republish',
    runId: 'run_' + 'c'.repeat(32), paperId: f.paperId, targetRegistry: f.candidate.targetRegistry, existingTargets,
    knowledgeRegistry: [{ id: 'method', canonical_key: 'synthetic-method', path: shared.path, content }] });
  await applyBilingualPublication(applyReadingFirstFixture(g));
  const snapshot = await readCommittedGeneration({ vaultRoot: g.vaultRoot });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot.errors)); assert.equal(snapshot.generation.papers.length, 1);
  for (const note of g.candidate.notes) assert.match(await readFile(join(g.vaultRoot, note.path), 'utf8'), /privatepersonalonlytoken/);
  assert.ok((await readFile(supportPath, 'utf8')).startsWith(manual));
  assert.equal(queryBilingualIndex({ index: snapshot.index, activeSnapshot: snapshot, query: 'privatepersonalonlytoken' }).results.length, 0);
  assert.equal(queryBilingualIndex({ index: snapshot.index, activeSnapshot: snapshot, query: 'manualknowledgeonlytoken' }).results.length, 0);
});

test('a reviewed same-paper candidate overwrites only its registered bilingual paths with bound preimages', async t => {
  const first = await readingFirstPublicationFixture(t, { methodsFirst: true });
  await applyBilingualPublication(applyReadingFirstFixture(first));
  const { vaultRoot } = first;
  const before = new Map();
  for (const note of first.candidate.notes) {
    const target = join(vaultRoot, note.path);
    const bytes = Buffer.concat([await readFile(target), Buffer.from(`\nHuman note in ${note.language}.\n`)]);
    await writeFile(target, bytes);
    before.set(note.language, bytes);
  }
  const next = await reviewedReadingFirstFixture(t, { methodsFirst: true, currentRegistryRoot: vaultRoot,
    paperId: first.paperId, runId: 'run_' + '5'.repeat(32),
    title: { en: 'Reviewed evaluation at alternate targets', 'zh-CN': '独立路径的已审评测' } });
  const source = await captureReadingFirstPublicationSource({ controller: next.controller, presentation: next.candidate });
  const args = { source, vaultRoot, generation: 'registered-paper-overwrite', resources: next.resources, evidenceMode: 'synthetic' };
  const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const paperOverwrite = { paper_id: first.paperId,
    before_sha256: Object.fromEntries([...before].map(([language, bytes]) => [language, digest(bytes)])) };
  const oldPaths = first.candidate.targetRegistry.paper_targets;
  const candidatePaths = next.candidate.targetRegistry.paper_targets;
  assert.notDeepEqual(candidatePaths, oldPaths);
  assert.equal(next.candidate.generated_assets?.length, 2);
  await assert.rejects(prepareReadingFirstPublication(args), { code: 'RF_PUBLICATION_TARGET_REGISTRY_CHANGED' });
  const prepared = await prepareReadingFirstPublication({ ...args, paperOverwrite });
  await assert.rejects(prepareReadingFirstPublication({ ...args, paperOverwrite: { ...paperOverwrite, paper_id: 'pap_' + '6'.repeat(32) } }),
    { code: 'RF_PUBLICATION_PAPER_OVERWRITE_INVALID' });
  await assert.rejects(prepareReadingFirstPublication({ ...args, paperOverwrite: { ...paperOverwrite,
    before_sha256: { ...paperOverwrite.before_sha256, en: 'sha256:' + '0'.repeat(64) } } }), { code: 'RF_PUBLICATION_PAPER_OVERWRITE_PREIMAGE_CHANGED' });
  const { reviewManifest } = prepared.review;
  assert.equal(reviewManifest.dependencies.presentation, next.candidate.presentation_fingerprint);
  for (const note of next.candidate.notes) {
    const alternate = note.language === 'en' ? 'zh-CN' : 'en';
    const row = prepared.plan.inventory.find(entry => entry.path === oldPaths[note.language]);
    assert.equal(row.before_sha256, paperOverwrite.before_sha256[note.language]);
    const inspected = inspectManagedNote(row.bytes);
    assert.equal(inspected.frontmatter.alternate_language_path, oldPaths[alternate]);
    assert.deepEqual(inspected.humanRanges.map(range => range.bytes), inspectManagedNote(before.get(note.language)).humanRanges.map(range => range.bytes));
    assert.equal(inspected.regions.find(region => region.id === 'reading').bytes.toString().includes('Human note in'), false);
    assert.equal(prepared.plan.inventory.some(entry => entry.path === note.path), false);
    const absolute = join(vaultRoot, note.path);
    await assert.rejects(lstat(absolute), { code: 'ENOENT' });
  }
  const support = prepared.plan.inventory.find(row => row.kind === 'support').bytes.toString();
  const state = JSON.parse(Buffer.from(/<!-- KNOWLEDGE_STATE ([A-Za-z0-9+/=]+) -->/.exec(support)[1], 'base64'));
  assert.equal(state.applications.find(row => row.paper_id === first.paperId).targets, undefined);
  const visible = support.replace(/<!-- KNOWLEDGE_STATE [A-Za-z0-9+/=]+ -->/, '');
  for (const [language, old] of Object.entries(oldPaths)) {
    assert.ok(visible.includes(encodeURIComponent(old.split('/').at(-1))));
    assert.ok(!visible.includes(encodeURIComponent(candidatePaths[language].split('/').at(-1))));
  }
  for (const asset of next.candidate.generated_assets) {
    const row = prepared.plan.inventory.find(entry => entry.path === asset.path);
    assert.ok(row.bytes.toString().includes(oldPaths[asset.language].replace(/\.md$/, '')));
    assert.ok(!row.bytes.toString().includes(candidatePaths[asset.language].replace(/\.md$/, '')));
  }
  const authority = await readingFirstPublicationAuthority({ ...next, vaultRoot }, prepared.plan);
  const apply = { vaultRoot, run: next.runId, plan: prepared.plan, ...authority };
  const registration = await registerBilingualPublication({ ...apply, sourceInputs: prepared.sourceInputs });
  const load = () => loadBilingualPublication({ vaultRoot, run: next.runId, trustAnchor: registration.trust_anchor });
  assert.deepEqual((await load()).plan.hashes, prepared.plan.hashes);
  assert.equal((await applyBilingualPublication(apply)).status, 'committed');
  assert.deepEqual((await load()).plan.hashes, prepared.plan.hashes);
  const snapshot = await readCommittedGeneration({ vaultRoot });
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot.errors));
  assert.deepEqual(snapshot.generation.papers.map(row => row.paths), [oldPaths]);
  const bundle = JSON.parse(await readFile(join(vaultRoot, registration.bundle_path)));
  const registeredNote = bundle.plan.inventory.find(row => row.path === oldPaths.en);
  await writeFile(join(vaultRoot, registeredNote.output_path), 'tampered projection');
  await assert.rejects(load(), { code: 'P22_REGISTERED_OUTPUT_CHANGED' });
});

test('same-paper overwrite keeps historical block links when the reviewed reading changes its anchor IDs', async t => {
  const first = await readingFirstPublicationFixture(t, { methodsFirst: true });
  await applyBilingualPublication(applyReadingFirstFixture(first));
  const { vaultRoot } = first;
  const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const oldPaths = first.candidate.targetRegistry.paper_targets;
  const defs = new Map([['rf-methods', 'rf-legacy-method'], ['rf-held-out-test', 'rf-methods']]);
  const plainParagraph = value => value.split('\n').find(line => /^\p{L}/u.test(line) && line.length > 40 && !/\^rf-[a-z0-9-]+\s*$/.test(line));
  const reading = content => inspectManagedNote(Buffer.from(content)).regions.find(region => region.id === 'reading').bytes.toString();
  const before_sha256 = {};
  for (const note of first.candidate.notes) {
    const path = join(vaultRoot, note.path);
    const original = await readFile(path, 'utf8');
    const paragraph = plainParagraph(reading(original));
    assert.ok(paragraph);
    const bytes = original.replace(paragraph, paragraph + ' ^rf-legacy-extra')
      .replace(/\^(rf-methods|rf-held-out-test)(?=\r?$)/gm, (_, id) => '^' + defs.get(id));
    await writeFile(path, bytes);
    before_sha256[note.language] = digest(bytes);
  }
  const priorSupport = first.candidate.supportNotes[0].path;
  const inbound = Object.values(oldPaths).flatMap(path => [...defs.values(), 'rf-legacy-extra'].map(id =>
    `[Existing application](../${path.slice('Wiki/'.length)}#^${id})`)).join('\n');
  await writeFile(join(vaultRoot, priorSupport), (await readFile(join(vaultRoot, priorSupport), 'utf8')) + '\n' + inbound + '\n');
  const next = await reviewedReadingFirstFixture(t, { methodsFirst: true, currentRegistryRoot: vaultRoot,
    paperId: first.paperId, runId: 'run_' + '7'.repeat(32),
    title: { en: 'Reviewed reading with replacement anchors', 'zh-CN': '修改锚点的评测稿' } });
  const source = await captureReadingFirstPublicationSource({ controller: next.controller, presentation: next.candidate });
  const anchorMappings = Object.fromEntries(next.candidate.notes.map(note => {
    const region = reading(note.content);
    const lines = region.split('\n');
    const mappings = [...defs].map(([from_anchor, to_anchor]) => {
      const paragraph = lines.find(line => line.endsWith('^' + from_anchor));
      assert.ok(paragraph, from_anchor);
      return { from_anchor, to_anchor, paragraph_sha256: digest(paragraph) };
    });
    mappings.push({ from_anchor: null, to_anchor: 'rf-legacy-extra', paragraph_sha256: digest(plainParagraph(region)) });
    return [note.language, mappings];
  }));
  const paperOverwrite = { paper_id: first.paperId, before_sha256, anchorMappings };
  const args = { source, vaultRoot, generation: 'overwrite-anchor-aliases', resources: next.resources, evidenceMode: 'synthetic' };
  const prepared = await prepareReadingFirstPublication({ ...args, paperOverwrite });
  for (const note of next.candidate.notes) {
    const row = prepared.plan.inventory.find(entry => entry.path === oldPaths[note.language]);
    const output = reading(row.bytes.toString());
    for (const { from_anchor, to_anchor, paragraph_sha256 } of anchorMappings[note.language]) {
      const line = output.split('\n').filter(value => value.endsWith('^' + to_anchor));
      assert.equal(line.length, 1, to_anchor);
      assert.equal(digest(from_anchor ? line[0].replace(new RegExp(`\\^${to_anchor}$`), '^' + from_anchor)
        : line[0].slice(0, -(' ^' + to_anchor).length)), paragraph_sha256);
    }
  }
  const support = prepared.plan.inventory.find(row => row.path === priorSupport);
  assert.ok(support.bytes.toString().includes(inbound));
  const bad = structuredClone(paperOverwrite);
  bad.anchorMappings.en[0].paragraph_sha256 = 'sha256:' + '0'.repeat(64);
  await assert.rejects(prepareReadingFirstPublication({ ...args, paperOverwrite: bad }), { code: 'RF_PUBLICATION_PAPER_OVERWRITE_ANCHOR_INVALID' });
  const authority = await readingFirstPublicationAuthority({ ...next, vaultRoot }, prepared.plan);
  const apply = { vaultRoot, run: next.runId, plan: prepared.plan, ...authority };
  const registration = await registerBilingualPublication({ ...apply, sourceInputs: prepared.sourceInputs });
  const load = () => loadBilingualPublication({ vaultRoot, run: next.runId, trustAnchor: registration.trust_anchor });
  assert.deepEqual((await load()).plan.hashes, prepared.plan.hashes);
});

test('reading-first interruption after a resource write recovers in another process', async t => {
  const f = await readingFirstPublicationFixture(t);
  const url = new URL('../../scripts/v3/phase22-publication.mjs', import.meta.url).href;
  const asset = f.plan.inventory.find(row => row.kind === 'asset');
  const code = `import {loadBilingualPublication,applyBilingualPublication} from ${JSON.stringify(url)};
    const [vaultRoot,run,anchor]=process.argv.slice(1),r=await loadBilingualPublication({vaultRoot,run,trustAnchor:JSON.parse(anchor),requireApproval:true});
    await applyBilingualPublication({vaultRoot,run,plan:r.plan,control:r.control,approvalRecord:r.authority.approval_record.path,maintenanceWindowRecord:r.authority.maintenance_window_record.path,
      expectedReviewSha256:r.plan.hashes.review_hash,expectedOutputSha256:r.plan.hashes.output_inventory_hash,
      onPersistentBoundary:async e=>{if(e.operation==='target.link'&&e.timing==='after'&&e.path===${JSON.stringify(asset.path)}){process.send({cut:true});await new Promise(()=>{});}}});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, f.vaultRoot, f.run, JSON.stringify(f.registration.trust_anchor)],
    { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true });
  let stderr = '', cut = false;
  child.stderr.on('data', bytes => { stderr += bytes; });
  child.on('message', event => { if (event.cut) { cut = true; child.kill('SIGKILL'); } });
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 15000);
  const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', (code, signal) => resolve({ code, signal })); });
  clearTimeout(watchdog);
  assert.equal(cut, true, stderr); assert.equal(status.signal, 'SIGKILL', stderr);
  assert.equal((await readCommittedGeneration({ vaultRoot: f.vaultRoot })).ok, false);
  const recovery = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import {recoverBilingualPublication} from ${JSON.stringify(url)};console.log(JSON.stringify(await recoverBilingualPublication({vaultRoot:process.argv[1],run:process.argv[2],trustAnchor:JSON.parse(process.argv[3]),transactionId:process.argv[4]})));`,
    f.vaultRoot, f.run, JSON.stringify(f.registration.trust_anchor), f.registration.transaction_id], { encoding: 'utf8', windowsHide: true });
  assert.equal(recovery.status, 0, recovery.stderr); assert.equal(JSON.parse(recovery.stdout).status, 'rolled_back');
  for (const row of f.plan.inventory.filter(row => row.before_sha256 === null)) await assert.rejects(lstat(join(f.vaultRoot, row.path)), { code: 'ENOENT' });
});

test('registered reading source and unsigned reconstruction recipes cannot be substituted', async t => {
  const f = await readingFirstPublicationFixture(t);
  const bundle = JSON.parse(await readFile(join(f.vaultRoot, f.registration.bundle_path)));
  assert.equal(bundle.reading_first_recipe, undefined);
  await assert.rejects(rebuildRegisteredReadingFirstReview({ schema_version: 'reading-first-publication-registration-1.0' }), /RF_PUBLICATION_REGISTERED_PROOF_REQUIRED/);
  await writeFile(join(f.root, f.reviewReceipt.path), '{}');
  await assert.rejects(loadBilingualPublication({ vaultRoot: f.vaultRoot, run: f.run, trustAnchor: f.registration.trust_anchor }), /P22_REGISTERED_DEPENDENCY_CHANGED/);
});

test('a registered plan cannot mint a new publication plan from unsigned evidence', async t => {
  const f = await readingFirstPublicationFixture(t);
  const loaded = await loadBilingualPublication({ vaultRoot: f.vaultRoot, run: f.run, trustAnchor: f.registration.trust_anchor });
  assert.equal(loaded.review, undefined);
  await assert.rejects(dryRunBilingualPublication({ vaultRoot: f.vaultRoot, run: f.run, review: { reviewManifest: loaded.reviewManifest } }), /P22_REVIEW_NOT_OWNED/);
  assert.equal((await dryRunBilingualPublication({ vaultRoot: f.vaultRoot, run: f.run, plan: loaded.plan })).ok, true);
});

test('a different existing Raw source is never overwritten during publication preparation', async t => {
  const f = await reviewedReadingFirstFixture(t);
  const vaultRoot = await mkdtemp(join(tmpdir(), 'apa-reading-raw-conflict-'));
  t.after(() => rm(vaultRoot, { recursive: true, force: true }));
  await mkdir(join(vaultRoot, 'Raw'));
  const path = join(vaultRoot, 'Raw', f.paperId + '.pdf'), original = Buffer.from('Existing protected Raw source from another registration.');
  await writeFile(path, original);
  await assert.rejects(prepareReadingFirstPublication({ controller: f.controller, presentation: f.candidate,
    vaultRoot, generation: 'reading-raw-conflict', evidenceMode: 'synthetic', resources: f.resources }), /RF_PUBLICATION_RESOURCE_TARGET_CONFLICT/);
  assert.deepEqual(await readFile(path), original);
  for (const note of f.candidate.notes) await assert.rejects(lstat(join(vaultRoot, note.path)), { code: 'ENOENT' });
  await assert.rejects(lstat(join(vaultRoot, '.apa-v3')), { code: 'ENOENT' });
});

test('the V3 review entry consumes the accepted latest reading source without a legacy reader conversion', async t => {
  const f = await reviewedReadingFirstFixture(t);
  const vaultRoot = await mkdtemp(join(tmpdir(), 'apa-reading-publication-review-'));
  t.after(() => rm(vaultRoot, { recursive: true, force: true }));
  const source = await captureReadingFirstPublicationSource({ controller: f.controller, presentation: f.candidate });
  const review = await buildBilingualReview({ readingFirst: { source, vaultRoot,
    generation: 'reading-generation', evidenceMode: 'synthetic', resources: f.resources } });
  assert.equal(review.ok, true);
  assert.equal(review.reviewManifest.profile, 'reading-first-obsidian-1.0');
  assert.deepEqual(review.outputInventory.filter(row => row.kind === 'paper').map(row => row.bytes.toString('utf8')),
    [...f.candidate.notes].sort((a, b) => a.path.localeCompare(b.path)).map(row => row.content));
  assert.ok(review.outputInventory.some(row => row.kind === 'active'));
  assert.ok(review.outputInventory.some(row => row.kind === 'index'));
});

test('a later publication preserves prior managed edits without a full historical snapshot', async t => {
  const f = await readingFirstPublicationFixture(t);
  await applyBilingualPublication(applyReadingFirstFixture(f));
  const original = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
  const note = f.candidate.notes[0], notePath = join(f.vaultRoot, note.path);
  const approved = await readFile(notePath, 'utf8');
  const edited = approved.replace('<!-- AUTO:END reading -->', '\n用户补充保留。\n<!-- AUTO:END reading -->');
  assert.notEqual(edited, approved);
  await writeFile(notePath, edited);
  const shared = original.generation.shared_nodes[0];
  const g = await readingFirstPublicationFixture(t, { vaultRoot: f.vaultRoot, generation: 'reading-edited-next',
    currentRegistryRoot: f.vaultRoot,
    runId: 'run_' + 'e'.repeat(32), paperId: 'pap_' + 'e'.repeat(32),
    title: { en: 'Next after edit', 'zh-CN': '编辑后的新论文' } });
  const secondNotePath = join(f.vaultRoot, f.candidate.notes[1].path);
  const secondBefore = await readFile(secondNotePath, 'utf8');
  const secondEdit = secondBefore.replace('<!-- AUTO:END reading -->', '\n批准后补充。\n<!-- AUTO:END reading -->');
  await writeFile(secondNotePath, secondEdit);
  await applyBilingualPublication(applyReadingFirstFixture(g));
  assert.equal(await readFile(notePath, 'utf8'), edited);
  assert.equal(await readFile(secondNotePath, 'utf8'), secondEdit);
  const archived = join(f.vaultRoot, '.apa-v3/phase22/history', original.generation_id, 'snapshot', note.path);
  await assert.rejects(lstat(archived), { code: 'ENOENT' });
});

test('a legacy reading binding keeps its original strict publication contract after an old note edit', async t => {
  const f = await readingFirstPublicationFixture(t);
  await applyBilingualPublication(applyReadingFirstFixture(f));
  const original = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
  const path = join(f.vaultRoot, f.candidate.notes[0].path);
  const before = await readFile(path, 'utf8');
  await writeFile(path, before.replace('<!-- AUTO:END reading -->', '\nLegacy drift.\n<!-- AUTO:END reading -->'));
  const shared = original.generation.shared_nodes[0];
  await assert.rejects(readingFirstPublicationFixture(t, { vaultRoot: f.vaultRoot, generation: 'legacy-after-edit',
    runId: 'run_' + 'f'.repeat(32), paperId: 'pap_' + 'f'.repeat(32),
    knowledgeRegistry: [{ id: 'method', canonical_key: 'synthetic-method', path: shared.path,
      content: await readFile(join(f.vaultRoot, shared.path), 'utf8') }] }), /RF_PUBLICATION_PREVIOUS_GENERATION_INVALID/);
});

test('current shared content changed after rendering cannot be overwritten by publication preparation', async t => {
  const f = await readingFirstPublicationFixture(t);
  await applyBilingualPublication(applyReadingFirstFixture(f));
  const g = await reviewedReadingFirstFixture(t, { currentRegistryRoot: f.vaultRoot,
    runId: 'run_' + 'e'.repeat(32), paperId: 'pap_' + 'e'.repeat(32),
    title: { en: 'New reading', 'zh-CN': '新论文' } });
  const path = join(f.vaultRoot, g.candidate.supportNotes[0].path);
  const original = await readFile(path, 'utf8');
  const edited = original.replace('<!-- AUTO:END shared-knowledge -->', 'HumanChangedAfterRenderNeedle\n<!-- AUTO:END shared-knowledge -->');
  assert.notEqual(original, edited);
  await writeFile(path, edited);
  const source = await captureReadingFirstPublicationSource({ controller: g.controller, presentation: g.candidate });
  await assert.rejects(prepareReadingFirstPublication({ source, vaultRoot: f.vaultRoot, generation: 'new-after-edit',
    evidenceMode: 'synthetic', resources: g.resources }), /RF_PUBLICATION_KNOWLEDGE_CHANGED_SINCE_RENDER/);
  assert.equal(await readFile(path, 'utf8'), edited);
});

async function currentPolicyNextPaper(t, change) {
  const f = await readingFirstPublicationFixture(t);
  await applyBilingualPublication(applyReadingFirstFixture(f));
  const committed = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
  await change(f, committed.generation.objects);
  const g = await reviewedReadingFirstFixture(t, { currentRegistryRoot: f.vaultRoot,
    runId: 'run_' + 'f'.repeat(32), paperId: 'pap_' + 'f'.repeat(32), title: { en: 'Next reading', 'zh-CN': '下一篇论文' } });
  const source = await captureReadingFirstPublicationSource({ controller: g.controller, presentation: g.candidate });
  const prepare = () => prepareReadingFirstPublication({ source, vaultRoot: f.vaultRoot, generation: 'after-object-change', evidenceMode: 'synthetic', resources: g.resources });
  return Object.assign(prepare, { g, vaultRoot: f.vaultRoot });
}

for (const mode of ['layout', 'missing', 'invalid']) test('later publication observes current research maps without coupling unrelated papers: ' + mode, async t => {
  let mapPath, expected;
  const prepare = await currentPolicyNextPaper(t, async (f, objects) => {
    const map = objects.find(row => row.path.endsWith('research-map.en.canvas'));
    mapPath = map.path;
    const path = join(f.vaultRoot, map.path);
    if (mode === 'missing') await rm(path);
    else if (mode === 'invalid') await writeFile(path, 'not JSON');
    else {
      const canvas = JSON.parse(await readFile(path));
      canvas.nodes[0].x += 75;
      for (const edge of canvas.edges) if (edge.toEnd === 'arrow') delete edge.toEnd;
      const current = Buffer.from(JSON.stringify(canvas));
      await writeFile(path, current);
      expected = 'sha256:' + createHash('sha256').update(current).digest('hex');
      const snapshot = await readCommittedGeneration({ vaultRoot: f.vaultRoot });
      assert.equal(snapshot.ok, true, JSON.stringify(snapshot.errors));
    }
    expected ??= map.sha256;
  });
  const prepared = await prepare();
  const { vaultRoot, g } = prepare;
  const authority = await readingFirstPublicationAuthority({ ...g, vaultRoot }, prepared.plan);
  await registerBilingualPublication({ vaultRoot, run: g.runId, plan: prepared.plan, sourceInputs: prepared.sourceInputs, ...authority });
  const transaction = await applyBilingualPublication({ vaultRoot, run: g.runId, plan: prepared.plan, ...authority });
  assert.equal(transaction.status, 'committed');
  const { readRegisteredCommit, readRegisteredObject } = await import('../../scripts/v3/phase22-active-version.mjs');
  const snapshot = await readRegisteredCommit({ vaultRoot });
  assert.equal(snapshot.generation.objects.find(row => row.path === mapPath).sha256, expected);
  if (mode === 'layout') {
    assert.equal(readRegisteredObject(snapshot, mapPath).sha256, expected);
    const { checkCommittedIndex } = await import('../../scripts/check-bm25-index.mjs');
    const { queryLibrary } = await import('../../scripts/v3/library-query.mjs');
    const { inspectV3Graph } = await import('../../scripts/v3/obsidian-graph.mjs');
    assert.equal((await checkCommittedIndex(vaultRoot)).ok, true);
    assert.equal((await queryLibrary({ vaultRoot, query: 'Synthetic publication study' })).ok, true);
    assert.equal((await inspectV3Graph({ vaultRoot, checkConfiguration: false })).ok, true);
  } else {
    assert.throws(() => readRegisteredObject(snapshot, mapPath), error => {
      assert.equal(error.code, mode === 'missing' ? 'RF_PUBLICATION_PRESENTATION_ASSET_MISSING' : 'RF_PUBLICATION_PRESENTATION_ASSET_INVALID');
      assert.equal(error.details.path, mapPath);
      return true;
    });
  }
});

test('current policy rejects drift in a registered non-Wiki object', async t => {
  const prepare = await currentPolicyNextPaper(t, async (f, objects) => {
    const sidecar = join(f.vaultRoot, objects.find(row => row.kind === 'reader-presentation').path);
    await writeFile(sidecar, Buffer.concat([await readFile(sidecar), Buffer.from(' ')]));
  });
  await assert.rejects(prepare(), error => {
    assert.equal(error.code, 'RF_PUBLICATION_PREVIOUS_OBJECT_CHANGED');
    assert.match(error.details.path, /^\.apa-v3\/reading-first\/presentation\//);
    return true;
  });
});

test('edited registered Wiki note still publishes under current policy', async t => {
  const prepare = await currentPolicyNextPaper(t, async (f, objects) => {
    const note = join(f.vaultRoot, objects.find(row => row.path.startsWith('Wiki/sources/')).path);
    await writeFile(note, (await readFile(note, 'utf8')) + '\nHuman note added after publication.\n');
  });
  const prepared = await prepare();
  const authority = await readingFirstPublicationAuthority({ ...prepare.g, vaultRoot: prepare.vaultRoot }, prepared.plan);
  await registerBilingualPublication({ vaultRoot: prepare.vaultRoot, run: prepare.g.runId, plan: prepared.plan, sourceInputs: prepared.sourceInputs, ...authority });
  assert.equal((await applyBilingualPublication({ vaultRoot: prepare.vaultRoot, run: prepare.g.runId, plan: prepared.plan, ...authority })).status, 'committed');
});


test('rebased publication preserves manual content, binds its derivation and rejects later drift', async t => {
  const runtime = await import('../../scripts/v3/reading-first-runtime.mjs');
  assert.equal(typeof runtime.deriveRebasedReadingFirstPublicationSource, 'function');
  const f = await readingFirstPublicationFixture(t);
  await applyBilingualPublication(applyReadingFirstFixture(f));
  const g = await reviewedReadingFirstFixture(t, { currentRegistryRoot: f.vaultRoot,
    runId: 'run_' + 'e'.repeat(32), paperId: 'pap_' + 'e'.repeat(32),
    title: { en: 'Rebased reading', 'zh-CN': '变基论文' },
    knowledgeAliases: { en: ['SyntheticMethodAlias'], 'zh-CN': ['合成别名'] } });
  const source = await captureReadingFirstPublicationSource({ controller: g.controller, presentation: g.candidate });
  const target = join(f.vaultRoot, g.candidate.supportNotes[0].path);
  const original = await readFile(target, 'utf8');
  const edited = original.replace('<!-- AUTO:END shared-knowledge -->', 'HumanChangedAfterRenderNeedle\n<!-- AUTO:END shared-knowledge -->') + '\nOutside human content.\n';
  await writeFile(target, edited);
  const args = { vaultRoot: f.vaultRoot, generation: 'rebased-manual', evidenceMode: 'synthetic', resources: g.resources };
  await assert.rejects(prepareReadingFirstPublication({ ...args, source }), /RF_PUBLICATION_KNOWLEDGE_CHANGED_SINCE_RENDER/);
  const result = await runtime.deriveRebasedReadingFirstPublicationSource({ source, vaultRoot: f.vaultRoot });
  assert.equal(result.status, 'rebased');
  const data = await runtime.inspectReadingFirstPublicationSource(result.source);
  assert.deepEqual(data.candidate.notes, g.candidate.notes);
  assert.equal((await runtime.inspectReadingFirstPublicationSource(source)).candidate.presentation_fingerprint, g.candidate.presentation_fingerprint);
  const prepared = await prepareReadingFirstPublication({ ...args, source: result.source });
  assert.equal(prepared.review.reviewManifest.dependencies.knowledge_rebase, result.record.rebase_fingerprint);
  const bytes = prepared.review.outputInventory.find(row => row.path === g.candidate.supportNotes[0].path).bytes;
  assert.match(bytes.toString(), /HumanChangedAfterRenderNeedle/);
  assert.match(bytes.toString(), /Outside human content/);
  assert.equal(await readFile(target, 'utf8'), edited);
  await writeFile(target, edited + 'Later edit.\n');
  await assert.rejects(prepareReadingFirstPublication({ ...args, source: result.source }), /RF_PUBLICATION_KNOWLEDGE_CHANGED_SINCE_RENDER/);
  const again = await runtime.deriveRebasedReadingFirstPublicationSource({ source, vaultRoot: f.vaultRoot });
  await prepareReadingFirstPublication({ ...args, source: again.source });
  await assert.rejects(runtime.deriveRebasedReadingFirstPublicationSource({ source: result.source, vaultRoot: f.vaultRoot }));
});
