import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createPhase22Fixture } from './helpers/phase22-fixtures.mjs';
import { createPhase22ContractValidator } from '../../scripts/v3/phase22-contract-loader.mjs';
import { consumePhase21Handoff, getReadingBasisContent } from '../../scripts/v3/phase22-input.mjs';
import { createOwnedArtifactBroker } from '../../scripts/v3/owned-artifact-store.mjs';
import { freezeRenderContext, PHASE22_REGIONS } from '../../scripts/v3/phase22-render-context.mjs';
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
async function contextFixture(t, options = {}) {
  const f = await createPhase22Fixture({ t, presentation:options.presentation, conflicts:options.conflicts??[], mutateScientificInput: sci => { sci.scientific_details.explanations[0].full_term = 'Independent evaluation'; options.mutateScientificInput?.(sci); } });
  const validator = await createPhase22ContractValidator(), admitted = await consumePhase21Handoff({ ...f, phase22Validator:validator });
  assert.equal(admitted.ok,true,JSON.stringify(admitted));
  const basis = admitted.basis, data = getReadingBasisContent(basis), explanation = data.scientific_details.explanations[0];
  const entities = [{ entity_id:'method_independent_evaluation',entity_type:'method',canonical_key:'method:independent-evaluation:synthetic:v1',
    display_ordinal:1,labels:{en:'Independent evaluation','zh-CN':'独立评估'},aliases:{en:['IE'],'zh-CN':['独立评估']},
    definition_unit_refs:[explanation.explanation_id],source_refs:[...explanation.source_block_ids],
    scope:data.core.units[0].conclusion_boundary.allowed,limitations:[explanation.interpretation_boundary] }];
  const terms = [{ term_id:'term_independent_evaluation',canonical_node_id:entities[0].entity_id,en_full_form:'Independent evaluation',zh_full_form:'独立评估',
    abbreviation:'IE',aliases:{en:['IEs'],'zh-CN':['独立评估']},sense:'evaluation on held-out data',domain:'synthetic methods',version:'1',
    definition_unit_refs:[explanation.explanation_id],source_refs:[...explanation.source_block_ids],
    translation:{status:'approved',reason:'Integrator reviewed this translation against the frozen explanation.',source_refs:[...explanation.source_block_ids]},
    disambiguation_note:'' }];
  if(options.mutate)await options.mutate({terms,entities,basis,data,f});
  const payload={schema_version:'phase22-integrator-context-input-1.0',basis_fingerprint:basis.basis_fingerprint,ledger_version:options.version??'terms-1',term_candidates:terms,entity_mappings:entities};
  const bytes=Buffer.from(JSON.stringify(payload)),role=options.role??'integration',actor=options.actor??'integrator';
  const runId=basis.identity.run_id,artifactId='phase22-context-input',path='context/input.json',revision='ctx-r1';
  const broker=createOwnedArtifactBroker({control_actor_id:'context-controller',artifact_root:f.artifactRoot,
    authorized_bindings:[{run_id:runId,actor_id:actor,role,artifact_path:path,revision}],
    run_controls:[{run_id:runId,phase22_context_binding:{basis_fingerprint:basis.basis_fingerprint,payload_sha256:digest(bytes),artifact_id:artifactId,owner_actor_id:'integrator',role:'integration',path,revision}}]});
  await broker.artifactStore.commitOwnedArtifact({artifactRoot:f.artifactRoot,dispatchContext:broker.dispatchContext,
    capability:broker.issueCapability({runId,actorId:actor,role,artifactPath:path,revision}),expectedRevision:revision,artifact:{artifact_id:artifactId,content:bytes}});
  const integratorReceipt={artifactRoot:f.artifactRoot,dispatchContext:broker.dispatchContext,runId,artifactId};
  const args={basis,termCandidates:terms,entityMappings:entities,integratorReceipt,validator};
  return {...f,...args,data,terms,entities,args,freeze:()=>freezeRenderContext(args)};
}

