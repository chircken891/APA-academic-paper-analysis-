import assert from 'node:assert/strict';
import test from 'node:test';
import { renderedSectionChanges, reviewIssueReferences, validateVerifierDecisions, repairRequirementsForRole,
  materialRepairOwners, validateRepairDeclarations, reviewTextHunks } from '../../scripts/v3/reading-review-lineage.mjs';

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
