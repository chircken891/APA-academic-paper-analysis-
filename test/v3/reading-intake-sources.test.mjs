import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { discoverReadingIntakeSources, prepareReadingIntakeSelection, resolveReadingIntakeScope } from '../../scripts/v3/reading-intake-sources.mjs';
import { fingerprintV3Json } from '../../scripts/v3/semantic-package-validator.mjs';
import { PHASE22_COMMIT_PATH, readRegisteredCommit } from '../../scripts/v3/phase22-active-version.mjs';
import { applyBilingualPublication } from '../../scripts/v3/phase22-publication.mjs';
import { applyReadingFirstFixture, readingFirstPublicationFixture } from './helpers/reading-first-publication-fixtures.mjs';

const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
async function fixture(t) {
  const parent = await realpath(tmpdir());
  const vaultRoot = await mkdtemp(join(parent, 'apa-intake-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(vaultRoot)), parent);
    await rm(vaultRoot, { recursive: true });
  });
  async function add(relativePath, content) {
    const path = join(vaultRoot, relativePath);
    await mkdir(dirname(path), { recursive: true });
    const bytes = Buffer.from(content);
    await writeFile(path, bytes);
    return { path, sha256: sha(bytes), byte_length: bytes.length };
  }
  return { vaultRoot, add };
}

test('intake scans the current physical Clippings layer and preserves stable PDF numbering', async t => {
  const { vaultRoot, add } = await fixture(t);
  const directory = join(vaultRoot, 'Clippings', '中文 空格');
  const a = await add('Clippings/中文 空格/01 原文.PDF', 'paper a');
  const b = await add('Clippings/中文 空格/02 补材料.pdf', 'paper b');
  const supplement = await add('Clippings/中文 空格/附件.docx', 'suppl DOCX');
  await add('Clippings/中文 空格/其他.txt', 'other');
  await add('Clippings/中文 空格/跳过/更深.pdf', 'deep file');
  await add('Clippings/顶层.pdf', 'top');
  const relative = await discoverReadingIntakeSources({ vaultRoot, inputs: ['“Clippings/中文 空格”', supplement.path] });
  const absolute = await discoverReadingIntakeSources({ vaultRoot, inputs: ['"' + directory + '"', b.path, supplement.path] });
  const explicit = await discoverReadingIntakeSources({ vaultRoot, inputs: [a.path, b.path, supplement.path] });
  assert.deepEqual(relative.sources, explicit.sources);
  assert.equal(relative.fingerprint, absolute.fingerprint);
  assert.deepEqual(relative.scans.map(({ pdf_count, skipped_subdirectories, skipped_docx, skipped_other }) =>
    [pdf_count, skipped_subdirectories, skipped_docx, skipped_other]), [[2, 1, 1, 1]]);
  assert.equal((await discoverReadingIntakeSources({ vaultRoot, inputs: ['Clippings'] })).source_count, 1);
  if (process.platform === 'win32') {
    const otherDriveCase = directory.replace(/^[a-z]/i, letter => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase());
    assert.deepEqual((await discoverReadingIntakeSources({ vaultRoot, inputs: [otherDriveCase] })).sources.slice(0, 2), absolute.sources.slice(0, 2));
  }
  await mkdir(join(vaultRoot, 'Clippings/空目录'));
  await mkdir(join(vaultRoot, 'outside'));
  const linking = join(vaultRoot, 'Clippings', '链接');
  await symlink(join(vaultRoot, 'outside'), linking, process.platform === 'win32' ? 'junction' : 'dir');
  const empty = await discoverReadingIntakeSources({ vaultRoot, inputs: ['Clippings/空目录'] });
  assert.equal(empty.status, 'empty-directory');
  const refused = await discoverReadingIntakeSources({ vaultRoot, inputs: ['Clippings/不存在', linking, join(vaultRoot, 'outside')] });
  assert.deepEqual(refused.errors.map(row => row.status), ['path-missing', 'path-link', 'outside-clippings']);
  await assert.rejects(discoverReadingIntakeSources({ vaultRoot: 'ignored', inputs: [a.path], attachmentCount: 1 }),
    { code: 'READING_INTAKE_UPLOAD_REJECTED' });
});