import { createLanguageRequests, acceptLanguageResult, recordPhase22RuntimeEvent, getPhase22LanguageContract, snapshotPhase22Runtime } from '../../scripts/v3/phase22-language.mjs';
const chineseDuties = [
 '该合成方法示例的研究定位有明确边界。','合成方法仅有其所陈述的有限结果。','合成研究问题比较一个组件与基线。',
 '合成背景说明受所给来源限制。','所述基线构成该合成示例的局限。','合成组件应与其实现组合区分。','合成方法连接输入、组件与输出。',
 '合成组件具有所述用途和比较对象。','材料未提供必要公式；应明确这一点，不编造公式。','合成比较检验所述主张。',
 '合成结果明确限定了不能作出的更强解释。','合成来源没有提出范围更广的局限结论。','此合成对照不能证明普遍优越性。',
 '合成洞见仍只是候选。','合成关联不等于外部验证。','合成后续研究仍只是可检验的假说。'
];
async function languageFixture(t,options={}) {
 const f=await contextFixture(t,options.contextOptions),cr=f.freeze();assert.equal(cr.ok,true,JSON.stringify(cr));
 const context=cr.context,contracts=getPhase22LanguageContract(),runId=f.basis.identity.run_id;
 const tasks=Object.fromEntries([['en','english-writer'],['zh-CN','chinese-writer'],['verifier','bilingual-verifier']].map(([language,role])=>[language,{
   task_id:'task-'+language,task_name:'p22_'+language.replace('-','_').toLowerCase(),owner_actor_id:role,role,revision:'view-r1',
   artifact_id:'artifact-'+language,artifact_path:'owned/'+language+'.json',native_path:'native/'+language+'.json',
   revision_artifact_id:'revision-'+language,revision_artifact_path:'owned/'+language+'-revision.json',revision_native_path:'native/'+language+'-revision.json'
 }]));
 const binding={controller_actor_id:'language-controller',evidence_mode:'synthetic',authorization_id:'synthetic-only-authorization',
  basis_fingerprint:f.basis.basis_fingerprint,context_fingerprint:context.context_fingerprint,requested_model:'gpt-6.1-sol',requested_reasoning:'medium',
  deadline:'2099-01-01T00:00:00.000Z',max_calls:3,configuration_fingerprint:'sha256:'+'a'.repeat(64),
  template_fingerprint:contracts.template_fingerprint,tool_fingerprint:contracts.tool_fingerprint,task_bindings:tasks,
  ...(options.binding??{})};
 const allTasks=[...Object.values(binding.task_bindings),...(binding.revision_bindings??[]).map(x=>x.task)];
 const ownedBindings=allTasks.flatMap(x=>(x.role==='bilingual-verifier'?[x.artifact_path]:[x.artifact_path,x.revision_artifact_path]).map(artifact_path=>({run_id:runId,actor_id:x.owner_actor_id,role:x.role,artifact_path,revision:x.revision})));
 const broker=createOwnedArtifactBroker({control_actor_id:binding.controller_actor_id,artifact_root:f.artifactRoot,authorized_bindings:ownedBindings,
  run_controls:[{run_id:runId,phase22_language_binding:binding}]});
 const runControl={artifactRoot:f.artifactRoot,inputArtifactRoot:f.artifactRoot,dispatchContext:broker.dispatchContext,runId,validator:f.validator,available_slots:options.slots??3,resources_available:true};
 const created=createLanguageRequests({basis:f.basis,context,runControl});assert.equal(created.ok,true,JSON.stringify(created));
 const emit=event=>recordPhase22RuntimeEvent({controller:created.controller,event});
 const start=request=>{
  const callId='call-'+request.task_id;
  assert.equal(emit({type:'response_item',synthetic_only:true,payload:{type:'function_call',name:'collaboration.spawn_agent',call_id:callId,arguments:JSON.stringify(request.native_call.arguments)}}).ok,true);
  assert.equal(emit({type:'response_item',synthetic_only:true,payload:{type:'function_call_output',call_id:callId,output:JSON.stringify({task_name:'/root/'+request.native_call.arguments.task_name})}}).ok,true);
  return callId;
 };
 const commit=async(request,result,{wrongRole=false,skipComplete=false}={})=>{
  const task=allTasks.find(x=>x.task_id===request.task_id),isRevision=result.schema_version==='phase22-revision-request-1.0';
  const artifactId=isRevision?task.revision_artifact_id:task.artifact_id,path=isRevision?task.revision_artifact_path:task.artifact_path,nativePath=isRevision?task.revision_native_path:task.native_path;
  const bytes=Buffer.from(JSON.stringify(result));await mkdir(join(f.artifactRoot,'native'),{recursive:true});await writeFile(join(f.artifactRoot,nativePath),bytes);
  const role=task.role,actorId=task.owner_actor_id;
  await broker.artifactStore.commitOwnedArtifact({artifactRoot:f.artifactRoot,dispatchContext:broker.dispatchContext,
   capability:broker.issueCapability({runId,actorId,role,artifactPath:path,revision:task.revision}),expectedRevision:task.revision,artifact:{artifact_id:artifactId,content:bytes}});
  if(!skipComplete)assert.equal(emit({type:'event_msg',synthetic_only:true,payload:{type:'phase22_host_completion',observed_from:'collaboration.final_answer',host_task_name:'/root/'+request.native_call.arguments.task_name,
   return_id:'return-'+request.task_id,raw_return:'Synthetic fixture final message; actual owned bytes decide acceptance.'}}).ok,true);
  return {artifactRoot:f.artifactRoot,dispatchContext:broker.dispatchContext,runId,artifactId,task_id:wrongRole?'another-task':request.task_id,
   call_id:'call-'+request.task_id,return_id:'return-'+request.task_id};
 };
 return {...f,context,tasks,binding,broker,runControl,created,emit,start,commit,requests:created.requests,dependencies:created.dependencies};
}
function makeView(f,request) {
 const language=request.language,science=f.data,details=science.scientific_details;
 const collections=[['records','semantic_unit_id'],['claims','claim_id'],['quantities','quantity_id'],['statements','statement_id'],['explanations','explanation_id'],['research_candidates','candidate_id']];
 const all=new Map(collections.flatMap(([collection,key])=>details[collection].map(row=>[row[key],{collection,row}])));
 const sections=PHASE22_REGIONS.map(section_id=>({section_id,paragraphs:[]}));
 const coverage=[];
 let index=0;
 for(const unit of f.basis.required_semantic_units){
  const {collection,row}=all.get(unit.semantic_unit_id);
  let text=row.finding??row.allowed_conclusion??row.text??row.meaning_plain??row.hypothesis??row.raw_value;
  if(language==='zh-CN'){
   if(collection==='records')text=chineseDuties[Number(row.obligation_id.slice(3))-1];
   if(collection==='claims')text='该合成组件在所述比较条件下与所报告的合成结果相关，不能由此推出普遍的因果优越性。';
   if(collection==='statements')text='作者报告的是一个有明确范围限制的关联。';
   if(collection==='explanations')text='独立评估使用未参与方法调优的数据检验表现；它限定了所报告比较的解释范围，并不证明已排除一切偏倚。';
   if(collection==='research_candidates')text='该候选仍是针对所给来源缺口的可证伪假说，须按原验证方法检验并保留失败条件。';
  }
  const quantity_bindings=[];
  if(collection==='quantities'){
   text=language==='en'?'The synthetic score was '+row.raw_value+' in 100 synthetic evaluations, comparing component and baseline in the synthetic evaluation; uncertainty was not reported.':'合成分数为'+row.raw_value+'，分母为100次合成评估，比较组件与基线，时间为合成评估期；未报告不确定性类型。';
   const fields=['quantity_id','raw_value','unit','denominator','groups','timepoint','analysis_set','uncertainty_type','uncertainty_value','metric_definition','raw_precision'];
   quantity_bindings.push({...Object.fromEntries(fields.map(k=>[k,row[k]])),token:{start:text.indexOf(row.raw_value),end:text.indexOf(row.raw_value)+row.raw_value.length}});
  }
  const span={span_id:'span-'+language+'-'+index,kind:'analysis',text,explain_only:false,semantic_refs:[unit.semantic_unit_id],
   claim_refs:unit.claim_ids,evidence_refs:[],quantity_refs:collection==='quantities'?[row.quantity_id]:[],term_refs:[],applicability_refs:[unit.obligation_id],boundary_refs:unit.boundary_unit_ids,
   quantity_bindings,core_quantity_bindings:[]};
  sections[index%sections.length].paragraphs.push({paragraph_id:'paragraph-'+language+'-'+index,spans:[span]});
  coverage.push({semantic_id:unit.semantic_unit_id,span_ids:[span.span_id],status:row.status==='not_applicable'||row.status==='not_assessable'?row.status:'represented',reason:row.reason??'The frozen source-grounded unit is represented.'});
  index++;
 }
 const unit=science.core.units[0],quantity=unit.quantity[0];
 const coreText=language==='en'?'In this invented experiment, seedlings in group A were 2 cm taller at day 7 than group B. This does not establish general effectiveness.':'在这个虚构实验中，第7天A组幼苗比B组高2 cm；这不能证明一般有效性。';
 const coreSpan={span_id:'span-'+language+'-core',kind:'analysis',text:coreText,explain_only:false,semantic_refs:[],claim_refs:[],evidence_refs:unit.evidence_ids,quantity_refs:[],term_refs:[],applicability_refs:[],boundary_refs:[unit.unit_id],quantity_bindings:[],
  core_quantity_bindings:[{unit_id:unit.unit_id,quantity_index:0,quantity:structuredClone(quantity),population:structuredClone(unit.population),comparison:structuredClone(unit.comparison),conditions:structuredClone(unit.conditions),uncertainty:structuredClone(unit.uncertainty),token:{start:coreText.indexOf('2'),end:coreText.indexOf('2')+1}}]};
 sections[3].paragraphs.push({paragraph_id:'paragraph-'+language+'-core',spans:[coreSpan]});
 const scopeText=language==='en'
  ? 'Source coverage is '+f.basis.source_status.coverage+'; scientific completeness is '+f.basis.scientific_completeness+'. Parser evaluation satisfied: '+f.basis.parser_evaluation_disposition.requirement_satisfied+'. Observable model identity is unknown; independence is '+f.basis.provenance_limits.host_independence+'. Important disagreements: '+f.basis.important_disagreements.map(x=>x.issue+' '+x.conclusion_boundary).join(';')+'.'
  : '来源覆盖为'+f.basis.source_status.coverage+'；科学完整性为'+f.basis.scientific_completeness+'。解析评估要求是否满足：'+f.basis.parser_evaluation_disposition.requirement_satisfied+'。可观察模型身份未知；独立性为'+f.basis.provenance_limits.host_independence+'。重要分歧：'+f.basis.important_disagreements.map(x=>x.issue+' '+x.conclusion_boundary).join('；')+'。';
 sections[11].paragraphs.push({paragraph_id:'paragraph-'+language+'-scope',spans:[{span_id:'span-'+language+'-scope',kind:'analysis',text:scopeText,explain_only:false,semantic_refs:[],claim_refs:[],evidence_refs:[],quantity_refs:[],term_refs:[],applicability_refs:[],
 boundary_refs:['basis:source_status','basis:parser_evaluation_disposition','basis:provenance_limits','basis:important_disagreements'],quantity_bindings:[],core_quantity_bindings:[]}]});
 if(language==='zh-CN')for(const section of sections)section.paragraphs.reverse();
 return {schema_version:'phase22/language-view-1.0',identity:f.basis.identity,language,basis_fingerprint:f.basis.basis_fingerprint,context_fingerprint:f.context.context_fingerprint,
  request_id:request.request_id,revision:request.revision,sections,coverage};
}
async function acceptFixtureView(f,request,view=makeView(f,request)) {
 f.start(request);const receipt=await f.commit(request,view);
 return acceptLanguageResult({request,result:view,receipt,currentDependencies:f.dependencies});
}

