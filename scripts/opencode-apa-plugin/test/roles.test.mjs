import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRoles } from '../roles.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const codeRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fakeAgent = 'general';

async function harness(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'apa 角色 '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Map(), sessions = new Map(), messages = new Map(), descriptors = new Map(), events = [];
  const bridge = {
    async inspectAction(_binding, action) { return descriptors.get(action.action_id); },
    async recordEvent(binding, event, evidence) { events.push({ sessionID: binding.sessionID, event, evidence }); return { status: 'observed' }; },
  };
  const ctx = { permission: { assert: async event => {
    assert.equal(await roles.authorize({ binding: store.get(event.sessionID), event }), true);
  } } };
  const setup = () => createRoles({ directory, ctx, bridge, loadBinding: async id => store.get(id),
    updateBinding: async (id, apply) => { const value = await apply(store.get(id)); store.set(id, value); return value; },
    getSession: async id => sessions.get(id), getMessages: async id => ({ messages: messages.get(id) ?? [] }),
  });
  const roles = setup();
  const parentID = 'ses_parent';
  const context = (sessionID, id) => ({ id, sessionID, agent: fakeAgent, messageID: 'msg_' + id });

  async function create(role, name, { payload = {}, python, runId = 'run-a', task = {}, pattern = '"sessionID":"(ses_[a-z0-9]+)"' } = {}) {
    const runRoot = join(directory, runId);
    const action_id = 'action-' + name;
    const assignment = { task_id: name, role, instruction_path: 'instructions/' + name + '.txt', native_path: 'native/' + name + '.json', ...task };
    const instruction = join(runRoot, assignment.instruction_path);
    const output = join(runRoot, assignment.native_path);
    const parseRoot = join(runRoot, 'parse');
    await mkdir(dirname(instruction), { recursive: true });
    await mkdir(dirname(output), { recursive: true });
    await mkdir(parseRoot, { recursive: true });
    const content = 'Frozen task\n\n' + JSON.stringify(payload);
    await writeFile(instruction, content);
    const action = { action: 'dispatch', action_id, host_action: 'subagent', port: 'current-collaboration', input_fingerprint: 'sha256:fixture', run_id: runId,
      arguments: { agent: fakeAgent, prompt: instruction, model: 'probe/fixture', description: name } };
    descriptors.set(action_id, { assignment, action, runRoot, codeRoot, parseRoot, python, nodePath: process.execPath,
      request: { instruction_file: { path: instruction, sha256: hash(content), byte_length: Buffer.byteLength(content) },
        packet: { host_action_scope: { output_path: output, dispatch: { result_handle: { pattern } } } } },
    });
    const parent = { ...store.get(parentID), sessionID: parentID, kind: 'main', runId, pendingAction: action };
    store.set(parentID, parent);
    const event = { ...context(parentID, name), tool: 'subagent', input: action.arguments };
    assert.equal(await roles.authorize({ binding: parent, event }), true);
    await roles.before({ binding: parent, event });
    return { action, event, output, instruction };
  }

  async function prompt(fixture, childID) {
    const session = { id: childID, parentID, agent: fakeAgent };
    sessions.set(childID, session);
    return roles.onPrompt({ session, parentBinding: store.get(parentID), event: { messageID: 'msg_child', prompt: { text: 'You are a subagent spawned by another session.\n' + fixture.action.arguments.prompt } } });
  }

  function returnValue(childID) {
    return { content: [{ type: 'text', text: 'The subagent is working in the background (sessionID: ' + childID + ').' }], metadata: { sessionID: childID, status: 'running' } };
  }

  return { directory, store, sessions, messages, events, roles, setup, parentID, context, create, prompt, returnValue };
}