test('intake rechecks known numbered sources without absorbing late arrivals', async t => {
  const { vaultRoot, add } = await fixture(t);
  const main = await add('Clippings/批次/01 Main.pdf', 'main source');
  for (let n = 1; n <= 5; n++) await add('Clippings/批次/0' + (n + 1) + ' Supplement.pdf', 'supplement ' + n);
  const discovery = await discoverReadingIntakeSources({ vaultRoot, inputs: ['Clippings/批次'] });
  await add('Clippings/批次/07 Late.pdf', 'not in confirmed inventory');
  const groups = [{ main: 1, supplements: [2, 3, 4, 5, 6] }];
  const confirmation = { sessionID: 'session-1', messageID: 'user-2', sourceFingerprint: discovery.fingerprint,
    text: '主文 #1，附件 #2、#3、#4、#5、#6' };
  const scope = await resolveReadingIntakeScope({ vaultRoot, discovery, groups, confirmation });
  assert.equal(scope.status, 'grouped');
  assert.equal(scope.mode, 'single');
  assert.equal(scope.papers[0].pdf, main.path);
  assert.equal(scope.papers[0].groupingHashes.length, 6);
  assert.equal(scope.papers[0].identity_evidence.confirmation.message_id, 'user-2');
  const choice = { mode: 'explicit', model: 'source-fixture', reasoning_effort: 'high' };
  const roles = ['english-writer', 'chinese-writer', 'translation', 'reading-editor', 'independent-verifier'];
  const skills = ['nature-writing', 'nature-polishing', 'nature-shared', 'humanizer', 'humanizer-zh', 'stss'];
  const dispatch = { tool: 'Agent', model_argument: 'model', effort_argument: 'effort', instruction_argument: 'prompt',
    task_name_argument: 'description', fresh_context: null, result_handle: { source: 'text', pattern: '"agent_id":"([^"]+)"' } };
  const parserHome = join(vaultRoot, 'mineru');
  await add('mineru/' + (process.platform === 'win32' ? 'venv/Scripts/python.exe' : 'venv/bin/python'), 'fixture');
  await add('mineru/config.yaml', 'fixture');
  await add('config/apa.local.json', JSON.stringify({ schema_version: 'apa-local-config-1.0',
    models: { science: choice, overrides: {}, roles: Object.fromEntries(roles.map(role => [role, choice])) },
    paths: { runs: 'runs', parse: 'parse', candidates: 'candidates' }, parser: { runtime_home: parserHome },
    reading: { presentation_mode: 'writer' }, writing_skills: Object.fromEntries(skills.map(skill => [skill, { enabled: false }])),
    host: { name: 'test-host', dispatch } }));
  const frozen = await prepareReadingIntakeSelection({ vaultRoot, discovery, groups, confirmation,
    origin: { sessionID: 'session-1', activationMessageID: 'user-1' },
    byMain: { 1: { authorizationId: 'user-3', maxTotalCalls: 11,
      sessionContext: { model: choice.model, effort: choice.reasoning_effort } } } });
  assert.equal(frozen.preparation.status, 'prepared');
  const marker = JSON.parse(await readFile(join(frozen.preparation.run_root, 'control', 'reading-intake.json'), 'utf8'));
  assert.equal(marker.options.authorizationId, 'user-3');
  assert.equal(marker.origin.sessionID, 'session-1');
  assert.equal(marker.sources.length, 6);
  assert.equal(marker.identity_evidence.confirmation.message_id, 'user-2');
  await assert.rejects(stat(join(vaultRoot, '.runtime', 'apa-reading-batches')), { code: 'ENOENT' });
  await assert.rejects(stat(join(vaultRoot, 'parse')), { code: 'ENOENT' });
  await assert.rejects(resolveReadingIntakeScope({ vaultRoot, discovery, groups,
    confirmation: { ...confirmation, sourceFingerprint: 'invalid' } }), { code: 'READING_INTAKE_CONFIRMATION_INVALID' });
  await writeFile(main.path, 'changed main');
  await assert.rejects(resolveReadingIntakeScope({ vaultRoot, discovery, groups, confirmation }), { code: 'READING_INTAKE_SOURCE_CHANGED' });
});

