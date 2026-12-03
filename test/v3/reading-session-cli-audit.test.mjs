import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { exportReadingAction } from '../../scripts/v3/reading-session-cli.mjs';
import { auditControllerLog } from '../../scripts/v3/reading-controller-audit.mjs';
import { readingFirstViewsFingerprint } from '../../scripts/v3/reading-first-editor.mjs';
import { originalLanguageFixture, originalLanguageFixtureViews, reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';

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

async function cliFixture(t) {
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
 const profile={schema_version:'apa-host-profile-1.0',host:'test-host',detected_at:'2026-10-30T10:00:00Z',session:{model:'m',reasoning_effort:'high'},models:[{model:'m',reasoning_efforts:['high']}],dispatch,sources:{session:'system-context',models:'tool-schema',dispatch:'tool-schema'}};
 const choice={mode:'explicit',model:'m',reasoning_effort:'high'};
 const config={schema_version:'apa-local-config-1.0',models:{science:choice,overrides:{},roles:Object.fromEntries(['english-writer','chinese-writer','translation','reading-editor','independent-verifier'].map(role=>[role,choice]))},paths:{runs:'runs',parse:'parse',candidates:'candidates'},parser:{runtime_home:parser},reading:{source_language:'en',presentation_mode:'reading-editor'},writing_skills:Object.fromEntries(['nature-writing','nature-polishing','nature-shared','humanizer','humanizer-zh','stss'].map(key=>[key,{enabled:false}])),host:{name:profile.host,dispatch}};
 await writeFile(join(root,'config','apa.local.json'),JSON.stringify(config));
 await mkdir(join(root,'Clippings'),{recursive:true});
 const bytes=Buffer.from('synthetic source'), source=join(root,'Clippings','paper.pdf'); await writeFile(source,bytes);
 const scientificInput={profile:'reading-first-1.0',identity:{run_id:'run',paper_id:'pap_'+'a'.repeat(32)},sources:[{id:'paper',path:source,sha256:digest(bytes),byte_length:bytes.length}],context:'synthetic',role_artifacts:['evidence','methods','results','interpretation','scientific-reading','integration']};
 const evidence={current_host:{name:profile.host,reference:'test session'},dispatch:{source:'tool-schema',tool:'Agent',reference:'test schema'},fresh_context:{source:'host-docs',reference:'test host docs',blank_context:true},file_read:{status:'pass',reference:'test read'},input:{status:'pass',reference:'test source and parser'}};
 const capability={status:'pass',source:'observed',reference:'synthetic fixture',method:'synthetic probe',observation:'available'};
 evidence.results_tools={python:{...capability,path:join(bin,process.platform==='win32'?'python.exe':'python')},libraries:{...capability,names:['fitz']},file_read:{...capability},visual_read:{...capability}};
 const options={repoRoot:root,runId:'run',scientificInput,sourceLanguage:'en',authorizationId:'test',deadline:'2099-01-01T00:00:00Z',maxCalls:8,maxTotalCalls:14,sessionContext:{model:'m',effort:'high'},hostProfile:profile,evidence,includeRepairs:true};
 const optionsPath=join(root,'options.json'); await writeFile(optionsPath,JSON.stringify(options));
 const cli=join(process.cwd(),'scripts/v3/reading-session-cli.mjs');
 return { root, run, cli, optionsPath, profile, evidence };
}

test('CLI export failure leaves the issued intent for cross-process reconciliation', async t => {
 const { root, run, cli, optionsPath, profile, evidence } = await cliFixture(t);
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
 const { root, run, cli, optionsPath } = await cliFixture(t);
 await assert.rejects(run(process.execPath,[cli,'create','--input',optionsPath]), error => { assert.match(error.stderr, /READING_CLI_EXPORT_DIRECTORY_REQUIRED/); return true; });
 await assert.rejects(lstat(join(root,'runs','run')), { code: 'ENOENT' });
 const created=JSON.parse((await run(process.execPath,[cli,'create','--input',optionsPath,'--export-dir',join(root,'export')])).stdout);
 assert.equal(created.action,'dispatch');
});

async function boundaryFixture(t) {
 const f = await cliFixture(t);
 const runRoot = join(f.root, 'runs', 'run'), exportDir = join(f.root, 'exports');
 const runtimeInput = join(f.root, 'runtime.json'), eventInput = join(f.root, 'event.json');
 const rawResult = join(f.root, 'role-result.txt');
 await writeFile(runtimeInput, JSON.stringify({ kind: 'runtime-evidence', hostProfile: f.profile, evidence: f.evidence }));
 const invoke = async (command, ...args) => JSON.parse((await f.run(process.execPath, [f.cli, command, ...args])).stdout);
 const next = (command = 'next', ...args) => invoke(command, '--run-root', runRoot, '--export-dir', exportDir, '--runtime-input', runtimeInput, ...args);
 const event = async (input, ...args) => {
  await writeFile(eventInput, JSON.stringify(input));
  return invoke('event', '--run-root', runRoot, '--input', eventInput, '--runtime-input', runtimeInput, ...args);
 };
 const observe = async (action, name) => {
  const { action_id, run_id, input_fingerprint, port } = action;
  const observation = { action_id, run_id, input_fingerprint, port, tool_call: { name: action.host_action, arguments: action.arguments } };
  await writeFile(rawResult, JSON.stringify({ agent_id: 'synthetic-' + name }));
  const raw = ['--raw-result', rawResult, '--export-dir', exportDir];
  await event({ kind: 'host_observation', action_id, observation }, ...raw);
  return async value => {
   await mkdir(join(runRoot, 'native'), { recursive: true });
   await writeFile(join(runRoot, 'native', name + '.json'), JSON.stringify(value));
   return event({ kind: 'result', action_id, observation }, ...raw);
  };
 };
 const accept = async (action, name, value) => (await observe(action, name))(value);
 const create = (cli = f.cli) => f.run(process.execPath, [cli, 'create', '--input', f.optionsPath, '--export-dir', exportDir]).then(({ stdout }) => JSON.parse(stdout));
 return { ...f, runRoot, exportDir, invoke, next, event, observe, accept, create };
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

test('CLI acknowledges all four saved boundaries across processes and preserves pending actions', async t => {
 const f = await boundaryFixture(t);
 const checkRejection = async (boundary, command = 'next') => {
  const before = await ownedBytes(f);
  await assert.rejects(f.next(command, '--ack-compaction-boundary', boundary), { stderr: /READING_CLI_COMPACTION_ACK_MISMATCH/ });
  assert.deepEqual(await ownedBytes(f), before);
 };
 const confirm = async (boundary, calls, command = 'next') => {
  const reminder = await f.next();
  assert.equal(reminder.action, 'await-user');
  assert.equal(reminder.boundary_id, boundary);
  assert.equal(reminder.summary.budget.total_used, calls);
  const result = await f.next(command, '--ack-compaction-boundary', reminder.boundary_id);
  assert.equal(result.action, 'dispatch');
  assert.equal(result.summary.budget.total_used, calls + 1);
  const exported = JSON.parse(await readFile(result.export_path, 'utf8'));
  assert.equal(exported.action_id, result.action_id);
  assert.deepEqual(exported.arguments, result.arguments);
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
   ...(role === 'integration' ? { presentation: catalog, visual_handoff: { resource_manifest: resourceRef } } : {}),
  }, 'en');
 };
 const acceptScience = (action, role) => {
  assert.equal(action.role, role);
  return f.accept(action, role, scienceResult(role));
 };

 const evidence = await f.create();
 await acceptScience(evidence, 'evidence');
 assert.equal((await f.next('resume')).boundary_id, 'evidence-accepted');
 await checkRejection('methods-results-accepted');
 const method = await confirm('evidence-accepted', 1, 'resume');
 await checkRejection('evidence-accepted');
 const pending = await f.next();
 assert.equal(pending.action, 'reconcile');
 assert.equal(pending.action_id, method.action_id);
 assert.deepEqual(pending.summary.budget, method.summary.budget);
 await acceptScience(method, 'methods');
 await mkdir(resourcesRoot, { recursive: true });
 await writeFile(imagePath, image);
 await writeFile(join(f.runRoot, 'native', 'results-resources.json'), manifest);
 await acceptScience(await f.next(), 'results');
 await checkRejection('evidence-accepted');
 await acceptScience(await confirm('methods-results-accepted', 3), 'interpretation');
 await acceptScience(await f.next(), 'scientific-reading');
 await acceptScience(await f.next(), 'integration');

 await checkRejection('before-review', 'resume');
 const writer = await confirm('before-writer', 6);
 assert.equal(writer.summary.task.id, 'en');
 await f.accept(writer, 'en', views[0]);
 const translation = await f.next();
 assert.equal(translation.action, 'dispatch');
 assert.equal(translation.summary.budget.total_used, 8);
 await f.accept(translation, 'zh-CN', views[1]);
 const presentation = await f.next();
 assert.equal(presentation.action, 'dispatch');
 assert.equal(presentation.summary.budget.total_used, 9);
 await f.accept(presentation, 'presentation', editor);
 await f.event({ kind: 'render-assets', renderOptions: {} });
 await checkRejection('before-writer');
 const review = await confirm('before-review', 9, 'resume');
 assert.equal(review.summary.task.id, 'review');
 await checkRejection('before-review');
 const pendingReview = await f.next();
 assert.equal(pendingReview.action, 'reconcile');
 assert.equal(pendingReview.action_id, review.action_id);
 assert.deepEqual(pendingReview.summary.budget, review.summary.budget);
 await f.observe(review, 'review');
 const waiting = await f.next();
 assert.equal(waiting.action, 'wait');
 assert.equal(waiting.action_id, review.action_id);
 assert.deepEqual(waiting.summary.budget, review.summary.budget);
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
 const runtime = join(f.root, 'runtime-checkout');
 for (const path of ['scripts', 'Schema', 'prompts', 'docs/apa-v3', 'package.json', 'config/opencode-go-models.json']) {
  const dest = join(runtime, path);
  await mkdir(dirname(dest), { recursive: true });
  await cp(join(process.cwd(), path), dest, { recursive: true });
 }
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
