import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { exportReadingAction } from '../../scripts/v3/reading-session-cli.mjs';
import * as sessionApi from '../../scripts/v3/reading-session.mjs';
import { auditControllerLog } from '../../scripts/v3/reading-controller-audit.mjs';
import { readingFirstViewsFingerprint } from '../../scripts/v3/reading-first-editor.mjs';
import { originalLanguageFixture, originalLanguageFixtureViews, reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';
import { freezeLegacyCompaction, freezeReadingRevision } from './helpers/frozen-configured-reading.mjs';
import { claimFixtureReading } from './helpers/preparse-fixture.mjs';
import { fixtureKnowledgeHandoff } from './helpers/review-delivery.mjs';

const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
test('action export is stable and preserves full identity', async () => {
 const dir=await mkdtemp(join(tmpdir(),'apa-action-'));
 const action={action:'dispatch',action_id:'a/../unsafe'.repeat(30),arguments:{x:1}};
 const p=await exportReadingAction(dir,action); assert.equal(await exportReadingAction(dir,action),p);
 assert.deepEqual(JSON.parse(await readFile(p,'utf8')),action);
 await assert.rejects(exportReadingAction(dir,{...action,arguments:{x:2}}));
 await writeFile(p, JSON.stringify({action_id:'foreign'}));
 await assert.rejects(exportReadingAction(dir,action),/READING_EXPORT_CONFLICT/);
 assert.deepEqual(JSON.parse(await readFile(p,'utf8')),{action_id:'foreign'});
});
test('audit reads structured thread entries and excludes foreign threads', async () => {
 const dir=await mkdtemp(join(tmpdir(),'apa-audit-')), p=join(dir,'thread.json');
 const data={thread:{id:'thread-a',turns:[{stage:'science',items:[{type:'imageView',path:'a.png',timestamp:'2026-01-01T00:00:00Z'},{thread_id:'thread-b',type:'imageView',path:'foreign.png'}]}]}};
 await writeFile(p,JSON.stringify(data,null,2));
 const result=await auditControllerLog({logPath:p,threadId:'thread-a'});
 assert.deepEqual(result.events.map(e=>e.object),['a.png']);
 assert.equal(result.events[0].stage,'science');
 await writeFile(p,JSON.stringify([{type:'imageView',path:'unscoped.png'}]));
 assert.notEqual((await auditControllerLog({logPath:p,threadId:'thread-a'})).coverage,'complete');
});
test('read_thread page has sibling turns and reports partial coverage', async () => {
 const dir=await mkdtemp(join(tmpdir(),'apa-audit-')), p=join(dir,'thread.json');
 const data={schemaVersion:1,thread:{id:'thread-a',kind:'codex',hostId:'local'},page:{order:'newest_first',hasMore:true},turns:[{id:'turn-1',startedAt:1793445234,items:[{type:'imageView',id:'exec-1',path:'sample.png'},{type:'mcpToolCall',tool:'exec',arguments:{code:'await tools.view_image({path:"other.png"})'}},{thread_id:'thread-b',type:'imageView',path:'foreign.png'}]}]};
 await writeFile(p,JSON.stringify(data));
 const result=await auditControllerLog({logPath:p,threadId:'thread-a'});
 assert.deepEqual(result.events.map(e=>e.object),['sample.png','other.png']);
 assert.equal(result.coverage,'incomplete');
 assert.equal(result.events[0].timestamp,1793445234);
});
test('audit scopes calls to thread and reports damaged coverage', async () => {
 const dir=await mkdtemp(join(tmpdir(),'apa-audit-')), p=join(dir,'log.jsonl');
 const rows=[{type:'session_meta',payload:{id:'thread-a'}},{timestamp:'2026-01-01T00:00:00Z',type:'response_item',payload:{type:'function_call',name:'functions.exec',arguments:JSON.stringify({code:'await tools.view_image({path:"a.png"})'})}},{thread_id:'thread-b',type:'imageView',path:'b.png'}];
 await writeFile(p,rows.map(JSON.stringify).join('\n'));
 const result=await auditControllerLog({logPath:p,threadId:'thread-a'}); assert.equal(result.events.length,1); assert.equal(result.events[0].object,'a.png');
 await writeFile(p,rows.map(JSON.stringify).join('\n')+'\n{broken');
 assert.equal((await auditControllerLog({logPath:p,threadId:'thread-a'})).coverage,'incomplete');
 await writeFile(p,[...rows,{thread_id:'thread-a',type:'response_item',payload:{type:'unrecognized_operation'}}].map(JSON.stringify).join('\n'));
 assert.equal((await auditControllerLog({logPath:p,threadId:'thread-a'})).coverage,'incomplete');
 assert.notEqual((await auditControllerLog({logPath:join(dir,'missing'),threadId:'thread-a'})).coverage,'complete');
});

async function cliFixture(t, { verifiedReply = false, presentationMode = 'reading-editor' } = {}) {
 const { rm, symlink } = await import('node:fs/promises');
 const { execFile } = await import('node:child_process');
 const { promisify } = await import('node:util');
 const run=promisify(execFile), root=await mkdtemp(join(tmpdir(),'apa-cli-recovery-'));
 t.after(() => rm(root, { recursive: true, force: true }));
 await symlink(join(process.cwd(), 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
 await mkdir(join(root,'config'),{recursive:true});
 const parser=join(root,'mineru'), bin=join(parser,'venv',process.platform==='win32'?'Scripts':'bin');
 await mkdir(bin,{recursive:true});
 await writeFile(join(bin,process.platform==='win32'?'python.exe':'python'),'synthetic');
 await writeFile(join(parser,'config.yaml'),'synthetic');
 const dispatch={tool:'Agent',model_argument:'model',effort_argument:'effort',instruction_argument:'prompt',task_name_argument:'description',fresh_context:null,result_handle:{source:'text',pattern:'"agent_id":"([^"]+)"'}};
 if (verifiedReply) Object.assign(dispatch, { tool: 'collaboration.spawn_agent', instruction_argument: 'message', task_name_argument: 'task_name', fresh_context: { argument: 'fork_turns', value: 'none' } });
 const profile={schema_version:'apa-host-profile-1.0',host:verifiedReply?'codex':'test-host',detected_at:'2026-10-30T10:00:00Z',session:{model:'m',reasoning_effort:'high'},models:[{model:'m',reasoning_efforts:['high']}],dispatch,sources:{session:'system-context',models:'tool-schema',dispatch:'tool-schema'}};
 const choice={mode:'explicit',model:'m',reasoning_effort:'high'};
 const config={schema_version:'apa-local-config-1.0',models:{science:choice,overrides:{},roles:Object.fromEntries(['english-writer','chinese-writer','translation','reading-editor','independent-verifier'].map(role=>[role,choice]))},paths:{runs:'runs',parse:'parse',candidates:'candidates'},parser:{runtime_home:parser},reading:{source_language:'en',presentation_mode:'reading-editor'},writing_skills:Object.fromEntries(['nature-writing','nature-polishing','nature-shared','humanizer','humanizer-zh','stss'].map(key=>[key,{enabled:false}])),host:{name:profile.host,dispatch}};
 config.reading.presentation_mode = presentationMode;
 await writeFile(join(root,'config','apa.local.json'),JSON.stringify(config));
 await mkdir(join(root,'Clippings'),{recursive:true});
 const bytes=Buffer.from('synthetic source'), source=join(root,'Clippings','paper.pdf'); await writeFile(source,bytes);
 const scientificInput={profile:'reading-first-1.0',identity:{run_id:'run',paper_id:'pap_'+'a'.repeat(32)},sources:[{id:'paper',path:source,sha256:digest(bytes),byte_length:bytes.length}],context:'synthetic',role_artifacts:['evidence','methods','results','interpretation','scientific-reading','integration']};
 const evidence={current_host:{name:profile.host,reference:'test session',session_id:'12345678-1234-4abc-8abc-123456789abc'},dispatch:{source:'tool-schema',tool:dispatch.tool,reference:'test schema'},fresh_context:{source:'host-docs',reference:'test host docs',blank_context:true},file_read:{status:'pass',reference:'test read'},input:{status:'pass',reference:'test source and parser'}};
 if (verifiedReply) evidence.fresh_context = { source: 'tool-schema', reference: 'test schema', ...dispatch.fresh_context };
 const capability={status:'pass',source:'observed',reference:'synthetic fixture',method:'synthetic probe',observation:'available'};
 evidence.results_tools={python:{...capability,path:join(bin,process.platform==='win32'?'python.exe':'python')},libraries:{...capability,names:['fitz']},file_read:{...capability},visual_read:{...capability}};
 const options={repoRoot:root,runId:'run',scientificInput,sourceLanguage:'en',authorizationId:'test',deadline:'2099-01-01T00:00:00Z',maxCalls:presentationMode==='writer'?6:8,maxTotalCalls:14,sessionContext:{model:'m',effort:'high'},hostProfile:profile,evidence,includeRepairs:true};
 const optionsPath=join(root,'options.json'); await writeFile(optionsPath,JSON.stringify(options));
 const cli=join(process.cwd(),'scripts/v3/reading-session-cli.mjs');
 const prepare = async (target = cli) => {
  const checkout = dirname(dirname(dirname(target)));
  const pending = JSON.parse(await readFile(optionsPath, 'utf8'));
  await writeFile(optionsPath, JSON.stringify(await claimFixtureReading(pending, { checkout })));
 };
 return { root, run, cli, optionsPath, profile, evidence, prepare };
}

test('CLI export failure leaves the issued intent for cross-process reconciliation', async t => {
 const { root, run, cli, optionsPath, profile, evidence, prepare } = await cliFixture(t);
 await prepare();
 const blocked=join(root,'blocked'); await writeFile(blocked,'file');
 const runRoot=join(root,'runs','run');
 await assert.rejects(run(process.execPath,[cli,'create','--input',optionsPath,'--export-dir',blocked]), error => {
  assert.match(error.stderr, /EEXIST|ENOTDIR/);
  return true;
 });
 const restored=JSON.parse((await run(process.execPath,[cli,'resume','--run-root',runRoot,'--export-dir',join(root,'export')])).stdout);
 assert.equal(restored.kind,'runtime-evidence');
 const eventPath=join(root,'event.json'); await writeFile(eventPath,JSON.stringify({kind:'runtime-evidence',hostProfile:profile,evidence}));
 await run(process.execPath,[cli,'event','--run-root',runRoot,'--input',eventPath]);
 const result=JSON.parse((await run(process.execPath,[cli,'next','--run-root',runRoot,'--runtime-input',eventPath,'--export-dir',join(root,'export')])).stdout);
 assert.equal(result.action,'reconcile');
 assert.equal(result.role,'evidence');
});

test('CLI rejects a missing export directory before recording any intent', async t => {
 const { lstat } = await import('node:fs/promises');
 const { root, run, cli, optionsPath, prepare } = await cliFixture(t);
 await assert.rejects(run(process.execPath,[cli,'create','--input',optionsPath]), error => { assert.match(error.stderr, /READING_CLI_EXPORT_DIRECTORY_REQUIRED/); return true; });
 await assert.rejects(lstat(join(root,'runs','run')), { code: 'ENOENT' });
 await prepare();
 const created=JSON.parse((await run(process.execPath,[cli,'create','--input',optionsPath,'--export-dir',join(root,'export')])).stdout);
 assert.equal(created.action,'dispatch');
});

async function boundaryFixture(t, transport = 'cli', options) {
 const f = await cliFixture(t, options);
 const runRoot = join(f.root, 'runs', 'run'), exportDir = join(f.root, 'exports');
 const runtimeInput = join(f.root, 'runtime.json'), eventInput = join(f.root, 'event.json');
 const runtimeEvent = { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence };
 await writeFile(runtimeInput, JSON.stringify(runtimeEvent));
 let session;
 const invoke = async (command, ...args) => JSON.parse((await f.run(process.execPath, [f.cli, command, ...args])).stdout);
 const next = async (command = 'next', ...args) => {
  if (transport === 'cli') return invoke(command, '--run-root', runRoot, '--export-dir', exportDir, '--runtime-input', runtimeInput, ...args);
  if (command === 'resume') {
   session = await sessionApi.resumeReadingSession({ runRoot });
   await sessionApi.recordReadingEvent(session, runtimeEvent);
  }
  return sessionApi.nextReadingAction(session, args[0]);
 };
 const inspect = () => transport === 'cli' ? invoke('inspect-pause', '--run-root', runRoot) : sessionApi.inspectReadingPause(session);
 const reply = async (pauseReply, command = 'next') => {
  if (transport === 'api') return next(command, { pauseReply });
  const path = join(f.root, 'reply.json');
  await writeFile(path, JSON.stringify(pauseReply));
  return next(command, '--pause-reply', path);
 };
 const event = async (input, ...args) => {
  if (transport === 'api') return sessionApi.recordReadingEvent(session, input);
  await writeFile(eventInput, JSON.stringify(input));
  return invoke('event', '--run-root', runRoot, '--input', eventInput, '--runtime-input', runtimeInput, ...args);
 };
 const observe = async (action, name) => {
  const { action_id, run_id, input_fingerprint, port } = action;
  let observation = { action_id, run_id, input_fingerprint, port, tool_call: { name: action.host_action, arguments: action.arguments } };
  const rawText = JSON.stringify({ agent_id: 'synthetic-' + name });
  const rawResult = join(f.root, `role-result-${name}.txt`);
  await writeFile(rawResult, rawText);
  if (transport === 'api') observation = { ...observation, raw_result_text: rawText,
   evidence: { kind: 'raw', capture: 'direct', sha256: digest(rawText).slice(7), source_reference: rawResult } };
  const raw = ['--raw-result', rawResult, '--export-dir', exportDir];
  await event({ kind: 'host_observation', action_id, observation }, ...raw);
  return async value => {
   await mkdir(join(runRoot, 'native'), { recursive: true });
   await writeFile(join(runRoot, 'native', name + '.json'), JSON.stringify(value));
   return event({ kind: 'result', action_id, observation }, ...raw);
  };
 };
 const accept = async (action, name, value) => {
  if (name === 'evidence') {
   const locator = { source_id: 'paper', locator: { kind: 'pdf-page', page: 1 } };
   value = { source_abstract: { status: 'reported', text: 'Synthetic evidence.', source: locator },
    result_modules: [{ id: 'synthetic-result', sources: [locator] }], ...value };
  }
  return (await observe(action, name))(value);
 };
 const create = async cli => {
  cli ??= options?.newPolicy ? f.cli : join(await copiedRuntime(f), 'scripts/v3/reading-session-cli.mjs');
  await f.prepare(cli);
  if (transport === 'cli') return JSON.parse((await f.run(process.execPath, [cli, 'create', '--input', f.optionsPath, '--export-dir', exportDir])).stdout);
  session = await sessionApi.createReadingSession(JSON.parse(await readFile(f.optionsPath, 'utf8')));
  return next();
 };
 return { ...f, runRoot, exportDir, invoke, next, inspect, reply, event, observe, accept, create, runtimeInput };
}

async function copiedRuntime(f, { legacy = false } = {}) {
 const runtime = join(f.root, 'runtime-checkout');
 for (const path of ['scripts', 'Schema', 'prompts', 'Templates/apa-v3', 'docs/apa-v3', 'package.json', 'config/opencode-go-models.json']) {
  const dest = join(runtime, path);
  await mkdir(dirname(dest), { recursive: true });
  await cp(join(process.cwd(), path), dest, { recursive: true });
 }
 await freezeLegacyCompaction(runtime, legacy ? 'boundary-reminders-2.0' : 'boundary-reminders-3.0');
 await freezeReadingRevision(runtime, 'reading-revision-1.2');
 return runtime;
}

async function ownedBytes({ root, runRoot, exportDir }) {
 const paths = [runRoot, exportDir, join(root, 'candidates'), join(root, '.tmp'), join(root, '.runtime', 'apa-code-refs')];
 const fingerprints = await Promise.all(paths.map(async path => {
  const files = await readdir(path, { recursive: true, withFileTypes: true }).catch(error => {
   if (error.code !== 'ENOENT') throw error;
   return [];
  });
  return Promise.all(files.map(async item => {
   const file = join(item.parentPath, item.name);
   return [relative(root, file), item.isFile() ? digest(await readFile(file)) : 'directory'];
  }));
 }));
 return fingerprints.flat().sort((a, b) => a[0].localeCompare(b[0]));
}

const continueReply = ({ run_id, boundary_id, pause_id }) => ({ run_id, boundary_id, pause_id,
 user_reply: '继续', mode: 'relayed', host_session_id: '12345678-1234-4abc-8abc-123456789abc', message_ref: `synthetic-reply-${boundary_id}` });

async function hostReply(f, reminder) {
 const directory = join(f.root, 'codex-home', 'sessions', '2026', '12', '04');
 const wrongDirectory = join(f.root, 'codex-home', 'sessions', '2026', '12', '03');
 await mkdir(directory, { recursive: true });
 await mkdir(wrongDirectory, { recursive: true });
 const path = join(directory, 'rollout-2026-12-04T01-00-00-' + f.evidence.current_host.session_id + '.jsonl');
 const wrongSessionPath = join(wrongDirectory, 'rollout-2026-12-03T01-00-00-' + f.evidence.current_host.session_id + '.jsonl');
 const session = { type: 'session_meta', payload: { id: f.evidence.current_host.session_id } };
 const message = (role, text) => ({ type: 'response_item', payload: { type: 'message', role,
  content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
 const messages = [message('user', '继续'), message('assistant', reminder.message), message('assistant', '继续'), message('user', '继续')];
 const jsonl = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
 await writeFile(path, jsonl([session, ...messages]));
 await writeFile(wrongSessionPath, jsonl([{ ...session, payload: { id: 'foreign-parent' } }, ...messages]));
 const { host_session_id, message_ref, ...reply } = continueReply(reminder);
 return { reply: { ...reply, mode: 'host-record', source_reference: path, reminder_line: 3, reply_line: 5 }, wrongSessionPath };
}

async function pauseCheckpoints(f) {
 const directory = join(f.runRoot, 'control');
 const names = (await readdir(directory)).filter(name => /^session-state-\d+\.json$/.test(name));
 names.sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
 return Promise.all(names.map(async name => JSON.parse(await readFile(join(directory, name), 'utf8'))));
}

for (const mode of ['api', 'cli', 'legacy CLI', 'new API', 'new CLI']) test(`${mode} resumes the frozen workflow boundaries and preserves pending actions`, async t => {
 const legacy = mode === 'legacy CLI';
 const newPolicy = mode.startsWith('new');
 const editorEnabled = mode !== 'new API';
 const api = ['api', 'new API'].includes(mode);
 const f = await boundaryFixture(t, api ? 'api' : 'cli', { verifiedReply: !legacy, newPolicy,
  presentationMode: editorEnabled ? 'reading-editor' : 'writer' });
 if (!legacy) {
  const existing = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(f.root, 'codex-home');
  t.after(() => { if (existing === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = existing; });
 }
 const checkLegacyRejection = async (boundary, command = 'next') => {
  if (!legacy) return;
  const before = await ownedBytes(f);
  await assert.rejects(f.next(command, '--ack-compaction-boundary', boundary), { stderr: /READING_CLI_COMPACTION_ACK_MISMATCH/ });
  assert.deepEqual(await ownedBytes(f), before);
 };
 const confirm = async (boundary, calls, command = 'next') => {
  const reminder = await f.next();
  assert.equal(reminder.action, 'await-user');
  assert.equal(reminder.boundary_id, boundary);
  assert.equal(reminder.summary.budget.total_used, calls);
  let result;
  if (legacy) {
   assert.equal(reminder.pause_id, undefined);
   result = await f.next(command, '--ack-compaction-boundary', reminder.boundary_id);
  } else {
   const before = await ownedBytes(f);
   const first = await f.inspect(), again = await f.inspect();
   assert.equal(first.run_id, reminder.run_id);
   assert.ok(reminder.pause_id);
   assert.equal(first.pause.pause_id, reminder.pause_id);
   assert.deepEqual(again, first);
   assert.deepEqual(await ownedBytes(f), before);
   const refreshed = await f.next('resume');
   assert.equal(refreshed.pause_id, reminder.pause_id);
   assert.equal(refreshed.action, 'await-user');
   assert.equal(refreshed.action_id, reminder.action_id);
   assert.equal(refreshed.candidate_fingerprint, reminder.candidate_fingerprint);
   assert.deepEqual(refreshed.summary.budget, reminder.summary.budget);
   if (boundary === 'before-writer' || boundary === 'before-review') assert.ok(reminder.action_id);
   if (boundary === 'before-review') assert.match(reminder.candidate_fingerprint, /^sha256:[a-f0-9]{64}$/);
   const proof = boundary === 'evidence-accepted' ? await hostReply(f, reminder) : null;
   const reply = proof?.reply ?? continueReply(reminder);
   if (boundary === 'evidence-accepted') {
    for (const patch of [{ reply_line: 2 }, { reply_line: 4 }, { source_reference: proof.wrongSessionPath }, { boundary_id: 'before-writer' },
     { run_id: 'foreign-run' }, { pause_id: 'stale-pause' }, { user_reply: '请压缩上下文后回复继续' }]) {
     const rejected = await f.reply({ ...reply, ...patch });
     assert.equal(rejected.pause_id, reminder.pause_id);
     assert.equal(rejected.reply_error, 'READING_SESSION_COMPACTION_REPLY_MISMATCH');
    }
    assert.deepEqual((await f.next()).summary.budget, reminder.summary.budget);
   }
   if (mode === 'cli' && boundary === 'methods-results-accepted') {
    await assert.rejects(f.next('next', '--ack-compaction-boundary', boundary), { stderr: /READING_.*(?:ACK|REPLY)/ });
   }
   if (newPolicy) {
    for (const patch of [{run_id:'other-batch-member'}, {pause_id:'stale'}, {host_session_id:'other-session'}]) {
     assert.equal((await f.reply({...reply,...patch})).reply_error, 'READING_SESSION_COMPACTION_REPLY_MISMATCH');
    }
   }
   assert.deepEqual(await ownedBytes(f), before);
   result = await f.reply(reply, command);
   assert.equal((await f.inspect()).pause, null);
   if (reminder.action_id) assert.equal(result.action_id, reminder.action_id);
   const recorded = (await pauseCheckpoints(f)).at(-1).compaction_pauses.find(pause => pause.pause_id === reply.pause_id).reply;
   assert.equal(recorded.user_reply, '继续');
   assert.equal(recorded.host_session_id, f.evidence.current_host.session_id);
   if (reply.mode === 'host-record') {
    assert.equal(recorded.verification, 'host-record-verified');
    assert.equal(recorded.source_reference, reply.source_reference);
    assert.equal(recorded.reply_line, reply.reply_line);
   } else {
    assert.equal(recorded.verification, 'controller-relayed-identity-unverified');
    assert.equal(recorded.message_ref, reply.message_ref);
   }
   const repeated = await f.reply(reply);
   assert.equal(repeated.action, 'reconcile');
   assert.equal(repeated.code, 'READING_SESSION_COMPACTION_REPLY_MISMATCH');
  }
  assert.equal(result.action, 'dispatch');
  assert.equal(result.summary.budget.total_used, calls + 1);
  if (result.export_path) {
   const exported = JSON.parse(await readFile(result.export_path, 'utf8'));
   assert.equal(exported.action_id, result.action_id);
   assert.deepEqual(exported.arguments, result.arguments);
  }
  return result;
 };

 const template = await reviewedReadingFirstFixture(t, { instructionProfile: 'configured-reading-2.4', figurePath: 'Figures/run/figure.png' });
 const options = JSON.parse(await readFile(f.optionsPath, 'utf8'));
 const [source] = options.scientificInput.sources;
 const catalog = { ...template.presentationCatalog, source_pdf: 'Clippings/paper.pdf', sources: [{ id: source.id, path: 'Clippings/paper.pdf', kind: 'main' }],
  visuals: template.presentationCatalog.visuals.map(visual => ({ ...visual, source_id: source.id, locator: { kind: 'pdf-page', page: 1 } })) };
 const views = originalLanguageFixtureViews(template.views, template.presentationCatalog, 'en');
 const editor = { ...template.editor, views_fingerprint: readingFirstViewsFingerprint(views) };
 const resourcesRoot = join(f.runRoot, 'resources', 'results');
 const image = Buffer.from('synthetic figure'), imagePath = join(resourcesRoot, 'figure.png');
 const manifest = Buffer.from(JSON.stringify({ version: 'reading-resources-1.0', resources: catalog.visuals.map(visual => ({
  id: visual.id, path: visual.path, source_id: source.id, source_path: imagePath, sha256: digest(image), byte_length: image.length, parent: source, locator: visual.locator,
 })) }));
 const resourceRef = { path: join(f.runRoot, 'science', 'results-resources.json'), resources_root: resourcesRoot, sha256: digest(manifest), byte_length: manifest.length };
 const scienceResult = role => {
  const { content } = template.handoff.science.find(row => row.receipt.role === role);
  return originalLanguageFixture({ ...content,
   ...(role === 'results' ? { resource_manifest: resourceRef } : {}),
   ...(role === 'integration' ? { presentation: catalog, visual_handoff: { resource_manifest: resourceRef },
    ...(newPolicy ? { knowledge_handoff: fixtureKnowledgeHandoff(catalog) } : {}) } : {}),
  }, 'en');
 };
 const acceptScience = (action, role) => {
  assert.equal(action.role, role);
  return f.accept(action, role, scienceResult(role));
 };

 const evidence = await f.create(legacy ? join(await copiedRuntime(f, { legacy: true }), 'scripts/v3/reading-session-cli.mjs') : undefined);
 await acceptScience(evidence, 'evidence');
 let method;
 if (newPolicy) {
  method = await f.next('resume');
  assert.equal(method.boundary_id, undefined);
 } else {
  assert.equal((await f.next('resume')).boundary_id, 'evidence-accepted');
  await checkLegacyRejection('methods-results-accepted');
  method = await confirm('evidence-accepted', 1, 'resume');
  await checkLegacyRejection('evidence-accepted');
 }
 const pending = await f.next();
 assert.equal(pending.action, 'reconcile');
 assert.equal(pending.action_id, method.action_id);
 assert.deepEqual(pending.summary.budget, method.summary.budget);
 await acceptScience(method, 'methods');
 await mkdir(resourcesRoot, { recursive: true });
 await writeFile(imagePath, image);
 await writeFile(join(f.runRoot, 'native', 'results-resources.json'), manifest);
 await acceptScience(await f.next(), 'results');
 await checkLegacyRejection('evidence-accepted');
 await acceptScience(await confirm('methods-results-accepted', 3), 'interpretation');
 await acceptScience(await f.next(), 'scientific-reading');
 await acceptScience(await f.next(), 'integration');

 await checkLegacyRejection('before-review', 'resume');
 const writer = newPolicy ? await f.next() : await confirm('before-writer', 6);
 assert.equal(writer.summary.task.id, 'en');
 if (newPolicy) assert.equal(writer.boundary_id, undefined);
 await f.accept(writer, 'en', views[0]);
 const translation = await f.next();
 assert.equal(translation.action, 'dispatch');
 assert.equal(translation.summary.budget.total_used, 8);
 await f.accept(translation, 'zh-CN', views[1]);
 if (editorEnabled) {
  const presentation = await f.next();
  assert.equal(presentation.action, 'dispatch');
  assert.equal(presentation.summary.budget.total_used, 9);
  await f.accept(presentation, 'presentation', editor);
 }
 await f.event({ kind: 'render-assets', renderOptions: {} });
 await checkLegacyRejection('before-writer');
 const review = await confirm('before-review', editorEnabled ? 9 : 8, 'resume');
 assert.equal(review.summary.task.id, 'review');
 await checkLegacyRejection('before-review');
 const pendingReview = await f.next();
 assert.equal(pendingReview.action, 'reconcile');
 assert.equal(pendingReview.action_id, review.action_id);
 assert.deepEqual(pendingReview.summary.budget, review.summary.budget);
 await f.observe(review, 'review');
 const waiting = await f.next();
 assert.equal(waiting.action, 'wait');
 assert.equal(waiting.action_id, review.action_id);
 assert.deepEqual(waiting.summary.budget, review.summary.budget);
 if (newPolicy) assert.deepEqual((await pauseCheckpoints(f)).at(-1).compaction_pauses.map(row=>row.boundary_id),
  ['methods-results-accepted','before-review']);
});

test('concurrent CLI replies issue one action, then recover the same unknown execution', async t => {
 const f = await boundaryFixture(t);
 const evidence = await f.create();
 await f.accept(evidence, 'evidence', { role: 'evidence' });
 const paused = await f.next();
 const pauseReply = continueReply(paused);
 const path = join(f.root, 'concurrent-reply.json');
 await writeFile(path, JSON.stringify(pauseReply));
 const attempts = await Promise.allSettled([
  f.next('next', '--pause-reply', path),
  f.next('resume', '--pause-reply', path),
 ]);
 const dispatched = attempts.filter(attempt => attempt.status === 'fulfilled' && attempt.value.action === 'dispatch');
 assert.equal(dispatched.length, 1, JSON.stringify(attempts));
 for (const attempt of attempts.filter(a => a !== dispatched[0])) {
  if (attempt.status === 'fulfilled') assert.equal(attempt.value.code, 'READING_SESSION_COMPACTION_REPLY_MISMATCH');
  else assert.match(attempt.reason.stderr, /READING_RUNTIME_CONSUMER_ACTIVE/);
 }

 const { action_id, run_id, input_fingerprint, port, host_action, arguments: structuredArgs } = dispatched[0].value;
 await f.event({ kind: 'host_observation', action_id, observation: {
  action_id, run_id, input_fingerprint, port, tool_call: { name: host_action, arguments: structuredArgs },
  status: 'outcome_unknown', raw_result_text: '',
 } });
 const after = await f.next('resume');
 assert.equal(after.action, 'reconcile');
 assert.equal(after.action_id, action_id);
 assert.equal(after.summary.budget.total_used, 2);
 assert.equal((await f.inspect()).pause, null);
});

test('CLI export interruption after consuming a reply recovers the original dispatch intent', async t => {
 const f = await boundaryFixture(t);
 const evidence = await f.create();
 await f.accept(evidence, 'evidence', { role: 'evidence' });
 const paused = await f.next();
 const blocked = join(f.root, 'blocked-export');
 await writeFile(blocked, 'file');
 const path = join(f.root, 'blocked-reply.json');
 await writeFile(path, JSON.stringify(continueReply(paused)));
 await assert.rejects(f.invoke('resume', '--run-root', f.runRoot, '--runtime-input', f.runtimeInput,
  '--export-dir', blocked, '--pause-reply', path), { stderr: /EEXIST|ENOTDIR/ });
 const statePath = join(f.runRoot, 'control', 'science-state.json');
 const saved = JSON.parse(await readFile(statePath, 'utf8')).data;
 const unknown = await f.next('resume');
 assert.equal(unknown.action, 'reconcile');
 assert.equal(unknown.role, 'methods');
 assert.ok(unknown.action_id);
 assert.equal(unknown.summary.budget.total_used, 2);
 assert.equal(unknown.summary.budget.reserved, 1);
 assert.deepEqual(saved.executionLedger.map(({ action_id, status }) => [action_id, status]), [
  [evidence.action_id, 'observed'], [unknown.action_id, 'issued'], [saved.entries.results.request.emittedStep.action_id, 'prepared'],
 ]);
 assert.deepEqual(JSON.parse(await readFile(statePath, 'utf8')).data.executionLedger, saved.executionLedger);
 assert.equal((await f.inspect()).pause, null);
});

test('a restart after saving the reply and before intent can issue the original next action', async t => {
 const f = await boundaryFixture(t);
 const runtime = await copiedRuntime(f);
 const file = join(runtime, 'scripts/v3/reading-session.mjs');
 const source = await readFile(file, 'utf8');
 const recoveryPoint = 'state.compactionPauses = updated;';
 assert.ok(source.includes(recoveryPoint));
 await writeFile(file, source.replace(recoveryPoint, recoveryPoint +
  "\n  if (prior && process.env.APA_TEST_INTERRUPT_AFTER_PAUSE_REPLY === '1') throw new Error('SYNTHETIC_PAUSE_INTERRUPTION');"));

 const evidence = await f.create(join(runtime, 'scripts/v3/reading-session-cli.mjs'));
 await f.accept(evidence, 'evidence', { role: 'evidence' });
 const paused = await f.next();
 const path = join(f.root, 'interrupted-reply.json');
 await writeFile(path, JSON.stringify(continueReply(paused)));
 await assert.rejects(f.run(process.execPath, [f.cli, 'resume', '--run-root', f.runRoot, '--export-dir', f.exportDir,
  '--runtime-input', f.runtimeInput, '--pause-reply', path], { env: { ...process.env, APA_TEST_INTERRUPT_AFTER_PAUSE_REPLY: '1' } }),
 { stderr: /SYNTHETIC_PAUSE_INTERRUPTION/ });
 assert.equal((await f.inspect()).pause, null);
 const saved = JSON.parse(await readFile(join(f.runRoot, 'control', 'science-state.json'), 'utf8')).data;
 assert.equal(saved.executionLedger.length, 1);
 assert.equal(saved.entries.methods.intent, undefined);
 assert.equal(saved.entries.methods.request, undefined);
 const resumed = await f.next('resume');
 assert.equal(resumed.action, 'dispatch');
 assert.equal(resumed.role, 'methods');
 assert.equal(resumed.summary.budget.total_used, 2);
 assert.equal((await f.next()).action_id, resumed.action_id);
});

test('a pause and its consumption require separate metadata slots', async t => {
 const f = await boundaryFixture(t, 'api');
 const options = JSON.parse(await readFile(f.optionsPath, 'utf8'));
 await writeFile(f.optionsPath, JSON.stringify({ ...options, maxControlCheckpoints: 4 }));
 const evidence = await f.create();
 await f.accept(evidence, 'evidence', { role: 'evidence' });
 const occupied = (await pauseCheckpoints(f)).length;
 for (let i = occupied; i < 2; i++) await f.event({ kind: 'render-assets', renderOptions: {} });
 const pause = await f.next();
 assert.equal(pause.boundary_id, 'evidence-accepted');
 assert.equal((await pauseCheckpoints(f)).length, 3);
 await f.event({ kind: 'render-assets', renderOptions: {} });
 assert.equal((await pauseCheckpoints(f)).length, 4);
 const before = await ownedBytes(f);
 const result = await f.reply(continueReply(pause));
 assert.equal(result.code, 'CONTROL_CHECKPOINT_CAPACITY');
 assert.deepEqual(result.summary.budget, pause.summary.budget);
 assert.equal((await f.inspect()).pause.pause_id, pause.pause_id);
 assert.deepEqual(await ownedBytes(f), before);
});

test('a failed runtime preflight preserves the active reply and dispatches after recovery', async t => {
 const f = await boundaryFixture(t, 'api');
 const evidence = await f.create();
 await f.accept(evidence, 'evidence', { role: 'evidence' });
 const paused = await f.next();
 const event = { kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence };
 const blockedEvidence = { ...event, evidence: { ...f.evidence, file_read: { status: 'blocked', reference: 'synthetic unavailable files' } } };
 assert.equal((await f.event(blockedEvidence)).status, 'blocked');
 const inspection = await f.inspect();
 assert.equal(inspection.blocker.kind, 'runtime-evidence');
 assert.equal(inspection.pause.pause_id, paused.pause_id);
 const before = await ownedBytes(f);
 const reply = continueReply(paused);
 const blocked = await f.next('next', { pauseReply: reply, runtimeEvent: blockedEvidence });
 assert.equal(blocked.kind, 'runtime-evidence');
 assert.equal(blocked.pending_pause.pause_id, paused.pause_id);
 assert.deepEqual(blocked.summary.budget, paused.summary.budget);
 assert.deepEqual(await ownedBytes(f), before);

 assert.equal((await f.event(event)).status, 'pass');
 assert.equal((await f.next()).pause_id, paused.pause_id);
 assert.equal((await f.reply(reply)).summary.budget.total_used, 2);
});

test('CLI rejects unknown boundaries and unsupported commands before opening a session', async t => {
 const f = await boundaryFixture(t);
 const before = await ownedBytes(f);
 await assert.rejects(f.next('next', '--ack-compaction-boundary', 'before-verifier'), { stderr: /READING_CLI_COMPACTION_ACK_MISMATCH/ });
 for (const command of ['create', 'event', 'inspect-candidate', 'inspect-continuation', 'execute-external']) {
  await assert.rejects(f.invoke(command, '--ack-compaction-boundary', 'evidence-accepted'), { stderr: /READING_CLI_COMPACTION_ACK_COMMAND_INVALID/ });
 }
 assert.deepEqual(await ownedBytes(f), before);
});

test('CLI requires precise rebind before acknowledging a boundary in a frozen CLI without the capability', async t => {
 const f = await boundaryFixture(t);
 const runtime = await copiedRuntime(f, { legacy: true });
 const oldCli = join(runtime, 'scripts/v3/reading-session-cli.mjs');
 const repaired = await readFile(oldCli, 'utf8');
 // Model an old binary CLI that ignores unknown options and lacks the explicit capability export.
 const older = repaired.replace('export const READING_CLI_COMPACTION_ACK_PROFILE', 'const READING_CLI_COMPACTION_ACK_PROFILE')
  .replace('const ackCompactionBoundary = options[\'ack-compaction-boundary\'];', "delete options['ack-compaction-boundary'];\n  const ackCompactionBoundary = undefined;");
 await writeFile(oldCli, older);
 const evidence = await f.create(oldCli);
 await f.accept(evidence, 'evidence', { role: 'evidence', abstract: { en: 'Synthetic evidence.' } });
 const reminder = await f.next();
 assert.equal(reminder.boundary_id, 'evidence-accepted');
 const before = await ownedBytes(f);
 await assert.rejects(f.next('resume', '--ack-compaction-boundary', reminder.boundary_id), { stderr: /READING_CLI_COMPACTION_ACK_REBIND_REQUIRED/ });
 assert.deepEqual(await ownedBytes(f), before);
 await writeFile(oldCli, repaired);
 const { current_snapshot_hash, ...scope } = await f.event({ kind: 'inspect-runtime-rebind' });
 assert.match(current_snapshot_hash, /^sha256:[a-f0-9]{64}$/);
 assert.deepEqual(scope.changed_files.map(file => file.path), ['scripts/v3/reading-session-cli.mjs']);
 const evidenceBytes = Buffer.from('Synthetic verification of the repaired CLI');
 const evidencePath = join(f.root, 'rebind-test-evidence.txt');
 await writeFile(evidencePath, evidenceBytes);
 const rebind = await f.event({ kind: 'rebind', approval: { ...scope, run_id: 'run', authorization_id: 'fixture-rebind',
  test_evidence: [{ path: evidencePath, sha256: digest(evidenceBytes), byte_length: evidenceBytes.length }],
 } });
 assert.equal(rebind.code, 'READING_SESSION_RUNTIME_RESTART_REQUIRED');
 assert.equal(rebind.runtime_fingerprint, scope.current_runtime_fingerprint);
 const methods = await f.next('resume', '--ack-compaction-boundary', reminder.boundary_id);
 assert.equal(methods.action, 'dispatch');
 assert.equal(methods.role, 'methods');
 assert.equal(methods.summary.budget.total_used, 2);
});

test('CLI can inspect and apply an exact rebind while the frozen controller cannot restore', async t => {
 const f = await boundaryFixture(t);
 const checkout = await copiedRuntime(f);
 const cli = join(checkout, 'scripts/v3/reading-session-cli.mjs');
 const module = join(checkout, 'scripts/v3/reading-session.mjs');
 const repaired = await readFile(module, 'utf8');
 const frozen = repaired.replace('  const science = await restoreScienceController({ statePath, prepared, tasks, payloads, brokerConfig });',
  "  fail('SYNTHETIC_FROZEN_RESTORE_FAILED');");
 assert.notEqual(repaired, frozen);
 await writeFile(module, frozen);
 const issued = await f.create(cli);
 assert.equal(issued.role, 'evidence');
 await writeFile(module, repaired);
 const next = () => f.run(process.execPath, [cli, 'next', '--run-root', f.runRoot, '--export-dir', f.exportDir, '--runtime-input', f.runtimeInput]);
 await assert.rejects(next(), { stderr: /SYNTHETIC_FROZEN_RESTORE_FAILED/ });
 const invoke = async event => {
  const processCall = f.run(process.execPath, [cli, 'event', '--run-root', f.runRoot, '--input', '-', '--runtime-input', f.runtimeInput]);
  processCall.child.stdin.end(JSON.stringify(event));
  return JSON.parse((await processCall).stdout);
 };
 const before = await ownedBytes(f);
 const { current_snapshot_hash, ...scope } = await invoke({ kind: 'inspect-runtime-rebind' });
 assert.match(current_snapshot_hash, /^sha256:[a-f0-9]{64}$/);
 assert.deepEqual(scope.changed_files.map(file => file.path), ['scripts/v3/reading-session.mjs']);
 assert.deepEqual(await ownedBytes(f), before);
 const evidence = Buffer.from('Synthetic registered evidence');
 const evidencePath = join(f.root, 'rebind-evidence.txt');
 await writeFile(evidencePath, evidence);
 const approval = { ...scope, run_id: 'run', authorization_id: 'fixture-rebind',
  test_evidence: [{ path: evidencePath, sha256: digest(evidence), byte_length: evidence.length }] };
 await assert.rejects(invoke({ kind: 'rebind', approval: { ...approval, checkpoint_fingerprint: digest('another checkpoint') } }), { stderr: /READING_SESSION_APPROVAL_INVALID/ });
 assert.deepEqual(await ownedBytes(f), before);
 const rebound = await invoke({ kind: 'rebind', approval });
 assert.equal(rebound.code, 'READING_SESSION_RUNTIME_RESTART_REQUIRED');
 assert.equal(rebound.runtime_fingerprint, approval.current_runtime_fingerprint);
 const resumed = JSON.parse((await next()).stdout);
 assert.equal(resumed.action, 'reconcile');
 assert.equal(resumed.action_id, issued.action_id);
 assert.equal(resumed.summary.budget.total_used, issued.summary.budget.total_used);
});
