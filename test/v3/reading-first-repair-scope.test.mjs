import test from 'node:test';
import assert from 'node:assert/strict';
import { assertEditorRepairScope, validateRepairScopes } from '../../scripts/v3/reading-first-repair-scope.mjs';

const review = { issues: [{ severity: 'material', repair_scope: { status: 'located', section_ids: ['affected'], knowledge_ids: [], visual_ids: ['new'], editor_fields: [] } }] };
const visual = id => ({ id, title: id, notes: [{ section_id: id === 'new' ? 'affected' : 'outside', paragraph_index: 1 }] });
const editor = visuals => ({ views_fingerprint: 'before', languages: Object.fromEntries(['en', 'zh-CN'].map(language => [language, { visuals: structuredClone(visuals), sections: [], overview: [], methods: [] }])) });

test('1.3 renderer 只修复已经登记的显示路径时可直接定位路径', () => {
  const issue = {severity:'material',repair_owner:'renderer',affected_paths:['Wiki/sources/synthetic.md'],
    repair_scope:{status:'located',section_ids:[],visual_ids:[],knowledge_ids:[],editor_fields:[]}};
  assert.doesNotThrow(()=>validateRepairScopes({issues:[issue]},[],undefined,{strictRequirements:true}));
  assert.throws(()=>validateRepairScopes({issues:[issue]},[]),{code:'READING_FIRST_REPAIR_SCOPE_INVALID'});
  assert.throws(()=>validateRepairScopes({issues:[{...issue,affected_paths:[]}]},[],undefined,{strictRequirements:true}),
    {code:'READING_FIRST_REPAIR_SCOPE_INVALID'});
});

test('scoped visual insertion supports an empty baseline and preserves existing rows in order', () => {
  for (const [before, after] of [[[], [visual('new')]], [[visual('first'), visual('last')], [visual('first'), visual('new'), visual('last')]]]) {
    assert.doesNotThrow(() => assertEditorRepairScope(editor(before), editor(after), review));
  }
});

for (const [name, field, change] of [
  ['unapproved visual', 'languages.en.visuals[other]', value => value.languages.en.visuals.push(visual('other'))],
  ['unapproved note section', 'languages.en.visuals[new].notes', value => value.languages.en.visuals[1].notes[0].section_id = 'outside'],
  ['changed existing row', 'languages.en.visuals[first].title', value => value.languages.en.visuals[0].title = 'changed'],
  ['removed existing row', 'languages.en.visuals', value => value.languages.en.visuals.shift()],
  ['reordered existing rows', 'languages.en.visuals', value => value.languages.en.visuals.reverse()],
  ['duplicate new id', 'languages.en.visuals', value => value.languages.en.visuals.push(visual('new'))],
  ['unrelated metadata', 'extra', value => value.extra = true],
]) test(`scoped insertion rejects ${name}`, () => {
  const base = editor([visual('first'), visual('last')]);
  const revised = editor([visual('first'), visual('new'), visual('last')]);
  change(revised);
  assert.throws(() => assertEditorRepairScope(base, revised, review), {
    code: 'READING_FIRST_REPAIR_SCOPE_EXCEEDED', details: { fields: [field] },
  });
});

test('existing scoped visual edits still preserve outside notes and other lists', () => {
  const base = editor([{ ...visual('new'), notes: [...visual('new').notes, { section_id: 'outside', paragraph_index: 2 }] }]);
  const revised = structuredClone(base);
  revised.languages.en.visuals[0].title = 'repaired';
  assert.doesNotThrow(() => assertEditorRepairScope(base, revised, review));
  revised.languages.en.visuals[0].notes[1].paragraph_index = 3;
  assert.throws(() => assertEditorRepairScope(base, revised, review), /READING_FIRST_REPAIR_SCOPE_EXCEEDED/);
});

test('1.3 仅允许 Editor 改动各语言获准的可见对象', () => {
  const before = editor([{...visual('new'),title:'Original title'}]);
  before.schema_version='reading-editor-1.5';
  before.argument={stage_map:{finding_text:{first:{en:'Original finding','zh-CN':'原有结论'}}}};
  const revised = structuredClone(before);
  revised.languages.en.visuals[0].title='Revised source title';
  revised.argument.stage_map.finding_text.first['zh-CN']='修订后结论';
  const scopedReview = {issues:[{...review.issues[0], repair_owner:'editor',
    repair_scope:{...review.issues[0].repair_scope,editor_fields:['map']},
    repair_requirements:[
      {repair_owner:'editor',target:{kind:'visual',id:'new',language:'en'}},
      {repair_owner:'editor',target:{kind:'editor-field',id:'map',language:'zh-CN'}},
    ]}]};
  const validate = value => assertEditorRepairScope(before,value,scopedReview,undefined,{strictRequirements:true});
  assert.doesNotThrow(()=>validate(revised));
  const changedMap = structuredClone(revised);
  changedMap.argument.stage_map.finding_text.first.en='Unapproved change';
  assert.throws(()=>validate(changedMap),error=>
    error.details.fields.includes('argument.stage_map.finding_text.first.en'));
  const changedVisual = structuredClone(revised);
  changedVisual.languages['zh-CN'].visuals[0].title='未授权的图表标题修改';
  // A section used only as context must not authorize changing another language.
  assert.throws(()=>validate(changedVisual),error=>error.details.fields.includes('languages.zh-CN.visuals[new].title'));
});

