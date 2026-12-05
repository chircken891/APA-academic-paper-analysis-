import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';
import { renderReadingFirstObsidian } from '../../scripts/v3/reading-first-obsidian.mjs';
import { commitOwnedArtifact } from '../../scripts/v3/owned-artifact-store.mjs';
import { getReadingFirstState, inspectReadingFirstPublicationSource, captureReadingFirstPublicationSource, createReadingFirstRevisionRequests,
  renderReadingFirstNotes, createReadingFirstReviewRequest, createReadingFirstEnrichmentRequests, createReadingFirstPresentationRequest, snapshotReadingFirstRuntime,
  restoreReadingFirstRuntime } from '../../scripts/v3/reading-first-runtime.mjs';

test('2.4 retains Editor 1.5, required review inputs and actual single Writer publication receipts', async t => {
  const fixture = await reviewedReadingFirstFixture(t, { instructionProfile: 'configured-reading-2.4' });
  const payload = JSON.parse(fixture.reviewRequest.emittedStep.arguments.message.split('\n\n').at(-1));
  assert.deepEqual(payload.handoff.required_science.map(row => row.role), ['results', 'interpretation']);
  assert.match(payload.key_node_policy, /important result modules/);
  assert.match(payload.key_node_policy, /author background and explanation chains/);
  assert.equal(fixture.binding.presentation_profile, 'reading-editor-1.5');
  assert.equal(getReadingFirstState(fixture.controller).status, 'reading_complete');
  assert.ok(fixture.candidate.notes.every(note => /3\.1 /.test(note.content)));
  const publication = await captureReadingFirstPublicationSource({ controller: fixture.controller, presentation: fixture.candidate });
  const inspected = await inspectReadingFirstPublicationSource(publication);
  assert.deepEqual(inspected.review_receipt, fixture.reviewReceipt);
  assert.ok(inspected.source_bindings.some(row => row.path === join(fixture.root, 'accepted/en.json')));
  assert.ok(inspected.source_bindings.some(row => row.path === join(fixture.root, 'accepted/zh-CN.json')));
});

test('2.4 writer-only rendering inherits the methods-first layout from the profile', async t => {
  const fixture = await reviewedReadingFirstFixture(t, { instructionProfile: 'configured-reading-2.4', controlOptions: { presentationMode: 'writer' } });
  const result = renderReadingFirstObsidian({ identity: fixture.input.identity, views: fixture.views, presentation: fixture.presentationCatalog,
    instructionProfile: 'configured-reading-2.4', resources: fixture.resources, ...fixture.renderOptions });
  assert.ok(result.notes.every(note => note.content.includes(note.language === 'en' ? '2.1 Research map' : '2.1 研究导图')));
});

test('2.4 source repair refreshes translation and bounds the single local review', async t => {
  const f = await reviewedReadingFirstFixture(t, { instructionProfile: 'configured-reading-2.4', completeReview: false,
    controlOptions: { presentationMode: 'writer' } });
  await f.complete(f.reviewRequest, { ...f.review, issues: [{ severity: 'material', kind: 'condition', repair_owner: 'writer',
    affected_languages: ['en'], detail: 'Restore the independent cohort condition in the findings.',
    repair_scope: { status: 'located', section_ids: ['findings'], knowledge_ids: [], visual_ids: [], editor_fields: [] } }] });
  const [writer] = createReadingFirstRevisionRequests({ controller: f.controller });
  assert.equal(writer.task.role, 'english-writer');
  const source = structuredClone(f.views.find(view => view.language === 'en'));
  source.sections.find(section => section.id === 'findings').paragraphs[0] += ' The threshold remained fixed.';
  await f.complete(writer, source);
  const [translation] = createReadingFirstRevisionRequests({ controller: f.controller });
  assert.equal(translation.task.role, 'translation');
  const translated = structuredClone(f.views.find(view => view.language === 'zh-CN'));
  translated.sections.find(section => section.id === 'findings').paragraphs[0] += ' 阈值保持固定。';
  await f.complete(translation, translated);
  const candidate = renderReadingFirstNotes({ controller: f.controller, ...f.renderOptions });
  const local = createReadingFirstReviewRequest({ controller: f.controller, presentation: candidate });
  const payload = JSON.parse(local.emittedStep.arguments.message.split('\n\n').at(-1));
  assert.equal(payload.review_scope, 'local');
  assert.match(payload.key_node_policy, /reported material issues/);
  assert.doesNotMatch(payload.key_node_policy, /Read required_science|Check coverage of important result modules/);
  assert.equal(payload.handoff, undefined);
  assert.equal(payload.issues.length, 1);
  await f.complete(local, f.review);
  assert.equal(getReadingFirstState(f.controller).status, 'reading_complete');
  assert.equal(getReadingFirstState(f.controller).calls_used, 6);
});

