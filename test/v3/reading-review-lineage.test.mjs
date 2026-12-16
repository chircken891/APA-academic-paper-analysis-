import assert from 'node:assert/strict';
import test from 'node:test';
import { renderedSectionChanges, reviewIssueReferences, validateVerifierDecisions, repairRequirementsForRole,
  materialRepairOwners, validateRepairDeclarations, reviewTextHunks, summarizeReviewRequirements,
  repairScopeDependencies, planRepairScopeAmendment, repairScopeFingerprint, projectRepairScopePayload,
  reviewWithRepairScopeAmendments, reviewFragmentPreview, relatedReviewTargets, validateRelatedReviewTargets } from '../../scripts/v3/reading-review-lineage.mjs';
import { fingerprintV3Json } from '../../scripts/v3/semantic-package-validator.mjs';
import { assertWriterRepairScope } from '../../scripts/v3/reading-first-repair-scope.mjs';

test('局部复核保留原回执和轮内编号，仅接受逐条有证据的 Verifier 判定', () => {
  const review = { issues: [
    { severity: 'minor' },
    ...['abstract', 'association', 'droplets'].map(id => ({ kind: id, repair_owner: 'writer',
      severity: 'material', detail: id, evidence_location: 'paper p. 1', completion_condition: 'compare the endpoint',
      repair_scope: {section_ids:[id]} })),
  ] };
  const references = reviewIssueReferences(review, 'receipt-a', 1);
  assert.deepEqual(references.map(r => r.issue_id), ['issue-2','issue-3','issue-4']);
  const reports = references.map(({issue_id,review_receipt_fingerprint}) => ({ issue_id,review_receipt_fingerprint,
    status:'resolved', evidence_location:'source and revised section', finding:'checked the stated comparison', issue_ids:[] }));
  const result = { issues:[], issue_outcomes:reports };
  validateVerifierDecisions(result, references);
  for (const bad of [reports.slice(1), [...reports,reports[0]], [{...reports[0],review_receipt_fingerprint:'other'},...reports.slice(1)]]) {
    assert.throws(() => validateVerifierDecisions({...result,issue_outcomes:bad}, references));
  }
  const remaining = {...review.issues[3], evidence_location:'panel B and C, first located in round 2'};
  const unresolved = { issues:[remaining], issue_outcomes:reports.map((r,i) => i===2 ? {...r,status:'unresolved',issue_ids:['issue-1']} : r) };
  validateVerifierDecisions(unresolved, references);
  assert.throws(() => validateVerifierDecisions({...unresolved,issue_outcomes:reports},references));
});

test('局部核验按最终标题定位修前修后片段，保留相邻面板', () => {
  const before = '## Results\nA unchanged\nB old\nC unchanged\n## Other\nstable';
  const changes = renderedSectionChanges(before,before.replace('B old','B corrected'));
  assert.deepEqual(changes,[{heading:'## Results',before:'A unchanged\nB old\nC unchanged',after:'A unchanged\nB corrected\nC unchanged'}]);
});

function comparisonRepairFixture() {
  const languages=['en','zh-CN'];
  const views=languages.map(language=>({language,
    sections:[
      {id:'effect',heading:'Effect estimate',paragraphs:['Adjustment changes the estimate [weak method](apa-knowledge:weak-method).']},
      {id:'comparison',heading:'Independent comparison',paragraphs:['The reported effect always increases [weak method](apa-knowledge:weak-method).']},
      {id:'screening',heading:'Other estimate',paragraphs:['An unrelated comparison uses the same cohort count of 500.']},
    ],
    knowledge_content:[{id:'weak-method',application_section_ids:['effect','comparison']}],
  }));
  const editor={languages:Object.fromEntries(languages.map(language=>[language,
    {overview:[{section_id:'comparison',text:'The effect always increases.'}],
      sections:[{section_id:'comparison',heading:'Independent comparison'}]}])),
  argument:{claims:[{id:'compare-result',section_id:'comparison'}]}};
  const presentation={knowledge:[{id:'weak-method'}],map:{findings:[{id:'result',section_id:'comparison'}]}};
  const issue={
    severity:'material',kind:'comparison',detail:'The effect need not increase.',
    original_observation:'The estimate always exceeds the adjusted comparison.',
    supported_meaning:'Direction depends on confounding.',completion_condition:'Give the direction conditionally.',
    evidence_location:'paper p. 4',repair_owner:'writer',affected_languages:languages,
    repair_scope:{status:'located',section_ids:['effect'],knowledge_ids:[],visual_ids:[],editor_fields:[]},
    repair_requirements:languages.map(language=>({requirement_id:'effect-'+language,repair_owner:'writer',
      target:{kind:'section',id:'effect',language},completion_condition:'Describe the direction in the primary result.'})),
  };
  const fingerprint=fingerprintV3Json({issue});
  const [reference]=reviewIssueReferences({issues:[issue]},fingerprint,1,{withRequirements:true,strictRequirements:true});
  const dependencies=repairScopeDependencies(views,presentation,editor);
  return {issue,fingerprint,reference,dependencies,languages,views};
}