import { createParityRequest, assessBilingualParity, listParityTargets, PARITY_DIMENSIONS } from '../../scripts/v3/phase22-parity.mjs';
import { collectLanguageSpans } from '../../scripts/v3/phase22-language-spans.mjs';
async function parityFixture(t,{mutateView,fixtureOptions={}}={}) {
 const f=await languageFixture(t,fixtureOptions),views={},accepted={};
 for(const request of f.requests) {
  const view=makeView(f,request);if(mutateView)await mutateView(view,request.language,f);
  const r=await acceptFixtureView(f,request,view);assert.equal(r.ok,true,JSON.stringify(r));
  views[request.language]=r.view;accepted[request.language]=r;
 }
 const made=createParityRequest({basis:f.basis,context:f.context,views,controller:f.created.controller});assert.equal(made.ok,true,JSON.stringify(made));
 return {...f,views,accepted,verifierRequest:made.request,parityDependencies:made.dependencies};
}
const range=span=>({span_id:span.span_id,start:0,end:span.text.length,text:span.text});
function makeSemanticReview(f) {
 const targets=listParityTargets(f.basis),all=Object.fromEntries(['en','zh-CN'].map(language=>[language,collectLanguageSpans(f.views[language]).map(x=>x.span)]));
 const spansFor=(id,language)=> {
  const view=f.views[language],coverage=view.coverage.find(x=>x.semantic_id===id);
  if(coverage)return coverage.span_ids.map(spanId=>range(all[language].find(x=>x.span_id===spanId)));
  const matches=all[language].filter(x=>x.boundary_refs.includes(id));
  return matches.filter(x=>id.startsWith('unit_')?x.core_quantity_bindings.length:true).map(range);
 };
 const items=targets.flatMap(target=>PARITY_DIMENSIONS.map(dimension=>({semantic_id:target.semantic_id,basis_pointer:target.basis_pointer,basis_summary:target.summary,
  en_spans:spansFor(target.semantic_id,'en'),zh_spans:spansFor(target.semantic_id,'zh-CN'),dimension,verdict:'aligned',
  rationale:'Synthetic fixed-case adjudication: both exact spans preserve the frozen proposition, attribution and stated limits.',
  revision_owner:'none',recheck_scope:[target.semantic_id]})));
 const byId=new Map(targets.map(x=>[x.semantic_id,x.basis_pointer]));
 const reverse_grounding=Object.entries(all).flatMap(([language,spans])=>spans.map(span=>({language,span_id:span.span_id,checked_range:{start:0,end:span.text.length,text:span.text},
  propositions:[{proposition_id:'proposition-'+span.span_id,range:{start:0,end:span.text.length,text:span.text},
    semantic_refs:[...span.semantic_refs,...span.boundary_refs],basis_pointers:[...span.semantic_refs,...span.boundary_refs].map(id=>byId.get(id)).filter(Boolean),
    verdict:span.explain_only?'explanation_only':'grounded',rationale:'Synthetic fixed-case reverse review accounts for every character of this candidate span.',
    revision_owner:'none',recheck_scope:[span.span_id]}]})));
 return {schema_version:'phase22/parity-review-1.0',kind:'semantic_review',request_id:f.verifierRequest.request_id,identity:f.basis.identity,
  basis_fingerprint:f.basis.basis_fingerprint,context_fingerprint:f.context.context_fingerprint,
  view_fingerprints:{en:f.accepted.en.view_fingerprint,'zh-CN':f.accepted['zh-CN'].view_fingerprint},source_exposure:'same_frozen_basis_and_views',
  items,reverse_grounding,limitations:['Synthetic local protocol evidence only; not independent scientific acceptance.']};
}
async function adjudicate(f,review=makeSemanticReview(f),options={}) {
 f.start(f.verifierRequest);const receipt=await f.commit(f.verifierRequest,review);
 if(options.mutateReceipt)options.mutateReceipt(receipt);
 return assessBilingualParity({basis:f.basis,context:f.context,views:f.views,semanticReview:review,receipts:{verifier:{request:f.verifierRequest,receipt}},
  currentDependencies:options.currentDependencies??f.parityDependencies});
}

