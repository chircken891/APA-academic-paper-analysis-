import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { approveReadingFirstPublicationQueue, drainReadingFirstPublicationQueue,
  prepareReadingFirstPublicationQueue } from '../../scripts/v3/reading-first-publication-queue.mjs';
import { captureReadingFirstPublicationSource, createReadingFirstRunControl } from '../../scripts/v3/reading-first-runtime.mjs';
import { advanceReadingMinorCorrections, applyReadingMinorCorrections, planReadingMinorCorrections,
  readReadingMinorCorrectionStatus, previewReadingMinorReconciliation, applyReadingMinorReconciliation } from '../../scripts/v3/reading-minor-corrections.mjs';
import { prepareMaintenanceReview, applyMaintenanceReview } from '../../scripts/v3/maintenance-publication.mjs';
import { reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';

const cli = fileURLToPath(new URL('../../scripts/v3/bilingual.mjs', import.meta.url));
const correctionsModule = new URL('../../scripts/v3/reading-minor-corrections.mjs', import.meta.url).href;
const english = '8 of 10 participants with the outcome';
const chinese = '有结局的 10 名参与者中，有 8 人';
const englishFixed = '7 of 10 participants with the outcome';
const chineseFixed = '有结局的 10 名参与者中，有 7 人';
const sourceQuote = 'Table 1 reports 7 of 10 participants with the outcome.';
const location = 'Table 1, physical page 1, row re-screened';

function sourcePdf(text) {
  const stream = 'BT /F1 12 Tf 72 720 Td (' + text.replace(/[()\\]/gu, '\\$&') + ') Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + 'endstream',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset;
  });
  const xref = Buffer.byteLength(pdf);
  return pdf + 'xref\n0 6\n0000000000 65535 f \n'
    + offsets.map(offset => String(offset).padStart(10, '0') + ' 00000 n \n').join('')
    + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
}

async function sample(t, counts, { policy = true, reply = counts.length === 1 ? '发布' : '全部发布',
  sharedAdditions = false, twoSharedPages = false, presentationMode = 'writer' } = {}) {
  const vaultRoot = await mkdtemp(join(tmpdir(), 'apa-minor-corrections-'));
  t.after(() => rm(vaultRoot, { recursive: true, force: true }));
  if (policy) await writeFile(join(vaultRoot, 'AGENTS.md'), '- 本库启用 APA 发布后默认修正。\n');
  let seed;
  if (sharedAdditions) {
    seed = await reviewedReadingFirstFixture(t, { controlOptions: { presentationMode: 'writer' } });
    const publicationSource = await captureReadingFirstPublicationSource({ controller: seed.controller, presentation: seed.candidate });
    const seedOptions = { vaultRoot, evidenceMode: 'synthetic', captureSource: () => publicationSource };
    const { proposal, proposal_sha256 } = await prepareReadingFirstPublicationQueue({ ...seedOptions,
      entries: [{ run: seed.runId, runRoot: seed.artifactRoot, resources: seed.resources }] });
    await approveReadingFirstPublicationQueue({ ...seedOptions, proposal, expectedProposalSha256: proposal_sha256,
      authorization: { authorization_id: 'minor-unrelated-seed', user_reply: '发布' } });
    assert.equal((await drainReadingFirstPublicationQueue(seedOptions)).status, 'complete');
  }
  const papers = [];
  for (const [index, count] of counts.entries()) {
    const id = String(index + 1);
    const title = { en: 'Minor corrections fixture ' + id, 'zh-CN': '轻微问题夹具 ' + id };
    const presentation = seed && structuredClone(seed.presentationCatalog);
    if (presentation) {
      presentation.bibliography.title = title;
      presentation.source_pdf = 'Raw/pap_' + id.repeat(32) + '.pdf';
      presentation.visuals[0].path = 'Figures/pap_' + id.repeat(32) + '/figure.png';
      presentation.knowledge[0].paragraphs.en.push('Paper ' + id + ' compared two grops. Independent detail for paper ' + id + '.');
      presentation.knowledge[0].paragraphs['zh-CN'].push('篇目 ' + id + ' 比较了两祖。篇目 ' + id + ' 的另一个细节。');
      if (twoSharedPages) presentation.knowledge.push({ ...structuredClone(presentation.knowledge[0]),
        id: 'method-secondary', canonical_key: 'synthetic-secondary-method', aliases: ['SyntheticSecondaryAlias'],
        title: { en: 'Secondary synthetic method', 'zh-CN': '第二项合成方法' } });
    }
    const fixture = await reviewedReadingFirstFixture(t, {
      runId: 'run_' + id.repeat(32), paperId: 'pap_' + id.repeat(32),
      title, ...(presentation ? { presentation } : {}),
      ...(twoSharedPages ? { knowledgePlacementIds: ['method', 'method-secondary'] } : {}),
      currentRegistryRoot: vaultRoot, instructionProfile: 'configured-reading-2.4',
      completeReview: false, sourceText: sourcePdf(sourceQuote + ' Independent paper ' + id + '.'),
      controlOptions: { presentationMode },
      createRunControl: options => createReadingFirstRunControl({ ...options, configuredSetup: {
        ...options.configuredSetup, revision_submission_profile: 'reading-revision-1.1' } }),
    });
    const issues = Array.from({ length: count }, (_, number) => ({
      severity: 'minor', kind: 'statistical-interpretation', repair_owner: 'writer',
      detail: 'Minor issue ' + (number + 1) + ' of paper ' + id + '.',
      evidence_location: location, impact: 'A transcription detail.',
      repair_scope: { status: 'located', section_ids: ['findings'], knowledge_ids: [], visual_ids: [], editor_fields: [] },
    }));
    const review = await fixture.complete(fixture.reviewRequest, { ...fixture.review, issues });
    const source = await captureReadingFirstPublicationSource({ controller: fixture.controller, presentation: fixture.candidate });
    papers.push({ ...fixture, review, publicationSource: source });
  }
  const options = { vaultRoot, evidenceMode: 'synthetic', captureSource: ({ run }) => papers.find(row => row.runId === run).publicationSource };
  const entries = papers.map(paper => ({ run: paper.runId, runRoot: paper.artifactRoot, resources: paper.resources }));
  const { proposal, proposal_sha256 } = await prepareReadingFirstPublicationQueue({ ...options, entries });
  const authorization = { authorization_id: 'minor-corrections-fixture', user_reply: reply };
  const members = proposal.entries.map(({ input, original }) => ({ run: input.run,
    unresolved_minor_issues: original.summary.unresolved_minor_issues ?? [] }));
  const approval = await approveReadingFirstPublicationQueue({ ...options, proposal, expectedProposalSha256: proposal_sha256, authorization });
  assert.equal(approval.minor_scope.status, 'recorded', JSON.stringify(approval.minor_scope));
  return { options, papers, members, authorization, seed, vaultRoot, authorizationId: authorization.authorization_id };
}