test('same host name cannot substitute another assignment or output', async t => {
  const h = await harness(t);
  const first = await h.create('evidence', 'first');
  const second = await h.create('methods', 'second');
  const one = await h.prompt(first, 'ses_one');
  const two = await h.prompt(second, 'ses_two');
  assert.equal(one.scope.role, 'evidence');
  assert.equal(two.scope.role, 'methods');
  for (const [binding, own, other] of [[one, first, second], [two, second, first]]) {
    const tool = (name, path, extra = {}) => ({ ...h.context(binding.sessionID, name), tool: name, input: { path }, ...extra });
    assert.equal(await h.roles.authorize({ binding, event: tool('read', own.instruction) }), true);
    assert.equal(await h.roles.authorize({ binding, event: tool('read', other.instruction) }), false);
    assert.equal(await h.roles.authorize({ binding, event: tool('write', other.output) }), false);
    assert.equal(await h.roles.authorize({ binding, event: tool('write', own.output) }), true);
    assert.equal(await h.roles.authorize({ binding, event: tool('write', own.output, { codemode: true }) }), false);
    assert.equal(await h.roles.authorize({ binding, event: tool('read', own.instruction, { agent: 'another-agent' }) }), false);
    assert.equal(await h.roles.authorize({ binding, event: tool('bash', own.instruction) }), false);
    const valid = tool('write', own.output);
    await h.roles.before({ binding, event: valid });
    const assertEdit = { action: 'edit', resources: [own.output], source: { type: 'tool', id: valid.id, messageID: valid.messageID }, ...h.context(binding.sessionID, 'assert') };
    assert.equal(await h.roles.authorize({ binding, event: assertEdit }), true);
    assert.equal(await h.roles.authorize({ binding, event: { ...assertEdit, resources: [other.output] } }), false);
    await writeFile(own.output, '{}');
    await h.roles.after({ binding, event: valid });
  }
  assert.equal(await h.roles.authorize({ binding: h.store.get(h.parentID), event: { ...first.event, input: { ...first.event.input, model: 'different' } } }), false);
});

test('recovers the original native result from host history and accepts only once', async t => {
  const h = await harness(t);
  const task = await h.create('evidence', 'recover');
  const childID = 'ses_recover';
  await h.prompt(task, childID);
  const forged = h.returnValue('ses_wrong');
  await h.roles.after({ binding: h.store.get(h.parentID), event: { ...task.event, status: 'completed', result: forged } });
  assert.deepEqual(h.events, []);
  const raw = h.returnValue(childID);
  h.messages.set(h.parentID, [{ id: task.event.messageID, content: [{ type: 'tool', id: task.event.id, name: 'subagent', state: { status: 'completed', input: task.event.input, ...raw } }] }]);
  await writeFile(task.output, '{"owned":true}');
  const admitted = h.store.get(h.parentID).roleDispatches[0].admittedAt;
  h.sessions.set(childID, { ...h.sessions.get(childID), outcome: 'succeeded', time: { busy: admitted, idle: admitted + 1 } });
  const restarted = h.setup();
  const collect = () => restarted.operate({ binding: h.store.get(h.parentID), operation: 'collect' });
  assert.equal(JSON.parse((await collect()).content)[0].status, 'accepted');
  assert.equal((await collect()).content, '[]');
  assert.deepEqual(h.events.map(row => row.event.kind), ['host_observation', 'result']);
  assert.deepEqual(JSON.parse(h.events[0].evidence.rawResult), raw);
  assert.deepEqual(h.events[0].event.observation, h.events[1].event.observation);
  assert.equal(h.events[0].event.observation.agent_id, childID);
  assert.equal(h.store.get(h.parentID).roleDispatches.length, 1);
  assert.equal(await restarted.authorize({ binding: h.store.get(childID), event: { ...h.context(childID, 'later'), tool: 'read', input: { path: task.instruction } } }), false);
});

