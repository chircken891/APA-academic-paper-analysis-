import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as progress from '../../scripts/v3/reading-translation-progress.mjs';

test('2.2 permits one unexplained zero-progress continuation and distinguishes capacity evidence', () => {
  const current = { completed_sections:{}, completed_knowledge:{}, remaining_sections:['a'], remaining_knowledge:['k'] };
  const first = progress.evaluateTranslationContinuation({progress:current});
  assert.equal(first.action, 'continue');
  assert.equal(first.unknown_zero_progress_retry, true);
  assert.equal(progress.evaluateTranslationContinuation({progress:current, priorUnknownZeroProgress:1}).action, 'reconcile');
  const advanced = {...current,completed_sections:{a:{translation_fingerprint:'a'}},remaining_sections:[]};
  assert.equal(progress.evaluateTranslationContinuation({progress:advanced,previousProgress:current,priorUnknownZeroProgress:1}).action, 'continue');
  const role = progress.evaluateTranslationContinuation({progress:current,stopReason:{kind:'role_report',detail:'role reports capacity reached'}});
  assert.equal(role.reason_kind, 'role_report');
  assert.throws(() => progress.evaluateTranslationContinuation({progress:current,stopReason:{kind:'host_confirmed',detail:'capacity'}}), /STOP_REASON_INVALID/);
  const host = progress.evaluateTranslationContinuation({progress:current,stopReason:{kind:'host_confirmed',detail:'capacity',source_reference:'host-log:123'}});
  assert.equal(host.reason_kind, 'host_confirmed');
  assert.equal(progress.evaluateTranslationContinuation({progress:{...advanced,remaining_knowledge:[]}}).action, 'complete');
});

test('translation input references and partial progress retain source and completed fragments', () => {
  const artifactRoot = mkdtempSync(join(tmpdir(), 'apa-translation-'));
  const task = { task_id:'zh-CN', source_view_path:'inputs/zh/source.json', translation_context_path:'inputs/zh/context.json', progress_path:'inputs/zh/progress.json', native_path:'native/zh.json' };
  const sourceView = { sections:[{id:'a',paragraphs:['source a']},{id:'b',paragraphs:['source b']}], knowledge_content:[{id:'k',paragraphs:['source k']}] };
  const nativeOutput = { sections:[{id:'a',paragraphs:['译文 a']}], knowledge_content:[] };
  const payload = {language:'zh-CN', source_view:sourceView, translation_context:{knowledge:[{id:'k',title:'知识'}]}};
  const prepared = progress.prepareTranslationInputs({artifactRoot,task,runId:'run',payload});
  assert.equal(JSON.stringify(prepared.instructionPayload).includes('source a'),false);
  assert.deepEqual(JSON.parse(readFileSync(prepared.instructionPayload.source_view_ref.path)),sourceView);
  assert.deepEqual(progress.checkTranslationProgress({artifactRoot,task,runId:'run',sourceView}).remaining_sections,['a','b']);
  progress.writeTranslationProgress({artifactRoot,task,runId:'run',sourceView,nativeOutput});
  const baseline = progress.checkTranslationProgress({artifactRoot,task,runId:'run',sourceView,nativeOutput});
  assert.deepEqual(baseline.remaining_sections,['b']);
  assert.deepEqual(baseline.remaining_knowledge,['k']);
  assert.throws(()=>progress.checkTranslationProgress({artifactRoot,task,runId:'run',sourceView:{...sourceView,sections:[{id:'a',paragraphs:['changed']},sourceView.sections[1]]},nativeOutput}),/RECONCILE/);
  assert.throws(()=>progress.checkTranslationProgress({artifactRoot,task,runId:'run',sourceView,nativeOutput:{...nativeOutput,sections:[{id:'a',paragraphs:['改动']}]} }),/RECONCILE/);
  assert.throws(()=>progress.checkTranslationProgress({artifactRoot,task,runId:'run',sourceView}),/RECONCILE/);
  assert.throws(()=>progress.checkTranslationProgress({artifactRoot,task:{...task,task_id:'zh-CN-r2'},runId:'run',sourceView,nativeOutput}),/RECONCILE/);
  assert.deepEqual(progress.checkTranslationProgress({artifactRoot,task,runId:'run',sourceView,nativeOutput,expectedCompleted:baseline}).completed_sections,baseline.completed_sections);
});

