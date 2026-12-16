import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createBridge } from '../bridge.mjs';
import { createRoles } from '../roles.mjs';

const checkout = fileURLToPath(new URL('../../../', import.meta.url));
const helper = join(checkout, 'test', 'v3', 'helpers', 'reading-first-publication-source-fixtures.mjs');
const reviewHelper = join(checkout,'test','v3','helpers','review-delivery.mjs');
const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const fixtureAgent = 'general';
const parentID = 'ses_bilingualparent';
const rolesOrder = ['evidence', 'methods', 'results', 'interpretation', 'scientific-reading', 'integration',
  'english-writer', 'translation', 'reading-editor', 'independent-verifier'];

async function createProject(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'APA 双语 '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const code = ['scripts', 'Schema', 'prompts', 'docs/apa-v3', 'Templates/apa-v3', 'config/opencode-go-models.json', 'package.json'];
  for (const name of code) {
    const path = join(directory, name);
    await mkdir(dirname(path), { recursive: true });
    await cp(join(checkout, name), path, { recursive: true, filter: source => basename(source) !== 'opencode-apa-plugin' });
  }
  await symlink(join(checkout, 'node_modules'), join(directory, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const parser = join(directory, 'fixture-mineru');
  const python = join(parser, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  await mkdir(dirname(python), { recursive: true });
  await writeFile(python, 'synthetic; no interpreter launched by this harness');
  await writeFile(join(parser, 'config.yaml'), 'synthetic');
  const dispatch = { tool: 'subagent', model_argument: null, effort_argument: null, instruction_argument: 'prompt',
    task_name_argument: 'description', fresh_context: null, fixed_arguments: { agent: fixtureAgent },
    result_handle: { source: 'text', pattern: 'sessionID: (ses_[A-Za-z0-9]+)' } };
  const hostProfile = { schema_version: 'apa-host-profile-1.0', host: 'opencode', detected_at: new Date().toISOString(),
    session: { model: 'fixture/local', reasoning_effort: null }, models: [{ model: 'fixture/local', reasoning_efforts: [] }],
    dispatch, sources: { session: 'system-context', models: 'tool-schema', dispatch: 'tool-schema' } };
  const writingSkills = ['nature-writing', 'nature-polishing', 'nature-shared', 'humanizer', 'humanizer-zh', 'stss'];
  const choice = { mode: 'follow-main' };
  await writeFile(join(directory, 'config', 'apa.local.json'), JSON.stringify({
    schema_version: 'apa-local-config-1.0', models: { science: choice, roles: Object.fromEntries([
      ...rolesOrder.slice(6), 'chinese-writer',
    ].map(role => [role, choice])) }, paths: { runs: 'runs', parse: 'parse', candidates: 'candidates' },
    parser: { runtime_home: parser }, reading: { presentation_mode: 'reading-editor' },
    writing_skills: Object.fromEntries(writingSkills.map(key => [key, { enabled: false }])),
    host: { name: 'opencode', dispatch },
  }));
  const observed = { status: 'pass', source: 'tool-declaration', reference: 'synthetic SDK fixture',
    method: 'fixture declaration', observation: 'declared by synthetic tool adapter' };
  const evidence = { current_host: { name: 'opencode', session_id: parentID, reference: 'synthetic parent' },
    dispatch: { source: 'tool-schema', tool: 'subagent', reference: 'synthetic OpenCode schema' },
    fresh_context: { source: 'host-docs', reference: 'synthetic OpenCode context', blank_context: true },
    file_read: observed, input: observed, results_tools: {
      python: { ...observed, path: python }, libraries: { ...observed, names: ['fitz'] }, visual_read: observed, file_read: observed,
    } };
  const clippings = join(directory, 'Clippings');
  await mkdir(clippings);
  const papers = await Promise.all(['河流队列','湖泊队列'].map(async (name,index)=>{
    const pdf = join(clippings,name+'.pdf');
    const supplement = join(clippings,(index===0 ? '湖泊附件名' : '河流附件名')+'.pdf');
    await writeFile(pdf,'Synthetic paper '+index+': fold thresholds 4 and 8, fixed threshold 6, 8 of 10 in a separate cohort.');
    await writeFile(supplement,'Synthetic supplement '+index+': methods appendix for '+name+'.');
    return {pdf,supplements:[supplement]};
  }));
  return {directory,papers,hostProfile,evidence};
}

function adaptHost(directory, main) {
  const bridge = createBridge({ directory, options: { nodePath: process.execPath } });
  const parentID = main.sessionID;
  const bindings = new Map([[parentID, main]]), sessions = new Map();
  const updateBinding = async (id, update) => {
    const next = await update(bindings.get(id));
    bindings.set(id, next);
    return next;
  };
  const ctx = { permission: { async assert(event) {
    assert.equal(await roles.authorize({ binding: bindings.get(event.sessionID), event }), true,
      'permission denied: ' + JSON.stringify(event));
  } } };
  let roles;
  const restartRoles = () => {
    roles = createRoles({ directory, ctx, bridge, loadBinding: async id => bindings.get(id), updateBinding,
      getSession: async id => sessions.get(id) });
  };
  restartRoles();
  const controller = () => bindings.get(parentID);
  const host = { ...batchHost(parentID), saveBinding: async value => bindings.set(parentID, value) };
  const invoke = operation => bridge.invoke({ operation, binding: controller(), host });
  return { bridge, bindings, controller, host, invoke, get roles() { return roles; }, sessions, restartRoles };
}

const model = {id:'local',providerID:'fixture'};
const batchHost = sessionID => ({sessionID,hostContext:{model},getSession:async id=>({id,model})});

async function prepareBatch(fixture,report) {
  const {directory,papers,hostProfile,evidence} = fixture;
  const bridge = createBridge({directory,options:{nodePath:process.execPath}});
  const runtimeEvent = sessionID => ({kind:'runtime-evidence',hostProfile,
    evidence:{...evidence,current_host:{...evidence.current_host,session_id:sessionID}}});
  const origin = {kind:'main',sessionID:parentID,activationConfirmed:true,activationMessageID:'bilingual-batch',
    sourcePaths:[papers[1].supplements[0],papers[0].pdf,papers[0].supplements[0],papers[1].pdf],papers,
    runtimeEvent:runtimeEvent(parentID),
    admittedMessages:[{messageID:'budget',text:'授权每篇阅读 8 次任务，总调用 14 次'}]};
  const { prepareReadingBatch } = await import(pathToFileURL(join(directory, 'scripts/v3/reading-batch.mjs')).href);
  const { simulatePreparse } = await import(pathToFileURL(join(checkout, 'test/v3/helpers/preparse-fixture.mjs')).href);
  const { markBatchOrigin } = await import('../bridge-batch.mjs');
  const prepared = await prepareReadingBatch({ vaultRoot: directory, batchId: 'bilingual-batch', papers,
    origin: {sessionID: parentID, activationMessageID: origin.activationMessageID},
    defaults: { authorizationId: 'bilingual-fixture-approved', maxCalls: 8, maxTotalCalls: 14, includeRepairs: true,
      enrichmentPolicy: { sources: [], allow_targeted_methods: false }, sessionContext: {model: 'fixture/local'}, hostProfile } });
  assert.ok(prepared.papers.every(row => row.status === 'prepared' && !row.startup_prompt), JSON.stringify(prepared));
  Object.assign(origin, { batchId: prepared.batch_id, runId: prepared.batch_id, batchPrepared: true, intakeProfile: prepared.intake_profile });
  await markBatchOrigin(directory, prepared.batch_id, parentID);
  const parserCalls = [];
  const markers = await Promise.all(prepared.papers.map(async row => JSON.parse(await readFile(join(row.run_root, 'reading-batch-run.json'), 'utf8'))));
  for (const marker of markers) await simulatePreparse(marker, {calls: parserCalls});
  const batch = await bridge.invoke({operation:'resume',binding:origin,host:batchHost(parentID)});
  assert.equal(batch.paper_count,2,JSON.stringify(batch));
  assert.ok(batch.papers.every(row=>row.status==='verified'),JSON.stringify(batch));
  report.batch = {id:batch.batch_id,order:batch.papers.map(row=>row.run_id)};
  const members = await Promise.all(batch.papers.map(async(row,index)=>{
    const sessionID = 'ses_bilingual' + (index+1);
    const host = batchHost(sessionID);
    const main = {kind:'main',sessionID,activationConfirmed:true,activationMessageID:'batch-member-'+(index+1),
      batchMember:{batchId:batch.batch_id,memberIndex:index+1},runtimeEvent:runtimeEvent(sessionID)};
    const invoke = operation => bridge.invoke({operation,binding:main,host});
    const created = await invoke('resume');
    assert.equal(created.run_id,row.run_id,JSON.stringify(created));
    const confirmed = await invoke('inspect-sources');
    assert.equal(confirmed.status,'sources-confirmed',JSON.stringify(confirmed));
    assert.equal(confirmed.first_page_extractions,0,JSON.stringify(confirmed));
    assert.deepEqual(main.sourcePaths,[papers[index].pdf,...papers[index].supplements]);
    const marker = markers[index];
    const action = created.action==='dispatch' ? created : await invoke('next');
    assert.equal(action.action,'dispatch',JSON.stringify({created,action}));
    return {directory,main,action,runRoot:main.runRoot,runId:main.runId,sources:marker.sources,
      placement:confirmed.basis,firstPageExtractions:confirmed.first_page_extractions};
  }));
  assert.deepEqual(parserCalls, papers.flatMap(row => [row.pdf, ...row.supplements]));
  assert.equal(new Set(members.map(row=>row.main.sessionID)).size,2);
  return members;
}

const fixturePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aX8AAAAASUVORK5CYII=', 'base64');

test('bilingual APA CLI: current two-member batch repairs, rechecks and prepares publication', async t => {
  try {
    await access(helper);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return t.skip('完整 APA checkout 提供 reading-first 双语夹具及会话 CLI。');
  }
  if (!process.env.APA_BILINGUAL_PLUGIN_TEST) return t.skip('Set APA_BILINGUAL_PLUGIN_TEST=1 in a full APA checkout.');
  const report = { status: 'fail', fixture: 'Synthetic source bytes, parse output, role output and host callbacks. Actual plugin bridge, role filesystem tools, Node 24 APA CLI and rendered candidates.',
    members:[] };
  try {
    const { reviewedReadingFirstFixture, originalLanguageFixture, originalLanguageFixtureViews } = await import(pathToFileURL(helper).href);
    const {fixtureKnowledgeHandoff,fixtureReviewDelivery,fixtureRelatedOutcomes} = await import(pathToFileURL(reviewHelper).href);
    const { readingFirstViewsFingerprint } = await import(pathToFileURL(join(checkout, 'scripts/v3/reading-first-editor.mjs')).href);
    const project = await createProject(t);
    const members = await prepareBatch(project,report);
    const results = await Promise.allSettled(members.map(f=>{
      const member = {run_id:f.runId,session_id:f.main.sessionID,source_sha256:f.sources.map(source=>source.sha256),
        placement:f.placement,first_page_extractions:f.firstPageExtractions,roles:[],pauses:[],checks:[]};
      report.members.push(member);
      return runBilingual(t, f, member,{reviewedReadingFirstFixture,originalLanguageFixture,originalLanguageFixtureViews,readingFirstViewsFingerprint,
        fixtureKnowledgeHandoff,fixtureReviewDelivery,fixtureRelatedOutcomes});
    }));
    const failures = results.filter(row=>row.status==='rejected');
    if (failures.length) throw new AggregateError(failures.map(row=>row.reason),failures.map(row=>String(row.reason)).join('; '));
    const {directory} = project;
    const official = async () => {
      const result = {};
      for (const name of ['Wiki','Figures','.apa-v3/phase22']) {
        try {
          const files=await readdir(join(directory,name),{recursive:true,withFileTypes:true});
          result[name]=Object.fromEntries(await Promise.all(files.filter(file=>file.isFile()).map(async file=>{
            const path=join(file.parentPath,file.name);
            return [relative(directory,path),sha(await readFile(path))];
          })));
        } catch (error) { if(error.code!=='ENOENT') throw error; result[name]=null; }
      }
      return result;
    };
    const before = await official();
    const {stdout,stderr} = await promisify(execFile)(process.execPath,[join(directory,'scripts','v3','reading-first-publication-queue-cli.mjs'),
      'prepare','--batch',report.batch.id,'--vault-root',directory,'--evidence-mode','synthetic'],
    {cwd:directory,encoding:'utf8',maxBuffer:10*1024*1024});
    const prepared = JSON.parse(stdout);
    report.publication = {status:prepared.status,selection:prepared.selection,members:prepared.members,
      proposal_sha256:prepared.proposal_sha256,metrics:prepared.preparation_metrics,cli_stderr:stderr,
      business_writes:prepared.business_writes,model_calls:prepared.model_calls};
    assert.equal(prepared.status,'awaiting_approval',JSON.stringify(prepared.members));
    assert.deepEqual(prepared.proposal.entries.map(row=>row.input.run),report.batch.order);
    assert.deepEqual(prepared.members.map(row=>row.status),['ready','ready']);
    assert.equal(new Set(prepared.members.map(row=>row.paper_id)).size,2);
    assert.ok(prepared.proposal.entries.every(row=>row.input.resources.length>=1));
    assert.deepEqual(await official(),before);
    assert.equal(prepared.business_writes,0);
    assert.equal(prepared.model_calls,0);
    report.publication.official_bytes_unchanged = true;
    report.status = 'pass';
  } catch (error) {
    report.error = String(error);
    throw error;
  } finally {
    if (process.env.APA_BILINGUAL_PLUGIN_REPORT) await writeFile(process.env.APA_BILINGUAL_PLUGIN_REPORT, JSON.stringify(report, null, 2) + '\n');
  }
});

async function runBilingual(t,f,report,{reviewedReadingFirstFixture,originalLanguageFixture,originalLanguageFixtureViews,readingFirstViewsFingerprint,
  fixtureKnowledgeHandoff,fixtureReviewDelivery,fixtureRelatedOutcomes}) {
    const h = adaptHost(f.directory,f.main);
    const {directory,runRoot,runId,sources} = f;
    const source = sources[0];
    const parentID = f.main.sessionID;
    const figurePath = 'Figures/' + runId + '/figure.png';
    const template = await reviewedReadingFirstFixture(t, { instructionProfile: 'configured-reading-2.4', figurePath });
    const views = originalLanguageFixtureViews(template.views, template.presentationCatalog, 'en');
    template.editor.views_fingerprint = readingFirstViewsFingerprint(views);
    const editorFixed = structuredClone(template.editor);
    editorFixed.languages.en.overview[0].text = 'Use the first comparison group for the held-out analysis.';
    editorFixed.languages['zh-CN'].overview[0].text = '留出分析采用第一比较组。';
    template.editor.languages.en.overview[0].text = 'Use the second comparison group for the held-out analysis.';
    template.editor.languages['zh-CN'].overview[0].text = '留出分析采用第二比较组。';
    const presentation = originalLanguageFixture(template.presentationCatalog, 'en');
    presentation.source_pdf = 'Clippings/' + basename(source.path);
    presentation.sources = sources.map((row,index)=>({id:row.id,path:'Clippings/'+basename(row.path),kind:index?'supplement':'main'}));
    presentation.visuals = presentation.visuals.map(visual => ({ ...visual, source_id: 'paper', locator: { kind: 'pdf-page', page: 1 } }));
    const resourcesRoot = join(runRoot, 'resources', 'results');
    const image = join(resourcesRoot, 'figure.png');
    // The visual producer is a deterministic fixture. Evidence page rendering is checked by the live host pipeline.
    await mkdir(resourcesRoot, { recursive: true });
    await writeFile(image, fixturePng);
    const manifest = JSON.stringify({ version: 'reading-resources-1.0', resources: presentation.visuals.map(visual => ({
      id: visual.id, path: visual.path, source_id: source.id, source_path: image, sha256: sha(fixturePng),
      byte_length: fixturePng.length, parent: source, locator: visual.locator,
    })) });
    const ref = { path: join(runRoot, 'science', 'results-resources.json'), resources_root: resourcesRoot,
      sha256: sha(manifest), byte_length: Buffer.byteLength(manifest) };
    const controlOutside = join(directory, 'isolated sibling '+runId+'.json');
    await writeFile(controlOutside, '{"protected":true}');
    let action = f.action, reviewedCandidateRoot;
    let turn = 0;
    for (;turn < 24;turn++) {
      if (action.action === 'complete') break;
      if (action.action === 'await-user') {
        const { pause } = await h.bridge.inspectPause(h.controller());
        assert.equal(pause.run_id, runId);
        await assert.rejects(h.bridge.consumePause(h.controller(), {messageID:'wrong-'+turn, sessionID:parentID+'other',
          text:'继续',pauseID:pause.pause_id},h.host),{code:'APA_OPENCODE_PAUSE_REPLY_INVALID'});
        assert.equal((await h.bridge.inspectPause(h.controller())).pause.pause_id,pause.pause_id);
        action = await h.bridge.consumePause(h.controller(), { messageID: 'reply-' + turn, sessionID: parentID,
          text: '继续', pauseID: pause.pause_id }, h.host);
        report.pauses.push({ boundary: pause.boundary_id, next: action.action });
        continue;
      }
      if (action.kind === 'render-assets') {
        report.render = await h.invoke('render-assets');
        action = await h.invoke('next');
        continue;
      }
      assert.equal(action.action, 'dispatch', JSON.stringify(action));
      const descriptor = await h.bridge.inspectAction(h.controller(), action);
      const role = descriptor.assignment.role;
      if (action.role !== undefined) assert.equal(action.role, role);
      const instruction = action.arguments.prompt;
      const blocks = (await readFile(instruction,'utf8')).trimEnd().split(/\r?\n\r?\n/);
      const packet = JSON.parse(blocks.at(-1).startsWith('Write only the assigned complete JSON to: ') ? blocks.at(-2) : blocks.at(-1));
      const toolEvent = { sessionID: parentID, agent: 'build', id: 'call-' + turn, messageID: 'msg-' + turn,
        tool: 'subagent', input: action.arguments };
      const row = { role, task: descriptor.assignment.task_id, action_id: action.action_id, reads: [] };
      report.roles.push(row);
      assert.equal(await h.roles.authorize({ binding: h.controller(), event: toolEvent }), true);
      await h.roles.before({ binding: h.controller(), event: toolEvent });
      const childID = parentID + 'child' + turn;
      const childSession = { id: childID, parentID, agent: fixtureAgent };
      h.sessions.set(childID, childSession);
      const binding = await h.roles.onPrompt({ session: childSession, parentBinding: h.controller(),
        event: { messageID: 'child-' + turn, prompt: { text: 'You are a subagent spawned by another session.\n' + instruction } } });
      assert.equal(binding.scope.role, role);
      let callNumber = 0;
      const tool = (operation, args = {}) => h.roles.operate({ binding, operation, args,
        context: { id: operation + '-' + (++callNumber), messageID: 'child-' + turn, sessionID: childID, agent: fixtureAgent } });
      const read = async (path, verify) => {
        const result = await tool('read-assignment', { path });
        verify?.(result);
        row.reads.push(relative(directory, path).replaceAll('\\','/'));
        return result;
      };
      const instructionResponse = await read(instruction);
      assert.equal(typeof JSON.parse(instructionResponse.content).text, 'string');
      const denied = async call => {
        const receipt = JSON.parse((await call).content);
        assert.equal(receipt.status, 'rejected', JSON.stringify(receipt));
        assert.ok(['APA_ROLE_PATH_DENIED','APA_ROLE_STRUCTURED_REVISION_REQUIRED'].includes(receipt.code),JSON.stringify(receipt));
      };
      await denied(tool('read-assignment', { path: controlOutside }));
      await denied(tool('write-output', { path: controlOutside, content: '{}' }));

      let output;
      if (rolesOrder.slice(0,6).includes(role)) {
        const upstream = template.handoff.science.find(item => item.receipt.role === role).content;
        output = { role, text: 'synthetic',
          ...(upstream.source_abstract ? { source_abstract: upstream.source_abstract } : {}),
          ...(upstream.result_modules ? { result_modules: upstream.result_modules } : {}),
          ...(upstream.method_steps ? { method_steps: upstream.method_steps } : {}) };
        if (role === 'results') {
          await tool('write-output', { path: join(runRoot, 'native', 'results-resources.json'), content: manifest });
          output.resource_manifest = ref;
        }
        if (role === 'integration') Object.assign(output, { presentation, visual_handoff: { resource_manifest: ref },
          knowledge_handoff:fixtureKnowledgeHandoff(presentation) });
      } else if (role === 'english-writer') {
        for (const science of ['results', 'interpretation']) {
          await read(join(runRoot,'science',science+'.json'), result => assert.match(result.content,/result_modules/));
        }
        await read(image, result => assert.match(result.content[0].uri, /^data:image\/png;base64,/));
        output = views.find(view => view.language === 'en');
      } else if (role === 'translation') {
        for (const key of ['source_view_path','translation_context_path']) await read(join(runRoot, descriptor.assignment[key]));
        await denied(tool('write-output', { path: join(runRoot, descriptor.assignment.progress_path), content: '{}' }));
        output = views.find(view => view.language === 'zh-CN');
      } else if (role === 'reading-editor') {
        assert.equal(packet.revision_submission_profile,'reading-revision-1.4');
        for (const language of ['en','zh-CN']) {
          await read(join(runRoot,'reading',language+'.json'), result => assert.match(result.content, /sections/));
        }
        await read(image, result => assert.match(result.content[0].uri, /^data:image\/png;base64,/));
        output = template.editor;
      } else if (role === 'independent-verifier') {
        assert.equal(packet.revision_submission_profile,'reading-revision-1.4');
        reviewedCandidateRoot=descriptor.candidateRoot;
        const readObject = async (args, ref) => {
          const first = JSON.parse((await tool('read-assignment',{...args,reason:'Check the rendered comparison against the synthetic source.',limit:3})).content);
          assert.equal(first.content_fingerprint,ref.sha256,JSON.stringify(first));
          assert.ok(first.text);
          return first;
        };
        const overall = packet.review_scope==='overall';
        const notes = packet.review_materials.filter(item=>item.kind==='note');
        for (const item of notes) await readObject({material_id:item.id},item.content_ref);
        row.note_count = notes.length;
        assert.equal(notes.length,2);
        if (overall) {
          assert.ok(packet.review_materials.some(row=>row.kind==='knowledge'));
          const issue = {severity:'material',kind:'editor-overview',repair_owner:'editor',
            detail:'The overview gives the wrong comparison group.',original_observation:'Group B',supported_meaning:'Group A',
            affected_languages:['en','zh-CN'],evidence_location:'Figure 1',completion_condition:'Name the first comparison group.',
            repair_scope:{status:'located',section_ids:['findings'],knowledge_ids:[],visual_ids:[],editor_fields:[]},
            repair_requirements:['en','zh-CN'].map(language=>({requirement_id:'overview-'+language,repair_owner:'editor',
              target:{kind:'section',id:'findings',language},completion_condition:'Name the first comparison group in the '+language+' overview.'})),
          };
          output={...template.review,...fixtureReviewDelivery(packet,[issue]),issues:[issue]};
        } else {
          assert.equal(packet.review_scope,'local');
          assert.ok(packet.review_read_targets.length);
          h.restartRoles();
          for (const {review_receipt_fingerprint,issue_id,target_id,content_ref} of packet.review_read_targets) {
            await readObject({review_receipt_fingerprint,issue_id,target_id},content_ref);
          }
          row.changed_targets_read=packet.review_read_targets.length;
          output={...template.review,...fixtureReviewDelivery(packet),issue_outcomes:packet.review_issue_refs.map(ref=>({
            review_receipt_fingerprint:ref.review_receipt_fingerprint,issue_id:ref.issue_id,
            evidence_location:ref.evidence_location,finding:ref.completion_condition,status:'resolved',issue_ids:[],
            ...fixtureRelatedOutcomes(packet,ref),
            requirement_outcomes:ref.requirements.map(requirement=>{
              const target=packet.review_read_targets.find(row=>row.issue_id===ref.issue_id &&
                row.review_receipt_fingerprint===ref.review_receipt_fingerprint &&
                row.requirement_ids.includes(requirement.requirement_id));
              return {requirement_id:requirement.requirement_id, target_id:target.target_id,
                content_fingerprint:target.content_ref.sha256,
                status:'resolved',finding:requirement.completion_condition,evidence_location:ref.evidence_location};
            }),
          }))};
        }
      }
      assert.ok(output, role);
      const native = join(runRoot, descriptor.assignment.native_path);
      if (role==='english-writer') {
        const invalid = JSON.parse((await tool('write-output',{path:binding.scope.draftPath,content:'{'})).content);
        assert.equal(invalid.code,'APA_ROLE_OUTPUT_INVALID',JSON.stringify(invalid));
        row.injected_error = invalid.code;
        await assert.rejects(access(binding.scope.draftPath),{code:'ENOENT'});
      }
      const revision = role==='reading-editor' && binding.scope.structuredRevision;
      const saved = revision ? JSON.parse((await tool('submit-output',{
        base_fingerprint:JSON.parse((await tool('describe-assignment')).content).revision_base,
        field_updates:['en','zh-CN'].map(language=>({path:['languages',language,'overview',0,'text'],
          value:editorFixed.languages[language].overview[0].text})),
      })).content) : JSON.parse((await tool('write-output', { path: binding.scope.draftPath, content: JSON.stringify(output) })).content);
      assert.notEqual(saved.status, 'rejected', JSON.stringify(saved));
      if (role==='english-writer') {
        const stale = JSON.parse((await tool('check-output',{base_fingerprint:'sha256:'+'0'.repeat(64)})).content);
        assert.equal(stale.code,'APA_ROLE_REVISION_STALE',JSON.stringify(stale));
        row.stale_precheck = stale.code;
        h.restartRoles();
        await assert.rejects(access(native),{code:'ENOENT'});
      }
      const checked = JSON.parse((await tool('check-output')).content);
      assert.equal(checked.status, 'ready-for-collection', JSON.stringify(checked));
      if (revision) assert.equal(checked.declarations,2);
      row.checked = checked.status;
      row.native = relative(runRoot, native).replaceAll('\\','/');
      if (role === 'translation') {
        const response = JSON.parse((await tool('translation-checkpoint')).content);
        const progress = response.progress ?? response;
        for (const key of ['remaining_sections', 'remaining_knowledge', 'remaining_presentation_text'])
          assert.deepEqual(progress[key], [], JSON.stringify(progress));
        row.checkpoint = true;
      }
      await h.roles.after({ binding: h.controller(), event: { ...toolEvent, status: 'completed', result: {
        content: [{ type: 'text', text: 'Synthetic subagent callback (sessionID: ' + childID + ').' }],
        metadata: { sessionID: childID, status: 'running' },
      } } });
      h.sessions.set(childID, { ...childSession, outcome: 'succeeded', time: { idle: Date.now() + 1 } });
      const accepted = JSON.parse((await h.roles.operate({ binding: h.controller(), operation: 'collect',
        args: { action_id: action.action_id } })).content);
      assert.deepEqual(accepted, [{ action_id: action.action_id, status: 'accepted' }]);
      if (role==='english-writer') {
        const replayed = JSON.parse((await h.roles.operate({binding:h.controller(),operation:'collect',args:{action_id:action.action_id}})).content);
        assert.deepEqual(replayed,accepted);
        row.replay_kept_receipt = true;
      }
      row.accepted = true;
      action = await h.invoke('next');
    }
    assert.equal(action.status, 'reading_complete', JSON.stringify(action));
    assert.deepEqual(report.roles.map(row => row.role), [...rolesOrder,'reading-editor','independent-verifier']);
    assert.deepEqual(report.pauses.map(row=>row.boundary),['methods-results-accepted','before-review']);
    assert.ok(reviewedCandidateRoot);
    const candidate = reviewedCandidateRoot;
    const files = await readdir(candidate, { recursive: true });
    const notes = files.filter(path => /Wiki[\\/](?:sources|translations)[\\/].*\.md$/u.test(path));
    assert.equal(notes.length, 2);
    const [en, zh] = await Promise.all([
      readFile(join(candidate, notes.find(path => /sources/u.test(path))), 'utf8'),
      readFile(join(candidate, notes.find(path => /translations/u.test(path))), 'utf8'),
    ]);
    assert.match(en, /8 of 10/);
    assert.match(zh, /10 名参与者中，有 8 人/);
    assert.match(en,/Use the first comparison group for the held-out analysis/);
    assert.match(zh,/留出分析采用第一比较组/u);
    assert.doesNotMatch(en,/Use the second comparison group for the held-out analysis/);
    assert.doesNotMatch(zh,/留出分析采用第二比较组/u);
    assert.match(en, /figure\.png/);
    assert.match(zh, /figure\.png/);
    assert.equal(await readFile(controlOutside,'utf8'), '{"protected":true}');
    report.final = { status: action.status, publishable: action.publishable, budget: action.summary?.budget,
      notes: notes.map(path => path.replaceAll('\\','/')), note_sha256: [sha(en),sha(zh)] };
    report.checks.push('two notes contain registered figure and same comparison', 'adjacent fixture never modified');
}