const inventoryReview = {
  issues: [{
    severity: 'material', kind: 'method-inventory', repair_owner: 'editor',
    repair_scope: { status: 'located', section_ids: ['affected'], knowledge_ids: [], visual_ids: [], editor_fields: [] },
  }],
};

function inventoryEditor(methods) {
  const value = editor([]);
  for (const language of ['en', 'zh-CN']) value.languages[language].methods = structuredClone(methods);
  return value;
}

const existingMethod = { id: 'existing', title: 'Existing', section_ids: ['outside'] };
const missingMethod = { id: 'missing', title: 'Missing', section_ids: ['affected'], knowledge_ids: [] };

test('a scoped method inventory repair can insert a missing unlinked entry', () => {
  const base = inventoryEditor([existingMethod]);
  const revised = inventoryEditor([missingMethod, existingMethod]);
  assert.doesNotThrow(() => assertEditorRepairScope(base, revised, inventoryReview));
});

test('adding a method still requires a material inventory issue owned by the Editor', () => {
  const base = inventoryEditor([existingMethod]);
  const revised = inventoryEditor([missingMethod, existingMethod]);
  for (const issue of [
    { kind: 'layout' }, { repair_owner: 'renderer' }, { severity: 'minor' },
  ]) {
    const unrelated = { issues: [{ ...inventoryReview.issues[0], ...issue }] };
    assert.throws(() => assertEditorRepairScope(base, revised, unrelated), /READING_FIRST_REPAIR_SCOPE_EXCEEDED/);
  }
});

for (const [name, change] of [
  ['a reference outside the reviewed sections', methods => methods[0].section_ids.push('outside')],
  ['an entry without a section', methods => methods[0].section_ids.pop()],
  ['a new shared knowledge link', methods => methods[0].knowledge_ids.push('knowledge')],
  ['a new legacy knowledge link', methods => methods[0].knowledge_id = 'knowledge'],
  ['a duplicate entry', methods => methods.push({ ...missingMethod })],
  ['the removal of an existing entry', methods => methods.pop()],
  ['a change outside the reviewed sections', methods => methods[1].title = 'Changed'],
]) test(`a method inventory insertion rejects ${name}`, () => {
  const base = inventoryEditor([existingMethod]);
  const revised = inventoryEditor([missingMethod, existingMethod]);
  change(revised.languages.en.methods);
  assert.throws(() => assertEditorRepairScope(base, revised, inventoryReview), /READING_FIRST_REPAIR_SCOPE_EXCEEDED/);
});

test('new linked inventory methods use existing method IDs and agree in both languages', () => {
  const before=Array.from({length:14},(_,i)=>({...existingMethod,id:'old-'+i}));
  const newMethods=Array.from({length:9},(_,i)=>({...missingMethod,id:'new-'+i,knowledge_ids:['known']}));
  const base=inventoryEditor(before), revised=inventoryEditor([...before,...newMethods]);
  const presentation={knowledge:[{id:'known',type:'method'},{id:'other',type:'method'},{id:'concept',type:'concept'}]};
  assert.doesNotThrow(()=>assertEditorRepairScope(base,revised,inventoryReview,presentation));
  for (const id of ['other','concept','unknown']) {
    const invalid=structuredClone(revised);
    invalid.languages['zh-CN'].methods[14].knowledge_ids=[id];
    assert.throws(()=>assertEditorRepairScope(base,invalid,inventoryReview,presentation),/REPAIR_SCOPE_EXCEEDED/);
  }
});

const catalogue = { knowledge: [{ id: 'pca', kind: 'method' }, { id: 'cohort', kind: 'concept' }, { id: 'unrelated', kind: 'method' }] };
const editorIssue = (section_ids, knowledge_ids, override = {}) => ({
  ...inventoryReview.issues[0],
  ...override,
  repair_scope: { ...inventoryReview.issues[0].repair_scope, section_ids, knowledge_ids },
});
const currentInventory = entries => ({ ...inventoryEditor(entries), schema_version: 'reading-editor-1.5' });
const scopedMethod = { ...missingMethod, id: 'pca', title: 'PCA' };
const scopedReview = { issues: [editorIssue(['affected'], ['pca', 'cohort'])] };