test('a partial match cannot select a single reading while another proposed paper is unresolved', async t => {
  const { vaultRoot, add } = await fixture(t);
  const title = 'A prospective investigation of uncommon metabolic outcomes';
  const files = ['River.pdf', 'Chan 等 - 2026 - ' + title.slice(0, 49) + '.pdf',
    'S-Chan 等 - 2026 - ' + title.slice(0, 49) + '_1.pdf'];
  for (const name of files) await add('Clippings/' + name, name);
  const discovery = await discoverReadingIntakeSources({ vaultRoot, inputs: files.map(name => 'Clippings/' + name) });
  const headers = ['Study of rivers', 'Article doi:10.1000/example ' + title, 'Figure 1'];
  const previews = Object.fromEntries(discovery.sources.map(({ index, path, sha256 }) =>
    [index, { path, sha256, header: headers[index - 1] }]));
  const groups = [{ main: 1, supplements: [], identity: headers[0] },
    { main: 2, supplements: [3], identity: title, doi: '10.1000/example' }];
  const check = () => prepareReadingIntakeSelection({ vaultRoot, discovery, groups, previews });
  for (const header of ['Figure 1', 'Supplementary Figure 1 doi:10.1000/unrelated', '']) {
    previews[3].header = header;
    const pending = await check();
    assert.equal(pending.status, 'await-source-resolution');
    assert.equal(pending.mode, 'pending');
    assert.equal(pending.counts.undecided, 2);
    assert.equal(pending.counts.pending_groups, 1);
    assert.deepEqual(pending.dispositions.map(x => x.status), ['grouped', 'undecided', 'undecided']);
    assert.equal(pending.preparation, null);
  }
  previews[3].header = 'Cell count 0 1 Supplementary Figure 1';
  const scope = await resolveReadingIntakeScope({ vaultRoot, discovery, groups, previews });
  assert.equal(scope.mode, 'batch');
  assert.equal(scope.counts.undecided, 0);
  assert.equal(scope.papers[1].identity_evidence.basis, 'paired-title');
  const wrong = await resolveReadingIntakeScope({ vaultRoot, discovery, previews,
    groups: [{...groups[0], supplements: [3]}, {...groups[1], supplements: []}] });
  assert.equal(wrong.mode, 'pending');
});

test('intake keeps unresolved files visible and allows confirmed shared supplements and exclusions', async t => {
  const { vaultRoot, add } = await fixture(t);
  for (const [n, file] of ['main-a.pdf', 'main-b.pdf', 'S-orphan.pdf', 'cover.pdf', 'shared.docx', 'no-text.pdf'].entries()) {
    await add('Clippings/' + file, 'input ' + n);
  }
  const discovery = await discoverReadingIntakeSources({ vaultRoot, inputs:
    ['Clippings/main-a.pdf', 'Clippings/main-b.pdf', 'Clippings/S-orphan.pdf', 'Clippings/cover.pdf', 'Clippings/shared.docx', 'Clippings/no-text.pdf'] });
  const groups = [{ main: 1, supplements: [4, 5] }, { main: 2, supplements: [5, 6] }];
  const unresolved = await resolveReadingIntakeScope({ vaultRoot, discovery, groups });
  assert.equal(unresolved.status, 'await-source-resolution');
  assert.deepEqual(unresolved.decisions.map(row => row.status), ['await-source-grouping', 'await-source-grouping']);
  await assert.rejects(resolveReadingIntakeScope({ vaultRoot, discovery, groups, excluded: [3] }),
    { code: 'READING_INTAKE_CONFIRMATION_REQUIRED' });
  const confirmation = { sessionID: 'session-1', messageID: 'user-3', sourceFingerprint: discovery.fingerprint,
    text: '主文 #1，补件 #4、#5\n主文 #2，附件 #5、#6\n排除 #3' };
  const accepted = await resolveReadingIntakeScope({ vaultRoot, discovery, groups, excluded: [3], confirmation });
  assert.equal(accepted.mode, 'batch');
  assert.equal(accepted.status, 'grouped');
  assert.equal(accepted.papers[0].supplements[1], accepted.papers[1].supplements[0]);
  assert.deepEqual(accepted.dispositions[4].groups, [1, 2]);
  assert.equal(accepted.dispositions[2].status, 'excluded');
  const partial = await resolveReadingIntakeScope({ vaultRoot, discovery, groups: [groups[0]], deferUnassigned: true,
    confirmation: { ...confirmation, text: '主文 #1，附件 #4、#5；只处理已确认论文' } });
  assert.equal(partial.mode, 'single');
  assert.equal(partial.status, 'grouped');
  assert.deepEqual(partial.dispositions.filter(row => row.status === 'undecided').map(row => row.index), [2, 3, 6]);
});

