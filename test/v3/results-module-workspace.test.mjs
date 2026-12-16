import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { checkpointResultWrite, handleResultModuleTool, readRolePage } from '../../scripts/opencode-apa-plugin/results-tools.mjs';
import { assertEvidenceAbstract, assertEvidenceResultCoverage, evidenceResultInventory } from '../../scripts/v3/methods-first-handoff.mjs';
import { assertResultWorkspaceCurrent } from '../../scripts/v3/results-module-workspace.mjs';

const codeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const ref = { source_id: 'paper', locator: { kind: 'pdf-page', page: 1 } };
const moduleOf = (id, title = 'Grouped comparison') => ({
  id, title, question: 'How do the marker estimates rank?', sources: [ref], explanations: [],
  comparisons: [{ objects: ['Rightmost marker', 'Reference'], conditions: ['Matched test samples'],
    observations: [{ statement: 'The error was slightly higher.', direction: 'higher', attribution: 'author_report', sources: [ref] }] }],
});
const inventory = ['error-ranking', 'group-summary', 'single-group-estimate'].map(id => ({ id, sources: [ref] }));
const sources = [{ id: 'paper', path: 'paper.pdf' }];
const temp = async t => {
  const path = await mkdtemp(join(tmpdir(), 'apa-results-modules-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};
const tool = async (scope, operation, args = {}) => JSON.parse((await handleResultModuleTool({
  scope, operation, args: { directory: scope.runRoot, ...args }, assertFile: async () => {},
})).content);

test('Evidence inventory binds source and order, including explicit splits and merges', () => {
  assert.deepEqual(evidenceResultInventory({ result_modules: inventory }, sources), inventory);
  assert.throws(() => evidenceResultInventory({ result_modules: [inventory[0], inventory[0]] }, sources), /SCIENCE_CONTENT_INVALID/);
  assert.throws(() => evidenceResultInventory({ result_modules: inventory }, [{ id: 'supp', path: 's.pdf' }]), /SCIENCE_CONTENT_INVALID/);
  const result_modules = inventory.map(({ id }) => moduleOf(id));
  for (const invalid of [result_modules.slice(1), [...result_modules].reverse(), [...result_modules, moduleOf('wrong-attachment')]]) {
    assert.throws(() => assertEvidenceResultCoverage({ result_modules: invalid }, inventory), /SCIENCE_CONTENT_INVALID/);
  }
  const merged = { result_modules: [moduleOf('marker-and-group'), result_modules[2]], result_module_mapping: [
    { old_ids: [inventory[0].id, inventory[1].id], new_ids: ['marker-and-group'], reason: 'Linked panels compare the same models.' },
  ] };
  assert.doesNotThrow(() => assertEvidenceResultCoverage(merged, inventory));
  assert.throws(() => assertEvidenceResultCoverage({ ...merged, result_module_mapping: [...merged.result_module_mapping, ...merged.result_module_mapping] }, inventory));
});

for (const first of ['native', 'plugin']) {
  test(first + ' 75 KB Results, short overwrite, restart and one module repair preserve other fingerprints', async t => {
    const root = await temp(t), nativePath = join(root, 'native', 'results.json');
    await mkdir(dirname(nativePath));
    const scope = { codeRoot, runRoot: root, task: { task_id: 'results' }, actionID: 'dispatch-1', role: 'results',
      writes: [nativePath], reads: [nativePath], writeTrees: [], nativePath, resultModules: { inventory, sources } };
    const full = { resource_manifest: { path: 'manifest.json' }, result_modules: inventory.map(({ id }) => moduleOf(id)) };
    full.result_modules[1].comparisons[0].observations[0].statement = 'x'.repeat(75000);
    const content = JSON.stringify(full);
    if (first === 'native') {
      await checkpointResultWrite(scope, content);
      await writeFile(nativePath, content);
    } else await tool(scope, 'write-output', { path: nativePath, content });
    const before = await tool(scope, 'result-module-status');
    assert.deepEqual(before.missing, []);
    const short = JSON.stringify({ result_modules: [full.result_modules[0]] });
    await assert.rejects(() => checkpointResultWrite(scope, short));
    assert.equal((await tool(scope, 'write-output', { path: nativePath, content: short })).status, 'rejected');
    // Model a host that bypassed the pre-write hook. Collection fails until the tool reassembles the owned value.
    await writeFile(nativePath, short);
    const binding = { runRoot: root, taskID: 'results', actionID: scope.actionID, inventory };
    await assert.rejects(() => assertResultWorkspaceCurrent(binding, JSON.parse(short)), /NATIVE_CONFLICT/);
    const resumed = structuredClone(scope), replacement = moduleOf(inventory[0].id, 'Rightmost marker');
    const update = { base_revision: before.revision, module_id: replacement.id, content: JSON.stringify(replacement) };
    const after = await tool(resumed, 'submit-result-module', update);
    assert.deepEqual(after.saved.slice(1), before.saved.slice(1));
    assert.deepEqual(await tool(resumed, 'submit-result-module', update), after);
    assert.equal((await tool(resumed, 'submit-result-module', { ...update, content: JSON.stringify(moduleOf(replacement.id, 'Stale')) })).code, 'RESULT_MODULE_BASE_CHANGED');
    await tool(resumed, 'assemble-results');
    const saved = JSON.parse(await readFile(nativePath, 'utf8'));
    assert.deepEqual(saved, { ...full, result_modules: [replacement, ...full.result_modules.slice(1)] });
    await assertResultWorkspaceCurrent(binding, saved);
  });
}

test('partial Results reserve the accepted Evidence order and expose remaining IDs after a failed submission', async t => {
  const root = await temp(t), path = join(root, 'native', 'results.json');
  const scope = { codeRoot, runRoot: root, actionID: 'initial', task: { task_id: 'results' }, role: 'results', nativePath: path,
    writes: [path], reads: [path], writeTrees: [], resultModules: { inventory, sources } };
  const submit = (index, base_revision) => tool(scope, 'submit-result-module', { module_id: inventory[index].id,
    base_revision, content: JSON.stringify(moduleOf(inventory[index].id)) });
  assert.deepEqual((await submit(2, 0)).missing, inventory.slice(0, 2).map(row => row.id));
  assert.equal((await tool(scope, 'assemble-results')).code, 'RESULT_MODULE_INCOMPLETE');
  await submit(0, 1);
  assert.equal((await submit(1, 1)).code, 'RESULT_MODULE_BASE_CHANGED');
  await submit(1, 2);
  assert.equal((await submit(0, 1)).revision, 2);
  await tool(scope, 'assemble-results', { base_revision: 3, content: JSON.stringify({ role: 'results' }) });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).result_modules.map(module => module.id), inventory.map(row => row.id));
});

test('same dense panel renders at 135 DPI and 540 DPI under the scoped source and page grant', async t => {
  const root = await temp(t), sourcePath = join(root, 'paper.pdf');
  const exec = promisify(execFile);
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const created = await exec(python, ['-c', 'import fitz, sys; d=fitz.open(); p=d.new_page(width=144,height=144); p.insert_text((12,25),"A 1.82  1.83",fontsize=3); d.save(sys.argv[1]); print(sys.executable)', sourcePath]).catch(() => null);
  if (!created) return t.skip('Requires PyMuPDF');
  const bytes = await readFile(sourcePath), scope = { role: 'results', runRoot: root, python: created.stdout.trim(),
    sources: [{ id: 'paper', path: sourcePath, pages: [1], sha256: createHash('sha256').update(bytes).digest('hex'), byteLength: bytes.length }] };
  const requests = [];
  const render = (args, grants = scope) => readRolePage({ scope: grants, args: { source: 'paper', page: 1, ...args }, assertFile: async (_, path) => assert.equal(path, sourcePath),
    runJson: async (exe, cmd, input) => {
      requests.push(input);
      const child = execFile(exe, cmd, { encoding: 'utf8' });
      child.stdin.end(JSON.stringify(input));
      let out = ''; for await (const chunk of child.stdout) out += chunk;
      return JSON.parse(out);
    } });
  const imageSize = result => {
    const png = Buffer.from(result.content[1].uri.split(',')[1], 'base64');
    return [png.readUInt32BE(16), png.readUInt32BE(20)];
  };
  assert.deepEqual(imageSize(await render({})), [270, 270]);
  const zoom = { bbox: [8, 18, 56, 30], dpi: 540 };
  const enlarged = await render(zoom);
  assert.deepEqual(imageSize(enlarged), [360, 90]);
  assert.match(enlarged.content[0].text, /1\.82/);
  assert.match(enlarged.content[0].text, /\[8,18,56,30\]/);
  await assert.rejects(() => render({ ...zoom, page: 2 }), /SOURCE_DENIED/);
  await assert.rejects(() => render({ ...zoom, source: 'supp' }), /SOURCE_DENIED/);
  await assert.rejects(() => render({ ...zoom, dpi: 1200 }), /REGION_INVALID/);
  await assert.rejects(() => render(zoom, { ...scope, role: 'english-writer' }), /REGION_INVALID/);
  await assert.rejects(() => render({ bbox: [0, 0, 150, 36], dpi: 135 }), /REGION_OUTSIDE_PAGE/);
  assert.equal(requests.length, 3);
});

test('a panel correction identifies both rendered text and method/chart/map references, preserving its adjacent panel', async () => {
  const { resultCorrectionReferences, scopedPresentationTextTargets, applyScopedPresentationText } = await import('../../scripts/v3/reading-scoped-presentation-text.mjs');
  const visual = { id: 'fig5', source_id: 'paper', locator: ref.locator, label: { en: 'Fig. 5' },
    caption: { en: 'Panel summary compiled from the registered Results figure index; e, distribution; f, proportions; end' },
    chart_types: [{ panel: 'e', knowledge_id: 'group-plot', label: { en: 'distribution' } },
      { panel: 'f', knowledge_id: 'zero-point', label: { en: 'proportions' } }] };
  const presentation = { visuals: [visual], map: { findings: [] } };
  const scope = [{ gap_id: 'summary-level', source_refs: [ref], chart_panels: [{ visual_id: 'fig5', panel: 'e' }] }];
  const gaps = [{ id: 'summary-level', target_sections: ['comparisons'] }];
  const view = { language: 'en', sections: [{ id: 'comparisons', paragraphs: ['Figure 5e presents two estimates.', 'Figure 5f presents proportions.'] }],
    placements: { visuals: [{ id: 'fig5', section_id: 'comparisons', after_paragraph: 0 }] } };
  const editor = { languages: { en: { methods: [{ id: 'summary', knowledge_ids: ['group-plot'] }],
    visuals: [{ id: 'fig5', notes: [{ section_id: 'comparisons', paragraph_index: 0 }] }] } },
    argument: { claims: [{ id: 'aggregation', section_id: 'comparisons', finding_ids: ['summary'] }], stage_map: { finding_text: { summary: { en: 'Grouped estimates' } } } } };
  const args = { presentation, scope, gaps, panelKeys: panel => [panel], language: 'en' };
  const [row] = resultCorrectionReferences({ ...args, views: [view], editor,
    modules: [{ id: 'model-comparison', section_ids: ['comparisons'] }], resolutions: [{ gap_id: 'summary-level', status: 'recovered', target_sections: ['comparisons'] }] });
  assert.deepEqual(row.module_ids, ['model-comparison']);
  assert.deepEqual(row.fields.filter(field => field.relation === 'explicit_panel_mention').map(field => field.address.at(-1)), [0]);
  assert.ok(row.fields.some(field => field.relation === 'method_index_reference'));
  assert.ok(row.fields.some(field => field.relation === 'claim_finding_reference'));
  const targets = scopedPresentationTextTargets(args).map(target => ({ ...target, after: 'two model summaries' }));
  assert.equal(targets.length, 2);
  applyScopedPresentationText(presentation, targets, 'en');
  assert.match(visual.caption.en, /e, two model summaries; f, proportions/);
  assert.equal(visual.chart_types[1].label.en, 'proportions');
});

test('1.3 图型文字改正后保留知识 ID 时，须把实际链接和原页交给复核', async () => {
  const {validateScopedChartLinkDecisions} = await import('../../scripts/v3/reading-scoped-presentation-text.mjs');
  const source_ref = { source_id:'main',locator:{kind:'pdf-page',page:5} };
  const panel = {gap_id:'mislinked-measurement',visual_id:'fig-2',panel:'i'};
  const chart = (panel, knowledge_id, label) => ({panel,knowledge_id,label:{en:label}});
  const oldChart = chart('i','relative-ratio','Relative ratio');
  const sibling = chart('j','relative-ratio','Relative ratio');
  const assignment = {targets:[panel],visuals:[{visual_id:'fig-2',source_id:'main',page:5,chart_types:[oldChart,sibling]}],
    existing_knowledge:[{id:'relative-ratio'},{id:'calibrated-count'}]};
  const resolution = {gap_id:panel.gap_id,classification:'paper_fact',status:'recovered',source_refs:[source_ref]};
  const inputs = {assignment,panelKeys:panel=>[panel ?? null],language:'en'};
  const decision = {...panel,action:'retain',measurement_before:'Reported as a relative ratio',measurement_after:'Calibrated sensor counts',
    basis:'The recorded definition covers the same measurement scale. Review the claim against the target.',source_ref};
  const labelOnly = {resolutions:[resolution],presentation_text_corrections:[{...panel,
    address:'visuals/fig-2/chart_types/0/label',before:'Relative ratio',after:'Calibrated sensor counts'}]};
  assert.throws(()=>validateScopedChartLinkDecisions({...inputs,value:labelOnly}),error=>
    error.code==='READING_FIRST_CHART_LINK_DECISION_INVALID'
    && error.details.findings.some(row=>row.reason==='missing_panel_decision' && row.panel==='i'));
  const [retained] = validateScopedChartLinkDecisions({...inputs,value:{...labelOnly,chart_link_decisions:[decision]}});
  assert.deepEqual(retained.after,[{knowledge_id:'relative-ratio',label:'Calibrated sensor counts'}]);
  assert.equal(retained.before[0].knowledge_id,retained.after[0].knowledge_id);
  assert.deepEqual(retained.source_ref,source_ref);
  assert.deepEqual(assignment.visuals[0].chart_types,[oldChart,sibling]);
  const changes = {resolutions:[resolution],visual_corrections:[{visual_id:'fig-2',chart_types:[
    chart('i','calibrated-count','Calibrated sensor counts'),sibling,
  ]}]};
  assert.throws(()=>validateScopedChartLinkDecisions({...inputs,value:{...changes,chart_link_decisions:[decision]}}),error=>
    error.details.findings.some(row=>row.reason==='knowledge_ids_disagree' && row.expected_action==='replace'));
  const replaced = {...decision,action:'replace',basis:'The calibrated-count definition describes the observed scale and relative-ratio is inapplicable.'};
  assert.equal(validateScopedChartLinkDecisions({...inputs,value:{...changes,chart_link_decisions:[replaced]}})[0].after[0].knowledge_id,'calibrated-count');
  assert.throws(()=>validateScopedChartLinkDecisions({...inputs,value:{...changes,chart_link_decisions:[replaced,{...replaced,panel:'j'}]}}),error=>
    error.details.findings.some(row=>row.reason==='unassigned_or_unchanged_panel' && row.panel==='j'));
  assert.throws(()=>validateScopedChartLinkDecisions({...inputs,value:{...changes,chart_link_decisions:[
    {...replaced,source_ref:{...source_ref,locator:{kind:'pdf-page',page:6}}},
  ]}}),error=>error.details.findings.some(row=>row.reason==='assigned_source_evidence_required'));
  const synonym = {...labelOnly,presentation_text_corrections:[{...labelOnly.presentation_text_corrections[0],after:'Ratio relative to baseline'}],
    chart_link_decisions:[{...decision,measurement_after:decision.measurement_before,basis:'Both wordings describe the same ratio to baseline.'}]};
  assert.equal(validateScopedChartLinkDecisions({...inputs,value:synonym})[0].action,'retain');
  const missing = {...panel,action:'unresolved',basis:'The available page does not identify the measurement used to draw this panel.'};
  const explicitlyAssigned = {...inputs,assignment:{...assignment,targets:[{...panel,review_knowledge_link:true}]}};
  assert.equal(validateScopedChartLinkDecisions({...explicitlyAssigned,value:{resolutions:[{...resolution,status:'unreported'}],
    chart_link_decisions:[missing]}})[0].action,'unresolved');
  assert.throws(()=>validateScopedChartLinkDecisions({...explicitlyAssigned,value:{...changes,chart_link_decisions:[missing]}}),error=>
    error.details.findings.some(row=>row.reason==='unresolved_requires_unchanged_registration_and_missing_evidence'));
});

test('Evidence records the author abstract in the main source or a located explanation for absence', () => {
  const verify = source_abstract => assertEvidenceAbstract({ source_abstract }, [...sources, { id: 'supp', path: 'supp.pdf' }]);
  assert.doesNotThrow(() => verify({ status: 'reported', source: ref, text: 'Original abstract.' }));
  for (const status of ['not_separate', 'unavailable']) assert.doesNotThrow(() => verify({ status, source: ref, reason: 'The inspected first page contains only a title.' }));
  for (const value of [undefined, { status: 'reported', source: ref }, { status: 'unavailable', source: ref },
    { status: 'reported', source: { ...ref, source_id: 'supp' }, text: 'Supplement excerpt.' },
    { status: 'reported', source: { ...ref, locator: { kind: 'pdf-page', page: 0 } }, text: 'No page.' }]) {
    assert.throws(() => verify(value), error => error.code === 'SCIENCE_CONTENT_INVALID' && error.details.field === 'evidence.source_abstract');
  }
});

test('panel ownership distinguishes attachment, page and adjacent letter for the same comparison', () => {
  const supplemental = { source_id: 'supp', locator: { kind: 'pdf-page', page: 1 } };
  const registered = [{ ...inventory[0], panels: [{ id: 'paper-8H', ...ref }, { id: 'supp-S22A', ...supplemental }] }];
  const module = moduleOf(inventory[0].id), observation = module.comparisons[0].observations[0];
  observation.panel_ids = ['paper-8H'];
  assert.doesNotThrow(() => assertEvidenceResultCoverage({ result_modules: [module] }, registered));
  for (const mismatch of ['paper-8E', 'supp-S22A']) {
    observation.panel_ids = [mismatch];
    assert.throws(() => assertEvidenceResultCoverage({ result_modules: [module] }, registered),
      error => error.details?.field === 'result_modules.comparisons.observations.panel_ids');
  }
  observation.sources = [supplemental];
  assert.doesNotThrow(() => assertEvidenceResultCoverage({ result_modules: [module] }, registered));
});
