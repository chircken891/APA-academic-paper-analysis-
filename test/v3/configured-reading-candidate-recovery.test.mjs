import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, readdir, link, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareConfiguredReading, materializeConfiguredReadingCandidate } from '../../scripts/v3/configured-reading.mjs';
import { reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';
import { captureReadingFirstPublicationSource, compactReadingFirstCheckpoint, finalizeReadingFirstUserRevision, fingerprintReadingFirst,
  inspectReadingFirstPublicationSource, inspectReadingFirstSavedCandidate, registerReadingFirstUserRevision,
  restoreReadingFirstRuntime, snapshotReadingFirstRuntime } from '../../scripts/v3/reading-first-runtime.mjs';
import { commitOwnedArtifact, createOwnedArtifactBroker } from '../../scripts/v3/owned-artifact-store.mjs';
import { prepareReadingFirstPublication } from '../../scripts/v3/reading-first-publication.mjs';
async function configuredRepo(t, enabled = false) {
  // This low-level recovery fixture bypasses preparse. Give the frozen interpreter
  // countable PDF pages so physical locators can be verified.
  const generated = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', `import fitz,sys,base64,json
def sample(n):
    with fitz.open() as d:
        for i in range(n):
            d.new_page().insert_text((60,80), 'Synthetic threshold 6. Held-out performance 8 of 10. Page %d' % (i+1))
        return base64.b64encode(d.tobytes()).decode()
print(json.dumps([sys.executable,sample(1),sample(2)]))`], {encoding:'utf8'});
  assert.equal(generated.status,0,generated.stderr);
  const [python,main,supplement] = JSON.parse(generated.stdout);
  const root = await mkdtemp(join(tmpdir(), 'apa-configured-reading-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'config'));
  const guide = join(root, 'humanizer.md');
  await writeFile(guide, 'ENGLISH_OPTIONAL_GUIDANCE: explain concrete actions.');
  const choice = { mode: 'explicit', model: 'gpt-6.1-sol', reasoning_effort: 'low' };
  const config = { schema_version: 'apa-local-config-1.0', models: { science: choice, overrides: { results: { ...choice, reasoning_effort: 'high' } },
    roles: Object.fromEntries(['english-writer','chinese-writer','translation','reading-editor','independent-verifier'].map(role => [role, choice])) },
    paths: { runs: '.tmp/runs', parse: '.tmp/parse', candidates: '.tmp/candidates' }, parser: { python, runtime_home: join(root, 'mineru') },
    reading: { source_language: 'zh-CN', presentation_mode: 'reading-editor' },
    writing_skills: Object.fromEntries(['nature-writing','nature-polishing','nature-shared','humanizer','humanizer-zh','stss'].map(key => [key, { enabled: enabled && key === 'humanizer', ...(enabled && key === 'humanizer' ? { path: guide } : {}) }])) };
  await writeFile(join(root, 'config/apa.local.json'), JSON.stringify(config));
  const bin = join(root, 'mineru', 'venv', process.platform === 'win32' ? 'Scripts' : 'bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, process.platform === 'win32' ? 'python.exe' : 'python'), 'synthetic executable presence only');
  await writeFile(join(root, 'mineru', 'config.yaml'), 'synthetic config presence only');
  return { root, config, sourceText:Buffer.from(main,'base64'), supplementBytes:Buffer.from(supplement,'base64') };
}


async function setup(t, { completeReview = true, publicationResources = false } = {}) {
 const {root,sourceText,supplementBytes} = await configuredRepo(t); const runId='run_'+ 'a'.repeat(32); let prepared;
 const runRoot=join(root,'.tmp/runs',runId), clippingsRoot=join(root,'Clippings');
 const figurePath='Figures/' + runId + '/figure.png';
 const imagePath=join(runRoot,'resources/results/figure.png');
 const locator={kind:'pdf-page',page:2};
 let manifestRef;
 if (publicationResources) {
   const sha=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');
   const image=Buffer.from('Synthetic registered figure bytes.');
   const pdf=supplementBytes;
   const source={id:'supplement-pdf',path:join(clippingsRoot,'补充材料 (附录).pdf'),sha256:sha(pdf),byte_length:pdf.length};
   await mkdir(join(runRoot,'resources/results'),{recursive:true});
   await writeFile(imagePath,image);
   const artifactPath='science/results-resources.json';
   const bytes=Buffer.from(JSON.stringify({version:'reading-resources-1.0',resources:[{
     id:'fig-one',path:figurePath,source_id:source.id,source_path:imagePath,sha256:sha(image),byte_length:image.length,parent:source,locator,
   }]}));
   const { dispatchContext, issueCapability }=createOwnedArtifactBroker({control_actor_id:'controller',artifact_root:runRoot,
     authorized_bindings:[{run_id:runId,actor_id:'results',role:'results',artifact_path:artifactPath,revision:'1'}]});
   await commitOwnedArtifact({artifactRoot:runRoot,dispatchContext,capability:issueCapability({runId,actorId:'results',role:'results',artifactPath,revision:'1'}),
     artifact:{artifact_id:'results-resources',content:bytes},expectedRevision:'1'});
   manifestRef={path:join(runRoot,artifactPath),resources_root:join(runRoot,'resources/results'),sha256:sha(bytes),byte_length:bytes.length};
 }
 const fixture = await reviewedReadingFirstFixture(t,{artifactRoot:runRoot,clippingsRoot,
  sourceText,supplementBytes,supplementPdf:true,instructionProfile:'configured-reading-2.4',methodsFirst:true,runId,instructionFiles:true,completeReview,
  ...(manifestRef ? {figurePath,transformScience(role,value) {
    if (role==='results') value.resource_manifest=manifestRef;
    if (role==='integration') {
      value.visual_handoff={resource_manifest:manifestRef};
      value.presentation.visuals[0].locator=locator;
    }
    return value;
  }} : {}),
  createRunControl: options => {prepared=prepareConfiguredReading({...options,repoRoot:root,maxTotalCalls:20});return prepared.runControl;}});
 const resources=manifestRef ? fixture.resources.map(row=>row.path===figurePath ? {...row,source_path:imagePath} : row) : fixture.resources;
 return {prepared,controller:fixture.controller,handoff:fixture.handoff,resources,fixture};
}
test('candidate can be recovered only with identical complete bytes', async t=>{
 const {fixture,...args}=await setup(t);
 const originals=args.prepared.runControl.reading_first_binding.configured_setup.source_locations;
 const signature=async source=>{
   const observed=await stat(source.path,{bigint:true});
   return {dev:observed.dev,ino:observed.ino,mtimeNs:observed.mtimeNs,size:observed.size,
     sha256:createHash('sha256').update(await readFile(source.path)).digest('hex')};
 };
 const signatures=await Promise.all(originals.map(signature));
 const first=await materializeConfiguredReadingCandidate(args);
 const checkpoint=snapshotReadingFirstRuntime(args.controller);
 assert.ok(checkpoint.state.candidateInventories[0].rendering_ref);
 assert.equal(checkpoint.state.candidateInventories[0].rendering, undefined);
 const capability=fixture.broker.issueCapability({runId:fixture.runId,actorId:'controller',role:'control',artifactPath:'checkpoint.json',revision:'1'});
 const receipt=await commitOwnedArtifact({artifactRoot:fixture.root,dispatchContext:fixture.broker.dispatchContext,capability,
   artifact:{artifact_id:'checkpoint',content:JSON.stringify(checkpoint)},expectedRevision:'1'});
 const restored=await restoreReadingFirstRuntime({handoff:args.handoff,runControl:fixture.runControl,checkpointReceipt:receipt});
 assert.equal(restored.ok,true,JSON.stringify(restored.errors));
 const recovered=await materializeConfiguredReadingCandidate({...args,controller:restored.controller,reuseExisting:true});
 assert.equal(recovered.candidate.presentation_fingerprint,first.candidate.presentation_fingerprint);
 assert.equal(recovered.exported.outputRoot,first.exported.outputRoot);
 assert.equal((await inspectReadingFirstSavedCandidate(args)).status,'passed');
 for (const root of [first.staging_root,first.exported.outputRoot,recovered.staging_root]) {
   assert.ok((await readdir(root,{recursive:true})).every(path=>!/\.pdf$/i.test(path)));
   for (const note of first.candidate.notes) {
     const content=await readFile(join(root,note.path),'utf8');
     assert.ok(content.includes('[['+originals[0].vault_path+'|'));
     assert.ok(content.includes('[['+originals[1].vault_path+'#page=2|'));
     assert.doesNotMatch(note.content,/\[\[Clippings\//);
   }
 }
 assert.deepEqual(await Promise.all(originals.map(signature)),signatures);
 await writeFile(join(first.exported.outputRoot,...first.exported.files[0].split('/')),'tampered');
 await assert.rejects(materializeConfiguredReadingCandidate({...args,reuseExisting:true}),/APA_CONFIGURED_CANDIDATE_REUSE_MISMATCH/);
});
test('partial candidate is rejected without overwrite',async t=>{
 const args=await setup(t); await mkdir(args.prepared.paths.candidateRoot,{recursive:true});
 await assert.rejects(materializeConfiguredReadingCandidate({...args,reuseExisting:true}),/APA_CONFIGURED_CANDIDATE_REUSE_MISMATCH/);
});

test('inspection refuses an output alias and reports source drift independently of candidate bytes', async t => {
  const args = await setup(t);
  const { exported } = await materializeConfiguredReadingCandidate(args);
  const source = args.prepared.runControl.reading_first_binding.configured_setup.source_locations[0];
  const original = await readFile(source.path);
  const alias = join(exported.outputRoot, 'shared-source-alias');
  await link(source.path, alias);
  await assert.rejects(inspectReadingFirstSavedCandidate(args), { code: 'RF_READ_ONLY_SOURCE_OUTPUT_CONFLICT' });
  assert.deepEqual(await readFile(source.path), original);
  await unlink(alias);
  await writeFile(source.path, 'External synthetic drift');
  const report = await inspectReadingFirstSavedCandidate(args);
  assert.equal(report.consistency.status, 'passed');
  assert.equal(report.links.code, 'READING_FIRST_SOURCE_CHANGED');
  assert.equal(report.links.details.path, source.path);
});
test('second revision needs a reviewed repair and uses the frozen root',async t=>{
 const args=await setup(t); const forged=structuredClone(args.prepared); forged.paths.candidateRoot += '-forged';
 await assert.rejects(materializeConfiguredReadingCandidate({...args,prepared:forged,candidateRevision:2}),/APA_CONFIGURED_CANDIDATE_BINDING_MISMATCH/);
 await assert.rejects(materializeConfiguredReadingCandidate({...args,candidateRevision:2}),/APA_CONFIGURED_CANDIDATE_REVISION_INVALID/);
});

test('an authorized renderer revision keeps PDF dependencies outside its files', async t => {
  const { fixture, ...args } = await setup(t, { completeReview: false });
  const first = await materializeConfiguredReadingCandidate(args);
  const note = first.candidate.notes.find(row => row.language === 'en');
  await fixture.complete(fixture.reviewRequest, { ...fixture.review, issues: [{
    severity: 'material', kind: 'layout', detail: 'Restore the personal notes heading layout.',
    repair_owner: 'renderer', affected_paths: [note.path],
    evidence_location:note.path+'#Personal Notes', completion_condition:'Keep the original heading below the restored note.',
    original_observation:'The heading replaced the note.', supported_meaning:'Both the reader note and its heading should remain.',
    repair_scope: { status: 'located', section_ids: [], knowledge_ids: [], visual_ids: [], editor_fields: [] },
  }] });
  const existingTargets = [{ path: note.path, bytes: Buffer.from(note.content.replace('## Personal Notes', 'Reader note.\n\n## Personal Notes')), managedHash: note.managedHash }];
  const revised = await materializeConfiguredReadingCandidate({ ...args, candidateRevision: 2, existingTargets, targetRegistry: first.candidate.targetRegistry });
  assert.equal((await inspectReadingFirstSavedCandidate(args)).status, 'passed');
  assert.equal(revised.exported.outputRoot, first.exported.outputRoot + '-r2');
  assert.deepEqual(revised.exported.manifest.source_dependencies, first.exported.manifest.source_dependencies);
  const paths = await readdir(revised.exported.outputRoot, { recursive: true });
  assert.ok(paths.every(path => !/\.pdf$/i.test(path)));
});

test('three reviewed candidates survive an inline-to-reference restart and reproduce publication preparation', async t => {
  const { candidateInventoryIdentity, readCandidateRendering } = await import('../../scripts/v3/reading-candidate-rendering.mjs');
  const { fixture, ...args } = await setup(t, { publicationResources: true });
  const { root, runId, runControl } = fixture;
  const vaultRoot = args.prepared.runControl.reading_first_binding.configured_setup.knowledge_registry.vault_root;
  const checkpointPath = sequence => 'candidate-recovery-checkpoint-' + sequence + '.json';
  const broker = createOwnedArtifactBroker({ control_actor_id: 'controller', artifact_root: root,
    authorized_bindings: [1, 2, 3].map(sequence => ({ run_id: runId, actor_id: 'controller', role: 'control',
      artifact_path: checkpointPath(sequence), revision: String(sequence) })) });
  const save = async (checkpoint, sequence) => {
    const { checkpoint_fingerprint, ...body } = checkpoint;
    const artifactId = 'candidate-recovery-checkpoint-' + sequence;
    const revision = String(sequence);
    return commitOwnedArtifact({ artifactRoot: root, dispatchContext: broker.dispatchContext,
      capability: broker.issueCapability({ runId, actorId: 'controller', role: 'control', artifactPath: checkpointPath(sequence), revision }),
      artifact: { artifact_id: artifactId, content: JSON.stringify({ ...body, checkpoint_fingerprint: fingerprintReadingFirst(body) }) },
      expectedRevision: revision });
  };
  const resume = async receipt => {
    const restored = await restoreReadingFirstRuntime({ handoff: args.handoff, runControl, checkpointReceipt: receipt });
    assert.equal(restored.ok, true, JSON.stringify(restored.errors));
    return restored.controller;
  };
  const first = await materializeConfiguredReadingCandidate(args);
  const legacy = structuredClone(snapshotReadingFirstRuntime(args.controller));
  const oldRow = legacy.state.candidateInventories[0];
  const firstRef = oldRow.rendering_ref;
  const firstRendering = readCandidateRendering(root, firstRef);
  oldRow.rendering = JSON.parse(firstRendering);
  delete oldRow.rendering_ref;
  assert.deepEqual(candidateInventoryIdentity(oldRow), candidateInventoryIdentity(snapshotReadingFirstRuntime(args.controller).state.candidateInventories[0]));
  const prior = await save(legacy, 1);
  const priorBytes = await readFile(join(root, prior.path));
  await unlink(join(root, firstRef.path));
  let controller = await resume(prior);
  const candidates = [first];
  const papers = first.candidate.notes.map(row => row.path);
  const firstFigure = await readFile(join(first.exported.outputRoot, fixture.presentationCatalog.visuals[0].path));
  const repair = async (parent, revision) => {
    const note = parent.candidate.notes.find(row => row.language === 'en');
    await registerReadingFirstUserRevision({ controller, request: {
      revision_id: 'renderer-revision-' + revision, request: 'Clarify the placement of the reader note.',
      repair_owner: 'renderer', scientific: false, target_entries: ['findings'], affected_paths: [note.path],
      repair_scope: { status: 'located', section_ids: ['findings'], knowledge_ids: [], visual_ids: [], editor_fields: [] },
    } });
    const wording = revision === 2 ? 'Reader note.' : 'Reader comment.';
    const content = (revision === 2 ? note.content.replace('## Personal Notes', wording + '\n\n## Personal Notes')
      : note.content.replace('Reader note.', wording));
    const existingTargets = [{ path: note.path, bytes: Buffer.from(content), managedHash: note.managedHash }];
    const candidate = await materializeConfiguredReadingCandidate({ ...args, controller, candidateRevision: revision,
      existingTargets, targetRegistry: parent.candidate.targetRegistry });
    const checked = await finalizeReadingFirstUserRevision({ controller, presentation: candidate.candidate });
    assert.equal(checked.scope, 'passed');
    return candidate;
  };
  const second = await repair(first, 2);
  candidates.push(second);
  const state2 = structuredClone(snapshotReadingFirstRuntime(controller));
  assert.equal(state2.state.candidateInventories.length, 2);
  const oldSecondRow = state2.state.candidateInventories[1];
  const secondRef = oldSecondRow.rendering_ref;
  assert.ok(secondRef);
  // A process can stop after persisting immutable rendering bytes and before the owned checkpoint is committed.
  assert.ok(readCandidateRendering(root, secondRef).length);
  assert.equal(snapshotReadingFirstRuntime(await resume(prior)).state.candidateInventories.length, 1);
  assert.deepEqual(await readFile(join(root, prior.path)), priorBytes);
  oldSecondRow.rendering = JSON.parse(readCandidateRendering(root, secondRef));
  delete oldSecondRow.rendering_ref;
  const legacyCheck = state2.state.userRevisionChecks.at(-1);
  legacyCheck.inventory_fingerprint = fingerprintReadingFirst(oldSecondRow);
  const secondReceipt = await save(state2, 2);
  controller = await resume(secondReceipt);
  const migrated = compactReadingFirstCheckpoint(controller, snapshotReadingFirstRuntime(controller));
  assert.deepEqual(migrated.state.candidateInventories.map(row => row.rendering_ref), [firstRef, secondRef]);
  assert.deepEqual(migrated.state.userRevisionChecks.at(-1), legacyCheck);
  const third = await repair(second, 3);
  candidates.push(third);
  const state3 = snapshotReadingFirstRuntime(controller);
  const finalReceipt = await save(state3, 3);
  const resumed = await resume(finalReceipt);
  const resumedSnapshots = snapshotReadingFirstRuntime(resumed).state.candidateInventories;
  assert.deepEqual(resumedSnapshots.map(({ revision, presentation_fingerprint, inventory }) => ({ revision, presentation_fingerprint, inventory })),
    candidates.map((result, index) => ({ revision: index + 1, presentation_fingerprint: result.candidate.presentation_fingerprint, inventory: result.exported.inventory })));
  const capture = async controller => inspectReadingFirstPublicationSource(await captureReadingFirstPublicationSource({ controller }));
  const uninterrupted = await capture(controller), rebuilt = await capture(resumed);
  assert.deepEqual(rebuilt.candidate, uninterrupted.candidate);
  assert.equal(rebuilt.recipe.recipe_fingerprint, uninterrupted.recipe.recipe_fingerprint);
  for (const candidate of candidates) {
    assert.deepEqual(await readFile(join(candidate.exported.outputRoot, fixture.presentationCatalog.visuals[0].path)), firstFigure);
    for (const note of candidate.candidate.notes) {
      assert.ok(papers.includes(note.path));
      const bytes = await readFile(join(candidate.exported.outputRoot, note.path));
      const expected = candidate.exported.inventory.find(row => row.path === note.path);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.sha256);
      assert.equal(bytes.length, expected.byte_length);
    }
  }
  const baselinePlan = await prepareReadingFirstPublication({ controller, vaultRoot, evidenceMode: 'synthetic', resources: args.resources });
  const inputPath = join(root, 'restarted-publication-input.json');
  await writeFile(inputPath, JSON.stringify({ root, runId, vaultRoot, binding: fixture.binding, scientificInput: fixture.input,
    receipt: finalReceipt, resources: args.resources }));
  const runtimeUrl = new URL('../../scripts/v3/reading-first-runtime.mjs', import.meta.url).href;
  const brokerUrl = new URL('../../scripts/v3/owned-artifact-store.mjs', import.meta.url).href;
  const publicationUrl = new URL('../../scripts/v3/reading-first-publication.mjs', import.meta.url).href;
  const processResult = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import {readFileSync} from 'node:fs';
    import {buildReadingFirstHandoff,restoreReadingFirstRuntime} from ${JSON.stringify(runtimeUrl)};
    import {createOwnedArtifactBroker} from ${JSON.stringify(brokerUrl)};
    import {prepareReadingFirstPublication} from ${JSON.stringify(publicationUrl)};
    const {root,runId,vaultRoot,binding,scientificInput,receipt,resources}=JSON.parse(readFileSync(process.argv[1]));
    const broker=createOwnedArtifactBroker({control_actor_id:'controller',artifact_root:root,authorized_bindings:[],
      run_controls:[{run_id:runId,reading_first_binding:binding}]});
    const handoff=await buildReadingFirstHandoff({run:{run_id:runId},dispatchContext:broker.dispatchContext,artifactRoot:root,scientificInput});
    const restored=await restoreReadingFirstRuntime({handoff,runControl:{runId,artifactRoot:root,dispatchContext:broker.dispatchContext},checkpointReceipt:receipt});
    assert.equal(restored.ok,true,JSON.stringify(restored.errors));
    const {status,plan,business_writes}=await prepareReadingFirstPublication({controller:restored.controller,vaultRoot,evidenceMode:'synthetic',resources});
    console.log(JSON.stringify({status,hashes:plan.hashes,business_writes}));
  `, inputPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(processResult.status, 0, processResult.stderr);
  assert.deepEqual(JSON.parse(processResult.stdout), { status: 'dry_run', hashes: baselinePlan.plan.hashes, business_writes: 0 });
  const path = join(root, resumedSnapshots.at(-1).rendering_ref.path);
  await writeFile(path, 'corrupted candidate rendering');
  const damaged = await restoreReadingFirstRuntime({ handoff: args.handoff, runControl, checkpointReceipt: finalReceipt });
  assert.equal(damaged.ok, false);
  assert.equal(damaged.errors[0].code, 'READING_FIRST_CANDIDATE_RENDERING_INVALID');
  assert.equal(damaged.errors[0].details.path, path);
  assert.equal(snapshotReadingFirstRuntime(await resume(secondReceipt)).state.candidateInventories.length, 2);
});

test('changed resources and extra files reject reuse', async t => {
  const args=await setup(t); const first=await materializeConfiguredReadingCandidate(args);
  const changed=structuredClone(args.resources);
  changed[0]={path:changed[0].path,content:'changed source bytes'};
  await assert.rejects(materializeConfiguredReadingCandidate({...args,resources:changed,reuseExisting:true}),{code:'RF_PREVIEW_PDF_ORIGINAL_REQUIRED'});
  await writeFile(join(first.exported.outputRoot,'unexpected.txt'),'extra');
  await assert.rejects(materializeConfiguredReadingCandidate({...args,reuseExisting:true}),/APA_CONFIGURED_CANDIDATE_REUSE_MISMATCH/);
});