test('an Editor 1.5 inventory repair can link an existing entry and insert an entry linked to a concept', () => {
  const base = currentInventory([scopedMethod, existingMethod]);
  const revised = currentInventory([
    { ...scopedMethod, knowledge_ids: ['pca'] },
    { ...missingMethod, knowledge_ids: ['cohort'] },
    existingMethod,
  ]);
  assert.doesNotThrow(() => assertEditorRepairScope(base, revised, scopedReview, catalogue));
});

test('an Editor 1.5 inventory repair can add a scoped link while retaining an existing one', () => {
  const base = currentInventory([{ ...scopedMethod, knowledge_ids: ['pca'] }]);
  const revised = currentInventory([{ ...scopedMethod, knowledge_ids: ['pca', 'cohort'] }]);
  assert.doesNotThrow(() => assertEditorRepairScope(base, revised, scopedReview, catalogue));
});

test('separately reported links each require an issue locating their own entry', () => {
  const base = currentInventory([scopedMethod]);
  const revised = currentInventory([{ ...scopedMethod, knowledge_ids: ['pca', 'cohort'] }]);
  const reports = { issues: [editorIssue(['affected'], ['pca']), editorIssue(['affected'], ['cohort'])] };
  assert.doesNotThrow(() => assertEditorRepairScope(base, revised, reports, catalogue));
  reports.issues[1].repair_scope.section_ids = ['outside'];
  assert.throws(() => assertEditorRepairScope(base, revised, reports, catalogue), /REPAIR_SCOPE_EXCEEDED/);
});

for (const [label, id, issues] of [
  ['an unregistered knowledge ID', 'unknown', [editorIssue(['affected'], ['unknown'])]],
  ['an ID allocated to another section', 'cohort', [editorIssue(['affected'], ['pca']), editorIssue(['outside'], ['cohort'])]],
  ['a method allocated to another section', 'pca', [editorIssue(['affected'], []), editorIssue(['outside'], ['pca'])]],
  ['an ID allocated to another issue owner', 'cohort', [editorIssue(['affected'], []), editorIssue(['affected'], ['cohort'], { repair_owner: 'renderer' })]],
]) test(`a scoped inventory link rejects ${label} in both existing and newly inserted entries`, () => {
  const revised = currentInventory([{ ...scopedMethod, knowledge_ids: [id] }]);
  for (const base of [currentInventory([scopedMethod]), currentInventory([])]) {
    assert.throws(() => assertEditorRepairScope(base, revised, { issues }, catalogue), /REPAIR_SCOPE_EXCEEDED/);
  }
});

for (const [label, change] of [
  ['a one-language addition', revised => revised.languages['zh-CN'].methods[0].knowledge_ids = ['pca']],
  ['a deleted link', revised => {
    for (const language of ['en', 'zh-CN']) revised.languages[language].methods[0].knowledge_ids = [];
  }],
  ['a replaced link', revised => {
    for (const language of ['en', 'zh-CN']) revised.languages[language].methods[0].knowledge_ids = ['cohort'];
  }],
  ['a changed section', revised => revised.languages.en.methods[0].section_ids = ['outside']],
  ['a changed entry ID', revised => revised.languages.en.methods[0].id = 'other'],
  ['a changed outside entry', revised => revised.languages.en.methods[1].title = 'Changed'],
  ['reordered existing entries', revised => revised.languages.en.methods.reverse()],
]) test(`a scoped inventory repair rejects ${label}`, () => {
  const base = currentInventory([{ ...scopedMethod, knowledge_ids: ['pca'] }, existingMethod]);
  const revised = currentInventory([{ ...scopedMethod, knowledge_ids: ['pca', 'cohort'] }, existingMethod]);
  change(revised);
  assert.throws(() => assertEditorRepairScope(base, revised, scopedReview, catalogue), /REPAIR_SCOPE_EXCEEDED/);
});

test('a new inventory entry may still use a registered method when the review names only its sections', () => {
  const revised = currentInventory([{ ...scopedMethod, knowledge_ids: ['pca'] }]);
  assert.doesNotThrow(() => assertEditorRepairScope(currentInventory([]), revised, inventoryReview, catalogue));
});

const mapReview = { issues: [editorIssue(['affected'], [], {
  kind: 'unsupported-readout', repair_owner: 'writer',
  detail: 'The research-map step S03 repeats an unsupported growth readout in both languages.',
  affected_languages: ['en', 'zh-CN'],
})] };

function stagedEditor() {
  const value = currentInventory([]);
  value.argument = { stage_map: {
    stages: [{ id: 'stage-a', step_ids: ['S03', 'S04'] }],
    step_text: { S03: { en: 'First', 'zh-CN': '第一步' }, S04: { en: 'Second', 'zh-CN': '第二步' } },
  } };
  return value;
}

