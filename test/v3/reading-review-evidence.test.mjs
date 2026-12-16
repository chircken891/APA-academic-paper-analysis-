import test from 'node:test';
import assert from 'node:assert/strict';
import { bindReviewEvidence, checkReviewEvidence, panelChecklist, reviewPageGranted } from '../../scripts/v3/reading-review-evidence.mjs';
import { deriveConfiguredMaxCalls } from '../../scripts/v3/configured-reading.mjs';

const panelKeys=panel=>panel ? panel.split(',') : [null];
const paths=['Wiki/methods/abundance.md','Wiki/methods/amplification.md'];
const entries=paths.map((candidate_path,index)=>({knowledge_id:'method-'+index,candidate_path}));
const chart=(panel='i')=>({panel,knowledge_id:'method-0'});
const text='## 中文\n\n归一化后的稳态丰度。\n\n## English\n\nNormalized steady-state abundance.';
const build=({links=['abundance'],charts=[chart()],definition=text,changes=[]}={})=>{
  const notes=['en','zh-CN'].map(language=>({
    language,id:'note-'+language,path:'Wiki/sources/paper.'+language+'.md',
    text:'**Figure 2** · page 4 ^rf-visual-fig2\n\n**Chart type**: '+links.map(link=>
      '[Abundance](../methods/'+link+'.md#'+(language==='en'?'English':'中文')+')').join(' · ')+'\n\n![figure](fig.png)',
  }));
  const knowledge=new Map(paths.map((path,i)=>[path,{id:'knowledge-'+i,text:definition}]));
  return panelChecklist({notes,entries,visuals:[{id:'fig2',source_id:'article',page:4,chart_types:charts}],
    knowledge,panelKeys,changes,refs:[],local:false});
};

test('first review keys survive relinking, missing links, bilingual definition changes and follow-up',()=>{
  const good=build(), wrong=build({links:['amplification']}), missing=build({links:[]});
  assert.equal(good.length,2);
  assert.ok(good.every(row=>row.link_status==='linked' && !row.changes.length && row.slot===0));
  assert.equal(new Set(good.map(row=>row.id)).size,2);
  assert.equal(wrong[0].id,good[0].id);
  assert.equal(wrong[0].expected_path,paths[0]);
  assert.equal(wrong[0].actual_path,paths[1]);
  assert.equal(wrong[0].link_status,'wrong-target');
  assert.equal(missing[0].link_status,'missing-link');
  const partial=build({definition:'## 中文\n\n归一化后的稳态丰度。'});
  assert.deepEqual(partial.map(row=>row.link_status),['missing-explanation','linked']);
  const fixed=build({definition:text+' Counts are scaled before the log transformation.',
    changes:[{gap_id:'measurement',visual_id:'fig2',panel:'i',action:'retain'}]});
  assert.equal(good[0].id,fixed[0].id);
  assert.notEqual(good[0].definition_sha256,fixed[0].definition_sha256);
  assert.deepEqual(fixed[0].changes,[{gap_id:'measurement',action:'retain'}]);
  const combined=build({links:Array(4).fill('abundance'),charts:[chart('i upper,i lower'),chart('i upper'),chart(null),chart('a,b')]});
  assert.equal(combined.length,12);
  assert.equal(new Set(combined.map(row=>row.id)).size,12);
  assert.equal(combined.filter(row=>row.panel===null).length,2);
  assert.equal(combined.filter(row=>row.slot===1).length,2);
});