// These local scaffolds adapt the upstream protocol example into independent brokers.
// They are synthetic evidence, never imported test modules or scientific approval.
import { buildBilingualReview, assertBilingualReviewCurrent } from '../../scripts/v3/phase22-review.mjs';
import { renderBilingualNotes } from '../../scripts/v3/phase22-render.mjs';
import { inspectManagedNote } from '../../scripts/v3/phase22-managed-markdown.mjs';
import { fingerprintV3Json as hash } from '../../scripts/v3/semantic-package-validator.mjs';

async function reviewFixture(t, options = {}) {
  const f = await parityFixture(t, options);
  const parity = await adjudicate(f);
  assert.equal(parity.ok, true, JSON.stringify(parity));
  const rendered = renderBilingualNotes({ basis: f.basis, context: f.context, views: f.views, parity, existingSupportRefs: f.context.existingSupportRefs });
  const generation = 'synthetic-generation-1';
  const documents = ['en', 'zh-CN'].map(language => ({
    paper_id: f.basis.identity.paper_id, language,
    target_path: f.context.paper_targets[language],
    view_fingerprint: f.accepted[language].view_fingerprint,
    managed_hash: inspectManagedNote(language === 'en' ? rendered.en : rendered.zhCN).managedHash,
  }));
  const indexBytes = Buffer.from(JSON.stringify({ synthetic_only: true, generation, documents }));
  const activeBytes = Buffer.from(JSON.stringify({ generation, papers: [{ ...f.basis.identity, core_fingerprint: hash(f.data.core),
    views: Object.fromEntries(documents.map(d => [d.language, { path: d.target_path, managed_hash: d.managed_hash }])) }] }));
  const activeSnapshot = { generation, previous_generation: null,
    candidateIndex: { bytes: indexBytes, byte_sha256: digest(indexBytes), manifest: { generation, documents, evidence_mode: 'synthetic' } },
    candidateActive: { bytes: activeBytes, byte_sha256: digest(activeBytes) } };
  const base = '.apa-v3/phase22/generations/' + generation;
  const paths = [...Object.values(f.context.paper_targets), ...rendered.supportNotes.filter(x => x.disposition === 'create').map(x => x.target_path),
    ...rendered.assets.map(x => x.target_path), base + '/manifest.json', base + '/active.json', base + '/index.json'];
  const existingTargets = paths.map(path => ({ path, bytes: null }));
  const args = { basis: f.basis, context: f.context, views: f.views, parity, rendered, existingTargets, activeSnapshot };
  return { ...f, parity, rendered, existingTargets, activeSnapshot, args };
}

test('inventory fingerprints preserve metadata and order and hash the original bytes', () => {
  const rows = [
    { path: 'z', bytes: Buffer.from([0, 255, 128]), observed_sha256: 'stale', byte_sha256: 'declared' },
    { path: 'a', bytes: Buffer.from('中文'), kind: 'note' },
    { path: 'z', bytes: Buffer.alloc(0) },
  ];
  const before = structuredClone(rows);
  assert.deepEqual(inventoryStamp([]), []);
  const observed = inventoryStamp(rows);
  assert.deepEqual(observed, [
    { path: 'z', observed_sha256: digest(Buffer.from([0, 255, 128])), byte_sha256: 'declared' },
    { path: 'a', observed_sha256: digest(Buffer.from('中文')), kind: 'note' },
    { path: 'z', observed_sha256: digest(Buffer.alloc(0)) },
  ]);
  assert.deepEqual(structuredClone(rows), before);
  rows[0].bytes[1] ^= 1;
  assert.notEqual(inventoryStamp(rows)[0].observed_sha256, observed[0].observed_sha256);
});

test('04-03 actual owned synthetic language/parity -> renderer -> complete review inventory', async t => {
  const f = await reviewFixture(t), r = buildBilingualReview(f.args);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.status, 'synthetic_prepared');
  assert.equal(r.reviewManifest.review_ready, false);
  assert.equal(r.reviewManifest.evidence_mode, 'synthetic');
  assert.equal(r.reviewManifest.publishable, false);
  assert.equal(r.outputInventory.length, 6);
  const support = f.rendered.supportNotes.find(x => x.disposition === 'create');
  assert.deepEqual(r.outputInventory.find(x => x.path === support.target_path).bytes, support.bytes);
  assert.ok(['en', 'zh-CN'].every(language => r.reviewManifest.previews.some(p => p.language === language)));
  for (const value of Object.values(r.hashes)) assert.match(value, /^sha256:[a-f0-9]{64}$/);
  assert.equal((await createPhase22ContractValidator()).validate('phase22/review-manifest-1.0', r.reviewManifest).ok, true);
  assert.equal(assertBilingualReviewCurrent(r, f.args), r);
});

test('04-03 missing candidate index returns not_approvable and cannot manufacture approval', async t => {
  const f = await reviewFixture(t);
  delete f.activeSnapshot.candidateIndex;
  const r = buildBilingualReview(f.args);
  assert.equal(r.ok, false); assert.equal(r.status, 'not_approvable');
  assert.ok(r.diagnostics.some(x => x.code === 'P22_INDEX_REQUIRED'));
  assert.equal(r.hashes.output_inventory_hash, null);
});