test('intake compares registered bytes before combining material and compares DOI after identifying papers', async t => {
  const { vaultRoot, add } = await fixture(t);
  let generation = 'intake-seed-1';
  for (let number = 1; number <= 3; number++) {
    generation = 'intake-seed-' + number;
    const fixture = await readingFirstPublicationFixture(t, { vaultRoot, generation, runId: 'run_' + String(number).repeat(32),
      paperId: 'pap_' + String(number).repeat(32), title: { en: 'Synthetic specimen ' + number, 'zh-CN': '合成试验 ' + number },
      sourceText: 'Published original ' + number });
    assert.equal((await applyBilingualPublication(applyReadingFirstFixture(fixture))).status, 'committed');
  }
  const markerPath = join(vaultRoot, PHASE22_COMMIT_PATH);
  const marker = JSON.parse(await readFile(markerPath, 'utf8'));
  const active = JSON.parse(await readFile(join(vaultRoot, marker.active.path), 'utf8'));
  const index = JSON.parse(await readFile(join(vaultRoot, marker.index.path), 'utf8'));
  for (const [i, paper] of active.papers.entries()) {
    const manifest = JSON.parse(await readFile(join(vaultRoot, paper.reader_presentation.path), 'utf8'));
    const bibliography = manifest.citation.bibliography;
    bibliography.doi = '10.1234/published-' + (i + 1);
    manifest.citation.sources = [];
    for (const [part, name] of ['Main', 'Supplement'].entries()) {
      const path = 'Clippings/混合/' + String(1 + i * 2 + part).padStart(2, '0') + ' ' + name + '.pdf';
      const source = await add(path, 'Registered fixture ' + i + ':' + part);
      active.objects.push({ path, kind: 'asset', sha256: source.sha256 });
      manifest.citation.sources.push({ path, sha256: source.sha256, byte_length: source.byte_length });
    }
    const manifestBytes = Buffer.from(JSON.stringify(manifest));
    paper.reader_presentation.sha256 = sha(manifestBytes);
    active.objects.find(row => row.path === paper.reader_presentation.path).sha256 = sha(manifestBytes);
    await writeFile(join(vaultRoot, paper.reader_presentation.path), manifestBytes);
  }
  index.active_fingerprint = fingerprintV3Json(active);
  for (const [reference, value] of [[marker.active, active], [marker.index, index]]) {
    const bytes = Buffer.from(JSON.stringify(value));
    reference.sha256 = sha(bytes);
    await writeFile(join(vaultRoot, reference.path), bytes);
  }
  await writeFile(markerPath, JSON.stringify(marker));
  assert.equal((await readRegisteredCommit({ vaultRoot })).ok, true);
  for (let i = 7; i <= 16; i++) await add('Clippings/混合/' + String(i).padStart(2, '0') + ' New.pdf', 'unregistered bytes ' + i);
  const discovery = await discoverReadingIntakeSources({ vaultRoot, inputs: ['Clippings/混合'] });
  assert.equal(discovery.sources.filter(row => row.status === 'registered-main').length, 3);
  assert.equal(discovery.sources.filter(row => row.status === 'registered-other-original').length, 3);
  assert.equal(discovery.sources.filter(row => row.status === 'unmatched').length, 10);
  const registered = await resolveReadingIntakeScope({ vaultRoot, discovery,
    previews: { 1: { ...discovery.sources[0], header: 'Synthetic specimen 1' } },
    groups: [{ main: 1, supplements: [2], identity: 'Synthetic specimen 1' }] });
  assert.equal(registered.decisions[0].status, 'already-registered');
  const different = await resolveReadingIntakeScope({ vaultRoot, discovery,
    previews: { 1: { ...discovery.sources[0], header: 'Synthetic specimen 1' } },
    groups: [{ main: 1, supplements: [4], identity: 'Synthetic specimen 1' }] });
  assert.equal(different.decisions[0].status, 'await-source-grouping');
  const groups = [
    { main: 1, supplements: [8] },
    { main: 3, supplements: [] },
    { main: 5, supplements: [] },
    { main: 7, supplements: [], doi: '10.1234/published-1' },
    { main: 9, supplements: [], doi: '10.1234/published-2' },
    { main: 10, supplements: [], doi: '10.1234/published-3' },
    { main: 11, supplements: [], doi: '10.1234/published-1' },
    { main: 12, supplements: [2, 4, 6, 13, 14, 15, 16] },
  ];
  const scope = await resolveReadingIntakeScope({ vaultRoot, discovery, groups, explicitGroups: true });
  assert.equal(scope.status, 'grouped');
  assert.equal(scope.mode, 'single');
  assert.equal(scope.counts.already_registered, 7);
  assert.deepEqual(scope.decisions[0].new_supplements, [8]);
  assert.equal(scope.decisions[3].matches[0].basis, 'doi');
  assert.equal(scope.papers[0].supplements.length, 7);
  const only = await discoverReadingIntakeSources({ vaultRoot, inputs: [discovery.sources[0].path] });
  const nothing = await prepareReadingIntakeSelection({ vaultRoot, discovery: only, groups: [{ main: 1, supplements: [] }], explicitGroups: true });
  assert.equal(nothing.status, 'no-new-reading');
  assert.equal(nothing.preparation, null);
});