test('panel decisions bind the registered source, slot, language, and explanation independently',()=>{
  const item=build()[0];
  const file={sha256:'bound'};
  const payload={review_checklist:[item],review_materials:[{id:item.material_id,kind:'note',content_ref:file},
    {id:item.definition_id,kind:'knowledge',content_ref:file}],review_sources:[{material_id:'pdf',source_id:'article',pages:[4]}]};
  const context={evidence_index:{[item.material_id]:{},[item.definition_id]:{languages:['en','zh-CN']}}};
  const receipt={coverage:[{id:item.id,status:'checked',finding:{statement:'The graph shows abundance.',supported_meaning:'It measures steady-state RNA.',
    comparison:'Each construct has its own control.',unit:'Relative abundance',reference:'Vehicle',measurement:'RNA expression',transformation:'log2(1+x)'},
    evidence_refs:[{material_id:item.material_id,locator:{kind:'panel',visual_id:'fig2',panel:'i',slot:0,language:'en'}},
      {material_id:item.definition_id,locator:{kind:'definition',language:'en'}},
      {material_id:'pdf',source_id:'article',locator:{kind:'pdf-page',page:4}}]}]};
  const check=draft=>checkReviewEvidence(draft,payload,context);
  assert.deepEqual(check(receipt),[]);
  for (const [index,key,value] of [[0,'slot',1],[0,'panel','g'],[0,'visual_id','fig5'],[1,'language','zh-CN'],[2,'page',9]]) {
    const draft=structuredClone(receipt);
    draft.coverage[0].evidence_refs[index].locator[key]=value;
    assert.ok(check(draft).some(row=>row.field==='coverage.0.evidence_refs.'+index+'.locator'));
  }
  for (const status of ['wrong-target','missing-link','missing-explanation']) {
    item.link_status=status;
    assert.ok(check(receipt).some(row=>row.reason==='unresolved-panel'));
  }
  item.link_status='linked';
  item.changes=[{action:'unresolved',gap_id:'measurement'}];
  assert.ok(check(receipt).some(row=>row.reason==='unresolved-panel'));
  item.changes=[];
  const blind=structuredClone(receipt);
  blind.coverage[0].finding.comparison='All constructs differ significantly from one another.';
  assert.deepEqual(check(blind),[],'Interpretation requires independent scientific judgment.');
});

test('parser blocks bind a zero-based index to a physical page and never extend a local grant',()=>{
  const source={id:'article',path:'article.pdf',sha256:'bound'};
  const payload={review_scope:'local',review_source_refs:[{source_id:'article',locator:{kind:'pdf-page',page:4}}],
    review_checklist:[{id:'result-modules',kind:'science'}],review_materials:[
      {id:'parser-article',kind:'parser',content_ref:{sha256:'parser'}},
      {id:'accepted-results',kind:'results',content_ref:{sha256:'result'}},
      {id:'accepted-enrichment',kind:'results',content_ref:{sha256:'later'}}],chart_link_reviews:[],knowledge_review_entries:[]};
  const context={presentation:{},sources:[source]};
  bindReviewEvidence({payload,context,seed:'assigned',scope:{},panelKeys,entries:[],
    read:ref=>ref.sha256==='parser' ? '[{"page_idx":3},{"page_idx":7}]' : '{"result_modules":[{"id":"cohort"}]}'});
  const [parser,science]=payload.review_materials;
  assert.equal(payload.review_checklist[0].material_id,science.id);
  assert.equal(reviewPageGranted(payload.review_sources[0],null),false);
  const receipt={coverage:[{id:'result-modules',status:'checked',finding:{statement:'The result is reported.',supported_meaning:'It concerns group A.',comparison:'A versus B.'},
    evidence_refs:[{material_id:science.id,locator:{kind:'module',id:'result-modules',item_id:'cohort'}},
      {material_id:parser.id,source_id:'article',locator:{kind:'parser-block',index:0,page:4}}]}]};
  assert.deepEqual(checkReviewEvidence(receipt,payload,context),[]);
  assert.equal(reviewPageGranted(payload.review_sources[0],{source_id:'article',locator:{kind:'pdf-page',page:8}}),false);
  receipt.coverage[0].evidence_refs[1].locator.index=1;
  assert.ok(checkReviewEvidence(receipt,payload,context).some(row=>row.reason==='unassigned-page'));
});

test('six scientific executions and four required reading tasks are reserved before dispatch',()=>{
  assert.equal(deriveConfiguredMaxCalls({maxTotalCalls:10,presentationMode:'reading-editor'}),4);
  assert.throws(()=>deriveConfiguredMaxCalls({maxTotalCalls:9,presentationMode:'reading-editor'}),/APA_CONFIGURED_CALL_BUDGET_INVALID/);
});