const panelPage = { source_id: 'paper', locator: { kind: 'pdf-page', page: 1 } };
const panels = [
  { id: 'a', set: 'red-filter tiles', illumination: 'dusk', zhSet: '红滤镜试片', zhIllumination: '黄昏', count: '18 of 24', zhCount: '24 个靶标中有 18 个' },
  { id: 'b', set: 'blue-filter tiles', illumination: 'daylight', zhSet: '蓝滤镜试片', zhIllumination: '日光', count: '16 of 20', zhCount: '20 个靶标中有 16 个' },
];
const noPanel = 'The dark-frame alignment inspection found no baseline drift.';
const explanation = 'The authors caution that the illumination and the tile set changed together, so the comparison does not isolate an effect of illumination.';
const panelStatement = (panel, value) => 'Figure 1' + panel.id + ': the ' + panel.set + ' at ' + panel.illumination
  + ' had ' + value.count + ' reference targets classified positive under the fixed threshold of 6.';

function panelPdf() {
  const text = (x, y, value) => 'BT /F1 11 Tf ' + x + ' ' + y + ' Td (' + value + ') Tj ET';
  const stream = [
    text(36, 746, 'Fixed-threshold results for reference targets on optical tiles'),
    '36 627 253 97 re S 310 627 253 97 re S',
    ...panels.flatMap((panel, i) => {
      const x = 46 + i * 274;
      return [text(x, 703, 'Figure 1' + panel.id + ' - ' + panel.illumination),
        text(x, 680, panel.set + ', fixed threshold 6'),
        text(x, 650, panel.count + ' reference targets classified positive')];
    }),
    text(36, 602, 'Results: ' + noPanel),
    text(36, 578, 'Interpretation: The tile set and illumination changed together.'),
  ].join('\n') + '\n';
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + Buffer.byteLength(stream) + ' >>\nstream\n' + stream + 'endstream'];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((value, index) => {
    const offset = Buffer.byteLength(pdf);
    pdf += (index + 1) + ' 0 obj\n' + value + '\nendobj\n';
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const xref = Buffer.byteLength(pdf);
  return Buffer.from(pdf + 'xref\n0 6\n0000000000 65535 f \n' + offsets.join('')
    + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
}

function panelComparisons(swapped) {
  return [...panels.map((panel, index) => ({
    objects: [panel.set], conditions: [panel.illumination, 'fixed threshold of 6', 'reference-target denominator'],
    observations: [{ statement: panelStatement(panel, panels[swapped ? 1 - index : index]), direction: 'classified positive',
      attribution: 'author_report', sources: [panelPage] }],
  })), { objects: ['dark-frame alignment inspection'], conditions: ['baseline dark frame'],
    observations: [{ statement: noPanel, direction: 'no drift', attribution: 'author_report', sources: [panelPage] }] }];
}

function panelView(view, swapped = false, recovery) {
  const english = view.language === 'en';
  const scientificText = {
    design: english ? 'Evaluate a fixed decision rule under two illumination and sample conditions.' : '在两种光照与样本条件下评估固定的判定规则。',
    methods: english ? 'Fix the score threshold at 6 before classifying the reference targets.' : '对参照靶标进行分类前，将评分阈值固定为 6。',
    'held-out-test': english ? 'Apply the same threshold in the dusk and daylight tests. Count positive classifications among reference targets in each tile set.'
      : '在黄昏和日光检验中沿用同一阈值，分别统计每组试片的参照靶标中判为阳性的数量。',
    discussion: english ? explanation : '作者指出，试片组与光照同步变化，因此该比较无法单独估计光照的影响。',
  };
  const findings = panels.map((panel, index) => {
    const value = panels[swapped ? 1 - index : index];
    return english ? panelStatement(panel, value) + ' [Fig. 1' + panel.id + '](apa-visual:fig-one)'
      : '图 1' + panel.id + ' 中，' + panel.zhIllumination + '下的' + panel.zhSet + '使用固定阈值 6，' + value.zhCount
        + '被判为阳性。[图 1' + panel.id + '](apa-visual:fig-one)';
  });
  findings.push(english ? noPanel + ' [Results, p. 1](apa-source:paper#page=1)'
    : '暗场对齐检查未观察到基线漂移。[结果，第 1 页](apa-source:paper#page=1)');
  return { ...view, sections: view.sections.map(section => section.id === 'findings' ? { ...section, paragraphs: findings }
    : scientificText[section.id] ? { ...section, paragraphs: [scientificText[section.id]] } : section),
  ...(recovery ? { enrichment_consumption: [{ gap_id: recovery, section_heading: view.sections.find(section => section.id === 'findings').heading }] } : {}) };
}

function panelFixture(t, { swapped = false, mistranslated = false } = {}) {
  return reviewedReadingFirstFixture(t, {
    instructionProfile: 'configured-reading-2.4', sourceOnly: true, sourceText: panelPdf(), completeReview: false,
    title: { en: 'Synthetic optical tiles study', 'zh-CN': '虚构光学试片研究' },
    ...(mistranslated ? { controlOptions: { presentationMode: 'writer' } } : {}),
    ...(swapped ? { controlOptions: { maxCalls: 8, enrichmentPolicy: { sources: [], allow_targeted_methods: false },
      enrichmentSessionProfile: 'reading-session-enrichment-1.0' } } : {}),
    transformScience: (role, value) => {
      if (!value.result_modules) return value;
      const [module] = value.result_modules;
      const attributed = [{ statement: explanation, attribution: 'author_interpretation', sources: [panelPage] }];
      return { ...value, result_modules: [{ ...module, title: 'Optical tile classification',
        question: 'How many reference targets are identified under each measurement condition?',
        comparisons: panelComparisons(swapped), explanations: role === 'results' ? [] : attributed }],
      ...(role === 'integration' ? { integration_decisions: [{
        module_id: module.id,
        competing_claims: ['OCR summary moves the Figure 1b count to Figure 1a.', 'The panel reading keeps the plotted count in its own panel.'],
        decision: panelStatement(panels[0], swapped ? panels[1] : panels[0]), sources: [panelPage],
      }] } : {}) };
    },
    transformViews: views => views.map(view => panelView(view, swapped || mistranslated && view.language === 'zh-CN')),
  });
}

function requestPayload(request) {
  return JSON.parse(request.emittedStep.arguments.message.split('\n\n').at(-1));
}

async function translationInputs(request) {
  const payload = requestPayload(request);
  const source = JSON.parse(await readFile(payload.source_view_ref.path, 'utf8'));
  return { source, context: JSON.parse(await readFile(payload.translation_context_ref.path, 'utf8')) };
}

async function restorePanelCheckpoint(f, controller) {
  const checkpoint = await commitOwnedArtifact({ artifactRoot: f.root, dispatchContext: f.broker.dispatchContext,
    capability: f.broker.issueCapability({ runId: f.runId, actorId: 'controller', role: 'control', artifactPath: 'checkpoint.json', revision: '1' }),
    artifact: { artifact_id: 'checkpoint', content: JSON.stringify(snapshotReadingFirstRuntime(controller)) }, expectedRevision: '1' });
  const restored = await restoreReadingFirstRuntime({ handoff: f.handoff, runControl: f.runControl, checkpointReceipt: checkpoint });
  assert.equal(restored.ok, true, JSON.stringify(restored.errors));
  return restored;
}

function assertRenderedPanelPairs(candidate, { en = false, zh = false } = {}) {
  const source = candidate.notes.find(note => note.language === 'en').content;
  const translation = candidate.notes.find(note => note.language === 'zh-CN').content;
  assert.match(source, en ? /Figure 1a: the red-filter tiles at dusk had 16 of 20/ : /Figure 1a: the red-filter tiles at dusk had 18 of 24/);
  assert.match(source, en ? /Figure 1b: the blue-filter tiles at daylight had 18 of 24/ : /Figure 1b: the blue-filter tiles at daylight had 16 of 20/);
  assert.equal(source.match(/reference targets classified positive under the fixed threshold of 6/g)?.length, 2);
  assert.match(translation, zh ? /图 1a 中，黄昏下的红滤镜试片使用固定阈值 6，20 个靶标中有 16 个被判为阳性/
    : /图 1a 中，黄昏下的红滤镜试片使用固定阈值 6，24 个靶标中有 18 个被判为阳性/);
  assert.match(translation, zh ? /图 1b 中，日光下的蓝滤镜试片使用固定阈值 6，24 个靶标中有 18 个被判为阳性/
    : /图 1b 中，日光下的蓝滤镜试片使用固定阈值 6，20 个靶标中有 16 个被判为阳性/);
  assert.ok(source.includes(noPanel));
  assert.match(translation, /暗场对齐检查未观察到基线漂移/);
}

const findingsScope = { status: 'located', section_ids: ['findings'], knowledge_ids: [], visual_ids: [], editor_fields: [] };

test('2.4 hands two distinct comparisons from one page to the Writer and overall Verifier', async t => {
  const f = await panelFixture(t);
  const writer = f.created.requests[0], [translation] = f.remainingDraftRequests;
  assert.equal(writer.task.role, 'english-writer');
  assert.equal(translation.task.role, 'translation');
  for (const request of [writer, f.reviewRequest]) {
    const { handoff } = requestPayload(request);
    const [module] = handoff.required_science.find(item => item.role === 'results').modules;
    assert.deepEqual(module.comparisons, panelComparisons(false));
    const [interpretation] = handoff.required_science.find(item => item.role === 'interpretation').modules;
    assert.deepEqual(interpretation.explanations, [{ statement: explanation, attribution: 'author_interpretation', sources: [panelPage] }]);
    assert.match(handoff.science[0].content.integration_decisions[0].decision, /Figure 1a.*18 of 24/);
    assert.equal(handoff.sources[0].sha256, f.source.sha256);
    assert.deepEqual(handoff.science[0].content.result_modules[0].section_ids, ['findings']);
  }
  assert.match(writer.emittedStep.arguments.message, /keep each observation together with its own object, conditions and locator/i);
  assert.match(translation.emittedStep.arguments.message, /keep each number attached to the same comparison/i);
  assert.match(f.reviewRequest.emittedStep.arguments.message, /adjacent panels on the same page/i);
  assert.match(f.binding.configured_setup.science_sections['Results/Visuals Specialist'], /exact figure panel or relevant table row or column/);
  assert.deepEqual((await translationInputs(translation)).source, f.views.find(view => view.language === 'en'));
  assertRenderedPanelPairs(f.candidate);
  await f.complete(f.reviewRequest, f.review);
  assert.equal(getReadingFirstState(f.controller).status, 'reading_complete');
  assert.equal(getReadingFirstState(f.controller).review_rounds, 1);
});

test('2.4 translation-only swap restores the same repair request and consumes the unchanged accepted source', async t => {
  const f = await panelFixture(t, { mistranslated: true });
  assertRenderedPanelPairs(f.candidate, { zh: true });
  const issue = { severity: 'material', kind: 'quantitative', repair_owner: 'writer', affected_languages: ['zh-CN'],
    detail: 'Chinese findings swap the counts in Figure 1a and 1b. The English findings agree with the p. 1 panels.', repair_scope: findingsScope };
  await f.complete(f.reviewRequest, { ...f.review, overall: { ...f.review.overall, bilingual_consistent: false }, issues: [issue] });
  const [translation] = createReadingFirstRevisionRequests({ controller: f.controller });
  const restored = await restorePanelCheckpoint(f, f.controller);
  const [pending] = restored.requests;
  assert.deepEqual(pending.emittedStep, translation.emittedStep);
  assert.equal(pending.task.role, 'translation');
  const { source, context } = await translationInputs(pending);
  assert.deepEqual(source, f.views.find(view => view.language === 'en'));
  assert.deepEqual(context.issues, [issue]);
  await f.complete(pending, panelView(f.views.find(view => view.language === 'zh-CN')), restored.controller);
  const candidate = renderReadingFirstNotes({ controller: restored.controller, ...f.renderOptions });
  assertRenderedPanelPairs(candidate);
  assert.equal(candidate.notes.find(note => note.language === 'en').content, f.candidate.notes.find(note => note.language === 'en').content);
  const local = createReadingFirstReviewRequest({ controller: restored.controller, presentation: candidate });
  assert.deepEqual(requestPayload(local).issues, [issue]);
  assert.deepEqual(requestPayload(local).prior_key_nodes, f.review.key_nodes);
  assert.deepEqual(requestPayload(local).sources, f.input.sources);
  await f.complete(local, f.review, restored.controller);
  const state = getReadingFirstState(restored.controller);
  assert.equal(state.status, 'reading_complete');
  assert.equal(state.review_rounds, 2);
  assert.deepEqual(state.observations.map(item => item.receipt.role),
    ['english-writer', 'translation', 'independent-verifier', 'translation', 'independent-verifier']);
});

test('2.4 upstream swap returns to Results and the resumed Writer uses the accepted repair before Translation', async t => {
  const f = await panelFixture(t, { swapped: true });
  assertRenderedPanelPairs(f.candidate, { en: true, zh: true });
  const gap = { id: 'tile-panel-swap', question: 'Which sample and count belong to each of Figure 1a and 1b on physical page 1?',
    impact: 'The reported counts change the accuracy statement for each test condition.', severity: 'material',
    owner_role: 'results', source_kind: 'original_page', source_ids: ['paper'], target_sections: ['findings'] };
  const issue = { severity: 'material', kind: 'quantitative', repair_owner: 'science', affected_languages: ['en', 'zh-CN'],
    detail: 'Findings in both languages carry the upstream p. 1 Figure 1a and 1b count swap.', repair_scope: findingsScope, scientific_gap: gap };
  await f.complete(f.reviewRequest, { ...f.review, overall: { ...f.review.overall, complete: false }, issues: [issue] });
  assert.throws(() => createReadingFirstRevisionRequests({ controller: f.controller }), /ENRICHMENT_PENDING/);
  const [repair] = createReadingFirstEnrichmentRequests({ controller: f.controller });
  assert.equal(repair.task.role, 'results');
  assert.deepEqual(requestPayload(repair).original_sources, f.input.sources);
  assert.equal(requestPayload(repair).gaps[0].id, gap.id);
  const resolution = { gap_id: gap.id, classification: 'paper_fact', status: 'recovered',
    explanation: panels.map(panel => panelStatement(panel, panel)).join(' '),
    consequence: 'Each count describes its own sample and illumination condition on physical page 1.',
    target_sections: gap.target_sections, source_ids: ['paper'] };
  const accepted = await f.complete(repair, { run_id: f.runId, role: 'results', resolutions: [resolution] });
  const { controller, requests } = await restorePanelCheckpoint(f, f.controller);
  assert.deepEqual(requests, []);
  const [writer] = createReadingFirstRevisionRequests({ controller });
  assert.equal(writer.task.role, 'english-writer');
  const { handoff, enrichment_context: recovery } = requestPayload(writer);
  assert.deepEqual(handoff.required_science[0].receipt, requestPayload(f.created.requests[0]).handoff.required_science[0].receipt);
  assert.match(handoff.required_science[0].modules[0].comparisons[0].observations[0].statement, /Figure 1a.*16 of 20/);
  assert.deepEqual(recovery.resolutions, [resolution]);
  assert.deepEqual(recovery.records[0].receipt, accepted.receipt);
  const source = panelView(f.views.find(view => view.language === 'en'), false, gap.id);
  const sourceReceipt = (await f.complete(writer, source, controller)).receipt;
  const [translation] = createReadingFirstRevisionRequests({ controller });
  assert.equal(translation.task.role, 'translation');
  assert.deepEqual((await translationInputs(translation)).source, source);
  const translated = panelView(f.views.find(view => view.language === 'zh-CN'), false, gap.id);
  const translationReceipt = (await f.complete(translation, translated, controller)).receipt;
  const editor = createReadingFirstPresentationRequest({ controller });
  const editorInput = requestPayload(editor);
  assert.equal(editor.task.role, 'reading-editor');
  assert.deepEqual(editorInput.views, [source, translated]);
  assert.deepEqual(editorInput.view_receipts, [sourceReceipt, translationReceipt]);
  await f.complete(editor, { ...f.editor, views_fingerprint: editorInput.views_fingerprint }, controller);
  const candidate = renderReadingFirstNotes({ controller, ...f.renderOptions });
  assertRenderedPanelPairs(candidate);
  const local = createReadingFirstReviewRequest({ controller, presentation: candidate });
  assert.equal(requestPayload(local).review_scope, 'local');
  assert.deepEqual(requestPayload(local).issues, [issue]);
  assert.deepEqual(requestPayload(local).prior_key_nodes, f.review.key_nodes);
  assert.deepEqual(requestPayload(local).sources, f.input.sources);
  assert.deepEqual(requestPayload(local).enrichment_context.resolutions, [resolution]);
  assert.deepEqual(requestPayload(local).enrichment_context.records[0].receipt, accepted.receipt);
  await f.complete(local, f.review, controller);
  const state = getReadingFirstState(controller);
  assert.equal(state.status, 'reading_complete');
  assert.equal(state.review_rounds, 2);
  assert.deepEqual(state.observations.map(item => item.receipt.role),
    ['english-writer', 'translation', 'reading-editor', 'independent-verifier', 'results',
      'english-writer', 'translation', 'reading-editor', 'independent-verifier']);
});
