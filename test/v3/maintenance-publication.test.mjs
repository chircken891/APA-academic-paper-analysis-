import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { applyReadingFirstFixture, readingFirstPublicationAuthority, readingFirstPublicationFixture } from './helpers/reading-first-publication-fixtures.mjs';
import { readCommittedGeneration, readRegisteredCommit } from '../../scripts/v3/phase22-active-version.mjs';
import { applyBilingualPublication, dryRunBilingualPublication, registerBilingualPublication } from '../../scripts/v3/phase22-publication.mjs';
import { buildNoteRelocationReview } from '../../scripts/v3/note-relocation.mjs';
import { inspectManagedNote } from '../../scripts/v3/phase22-managed-markdown.mjs';
import { buildBilingualIndex } from '../../scripts/v3/phase22-search.mjs';
import { verifyReadingFirstPaperBytes, verifyReadingFirstPresentation } from '../../scripts/v3/reading-first-index.mjs';
import { syncCommittedGraph } from '../../scripts/v3/obsidian-graph-sync.mjs';
import { buildMapRefreshReview } from '../../scripts/v3/research-map-refresh.mjs';
import { isResearchMapStepEdge, isStagedResearchMap, researchMapCanvasSection } from '../../scripts/v3/research-map-canvas.mjs';
import { isMaintenanceApprovalReply } from '../../scripts/v3/maintenance-publication.mjs';

const script = fileURLToPath(new URL('../../scripts/v3/bilingual.mjs', import.meta.url));
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const publicationFolder = (root, run) => join(root, 'Eval', 'apa-v3', 'runs', run, 'publication');
const json = async path => JSON.parse(await readFile(path, 'utf8'));
async function assertMaintenanceToolsBound(root, run) {
  const pointer = await json(join(root, '.apa-v3/phase22/runs', run, 'CURRENT.json'));
  const bundle = await json(join(root, pointer.bundle.path));
  for (const file of ['lib/obsidian-link.mjs', 'v3/phase22-active-version.mjs']) {
    const path = fileURLToPath(new URL('../../scripts/' + file, import.meta.url));
    const hash = sha(await readFile(path));
    assert.ok(bundle.tool_bindings.some(row => row.path === path && row.sha256 === hash), file);
  }
}
function cli(root, command, run, args, env = process.env, entrypoint = script) {
  const result = spawnSync(process.execPath, [entrypoint, command, '--vault-root', root, '--run', run, ...args], { encoding: 'utf8', env, timeout: 120_000 });
  assert.ifError(result.error);
  assert.ok(result.stdout, result.stderr);
  return { exit: result.status, ...JSON.parse(result.stdout) };
}
async function review(root, run, mode, options, expected = 'review') {
  const optionsPath = join(root, run + '-options.json');
  await writeFile(optionsPath, JSON.stringify(options));
  const result = cli(root, 'maintenance-review', run, ['--mode', mode, '--options', optionsPath]);
  if (expected !== 'review') { assert.equal(result.error?.code, expected, JSON.stringify(result)); return result; }
  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.equal(result.status, 'review');
  const folder = publicationFolder(root, run);
  assert.equal(result.inventory_sha256, sha(await readFile(join(folder, 'candidate/INVENTORY.json'))));
  assert.equal(typeof (await json(join(folder, 'candidate/REVIEW.json'))).profile, 'string');
  assert.ok((await readFile(join(folder, 'candidate/INVENTORY.md'), 'utf8')).includes(result.hashes.output_inventory_hash));
  assert.equal(result.counts.create + result.counts.overwrite + result.counts.delete, result.targets.length);
  return result;
}
const apply = (root, run, hash) => cli(root, 'maintenance-apply', run,
  ['--inventory-sha256', hash, '--authorization-id', 'synthetic-approval-1', '--user-reply', '批准']);
async function published(t, options) {
  const fixture = await readingFirstPublicationFixture(t, options);
  assert.equal((await applyBilingualPublication(applyReadingFirstFixture(fixture))).status, 'committed');
  return fixture;
}
function assetMapping(fixture) {
  const { path, sha256, byte_length } = fixture.resources.find(row => row.path.startsWith('Figures/'));
  return { old_path: path, new_path: `Figures/${fixture.runId}/${posix.basename(path)}`, sha256, byte_length };
}

test('maintenance approval accepts the user reply as written and rejects questions or refusals', () => {
  for (const reply of ['批准', '我批准', '批准按该清单恢复 Dumas 布局', '确认执行', '同意 合并这两页。'])
    assert.equal(isMaintenanceApprovalReply(reply), true, reply);
  for (const reply of ['', '不批准', '暂不批准', '批准吗', '确认一下？', '批准\n再说', '看看再批准'])
    assert.equal(isMaintenanceApprovalReply(reply), false, reply);
});

test('map refresh CLI rejects an empty paper selection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'apa-map-refresh-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await review(root, 'empty-map-refresh', 'map-refresh', { papers: [] }, 'P22_MAINTENANCE_OPTIONS_INVALID');
});

async function knowledgeAdditionFixture(t) {
  const f = await published(t);
  const root = f.vaultRoot, run = 'knowledge-addition-maintenance';
  const prior = await readRegisteredCommit({ vaultRoot: root });
  const paper = prior.generation.papers.find(row => row.paper_id === f.paperId);
  const paperNotes = {}, before_sha256 = {}, index_lines = {};
  for (const [language, path] of Object.entries(paper.paths)) {
    const absolute = join(root, path), original = await readFile(absolute, 'utf8');
    const heading = language === 'en' ? 'Methods and concepts at a glance' : '方法与概念索引';
    index_lines[language] = `> [${language === 'en' ? 'Current method' : '本节方法'}](#^rf-methods)`;
    // Existing current-content edits are allowed and must be carried through byte for byte.
    const withIndex = `### 3.1 ${heading}\r\n\r\n> [!info] Test\r\n${index_lines[language]}\r\n\r\n### 3.2 Current method\r\n\r\nExisting material. ^rf-added-test-method\r\n\r\n`;
    const bytes = Buffer.from(original.replace(`### 3.1 ${heading}\n`, '### Original method index\n')
      .replace('<!-- AUTO:START reading -->\n', '$&' + withIndex) + '\nOwner annotation 🧪  \r\n');
    assert.notEqual(bytes.toString('utf8'), original);
    await writeFile(absolute, bytes);
    paperNotes[language] = bytes;
    before_sha256[language] = sha(bytes);
  }
  const runRoot = join(root, 'Eval', 'apa-v3', 'runs', paper.run_id);
  await mkdir(join(runRoot, 'science'), { recursive: true });
  await mkdir(join(runRoot, '.phase21-receipts'), { recursive: true });
  const methodsPath = join(runRoot, 'science', 'methods.json');
  const receiptPath = join(runRoot, '.phase21-receipts', 'methods.json');
  const methods = { role: 'Methods', run_id: paper.run_id, revision: '1', reusable_knowledge_candidates: { items: [
    { type: 'method', title: '示例聚合', english_title: 'Example aggregation', definition: 'Combine matched measures.',
      operation: 'Average the measures.', applicability_and_limit: 'Use a common measurement scale.', source_location: 'paper, physical page 1' },
    { type: 'method_context', title: '示例, 变换+(A&B)', english_title: 'Example transform', definition: 'Transform the resulting measure.',
      operation: 'Double the value.', applicability_and_limit: 'It preserves the order of real numbers.', source_location: 'paper, physical page 1' },
  ] } };
  const methodsBytes = Buffer.from(JSON.stringify(methods));
  const methods_sha256 = sha(methodsBytes);
  const receiptBytes = Buffer.from(JSON.stringify({ schema_version: 'phase21-owned-artifact-receipt-1.0', artifact_id: 'methods',
    run_id: paper.run_id, owner_actor_id: 'methods', role: 'methods', path: 'science/methods.json', revision: '1',
    sha256: methods_sha256, byte_length: methodsBytes.length }));
  await writeFile(methodsPath, methodsBytes);
  await writeFile(receiptPath, receiptBytes);
  const options = { paperId: paper.paper_id, before_sha256, methods_sha256, nodes: [
    { id: 'example-aggregation', candidate_index: 0, paragraphs_zh: ['对同尺度的测量值取平均。'], page: 1,
      applications: ['added-test-method'], index_lines },
    { id: 'example-transform', candidate_index: 1, paragraphs_zh: ['将测量值乘以 2。'], page: 1,
      applications: ['added-test-method'], index_lines },
  ] };
  return { root, run, prior, paper, paperNotes, index_lines, methodsPath, receiptPath, methods, methodsBytes, receiptBytes, options };
}