test('1.4 首审给出实际双语相关目标及派生位置，数字共现未授予修改权',()=>{
  const {issue,languages,dependencies}=comparisonRepairFixture();
  const expected=relatedReviewTargets(issue,dependencies);
  for (const language of languages) for (const key of ['section:comparison','editor:overview:comparison',
    'editor:navigation:comparison','canvas:comparison:result','canvas:comparison:compare-result']) {
    assert.ok(expected.some(row=>row.target_id===key+'#'+language),key);
  }
  assert.ok(!expected.some(row=>row.id==='screening'));
  const confirmed=structuredClone(issue);
  confirmed.repair_scope.section_ids.push('comparison');
  confirmed.repair_requirements.push(...languages.flatMap(language=>['writer','editor'].map(owner=>({
    requirement_id:owner+'-comparison-'+language,repair_owner:owner,target:{kind:'section',id:'comparison',language},
    completion_condition:owner==='writer' ? 'Qualify the direction in the text.' : 'Align the affected overview and map cards.',
  }))));
  confirmed.related_target_decisions=relatedReviewTargets(confirmed,dependencies).map(row=>row.kind==='section' && row.id==='comparison'
    ? {target_id:row.target_id,status:'repair',requirement_id:(row.target_id.startsWith('section:') ? 'writer' : 'editor')+'-comparison-'+row.language}
    : {target_id:row.target_id,status:'repair',requirement_id:'effect-'+row.language});
  validateRelatedReviewTargets({issues:[confirmed]},dependencies);
  for (const remove of ['section:comparison#zh-CN','editor:overview:comparison#en','canvas:comparison:compare-result#zh-CN']) {
    assert.throws(()=>validateRelatedReviewTargets({issues:[{
      ...confirmed,related_target_decisions:confirmed.related_target_decisions.filter(row=>row.target_id!==remove),
    }]},dependencies),error=>error.code==='READING_REVIEW_RELATED_TARGETS_REQUIRED'
      && error.details.diagnostics.some(row=>row.target_id===remove && row.reason==='missing_decision'));
  }
  const wrong=structuredClone(confirmed);
  wrong.related_target_decisions.find(row=>row.target_id==='editor:overview:comparison#en').requirement_id='writer-comparison-en';
  assert.throws(()=>validateRelatedReviewTargets({issues:[wrong]},dependencies),{code:'READING_REVIEW_RELATED_TARGETS_REQUIRED'});
  const correctNearby=structuredClone(confirmed);
  const index=correctNearby.related_target_decisions.findIndex(row=>row.target_id==='editor:navigation:comparison#en');
  correctNearby.related_target_decisions[index]={target_id:'editor:navigation:comparison#en',status:'exclude',
    reason:'The local navigation label only gives the section name and contains no directional claim.'};
  validateRelatedReviewTargets({issues:[correctNearby]},dependencies);
});

test('1.4 写入范围增补只扩到明确关联的位置，读取候选不会扩大写权',()=>{
  const {issue,fingerprint,reference,dependencies,views}=comparisonRepairFixture();
  const proposal={issue_id:reference.issue_id,review_receipt_fingerprint:fingerprint,event_id:'one',
    requirement_id:'effect-en',action_id:'writer-action',targets:[{kind:'section',id:'comparison',language:'en',
      permission:'write',completion_condition:'State the comparison condition in the same place as the direction.',
      relation:{kind:'shared-knowledge',section_id:'effect',knowledge_id:'weak-method'}}]};
  const input={proposal,reference,dependencyRows:dependencies,actionLanguage:'en',actionRole:'english-writer'};
  const plan=planRepairScopeAmendment(input);
  assert.deepEqual(plan.requirements.map(row=>row.target.language),['en','zh-CN']);
  assert.deepEqual(plan.action_requirements.map(row=>row.target.language),['en']);
  const readOnly=planRepairScopeAmendment({...input,proposal:{...proposal,targets:[{...proposal.targets[0],permission:'read'}]}});
  assert.deepEqual(readOnly.requirements,[]);
  assert.deepEqual(readOnly.read_targets,[{kind:'section',id:'comparison',language:'en'}]);
  assert.throws(()=>planRepairScopeAmendment({...input,proposal:{...proposal,targets:[{...proposal.targets[0],id:'screening'}]}}),
    error=>error.details.reason==='unverified_relationship');
  assert.throws(()=>planRepairScopeAmendment({...input,dependencyRows:dependencies.filter(row=>row.id!=='comparison' || row.language!=='zh-CN')}),
    error=>error.details.reason==='missing_language_counterpart');
  assert.throws(()=>planRepairScopeAmendment({...input,actionRole:'reading-editor'}),error=>error.details.reason==='wrong_action_owner');
  const body={proposal,review_count:1,...plan};
  const amendments=[{...body,amendment_fingerprint:fingerprintV3Json(body)}];
  amendments[0].scope_fingerprint=repairScopeFingerprint(fingerprint,amendments);
  const payload={revision_submission_profile:'reading-revision-1.4',issues:[issue],review_issue_refs:[reference],
    repair_requirements:repairRequirementsForRole([reference],{role:'english-writer',language:'en',revisionLanguage:'en'})};
  const revised=structuredClone(views[0]);
  revised.sections[1].paragraphs[0]='The direction depends on confounding.';
  assert.throws(()=>assertWriterRepairScope(views[0],revised,payload),{code:'READING_FIRST_REPAIR_SCOPE_EXCEEDED'});
  const projected=projectRepairScopePayload(payload,structuredClone(amendments),'writer-action');
  assertWriterRepairScope(views[0],revised,projected);
  assert.equal(projected.repair_requirements.length,2);
  assert.equal(payload.repair_requirements.length,1);
  assert.equal(projectRepairScopePayload(payload,amendments,'other-action'),payload);
  assert.equal(projectRepairScopePayload({...payload,revision_submission_profile:'reading-revision-1.3'},amendments,'writer-action').repair_requirements.length,1);
  const expanded=reviewWithRepairScopeAmendments({issues:[issue]},amendments,1);
  assert.deepEqual(expanded.issues[0].repair_scope.section_ids,['effect','comparison']);
  assert.equal(expanded.issues[0].repair_requirements.length,4);
  assert.equal(reviewWithRepairScopeAmendments({issues:[issue]},amendments,2).issues[0],issue);
});