test('04-03 human notes and unknown YAML preserve science while changing bundle and CAS', async t => {
  const f = await reviewFixture(t), first = buildBilingualReview(f.args);
  assert.equal(first.ok, true);
  for (const language of ['en', 'zh-CN']) {
    const path = f.context.paper_targets[language], bytes = language === 'en' ? f.rendered.en : f.rendered.zhCN;
    const human = Buffer.from(bytes.toString('utf8').replace(/^---\n/, '---\n# human comment\nprivate_field: "Keep: exact"\n') + '\nHuman ' + language + ' notes.\n');
    f.existingTargets.find(x => x.path === path).bytes = human;
    f.existingTargets.find(x => x.path === path).managedHash = inspectManagedNote(bytes).managedHash;
  }
  const second = buildBilingualReview(f.args);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.hashes.scientific_review_hash, first.hashes.scientific_review_hash);
  assert.notEqual(second.hashes.review_bundle_hash, first.hashes.review_bundle_hash);
  assert.notEqual(second.hashes.output_inventory_hash, first.hashes.output_inventory_hash);
  assert.throws(() => assertBilingualReviewCurrent(first, f.args), /P22_REVIEW_PREIMAGE_INVALIDATED/);
  for (const language of ['en', 'zh-CN']) assert.match(second.outputInventory.find(x => x.path === f.context.paper_targets[language]).bytes.toString(), /private_field: "Keep: exact"/);
});

for (const mode of ['view', 'support-bytes', 'support-hash', 'support-omitted', 'index-bytes', 'index-generation', 'active-generation', 'preimage-missing', 'existing-support-conflict']) {
  test('04-03 rejects incomplete or changed ' + mode, async t => {
    const f = await reviewFixture(t);
    if (mode === 'view') f.args.views = { ...f.views, 'zh-CN': structuredClone(f.views['zh-CN']) };
    if (mode.startsWith('support-')) {
      // Caller-owned clones cannot carry renderer authority, including rehashed bytes.
      f.args.rendered = { ...f.rendered, supportNotes: f.rendered.supportNotes.map(x => ({ ...x, bytes: Buffer.from(x.bytes) })) };
      if (mode === 'support-bytes') f.args.rendered.supportNotes[0].bytes[0] ^= 1;
      if (mode === 'support-hash') f.args.rendered.supportNotes[0].byte_sha256 = 'sha256:' + '0'.repeat(64);
      if (mode === 'support-omitted') f.args.rendered.supportNotes = [];
    }
    if (mode === 'index-bytes') f.activeSnapshot.candidateIndex.bytes[0] ^= 1;
    if (mode === 'index-generation') f.activeSnapshot.candidateIndex.manifest.generation = 'old';
    if (mode === 'active-generation') {
      const value = JSON.parse(f.activeSnapshot.candidateActive.bytes); value.generation = 'old';
      f.activeSnapshot.candidateActive.bytes = Buffer.from(JSON.stringify(value)); f.activeSnapshot.candidateActive.byte_sha256 = digest(f.activeSnapshot.candidateActive.bytes);
    }
    if (mode === 'preimage-missing') f.existingTargets.shift();
    if (mode === 'existing-support-conflict') f.existingTargets.find(x => x.path === f.rendered.supportNotes[0].target_path).bytes = Buffer.from('human existing node');
    assert.throws(() => buildBilingualReview(f.args), /P22_/);
  });
}

test('04-03 forged passed parity and output mutation are not approval capabilities', async t => {
  const f = await reviewFixture(t);
  assert.throws(() => buildBilingualReview({ ...f.args, parity: { ...f.parity, review_ready: true } }), /P22_/);
  const r = buildBilingualReview(f.args); r.outputInventory[0].bytes[0] ^= 1;
  assert.throws(() => assertBilingualReviewCurrent(r, f.args), /P22_REVIEW_OUTPUT_INVALIDATED/);
});
for (const dependency of ['en_view', 'zh_view', 'terms', 'source', 'role:methods', 'template', 'tool', 'configuration']) {
  test('04-03 old review rejects drift in ' + dependency, async t => {
    const f = await reviewFixture(t), review = buildBilingualReview(f.args);
    f.activeSnapshot.currentDependencies = { ...f.parity.dependencies, [dependency]: 'sha256:' + '0'.repeat(64) };
    assert.throws(() => assertBilingualReviewCurrent(review, f.args), /P22_.*(?:DEPENDENCY|INVALIDATED)/);
  });
}

test('04-03 actual temporary SCI drift invalidates the old output review', async t => {
  const f = await reviewFixture(t), review = buildBilingualReview(f.args);
  const binding = f.currentControl.registry[f.currentControl.scientific_input_artifact_id];
  const path = join(f.artifactRoot, binding.path), bytes = await readFile(path);
  await writeFile(path, Buffer.concat([bytes, Buffer.from(' ')]));
  assert.throws(() => assertBilingualReviewCurrent(review, f.args), /P22_/);
});