function notes(paper) {
  return Object.fromEntries(paper.candidate.notes.map(note => [note.language, note]));
}

function editsFor(paper, { originalEn = english, originalZh = chinese, fixedEn = englishFixed, fixedZh = chineseFixed } = {}) {
  const page = notes(paper);
  const edit = (language, before, after) => {
    const { content, path } = page[language];
    const at = content.indexOf(before);
    assert.notEqual(at, -1, before);
    const heading = [...content.slice(0, at).matchAll(/^#{1,6} (.+)$/gmu)].at(-1)[1];
    return { language, path, anchor: heading, before, after };
  };
  return [edit('en', originalEn, fixedEn), edit('zh-CN', originalZh, fixedZh)];
}

function proposalFor(fixture, paperIndex, issueIndex = 0, extras = {}) {
  const { papers, members } = fixture;
  const paper = papers[paperIndex];
  const member = members[paperIndex];
  const issue = member.unresolved_minor_issues[issueIndex];
  return { run: member.run, issue_id: issue.issue_id, review_round: issue.review_round,
    review_receipt_fingerprint: issue.review_receipt_fingerprint, disposition: 'correct',
    kind: 'source_transcription', fact: '7', conclusion: 'Both languages now give the same explicit count.',
    evidence: { basis: 'explicit', location, issue_location: location, quote: sourceQuote,
      path: paper.resources[0].path, sha256: paper.resources[0].sha256 },
    edits: editsFor(paper), ...extras };
}

const statusFor = async (fixture, selector = { authorizationId: fixture.authorizationId }) =>
  (await readReadingMinorCorrectionStatus({ vaultRoot: fixture.vaultRoot, ...selector })).scopes[0];

async function finish(fixture) {
  const result = await drainReadingFirstPublicationQueue(fixture.options);
  assert.equal(result.status, 'complete', JSON.stringify(result.error));
  return result;
}

test('全部发布两篇共十项，首篇发布后零修正，最后一篇核验后按回执和篇分别结算', async t => {
  const fixture = await sample(t, [6, 4]);
  const { options, vaultRoot, authorizationId } = fixture;
  const [left, right] = fixture.papers;
  const original = {};
  let observed;
  try { observed = await drainReadingFirstPublicationQueue({ ...options, async onPublished(result) {
    original.verification = await readFile(result.verification_path);
    assert.equal((await statusFor(fixture)).status, 'waiting_publication');
    assert.equal((await advanceReadingMinorCorrections({ ...options, authorizationId, propose() {
      assert.fail('Publisher called the proposer before the entire batch was verified.');
    } }))[0].status, 'waiting_publication');
    assert.match(await readFile(join(vaultRoot, notes(left).en.path), 'utf8'), /8 of 10/u);
    throw new Error('synthetic interruption after first publication');
  } }); } catch (error) { observed = error; }
  assert.match(observed?.message ?? JSON.stringify(observed), /synthetic interruption after first publication/u);
  await assert.rejects(planReadingMinorCorrections({ vaultRoot, authorizationId, proposals: [] }), { code: 'RF_MINOR_PUBLICATION_PENDING' });
  await finish(fixture);
  const verificationPath = join(vaultRoot, 'Eval', 'apa-v3', 'runs', left.runId, 'publication', 'VERIFICATION.json');
  const verification = await readFile(verificationPath);
  const review = await readFile(join(left.artifactRoot, left.reviewRequest.task.artifact_path));
  assert.deepEqual(verification, original.verification);
  const absent = JSON.parse(execFileSync(process.execPath, [cli, 'minor-status', '--vault-root', vaultRoot, '--run', 'unrelated'],
    { encoding: 'utf8' }));
  assert.equal(absent.status, 'no_scope');
  const rightEdit = editsFor(right);
  for (const { path, before, after } of rightEdit) {
    const full = join(vaultRoot, path);
    await writeFile(full, (await readFile(full, 'utf8')).replace(before, after));
  }
  const [applied] = await advanceReadingMinorCorrections({ ...options, authorizationId,
    propose: scope => {
      assert.deepEqual(scope.members.map(row => row.counts.original), [6, 4]);
      assert.deepEqual(scope.members.map(row => row.issues[0].issue_id), ['issue-1', 'issue-1']);
      return [
        proposalFor(fixture, 0),
        proposalFor(fixture, 0, 1, { disposition: 'pending', reason: '图点只能估读。', required_evidence: '表格明确数值' }),
        proposalFor(fixture, 0, 2, { disposition: 'pending', reason: '需要重新裁图。', resource_id: 'fig-one', required_evidence: '资源重登记' }),
        proposalFor(fixture, 0, 3, { disposition: 'pending', reason: '表与正文冲突。', required_evidence: '作者澄清' }),
        proposalFor(fixture, 1, 0, { disposition: 'already_resolved' }),
      ];
    } });
  assert.equal(applied.status, 'partial', JSON.stringify(applied));
  assert.equal(applied.writes, 2);
  assert.deepEqual(applied.members.map(row => row.counts), [
    { original: 6, corrected: 1, already_resolved: 0, pending: 5, skipped: 0 },
    { original: 4, corrected: 0, already_resolved: 1, pending: 3, skipped: 0 },
  ]);
  assert.equal(applied.members[0].issues[2].resource_id, 'fig-one');
  assert.deepEqual(await readFile(verificationPath), verification);
  assert.deepEqual(await readFile(join(left.artifactRoot, left.reviewRequest.task.artifact_path)), review);
  assert.equal((await statusFor(fixture, { run: left.runId })).members[1].counts.already_resolved, 1);
});

test('发布后计划先落盘，第一份双语稿写入后中断时只恢复缺失写入', async t => {
  const fixture = await sample(t, [1]);
  const { options, vaultRoot, authorizationId } = fixture;
  await finish(fixture);
  const [unplanned] = await advanceReadingMinorCorrections({ ...options, authorizationId });
  assert.equal(unplanned.status, 'published_pending', JSON.stringify(unplanned));
  const planned = await planReadingMinorCorrections({ vaultRoot, authorizationId, proposals: [proposalFor(fixture, 0)] });
  assert.equal(planned.planned_files.length, 2, JSON.stringify(planned));
  const file = planned.planned_files[0].path;
  const old = await readFile(join(vaultRoot, file));
  const interrupted = spawnSync(process.execPath, ['--input-type=module', '-e',
    'import { applyReadingMinorCorrections } from ' + JSON.stringify(correctionsModule) + ';\n'
      + 'const [vaultRoot, authorizationId, expectedPlanSha256] = process.argv.slice(1);\n'
      + 'await applyReadingMinorCorrections({ vaultRoot, authorizationId, expectedPlanSha256, onPersistentBoundary({ operation }) {\n'
      + '  if (operation === "after_write") process.exit(91);\n'
      + '} });',
    vaultRoot, authorizationId, planned.plan_sha256], { encoding: 'utf8' });
  assert.equal(interrupted.status, 91, interrupted.stderr);
  assert.notDeepEqual(await readFile(join(vaultRoot, file)), old);
  assert.equal((await statusFor(fixture)).status, 'correcting');
  const recovered = JSON.parse(execFileSync(process.execPath, [cli, 'minor-recover', '--vault-root', vaultRoot, '--authorization-id', authorizationId],
    { encoding: 'utf8' }));
  assert.equal(recovered.status, 'complete', JSON.stringify(recovered));
  assert.equal(recovered.writes, 1);
  assert.equal(recovered.members[0].counts.corrected, 1);
  const backups = join(planned.plan_path, '..', 'backup');
  const names = await readdir(backups);
  assert.equal(names.length, 2);
  assert.ok((await Promise.all(names.map(name => readFile(join(backups, name))))).some(bytes => bytes.equals(old)));
  const again = await applyReadingMinorCorrections({ vaultRoot, authorizationId, recover: true });
  assert.equal(again.writes, 0);
  assert.deepEqual(await readdir(backups), names);
});

test('明确只发布、公开库无本库默认选项和无残留均不触发修正', async t => {
  const skip = await sample(t, [1], { reply: '只发布' });
  await finish(skip);
  assert.equal((await statusFor(skip)).members[0].counts.skipped, 1);
  await writeFile(join(skip.vaultRoot, 'AGENTS.md'), 'Changes to rules do not change an existing approval.\n');
  assert.equal((await statusFor(skip)).members[0].counts.skipped, 1);
  const publicVault = await sample(t, [1], { policy: false });
  await finish(publicVault);
  assert.equal((await statusFor(publicVault)).policy, 'not_authorized');
  assert.equal((await advanceReadingMinorCorrections({ ...publicVault.options, propose() {
    assert.fail('Public fixture did not authorize correction.');
  } }))[0].status, 'published_pending');
  const empty = await sample(t, [0]);
  await finish(empty);
  assert.equal((await statusFor(empty)).status, 'complete');
});

test('重叠改动、保护标记、无效链接和未配平的双语修订各自保留待修项', async t => {
  const fixture = await sample(t, [6]);
  await finish(fixture);
  const { vaultRoot, authorizationId, papers: [paper] } = fixture;
  const original = editsFor(paper);
  const before = await readFile(join(vaultRoot, original[0].path));
  const proposals = [
    proposalFor(fixture, 0),
    proposalFor(fixture, 0, 1, { edits: editsFor(paper, { fixedEn: '7 participants of 10 with the outcome' }) }),
    proposalFor(fixture, 0, 2, { edits: original.map(edit => ({ ...edit, after: edit.after + '\n\n## Altered Heading' })) }),
    proposalFor(fixture, 0, 3, { edits: original.map(edit => ({ ...edit, after: edit.after + ' [[Missing#Anchor]]' })) }),
    proposalFor(fixture, 0, 4, { edits: [original[0]] }),
    proposalFor(fixture, 0, 5, { kind: 'image_crop', resource_id: 'fig-one' }),
  ];
  // Qualify independent targets so link/heading validation exercises its own rejection.
  const alternative = editsFor(paper, { originalEn: 'Using the fixed threshold', originalZh: '使用固定阈值后',
    fixedEn: 'Using the pre-specified threshold', fixedZh: '使用预先确定的阈值后' });
  proposals[2] = { ...proposals[2], kind: 'typo', edits: alternative.map(edit => ({ ...edit, after: edit.after + '\n\n## Altered Heading' })) };
  const third = editsFor(paper, { originalEn: 'Using the fixed threshold, the rule marked', originalZh: '被判为阳性。',
    fixedEn: 'Using the fixed threshold, the rule marked', fixedZh: '被判为阳性。' });
  proposals[3] = { ...proposals[3], kind: 'link', edits: [third[0], { ...third[1], after: third[1].after + ' [[Missing#Anchor]]' }] };
  const plan = await planReadingMinorCorrections({ vaultRoot, authorizationId, proposals }).catch(error => { throw new Error(JSON.stringify(error.details), { cause: error }); });
  const codes = plan.members[0].issues.map(row => row.code);
  assert.deepEqual(codes.slice(0, 3), ['RF_MINOR_OVERLAPPING_EDITS', 'RF_MINOR_OVERLAPPING_EDITS', 'RF_MINOR_PROTECTED_REGION_CHANGED']);
  assert.equal(codes[3], 'RF_MINOR_LINK_UNREGISTERED');
  assert.equal(codes[4], 'RF_MINOR_BILINGUAL_BASIS_REQUIRED');
  assert.equal(codes[5], 'RF_MINOR_OUTSIDE_TEXT_SCOPE');
  assert.equal(plan.planned_files.length, 0);
  assert.deepEqual(await readFile(join(vaultRoot, original[0].path)), before);
});

test('两篇在同一共享页合并各自的增补修改，交叠与跨篇内容保持待处理', async t => {
  const fixture = await sample(t, [3, 2], { sharedAdditions: true });
  await finish(fixture);
  const { vaultRoot, authorizationId, seed } = fixture;
  const path = seed.candidate.supportNotes[0].path;
  const bytes = await readFile(join(vaultRoot, path));
  const rows = index => {
    const id = String(index + 1);
    return [{ path, language: 'en', anchor: 'Addition from Minor corrections fixture ' + id,
      before: 'Paper ' + id + ' compared two grops.', after: 'Paper ' + id + ' compared two groups.' },
    { path, language: 'zh-CN', anchor: '论文增补：轻微问题夹具 ' + id,
      before: '篇目 ' + id + ' 比较了两祖。', after: '篇目 ' + id + ' 比较了两组。' }];
  };
  const first = rows(0), second = rows(1);
  const overlap = first.map(edit => ({ ...edit,
    before: edit.language === 'en' ? 'Independent detail for paper 1.' : '篇目 1 的另一个细节。' }));
  const plan = await planReadingMinorCorrections({ vaultRoot, authorizationId, proposals: [
    proposalFor(fixture, 0, 0, { kind: 'typo', edits: first }),
    proposalFor(fixture, 1, 0, { kind: 'typo', edits: second }),
    proposalFor(fixture, 0, 1, { kind: 'typo', edits: overlap.map(edit => ({ ...edit, after: edit.before + ' A.' })) }),
    proposalFor(fixture, 0, 2, { kind: 'typo', edits: overlap.map(edit => ({ ...edit, after: edit.before + ' B.' })) }),
    proposalFor(fixture, 1, 1, { kind: 'typo', edits: first }),
  ] });
  assert.deepEqual(plan.planned_files.map(row => row.path), [path], JSON.stringify(plan));
  const result = await applyReadingMinorCorrections({ vaultRoot, authorizationId, expectedPlanSha256: plan.plan_sha256 });
  assert.equal(result.writes, 1);
  assert.deepEqual(result.members.map(row => row.counts.corrected), [1, 1]);
  assert.equal(result.members[0].issues[2].code, 'RF_MINOR_OVERLAPPING_EDITS');
  assert.equal(result.members[1].issues[1].code, 'RF_MINOR_TARGET_UNRELATED');
  assert.deepEqual(await readFile(join(vaultRoot, path)), Buffer.from([...first, ...second].reduce(
    (text, row) => text.replace(row.before, row.after), bytes.toString('utf8'))));
  const backups = join(plan.plan_path, '..', 'backup');
  const [backup] = await readdir(backups);
  assert.deepEqual(await readFile(join(backups, backup)), bytes);
  assert.equal((await applyReadingMinorCorrections({ vaultRoot, authorizationId, recover: true })).writes, 0);
  assert.equal((await readdir(backups)).length, 1);
  const newEvidence = await planReadingMinorCorrections({ vaultRoot, authorizationId, proposals: [
    proposalFor(fixture, 0, 1, { kind: 'typo', edits: overlap.map(edit => ({ ...edit, after: edit.before + ' A.' })) }),
  ] });
  assert.equal(newEvidence.planned_files.length, 1);
  const continued = await applyReadingMinorCorrections({ vaultRoot, authorizationId, expectedPlanSha256: newEvidence.plan_sha256 });
  assert.equal(continued.writes, 1);
  assert.deepEqual(continued.members.map(row => row.counts.corrected), [2, 1]);
  assert.deepEqual(await readFile(join(backups, backup)), bytes);
  assert.deepEqual(await readdir(backups), [backup]);
});

test('计划后出现人工并发编辑时保留正文，双语事项继续待修', async t => {
  const fixture = await sample(t, [1]);
  await finish(fixture);
  const { vaultRoot, authorizationId } = fixture;
  const plan = await planReadingMinorCorrections({ vaultRoot, authorizationId, proposals: [proposalFor(fixture, 0)] });
  const target = plan.planned_files[0].path;
  const userBytes = Buffer.concat([await readFile(join(vaultRoot, target)), Buffer.from('\nManual user paragraph.\n')]);
  const result = await applyReadingMinorCorrections({ vaultRoot, authorizationId, expectedPlanSha256: plan.plan_sha256,
    async onPersistentBoundary({ operation, path }) {
      if (operation === 'before_write' && path === target) await writeFile(join(vaultRoot, path), userBytes);
    },
  });
  assert.equal(result.writes, 0);
  assert.deepEqual(await readFile(join(vaultRoot, target)), userBytes);
  assert.equal(result.members[0].counts.pending, 1);
  assert.ok(result.members[0].issues[0].conflicts.every(row => row.code === 'RF_MINOR_CONCURRENT_EDIT'));
  await assert.rejects(readdir(join(plan.plan_path, '..', 'backup')), { code: 'ENOENT' });
  assert.equal((await applyReadingMinorCorrections({ vaultRoot, authorizationId, recover: true })).writes, 0);
});

test('默认发布入口在核验后衔接单篇建议，并保护关联 Canvas 的现有锚点', async t => {
  const fixture = await sample(t, [1], { presentationMode: 'reading-editor' });
  const { options, vaultRoot, papers: [paper] } = fixture;
  let previewed = 0;
  const published = await drainReadingFirstPublicationQueue({ ...options, proposeMinorCorrections(scope) {
    previewed++;
    assert.equal(scope.status, 'published_pending');
    assert.equal(scope.members[0].publication_status, 'verified');
    return [proposalFor(fixture, 0)];
  } });
  assert.equal(published.status, 'complete', JSON.stringify(published.error));
  assert.equal(previewed, 1);
  assert.equal(published.minor_corrections[0].status, 'complete', JSON.stringify(published.minor_corrections));
  assert.equal(published.minor_corrections[0].writes, 2);
  const sidecarPath = published.published[0].inventory_path;
  const sidecar = JSON.parse(await readFile(sidecarPath));
  const map = sidecar.files.find(row => row.path.endsWith('.en.canvas'));
  assert.ok(map);
  const registeredMap = JSON.parse(await readFile(join(vaultRoot, map.path)));
  assert.ok(registeredMap.nodes.some(node => node.text?.includes('#')));
  assert.match(await readFile(join(vaultRoot, notes(paper).en.path), 'utf8'), /7 of 10 participants/u);
});

test('被修文本仍受当前 Canvas 锚点核验约束，失效引用留下待修回执', async t => {
  const fixture = await sample(t, [1], { presentationMode: 'reading-editor' });
  const { vaultRoot, authorizationId, papers: [paper] } = fixture;
  const publication = await finish(fixture);
  const inventory = JSON.parse(await readFile(publication.published[0].inventory_path));
  const map = inventory.files.find(row => row.path.endsWith('.en.canvas'));
  const mapPath = join(vaultRoot, map.path);
  const canvas = JSON.parse(await readFile(mapPath));
  const node = canvas.nodes.find(row => /\[\[Wiki\/sources\/[^#]+#[^|\]]+/u.test(row.text ?? ''));
  node.text = node.text.replace(/(\[\[Wiki\/sources\/[^#]+#)[^|\]]+/u, '$1Missing title');
  await writeFile(mapPath, JSON.stringify(canvas));
  const originalBytes = await readFile(join(vaultRoot, notes(paper).en.path));
  const plan = await planReadingMinorCorrections({ vaultRoot, authorizationId, proposals: [proposalFor(fixture, 0)] });
  assert.equal(plan.planned_files.length, 0);
  assert.equal(plan.members[0].issues[0].code, 'RF_MINOR_ANCHOR_INVALID');
  assert.deepEqual(await readFile(join(vaultRoot, notes(paper).en.path)), originalBytes);
});

const totals = (status, field) => Object.fromEntries(['original', 'corrected', 'already_resolved', 'pending', 'skipped']
  .map(key => [key, status.members.reduce((sum, member) => sum + member[field][key], 0)]));

function issueReference(fixture, paperIndex, issueIndex) {
  const member = fixture.members[paperIndex], issue = member.unresolved_minor_issues[issueIndex];
  return {
    run: member.run, review_round: issue.review_round, issue_id: issue.issue_id,
    review_receipt_fingerprint: issue.review_receipt_fingerprint,
  };
}

function confirmProposal(reference, targets) {
  return { ...reference, conclusion: 'The selected passages now agree with the source.',
    requirements: [{ id: 'comparison', goal: 'Check each approved target', target_ids: targets.map(row => row.id),
      required_languages: [...new Set(targets.map(row => row.language))] }], targets };
}

test('跨事务核销保留原 13 项，六项逐目标核验且只追加一次', async t => {
  const fixture = await sample(t, [4, 4, 4, 4, 3], { presentationMode: 'reading-editor' });
  await finish(fixture);
  const { vaultRoot, authorizationId, papers } = fixture;
  const pendingByPaper = [2, 1, 1, 2, 0];
  const ordinary = papers.flatMap((paper, i) => fixture.members[i].unresolved_minor_issues
    .map((issue, j) => j >= pendingByPaper[i] ? proposalFor(fixture, i, j) : null).filter(Boolean));
  const alreadyEn = 'The denominator counts only participants with the outcome.';
  const alreadyZh = '分母仅计入发生结局的参与者。';
  Object.assign(ordinary.at(-1), { disposition: 'already_resolved', kind: 'overview_wording',
    edits: editsFor(papers.at(-1), { originalEn: alreadyEn, fixedEn: alreadyEn, originalZh: alreadyZh, fixedZh: alreadyZh }) });
  const plan = await planReadingMinorCorrections({ vaultRoot, authorizationId, proposals: ordinary });
  const raw = await applyReadingMinorCorrections({ vaultRoot, authorizationId, expectedPlanSha256: plan.plan_sha256 });
  assert.deepEqual(totals(raw, 'raw_counts'), { original: 19, corrected: 12, already_resolved: 1, pending: 6, skipped: 0 });
  const proposals = [];
  const untouched = new Map();
  for (const [i, paper] of papers.entries()) for (let j = 0; j < pendingByPaper[i]; j++) {
    const targets = [];
    for (const [language, note] of Object.entries(notes(paper))) {
      const body = await readFile(join(vaultRoot, note.path), 'utf8');
      const anchor = editsFor(paper).find(row => row.language === language).anchor;
      const after = 'Synthetic verified comparison ' + i + '-' + j + ' ' + language + '.';
      const before = 'Superseded comparison ' + i + '-' + j + ' ' + language + '.';
      const heading = body.split('\n').find(line => line.endsWith(' ' + anchor) && /^#/u.test(line));
      const changed = body.replace(heading + '\n', heading + '\n\n' + after + '\n');
      await writeFile(join(vaultRoot, note.path), changed);
      untouched.set(note.path, changed);
      targets.push({ id: language, path: note.path, anchor, language, kind: 'body', before, after,
        evidence: { kind: 'content', gap: 'The original write record is unavailable.' } });
    }
    proposals.push(confirmProposal(issueReference(fixture, i, j), targets));
  }
  const previewer = options => previewReadingMinorReconciliation({ vaultRoot, authorizationId, proposals, ...options });
  const scopeFolder = join(plan.plan_path, '..');
  const filesBefore = await readdir(scopeFolder);
  const preview = await previewer();
  assert.equal(preview.plan.issues.filter(row => row.status === 'confirmation_required').length, 6, JSON.stringify(preview.plan.issues));
  const attempt = await statusFor(fixture);
  assert.equal(totals(attempt, 'effective_counts').pending, 6);
  assert.deepEqual(await readdir(scopeFolder), filesBefore);
  const reject = async (change, code) => {
    const bad = structuredClone(proposals);
    change(bad[0]);
    const row = (await previewer({ proposals: bad })).plan.issues[0];
    assert.equal(row.status, 'pending');
    assert.equal(row.code ?? row.targets.find(target => target.code)?.code, code);
  };
  await reject(row => { row.targets.pop(); }, 'RF_MINOR_RECONCILE_REQUIREMENT_INCOMPLETE');
  await reject(row => { row.review_round++; }, 'RF_MINOR_ISSUE_NOT_IN_SCOPE');
  await reject(row => { row.targets[0].path = notes(papers[1]).en.path; }, 'RF_MINOR_RECONCILE_TARGET_UNRELATED');
  await reject(row => { row.targets[1].evidence = { kind: 'missing' }; }, 'RF_MINOR_RECONCILE_HISTORY_REQUIRED');
  const opts = { vaultRoot, authorizationId, proposals, expectedPlanSha256: preview.plan_sha256 };
  await assert.rejects(applyReadingMinorReconciliation(opts), { code: 'RF_MINOR_RECONCILE_CONTENT_APPROVAL_REQUIRED' });
  const confirm = { ...opts, confirmation: { authorization_id: 'minor-reconcile-fixture', user_reply: '批准按该核销预览确认当前内容' } };
  await assert.rejects(applyReadingMinorReconciliation({ ...confirm, onPersistentBoundary({ operation }) {
    if (operation === 'before_record') throw new Error('before ledger record');
  } }), /before ledger record/u);
  assert.deepEqual(await readdir(scopeFolder), filesBefore);
  const changedAtBoundary = proposals[0].targets[0];
  await assert.rejects(applyReadingMinorReconciliation({ ...confirm, async onPersistentBoundary({ operation }) {
    if (operation === 'before_record') await writeFile(join(vaultRoot, changedAtBoundary.path),
      untouched.get(changedAtBoundary.path).replace(changedAtBoundary.after, changedAtBoundary.before));
  } }), { code: 'RF_MINOR_RECONCILE_EXCERPT_CHANGED' });
  assert.deepEqual(await readdir(scopeFolder), filesBefore);
  await writeFile(join(vaultRoot, changedAtBoundary.path), untouched.get(changedAtBoundary.path));
  await assert.rejects(applyReadingMinorReconciliation({ ...confirm, onPersistentBoundary({ operation }) {
    if (operation === 'after_record') throw new Error('after ledger record');
  } }), /after ledger record/u);
  const recovery = await applyReadingMinorReconciliation(confirm);
  assert.equal(recovery.already_recorded, true);
  assert.equal(recovery.writes, 0);
  assert.equal((await readdir(scopeFolder)).filter(file => file.startsWith('RECONCILIATION-')).length, 1);
  const final = await statusFor(fixture);
  assert.equal(final.status, 'complete');
  assert.deepEqual(totals(final, 'raw_counts'), totals(raw, 'raw_counts'));
  assert.deepEqual(totals(final, 'effective_counts'), { original: 19, corrected: 12, already_resolved: 7, pending: 0, skipped: 0 });
  for (const [path, content] of untouched) assert.equal(await readFile(join(vaultRoot, path), 'utf8'), content);
  const [target] = proposals[0].targets;
  const targetPath = join(vaultRoot, target.path);
  await writeFile(targetPath, untouched.get(target.path) + '\nUnrelated note.\n');
  assert.equal(totals(await statusFor(fixture), 'effective_counts').pending, 0);
  for (const proposal of proposals) {
    const [target] = proposal.targets, path = join(vaultRoot, target.path), version = untouched.get(target.path);
    await writeFile(path, version.replace(target.after, target.before));
    const invalid = await statusFor(fixture);
    assert.equal(totals(invalid, 'effective_counts').pending, 1);
    const affected = invalid.members.flatMap(member => member.issues).find(issue => issue.status === 'pending');
    assert.equal(affected.run, proposal.run);
    assert.equal(affected.issue_id, proposal.issue_id);
    await assert.rejects(applyReadingMinorReconciliation(confirm), { code: 'RF_MINOR_RECONCILE_PREVIEW_CHANGED' });
    await writeFile(path, version);
  }
  assert.equal(totals(await statusFor(fixture), 'effective_counts').pending, 0);
});

test('两次有签名的维护事务提供导图前后像，旧章节锚点和缺失前像分别阻断', async t => {
  const fixture = await sample(t, [2], { presentationMode: 'reading-editor' });
  const { vaultRoot, authorizationId, papers: [paper] } = fixture;
  const publication = await finish(fixture);
  const inventory = JSON.parse(await readFile(publication.published[0].inventory_path));
  const maps = inventory.files.filter(row => row.path.endsWith('.canvas'));
  const previous = new Map(await Promise.all(maps.map(async ({ path }) => [path, JSON.parse(await readFile(join(vaultRoot, path)))])));
  const sectionTitles = Object.fromEntries(paper.views.map(view => {
    const note = notes(paper)[view.language].content;
    const headings = [...note.matchAll(/^#{1,6} (.+)$/gmu)].map(match => match[1]);
    return [view.language, Object.fromEntries(view.sections.map(section =>
      [section.id, section.id === 'design' ? headings.find(name => name.startsWith('2. '))
        : headings.findLast(name => name === section.heading || name.endsWith(' ' + section.heading)) ?? section.heading]))];
  }));
  const argument = structuredClone(paper.editor.argument);
  const map = paper.presentationCatalog.map;
  const optionsFile = join(vaultRoot, 'map-options.json');
  const runs = ['minor-map-history-1', 'minor-map-history-2'];
  const maintenances = [];
  const original = { ...argument.question.text };
  for (const [i, run] of runs.entries()) {
    argument.question.text = { en: 'Reconciled study question ' + i + '?', 'zh-CN': '重新核对研究问题 ' + i + '？' };
    await writeFile(optionsFile, JSON.stringify({ papers: [{ paperId: paper.paperId, map, argument, sectionTitles,
      primaryFindingIds: paper.editor.primary_finding_ids }] }));
    const plan = await prepareMaintenanceReview({ vaultRoot, run, mode: 'map-refresh', optionsFile });
    const result = await applyMaintenanceReview({ vaultRoot, run, inventorySha256: plan.inventory_sha256,
      authorizationId: run + '-approval', userReply: '批准按该清单核对导图' });
    assert.equal(result.status, 'committed');
    maintenances.push(result);
  }
  const targets = await Promise.all(maps.map(async ({ path }) => {
    const language = path.split('.').at(-2);
    const before = previous.get(path).nodes.find(node => node.text?.includes(original[language]));
    const current = JSON.parse(await readFile(join(vaultRoot, path)));
    const after = current.nodes.find(node => node.id === before.id);
    assert.ok(after.text.includes(argument.question.text[language]));
    return { id: language, path, kind: 'canvas', language, anchor: before.id, before: before.text, after: after.text,
      evidence: { kind: 'transaction', runs } };
  }));
  const proposal = confirmProposal(issueReference(fixture, 0, 0), targets);
  const opts = { vaultRoot, authorizationId, proposals: [proposal] };
  const preview = await previewReadingMinorReconciliation(opts);
  assert.equal(preview.plan.issues[0].status, 'ready', JSON.stringify(preview.plan.issues[0]));
  const proposalsPath = join(vaultRoot, 'reconciliation-proposals.json');
  await writeFile(proposalsPath, JSON.stringify(opts.proposals));
  const cliPreview = JSON.parse(execFileSync(process.execPath, [cli, 'minor-reconcile-preview', '--vault-root', vaultRoot,
    '--authorization-id', authorizationId, '--proposals', proposalsPath], { encoding: 'utf8' }));
  assert.equal(cliPreview.plan_sha256, preview.plan_sha256);
  const journal = JSON.parse(await readFile(join(vaultRoot, maintenances[1].journal_path)));
  const [target] = targets;
  const backupPath = join(vaultRoot, journal.inventory.find(row => row.path === target.path).backup_path);
  await rename(backupPath, backupPath + '.held');
  const missing = await previewReadingMinorReconciliation(opts);
  assert.equal(missing.plan.issues[0].status, 'pending');
  assert.equal(missing.plan.issues[0].targets[0].code, 'ENOENT');
  await rename(backupPath + '.held', backupPath);
  await applyReadingMinorReconciliation({ ...opts, expectedPlanSha256: preview.plan_sha256 });
  const before = await statusFor(fixture);
  assert.equal(before.members[0].counts.pending, 1);
  await rename(backupPath, backupPath + '.held');
  assert.equal((await statusFor(fixture)).members[0].counts.pending, 2);
  await rename(backupPath + '.held', backupPath);
  const canvas = JSON.parse(await readFile(join(vaultRoot, target.path)));
  const card = canvas.nodes.find(node => node.id === target.anchor);
  assert.ok(card.text.includes('#'));
  // Break the resolved heading without changing the approved card text.
  const paperNote = join(vaultRoot, notes(paper)[target.language].path);
  const text = await readFile(paperNote, 'utf8');
  const linkedHeading = /#([^|\]]+)/u.exec(card.text)[1];
  await writeFile(paperNote, text.replace(new RegExp('^(#+) ' + linkedHeading.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&') + '$', 'mu'), '$1 Retitled fixture'));
  const after = await statusFor(fixture);
  assert.equal(after.members[0].counts.pending, 2);
  assert.equal(after.reconciliation_diagnostics[0].error.code, 'RF_MINOR_ANCHOR_INVALID');
  const titleProposal = confirmProposal(issueReference(fixture, 0, 1), [{ id: 'heading', path: notes(paper)[target.language].path,
    kind: 'heading', language: target.language, anchor: 'Retitled fixture', before: linkedHeading, after: 'Retitled fixture',
    evidence: { kind: 'content', gap: 'No binding for the earlier title change.' } }]);
  const titleOnly = await previewReadingMinorReconciliation({ ...opts, proposals: [titleProposal] });
  assert.equal(titleOnly.plan.issues[0].status, 'pending');
  assert.equal(titleOnly.plan.issues[0].navigation.code, 'RF_MINOR_RECONCILE_OLD_ANCHOR_PRESENT');
});

test('一项关联两个共享页时，任一页的双语证据缺失都保留待核', async t => {
  const fixture = await sample(t, [1], { sharedAdditions: true, twoSharedPages: true });
  const { vaultRoot, authorizationId, papers: [paper] } = fixture;
  const publication = await finish(fixture);
  const reader = JSON.parse(await readFile(publication.published[0].inventory_path));
  const sidecar = reader.files.find(row => row.kind === 'reader-presentation');
  const manifest = JSON.parse(await readFile(join(vaultRoot, sidecar.path)));
  assert.equal(manifest.targets.support.length, 2);
  const targets = [], requirements = [];
  for (const [i, { path }] of manifest.targets.support.entries()) {
    const absolute = join(vaultRoot, path);
    let text = await readFile(absolute, 'utf8');
    const ids = [];
    for (const [language, anchor] of [['en', 'English'], ['zh-CN', '中文']]) {
      const id = 'page-' + i + '-' + language;
      const after = 'Checked teaching passage ' + id + '.';
      const heading = '## ' + anchor + '\n';
      assert.ok(text.includes(heading));
      text = text.replace(heading, heading + '\n' + after + '\n');
      ids.push(id);
      targets.push({ id, path, language, anchor, kind: 'body', before: 'Superseded teaching passage ' + id + '.', after,
        evidence: { kind: 'content', gap: 'The lock-protected write was not retained.' } });
    }
    await writeFile(absolute, text);
    requirements.push({ id: 'page-' + i, goal: 'Check the two languages of this teaching page.', target_ids: ids,
      required_languages: ['en', 'zh-CN'] });
  }
  const proposal = { ...confirmProposal(issueReference(fixture, 0, 0), targets), requirements };
  const opts = { vaultRoot, authorizationId, proposals: [proposal] };
  const preview = await previewReadingMinorReconciliation(opts);
  assert.equal(preview.plan.issues[0].status, 'confirmation_required', JSON.stringify(preview.plan.issues[0]));
  for (const requirement of requirements) {
    const missing = structuredClone(proposal);
    missing.targets = missing.targets.filter(row => !requirement.target_ids.includes(row.id));
    const incomplete = await previewReadingMinorReconciliation({ ...opts, proposals: [missing] });
    assert.equal(incomplete.plan.issues[0].code, 'RF_MINOR_RECONCILE_REQUIREMENT_INCOMPLETE');
  }
  const wrongLanguage = structuredClone(proposal);
  wrongLanguage.targets[0].anchor = '中文';
  const wrongSection = await previewReadingMinorReconciliation({ ...opts, proposals: [wrongLanguage] });
  assert.equal(wrongSection.plan.issues[0].targets[0].code, 'RF_MINOR_RECONCILE_LANGUAGE_MISMATCH');
  await applyReadingMinorReconciliation({ ...opts, expectedPlanSha256: preview.plan_sha256,
    confirmation: { authorization_id: 'approved-shared-pages', user_reply: '确认该预览的两页现有内容' } });
  assert.equal((await statusFor(fixture)).members[0].counts.pending, 0);
  for (const { path } of manifest.targets.support) {
    const absolute = join(vaultRoot, path);
    await rename(absolute, absolute + '.held');
    assert.equal((await statusFor(fixture)).members[0].counts.pending, 1);
    await rename(absolute + '.held', absolute);
  }
  assert.equal((await statusFor(fixture)).members[0].counts.pending, 0);
});