test('1.4 核销须逐项吻合本轮局部材料，错语种与沿用旧材料均退回',()=>{
  const {fingerprint,reference}=comparisonRepairFixture();
  const proof=reference.requirements.map(({target,requirement_id})=>({
    review_receipt_fingerprint:fingerprint,issue_id:reference.issue_id,target_id:'section:'+target.id+'#'+target.language,
    requirement_ids:[requirement_id],content_fingerprint:fingerprintV3Json(target),
  }));
  const acceptance={issues:[],issue_outcomes:[{
    review_receipt_fingerprint:fingerprint,issue_id:reference.issue_id,status:'resolved',issue_ids:[],
    evidence_location:'paper p. 4',finding:'Both languages now state the conditional direction.',
    requirement_outcomes:proof.map(({target_id,requirement_ids,content_fingerprint})=>({
      requirement_id:requirement_ids[0],target_id,content_fingerprint,status:'resolved',
      evidence_location:'paper p. 4',finding:'This edition states the appropriate comparator.',
    })),
  }]};
  const options={withRequirements:true,strictRequirements:true,scopedEvidence:proof};
  validateVerifierDecisions(acceptance,[reference],options);
  for (const wrong of [{target_id:proof[0].target_id,content_fingerprint:proof[0].content_fingerprint},
    {content_fingerprint:'old-bytes'},{target_id:undefined}]) {
    const draft=structuredClone(acceptance);
    Object.assign(draft.issue_outcomes[0].requirement_outcomes[1],wrong);
    assert.throws(()=>validateVerifierDecisions(draft,[reference],options),error=>error.details.field.endsWith('.target_evidence'));
  }
});

test('1.4 同一修订要求下每张卡片和提要分别提交判定',()=>{
  const {fingerprint,reference}=comparisonRepairFixture();
  const requirement_id=reference.requirements[0].requirement_id;
  const related_targets=['editor:overview:effect#en','canvas:effect:first-card#en','canvas:effect:second-card#en']
    .map(target_id=>({target_id,requirement_id}));
  const scopedEvidence=[...reference.requirements.map(({target,requirement_id})=>({
    target_id:'section:effect#'+target.language,requirement_ids:[requirement_id],content_fingerprint:fingerprintV3Json(target),
  })),...related_targets.map(target=>({
    target_id:target.target_id,requirement_ids:[target.requirement_id],related_target:true,content_fingerprint:fingerprintV3Json(target),
  }))].map(row=>({...row,review_receipt_fingerprint:fingerprint,issue_id:reference.issue_id}));
  const reply={issues:[],issue_outcomes:[{
    review_receipt_fingerprint:fingerprint,issue_id:reference.issue_id,status:'resolved',issue_ids:[],
    evidence_location:'paper p. 4',finding:'The scope now reports only the supported comparison.',
    requirement_outcomes:scopedEvidence.filter(row=>!row.related_target).map(row=>({requirement_id:row.requirement_ids[0],
      target_id:row.target_id,content_fingerprint:row.content_fingerprint,status:'resolved',evidence_location:'paper p. 4',
      finding:'The cited edition describes the comparison.'})),
    related_target_outcomes:scopedEvidence.filter(row=>row.related_target).map(row=>({requirement_id:row.requirement_ids[0],
      target_id:row.target_id,content_fingerprint:row.content_fingerprint,status:'resolved',
      finding:'The individual display target now states the conditional direction.'})),
  }]};
  const refs=[{...reference,related_targets}],options={withRequirements:true,strictRequirements:true,scopedEvidence};
  validateVerifierDecisions(reply,refs,options);
  const withoutCard=structuredClone(reply);
  withoutCard.issue_outcomes[0].related_target_outcomes.pop();
  assert.throws(()=>validateVerifierDecisions(withoutCard,refs,options),error=>error.details.field.endsWith('.related_target_outcomes'));
  const copiedOver=structuredClone(reply);
  copiedOver.issue_outcomes[0].related_target_outcomes[2].content_fingerprint=reply.issue_outcomes[0].related_target_outcomes[1].content_fingerprint;
  assert.throws(()=>validateVerifierDecisions(copiedOver,refs,options),error=>error.details.field.includes('second-card'));
  const replacesParent=structuredClone(reply);
  const {target_id,content_fingerprint}=replacesParent.issue_outcomes[0].related_target_outcomes[0];
  Object.assign(replacesParent.issue_outcomes[0].requirement_outcomes[0],{target_id,content_fingerprint});
  assert.throws(()=>validateVerifierDecisions(replacesParent,refs,options),error=>error.details.field.endsWith('.requirement_outcomes.effect-en.target_evidence'));
  const residual=structuredClone(reply);
  Object.assign(residual.issue_outcomes[0].related_target_outcomes[2],{status:'unresolved',reason:'criterion_not_met'});
  assert.throws(()=>validateVerifierDecisions(residual,refs,options),error=>error.details.field.includes('second-card'));
});