test('a junction or symbolic link cannot redirect an owned native output', async t => {
  const h = await harness(t);
  const task = await h.create('results', 'redirect');
  const child = await h.prompt(task, 'ses_redirect');
  const foreign = join(h.directory, 'outside');
  const own = dirname(task.output);
  await mkdir(foreign);
  await rmdir(own);
  await symlink(foreign, own, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(await h.roles.authorize({ binding: child, event: { ...h.context(child.sessionID, 'write'), tool: 'write', input: { path: task.output } } }), false);
});

test('role-owned read and write work independently of the host file tool list', async t => {
  const h = await harness(t);
  const first = await h.create('evidence', 'input');
  const adjacent = await h.create('methods', 'adjacent');
  const binding = await h.prompt(first, 'ses_input');
  const invoke = (operation, args) => h.roles.operate({ binding, operation, args, context: h.context(binding.sessionID, operation) });
  const read = await invoke('read-assignment', { path: first.instruction, offset: 1, limit: 1 });
  assert.equal(JSON.parse(read.content).text, 'Frozen task');
  await assert.rejects(invoke('read-assignment', { path: adjacent.instruction }), /APA_ROLE_PATH_DENIED/);
  await assert.rejects(invoke('write-output', { path: adjacent.output, content: '{}' }), /APA_ROLE_PATH_DENIED/);
  await assert.rejects(invoke('write-output', { path: first.output, content: 'broken json' }), /APA_ROLE_OUTPUT_INVALID/);
  await invoke('write-output', { path: first.output, content: '{"owner":"input"}' });
  assert.equal(await readFile(first.output, 'utf8'), '{"owner":"input"}');
});

test('Translation can update the frozen checkpoint but cannot write it directly', async t => {
  let prepareTranslationInputs;
  try {
    ({ prepareTranslationInputs } = await import(pathToFileURL(join(codeRoot, 'scripts', 'v3', 'reading-translation-progress.mjs')).href));
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return t.skip('完整 APA 检出提供真实翻译检查点。');
  }
  const h = await harness(t);
  const task = { task_id: 'translate', native_path: 'native/translate.json', source_view_path: 'translation/source.json',
    translation_context_path: 'translation/context.json', progress_path: 'translation/progress.json' };
  const runRoot = join(h.directory, 'run-a');
  const sourceView = { sections: [{ id: 'main', heading: 'Main', paragraphs: ['Original.'] }], knowledge_content: [] };
  const { instructionPayload } = prepareTranslationInputs({ artifactRoot: runRoot, task, runId: 'run-a', instructionProfile: 'configured-reading-2.4',
    payload: { source_view: sourceView, language: 'zh-CN' } });
  const dispatch = await h.create('translation', 'translate', { payload: instructionPayload, task });
  const binding = await h.prompt(dispatch, 'ses_translator');
  const tool = (operation, args) => h.roles.operate({ binding, operation, args, context: h.context(binding.sessionID, operation) });
  const progress = join(runRoot, task.progress_path);
  await assert.rejects(tool('write-output', { path: progress, content: '{}' }), /APA_ROLE_PATH_DENIED/);
  await tool('write-output', { path: dispatch.output, content: JSON.stringify({ sections: [{ id: 'main', heading: '正文', paragraphs: ['译稿。'] }], knowledge_content: [] }) });
  const checkpoint = JSON.parse((await tool('translation-checkpoint')).content);
  assert.deepEqual(checkpoint.remaining_sections, []);
  assert.ok(checkpoint.completed_sections.main);
  assert.equal(JSON.parse(await readFile(progress, 'utf8')).task_id, 'translate');
});

test('Results sees the actual PDF page and renders a frozen resource only into its task tree', async t => {
  try { await readFile(join(codeRoot, 'scripts', 'v3', 'render-pdf-regions.py')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return t.skip('完整 APA 检出提供冻结图板渲染脚本。');
  }
  const h = await harness(t);
  let python;
  try { python = execFileSync(process.env.APA_TEST_PYTHON ?? 'python', ['-c', 'import fitz, sys; print(sys.executable)'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return t.skip('需要现有的 Python 和 PyMuPDF（fitz）。'); }
  const pdf = join(h.directory, '含图 论文.pdf');
  execFileSync(python, ['-c', 'import fitz,sys; d=fitz.open(); p=d.new_page(); p.insert_text((55,72),"BARS-27"); p.draw_rect(fitz.Rect(54,90,103,140), fill=(0,1,0)); d.save(sys.argv[1])', pdf]);
  const bytes = await readFile(pdf);
  const runRoot = join(h.directory, 'run-a');
  const resultRoot = join(runRoot, 'resources', 'results');
  await mkdir(resultRoot, { recursive: true });
  const source = { id: 'figure', path: pdf, sha256: hash(bytes), byte_length: bytes.length };
  const task = await h.create('results', 'crop', { python, payload: { sources: [source], results_resources: { python,
    resources_root: resultRoot, native_manifest_path: join(runRoot, 'native', 'results-resources.json') } } });
  const binding = await h.prompt(task, 'ses_result');
  const tool = (operation, args) => h.roles.operate({ binding, operation, args, context: h.context(binding.sessionID, operation) });
  const page = await tool('read-page', { source: source.id, page: 1 });
  assert.match(page.content[0].text, /BARS-27/);
  assert.match(page.content[1].uri, /^data:image\/png;base64,iVBOR/);
  const region = { path: '图板 A.png', id: 'a', page: 1, bbox: [54, 90, 103, 140] };
  const crop = JSON.parse((await tool('render-regions', { source: source.id, regions: [region] })).content);
  const image = await readFile(join(resultRoot, region.path));
  assert.equal(crop[0].sha256, hash(image));
  assert.equal(crop[0].source_sha256, source.sha256);
  await assert.rejects(tool('render-regions', { source: source.id, regions: [{ ...region, path: '../outside.png' }] }), /APA_ROLE_RESULTS_SCOPE/);
  await assert.rejects(tool('read-page', { source: 'other', page: 1 }), /APA_ROLE_SOURCE_DENIED/);
});