test('2.2 predeclares separate translation progress paths and retired profiles are refused', async () => {
  const {buildReadingSessionTasks} = await import('../../scripts/v3/reading-session-tasks.mjs');
  const options = {runId:'run',scientificInput:{role_artifacts:['a','b','c','d','e','f']},sourceLanguage:'en',checkpointCount:1,includeRepairs:true};
  const current = buildReadingSessionTasks(options);
  assert.ok(current.taskBindings['zh-CN'].progress_path);
  assert.notEqual(current.taskBindings['zh-CN'].progress_path,current.taskBindings['zh-CN-r2'].progress_path);
  assert.throws(()=>buildReadingSessionTasks({...options,instructionProfile:'configured-reading-2.1'}),/READING_BINDING_RETIRED/);
});

test('2.2 freezes on-demand instructions and correct map examples', async () => {
  const {buildConfiguredReadingInstructions} = await import('../../scripts/v3/configured-reading.mjs');
  const result = buildConfiguredReadingInstructions({}, {instructionProfile:'configured-reading-2.2'});
  assert.match(result.sections.Translation,/checkpoint/);
  assert.match(result.sections['Reading Editor'],/primary.*finding/);
  assert.match(result.science_sections['Common scientific contract'],/desktop control/i);
});

test('updated progress preserves prior completed fragments and allows remaining content', () => {
  const artifactRoot = mkdtempSync(join(tmpdir(), 'apa-translation-'));
  const task = {task_id:'en-r2',progress_path:'r2/progress.json'};
  const sourceView = {sections:[{id:'one',paragraphs:['one']},{id:'two',paragraphs:['two']}],knowledge_content:[]};
  const first = {sections:[{id:'one',paragraphs:['一']}],knowledge_content:[]};
  const baseline = progress.writeTranslationProgress({artifactRoot,task,runId:'r',sourceView,nativeOutput:first});
  const full = {sections:[...first.sections,{id:'two',paragraphs:['二']}],knowledge_content:[]};
  progress.writeTranslationProgress({artifactRoot,task,runId:'r',sourceView,nativeOutput:full});
  assert.deepEqual(progress.checkTranslationProgress({artifactRoot,task,runId:'r',sourceView,nativeOutput:full,expectedCompleted:baseline}).remaining_sections,[]);
  const other = {...task,progress_path:'initial/progress.json',task_id:'en'};
  assert.deepEqual(progress.checkTranslationProgress({artifactRoot,task:other,runId:'r',sourceView}).remaining_sections,['one','two']);
});

test('2.2 refuses missing progress paths and collisions', async () => {
  const {buildReadingSessionTasks} = await import('../../scripts/v3/reading-session-tasks.mjs');
  const options = {runId:'run',scientificInput:{role_artifacts:['a','b','c','d','e','f']},sourceLanguage:'en',checkpointCount:1};
  assert.throws(()=>buildReadingSessionTasks({...options,taskOverrides:{'zh-CN':{progress_path:''}}}),/TASK_CONFLICT/);
  assert.throws(()=>buildReadingSessionTasks({...options,taskOverrides:{'zh-CN':{progress_path:'native/zh-CN.json'}}}),/TASK_CONFLICT/);
});

const strictInstructionProfile = 'configured-reading-2.4';
const strictProgressProfile = 'reading-translation-progress-1.1';
const cli = fileURLToPath(new URL('../../scripts/v3/reading-translation-progress.mjs', import.meta.url));