test('1.4 长段末尾、第 9 段和未改文本标明须继续读取',()=>{
  const separated=word=>Array.from({length:9},(_,i)=>[word+i,'unchanged-'+i]).flat().join('\n');
  const ninth=reviewFragmentPreview(separated('old'),separated('new'));
  assert.equal(ninth.fragment_count,9);
  assert.equal(ninth.fragments.length,8);
  assert.equal(ninth.omitted_fragments,1);
  assert.equal(ninth.truncated,true);
  const long='数'.repeat(1200);
  const tail=reviewFragmentPreview(long+'方向错',long+'方向对');
  assert.equal(tail.fragments[0].after.length,1100);
  assert.equal(tail.truncated,true);
  assert.equal(tail.fragments[0].after.includes('方向对'),false);
  const unchanged=reviewFragmentPreview(long,long);
  assert.equal(unchanged.unchanged_excerpt.length,1000);
  assert.equal(Buffer.byteLength(unchanged.unchanged_excerpt),3000);
  assert.equal(unchanged.truncated,true);
});

test('局部复核可关闭旧问题并登记同段新发现的分母错误', () => {
  const prior = {issues:[{
    severity:'material', kind:'figure-label', detail:'图 8G 比较组的标签写错。', repair_owner:'writer',
    evidence_location:'正文第 16 页，图 8G', completion_condition:'明确图中各组的实际标签。',
  }, {
    severity:'material', kind:'figure-comparison', detail:'图 8G 的疗效方向写反。', repair_owner:'writer',
    evidence_location:'正文第 16 页，图 8G', completion_condition:'按对照组核对疗效方向。',
  }]};
  const refs = reviewIssueReferences(prior, 'receipt-r1', 1);
  const denominator = {
    severity:'material', kind:'figure-denominator', detail:'图 8G 拟合分母缺乏依据。', repair_owner:'science',
    evidence_location:'正文第 16、17 页，图 8G 及图注', completion_condition:'用图注及原页确认拟合输入。',
  };
  const local = {
    issues:[denominator], new_issue_ids:['issue-1'],
    issue_outcomes:refs.map(ref => ({
      review_receipt_fingerprint:ref.review_receipt_fingerprint, issue_id:ref.issue_id, status:'resolved',
      evidence_location:ref.evidence_location, finding:ref.completion_condition, issue_ids:[],
    })),
  };
  validateVerifierDecisions(local, refs);
  assert.deepEqual(reviewIssueReferences(local, 'receipt-r2', 2), [{
    ...denominator, review_receipt_fingerprint:'receipt-r2', issue_id:'issue-1', review_round:2,
  }]);
  for (const [value, field] of [
    [{...local, issue_outcomes:local.issue_outcomes.slice(0, 1)}, 'issue_outcomes.issue-2'],
    [{...local, issues:[{...denominator, evidence_location:''}]}, 'issues.0.evidence_location'],
    [{...local, issues:[{...denominator, repair_owner:undefined}]}, 'issues.0.repair_owner'],
    [{...local, issues:[{...denominator, completion_condition:''}]}, 'issues.0.completion_condition'],
    [{...local, issue_outcomes:[{...local.issue_outcomes[0], status:'unresolved', issue_ids:['issue-1']}, local.issue_outcomes[1]]}, 'new_issue_ids'],
  ]) {
    assert.throws(() => validateVerifierDecisions(value, refs), {
      code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED', details:{field},
    });
  }
});

test('局部复核可判定明确核准的轻微意见，未解决的实质意见保留严重度', () => {
  const minor = {severity:'minor', kind:'figure-label', detail:'漏记 P4、P5、P6 的 ns 标签。',
    repair_owner:'writer', evidence_location:'图 8G', impact:'影响读者识别无显著差异的株号。'};
  const prior = {issues:[minor]};
  const [ref] = reviewIssueReferences(prior, 'receipt-r1', 1, {includeMinor:true});
  assert.equal(ref.severity, 'minor');
  assert.equal(ref.impact, minor.impact);
  const outcome = {review_receipt_fingerprint:'receipt-r1', issue_id:'issue-1', status:'unresolved',
    issue_ids:['issue-1'], evidence_location:'第 16 页，图 8G', finding:'修订稿仍缺少三株的 ns 标签。'};
  const current = {issues:[minor], issue_outcomes:[outcome]};
  validateVerifierDecisions(current, [ref]);
  assert.throws(() => validateVerifierDecisions(current, [{...ref, severity:'material'}]), {
    code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED', details:{field:'issue_outcomes.issue-1.issue_ids'},
  });
  assert.throws(() => validateVerifierDecisions(current, []), {
    code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED', details:{field:'issue_outcomes'},
  });
});