for (const version of ['2.5', '3.0']) {
  test(version === '2.5' ? '04-03 retired 2.5 support is rejected without changing its bytes' : '04-03 actual 3.0 reuse is a readonly CAS dependency, never a write target', async t => {
    let oldNode;
    const contextOptions = { mutate: async ({ entities, data, f }) => {
      const entity = entities[0], root = join(f.artifactRoot, 'existing-vault'), target = 'Wiki/methods/existing-method.md';
      const explanation = data.scientific_details.explanations[0], definition = explanation.meaning_plain;
      const definitionFingerprint = hash({ records: [explanation], scope: entity.scope, limitations: entity.limitations });
      const bytes = Buffer.from('---\ntype: method\nstatus: canonical\npipeline_version: ' + JSON.stringify(version) + '\ngraph_scope: ' + (version === '2.5' ? 'v2-canonical' : 'v3-candidate')
        + '\nmethod_id: ' + entity.entity_id + '\ncanonical_key: ' + entity.canonical_key + '\ndefinition_fingerprint: ' + definitionFingerprint
        + '\n---\n# Existing method\n## Definition\n' + definition + '\n## Human notes\nKeep existing bytes.\n');
      await mkdir(join(root, 'Wiki/methods'), { recursive: true }); await writeFile(join(root, target), bytes);
      entity.existing_support = { vault_root: root, target_path: target, byte_sha256: digest(bytes), existing_entity_id: entity.entity_id,
        definition_text: definition, compatibility_reason: 'The frozen synthetic definition and identity match; readonly.' };
      oldNode = { root, target, bytes };
    } };
    if (version === '2.5') {
      const f = await contextFixture(t, contextOptions), frozen = f.freeze();
      assert.equal(frozen.ok, false);
      assert.ok(frozen.errors.some(error => error.code === 'P22_EXISTING_SUPPORT_CONFLICT'));
      assert.equal(frozen.context, undefined);
      assert.deepEqual(await readFile(join(oldNode.root, oldNode.target)), oldNode.bytes);
      return;
    }
    const f = await reviewFixture(t, { fixtureOptions: { contextOptions } });
    f.existingTargets.push({ path: oldNode.target, bytes: oldNode.bytes });
    const review = buildBilingualReview(f.args);
    assert.equal(review.ok, true, JSON.stringify(review));
    assert.ok(!review.outputInventory.some(x => x.path === oldNode.target));
    assert.equal(review.reviewManifest.read_dependencies[0].byte_sha256, digest(oldNode.bytes));
    assert.equal(review.reviewManifest.support_notes[0].disposition, 'reuse');
    assert.deepEqual(await readFile(join(oldNode.root, oldNode.target)), oldNode.bytes);
    f.existingTargets.find(x => x.path === oldNode.target).bytes = Buffer.from('new human support bytes');
    assert.throws(() => buildBilingualReview(f.args), /P22_SUPPORT_REUSE_INVALIDATED/);
    assert.throws(() => assertBilingualReviewCurrent(review, f.args), /P22_REVIEW_PREIMAGE_INVALIDATED/);
  });
}

test('04-03 explicit inventory covers metadata exact bytes and catches absent active/invalid CAS', async t => {
  const f = await reviewFixture(t), review = buildBilingualReview(f.args);
  for (const entry of review.outputInventory) {
    assert.equal(digest(entry.bytes), entry.byte_sha256); assert.equal(entry.before_sha256, null);
  }
  const manifestEntry = review.outputInventory.find(x => x.kind === 'manifest');
  assert.deepEqual(JSON.parse(manifestEntry.bytes), review.reviewManifest);
  delete f.activeSnapshot.candidateActive;
  const incomplete = buildBilingualReview(f.args);
  assert.equal(incomplete.status, 'not_approvable'); assert.equal(incomplete.hashes.output_inventory_hash, null);
  assert.ok(incomplete.diagnostics.some(x => x.code === 'P22_ACTIVE_REQUIRED'));
});

test('04-03 schema cannot relabel synthetic evidence as an approvable review', async t => {
  const f = await reviewFixture(t), review = buildBilingualReview(f.args), validator = await createPhase22ContractValidator();
  const forged = structuredClone(review.reviewManifest); forged.review_ready = true; forged.status = 'review_ready';
  assert.equal(validator.validate('phase22/review-manifest-1.0', forged).ok, false);
  const wrongSupport = structuredClone(review.reviewManifest); wrongSupport.support_notes[0].target_path = 'Wiki/measures/invalid.md';
  assert.equal(validator.validate('phase22/review-manifest-1.0', wrongSupport).ok, false);
});
test('REVIEW core hash uses the core object rather than the enclosing SCI fingerprint', async t => {
  const f = await reviewFixture(t), active = JSON.parse(f.activeSnapshot.candidateActive.bytes);
  const core = hash(f.data.core);
  assert.notEqual(core, f.basis.core_ref.logical_sha256);
  assert.equal(inspectManagedNote(f.rendered.en).frontmatter.core_fingerprint, core);
  active.papers[0].core_fingerprint = core;
  f.activeSnapshot.candidateActive.bytes = Buffer.from(JSON.stringify(active));
  f.activeSnapshot.candidateActive.byte_sha256 = digest(f.activeSnapshot.candidateActive.bytes);
  assert.equal(buildBilingualReview(f.args).ok, true);
  active.papers[0].core_fingerprint = f.basis.core_ref.logical_sha256;
  f.activeSnapshot.candidateActive.bytes = Buffer.from(JSON.stringify(active));
  f.activeSnapshot.candidateActive.byte_sha256 = digest(f.activeSnapshot.candidateActive.bytes);
  assert.throws(() => buildBilingualReview(f.args), /P22_ACTIVE_VIEW_BINDING_INVALID/);
});