test('local Translation reuses matching accepted segments and recovers locked partial output', t => {
  const artifactRoot = mkdtempSync(join(tmpdir(), 'apa-translation-reuse-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  const task = { task_id: 'zh-CN-r2', source_view_path: 'r2/source.json', translation_context_path: 'r2/context.json',
    progress_path: 'r2/progress.json', native_path: 'r2/native.json' };
  const section = (id, paragraph) => ({ id, heading: id, paragraphs: [paragraph] });
  const prev = { sections: ['same', 'changed', 'target-only'].map(id => section(id, 'Prior ' + id)),
    knowledge_content: [{ id: 'method', paragraphs: ['Definition.'] }] };
  const target = { language: 'zh-CN', sections: prev.sections.map(({ id }) => section(id, '已有译文 ' + id)),
    knowledge_content: [{ id: 'method', paragraphs: ['定义。'] }] };
  const sourceView = structuredClone(prev);
  sourceView.sections[1] = section('changed', 'Revised result.');
  const a = 'visuals/figure/chart_types/0/label', b = 'visuals/figure/chart_types/1/label';
  const c = 'visuals/figure/chart_types/2/label';
  const oldPresentation = { presentation_text: { [a]: 'Common label', [b]: 'Common label', [c]: 'Common label' },
    presentation_identities: { [a]: ['figure', 'a', 'node-a'], [b]: ['figure', 'b', 'node-b'], [c]: ['figure', 'c', 'node-c'] } };
  target.presentation_text = { [a]: '面板甲', [b]: '面板乙', [c]: '误译丙' };
  const payload = { language: 'zh-CN', source_view: sourceView,
    translation_context: { presentation_text: oldPresentation.presentation_text,
      presentation_identities: { [a]: ['figure', 'b', 'node-b'], [b]: ['figure', 'a', 'node-a'], [c]: ['figure', 'c', 'node-c'] } } };
  const options = { artifactRoot, task, runId: 'run', instructionProfile: strictInstructionProfile };
  const previous = { source_view: prev, translation_view: target, translation_context: oldPresentation,
    source_receipt: { artifact_id: 'reading-en' }, translation_receipt: { artifact_id: 'reading-zh-CN' } };
  const prepared = progress.prepareTranslationInputs({ ...options, payload, previous,
    retranslate: { sections: ['target-only'], presentation_text: [c] } });
  assert.deepEqual(prepared.progress.remaining_sections, ['changed', 'target-only']);
  assert.deepEqual(prepared.progress.remaining_knowledge, []);
  assert.deepEqual(prepared.progress.remaining_presentation_text, [c]);
  const context = JSON.parse(readFileSync(prepared.instructionPayload.translation_context_ref.path));
  assert.deepEqual(context.translation_reuse.segments.presentation_text[a].previous_id, b);
  assert.deepEqual(context.translation_reuse.segments.presentation_text[b].previous_id, a);
  const missingIdentity = 'visuals/figure/chart_types/3/label';
  const ambiguousIdentity = 'visuals/figure/chart_types/4/label';
  const alternate = structuredClone(payload);
  alternate.translation_context.presentation_text[missingIdentity] = 'Common label';
  alternate.translation_context.presentation_text[ambiguousIdentity] = 'Common label';
  alternate.translation_context.presentation_identities[ambiguousIdentity] = alternate.translation_context.presentation_identities[a];
  const extraTask = Object.fromEntries(Object.entries(task).map(([key, value]) => [key, value.replace('r2', 'r3')]));
  const uncertain = progress.prepareTranslationInputs({ ...options, task: extraTask, payload: alternate, previous });
  assert.deepEqual(uncertain.progress.remaining_presentation_text, [a, missingIdentity, ambiguousIdentity]);

  const locked = section('changed', '修订结果。');
  const native = join(artifactRoot, task.native_path);
  writeFileSync(native, JSON.stringify({ sections: [locked] }));
  const first = spawnSync(process.execPath, [cli, 'checkpoint', artifactRoot, 'run', task.task_id, task.source_view_path,
    task.native_path, task.progress_path, task.translation_context_path], { encoding: 'utf8' });
  assert.equal(first.status, 0, first.stderr);
  const firstProgress = JSON.parse(first.stdout);
  assert.deepEqual(firstProgress.remaining_sections, ['target-only']);
  assert.ok(firstProgress.completed_sections.same);
  assert.ok(firstProgress.completed_sections.changed);
  const submitted = { language: 'zh-CN', sections: [section('target-only', '改正译文。')], presentation_text: { [c]: '面板丙' } };
  writeFileSync(native, JSON.stringify(submitted));
  const result = progress.completeTranslationResult({ ...options, sourceView, nativeOutput: submitted, expectedCompleted: firstProgress,
    input: prepared.instructionPayload });
  assert.deepEqual(result.value.sections, [target.sections[0], locked, submitted.sections[0]]);
  assert.deepEqual(result.value.knowledge_content, target.knowledge_content);
  assert.deepEqual(result.value.presentation_text, { [a]: '面板乙', [b]: '面板甲', [c]: '面板丙' });
  assert.deepEqual(JSON.parse(readFileSync(native)), submitted);
  assert.throws(() => progress.completeTranslationResult({ ...options, sourceView, input: prepared.instructionPayload,
    nativeOutput: { ...submitted, sections: [section('same', '越界改写。'), ...submitted.sections] } }), /RECONCILE/);
  const progressPath = join(artifactRoot, task.progress_path);
  const changed = JSON.parse(readFileSync(progressPath));
  changed.segment_archive.sections[0].paragraphs[0] = '已锁定的译文发生变化。';
  writeFileSync(progressPath, JSON.stringify(changed));
  assert.throws(() => progress.completeTranslationResult({ ...options, sourceView, input: prepared.instructionPayload,
    nativeOutput: submitted }), /RECONCILE/);
});

test('a source-only translation continues on unfinished catalogue fields and preserves locked text', t => {
  const artifactRoot = mkdtempSync(join(tmpdir(), 'apa-catalogue-translation-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  const task = { task_id: 'en', source_view_path: 'r/source.json', translation_context_path: 'r/context.json', progress_path: 'r/progress.json', native_path: 'r/native.json' };
  const sourceView = { language: 'zh-CN', sections: [{ id: 'findings', module_id: 'findings', heading: '发现', paragraphs: ['研究发现。'] }] };
  const caption = 'visuals/fig-one/caption', edge = 'map/step_links/0/label';
  const payload = { language: 'en', source_view: sourceView, translation_context: { presentation_text: { [caption]: '完整原图注。', [edge]: '独立验证样本' } } };
  const prepared = progress.prepareTranslationInputs({ artifactRoot, task, runId: 'run', payload, instructionProfile: strictInstructionProfile });
  assert.deepEqual(prepared.instructionPayload.remaining_presentation_text, [caption, edge]);
  const native = join(artifactRoot,task.native_path);
  const base = { language: 'en', sections: [{ ...sourceView.sections[0], heading: 'Findings', paragraphs: ['Study findings.'] }] };
  const cliArgs = [cli,'checkpoint',artifactRoot,'run','en',task.source_view_path,task.native_path,task.progress_path,task.translation_context_path];
  writeFileSync(native,JSON.stringify({ ...base, presentation_text: { [caption]: 'Complete original caption.' } }));
  const first = spawnSync(process.execPath,cliArgs,{ encoding:'utf8' });
  assert.equal(first.status,0,first.stderr);
  const partial = JSON.parse(first.stdout);
  assert.deepEqual(partial.remaining_sections,[]);
  assert.deepEqual(partial.remaining_presentation_text,[edge]);
  assert.equal(progress.evaluateTranslationContinuation({ progress:partial }).action,'continue');
  writeFileSync(native,JSON.stringify({ ...base, presentation_text: { [caption]: 'Changed caption.', [edge]: 'Independent validation sample' } }));
  assert.match(spawnSync(process.execPath,cliArgs,{ encoding:'utf8' }).stderr,/READING_TRANSLATION_PROGRESS_RECONCILE/);
  writeFileSync(native,JSON.stringify({ ...base, presentation_text: { [caption]: 'Complete original caption.', [edge]: 'Independent validation sample' } }));
  const last = spawnSync(process.execPath,cliArgs,{ encoding:'utf8' });
  assert.equal(last.status,0,last.stderr);
  assert.equal(progress.evaluateTranslationContinuation({ progress:JSON.parse(last.stdout) }).action,'complete');
});

const translatedSection = { id: 'findings', module_id: 'findings', heading: '发现', paragraphs: ['第一段。', '第二段。'] };
const translatedKnowledge = {
  id: 'contrast', paragraphs: ['定义。', '用途。'], application_section_ids: ['findings'],
  sections: [{ heading: '示例', paragraphs: ['输入。', '解读。'] }],
};

function checkpointFixture(t, instructionProfile) {
  const artifactRoot = mkdtempSync(join(tmpdir(), 'apa-translation-structure-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  const task = { task_id: 'zh-CN', source_view_path: 'input/source.json', translation_context_path: 'input/context.json', progress_path: 'input/progress.json', native_path: 'native/zh.json' };
  const sourceView = {
    sections: [{ id: 'findings', module_id: 'findings', heading: 'Findings', paragraphs: ['One observation.', 'Its contrasting condition.'] }],
    knowledge_content: [{ id: 'contrast', paragraphs: ['Definition.', 'Use.'], application_section_ids: ['findings'],
      sections: [{ heading: 'Example', paragraphs: ['Input.', 'Interpretation.'] }] }],
  };
  const runId = 'structure-test';
  const options = { artifactRoot, task, runId, sourceView, instructionProfile };
  const payload = { language: 'zh-CN', source_view: sourceView };
  mkdirSync(join(artifactRoot, 'native'));
  const prepare = () => progress.prepareTranslationInputs({ ...options, payload });
  const saveNative = nativeOutput => writeFileSync(join(artifactRoot, task.native_path), JSON.stringify(nativeOutput));
  const checkpoint = nativeOutput => {
    saveNative(nativeOutput);
    const args = [cli, 'checkpoint', artifactRoot, runId, task.task_id, task.source_view_path, task.native_path, task.progress_path];
    return spawnSync(process.execPath, args, { encoding: 'utf8' });
  };
  return { ...options, prepare, saveNative, checkpoint, progressPath: join(artifactRoot, task.progress_path) };
}

test('2.3 checkpoint writes an unchanged v1.0 manifest and preserves existing correction boundaries', t => {
  const fixture = checkpointFixture(t, 'configured-reading-2.3');
  const compressed = { sections: [{ id: 'findings', paragraphs: ['一段合译。'] }] };
  fixture.prepare();
  const outcome = fixture.checkpoint(compressed);
  assert.equal(outcome.status, 0, outcome.stderr);
  const manifest = JSON.parse(readFileSync(fixture.progressPath));
  assert.equal(manifest.profile, 'translation-progress-1.0');
  assert.deepEqual(JSON.parse(outcome.stdout).remaining_sections, []);
  assert.throws(() => progress.checkTranslationProgress({ ...fixture, instructionProfile: strictInstructionProfile, nativeOutput: compressed }), /RECONCILE/);
});

test('2.4 CLI leaves a merged result fragment unlocked and accepts the corrected paragraphs', t => {
  const fixture = checkpointFixture(t, strictInstructionProfile);
  const compressed = { sections: [{ ...translatedSection, paragraphs: ['一段合译。'] }] };
  assert.throws(() => progress.checkTranslationProgress(fixture), /RECONCILE/);
  fixture.prepare();
  const initialBytes = readFileSync(fixture.progressPath);
  const initial = JSON.parse(initialBytes);
  assert.equal(initial.profile, strictProgressProfile);
  assert.deepEqual(initial.completed_sections, {});
  const outcome = fixture.checkpoint(compressed);
  assert.equal(outcome.status, 1);
  assert.match(outcome.stderr, /READING_FIRST_TRANSLATION_STRUCTURE_INVALID/);
  assert.ok(readFileSync(fixture.progressPath).equals(initialBytes));
  assert.deepEqual(progress.checkTranslationProgress({ ...fixture, nativeOutput: compressed }).remaining_sections, ['findings']);
  const corrected = { sections: [translatedSection] };
  const resumed = fixture.checkpoint(corrected);
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.deepEqual(JSON.parse(resumed.stdout).remaining_sections, []);
  assert.deepEqual(JSON.parse(resumed.stdout).remaining_knowledge, ['contrast']);
  assert.throws(() => progress.checkTranslationProgress({ ...fixture, sourceView: {
    ...fixture.sourceView, sections: [{ ...fixture.sourceView.sections[0], paragraphs: ['Changed observation.', 'Its contrasting condition.'] }],
  }, nativeOutput: corrected }), /RECONCILE/);
});

test('2.4 CLI leaves earlier fragments intact when a knowledge subsection is missing or compressed', t => {
  const fixture = checkpointFixture(t, strictInstructionProfile);
  const first = { sections: [translatedSection] };
  fixture.prepare();
  const checkpoint = fixture.checkpoint(first);
  assert.equal(checkpoint.status, 0, checkpoint.stderr);
  const locked = readFileSync(fixture.progressPath);
  const prior = JSON.parse(checkpoint.stdout);
  for (const sections of [[], [{ heading: '示例', paragraphs: ['合译。'] }]]) {
    const draft = { ...first, knowledge_content: [{ ...translatedKnowledge, sections }] };
    const invalid = fixture.checkpoint(draft);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /READING_FIRST_TRANSLATION_STRUCTURE_INVALID/);
    assert.ok(readFileSync(fixture.progressPath).equals(locked));
    assert.deepEqual(progress.checkTranslationProgress({ ...fixture, nativeOutput: draft, expectedCompleted: prior }).remaining_knowledge, ['contrast']);
  }
  const good = fixture.checkpoint({ ...first, knowledge_content: [translatedKnowledge] });
  assert.equal(good.status, 0, good.stderr);
  assert.deepEqual(JSON.parse(good.stdout).remaining_knowledge, []);
});

test('2.4 CLI will not lock missing headings or changed module and knowledge application IDs', t => {
  const fixture = checkpointFixture(t, strictInstructionProfile);
  fixture.prepare();
  const initialBytes = readFileSync(fixture.progressPath);
  const complete = { sections: [translatedSection], knowledge_content: [translatedKnowledge] };
  for (const [field, mutate] of [
    ['heading', draft => { delete draft.sections[0].heading; }],
    ['module_id', draft => { draft.sections[0].module_id = 'discussion'; }],
    ['module_id', draft => { delete draft.sections[0].module_id; }],
    ['sections.heading', draft => { draft.knowledge_content[0].sections[0].heading = ' '; }],
    ['application_section_ids', draft => { draft.knowledge_content[0].application_section_ids = ['discussion']; }],
    ['application_section_ids', draft => { delete draft.knowledge_content[0].application_section_ids; }],
  ]) {
    const draft = structuredClone(complete);
    mutate(draft);
    const invalid = fixture.checkpoint(draft);
    assert.equal(invalid.status, 1, `${field} was locked`);
    assert.match(invalid.stderr, /READING_FIRST_TRANSLATION_STRUCTURE_INVALID/);
    assert.ok(readFileSync(fixture.progressPath).equals(initialBytes));
    const pending = progress.checkTranslationProgress({ ...fixture, nativeOutput: draft });
    assert.deepEqual(pending.remaining_sections, ['findings']);
    assert.deepEqual(pending.remaining_knowledge, ['contrast']);
    assert.throws(() => progress.assertTranslationStructure(fixture.sourceView, draft), error =>
      error.code === 'READING_FIRST_TRANSLATION_STRUCTURE_INVALID' && error.details.field === field);
  }
  const corrected = fixture.checkpoint(complete);
  assert.equal(corrected.status, 0, corrected.stderr);
  assert.deepEqual(JSON.parse(corrected.stdout).remaining_sections, []);
  assert.deepEqual(JSON.parse(corrected.stdout).remaining_knowledge, []);
});

test('2.4 complete structure compares all section and knowledge IDs and top-level knowledge paragraphs', t => {
  const { sourceView } = checkpointFixture(t, strictInstructionProfile);
  assert.doesNotThrow(() => progress.assertTranslationStructure(sourceView, { sections: sourceView.sections }, { partial: true }));
  assert.throws(() => progress.assertTranslationStructure(sourceView, { sections: sourceView.sections }), { code: 'READING_FIRST_TRANSLATION_STRUCTURE_INVALID' });
  const draft = { ...sourceView, knowledge_content: [{ ...sourceView.knowledge_content[0], paragraphs: ['一段合译。'] }] };
  assert.throws(() => progress.assertTranslationStructure(sourceView, draft), { code: 'READING_FIRST_TRANSLATION_STRUCTURE_INVALID' });
  assert.doesNotThrow(() => progress.assertTranslationStructure(sourceView, structuredClone(sourceView)));
});

test('2.4 translation checkpoint leaves an application section with a missing source link unlocked', t => {
  const fixture = checkpointFixture(t, strictInstructionProfile);
  fixture.sourceView.sections[0].paragraphs[0] = 'One [contrast](apa-knowledge:contrast).';
  fixture.prepare();
  const baseline = readFileSync(fixture.progressPath);
  const draft = { sections: [structuredClone(translatedSection)], knowledge_content: [translatedKnowledge] };
  const invalid = fixture.checkpoint(draft);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /READING_FIRST_TRANSLATION_STRUCTURE_INVALID/);
  assert.deepEqual(readFileSync(fixture.progressPath), baseline);
  assert.deepEqual(progress.findTranslationKnowledgeLinkIssue({ sourceView: fixture.sourceView, nativeOutput: draft, knowledgeId: 'contrast' }),
    { knowledge_id: 'contrast', section_id: 'findings', paragraph_index: 0 });
  draft.sections[0].paragraphs[0] = '[第一段](apa-knowledge:contrast)。';
  const corrected = fixture.checkpoint(draft);
  assert.equal(corrected.status, 0, corrected.stderr);
});

test('finalize-only preserves every saved fingerprint while restoring a single scoped knowledge link', t => {
  const fixture = checkpointFixture(t, strictInstructionProfile);
  fixture.sourceView.sections[0].paragraphs[0] = 'One [contrast](apa-knowledge:contrast).';
  const nextSource = { id: 'summary', heading: 'Summary', paragraphs: ['Takeaway.'] };
  const nextTranslation = { id: 'summary', heading: '总结', paragraphs: ['要点。'] };
  fixture.sourceView.sections.push(nextSource);
  fixture.prepare();
  const draft = { sections: [structuredClone(translatedSection), nextTranslation], knowledge_content: [translatedKnowledge] };
  const manifest = JSON.parse(readFileSync(fixture.progressPath));
  const hash = value => 'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');
  for (const [key, name] of [['sections', 'completed_sections'], ['knowledge_content', 'completed_knowledge']]) {
    manifest[name] = Object.fromEntries(draft[key].map((row, index) => [row.id,
      { source_fingerprint: hash(fixture.sourceView[key][index]), translation_fingerprint: hash(row) }]));
  }
  const expectedFull = structuredClone(manifest);
  delete manifest.completed_sections.summary;
  writeFileSync(fixture.progressPath, JSON.stringify(manifest));
  const options = { ...fixture, nativeOutput: draft };
  // A previously locked omission does not prevent new, valid fragments from being locked.
  progress.writeTranslationProgress(options);
  assert.deepEqual(JSON.parse(readFileSync(fixture.progressPath)), expectedFull);
  const expectedCompleted = progress.checkTranslationProgress(options);
  const finalRejection = { code: 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID', knowledge_id: 'contrast', section_id: 'findings', paragraph_index: 0 };
  const corrected = structuredClone(draft);
  corrected.sections[0].paragraphs[0] = '[第一段](apa-knowledge:contrast)。';
  assert.throws(() => progress.checkTranslationProgress({ ...options, nativeOutput: corrected }), /RECONCILE/);
  assert.deepEqual(progress.checkTranslationProgress({ ...options, nativeOutput: corrected, expectedCompleted, finalRejection }), expectedCompleted);
  assert.deepEqual(JSON.parse(readFileSync(fixture.progressPath)), expectedFull);
  for (const mutate of [
    value => { value.sections[0].paragraphs[0] = '[改写](apa-knowledge:contrast)。'; },
    value => { value.sections[0].paragraphs = ['第一段。', '[第二段](apa-knowledge:contrast)。']; },
    value => { value.sections[0].paragraphs[0] = '`[第一段](apa-knowledge:contrast)`。'; },
    value => { value.sections[0].heading = '改标题'; },
    value => { value.sections[1].paragraphs[0] = '额外变化。'; },
    value => { value.knowledge_content[0].paragraphs[0] = '额外变化。'; },
  ]) {
    const tampered = structuredClone(corrected);
    mutate(tampered);
    assert.throws(() => progress.checkTranslationProgress({ ...options, nativeOutput: tampered, expectedCompleted, finalRejection }), /RECONCILE/);
  }
  assert.throws(() => progress.checkTranslationProgress({ ...options, nativeOutput: corrected, expectedCompleted,
    finalRejection: { ...finalRejection, section_id: 'summary' } }), /RECONCILE/);
});