test('轻微意见首次登记须给出位置、责任方及影响，局部新发现须声明轮内 ID', () => {
  const minor = {severity:'minor', kind:'figure-label', detail:'漏记无显著差异的标签。',
    evidence_location:'第 16 页，图 8G', repair_owner:'writer', impact:'读者会误判哪些株号达到显著性。'};
  validateVerifierDecisions({issues:[minor]});
  for (const field of ['evidence_location', 'repair_owner', 'impact']) {
    assert.throws(() => validateVerifierDecisions({issues:[{...minor, [field]:undefined}]}), {
      code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED', details:{field:`issues.0.${field}`},
    });
  }
  const prior = [{review_receipt_fingerprint:'receipt-r1', issue_id:'issue-1', severity:'material'}];
  const local = {issues:[minor], issue_outcomes:[{
    review_receipt_fingerprint:'receipt-r1', issue_id:'issue-1', status:'resolved', issue_ids:[],
    evidence_location:'第 17 页，图注', finding:'分母已修正。',
  }]};
  assert.throws(() => validateVerifierDecisions(local, prior), {
    code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED', details:{field:'issue_outcomes.issue_ids'},
  });
  validateVerifierDecisions({...local, new_issue_ids:['issue-1']}, prior);
});

test('1.2 同一意见的面板与正文要求分别绑定，旧轮同号及越界落点不能代替修复声明', () => {
  const issue = {severity:'material',kind:'comparison',detail:'Check two comparisons and their presentation.',
    repair_owner:'writer',evidence_location:'Figure 1',completion_condition:'Match the comparison in each panel.',
    repair_scope:{status:'located',section_ids:['results'],knowledge_ids:[],visual_ids:['fig-one'],
      chart_panels:[{visual_id:'fig-one',panel:'A'},{visual_id:'fig-one',panel:'B'}],editor_fields:[]},
    repair_requirements:[
      {requirement_id:'panel-a',repair_owner:'writer',target:{kind:'visual',id:'fig-one',panel:'A'},completion_condition:'Match panel A.'},
      {requirement_id:'panel-b',repair_owner:'writer',target:{kind:'visual',id:'fig-one',panel:'B'},completion_condition:'Match panel B.'},
      {requirement_id:'overview',repair_owner:'editor',target:{kind:'section',id:'results'},completion_condition:'Update the linked overview.'},
    ]};
  const refs = reviewIssueReferences({issues:[issue]},'receipt-2',2,{withRequirements:true});
  assert.deepEqual(materialRepairOwners(issue).map(row=>[row.repair_owner,row.repair_scope.section_ids,row.repair_scope.visual_ids]),
    [['writer',[],['fig-one']],['editor',['results'],[]]]);
  const requirements = repairRequirementsForRole(refs,{role:'english-writer',language:'en',revisionLanguage:'en'});
  const declarations = requirements.map(row=>({review_receipt_fingerprint:row.review_receipt_fingerprint,
    issue_id:row.issue_id,requirement_id:row.requirement_id,status:'addressed',
    before_location:row.locator_prefix,after_location:row.locator_prefix+'#first-comparison',evidence_location:'Figure 1'}));
  assert.equal(declarations.length,2);
  validateRepairDeclarations({requirements,declarations,changed:()=>true});
  for (const [replacement,code] of [
    [declarations.slice(0,1),'READING_REPAIR_DECLARATIONS_REQUIRED'],
    [[{...declarations[0],review_receipt_fingerprint:'receipt-1'},declarations[1]],'READING_REPAIR_DECLARATION_SCOPE_INVALID'],
    [[{...declarations[0],after_location:'visual:fig-other#A#en'},declarations[1]],'READING_REPAIR_DECLARATION_SCOPE_INVALID'],
    [[{...declarations[0],evidence_location:'Unassigned appendix'},declarations[1]],'READING_REPAIR_DECLARATION_EVIDENCE_INVALID'],
  ]) assert.throws(()=>validateRepairDeclarations({requirements,declarations:replacement}),{code});
  assert.throws(()=>validateRepairDeclarations({requirements,declarations,changed:target=>target.panel==='A'}),
    {code:'READING_REPAIR_DECLARATION_TARGET_UNCHANGED'});
  const decision = {review_receipt_fingerprint:'receipt-2',issue_id:'issue-1',status:'resolved',issue_ids:[],
    evidence_location:'Figure 1',finding:'Compared the rendered paper and the cited panels.',
    requirement_outcomes:refs[0].requirements.map(row=>({requirement_id:row.requirement_id,status:'resolved',
      evidence_location:'Figure 1',finding:row.completion_condition}))};
  validateVerifierDecisions({issues:[],issue_outcomes:[decision]},refs,{withRequirements:true,localTargets:[]});
  decision.requirement_outcomes[1].status='unresolved';
  assert.throws(()=>validateVerifierDecisions({issues:[],issue_outcomes:[decision]},refs,{withRequirements:true,localTargets:[]}),
    {code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED',details:{field:'issue_outcomes.issue-1.requirement_outcomes'}});
});

test('1.2 两处非连续改动分别保留相邻上下文，纯插入和纯删除保留稳定行位', () => {
  const before = ['## Old heading','left unchanged','old value','context','untouched','another context','removed','closing'].join('\n');
  const after = ['## New heading','left unchanged','new value','context','untouched','another context','closing','inserted'].join('\n');
  const hunks = reviewTextHunks(before,after);
  assert.deepEqual(hunks.map(row=>[row.before_line,row.after_line,row.before_lines,row.after_lines]), [
    [1,1,1,1],[3,3,1,1],[7,7,1,0],[9,8,0,1],
  ]);
  assert.match(hunks[1].before,/left unchanged\nold value\ncontext/);
  assert.match(hunks[1].after,/left unchanged\nnew value\ncontext/);
});

test('1.2 独立审查须为每个明确指定的图表面板登记修复子项', () => {
  const panels = [{visual_id:'fig-one',panel:'A'},{visual_id:'fig-one',panel:'B'}];
  const panelA = {requirement_id:'panel-a',repair_owner:'writer',target:{kind:'visual',id:'fig-one',panel:'A'},
    completion_condition:'Correct the reported value in panel A.'};
  const panelB = {requirement_id:'panel-b',repair_owner:'writer',target:{kind:'visual',id:'fig-one',panel:'B'},
    completion_condition:'Correct the reported value in panel B.'};
  const overview = {requirement_id:'overview',repair_owner:'editor',target:{kind:'section',id:'results'},
    completion_condition:'Update the linked overview.'};
  const issue = {severity:'material',kind:'comparison',detail:'Correct the two comparisons and the linked overview.',
    repair_owner:'writer',evidence_location:'Figure 1',completion_condition:'Correct both panels and the overview.',
    repair_scope:{status:'located',section_ids:['results'],knowledge_ids:[],visual_ids:['fig-one'],
      chart_panels:panels,editor_fields:[]}};
  function validate(current, withRequirements = true) {
    return validateVerifierDecisions({issues:[current]}, [], {withRequirements});
  }
  for (const requirements of [[panelA, overview], [panelA, {...panelA,requirement_id:'second-wording-a'}, overview]]) {
    const incomplete = {...issue,repair_requirements:requirements};
    assert.throws(()=>validate(incomplete), {code:'READING_REVIEW_REPAIR_REQUIREMENT_INVALID',
      details:{field:'issues.0.repair_requirements',missing_panels:[panels[1]]}});
    validate(incomplete, false);
  }
  validate({...issue,repair_requirements:[panelA,panelB,overview]});
  validate(issue);
  assert.deepEqual(reviewIssueReferences({issues:[issue]}, 'receipt-1', 1, {withRequirements:true})[0].requirements
    .filter(row=>row.target.kind==='visual').map(row=>row.target.panel), ['A','B']);
  validate({...issue,
    repair_scope:{...issue.repair_scope,chart_panels:[{visual_id:'fig-one',panel:null}]},
    repair_requirements:[{...panelA,target:{kind:'visual',id:'fig-one'}},overview]});
});

const strictReview = {withRequirements:true,strictRequirements:true};
const outcomeSource = 'Main paper, physical page 5, panel A';
const scopedIssue = (properties = {}) => ({
  severity:'material', kind:'comparison', repair_owner:'writer',
  detail:'The source comparison is inconsistent with the displayed result.',
  original_observation:'The text names the active group as reference.',
  supported_meaning:'The legend names the untreated group as reference.',
  evidence_location:outcomeSource, completion_condition:'Report the untreated reference consistently.',
  repair_scope:{status:'located',section_ids:['findings'],knowledge_ids:[],visual_ids:[],editor_fields:[]},
  ...properties,
});
const need = (id,kind,target,language,completion_condition,repair_owner='writer',panel) => ({
  requirement_id:id, repair_owner, target:{kind,id:target,...(panel ? {panel} : {}),...(language ? {language} : {})}, completion_condition,
});

test('1.3 rejects a material issue with a missing second language, wrong owner or copied target criterion', () => {
  const scope = scopedIssue().repair_scope;
  const issue = scopedIssue({repair_scope:{...scope,section_ids:['intro','findings'],editor_fields:['map']}});
  const explicit = [
    need('intro-en','section','intro','en','Describe the comparison before the numeric result.'),
    need('intro-zh','section','intro','zh-CN','在数字出现前交代比较条件。'),
    need('findings-en','section','findings','en','Set untreated as the reference group.'),
    need('findings-zh','section','findings','zh-CN','以未处理组为参照组。'),
    need('canvas-en','editor-field','map','en','Preserve all dose intervals in the decision card.','editor'),
    need('canvas-zh','editor-field','map','zh-CN','判断卡保留全部剂量区间。','editor'),
  ];
  const validate = row => validateVerifierDecisions({issues:[row]},[],strictReview);
  assert.throws(()=>validate(issue),error=>error.details.findings.some(row=>row.reason==='explicit_targets_required'));
  const bad = structuredClone(explicit);
  bad.splice(3,1);
  bad[1].completion_condition=bad[2].completion_condition=issue.completion_condition;
  bad[4].repair_owner='writer';
  assert.throws(()=>validate({...issue, repair_requirements:bad}),error=> {
    const findings = error.details.findings;
    return findings.some(row=>row.reason==='missing_language' && row.target==='section:findings#zh-CN')
      && findings.some(row=>row.reason==='cannot_modify_target')
      && findings.some(row=>row.reason==='copied_condition');
  });
  validate({...issue,repair_requirements:explicit});
  const references = reviewIssueReferences({issues:[{...issue,repair_requirements:explicit}]},'original-review',1,strictReview);
  const forRole = (role,language) => repairRequirementsForRole(references,{role,language,revisionLanguage:'en'}).map(row=>row.requirement_id);
  assert.deepEqual(forRole('english-writer','en'),['intro-en','findings-en']);
  assert.deepEqual(forRole('translation','zh-CN'),['intro-zh','findings-zh']);
  assert.deepEqual(forRole('reading-editor'),['canvas-en','canvas-zh']);
});

test('1.3 generates a unique single-language requirement and preserves scientific and manuscript ownership', () => {
  const unique = scopedIssue({affected_languages:['zh-CN']});
  validateVerifierDecisions({issues:[unique]},[],strictReview);
  assert.deepEqual(reviewIssueReferences({issues:[unique]},'r',1,strictReview)[0].requirements,[
    need('requirement-1','section','findings','zh-CN',unique.completion_condition),
  ]);
  const issue = scopedIssue({repair_owner:'science', scientific_gap:{id:'measurement-gap'}, repair_scope:{
    ...unique.repair_scope,visual_ids:['fig-2'],chart_panels:[{visual_id:'fig-2',panel:'i'}]},
    repair_requirements:[
      need('gap','gap','measurement-gap',undefined,'Confirm the measured signal from the physical page.','science'),
      need('panel-i','visual','fig-2',undefined,'Confirm the plot label and knowledge target in panel i.','science','i'),
      need('source','section','findings','en','Write the measurement scale next to its comparison.'),
      need('translation','section','findings','zh-CN','在对应比较旁写清测量单位。'),
    ],
  });
  validateVerifierDecisions({issues:[issue]},[],strictReview);
  const grouped = materialRepairOwners(issue,strictReview);
  assert.deepEqual(grouped.map(row=>[row.repair_owner,row.repair_scope.section_ids,row.repair_scope.visual_ids]),
    [['science',[],['fig-2']],['writer',['findings'],[]]]);
  const [reference] = reviewIssueReferences({issues:[issue]},'r',1,strictReview);
  const options = {role:'results',gapIds:['measurement-gap']};
  assert.deepEqual(repairRequirementsForRole([reference],options).map(row=>row.locator_prefix),['gap:measurement-gap','visual:fig-2#i']);
  assert.deepEqual(repairRequirementsForRole([reference],{...options,gapIds:['other']}),[]);
});

test('1.3 keeps a partially corrected issue open and distinguishes new errors from unavailable evidence', () => {
  const issue = scopedIssue({repair_requirements:[
    need('findings-en','section','findings','en','Use the untreated group as reference.'),
    need('findings-zh','section','findings','zh-CN','明确以未处理组为参照。'),
  ]});
  const refs = reviewIssueReferences({issues:[issue]},'first-review',1,strictReview);
  const stillOpen = {...issue,affected_languages:['zh-CN'],repair_requirements:undefined};
  const added = scopedIssue({kind:'denominator',detail:'The revision states that follow-up loss explains the difference.',
    original_observation:'The difference is attributed to follow-up loss.',
    supported_meaning:'The paper reports the two denominators without explaining the difference.',
    affected_languages:['en'],repair_requirements:undefined,changed_target_ids:['section:findings#en'],
    change_impact:'The denominator explanation was introduced by the same revised paragraph.'});
  const part = (requirement_id,status,finding,reason) => ({requirement_id,status,evidence_location:outcomeSource,finding,...(reason ? {reason} : {})});
  const entry = {
    review_receipt_fingerprint:'first-review',issue_id:'issue-1',status:'unresolved',issue_ids:['issue-1'],
    evidence_location:outcomeSource,finding:'The English paragraph is corrected. The registered view is missing the Chinese paragraph.',
    requirement_outcomes:[part('findings-en','resolved','The revised paragraph names the untreated group.'),
      part('findings-zh','unresolved','The revised Chinese file could not be read.','missing_evidence')],
  };
  const result = {issues:[stillOpen,added],new_issue_ids:['issue-2'],issue_outcomes:[entry]};
  const local = {...strictReview,localTargets:['section:findings#en']};
  validateVerifierDecisions(result,refs,local);
  assert.deepEqual(summarizeReviewRequirements(result,refs),{
    resolved_original:0,partially_resolved_original:1,pending_original:0,insufficient_evidence_requirements:1,new_material:1,
  });
  const changed = structuredClone(result);
  changed.issue_outcomes[0].status='resolved';
  changed.issue_outcomes[0].issue_ids=[];
  assert.throws(()=>validateVerifierDecisions(changed,refs,local),{code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED'});
  delete entry.requirement_outcomes[1].reason;
  assert.throws(()=>validateVerifierDecisions(result,refs,local),{
    code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED',details:{field:'issue_outcomes.issue-1.requirement_outcomes.findings-zh.reason'},
  });
  entry.requirement_outcomes[1].reason='missing_evidence';
  assert.throws(()=>validateVerifierDecisions(result,refs,{...local,localTargets:['section:methods#en']}),{
    code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED',details:{field:'issues.1.changed_target_ids'},
  });
});

const fixtureTargets = {
  section:'section_ids', knowledge:'knowledge_ids',visual:'visual_ids','editor-field':'editor_fields',
};
const reviewCases = [
  ['组合方法', 'The technique within the combined procedure already has a separate definition.', [
    ['knowledge','combined-procedure','Retain only the procedure that has independent teaching value.'],
    ['section','protocol','Keep the combined procedure in the paper and link each component separately.'],
  ]],
  ['跨目录复用', 'The synthetic registry contains one method identity for the displayed plot.', [
    ['knowledge','result-plot','Use the registered method identity in the knowledge definition.'],
    ['editor-field','map','Point the plot card at the same registered method identity.','editor'],
  ]],
  ['样本特异条件', 'The paper places the specimen-specific application under the generic method.', [
    ['knowledge','conditional-procedure','Distinguish the paper-specific application from the generic definition.'],
    ['section','method-application','Preserve the specimen-specific conditions in the method application.'],
  ]],
  ['分母与偏倚', 'The source does not explain the count discrepancy and reports a distinct bias check.', [
    ['section','cohort','State the reported counts and leave the reason for their difference open.'],
    ['section','limitations','Preserve the authors’ qualifier about the direction of bias.'],
  ]],
  ['参照组与曲线转折', 'The legend fixes the reference group and the fitted curve changes direction once.', [
    ['section','curve-results','Use placebo as reference and retain both directions of the curve.'],
    ['visual','figure-1','Preserve the reference group in the figure reading note.','editor','b'],
    ['editor-field','map','Preserve the curve turning point in the decision card.','editor'],
  ]],
  ['相邻面板', 'The synthetic panel measures calibrated counts. The adjacent panel uses a ratio.', [
    ['visual','figure-2','Associate panel i with the calibrated count definition.','science','i'],
    ['section','measurements','Name the scale in the findings and preserve the ratio in panel j.'],
  ]],
  ['补充摘录', 'Two authorized excerpts support different parts of the same conclusion.', [
    ['section','design','Retain the randomized comparison from the methods excerpt.'],
    ['section','results','Apply the subgroup limitation from the original result.'],
  ]],
  ['堆叠图分母', 'The synthetic registry has an existing definition for proportions of a whole.', [
    ['knowledge','stacked-bars','Use the existing proportion plot definition.'],
    ['section','figure-application','Explain the denominator used for each bar in this paper.'],
  ]],
];

for (const [name,supported_meaning,objects] of reviewCases) test(`1.3 ${name} 的合成审阅案例发现遗漏并保留正确对照`, () => {
  const scope = {...scopedIssue().repair_scope,section_ids:[],chart_panels:[]};
  const requirements = objects.flatMap(([kind,id,criterion,owner='writer',panel],index)=>{
    scope[fixtureTargets[kind]].push(id);
    if (kind==='visual') scope.chart_panels.push({visual_id:id,panel});
    const targetLanguages = owner==='science' ? [undefined] : ['en','zh-CN'];
    return targetLanguages.map(language=>need(`object-${index}-${language ?? 'source'}`,kind,id,language,criterion,owner,panel));
  });
  if (!scope.chart_panels.length) delete scope.chart_panels;
  const scientific = requirements.some(row=>row.repair_owner==='science');
  if (scientific) requirements.splice(1,0,
    need('original-page','gap','measurement-gap',undefined,'Verify both axes from the registered original page.','science'));
  const issue = scopedIssue({supported_meaning,repair_scope:scope,repair_owner:requirements[0].repair_owner,
    ...(scientific ? {scientific_gap:{id:'measurement-gap'}} : {}),
    repair_requirements:requirements});
  validateVerifierDecisions({issues:[issue]},[],strictReview);
  const missing = requirements.at(-1);
  const incomplete = {...issue,repair_requirements:requirements.slice(0,-1)};
  validateVerifierDecisions({issues:[incomplete]},[],{withRequirements:true});
  assert.throws(()=>validateVerifierDecisions({issues:[incomplete]},[],strictReview),error=>
    error.details.findings.some(row=>row.reason==='missing_language' && row.target===`${missing.target.kind}:${missing.target.id}#zh-CN`));
  const refs = reviewIssueReferences({issues:[issue]},'original-receipt',1,strictReview);
  const planned = repairRequirementsForRole(refs,{role:'translation',language:'zh-CN',revisionLanguage:'en'});
  assert.deepEqual(planned.map(row=>row.requirement_id),requirements.filter(row=>row.repair_owner==='writer'
    && row.target.language==='zh-CN').map(row=>row.requirement_id));
  if (scientific) assert.equal(repairRequirementsForRole(refs,{role:'results',gapIds:['measurement-gap']}).length,2);
  const outcome = {review_receipt_fingerprint:'original-receipt',issue_id:'issue-1',status:'resolved',issue_ids:[],
    evidence_location:outcomeSource,finding:'All final surfaces agree with the indicated evidence.',
    requirement_outcomes:requirements.map(row=>({requirement_id:row.requirement_id,status:'resolved',
      evidence_location:outcomeSource,finding:row.completion_condition}))};
  validateVerifierDecisions({issues:[],issue_outcomes:[outcome]},refs,strictReview);
  outcome.requirement_outcomes.pop();
  assert.throws(()=>validateVerifierDecisions({issues:[],issue_outcomes:[outcome]},refs,strictReview),
    {code:'READING_REVIEW_ISSUE_EVIDENCE_REQUIRED',details:{field:'issue_outcomes.issue-1.requirement_outcomes'}});
});