import { readPhase22SourceAsset, resolvePhase22ImmutableRange } from '../../scripts/v3/phase22-input.mjs';
const presentationFormula = 'IE = 2';
const presentationCode = 'const IE = `IE`;\nconsole.log(IE);\nconst image = "![plot](chart.png)";';
function qualifiedPresentation(sci) {
 const b=sci.scientific_details.source_blocks[0],evidence_ids=[sci.core.evidence[0].evidence_id];
 return {assets:[{asset_id:'figure-qualified',artifact_id:'source-qualified-image',media_type:'image/png',source_document_id:b.source_document_id,source_hash:b.source_hash,
  source_block_ids:[b.source_block_id],evidence_ids,origin:'registered_source_asset',qualification_reason:'Owned synthetic source figure; not language execution evidence.',
  bytes:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJ1sAAAAASUVORK5CYII=','base64')}],
  immutable_ranges:[['formula',presentationFormula],['code',presentationCode]].map(([kind,text])=>({classification_id:'render-qualified-'+kind,kind,source_block_id:b.source_block_id,
   start:b.text.indexOf(text),end:b.text.indexOf(text)+text.length,text_sha256:digest(Buffer.from(text)),evidence_ids,qualification_reason:'Integrator exact source-range classification, original science role unchanged.'}))};
}
function addQualifiedSpans(view,language,f) {
 const a=f.basis.source_presentation.assets[0];
 const asset={span_id:'qualified-asset-'+language,kind:'asset',text:a.target_path,explain_only:false,semantic_refs:[],claim_refs:[],evidence_refs:a.evidence_ids,
  quantity_refs:[],term_refs:[],applicability_refs:[],boundary_refs:['asset:'+a.asset_id],quantity_bindings:[],core_quantity_bindings:[],asset_refs:[a.asset_id],
  immutable_ref:{authority:'source_asset',id:a.asset_id,start:0,end:a.target_path.length}};
 const immutable=f.basis.source_presentation.immutable_ranges.map(entry=>({span_id:'qualified-'+entry.kind+'-'+language,kind:entry.kind,
  text:resolvePhase22ImmutableRange(f.basis,entry.classification_id).text,explain_only:true,semantic_refs:[],claim_refs:[],evidence_refs:entry.evidence_ids,
  quantity_refs:[],term_refs:[],applicability_refs:[],boundary_refs:[],quantity_bindings:[],core_quantity_bindings:[],
  immutable_ref:{authority:'source_block',id:entry.source_block_id,start:entry.start,end:entry.end,classification_id:entry.classification_id}}));
 // Deliberately reverse within-block source order before actual acceptance/parity.
 for(const span of [...immutable.reverse(),asset])view.sections[5].paragraphs.push({paragraph_id:span.span_id,spans:[span]});
}
function qualifiedOptions() {
 return {fixtureOptions:{contextOptions:{presentation:qualifiedPresentation,mutateScientificInput:sci=>{sci.scientific_details.source_blocks[0].text+='\n'+presentationFormula+'\n'+presentationCode;}}},mutateView:addQualifiedSpans};
}
test('G22-04 actual admitted assets close renderer to exact review inventory and immutable spans remain synthetic',async t=>{
 const f=await reviewFixture(t,qualifiedOptions()),r=buildBilingualReview(f.args),source=readPhase22SourceAsset(f.basis,'figure-qualified');
 assert.equal(r.ok,true);const entry=r.outputInventory.find(x=>x.kind==='asset');assert.ok(entry);
 assert.equal(entry.path,source.target_path);assert.deepEqual(entry.bytes,source.bytes);assert.equal(entry.byte_sha256,source.byte_sha256);
 assert.deepEqual(r.reviewManifest.assets[0].source_ref,source.source_ref);assert.equal(r.reviewManifest.assets[0].asset_id,'figure-qualified');
 assert.ok(!JSON.stringify(r.reviewManifest).includes('source_path'));assert.ok(!JSON.stringify(r.reviewManifest).includes(source.source_path));
 assert.equal(r.reviewManifest.review_ready,false);assert.equal(r.reviewManifest.publishable,false);assert.equal(r.status,'synthetic_prepared');
 assert.equal((await createPhase22ContractValidator()).validate('phase22/review-manifest-1.0',r.reviewManifest).ok,true);
});

for(const mode of ['omitted-asset','changed-asset','missing-preimage','source-drift','output-drift','synthetic-upgrade']) {
 test('G22-04 review rejects asset '+mode,async t=>{
  const f=await reviewFixture(t,qualifiedOptions()),review=buildBilingualReview(f.args),asset=f.rendered.assets[0];
  if(mode==='omitted-asset') {
   assert.throws(()=>buildBilingualReview({...f.args,rendered:{...f.rendered,assets:[]}}),/P22_RENDER_BINDING_INVALID/);return;
  }
  if(mode==='changed-asset') {
   asset.bytes[asset.bytes.length-1]^=1;assert.throws(()=>buildBilingualReview(f.args),/P22_RENDER_BYTES_CHANGED/);return;
  }
  if(mode==='missing-preimage') {
   f.args.existingTargets=f.existingTargets.filter(x=>x.path!==asset.target_path);
   assert.throws(()=>buildBilingualReview(f.args),/P22_REVIEW_PREIMAGE_REQUIRED/);return;
  }
  if(mode==='source-drift') {
   const source=readPhase22SourceAsset(f.basis,asset.asset_id),changed=Buffer.from(source.bytes);changed[changed.length-1]^=1;
   await writeFile(source.source_path,changed);assert.throws(()=>assertBilingualReviewCurrent(review,f.args),/P22_BASIS_BYTES_INVALIDATED/);return;
  }
  if(mode==='output-drift') {
   const entry=review.outputInventory.find(x=>x.kind==='asset');entry.bytes[entry.bytes.length-1]^=1;
   assert.throws(()=>assertBilingualReviewCurrent(review,f.args),/P22_REVIEW_OUTPUT_INVALIDATED/);return;
  }
  assert.throws(()=>buildBilingualReview({...f.args,parity:{...f.parity,evidence_mode:'actual',review_ready:true}}),/P22_PARITY_NOT_CURRENT/);
 });
}

import { buildBilingualIndex } from '../../scripts/v3/phase22-search.mjs';
import { assertActiveGeneration, assertIndexGeneration, inventoryStamp } from '../../scripts/v3/phase22-active-version.mjs';
async function canonicalReviewFixture(t) {
 const f=await reviewFixture(t,qualifiedOptions()),notes={en:f.rendered.en,'zh-CN':f.rendered.zhCN};
 const files=[...f.rendered.supportNotes.filter(x=>x.disposition==='create'),...f.rendered.assets].map(x=>({path:x.target_path,bytes:x.bytes}));
 const generation={schema_version:'phase22/active-index-1.0',kind:'active',generation_id:f.activeSnapshot.generation,evidence_mode:'synthetic',
  papers:[{...f.basis.identity,pipeline_version:'3.0',core_hash:hash(f.data.core),basis_fingerprint:f.basis.basis_fingerprint,context_fingerprint:f.context.context_fingerprint,
   view_fingerprints:{en:f.accepted.en.view_fingerprint,'zh-CN':f.accepted['zh-CN'].view_fingerprint},paths:f.context.paper_targets}],
  objects:[...['en','zh-CN'].map(language=>({path:f.context.paper_targets[language],kind:'v3-note',sha256:inspectManagedNote(notes[language]).managedHash})),
   ...files.map(file=>({path:file.path,kind:file.path.startsWith('Figures/')?'asset':'support',sha256:digest(file.bytes)}))],
  shared_nodes:f.rendered.supportNotes.map(x=>({entity_id:x.entity_id,path:x.target_path}))};
 const built=buildBilingualIndex({validatedInputs:{papers:[{...f,notes}],v2:[],files},generation});
 const activeBytes=Buffer.from(JSON.stringify(built.generation)+'\n');
 f.activeSnapshot.candidateActive={bytes:activeBytes,byte_sha256:digest(activeBytes)};
 f.activeSnapshot.candidateIndex={bytes:built.bytes,byte_sha256:built.sha256,manifest:f.activeSnapshot.candidateIndex.manifest};
 return {...f,built,activeBytes};
}
function rewriteCanonicalPair(f,mutate,{refreshManifest=true}={}) {
 const active=structuredClone(f.built.generation),index=structuredClone(f.built.index);
 mutate(active,index);
 if(refreshManifest)active.index_manifest=index.documents.map(d=>({id:d.id,sha256:hash(d)}));
 index.active_fingerprint=hash(active);
 const activeBytes=Buffer.from(JSON.stringify(active)+'\n'),indexBytes=Buffer.from(JSON.stringify(index)+'\n');
 f.activeSnapshot.candidateActive={bytes:activeBytes,byte_sha256:digest(activeBytes)};
 f.activeSnapshot.candidateIndex={bytes:indexBytes,byte_sha256:digest(indexBytes),manifest:{generation:active.generation_id,evidence_mode:active.evidence_mode,
  documents:active.papers.filter(p=>p.pipeline_version==='3.0').flatMap(p=>['en','zh-CN'].map(language=>({paper_id:p.paper_id,language,target_path:p.paths[language],
   view_fingerprint:p.view_fingerprints[language],managed_hash:active.objects.find(o=>o.path===p.paths[language])?.sha256})))}};
 return {active,index};
}
test('G22-06 canonical producer pair is reviewed byte-for-byte without active aliases',async t=>{
 const f=await canonicalReviewFixture(t),r=buildBilingualReview(f.args);
 assert.equal(r.ok,true);assert.equal(r.status,'synthetic_prepared');assert.equal(r.reviewManifest.review_ready,false);
 assert.deepEqual(r.outputInventory.find(x=>x.kind==='active').bytes,f.activeBytes);
 assert.deepEqual(r.outputInventory.find(x=>x.kind==='index').bytes,f.built.bytes);
 assertIndexGeneration(JSON.parse(r.outputInventory.find(x=>x.kind==='index').bytes),JSON.parse(r.outputInventory.find(x=>x.kind==='active').bytes));
 assert.equal(assertBilingualReviewCurrent(r,f.args),r);
});
for(const field of ['paper_id','run_id','analysis_revision','core_hash','basis_fingerprint','context_fingerprint','view_fingerprint','path','managed_hash','asset_hash','support_hash','shared_identity','evidence_mode']) {
 test('G22-06 coherent pair cannot replace admitted '+field,async t=>{
  const f=await canonicalReviewFixture(t);
  rewriteCanonicalPair(f,(active,index)=>{
   const p=active.papers[0];
   if(['paper_id','run_id','analysis_revision','core_hash'].includes(field)){
    p[field]=field==='core_hash'?'sha256:'+'0'.repeat(64):(field==='paper_id'?'pap_':field==='run_id'?'run_':'rev_')+'0'.repeat(32);
    for(const d of index.documents)d[field]=p[field];
   }else if(['basis_fingerprint','context_fingerprint'].includes(field))p[field]='sha256:'+'0'.repeat(64);
   else if(field==='view_fingerprint')p.view_fingerprints.en='sha256:'+'0'.repeat(64);
   else if(field==='path'){
    const old=p.paths.en;p.paths.en='Wiki/sources/wrong.en.md';active.objects.find(o=>o.path===old).path=p.paths.en;
    for(const d of index.documents)if(d.path===old)d.path=p.paths.en;
   }else if(field==='managed_hash')active.objects.find(o=>o.path===p.paths.en).sha256='sha256:'+'0'.repeat(64);
   else if(field==='asset_hash')active.objects.find(o=>o.kind==='asset').sha256='sha256:'+'0'.repeat(64);
   else if(field==='support_hash')active.objects.find(o=>o.kind==='support').sha256='sha256:'+'0'.repeat(64);
   else if(field==='shared_identity')active.shared_nodes[0].entity_id='different-entity';
   else {active.evidence_mode='actual';index.evidence_mode='actual';}
  });
  assert.throws(()=>buildBilingualReview(f.args),/P22_/);
 });
}
for(const mode of ['generation','wrong-pair','missing-manifest','changed-manifest','index-content','metadata-projection','unknown-field']) {
 test('G22-06 rejects canonical '+mode,async t=>{
  const f=await canonicalReviewFixture(t);
  if(mode==='metadata-projection')f.activeSnapshot.candidateIndex.manifest.documents[0].managed_hash='sha256:'+'0'.repeat(64);
  else rewriteCanonicalPair(f,(active,index)=>{
   if(mode==='generation'){active.generation_id='wrong-generation';index.generation_id=active.generation_id;}
   if(mode==='wrong-pair')index.generation_id='another-index';
   if(mode==='missing-manifest')delete active.index_manifest;
   if(mode==='changed-manifest')active.index_manifest[0].sha256='sha256:'+'0'.repeat(64);
   if(mode==='index-content')index.documents.find(d=>d.span_id==='section:source').content+=' forged index text';
   if(mode==='unknown-field')active.generation=active.generation_id;
  },{refreshManifest:!['missing-manifest','changed-manifest'].includes(mode)});
  assert.throws(()=>buildBilingualReview(f.args),/P22_/);
 });
}
test('G22-06 projection may be omitted and is derived from the actual pair',async t=>{
 const f=await canonicalReviewFixture(t),before=buildBilingualReview(f.args);
 delete f.activeSnapshot.candidateIndex.manifest;
 const derived=buildBilingualReview(f.args);assert.equal(derived.ok,true);assert.deepEqual(derived.hashes,before.hashes);
 assert.deepEqual(derived.outputInventory.find(x=>x.kind==='active').bytes,f.activeBytes);
});

test('G22-06 absent index stays not_approvable while canonical active identity remains strict',async t=>{
 const f=await canonicalReviewFixture(t);delete f.activeSnapshot.candidateIndex;
 const r=buildBilingualReview(f.args);assert.equal(r.status,'not_approvable');assert.equal(r.hashes.output_inventory_hash,null);
 const active=JSON.parse(f.activeSnapshot.candidateActive.bytes);active.papers[0].basis_fingerprint='sha256:'+'0'.repeat(64);
 const bytes=Buffer.from(JSON.stringify(active));f.activeSnapshot.candidateActive={bytes,byte_sha256:digest(bytes)};
 assert.throws(()=>buildBilingualReview(f.args),/P22_ACTIVE_VIEW_BINDING_INVALID/);
});