test('knowledge addition promotes only the approved method links and new shared nodes', async t => {
  const { root, run, prior, paper, paperNotes, index_lines, methodsPath, receiptPath, methods, methodsBytes, receiptBytes, options } =
    await knowledgeAdditionFixture(t);
  const outOfScope = structuredClone(options);
  outOfScope.nodes[0].index_lines.en = 'Existing material. ^rf-added-test-method';
  await review(root, 'knowledge-addition-out-of-scope', 'knowledge-addition', outOfScope, 'P22_KNOWLEDGE_ADDITION_INDEX_LINE_INVALID');
  const candidate = await review(root, run, 'knowledge-addition', options);
  const reviewManifest = await json(join(publicationFolder(root, run), 'candidate/REVIEW.json'));
  assert.equal(reviewManifest.profile, 'phase22-knowledge-addition-1.0');
  assert.equal(reviewManifest.scientific_review_hash, paper.dependencies.reading_review);
  assert.deepEqual(candidate.counts, { create: 6, overwrite: 3, delete: 0 });
  assert.equal((await readRegisteredCommit({ vaultRoot: root })).generation_id, prior.generation_id);
  const enPath = join(root, paper.paths.en);
  await writeFile(enPath, Buffer.concat([paperNotes.en, Buffer.from('Changed after review.\n')]));
  assert.equal(apply(root, run, candidate.inventory_sha256).error?.code, 'P22_KNOWLEDGE_ADDITION_PREIMAGE_CHANGED');
  await writeFile(enPath, paperNotes.en);
  await writeFile(methodsPath, Buffer.concat([methodsBytes, Buffer.from('\n')]));
  assert.equal(apply(root, run, candidate.inventory_sha256).error?.code, 'P22_KNOWLEDGE_ADDITION_METHODS_CHANGED');
  await writeFile(methodsPath, methodsBytes);
  const result = apply(root, run, candidate.inventory_sha256);
  assert.equal(result.status, 'committed', JSON.stringify(result));
  await assertMaintenanceToolsBound(root, run);
  const committed = await readCommittedGeneration({ vaultRoot: root });
  assert.equal(committed.generation_id, run, JSON.stringify(committed.errors));
  const { reader_presentation, ...updatedPaper } = committed.generation.papers.find(row => row.paper_id === paper.paper_id);
  assert.deepEqual(updatedPaper, Object.fromEntries(Object.entries(paper).filter(([key]) => key !== 'reader_presentation')));
  const presentation = verifyReadingFirstPresentation({ ...updatedPaper, reader_presentation },
    await readFile(join(root, reader_presentation.path)), committed.generation);
  for (const [language, path] of Object.entries(paper.paths)) {
    const bytes = await readFile(join(root, path));
    const links = bytes.toString('utf8').split('\r\n').find(line => line.startsWith(index_lines[language]));
    assert.match(links, /\.md#(?:English|%E4%B8%AD%E6%96%87)\).* · .*\.md#/);
    assert.ok(links.includes('../methods/%E7%A4%BA%E4%BE%8B,%20%E5%8F%98%E6%8D%A2+%28A&B%29.md#'), links);
    assert.deepEqual(Buffer.from(bytes.toString('utf8').replace(links, index_lines[language])), paperNotes[language]);
    verifyReadingFirstPaperBytes({ ...updatedPaper, reader_presentation }, language, bytes, committed.generation, presentation);
  }
  for (const method of methods.reusable_knowledge_candidates.items) {
    const path = `Wiki/methods/${method.title}.md`;
    assert.ok(committed.generation.shared_nodes.some(row => row.path === path));
    assert.ok(presentation.targets.support.some(row => row.path === path));
    const content = await readFile(join(root, path), 'utf8');
    assert.ok(content.includes(method.definition));
    assert.equal((content.match(/#\^rf-added-test-method/g) ?? []).length, 2);
    assert.equal(committed.index.documents.filter(row => row.path === path).length, 2);
  }
  assert.deepEqual(await readFile(methodsPath), methodsBytes);
  assert.deepEqual(await readFile(receiptPath), receiptBytes);
  assert.equal((await json(join(publicationFolder(root, run), 'VERIFICATION.json'))).status, 'passed');
});

async function legacyMapFixture(t) {
  const f = await published(t, { controlOptions: { presentationMode: 'writer', maxCalls: 6 } });
  const bilingual = (en, zh) => ({ en, 'zh-CN': zh });
  const map = structuredClone(f.presentationCatalog.map);
  map.findings = Array.from({ length: 4 }, (_, i) => ({ id: 'finding-' + (i + 1), section_id: 'findings',
    label: bilingual('Synthetic finding ' + (i + 1), '合成发现 ' + (i + 1)) }));
  map.relations = map.findings.map(row => ({ step_id: map.steps[0].id, finding_id: row.id }));
  const claims = map.findings.map(({ id }, i) => ({ id: 'claim-' + (i + 1), title: bilingual('Claim ' + (i + 1), '论点 ' + (i + 1)),
    evidence: bilingual('Synthetic evidence', '合成证据'), limit: bilingual('Synthetic limits', '合成限制'),
    finding_ids: [id], branch_id: i < 2 ? 'design-branch' : 'findings-branch', section_id: 'findings' }));
  const sectionTitles = Object.fromEntries(f.views.map(view => [view.language,
    Object.fromEntries(view.sections.map(section => [section.id, section.heading]))]));
  const argument = { question: { text: bilingual('What does the study test?', '研究检验了什么？'), section_id: 'design' }, claims,
    branches: [{ id: 'design-branch', name: bilingual('Design', '设计') }, { id: 'findings-branch', name: bilingual('Findings', '发现') }],
    relations: ['question', ...claims.map(row => row.id)].map((from, i) => ({ from, to: claims[i]?.id ?? 'conclusion', label: '机制推进' })),
    conclusion: { text: bilingual('The data support the synthetic finding.', '数据支持这项合成发现。'), section_id: 'conclusion' } };
  const primaryFindingIds = [map.findings[0].id];
  return { f, options: { papers: [{ paperId: f.paperId, map, argument, primaryFindingIds, sectionTitles }] } };
}

test('map refresh registers two exact Canvas assets and replaces only the old diagram and its navigation', async t => {
  const { f, options } = await legacyMapFixture(t), root = f.vaultRoot, run = 'map-maintenance';
  const prior = await readCommittedGeneration({ vaultRoot: root });
  assert.equal(prior.ok, true);
  const before = prior.generation.papers.find(paper => paper.paper_id === f.paperId);
  const beforePresentation = await readFile(join(root, before.reader_presentation.path));
  const priorNotes = new Map();
  for (const path of Object.values(before.paths)) {
    const absolute = join(root, path);
    const text = await readFile(absolute, 'utf8') + '\nUser annotation 🧪   \r\n';
    assert.match(text, /```mermaid\nflowchart TD\n/);
    await writeFile(absolute, text);
    priorNotes.set(path, text);
  }
  const obsidian = new Map([['graph.json', '{"private_setting":true}'], ['community-plugins.json', '["better-embedded-canvas"]'],
    ['plugins/better-embedded-canvas/main.js', '// local test bytes']]);
  for (const [path, bytes] of obsidian) {
    const target = join(root, '.obsidian', path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
  const graph = await syncCommittedGraph({ vaultRoot: root, enableAutoSync: true });
  assert.equal(graph.status, 'synchronized');
  obsidian.set('graph.json', await readFile(join(root, '.obsidian/graph.json'), 'utf8'));
  const candidate = await review(root, run, 'map-refresh', options);
  assert.deepEqual(candidate.counts, { create: 6, overwrite: 3, delete: 0 });
  assert.equal((await readRegisteredCommit({ vaultRoot: root })).generation_id, prior.generation_id);
  for (const [path, text] of priorNotes) assert.equal(await readFile(join(root, path), 'utf8'), text);
  const transaction = apply(root, run, candidate.inventory_sha256);
  assert.equal(transaction.status, 'committed', JSON.stringify(transaction));
  assert.equal(transaction.graph_sync.status, 'current');
  assert.equal(transaction.graph_sync.nativeNodeCount, graph.nativeNodeCount);
  const committed = await readCommittedGeneration({ vaultRoot: root });
  assert.equal(committed.generation_id, run, JSON.stringify(committed.errors));
  const paper = committed.generation.papers.find(row => row.paper_id === f.paperId);
  assert.deepEqual(paper.dependencies, before.dependencies);
  assert.equal(paper.core_hash, before.core_hash);
  const presentation = verifyReadingFirstPresentation(paper, await readFile(join(root, paper.reader_presentation.path)), committed.generation);
  assert.deepEqual(await readFile(join(root, before.reader_presentation.path)), beforePresentation);
  for (const language of ['en', 'zh-CN']) {
    const path = paper.paths[language], text = await readFile(join(root, path), 'utf8');
    const oldMap = /^(?:#{2,3} (?:2\.1 )?(?:Research map|研究导图)\n\n)?```mermaid\n[\s\S]*?^```\n\n(?:- \[[^\r\n]*\]\(#[^\r\n]*\)\n)+\n/m;
    const newMap = /^### (?:2\.1 )?(?:Research map|研究导图)\n\n[^\n]+\n\n!\[\[Figures\/[^\n]+\.canvas\|(?:Research map|研究导图)\|640\]\]\n\n\[\[Figures\/[^\n]+\.canvas\|[^\n]+\]\]\n\n/m;
    assert.match(priorNotes.get(path), oldMap);
    assert.match(text, newMap);
    assert.equal(text.replace(newMap, ''), priorNotes.get(path).replace(oldMap, ''));
    verifyReadingFirstPaperBytes(paper, language, Buffer.from(text), committed.generation, presentation);
    const assetPath = `Figures/${f.runId}/research-map.${language}.canvas`, asset = await readFile(join(root, assetPath));
    assert.deepEqual(presentation.presentation_assets.find(row => row.language === language),
      { kind: 'research-map-canvas', language, path: assetPath, sha256: sha(asset), byte_length: asset.length });
    assert.ok(presentation.targets.assets.includes(assetPath));
    assert.ok(committed.generation.objects.some(row => row.kind === 'asset' && row.path === assetPath && row.sha256 === sha(asset)));
    const title = /^### ([^\r\n]+)\n/.exec(newMap.exec(text)[0])[1];
    assert.ok(committed.index.documents.some(row => row.path === path && row.anchor === title));
  }
  for (const [path, bytes] of obsidian) assert.equal(await readFile(join(root, '.obsidian', path), 'utf8'), bytes);
  const journal = await readFile(join(root, transaction.journal_path));
  assert.equal(apply(root, run, candidate.inventory_sha256).error?.code, 'P22_MAINTENANCE_ATTEMPT_EXISTS');
  assert.deepEqual(await readFile(join(root, transaction.journal_path)), journal);
  assert.equal((await json(join(publicationFolder(root, run), 'VERIFICATION.json'))).status, 'passed');
});

async function registerLegacyCanvas(root, options) {
  const run = 'initial-map-maintenance';
  const first = await review(root, run, 'map-refresh', options);
  const transaction = apply(root, run, first.inventory_sha256);
  assert.equal(transaction.status, 'committed', JSON.stringify(transaction));
  const base = await readCommittedGeneration({ vaultRoot: root });
  assert.equal(base.generation_id, run, JSON.stringify(base.errors));
  return base;
}

test('refresh keeps the current geometry of every existing research map node', async t => {
  const { f, options } = await legacyMapFixture(t), root = f.vaultRoot;
  await registerLegacyCanvas(root, options);
  const path = 'Figures/' + f.runId + '/research-map.en.canvas';
  const original = await json(join(root, path));
  const node = original.nodes[0];
  const expected = { x: node.x + 87, y: node.y - 33, width: node.width + 8, height: node.height + 12 };
  Object.assign(node, expected);
  for (const edge of original.edges) if (edge.toEnd === 'arrow') delete edge.toEnd;
  const bytes = Buffer.from(JSON.stringify(original));
  await writeFile(join(root, path), bytes);
  const prepared = await buildMapRefreshReview({ vaultRoot: root, runId: 'map-refresh-keeps-geometry',
    generation: 'map-refresh-keeps-geometry', ...options });
  const changed = prepared.outputInventory.find(row => row.path === path);
  assert.equal(changed.before_sha256, sha(bytes));
  const kept = JSON.parse(changed.bytes).nodes.find(row => row.id === node.id);
  assert.deepEqual({ x: kept.x, y: kept.y, width: kept.width, height: kept.height }, expected);
});

test('full map refresh requires existing step links and preserves current node geometry', async t => {
  const { f, options } = await legacyMapFixture(t), root = f.vaultRoot;
  const selection = options.papers[0];
  const step = { id: 'selection', section_id: 'design', label: { en: 'Select eligible records', 'zh-CN': '筛选合格记录' } };
  selection.map.steps.unshift(step);
  selection.map.step_links = [{ from_step_id: step.id, to_step_id: selection.map.steps[1].id,
    label: { en: 'Eligible records', 'zh-CN': '合格记录' } }];
  await registerLegacyCanvas(root, options);
  const path = `Figures/${f.runId}/research-map.en.canvas`;
  const original = await json(join(root, path));
  const edge = original.edges.find(isResearchMapStepEdge);
  const node = original.nodes.find(row => row.id === edge.fromNode);
  assert.match(node.text, /Select eligible records/);
  node.x += 75;
  node.y -= 20;
  // Obsidian may omit default edge properties during a geometry edit.
  delete edge.toEnd;
  await writeFile(join(root, path), JSON.stringify(original));
  const input = { vaultRoot: root, runId: 'refresh-method-flow', generation: 'refresh-method-flow', ...options };
  const omitted = structuredClone(input);
  delete omitted.papers[0].map.step_links;
  await assert.rejects(buildMapRefreshReview(omitted), { code: 'P22_MAP_REFRESH_STEP_LINKS_REQUIRED' });
  const invalid = structuredClone(input);
  invalid.papers[0].map.step_links[0].from_step_id = 'unregistered';
  await assert.rejects(buildMapRefreshReview(invalid), { code: 'RF_CANVAS_STEP_LINK_INVALID' });
  const refreshed = await buildMapRefreshReview(input);
  const candidate = JSON.parse(refreshed.outputInventory.find(row => row.path === path).bytes);
  const current = candidate.nodes.find(row => row.id === node.id);
  assert.deepEqual(current, node);
  assert.deepEqual(candidate.edges.find(isResearchMapStepEdge), { ...edge, toEnd: 'arrow' });
});

test('stage map refresh preserves both language layouts and requires the existing stage data', async t => {
  const { f, options } = await legacyMapFixture(t), root = f.vaultRoot;
  await registerLegacyCanvas(root, options);
  const enCanvas = join(root, `Figures/${f.runId}/research-map.en.canvas`);
  const enBefore = await json(enCanvas);
  const movedQuestion = enBefore.nodes.find(node => node.text?.includes('What does the study test?'));
  movedQuestion.x += 133;
  movedQuestion.height += 29;
  await writeFile(enCanvas, JSON.stringify(enBefore));
  const zhCanvas = `Figures/${f.runId}/research-map.zh-CN.canvas`;
  const zhNote = join(root, f.candidate.notes.find(row => row.language === 'zh-CN').path);
  const zhGuide = researchMapCanvasSection({ canvasPath: zhCanvas, language: 'zh-CN' }).split('\n\n')[0];
  const personalGuide = '先看我标出的临床结局，再看相应方法。';
  const zhBefore = await readFile(zhNote, 'utf8');
  assert.ok(zhBefore.includes(zhGuide));
  await writeFile(zhNote, zhBefore.replace(zhGuide, personalGuide));
  const selection = options.papers[0], { argument, map } = selection;
  const bilingual = (en, zh) => ({ en, 'zh-CN': zh });
  const design = map.steps[0];
  const screening = { id: 'eligible-records', section_id: 'design', label: bilingual('Select eligible records', '筛选合格记录') };
  map.steps.unshift(screening);
  map.step_links = [{ from_step_id: screening.id, to_step_id: design.id, label: bilingual('Eligible records', '合格记录') }];
  argument.stage_map = {
    stages: [
      { id: 'screening', title: bilingual('Evidence selection', '证据筛选'),
        entry: bilingual('Select records under the documented criteria.', '按既定标准选择记录。'),
        step_ids: [screening.id], claim_ids: argument.claims.slice(0, 2).map(row => row.id) },
      { id: 'testing', title: bilingual('Analysis of selected evidence', '入选证据的分析'),
        entry: bilingual('Carry eligible records forward for analysis.', '把合格记录交给后续分析。'),
        step_ids: [design.id], claim_ids: argument.claims.slice(2).map(row => row.id) },
    ],
    transitions: [{ from: 'screening', to: 'testing', label: bilingual('The eligible records enter the analysis.', '合格记录进入分析。') }],
    step_text: Object.fromEntries(map.steps.map(row => [row.id, row.label])),
    finding_text: Object.fromEntries(map.findings.map(row => [row.id, row.label])),
  };
  for (const relation of map.relations.slice(0, 2)) relation.step_id = screening.id;
  const upgrade = await review(root, 'stage-map-upgrade', 'map-refresh', options);
  assert.equal(apply(root, 'stage-map-upgrade', upgrade.inventory_sha256).status, 'committed');
  const input = { vaultRoot: root, runId: 'refresh-stages', generation: 'refresh-stages', ...options };
  for (const language of ['en', 'zh-CN']) {
    const canvasPath = `Figures/${f.runId}/research-map.${language}.canvas`;
    const notePath = f.candidate.notes.find(row => row.language === language).path;
    const note = await readFile(join(root, notePath), 'utf8');
    if (language === 'en') assert.ok(note.includes(researchMapCanvasSection({ canvasPath, language, staged: true, methodsFirst: true })));
    else assert.equal(note, zhBefore.replace(zhGuide, personalGuide));
    const canvas = await json(join(root, canvasPath));
    assert.ok(isStagedResearchMap(canvas));
    if (language === 'en') {
      const question = canvas.nodes.find(row => row.id === movedQuestion.id);
      for (const key of ['x', 'y', 'width', 'height']) assert.equal(question[key], movedQuestion[key]);
    }
    const stepEdge = canvas.edges.find(isResearchMapStepEdge);
    const moved = canvas.nodes.find(row => row.id === stepEdge.fromNode);
    moved.x += 101;
    moved.y -= 16;
    const bytes = Buffer.from(JSON.stringify(canvas));
    await writeFile(join(root, canvasPath), bytes);
    const result = await buildMapRefreshReview(input);
    const candidate = result.outputInventory.find(row => row.path === canvasPath);
    assert.equal(candidate.before_sha256, sha(bytes));
    const regenerated = JSON.parse(candidate.bytes);
    assert.ok(isStagedResearchMap(regenerated));
    assert.deepEqual(regenerated.nodes.find(row => row.id === moved.id), moved);
  }
  const missing = structuredClone(input);
  delete missing.papers[0].argument.stage_map;
  await assert.rejects(buildMapRefreshReview(missing), { code: 'P22_MAP_REFRESH_STAGE_MAP_REQUIRED' });
  const missingFlow = structuredClone(input);
  delete missingFlow.papers[0].map.step_links;
  await assert.rejects(buildMapRefreshReview(missingFlow), { code: 'P22_MAP_REFRESH_STEP_LINKS_REQUIRED' });
});

test('maintenance can apply a precise geometry change to one language Canvas only', async t => {
  const f = await published(t), root = f.vaultRoot, run = 'map-layout-only';
  const selected = f.candidate.generated_assets.find(row => row.language === 'zh-CN');
  const other = f.candidate.generated_assets.find(row => row.language === 'en');
  const before = await readFile(join(root, selected.path));
  const sibling = await readFile(join(root, other.path));
  const notes = await Promise.all(f.candidate.notes.map(row => readFile(join(root, row.path))));
  const expected = JSON.parse(before), { id, x, y, width, height } = expected.nodes[0];
  const node = { id, x: x + 42, y: y - 13, width, height };
  const canvasLayout = { language: 'zh-CN', before_sha256: sha(before), nodes: [node] };
  const selection = { paperId: f.paperId, canvasLayout };
  const options = { papers: [selection] };
  await assert.rejects(buildMapRefreshReview({ vaultRoot: root, runId: run, generation: run,
    papers: [{ ...selection, canvasLayout: { ...canvasLayout, before_sha256: 'sha256:' + '0'.repeat(64) } }] }),
    { code: 'P22_MAP_REFRESH_LAYOUT_PREIMAGE_CHANGED' });
  const candidate = await review(root, run, 'map-refresh', options);
  assert.ok(candidate.targets.includes(selected.path));
  assert.ok(!candidate.targets.includes(other.path));
  assert.ok(!candidate.targets.some(path => path.startsWith('Wiki/')));
  const transaction = apply(root, run, candidate.inventory_sha256);
  assert.equal(transaction.status, 'committed', JSON.stringify(transaction));
  Object.assign(expected.nodes[0], node);
  assert.deepEqual(await json(join(root, selected.path)), expected);
  assert.deepEqual(await readFile(join(root, other.path)), sibling);
  assert.deepEqual(await Promise.all(f.candidate.notes.map(row => readFile(join(root, row.path)))), notes);
});

test('registered map refresh overwrites its assets in place and changes only the selected reading paragraph', async t => {
  const { f, options } = await legacyMapFixture(t), root = f.vaultRoot, run = 'registered-map-maintenance';
  const base = await registerLegacyCanvas(root, options), [paper] = base.generation.papers;
  const previousPresentation = await readFile(join(root, paper.reader_presentation.path));
  const priorManifest = verifyReadingFirstPresentation(paper, previousPresentation, base.generation);
  const priorNotes = {};
  for (const [language, path] of Object.entries(paper.paths)) {
    const note = join(root, path);
    priorNotes[language] = await readFile(note, 'utf8') + '\nUser annotation 🧪   \r\n';
    await writeFile(note, priorNotes[language]);
  }
  const selection = options.papers[0];
  selection.map.steps[0].label.en = 'Updated map display label';
  selection.map.steps[0].label['zh-CN'] = '更新的导图展示标签';
  const oldCanvasPath = priorManifest.presentation_assets.find(row => row.language === 'en').path;
  const [before] = researchMapCanvasSection({ canvasPath: oldCanvasPath, language: 'en' }).split('\n');
  const after = 'Read the research map from the left column, then follow the findings to the claims and conclusion.';
  const edit = { before, after };
  selection.noteWordingEdits = { en: [edit] };

  const candidate = await review(root, run, 'map-refresh', options);
  assert.deepEqual(candidate.counts, { create: 4, overwrite: 4, delete: 0 });
  const folder = publicationFolder(root, run);
  const inventory = await json(join(folder, 'candidate/INVENTORY.json'));
  assert.ok(!inventory.files.some(row => row.path === paper.paths['zh-CN']));
  for (const asset of priorManifest.presentation_assets) {
    const row = inventory.files.find(item => item.path === asset.path);
    assert.equal(row.action, 'overwrite');
    assert.equal(row.before_sha256, asset.sha256);
    assert.equal(row.before_byte_length, asset.byte_length);
    assert.equal(sha(await readFile(join(root, asset.path))), asset.sha256);
  }
  const reviewManifest = await json(join(folder, 'candidate/REVIEW.json'));
  assert.deepEqual(reviewManifest.provenance_limits.note_wording_edits,
    [{ paper_id: f.paperId, language: 'en', path: paper.paths.en, ...edit }]);
  const transaction = apply(root, run, candidate.inventory_sha256);
  assert.equal(transaction.status, 'committed', JSON.stringify(transaction));
  assert.equal(apply(root, run, candidate.inventory_sha256).error?.code, 'P22_MAINTENANCE_ATTEMPT_EXISTS');

  const committed = await readCommittedGeneration({ vaultRoot: root });
  assert.equal(committed.generation_id, run, JSON.stringify(committed.errors));
  const [updated] = committed.generation.papers;
  const presentation = verifyReadingFirstPresentation(updated, await readFile(join(root, updated.reader_presentation.path)), committed.generation);
  assert.notEqual(updated.reader_presentation.path, paper.reader_presentation.path);
  assert.deepEqual(await readFile(join(root, paper.reader_presentation.path)), previousPresentation);
  assert.deepEqual(updated.dependencies, paper.dependencies);
  assert.equal(updated.core_hash, paper.core_hash);
  assert.deepEqual(presentation.targets.assets, priorManifest.targets.assets);
  assert.deepEqual(presentation.targets.support, priorManifest.targets.support);
  assert.deepEqual(presentation.presentation_assets.map(row => row.path), priorManifest.presentation_assets.map(row => row.path));
  for (const asset of presentation.presentation_assets) {
    const bytes = await readFile(join(root, asset.path));
    assert.equal(asset.sha256, sha(bytes));
    assert.equal(asset.byte_length, bytes.length);
    assert.equal(committed.generation.objects.filter(row => row.path === asset.path).length, 1);
  }
  assert.notEqual(presentation.presentation_assets.find(row => row.language === 'en').sha256,
    priorManifest.presentation_assets.find(row => row.language === 'en').sha256);
  for (const [language, path] of Object.entries(updated.paths)) {
    const bytes = await readFile(join(root, path));
    assert.equal(bytes.toString('utf8'), language === 'en' ? priorNotes.en.replace(before, after) : priorNotes[language]);
    verifyReadingFirstPaperBytes(updated, language, bytes, committed.generation, presentation);
  }
});

test('registered map refresh refuses wording edits outside a unique, structurally unchanged map paragraph', async t => {
  const { f, options } = await legacyMapFixture(t), root = f.vaultRoot;
  const base = await registerLegacyCanvas(root, options), [paper] = base.generation.papers;
  const notePath = join(root, paper.paths.en);
  await writeFile(notePath, await readFile(notePath, 'utf8') + '\nRead the research map in my own way.\n');
  const canvasPath = `Figures/${f.runId}/research-map.en.canvas`;
  const [before] = researchMapCanvasSection({ canvasPath, language: 'en' }).split('\n');
  const after = 'Read the research map from the left column.';
  const edit = { before, after };
  const attempts = [
    { en: [{ before: before.slice(0, -1), after }] },
    { en: [{ before: 'Read the research map in my own way.', after }] },
    { en: [{ ...edit, after: `### ${after}` }] },
    { en: [{ ...edit, after: `${after}\n\nNew paragraph.` }] },
    { en: [{ ...edit, after: `${after} [[Unregistered destination]]` }] },
    { en: [{ ...edit, after: `${after} See 7 results.` }] },
    { en: [edit, edit] },
    { fr: [edit] },
  ];
  for (const noteWordingEdits of attempts) {
    await assert.rejects(buildMapRefreshReview({ vaultRoot: root, runId: 'invalid-map-maintenance', generation: 'invalid-map-maintenance',
      papers: [{ ...options.papers[0], noteWordingEdits }] }), { code: 'P22_MAP_REFRESH_WORDING_INVALID' });
  }
  assert.equal((await readRegisteredCommit({ vaultRoot: root })).generation_id, base.generation_id);
});

test('compact map refresh moves the map ahead of design and synchronizes bilingual anchors', async t => {
  const { f, options } = await legacyMapFixture(t), root = f.vaultRoot, run = 'compact-map-maintenance';
  const commitPath = join(root, '.apa-v3/phase22/COMMITTED.json'), commit = await json(commitPath);
  const generation = await json(join(root, commit.active.path)), [paper] = generation.papers;
  const manifestPath = join(root, paper.reader_presentation.path), manifest = await json(manifestPath);
  const notes = {}, expected = [];
  for (const [language, path] of Object.entries(paper.paths)) {
    const en = language === 'en', originalDesign = en ? 'Study design' : '研究设计';
    const design = `${originalDesign}, A+B & C`;
    const next = en ? 'Measurements: A/B (in vivo)' : '测量（体内）';
    const mapTitle = en ? 'Research map' : '研究导图';
    const href = (title, legacy = false) => '#' + (legacy ? encodeURIComponent(title).replaceAll('%2F', '/') : encodeURI(title))
      .replaceAll('(', '%28').replaceAll(')', '%29');
    const entry = (title, legacy = false) => `>   - [${title}](${href(title, legacy)})\n`;
    const module = `## 2. ${design}\n\n`;
    const first = `2.1 ${design}`, second = `2.2 ${next}`;
    const oldMap = `\`\`\`mermaid\nflowchart LR\n  design["Design"]\n\`\`\`\n\n${en ? 'Findings not shown in the map: example' : '未画入导图的发现：示例'}\n\n`;
    const lead = en ? 'Follow the main line from left to right, then consult **the 7 linked details**.' : '沿主线从左向右看，再查阅 **7 项关联细节**。';
    const revisedLead = en ? 'Follow the main steps in order, then consult **the 7 linked details**.' : '按顺序阅读主要步骤，再查阅 **7 项关联细节**。';
    const links = `${lead} [${next}](${href(second, en)})\n\n`;
    const duplicate = 'Duplicate map wording.';
    const personal = `\nUser annotation 🧪 [${first}](${href(first, en)})   \n`;
    const original = (await readFile(join(root, path), 'utf8'))
      .replace('<!-- AUTO:END source -->', `> [!note] ${en ? 'Contents' : '目录'}\n${entry(first, en)}${entry(second, en)}\n`
        + `> [${design}](${href(first, en)})\n\n<!-- AUTO:END source -->`)
      .replace(new RegExp(`^## ${originalDesign}\\n\\n### ${mapTitle}\\n\\n` + '```mermaid\\n[\\s\\S]*?^\`\`\`\\n\\n(?:- [^\\n]+\\n)+\\n', 'm'), module)
      .replace(`### ${originalDesign}\n\n`, `### ${first}\n\n`)
      .replace(en ? '## Methods\n' : '## 方法\n', `${oldMap}${links}${duplicate}\n\n### ${second}\n\n${duplicate}\n\nMeasurement details.\n\n$&`)
      + personal;
    assert.match(original, /\`\`\`mermaid\nflowchart LR\n/);
    assert.ok(original.includes(module + `### ${first}\n`));
    options.papers[0].sectionTitles[language].design = first;
    notes[language] = Buffer.from(original.replaceAll('\n', '\r\n'));
    await writeFile(join(root, path), notes[language]);
    const managedHash = inspectManagedNote(notes[language]).managedHash;
    generation.objects.find(row => row.path === path).sha256 = managedHash;
    Object.assign(manifest.targets.notes[language], { managed_hash: managedHash, byte_sha256: sha(notes[language]) });
    const mapHeading = `2.1 ${mapTitle}`, afterFirst = `2.2 ${design}`, afterSecond = `2.3 ${next}`;
    const text = original
      .replace(entry(first, en) + entry(second, en), entry(mapHeading) + entry(afterFirst) + entry(afterSecond))
      .replace(`[${design}](${href(first, en)})`, `[${design}](${href(afterFirst)})`)
      .replace(`### ${first}\n`, `### ${afterFirst}\n`)
      .replace(`### ${second}\n`, `### ${afterSecond}\n`)
      .replace(oldMap + links, links.replace(href(second, en), href(afterSecond)));
    const before = links.trimEnd().replace(href(second, en), href(afterSecond));
    expected.push({ language, path, text: text.replaceAll('\n', '\r\n'), module: module.replaceAll('\n', '\r\n'), mapHeading, afterFirst,
      edit: { before, after: before.replace(lead, revisedLead) }, duplicate });
  }
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  await writeFile(manifestPath, manifestBytes);
  generation.objects.find(row => row.path === paper.reader_presentation.path).sha256 = paper.reader_presentation.sha256 = sha(manifestBytes);
  const files = [{ path: paper.reader_presentation.path, bytes: manifestBytes }];
  for (const path of [...manifest.targets.assets, ...manifest.targets.support.map(row => row.path)]) {
    files.push({ path, bytes: await readFile(join(root, path)) });
  }
  const index = buildBilingualIndex({ generation, validatedInputs: { papers: [{ readingFirst: manifest, notes }], files } });
  const activeBytes = Buffer.from(JSON.stringify(index.generation));
  await writeFile(join(root, commit.active.path), activeBytes);
  await writeFile(join(root, commit.index.path), index.bytes);
  commit.active.sha256 = sha(activeBytes);
  commit.index.sha256 = sha(index.bytes);
  await writeFile(commitPath, JSON.stringify(commit));

  const candidate = await review(root, run, 'map-refresh', options);
  const transaction = apply(root, run, candidate.inventory_sha256);
  assert.equal(transaction.status, 'committed', JSON.stringify(transaction));
  const committed = await readCommittedGeneration({ vaultRoot: root });
  assert.equal(committed.generation_id, run, JSON.stringify(committed.errors));
  for (const { language, path, text, module, mapHeading, afterFirst } of expected) {
    const note = await readFile(join(root, path), 'utf8');
    assert.ok(note.includes(module + `### ${mapHeading}\r\n`), 'map must lead module 2');
    assert.equal(note.replace(/^### 2\.1 (?:Research map|研究导图)\r\n\r\n[\s\S]*?(?=^### 2\.2 )/m, ''), text);
    const canvas = await json(join(root, `Figures/${f.runId}/research-map.${language}.canvas`));
    assert.ok(canvas.nodes.some(node => node.text?.includes(`[[${path.replace(/\.md$/, '')}#${afterFirst}|`)));
    assert.ok(committed.index.documents.some(row => row.path === path && row.anchor === mapHeading));
  }
  const selection = options.papers[0];
  const sectionTitles = structuredClone(selection.sectionTitles);
  for (const { language, afterFirst } of expected) sectionTitles[language].design = afterFirst;
  const noteWordingEdits = Object.fromEntries(expected.map(({ language, edit }) => [language, [edit]]));
  const input = { vaultRoot: root, runId: 'compact-map-wording', generation: 'compact-map-wording' };
  const refresh = await buildMapRefreshReview({ ...input, papers: [{ ...selection, sectionTitles, noteWordingEdits }] });
  for (const { path, edit } of expected) {
    const before = await readFile(join(root, path), 'utf8');
    assert.equal(refresh.outputInventory.find(row => row.path === path).bytes.toString('utf8'), before.replace(edit.before, edit.after));
  }
  const [{ duplicate }] = expected;
  await assert.rejects(buildMapRefreshReview({ ...input, papers: [{ ...selection, sectionTitles,
    noteWordingEdits: { en: [{ before: duplicate, after: 'Revised duplicate map wording.' }] } }] }),
  { code: 'P22_MAP_REFRESH_WORDING_INVALID', details: { path: expected[0].path, reason: 'paragraph-scope', matches: 2 } });
});

test('map refresh refuses out-of-scope writes and rereads the approved preimages', async t => {
  const { f, options } = await legacyMapFixture(t), root = f.vaultRoot, run = 'map-maintenance-drift';
  await review(root, 'map-maintenance-override', 'map-refresh', {
    papers: [{ ...options.papers[0], target: '.obsidian/graph.json' }],
  }, 'P22_MAINTENANCE_OPTIONS_INVALID');
  const candidate = await review(root, run, 'map-refresh', options);
  const note = join(root, f.candidate.notes[0].path);
  await writeFile(note, await readFile(note, 'utf8') + '\nNew user annotation after approval preview.\n');
  assert.equal(apply(root, run, candidate.inventory_sha256).error?.code, 'P22_MAINTENANCE_REVIEW_CHANGED');
  await assert.rejects(readFile(join(publicationFolder(root, run), 'APPROVAL.json')), { code: 'ENOENT' });
  assert.notEqual((await readRegisteredCommit({ vaultRoot: root })).generation_id, run);
});

test('maintenance CLI approves the exact asset relocation and does not rewrite it on repeat', async t => {
  const f = await published(t), root = f.vaultRoot, run = 'asset-maintenance';
  const mapping = assetMapping(f), old = await readFile(join(root, mapping.old_path));
  const marker = join(root, '.apa-v3/phase22/COMMITTED.json'), prior = await readFile(marker);
  const candidate = await review(root, run, 'relocate', { assetMappings: [mapping] });
  assert.deepEqual(await readFile(marker), prior);
  assert.ok(candidate.targets.includes(mapping.new_path));
  assert.equal(candidate.counts.delete, 0);
  assert.equal(apply(root, run, 'sha256:' + '0'.repeat(64)).error?.code, 'P22_MAINTENANCE_INVENTORY_MISMATCH');
  await assert.rejects(readFile(join(publicationFolder(root, run), 'APPROVAL.json')), { code: 'ENOENT' });
  assert.deepEqual(await readFile(marker), prior);
  const transaction = apply(root, run, candidate.inventory_sha256);
  assert.equal(transaction.status, 'committed', JSON.stringify(transaction));
  assert.deepEqual(await readFile(join(root, mapping.new_path)), old);
  assert.deepEqual(await readFile(join(root, mapping.old_path)), old);
  const current = await readRegisteredCommit({ vaultRoot: root });
  assert.equal(current.generation_id, run);
  assert.ok(current.generation.objects.some(row => row.path === mapping.new_path));
  assert.ok(!current.generation.objects.some(row => row.path === mapping.old_path));
  const folder = publicationFolder(root, run);
  const approval = await json(join(folder, 'APPROVAL.json')), window = await json(join(folder, 'MAINTENANCE-WINDOW.json'));
  assert.equal(approval.user_reply, '批准');
  assert.equal(approval.inventory_sha256, candidate.inventory_sha256);
  assert.equal(Date.parse(window.ends_at) - Date.parse(window.starts_at), 15 * 60_000);
  const verification = await json(join(folder, 'VERIFICATION.json'));
  assert.equal(verification.status, 'passed');
  assert.equal(verification.verified_files.length, candidate.targets.length);
  const paths = [marker, join(root, transaction.journal_path), join(folder, 'APPROVAL.json'), join(folder, 'RESULT.md')];
  const committed = await Promise.all(paths.map(path => readFile(path)));
  assert.equal(apply(root, run, candidate.inventory_sha256).error?.code, 'P22_MAINTENANCE_ATTEMPT_EXISTS');
  assert.deepEqual(await Promise.all(paths.map(path => readFile(path))), committed);
});

test('maintenance apply rebuilds the review and refuses current output drift', async t => {
  const f = await published(t), root = f.vaultRoot, run = 'stale-maintenance';
  const mapping = assetMapping(f), candidate = await review(root, run, 'relocate', { assetMappings: [mapping] });
  const target = join(root, mapping.new_path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, await readFile(join(root, mapping.old_path)));
  const result = apply(root, run, candidate.inventory_sha256);
  assert.equal(result.error?.code, 'P22_MAINTENANCE_REVIEW_CHANGED', JSON.stringify(result));
  await assert.rejects(readFile(join(publicationFolder(root, run), 'APPROVAL.json')), { code: 'ENOENT' });
  assert.notEqual((await readRegisteredCommit({ vaultRoot: root })).generation_id, run);
});

test('a path-only maintenance plan registers through its owned relocation review', async t => {
  const f = await published(t, { controlOptions: { noteLayout: 'legacy-flat-1.0' } }), root = f.vaultRoot, run = 'note-maintenance';
  const papers = [{ paperId: f.paperId, sourceLanguage: 'en' }];
  await review(root, f.runId, 'relocate', { papers }, 'P22_MAINTENANCE_ATTEMPT_EXISTS');
  const owned = await buildNoteRelocationReview({ vaultRoot: root, runId: run, generation: run, papers });
  await assert.rejects(dryRunBilingualPublication({ vaultRoot: root, run, review: structuredClone(owned) }), { code: 'P22_REVIEW_NOT_OWNED' });
  const { plan } = await dryRunBilingualPublication({ vaultRoot: root, run, review: owned });
  await assert.rejects(registerBilingualPublication({ vaultRoot: root, run, plan: structuredClone(plan) }), { code: 'P22_PUBLICATION_PLAN_NOT_OWNED' });
  await assert.rejects(registerBilingualPublication({ vaultRoot: root, run, plan }), { code: 'P22_PUBLICATION_CONTROL_REQUIRED' });
  const candidate = await review(root, run, 'relocate', { papers });
  assert.equal(apply(root, run, candidate.inventory_sha256).status, 'committed');
  await assertMaintenanceToolsBound(root, run);
  const current = await readRegisteredCommit({ vaultRoot: root });
  assert.match(current.generation.papers[0].paths['zh-CN'], /^Wiki\/translations\//);
});

test('structured merge retains registered content and permits exact compensation', async t => {
  const first = await published(t), root = first.vaultRoot;
  const presentation = structuredClone(first.presentationCatalog);
  const item = presentation.knowledge[0];
  item.canonical_key = 'maintenance-second-method';
  item.title = { en: 'Maintenance second method', 'zh-CN': '第二种维护方法' };
  item.aliases = ['MaintenanceSecondMethodAlias'];
  item.paragraphs.en = ['Existing qualification must survive the merge.'];
  item.sections = { en: [{ heading: 'Specific qualification', paragraphs: ['Retain this section.'] }], 'zh-CN': [] };
  item.sources = [{ title: 'Existing method source', url: 'https://example.com/existing-method' }];
  const second = await readingFirstPublicationFixture(t, { presentation, vaultRoot: root,
    generation: 'maintenance-reading-2', runId: 'run_' + 'b'.repeat(32), paperId: 'pap_' + 'b'.repeat(32) });
  assert.equal((await applyBilingualPublication(applyReadingFirstFixture(second))).status, 'committed');
  const keep = first.candidate.supportNotes[0].path, remove = second.candidate.supportNotes[0].path;
  const paper = first.candidate.notes[0].path, paperPath = join(root, paper);
  const humanLink = `[[${remove.slice(0, -3)}#Specific qualification|qualification]]`;
  const languageLink = `[[${remove.slice(0, -3)}#English|definition]]`;
  const anchoredLink = `[[${remove.slice(0, -3)}#^source-evidence|evidence]]`;
  const anchoredInternal = '[Evidence paragraph](#%5Esource-evidence)';
  const removedPath = join(root, remove);
  const removedNote = (await readFile(removedPath, 'utf8')).replace('Retain this section.', `Retain this section. ^source-evidence\n\n${anchoredInternal}`)
    + '\n## Personal Notes\n\nPersonal content in the retired page.\n';
  await writeFile(removedPath, removedNote);
  await writeFile(paperPath, (await readFile(paperPath, 'utf8')) + '\n' + [humanLink, anchoredLink, languageLink].join('\n\n') + '\n');
  const keepPath = join(root, keep), before = await readFile(keepPath), paperBefore = await readFile(paperPath);
  const options = { merges: [{ keep_path: keep, remove_paths: [remove] }] }, run = 'merge-maintenance';
  await review(root, 'invalid-merge-maintenance', 'merge', { merges: [{ ...options.merges[0], append_markdown: 'Arbitrary new content.' }] },
    'P22_MAINTENANCE_OPTIONS_INVALID');
  const candidate = await review(root, run, 'merge', options);
  const transaction = apply(root, run, candidate.inventory_sha256);
  assert.equal(transaction.status, 'committed', JSON.stringify(transaction));
  await assertMaintenanceToolsBound(root, run);
  const content = await readFile(keepPath, 'utf8');
  assert.match(content, /Existing qualification must survive the merge/);
  assert.match(content, /Existing method source/);
  assert.match(content, /## Specific qualification/);
  const languageAnchor = `English · ${posix.basename(remove, '.md')}`;
  assert.ok(content.includes(`## ${languageAnchor}\n`));
  assert.ok(content.includes(`[English](#${encodeURIComponent(languageAnchor)})`));
  assert.ok(content.includes(anchoredInternal));
  assert.ok(!content.includes('Personal content in the retired page.'));
  assert.ok((await readFile(paperPath, 'utf8')).includes(`[[${keep.slice(0, -3)}#Specific qualification|qualification]]`));
  assert.ok((await readFile(paperPath, 'utf8')).includes(`[[${keep.slice(0, -3)}#^source-evidence|evidence]]`));
  assert.ok((await readFile(paperPath, 'utf8')).includes(`[[${keep.slice(0, -3)}#${languageAnchor}|definition]]`));
  assert.equal(await readFile(removedPath, 'utf8'), removedNote);
  const compensate = 'compensate-maintenance';
  const reversal = await review(root, compensate, 'compensate', { transactionId: transaction.transaction_id });
  const restored = apply(root, compensate, reversal.inventory_sha256);
  assert.equal(restored.status, 'committed', JSON.stringify(restored));
  assert.deepEqual(await readFile(keepPath), before);
  assert.deepEqual(await readFile(paperPath), paperBefore);
  assert.ok((await readRegisteredCommit({ vaultRoot: root })).generation.shared_nodes.some(row => row.path === remove));
});

test('maintenance registration rejects an overlong window before business writes', async t => {
  const f = await published(t), root = f.vaultRoot, run = 'overlong-maintenance';
  const candidate = await buildNoteRelocationReview({ vaultRoot: root, runId: run, generation: run, assetMappings: [assetMapping(f)] });
  const { plan } = await dryRunBilingualPublication({ vaultRoot: root, run, review: candidate });
  const authority = await readingFirstPublicationAuthority({ ...f, runId: run }, plan, { windowDurationMs: 60 * 60_000 + 1 });
  await assert.rejects(registerBilingualPublication({ vaultRoot: root, run, plan, ...authority }), { code: 'P22_MAINTENANCE_WINDOW_REQUIRED' });
  assert.notEqual((await readRegisteredCommit({ vaultRoot: root })).generation_id, run);
});

async function interruptMaintenancePromotion({ root, run, candidate, kind, targetPath = '', inspectPromoted }) {
  const module = new URL('../../scripts/v3/maintenance-publication.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { applyMaintenanceReview } from ${JSON.stringify(module)};
    const [vaultRoot, run, inventorySha256, targetKind, targetPath] = process.argv.slice(1);
    const idle = setInterval(() => {}, 1000);
    try {
      await applyMaintenanceReview({ vaultRoot, run, inventorySha256, authorizationId: 'crash-approved', userReply: '批准',
        async onPromotionBoundary({ timing, path, kind }) {
          if (timing === 'after' && kind === targetKind && (!targetPath || path === targetPath)) {
            process.send({ timing, path, kind });
            await new Promise(() => {});
          }
        } });
    } finally { clearInterval(idle); }
  `, root, run, candidate.inventory_sha256, kind, targetPath], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const exit = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  let timeout;
  try {
    const message = await Promise.race([
      once(child, 'message').then(([message]) => message),
      once(child, 'close').then(([code]) => assert.fail(`maintenance process exited before interruption (${code}): ${stderr}`)),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('maintenance promotion was not reached')), 60_000); }),
    ]);
    assert.equal(message.timing, 'after');
    assert.equal(message.kind, kind);
    if (targetPath) assert.equal(message.path, targetPath);
    await inspectPromoted();
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  }
  assert.equal((await exit)[1], 'SIGKILL');
}

async function recoverInterruptedMaintenance(root, run) {
  const intent = await json(join(publicationFolder(root, run), 'INTENT.json'));
  const result = cli(root, 'recover', run, ['--transaction-id', intent.transaction_id],
    { ...process.env, APA_V3_PUBLICATION_TRUST_ANCHOR: JSON.stringify(intent.trust_anchor) });
  assert.equal(result.exit, 0, JSON.stringify(result));
  assert.equal(result.status, 'rolled_back', JSON.stringify(result));
  assert.equal(result.transaction_id, intent.transaction_id);
  return result;
}

for (const [mode, existingCanvas] of [['relocate', false], ['map-refresh', false], ['map-refresh', true]]) test(
  `existing recover rolls back ${existingCanvas ? 'registered map refresh' : mode} interrupted during promotion`, { timeout: 120_000 }, async t => {
  const legacy = mode === 'map-refresh' ? await legacyMapFixture(t) : null;
  const f = legacy?.f ?? await published(t), root = f.vaultRoot, run = 'interrupted-maintenance';
  const mapping = assetMapping(f), options = legacy?.options ?? { assetMappings: [mapping] };
  if (existingCanvas) {
    await registerLegacyCanvas(root, options);
    options.papers[0].map.steps[0].label.en = 'Updated map label before interruption';
  }
  const candidate = await review(root, run, mode, options);
  const firstAsset = candidate.targets.find(path => path === mapping.new_path || path.endsWith('.canvas'));
  const beforeAsset = existingCanvas ? await readFile(join(root, firstAsset)) : null;
  const notePaths = f.candidate.notes.map(note => note.path);
  const notes = await Promise.all(notePaths.map(path => readFile(join(root, path))));
  const marker = join(root, '.apa-v3/phase22/COMMITTED.json'), prior = await readFile(marker);
  await interruptMaintenancePromotion({ root, run, candidate, kind: 'asset', async inspectPromoted() {
    const promotedAsset = await readFile(join(root, firstAsset));
    assert.ok(promotedAsset.length > 0);
    if (beforeAsset) assert.notDeepEqual(promotedAsset, beforeAsset);
  } });
  await recoverInterruptedMaintenance(root, run);
  assert.deepEqual(await readFile(marker), prior);
  if (beforeAsset) assert.deepEqual(await readFile(join(root, firstAsset)), beforeAsset);
  else await assert.rejects(readFile(join(root, firstAsset)), { code: 'ENOENT' });
  assert.deepEqual(await Promise.all(notePaths.map(path => readFile(join(root, path)))), notes);
  assert.equal((await readCommittedGeneration({ vaultRoot: root })).ok, true);
  assert.equal((await json(join(publicationFolder(root, run), 'VERIFICATION.json'))).status, 'rolled_back');
});

for (const [kind, scenario] of [['support', 'creating the shared method node'], ['paper', 'overwriting the English paper note']]) test(
  `existing recover rolls back knowledge addition interrupted after ${scenario}`, { timeout: 120_000 }, async t => {
  const { root, run, prior, paper, paperNotes, methodsPath, receiptPath, methodsBytes, receiptBytes, options } =
    await knowledgeAdditionFixture(t);
  const candidate = await review(root, run, 'knowledge-addition', options);
  const targetPath = kind === 'support' ? candidate.targets.find(path => path === 'Wiki/methods/示例聚合.md') : paper.paths.en;
  assert.ok(candidate.targets.includes(targetPath));
  const target = join(root, targetPath);
  const marker = join(root, '.apa-v3/phase22/COMMITTED.json'), markerBefore = await readFile(marker);
  const shared = await Promise.all(prior.generation.shared_nodes.map(async ({ path }) => [path, await readFile(join(root, path))]));
  assert.ok(shared.length > 0);
  if (kind === 'support') await assert.rejects(readFile(target), { code: 'ENOENT' });
  else assert.deepEqual(await readFile(target), paperNotes.en);
  const folder = publicationFolder(root, run);
  const approvalPath = join(folder, 'APPROVAL.json');
  let approval;
  await interruptMaintenancePromotion({ root, run, candidate, kind, targetPath, async inspectPromoted() {
    approval = await readFile(approvalPath);
    const { authorization_id, inventory_sha256 } = JSON.parse(approval);
    assert.equal(authorization_id, 'crash-approved');
    assert.equal(inventory_sha256, candidate.inventory_sha256);
    const promoted = await readFile(target);
    if (kind === 'support') assert.match(promoted.toString('utf8'), /Combine matched measures\./);
    else assert.notDeepEqual(promoted, paperNotes.en);
    assert.deepEqual(await readFile(marker), markerBefore);
  } });
  const result = await recoverInterruptedMaintenance(root, run);
  assert.deepEqual(await readFile(approvalPath), approval);
  assert.deepEqual(await readFile(marker), markerBefore);
  if (kind === 'support') await assert.rejects(readFile(target), { code: 'ENOENT' });
  assert.deepEqual(await readFile(join(root, paper.paths.en)), paperNotes.en);
  assert.deepEqual(await readFile(join(root, paper.paths['zh-CN'])), paperNotes['zh-CN']);
  for (const [path, bytes] of shared) assert.deepEqual(await readFile(join(root, path)), bytes, path);
  assert.deepEqual(await readFile(methodsPath), methodsBytes);
  assert.deepEqual(await readFile(receiptPath), receiptBytes);
  const verification = await json(join(folder, 'VERIFICATION.json'));
  assert.equal(verification.status, 'rolled_back');
  assert.equal(verification.transaction_id, result.transaction_id);
  assert.equal(verification.journal_path, result.journal_path);
  assert.equal(verification.generation, prior.generation_id);
  const observed = await Promise.all(candidate.targets.map(async path => {
    try {
      const bytes = await readFile(join(root, path));
      return { path, sha256: sha(bytes), byte_length: bytes.length };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { path, sha256: null, byte_length: null };
    }
  }));
  assert.deepEqual(verification.verified_files, observed);
});

async function isolatedMaintenanceTools(t) {
  const code = await mkdtemp(join(tmpdir(), 'apa-maintenance-tools-'));
  t.after(() => rm(code, { recursive: true, force: true }));
  for (const dir of ['scripts', 'Schema', 'Templates']) {
    await cp(new URL('../../' + dir, import.meta.url), join(code, dir), { recursive: true });
  }
  await symlink(join(import.meta.dirname, '../..', 'node_modules'), join(code, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir');
  return code;
}

async function changeTool(path, check) {
  const original = await readFile(path);
  try {
    await writeFile(path, Buffer.concat([original, Buffer.from('\n// Isolated tool change.\n')]));
    await check();
  } finally { await writeFile(path, original); }
}

async function maintenanceMergeFixture(t) {
  const first = await published(t), root = first.vaultRoot;
  const presentation = structuredClone(first.presentationCatalog);
  Object.assign(presentation.knowledge[0], { canonical_key: 'second-tool-binding-method',
    title: { en: 'Second tool binding method', 'zh-CN': '第二个工具绑定方法' } });
  const second = await readingFirstPublicationFixture(t, { presentation, vaultRoot: root,
    generation: 'second-tool-binding-reading', runId: 'run_' + 'b'.repeat(32), paperId: 'pap_' + 'b'.repeat(32) });
  assert.equal((await applyBilingualPublication(applyReadingFirstFixture(second))).status, 'committed');
  return { root, options: { merges: [{ keep_path: first.candidate.supportNotes[0].path,
    remove_paths: [second.candidate.supportNotes[0].path] }] } };
}

function openMaintenanceTool(code, file) {
  return import(pathToFileURL(join(code, 'scripts', 'v3', file + '.mjs')).href);
}

const maintenanceProfiles = [
  { mode: 'knowledge-addition', file: 'knowledge-addition', reviewType: 'KnowledgeAddition',
    fixture: knowledgeAdditionFixture,
    args: (base, options) => ({ ...base, input: options }) },
  { mode: 'merge', file: 'knowledge-merge', reviewType: 'KnowledgeMerge',
    fixture: maintenanceMergeFixture,
    args: ({ vaultRoot, runId, generation }, options) =>
      ({ ...options, repoRoot: vaultRoot, runId, generationId: generation, copyRegisteredContent: true }) },
  { mode: 'relocate', file: 'note-relocation', reviewType: 'NoteRelocation',
    async fixture(t) {
      const f = await published(t, { controlOptions: { noteLayout: 'legacy-flat-1.0' } });
      return { root: f.vaultRoot, options: { papers: [{ paperId: f.paperId, sourceLanguage: 'en' }] } };
    },
    args: (base, options) => ({ ...base, ...options }) },
  { mode: 'map-refresh', file: 'research-map-refresh', reviewType: 'MapRefresh',
    async fixture(t) {
      const { f, options } = await legacyMapFixture(t);
      return { root: f.vaultRoot, options };
    },
    args: (base, options) => ({ ...base, ...options }) },
];

test('owned maintenance reviews preserve output precedence and reject changed tools at approval boundaries', { timeout: 120_000 }, async t => {
  const code = await isolatedMaintenanceTools(t);
  const scriptPath = join(code, 'scripts/v3/bilingual.mjs');
  const tool = join(code, 'scripts/v3/phase22-active-version.mjs');
  const pub = await openMaintenanceTool(code, 'phase22-publication');
  const { prepareMaintenanceReview, applyMaintenanceReview } = await openMaintenanceTool(code, 'maintenance-publication');
  const APIs = await Promise.all(maintenanceProfiles.map(profile => openMaintenanceTool(code, profile.file)));
  for (const [index, { mode, file, reviewType, fixture, args }] of maintenanceProfiles.entries()) await t.test(mode, async s => {
    const { root, options } = await fixture(s);
    const explicitApproval = { authorizationId: 'synthetic-tool-check', userReply: '批准' };
    const marker = join(root, '.apa-v3/phase22/COMMITTED.json'), previous = await readFile(marker);
    const api = APIs[index], build = api['build' + reviewType + 'Review'], check = api['assert' + reviewType + 'ReviewCurrent'];
    const runId = 'tool-check-review';
    const owned = await build(args({ vaultRoot: root, runId, generation: runId }, options));
    assert.equal(check(owned), owned);
    if (mode === 'relocate') {
      assert.equal(api.usesCurrentNoteRelocation(owned), true);
      assert.equal(api.usesCurrentNoteRelocation({ ...owned }), false);
    }
    const output = owned.outputInventory.find(row => row.bytes.length).bytes;
    const byte = output[0];
    const read = s.mock.method(fs, 'readFileSync');
    syncBuiltinESMExports();
    try {
      const unreadableReview = { get reviewManifest() { assert.fail('Accessed a foreign review'); } };
      for (const foreign of [null, 25, 'review', { ...owned }, unreadableReview]) {
        assert.throws(() => check(foreign), { code: 'P22_REVIEW_NOT_OWNED' });
      }
      for (const [otherIndex, other] of maintenanceProfiles.entries()) if (otherIndex !== index) {
        const otherCheck = APIs[otherIndex]['assert' + other.reviewType + 'ReviewCurrent'];
        assert.throws(() => otherCheck(owned), { code: 'P22_REVIEW_NOT_OWNED' });
      }
      output[0] ^= 1;
      assert.throws(() => check(owned), { code: 'P22_REVIEW_OUTPUT_INVALIDATED' });
      assert.equal(read.mock.callCount(), 0);
    } finally {
      output[0] = byte;
      read.mock.restore();
      syncBuiltinESMExports();
    }
    await changeTool(tool, () => {
      output[0] ^= 1;
      try { assert.throws(() => check(owned), { code: 'P22_REVIEW_OUTPUT_INVALIDATED' }); }
      finally { output[0] = byte; }
    });
    for (const changed of [tool, join(code, 'scripts/v3', file + '.mjs')]) {
      await changeTool(changed, async () => {
        assert.throws(() => check(owned), { code: 'P22_REVIEW_TOOL_INVALIDATED' });
        await assert.rejects(pub.dryRunBilingualPublication({ vaultRoot: root, run: runId, review: owned }),
          { code: 'P22_REVIEW_TOOL_INVALIDATED' });
      });
    }
    assert.equal(check(owned), owned);

    const optionsFile = join(root, 'tool-check-options.json');
    await writeFile(optionsFile, JSON.stringify(options));
    const prepare = run => prepareMaintenanceReview({ vaultRoot: root, run, mode, optionsFile });
    const candidate = await prepare('tool-check-fresh-process');
    await changeTool(tool, () => {
      const result = cli(root, 'maintenance-apply', candidate.run, ['--inventory-sha256', candidate.inventory_sha256,
        '--authorization-id', explicitApproval.authorizationId, '--user-reply', explicitApproval.userReply], process.env, scriptPath);
      assert.equal(result.error?.code, 'P22_MAINTENANCE_REVIEW_CHANGED', JSON.stringify(result));
    });
    await assert.rejects(readFile(join(publicationFolder(root, candidate.run), 'APPROVAL.json')), { code: 'ENOENT' });
    assert.deepEqual(await readFile(marker), previous);

    const registered = await prepare('tool-check-registered');
    const inventory = await json(registered.inventory_path);
    const run = registered.run;
    const original = await readFile(tool);
    let wroteTool = false, promoted = false;
    try {
      await assert.rejects(applyMaintenanceReview({ vaultRoot: root, run, inventorySha256: registered.inventory_sha256,
        ...explicitApproval,
        async onRegistered({ trust_anchor: trustAnchor }) {
          const { bundle } = await json(join(root, '.apa-v3/phase22/runs', run, 'CURRENT.json'));
          const { tool_bindings: bindings } = await json(join(root, bundle.path));
          assert.ok(bindings.some(row => row.path === tool && row.sha256 === sha(original)));
          const load = () => pub.loadBilingualPublication({ vaultRoot: root, run, trustAnchor, requireApproval: true });
          assert.equal((await load()).plan.generation, run);
          await changeTool(tool, () => assert.rejects(load(), { code: 'P22_REGISTERED_DEPENDENCY_CHANGED', details: { path: tool } }));
        },
        async onPromotionBoundary({ timing, path, kind }) {
          if (timing !== 'after' || kind === 'commit' || promoted) return;
          const changed = inventory.files.find(row => row.path === path);
          assert.ok(changed);
          assert.equal(sha(await readFile(join(root, path))), changed.byte_sha256);
          promoted = true;
          wroteTool = true;
          await writeFile(tool, Buffer.concat([original, Buffer.from('\n// Isolated promotion tool change.\n')]));
        } }), error => {
        assert.equal(error.code, 'P22_REGISTERED_DEPENDENCY_CHANGED');
        assert.equal(error.details.path, tool);
        assert.equal(error.recovery?.status, 'rolled_back');
        return true;
      });
    } finally { if (wroteTool) await writeFile(tool, original); }
    assert.equal(promoted, true);
    assert.deepEqual(await readFile(marker), previous);
    for (const row of inventory.files) {
      if (row.before_sha256 === null) await assert.rejects(readFile(join(root, row.path)), { code: 'ENOENT' });
      else assert.equal(sha(await readFile(join(root, row.path))), row.before_sha256, row.path);
    }
  });
});