test('a reviewed readout correction may replace the explicitly named staged step text', () => {
  const base = stagedEditor(), revised = structuredClone(base);
  revised.argument.stage_map.step_text.S03 = { en: 'Corrected', 'zh-CN': '已更正' };
  assert.doesNotThrow(() => assertEditorRepairScope(base, revised, mapReview));
});

for (const [name, alter] of [
  ['another step', map => { map.step_text.S04.en = 'Changed'; }],
  ['the stage topology', map => { map.stages[0].step_ids.reverse(); }],
  ['a deleted language', map => { delete map.step_text.S03.en; }],
  ['a new language', map => { map.step_text.S03.fr = 'Nouveau'; }],
]) test(`a reviewed staged step correction rejects ${name}`, () => {
  const base = stagedEditor(), revised = structuredClone(base);
  revised.argument.stage_map.step_text.S03['zh-CN'] = '已更正';
  alter(revised.argument.stage_map);
  assert.throws(() => assertEditorRepairScope(base, revised, mapReview), /REPAIR_SCOPE_EXCEEDED/);
});

test('a staged step ID mentioned without a map location supplies no scope', () => {
  const base = stagedEditor(), revised = structuredClone(base), vague = structuredClone(mapReview);
  revised.argument.stage_map.step_text.S03.en = 'Changed';
  vague.issues[0].detail = 'See S03 for an example.';
  assert.throws(() => assertEditorRepairScope(base, revised, vague), /REPAIR_SCOPE_EXCEEDED/);
});

test('scoped scientific repair updates linked argument text while protecting language and topology', () => {
  const base=stagedEditor();
  base.argument.claims=[
    {id:'supported',section_id:'affected',finding_ids:['M1'],evidence:{en:'Old','zh-CN':'旧'}},
    {id:'other',section_id:'outside',finding_ids:['M2'],evidence:{en:'Unrelated','zh-CN':'无关'}},
  ];
  base.argument.stage_map.finding_text={M1:{en:'Old','zh-CN':'旧'},M2:{en:'Unrelated','zh-CN':'无关'}};
  base.argument.relations=[{from:'supported',to:'other',label:'compare'}];
  const revised=structuredClone(base);
  revised.argument.claims[0].evidence.en='New';
  revised.argument.stage_map.finding_text.M1.en='New';
  revised.argument.stage_map.step_text.S03.en='New';
  const scientificReview={issues:[editorIssue(['affected'],[],{repair_owner:'science',affected_languages:['en']})]};
  const presentation={map:{steps:[{id:'S03',section_id:'affected'},{id:'S04',section_id:'outside'}],
    findings:[{id:'M1',section_id:'affected'},{id:'M2',section_id:'outside'}]}};
  assert.doesNotThrow(()=>assertEditorRepairScope(base,revised,scientificReview,presentation));
  const changes=[
    ['argument.claims[other].evidence.en',value=>{value.argument.claims[1].evidence.en='Changed';}],
    ['argument.stage_map.finding_text.M1.zh-CN',value=>{value.argument.stage_map.finding_text.M1['zh-CN']='改';}],
    ['argument.relations[0].to',value=>{value.argument.relations[0].to='supported';}],
    ['argument.stage_map.stages[stage-a].step_ids[0]',value=>{value.argument.stage_map.stages[0].step_ids.reverse();}],
    ['argument.claims[supported].section_id',value=>{value.argument.claims[0].section_id='outside';}],
  ];
  for (const [field,change] of changes) {
    const outsideScope=structuredClone(revised);
    change(outsideScope);
    assert.throws(()=>assertEditorRepairScope(base,outsideScope,scientificReview,presentation),
      error=>error.code==='READING_FIRST_REPAIR_SCOPE_EXCEEDED' && error.details.fields.includes(field),field);
  }
});

test('one diagnostic reports unrelated rewrites alongside a valid scoped repair', () => {
  const base = stagedEditor();
  base.argument.claims = Array.from({ length: 6 }, (_, i) => ({
    id: 'c' + i, section_id: 'outside', evidence: { en: 'Original', 'zh-CN': '原始' }, limit: { en: 'Original' },
  }));
  const revised = structuredClone(base);
  revised.argument.stage_map.step_text.S03.en = 'Authorized correction';
  for (const claim of revised.argument.claims) {
    claim.evidence.en = 'Rewritten';
    claim.evidence['zh-CN'] = '重写';
    claim.limit.en = 'Rewritten';
  }
  const fields = base.argument.claims.flatMap(({ id }) => [
    `argument.claims[${id}].evidence.en`, `argument.claims[${id}].evidence.zh-CN`, `argument.claims[${id}].limit.en`,
  ]);
  assert.throws(() => assertEditorRepairScope(base, revised, mapReview), {
    code: 'READING_FIRST_REPAIR_SCOPE_EXCEEDED', details: { fields },
  });
});
