import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, rmdir, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRoles } from '../roles.mjs';
import { createBridge } from '../bridge.mjs';
import { validateRoleSource } from '../roles-materials.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const codeRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fakeAgent = 'general';

function acceptedReceipt(runId, task) {
  return { schema_version: 'phase21-owned-artifact-receipt-1.0', run_id: runId,
    artifact_id: task.artifact_id, owner_actor_id: task.owner_actor_id, role: task.role, path: task.artifact_path,
    revision: task.revision, sha256: 'sha256:' + hash('{}'), byte_length: 2 };
}

async function harness(t, { resultFor = acceptedReceipt, editorRepairFor } = {}) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'apa 角色 '));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = new Map(), sessions = new Map(), messages = new Map(), descriptors = new Map(), events = [];
  const bridge = {
    async inspectAction(_binding, action) { return descriptors.get(action.action_id); },
    async recordEvent(binding, event, evidence) {
      events.push({ sessionID: binding.sessionID, event, evidence });
      if (event.kind === 'accept-editor-repair') return editorRepairFor(binding, event);
      return event.kind === 'result' ? resultFor(binding.runId, descriptors.get(event.action_id).assignment) : { status: 'observed' };
    },
  };
  let activeRoles;
  const ctx = { permission: { assert: async event => {
    assert.equal(await activeRoles.authorize({ binding: store.get(event.sessionID), event }), true);
  } } };
  const setup = () => (activeRoles = createRoles({ directory, ctx, bridge, loadBinding: async id => store.get(id),
    updateBinding: async (id, apply) => { const value = await apply(store.get(id)); store.set(id, value); return value; },
    getSession: async id => sessions.get(id), getMessages: async id => ({ messages: messages.get(id) ?? [] }),
  }));
  const roles = setup();
  const parentID = 'ses_parent';
  const context = (sessionID, id) => ({ id, sessionID, agent: fakeAgent, messageID: 'msg_' + id });

  async function create(role, name, { payload = {}, checkpointPayload, python, runId = 'run-a', task = {}, snapshot = codeRoot,
    candidateRoot, pattern = '"sessionID":"(ses_[a-z0-9]+)"' } = {}) {
    const runRoot = join(directory, runId);
    const action_id = 'action-' + name;
    const assignment = { task_id: name, role, instruction_path: 'instructions/' + name + '.txt', native_path: 'native/' + name + '.json',
      artifact_id: name, artifact_path: 'artifacts/' + name + '.json', owner_actor_id: name, revision: '1', ...task };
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
    descriptors.set(action_id, { assignment, action, runRoot, codeRoot: snapshot, parseRoot, candidateRoot, python, nodePath: process.execPath,
      ...(checkpointPayload ? {payload:checkpointPayload} : {}),
      request: { task:assignment, emittedStep:action, instruction_file: { path: instruction, sha256: hash(content), byte_length: Buffer.byteLength(content) },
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

  return { directory, store, sessions, messages, descriptors, events, roles, setup, parentID, context, create, prompt, returnValue };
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

test('original-page Results repair can use only the approved source and its own output', async t => {
  const h = await harness(t);
  const main = { id: 'paper', path: join(h.directory, 'paper.pdf'), sha256: hash('paper'), byte_length: 5 };
  const supplement = { id: 'supplement', path: join(h.directory, 'supplement.pdf'), sha256: hash('supplement'), byte_length: 10 };
  await writeFile(main.path, 'paper');
  await writeFile(supplement.path, 'supplement');
  const payload = { original_sources: [main, supplement], gaps: [
    { id: 'recheck-panel', source_kind: 'original_page', source_ids: ['paper'] },
  ], original_page_results_repair: { scope: [
    { issue_id: 'issue-3', gap_id: 'recheck-panel', source_ids: ['paper'], visual_ids: ['fig1'] },
  ] } };
  const task = await h.create('results', 'enrich-late-results', { task: { source_root: 'enrichment/results' }, payload });
  const child = await h.prompt(task, 'ses_repair');
  const tool = (operation, args = {}) => h.roles.operate({ binding: child, operation, args, context: h.context(child.sessionID, operation) });
  const description = JSON.parse((await tool('describe-assignment')).content);
  assert.deepEqual(description.sources, [{ id: 'paper' }]);
  assert.match(description.instructions, /write-output/);
  assert.doesNotMatch(description.instructions, /submit-output/);
  assert.equal(await h.roles.childInstructions(child, fakeAgent), description.instructions);
  assert.deepEqual(description.writable_paths, [task.output]);
  assert.equal(description.writable_trees, undefined);
  await assert.rejects(tool('read-page', { source: 'supplement', page: 1 }), /APA_ROLE_SOURCE_DENIED/);
  await assert.rejects(tool('write-output', { path: join(h.directory, 'run-a', 'enrichment', 'results', 'extra.json'), content: '{}' }),
    /APA_ROLE_PATH_DENIED/);
  assert.equal(JSON.parse((await tool('write-output', { path: task.output, content: '{}' })).content).status, 'written');
});

test('original-page Results reports invalid presentation correction keys before overwriting its draft', async t => {
  const h = await harness(t);
  const task = await h.create('results', 'enrich-late-results', { task: { source_root: 'enrichment/results' },
    payload: { original_page_results_repair: { scope: [{ source_ids: ['paper'] }] } } });
  const binding = await h.prompt(task, 'ses_presentation_corrections');
  assert.match(await h.roles.childInstructions(binding, fakeAgent),
    /presentation_text_corrections.*gap_id、visual_id、panel、address、before、after/u);
  const writeOutput = content => h.roles.operate({ binding, operation: 'write-output', args: { path: task.output, content },
    context: h.context(binding.sessionID, 'write-output') });
  const nativeWrite = content => h.roles.before({ binding, event: { ...h.context(binding.sessionID, 'write'),
    tool: 'write', input: { path: task.output, content } } });
  const correction = { gap_id: 'g', visual_id: 'fig1', panel: 'a', address: 'map/findings/F-01/label',
    before: 'Previous label', after: 'Revised label' };
  const draft = row => JSON.stringify({ presentation_text_corrections: [row] }, null, 2);
  const valid = draft(correction);
  await writeOutput(valid);
  const { before, ...withoutBefore } = correction;
  for (const submit of [writeOutput, nativeWrite]) {
    await assert.rejects(submit(draft({ ...correction, language: 'en' })),
      /READING_FIRST_SCOPED_PRESENTATION_TEXT_INVALID.*presentation_text_corrections\[0\].*多余字段 "language".*gap_id、visual_id、panel、address、before、after/u);
    await assert.rejects(submit(draft(withoutBefore)),
      /READING_FIRST_SCOPED_PRESENTATION_TEXT_INVALID.*presentation_text_corrections\[0\].*缺少字段 before/u);
    assert.equal(await readFile(task.output, 'utf8'), valid);
  }
  const invalid = draft({ ...correction, language: 'en' });
  await writeFile(task.output, invalid);
  await assert.rejects(writeOutput(), /READING_FIRST_SCOPED_PRESENTATION_TEXT_INVALID.*多余字段 "language"/u);
  assert.equal(await readFile(task.output, 'utf8'), invalid);
  await nativeWrite(valid);
});

test('reopened Results and local Verifier can read only the explicitly approved original pages', async t => {
  const h = await harness(t);
  const original = { id: 'paper', path: join(h.directory, 'paper.pdf'), sha256: hash('paper'), byte_length: 5 };
  const supplement = { ...original, id: 'supplement', path: join(h.directory, 'supplement.pdf') };
  await writeFile(original.path, 'paper');
  await writeFile(supplement.path, 'paper');
  const sourceRef = page => ({ source_id: 'paper', locator: { kind: 'pdf-page', page } });
  const refs = [sourceRef(1), sourceRef(8), sourceRef(9), sourceRef(14)];
  const sources = [original, supplement];
  const cases = [
    ['results', { task: { source_root: 'enrichment/results' }, payload: { original_sources: sources,
      original_page_results_repair: { scope: [
        { source_ids: ['paper'], source_refs: [refs[0]] },
        { source_ids: ['paper'], source_refs: [refs[1], refs[3]] },
        { source_ids: ['paper'], source_refs: [refs[2], refs[3]] },
      ] } } }, [1, 8, 9, 14]],
    ['independent-verifier', { payload: { review_scope: 'local', sources, review_source_refs: refs } }, [1, 8, 9, 14]],
    ['independent-verifier', { payload: { review_scope: 'local', sources, review_source_refs: [] } }, []],
    ['english-writer', { payload: { sources, review_source_refs: refs } }, []],
  ];
  for (const [index, [role, settings, pages]] of cases.entries()) {
    const task = await h.create(role, 'scope-' + role + '-' + index, settings);
    const child = await h.prompt(task, 'ses_scope_' + role + '_' + index);
    const tool = (operation, args = {}) => h.roles.operate({ binding: child, operation, args, context: h.context(child.sessionID, operation) });
    assert.deepEqual(JSON.parse((await tool('describe-assignment')).content).sources, pages.length ? [{ id: 'paper', pages }] : []);
    for (const page of pages) assert.equal((await validateRoleSource(child.scope, 'paper', { page })).path, original.path);
    await assert.rejects(tool('read-page', { source: 'paper', page: 2 }), /APA_ROLE_SOURCE_DENIED/);
    await assert.rejects(tool('read-page', { source: 'supplement', page: 8 }), /APA_ROLE_SOURCE_DENIED/);
    await assert.rejects(validateRoleSource(child.scope, 'paper'), /APA_ROLE_SOURCE_DENIED/);
    assert.equal(await h.roles.authorize({ binding: child,
      event: { ...h.context(child.sessionID, 'read'), tool: 'read', input: { path: original.path } } }), false);
  }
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
  const collect = args => restarted.operate({ binding: h.store.get(h.parentID), operation: 'collect', args });
  assert.equal(JSON.parse((await collect()).content)[0].status, 'accepted');
  assert.equal((await collect()).content, '[]');
  assert.deepEqual(JSON.parse((await collect({ action_id: task.action.action_id })).content),
    [{ action_id: task.action.action_id, status: 'accepted' }]);
  assert.deepEqual(h.events.map(row => row.event.kind), ['host_observation', 'result']);
  assert.deepEqual(JSON.parse(h.events[0].evidence.rawResult), raw);
  assert.deepEqual(h.events[0].event.observation, h.events[1].event.observation);
  assert.equal(h.events[0].event.observation.agent_id, childID);
  assert.equal(h.store.get(h.parentID).roleDispatches.length, 1);
  assert.equal(await restarted.authorize({ binding: h.store.get(childID), event: { ...h.context(childID, 'later'), tool: 'read', input: { path: task.instruction } } }), false);
});

for (const scenario of [
  { name: 'an archived rejected Editor result', role: 'reading-editor', expected: 'rejected',
    code: 'READING_FIRST_REPAIR_SCOPE_EXCEEDED', result: receipt => ({
      status: 'completed_with_limits', receipt, rejection: { reason: 'READING_FIRST_REPAIR_SCOPE_EXCEEDED', receipt,
        fields: ['argument.stage_map'] },
    }), fields: ['argument.stage_map'] },
  { name: 'a host observation with no result', role: 'reading-editor', expected: 'reconcile',
    code: 'APA_ROLE_RESULT_UNCONFIRMED', result: () => ({ status: 'observed' }) },
  { name: 'a receipt belonging to another artifact', role: 'reading-editor', expected: 'reconcile',
    code: 'APA_ROLE_RESULT_UNCONFIRMED', result: receipt => ({ receipt: { ...receipt, artifact_id: 'other' } }) },
  { name: 'an accepted review with limited overall completion', role: 'independent-verifier', expected: 'accepted',
    result: receipt => ({ status: 'completed_with_limits', receipt }) },
]) test(`collect reports ${scenario.name} as ${scenario.expected}`, async t => {
  const h = await harness(t, { resultFor: (runId, task) => scenario.result(acceptedReceipt(runId, task)) });
  const task = await h.create(scenario.role, 'collect-outcome');
  const childID = 'ses_collect';
  await h.prompt(task, childID);
  await h.roles.after({ binding: h.store.get(h.parentID), event: { ...task.event, status: 'completed', result: h.returnValue(childID) } });
  await writeFile(task.output, '{}');
  const admitted = h.store.get(h.parentID).roleDispatches[0].admittedAt;
  h.sessions.set(childID, { ...h.sessions.get(childID), outcome: 'succeeded', time: { busy: admitted, idle: admitted + 1 } });
  const collect = args => h.roles.operate({ binding: h.store.get(h.parentID), operation: 'collect', args });
  const observed = JSON.parse((await collect()).content)[0];
  assert.equal(observed.action_id, task.action.action_id);
  assert.equal(observed.status, scenario.expected);
  assert.equal(observed.code, scenario.code);
  assert.deepEqual(observed.fields, scenario.fields);
  const [record] = h.store.get(h.parentID).roleDispatches;
  assert.equal(record.accepted === true, scenario.expected === 'accepted');
  assert.equal(record.rejected === true, scenario.expected === 'rejected');
  if (scenario.expected === 'rejected') {
    assert.equal((await collect()).content, '[]');
    assert.equal(JSON.parse((await collect({ action_id: task.action.action_id })).content)[0].code, scenario.code);
  }
});

for (const { role, name, code, recovery, expected } of [
  { role: 'english-writer', name: 'en-r2', code: 'READING_FIRST_REPAIR_SCOPE_EXCEEDED',
    recovery: { writer_revision: true },
    expected: { fields: ['sections[design].paragraphs[0]', 'placements.visuals[fig-one]'] } },
  { role: 'reading-editor', name: 'presentation', code: 'READING_FIRST_EDITOR_METHOD_INVALID',
    recovery: {}, expected: { validation: { field: 'languages.en.methods[0].id', reason: 'Use a stable ID starting with a lowercase letter.' } } },
  { role: 'reading-editor', name: 'presentation', code: 'READING_FIRST_EDITOR_EMPHASIS_INVALID',
    recovery: {}, expected: {} },
  { role: 'reading-editor', name: 'presentation', code: 'READING_FIRST_EDITOR_ARGUMENT_RELATIONS_INVALID',
    recovery: {}, expected: { validation: { from_stage: 'organoid-check', to_stage: 'glucose-csc' } } },
]) test(`collect preserves a recoverable ${role} rejection (${code}) and resumes the original assignment`, async t => {
  let corrected = false;
  const h = await harness(t, { resultFor: (runId, assignment) => {
    if (corrected) return { receipt: acceptedReceipt(runId, assignment) };
    throw Object.assign(new Error(code), { code, details: { recovery: { action: 'continuation-intent',
      action_id: 'action-' + name, code, ...recovery, ...expected } } });
  } });
  const task = await h.create(role, name);
  const childID = 'ses_original';
  const main = () => h.store.get(h.parentID);
  await h.prompt(task, childID);
  await writeFile(task.output, '{"revised":false}');
  const finish = async (roles, action, event) => {
    await roles.after({ binding: main(), event: { ...event, status: 'completed', result: h.returnValue(childID) } });
    const { admittedAt } = main().roleDispatches.find(row => row.action.action_id === action.action_id);
    h.sessions.set(childID, { ...h.sessions.get(childID), outcome: 'succeeded', time: { busy: admittedAt, idle: admittedAt + 1 } });
  };
  await finish(h.roles, task.action, task.event);
  const operate = async (roles, operation, args = {}) => JSON.parse((await roles.operate({ binding: main(), operation, args })).content);
  const [rejected] = await operate(h.roles, 'collect', { action_id: task.action.action_id });
  assert.deepEqual(rejected, { action_id: task.action.action_id, status: 'rejected', code, ...expected,
    resumable: true, original_action_id: task.action.action_id, ...(role === 'reading-editor' ? { next_operation: 'resume-role' } : {}) });
  const restarted = h.setup();
  assert.deepEqual(await operate(restarted, 'collect', { action_id: task.action.action_id }), [rejected]);
  await operate(restarted, 'resume-role', { action_id: rejected.original_action_id });
  const intent = h.events.at(-1).event;
  assert.equal(intent.kind, 'continuation-intent');
  assert.equal(intent.action_id, task.action.action_id);
  const action = { ...task.action, kind: 'continuation', original_action_id: intent.action_id,
    action_id: 'action-retry', execution_id: intent.execution_id, host_handle: childID,
    arguments: { ...task.action.arguments, sessionID: childID, prompt: intent.message } };
  h.descriptors.set(action.action_id, { ...h.descriptors.get(task.action.action_id), action,
    continuation: { kind:'continuation', task_id:name, execution_id:action.execution_id, action_id:action.action_id, handle:childID } });
  h.store.set(h.parentID, { ...main(), pendingAction: action });
  const event = { ...h.context(h.parentID, 'role-retry'), tool: 'subagent', input: action.arguments };
  await restarted.before({ binding: main(), event });
  const child = await restarted.onPrompt({ session: h.sessions.get(childID), parentBinding: main(),
    event: { messageID: event.messageID, prompt: { text: action.arguments.prompt } } });
  assert.equal(child.scope.nativePath, task.output);
  await writeFile(task.output, '{"revised":true}');
  await finish(restarted, action, event);
  corrected = true;
  assert.deepEqual(await operate(restarted, 'collect', { action_id: task.action.action_id }), [{ action_id: action.action_id, status: 'accepted' }]);
  assert.deepEqual(h.events.map(row => row.event.kind), ['host_observation', 'result', 'continuation-intent', 'continuation-receipt', 'result']);
  assert.equal(h.events.at(-2).event.observation.agent_id, childID);
  assert.equal(h.events.at(-1).event.action_id, task.action.action_id);
});

for (const legacyAccepted of [false, true]) test(`a rejected Editor uses its original handle and scoped output ${legacyAccepted ? 'after a legacy false success' : 'after a reported rejection'}`, async t => {
  const h = await harness(t, {
    resultFor: (runId, task) => ({ status: 'completed_with_limits', receipt: acceptedReceipt(runId, task),
      rejection: { reason: 'READING_FIRST_REPAIR_SCOPE_EXCEEDED' } }),
    editorRepairFor: (binding, event) => {
      assert.equal(event.settled, true);
      if (event.execution_id === 'retry-1') {
        if (legacyAccepted) {
          assert.equal(event.host_outcome, undefined);
          return { status: 'rejected', code: 'READING_SESSION_EDITOR_RETRY_OUTPUT_MISSING' };
        }
        assert.equal(event.host_outcome, 'incomplete');
        return { status: 'rejected', code: 'READING_FIRST_REPAIR_SCOPE_EXCEEDED', fields: ['argument.stage_map'],
        scope_fields: ['argument.stage_map'], validation: [{ code: 'READING_FIRST_EDITOR_ARGUMENT_TEXT_INVALID',
          field: 'argument.question.text', language: 'en', actual_length: 241, max_length: 240 }] };
      }
      assert.equal(event.host_outcome, undefined);
      const { assignment } = h.descriptors.get('action-presentation-r2');
      return { status: 'pending_review', receipt: acceptedReceipt(binding.runId, {
        ...assignment, artifact_path: 'reading/presentation-r2-retry-2.json', artifact_id: 'reading-presentation-r2-retry-2',
      }) };
    },
  });
  const task = await h.create('reading-editor', 'presentation-r2', { runId: 'editor-scoped-retry' });
  const childID = 'ses_editor';
  const main = () => h.store.get(h.parentID);
  const collect = () => h.roles.operate({ binding: main(), operation: 'collect' });
  const finish = async (action, event) => {
    await h.roles.after({ binding: main(), event: { ...event, status: 'completed', result: h.returnValue(childID) } });
    const admitted = main().roleDispatches.find(row => row.action.action_id === action.action_id).admittedAt;
    h.sessions.set(childID, { ...h.sessions.get(childID), outcome: 'succeeded', time: { busy: admitted, idle: admitted + 1 } });
  };
  await h.prompt(task, childID);
  await writeFile(task.output, '{"first":true}');
  await finish(task.action, task.event);
  assert.equal(JSON.parse((await collect()).content)[0].status, 'rejected');
  if (legacyAccepted) {
    // Older packages incorrectly marked the original action accepted even with an explicit rejection receipt.
    const { rejected, collectionRejection, ...record } = main().roleDispatches[0];
    h.store.set(h.parentID, { ...main(), roleDispatches: [{ ...record, accepted: true }] });
  }
  const descriptor = h.descriptors.get(task.action.action_id);
  const bridge = createBridge({ directory: h.directory });
  const invoke = (operation, args) => bridge.invoke({ operation, args, binding: main(), host: { sessionID: h.parentID } });
  for (const index of [1, 2]) {
    const output = `native/presentation-r2-retry-${index}.json`;
    const action = { ...task.action, kind: 'continuation', original_action_id: task.action.action_id,
      action_id: 'action-editor-retry-' + index, execution_id: 'retry-' + index, host_handle: childID, editor_repair_output: output,
      arguments: { ...task.action.arguments, sessionID: childID,
        prompt: 'Write the scoped Editor resubmission to ' + output + '\n' + '请核对字段🔬。'.repeat(600) } };
    h.descriptors.set(action.action_id, { ...descriptor, action, continuation: {
      kind: 'continuation', task_id: 'presentation-r2', execution_id: action.execution_id, action_id: action.action_id, handle: childID,
      context: { editor_repair_output: output },
    } });
    h.store.set(h.parentID, { ...main(), activationConfirmed: true, runRoot: descriptor.runRoot, pendingAction: action });
    const short = await invoke('next');
    assert.equal(short.host_handle, childID);
    const { operation, ...reference } = short.action_arguments;
    let json = '', offset = 0;
    do {
      const page = await invoke(operation, { ...reference, offset });
      json += page.json_chunk;
      offset = page.next_offset;
    } while (offset !== undefined);
    const event = { ...h.context(h.parentID, action.execution_id), tool: 'subagent', input: JSON.parse(json) };
    await assert.rejects(h.roles.before({ binding: main(), event: { ...event, input: { ...event.input, sessionID: 'ses_other' } } }),
      /APA_ROLE_ACTION_DENIED/);
    await h.roles.before({ binding: main(), event });
    await assert.rejects(h.roles.before({ binding: main(), event }), /APA_ROLE_ACTION_ALREADY_ISSUED/);
    const child = await h.roles.onPrompt({ session: h.sessions.get(childID), parentBinding: main(),
      event: { messageID: event.messageID, prompt: { text: action.arguments.prompt } } });
    const report = await h.roles.operate({ binding: child, operation: 'describe-assignment', args: {}, context: h.context(childID, 'describe') });
    const description = JSON.parse(report.content);
    assert.deepEqual(description.writable_paths, [join(descriptor.runRoot, output)]);
    assert.ok(description.readable_paths.includes(task.output));
    const submit = path => h.roles.operate({ binding: child, operation: 'write-output',
      args: { path, content: '{"retry":' + index + '}' }, context: h.context(childID, 'write') });
    await assert.rejects(submit(task.output), /APA_ROLE_PATH_DENIED/);
    if (!legacyAccepted || index !== 1) await submit(description.output_path);
    const { admittedAt } = main().roleDispatches.find(row => row.action.action_id === action.action_id);
    h.sessions.set(childID, { ...h.sessions.get(childID), outcome: undefined, time: { busy: admittedAt, idle: admittedAt - 1 } });
    await h.roles.after({ binding: main(), event: { ...event, status: 'completed', result: h.returnValue(childID) } });
    assert.equal(JSON.parse((await collect()).content)[0].status, 'running');
    await finish(action, event);
    if (index === 1 && !legacyAccepted) h.sessions.set(childID, { ...h.sessions.get(childID), outcome: 'cancelled' });
    const [outcome] = JSON.parse((await collect()).content);
    if (index === 2) {
      assert.deepEqual(outcome, { action_id: action.action_id, status: 'accepted' });
    } else if (legacyAccepted) {
      assert.deepEqual(outcome, { action_id: action.action_id, status: 'rejected', code: 'READING_SESSION_EDITOR_RETRY_OUTPUT_MISSING' });
    } else {
      assert.deepEqual(outcome, { action_id: action.action_id, status: 'rejected', code: 'READING_FIRST_REPAIR_SCOPE_EXCEEDED', outcome: 'cancelled',
        fields: ['argument.stage_map'], scope_fields: ['argument.stage_map'], validation: [{ code: 'READING_FIRST_EDITOR_ARGUMENT_TEXT_INVALID',
          field: 'argument.question.text', language: 'en', actual_length: 241, max_length: 240 }],
      });
    }
  }
  assert.equal(await readFile(task.output, 'utf8'), '{"first":true}');
  assert.deepEqual(h.events.map(row => row.event.kind), ['host_observation', 'result', 'continuation-receipt',
    'accept-editor-repair', 'continuation-receipt', 'accept-editor-repair']);
  for (const row of h.events.filter(row => row.event.kind === 'continuation-receipt')) assert.equal(row.event.observation.agent_id, childID);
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
  await assert.rejects(invoke('write-output', { path: first.output, content: '{"kind":"pdf-page":16}' }),
    error => error.code === 'APA_ROLE_OUTPUT_INVALID' && error.message.includes('position 18') && error.message.includes('pdf-page'));
  await invoke('write-output', { path: first.output, content: '{"owner":"input"}' });
  assert.equal(await readFile(first.output, 'utf8'), '{"owner":"input"}');
});

test('write-output validates an existing owned JSON draft in place when content is omitted', async t => {
  const h = await harness(t);
  const task = await h.create('results', 'draft');
  const binding = await h.prompt(task, 'ses_draft');
  const validate = path => h.roles.operate({ binding, operation: 'write-output',
    args: { path }, context: h.context(binding.sessionID, 'validate') });
  await assert.rejects(validate(task.instruction), /APA_ROLE_PATH_DENIED/);
  await assert.rejects(validate(task.output), /APA_ROLE_OUTPUT_MISSING.*content/);
  await writeFile(task.output, '{"kind":"pdf-page":16}');
  await assert.rejects(validate(task.output), /APA_ROLE_OUTPUT_INVALID.*position 18/);
  const content = '{\r\n  "owner": "results"\r\n}\r\n';
  await writeFile(task.output, content);
  await utimes(task.output, 1000000000, 1000000000);
  const before = await stat(task.output);
  const reply = JSON.parse((await validate(task.output)).content);
  assert.equal(reply.status, 'validated');
  assert.equal(reply.path, task.output);
  assert.equal(await readFile(task.output, 'utf8'), content);
  assert.equal((await stat(task.output)).mtimeMs, before.mtimeMs);
});

test('Writer reads the frozen repair scope and submits section changes without retyping the accepted view', async t => {
  const h = await harness(t);
  const prior = { language: 'en', sections: [
    { id: 'result', heading: 'Findings', paragraphs: ['Reported value.'] },
    { id: 'limits', heading: 'Limits', paragraphs: ['Keep this exact wording.'] },
  ], placements: { visuals: [{ id: 'fig1', section_id: 'result', after_paragraph: 0 }] } };
  const issue = (language, section_id) => ({
    severity: 'material', affected_languages: [language], detail: 'Check the reported value.',
    repair_scope: { status: 'located', section_ids: [section_id], knowledge_ids: [section_id+'-method'], visual_ids: [], editor_fields: [] },
  });
  const task = await h.create('english-writer', 'en-r2', { payload: {
    language: 'en', handoff: { presentation: {} }, prior_view: prior, issues: [issue('en', 'result'), issue('zh-CN', 'limits')],
    writer_repair_scope: { profile: 'reading-writer-repair-1.0', enrichment_gap_ids: ['figure-value'] },
    enrichment_context: { resolutions: [{ gap_id: 'figure-value', target_sections: ['result'], explanation: 'The original figure reports the corrected value.' }] },
  } });
  const binding = await h.prompt(task, 'ses_writer');
  const invoke = (operation, args) => h.roles.operate({ binding, operation, args, context: h.context(binding.sessionID, operation) });
  const { writer_revision: repair, instructions } = JSON.parse((await invoke('describe-assignment')).content);
  assert.match(instructions, /submit-output/);
  assert.equal(await h.roles.childInstructions(binding, fakeAgent), instructions);
  assert.deepEqual(repair.issues.map(row => row.repair_scope.section_ids), [['result']]);
  assert.deepEqual(repair.knowledge_ids, ['result-method']);
  assert.equal(repair.enrichment_resolutions[0].gap_id, 'figure-value');
  const excerpt = await invoke('read-assignment', { section_id: 'result' });
  assert.deepEqual(JSON.parse(JSON.parse(excerpt.content).text), prior.sections[0]);
  await assert.rejects(invoke('read-assignment', { section_id: 'limits' }), /APA_ROLE_WRITER_SECTION_DENIED/);
  const allowed = { section_id: 'result', paragraphs: ['Corrected value.'], gap_ids: ['figure-value'] };
  const denied = { section_id: 'limits', paragraphs: ['I should remain unchanged.'] };
  const invalid = await invoke('submit-output', { section_updates: [allowed, denied] });
  assert.equal(JSON.parse(invalid.content).code, 'READING_FIRST_REPAIR_SCOPE_EXCEEDED');
  await assert.rejects(readFile(task.output, 'utf8'), { code: 'ENOENT' });
  const valid = await invoke('submit-output', { section_updates: [allowed] });
  assert.equal(JSON.parse(valid.content).status, 'ready-for-collection');
  await assert.rejects(invoke('write-output', { path: task.output }), /APA_ROLE_OPERATION_DENIED.*submit-output/);
  assert.deepEqual(JSON.parse(await readFile(task.output, 'utf8')), { ...prior, sections: [
    { ...prior.sections[0], paragraphs: allowed.paragraphs }, prior.sections[1],
  ], enrichment_consumption: [{ gap_id: 'figure-value', section_heading: 'Findings' }] });
  await writeFile(task.instruction, 'Changed after assignment');
  await assert.rejects(invoke('read-assignment', { section_id: 'result' }), /APA_ROLE_INSTRUCTION_CHANGED/);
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
  const sourceView = { sections: [{ id: 'main', heading: 'Main', paragraphs: ['Original [method](apa-knowledge:k1).'] }],
    knowledge_content: [{ id: 'k1', paragraphs: ['Method.'], application_section_ids: ['main'] }] };
  const { instructionPayload } = prepareTranslationInputs({ artifactRoot: runRoot, task, runId: 'run-a', instructionProfile: 'configured-reading-2.4',
    payload: { source_view: sourceView, language: 'zh-CN' } });
  const dispatch = await h.create('translation', 'translate', { payload: instructionPayload, task });
  const binding = await h.prompt(dispatch, 'ses_translator');
  const tool = (operation, args) => h.roles.operate({ binding, operation, args, context: h.context(binding.sessionID, operation) });
  const { instructions } = JSON.parse((await tool('describe-assignment')).content);
  assert.match(instructions, /translation-checkpoint/);
  assert.doesNotMatch(instructions, /submit-output|restore-translation/);
  const progress = join(runRoot, task.progress_path);
  await assert.rejects(tool('write-output', { path: progress, content: '{}' }), /APA_ROLE_PATH_DENIED/);
  const draft = { sections: [{ id: 'main', heading: '正文', paragraphs: ['译稿。'] }], knowledge_content: [] };
  await tool('write-output', { path: dispatch.output, content: JSON.stringify(draft) });
  const originalProgress = await readFile(progress);
  await assert.rejects(tool('translation-checkpoint'), /main.*apa-knowledge:k1/);
  assert.deepEqual(await readFile(progress), originalProgress);
  draft.sections[0].paragraphs = ['[方法](apa-knowledge:k1) 的译稿。'];
  await tool('write-output', { path: dispatch.output, content: JSON.stringify(draft) });
  await assert.rejects(tool('translation-checkpoint', { content: 'ignored' }), /APA_ROLE_TRANSLATION_CHECKPOINT_INPUT/);
  assert.deepEqual(await readFile(progress), originalProgress);
  const checkpoint = JSON.parse((await tool('translation-checkpoint')).content);
  assert.deepEqual(checkpoint.remaining_sections, []);
  assert.ok(checkpoint.completed_sections.main);
  assert.equal(JSON.parse(await readFile(progress, 'utf8')).task_id, 'translate');
  const locked = await readFile(progress);
  const content = JSON.stringify({ ...draft, sections: [{ ...draft.sections[0], heading: '改写' }] });
  await assert.rejects(tool('write-output', { path: dispatch.output, content }), /APA_ROLE_TRANSLATION_PROGRESS_CONFLICT.*main/);
  await assert.rejects(h.roles.before({ binding, event: { ...h.context(binding.sessionID, 'write'),
    tool: 'write', input: { path: dispatch.output, content } } }), /APA_ROLE_TRANSLATION_PROGRESS_CONFLICT.*main/);
  assert.deepEqual(JSON.parse(await readFile(dispatch.output)), draft);
  await tool('write-output', { path: dispatch.output, content: JSON.stringify({ ...draft, knowledge_content: [{ id: 'k1', paragraphs: ['解释。'] }] }) });
  assert.deepEqual(await readFile(progress), locked);
});

test('a rejected locked translation identifies only the conflicting fragment and retry operation', async t => {
  const h = await harness(t);
  const task = { task_id: 'translate', native_path: 'native/translate.json', source_view_path: 'translation/source.json',
    translation_context_path: 'translation/context.json', progress_path: 'translation/progress.json' };
  const runRoot = join(h.directory, 'run-a');
  const sourceView = { sections: [
    { id: 'limitations', heading: 'Limitations', paragraphs: ['Old fragment.'] },
    { id: 'main', heading: 'Main', paragraphs: ['New fragment.'] },
  ], knowledge_content: [] };
  const limitations = { id: 'limitations', heading: '局限', paragraphs: ['既有文字。'] };
  const prior = { sections: [{ ...sourceView.sections[0] }], knowledge_content: [] };
  const previous = { source_view: prior, translation_view: { sections: [limitations], knowledge_content: [] },
    source_receipt: { id: 'source' }, translation_receipt: { id: 'target' } };
  const { prepareTranslationInputs } = await import(pathToFileURL(join(codeRoot, 'scripts/v3/reading-translation-progress.mjs')));
  const { instructionPayload } = prepareTranslationInputs({ artifactRoot: runRoot, task, runId: 'run-a',
    instructionProfile: 'configured-reading-2.4', payload: { source_view: sourceView, language: 'zh-CN' }, previous });
  const dispatch = await h.create('translation', task.task_id, { payload: instructionPayload, task });
  const binding = await h.prompt(dispatch, 'ses_translator');
  const tool = (operation, args) => h.roles.operate({ binding, operation, args, context: h.context(binding.sessionID, operation) });
  const main = { id: 'main', heading: '结果', paragraphs: ['新文字。'] };
  const progressPath = join(runRoot, task.progress_path);
  const before = await readFile(progressPath);
  await writeFile(dispatch.output, JSON.stringify({ sections: [{ ...limitations, paragraphs: ['错误替换。'] }, main], knowledge_content: [] }));
  assert.deepEqual(JSON.parse((await tool('translation-checkpoint')).content), {
    status: 'rejected', code: 'READING_TRANSLATION_PROGRESS_RECONCILE',
    locked_conflicts: { sections: ['limitations'] }, recovery: 'omit-locked-fragments-and-retry-checkpoint',
  });
  assert.deepEqual(await readFile(progressPath), before);
  await writeFile(dispatch.output, JSON.stringify({ sections: [main], knowledge_content: [] }));
  const completed = JSON.parse((await tool('translation-checkpoint')).content);
  assert.deepEqual(completed.remaining_sections, []);
  assert.ok(completed.completed_sections.limitations && completed.completed_sections.main);
  await writeFile(dispatch.output, 'opaque fault');
  await assert.rejects(tool('translation-checkpoint'), { code: 'APA_ROLE_RUNTIME_FAILED', message: 'APA_ROLE_RUNTIME_FAILED' });
});

test('only the original finalize-only child can wrap an existing word without altering locked translation text', async t => {
  const h = await harness(t);
  const runRoot = join(h.directory, 'run-a');
  const task = { task_id: 'translate', native_path: 'native/translate.json', source_view_path: 'translation/source.json',
    translation_context_path: 'translation/context.json', progress_path: 'translation/progress.json' };
  const sourceSection = { id: 'main', heading: 'Source', paragraphs: ['The [method](apa-knowledge:k1) was applied.', 'Next.'] };
  const sourceView = { sections: [sourceSection], knowledge_content: [{ id: 'k1', paragraphs: ['Method.'], application_section_ids: ['main'] }] };
  const draft = { sections: [{ id: 'main', heading: '译文', paragraphs: ['使用了该方法。', '下一段。'] }],
    knowledge_content: [{ id: 'k1', paragraphs: ['方法。'], application_section_ids: ['main'] }] };
  const { prepareTranslationInputs } = await import(pathToFileURL(join(codeRoot, 'scripts/v3/reading-translation-progress.mjs')));
  const { instructionPayload } = prepareTranslationInputs({ artifactRoot: runRoot, task, runId: 'run-a',
    instructionProfile: 'configured-reading-2.4', payload: { source_view: sourceView, language: 'zh-CN' } });
  const fixture = await h.create('translation', task.task_id, { payload: instructionPayload, task });
  const childID = 'ses_translation';
  let binding = await h.prompt(fixture, childID);
  const tool = (operation, args = {}) => h.roles.operate({ binding, operation, args, context: h.context(childID, operation) });
  await assert.rejects(tool('restore-translation-link', { content: '方法' }), /APA_ROLE_OPERATION_DENIED/);
  await h.roles.after({ binding: h.store.get(h.parentID), event: { ...fixture.event, status: 'completed', result: h.returnValue(childID) } });
  const fingerprint = value => 'sha256:' + hash(JSON.stringify(value));
  const progress = { profile: 'reading-translation-progress-1.1', run_id: 'run-a', task_id: task.task_id,
    source_fingerprint: fingerprint(sourceView),
    completed_sections: { main: { source_fingerprint: fingerprint(sourceSection), translation_fingerprint: fingerprint(draft.sections[0]) } },
    completed_knowledge: { k1: { source_fingerprint: fingerprint(sourceView.knowledge_content[0]), translation_fingerprint: fingerprint(draft.knowledge_content[0]) } } };
  const progressPath = join(runRoot, task.progress_path);
  const progressBytes = JSON.stringify(progress);
  const draftBytes = JSON.stringify(draft);
  await writeFile(fixture.output, draftBytes);
  await writeFile(progressPath, progressBytes);

  const action = { ...fixture.action, kind: 'continuation', original_action_id: fixture.action.action_id, action_id: 'finalize-translation',
    host_handle: childID, execution_id: 'finalize', arguments: { ...fixture.action.arguments, prompt: 'Restore the original link.', sessionID: childID } };
  const parent = { ...h.store.get(h.parentID), pendingAction: action };
  const final_rejection = { code: 'RF_OBSIDIAN_KNOWLEDGE_APPLICATION_INVALID', knowledge_id: 'k1', section_id: 'main', paragraph_index: 0 };
  h.store.set(h.parentID, parent);
  h.descriptors.set(action.action_id, { ...h.descriptors.get(fixture.action.action_id), action, continuation: {
    kind: 'continuation', task_id: task.task_id, execution_id: action.execution_id, action_id: action.action_id, handle: childID,
    context: { translation_decision: { finalize_only: true, final_rejection }, translation_progress: { progress_fingerprint: fingerprint(progress) } },
  } });
  await h.roles.before({ binding: parent, event: { ...h.context(h.parentID, 'finalize'), tool: 'subagent', input: action.arguments } });
  binding = await h.roles.onPrompt({ session: h.sessions.get(childID), parentBinding: parent,
    event: { messageID: 'msg_finalize', prompt: { text: action.arguments.prompt } } });
  assert.match(JSON.parse((await tool('describe-assignment')).content).translation_link_repair.instructions, /restore-translation-link/);
  await assert.rejects(tool('write-output', { path: fixture.output, content: '{}' }), /APA_ROLE_TRANSLATION_FINALIZE_SCOPE/);
  await assert.rejects(tool('translation-checkpoint'), /APA_ROLE_TRANSLATION_FINALIZE_SCOPE/);
  assert.equal(await h.roles.authorize({ binding, event: { ...h.context(childID, 'native-write'),
    tool: 'write', input: { path: fixture.output } } }), false);
  await assert.rejects(tool('restore-translation-link', { content: '未出现的文字' }), /APA_ROLE_TRANSLATION_LINK_LABEL_INVALID/);
  await writeFile(fixture.output, draftBytes.replace('下一段。', '改动。'));
  await assert.rejects(tool('restore-translation-link', { content: '方法' }), /APA_ROLE_TRANSLATION_PROGRESS_CONFLICT/);
  await writeFile(fixture.output, draftBytes);
  await writeFile(progressPath, JSON.stringify({ ...progress, completed_knowledge: {} }));
  await assert.rejects(tool('restore-translation-link', { content: '方法' }), /APA_ROLE_TRANSLATION_PROGRESS_CONFLICT/);
  assert.equal(await readFile(fixture.output, 'utf8'), draftBytes);
  await writeFile(progressPath, progressBytes);
  assert.equal(JSON.parse((await tool('restore-translation-link', { content: '方法' })).content).status, 'updated');
  assert.equal(JSON.parse((await tool('restore-translation-link', { content: '方法' })).content).status, 'unchanged');
  assert.equal(await readFile(progressPath, 'utf8'), progressBytes);
  draft.sections[0].paragraphs[0] = '使用了该[方法](apa-knowledge:k1)。';
  assert.deepEqual(JSON.parse(await readFile(fixture.output)), draft);
});

test('translation collect routes the original handle to a metadata-only repair and keeps protected fields', async t => {
  const code = 'READING_FIRST_ENRICHMENT_CONSUMPTION_REQUIRED';
  const gap_ids = ['axis'];
  const enrichment_consumption = [{ gap_id: 'axis', section_heading: '结果' }];
  const final_rejection = { code, gap_ids, enrichment_consumption, unknown_gap_ids: ['out-of-scope'] };
  const h = await harness(t, { resultFor(runId, task) {
    if (h.events.filter(({ event }) => event.kind === 'result').length > 1) return acceptedReceipt(runId, task);
    throw Object.assign(new Error(code), { code, details: { recovery: { action: 'continuation-intent',
      action_id: 'action-translate', ...final_rejection, native_fields_fingerprint: 'private' } } });
  } });
  const task = { task_id: 'translate', native_path: 'native/translate.json', source_view_path: 'translation/source.json',
    translation_context_path: 'translation/context.json', progress_path: 'translation/progress.json' };
  const runRoot = join(h.directory, 'run-a');
  const sourceView = { sections: [{ id: 'main', heading: 'Main', paragraphs: ['Unchanged.'] }], knowledge_content: [] };
  const draft = { sections: [{ id: 'main', heading: '结果', paragraphs: ['译文保留。'] }], knowledge_content: [],
    enrichment_consumption: [{ gap_id: 'axis', section_heading: '错投' }, { gap_id: 'out-of-scope', section_heading: '结果' },
      { gap_id: 'older', section_heading: '结果', metadata: 'preserve' }] };
  const { prepareTranslationInputs, writeTranslationProgress } = await import(pathToFileURL(join(codeRoot, 'scripts/v3/reading-translation-progress.mjs')));
  const { fingerprintV3Json } = await import(pathToFileURL(join(codeRoot, 'scripts/v3/semantic-package-validator.mjs')));
  const { instructionPayload } = prepareTranslationInputs({ artifactRoot: runRoot, task, runId: 'run-a',
    instructionProfile: 'configured-reading-2.4', payload: { source_view: sourceView, language: 'zh-CN' } });
  const dispatch = await h.create('translation', task.task_id, { payload: instructionPayload, task });
  const childID = 'ses_translation';
  let binding = await h.prompt(dispatch, childID);
  let roles = h.roles;
  const tool = (operation, args = {}) => roles.operate({ binding, operation, args, context: h.context(childID, operation) });
  const collect = async action_id => JSON.parse((await roles.operate({ binding: h.store.get(h.parentID), operation: 'collect', args: { action_id },
    context: h.context(h.parentID, 'collect') })).content)[0];
  await assert.rejects(tool('restore-translation-enrichment', { content: '[]' }), /APA_ROLE_OPERATION_DENIED/);
  await writeFile(dispatch.output, JSON.stringify(draft));
  const progress = writeTranslationProgress({ artifactRoot: runRoot, task, runId: 'run-a', sourceView, nativeOutput: draft });
  const progressPath = join(runRoot, task.progress_path);
  const progressBytes = await readFile(progressPath);
  const { enrichment_consumption: previousConsumption, ...protectedDraft } = draft;
  final_rejection.native_fields_fingerprint = fingerprintV3Json(protectedDraft);
  await h.roles.after({ binding: h.store.get(h.parentID), event: { ...dispatch.event, status: 'completed', result: h.returnValue(childID) } });
  h.sessions.set(childID, { ...h.sessions.get(childID), time: { idle: Date.now() + 1000 }, outcome: 'succeeded' });
  const collected = await collect(dispatch.action.action_id);
  assert.equal(collected.code, code);
  assert.equal(collected.original_action_id, dispatch.action.action_id);
  assert.equal(collected.next_operation, 'resume-role');
  assert.deepEqual(collected.enrichment_consumption, enrichment_consumption);
  assert.deepEqual(collected.unknown_gap_ids, ['out-of-scope']);
  assert.equal(collected.native_fields_fingerprint, undefined);

  const action = { ...dispatch.action, kind: 'continuation', original_action_id: dispatch.action.action_id, action_id: 'finalize-translation',
    host_handle: childID, execution_id: 'finalize', arguments: { ...dispatch.action.arguments, prompt: 'Restore the metadata.', sessionID: childID } };
  const parent = { ...h.store.get(h.parentID), pendingAction: action };
  h.store.set(h.parentID, parent);
  h.descriptors.set(action.action_id, { ...h.descriptors.get(dispatch.action.action_id), action, continuation: {
    kind: 'continuation', task_id: task.task_id, execution_id: action.execution_id, action_id: action.action_id, handle: childID,
    context: { translation_decision: { finalize_only: true, final_rejection }, translation_progress: progress },
  } });
  const event = { ...h.context(h.parentID, 'finalize'), tool: 'subagent', input: action.arguments };
  await h.roles.before({ binding: parent, event });
  const { translationFinalization, translationInput, ...originalScope } = binding.scope;
  binding = await h.roles.onPrompt({ session: h.sessions.get(childID), parentBinding: parent,
    event: { messageID: 'msg_finalize', prompt: { text: action.arguments.prompt } } });
  // Restart with a legacy cached scope for the current continuation.
  binding = { ...binding, scope: originalScope };
  h.store.set(childID, binding);
  const staleParent = h.store.get(h.parentID);
  staleParent.roleDispatches.at(-1).scope = originalScope;
  roles = h.setup();
  const description = JSON.parse((await tool('describe-assignment')).content);
  assert.deepEqual(description.writable_paths, []);
  assert.deepEqual(description.translation_enrichment_repair.enrichment_consumption, enrichment_consumption);
  assert.match(description.instructions, /restore-translation-enrichment/);
  assert.equal(await roles.childInstructions(binding, fakeAgent), description.instructions);
  await assert.rejects(tool('restore-translation-link', { content: '译文' }), /APA_ROLE_OPERATION_DENIED/);
  await assert.rejects(tool('translation-checkpoint'), /APA_ROLE_TRANSLATION_FINALIZE_SCOPE/);
  await assert.rejects(tool('restore-translation-enrichment', { content: JSON.stringify([{ gap_id: 'axis', section_heading: '错投' }]) }),
    /APA_ROLE_TRANSLATION_ENRICHMENT_INVALID/);
  await writeFile(dispatch.output, JSON.stringify({ ...draft, unrelated: 'tampered' }));
  await assert.rejects(tool('restore-translation-enrichment', { content: JSON.stringify(enrichment_consumption) }),
    /APA_ROLE_TRANSLATION_PROGRESS_CONFLICT/);
  await writeFile(dispatch.output, JSON.stringify(draft));
  assert.equal(JSON.parse((await tool('restore-translation-enrichment', { content: JSON.stringify(enrichment_consumption) })).content).status, 'updated');
  assert.deepEqual(JSON.parse(await readFile(dispatch.output)), { ...protectedDraft, enrichment_consumption: [
    ...enrichment_consumption, previousConsumption[2],
  ] });
  assert.deepEqual(await readFile(progressPath), progressBytes);
  await h.roles.after({ binding: h.store.get(h.parentID), event: { ...event, status: 'completed', result: h.returnValue(childID) } });
  assert.deepEqual(await collect(action.action_id), { action_id: action.action_id, status: 'accepted' });
  assert.equal(h.events.filter(({ event }) => event.kind === 'result').length, 2);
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
  execFileSync(python, ['-c', 'import fitz,sys; d=fitz.open(); p=d.new_page(); p.insert_text((55,72),"BARS-27"); p.draw_rect(fitz.Rect(54,90,103,140), fill=(0,1,0)); p=d.new_page(width=1400,height=750); p.set_rotation(90); d.save(sys.argv[1])', pdf]);
  const bytes = await readFile(pdf);
  const runRoot = join(h.directory, 'run-a');
  const resultRoot = join(runRoot, 'resources', 'results');
  await mkdir(resultRoot, { recursive: true });
  const source = { id: 'figure', path: pdf, sha256: hash(bytes), byte_length: bytes.length };
  const task = await h.create('results', 'crop', { python, payload: { sources: [source], results_resources: { python,
    resources_root: resultRoot, figures_dir: 'Figures/run-a/', owned_manifest_path: join(runRoot, 'owned', 'resources.json'),
    native_manifest_path: join(runRoot, 'native', 'results-resources.json') } } });
  const binding = await h.prompt(task, 'ses_result');
  const tool = (operation, args) => h.roles.operate({ binding, operation, args, context: h.context(binding.sessionID, operation) });
  const page = await tool('read-page', { source: source.id, page: 1, dpi: 144 });
  assert.match(page.content[0].text, /BARS-27/);
  assert.match(page.content[1].uri, /^data:image\/png;base64,iVBOR/);
  await assert.rejects(tool('read-page', { source: source.id, page: 2, dpi: 300 }), error => {
    assert.equal(error.code,'APA_ROLE_PIXEL_LIMIT');
    assert.ok(error.details.width * error.details.height > 8_000_000);
    assert.ok(error.details.suggested_dpi >= 72 && error.details.suggested_dpi < 300);
    return true;
  });
  const region = { path: '图板 A.png', id: 'a', page: 1, bbox: [54, 90, 103, 140] };
  await assert.rejects(tool('render-regions', { source: source.id, page: 1, regions: [{ id: 'a', filename: region.path, rect: region.bbox }] }), /APA_ROLE_REGION_INVALID.*path.*page.*bbox/);
  const crop = JSON.parse((await tool('render-regions', { source: source.id, regions: [region] })).content);
  const image = await readFile(join(resultRoot, region.path));
  assert.equal(crop[0].sha256, hash(image));
  assert.equal(crop[0].source_sha256, source.sha256);
  const manifest = { version: 'reading-resources-1.0', resources: [crop[0].resource] };
  const { validateReadingResources } = await import(pathToFileURL(join(codeRoot, 'scripts/v3/reading-resources.mjs')));
  validateReadingResources({ manifest, resourcesRoot: resultRoot, sources: [{ ...source, sha256: 'sha256:' + source.sha256 }], figuresDir: 'Figures/run-a/' });
  const manifestPath = join(runRoot, 'native', 'results-resources.json');
  const written = JSON.parse((await tool('write-output', { path: manifestPath, content: JSON.stringify(manifest) })).content);
  const manifestBytes = await readFile(manifestPath);
  assert.deepEqual(written.resource_manifest, { path: join(runRoot, 'owned', 'resources.json'), resources_root: resultRoot,
    sha256: 'sha256:' + hash(manifestBytes), byte_length: manifestBytes.length });
  for (const draft of [{ resources: manifest.resources }, { sources: [source], resources: manifest.resources }]) {
    await writeFile(manifestPath, JSON.stringify(draft));
    const repaired = JSON.parse((await tool('write-output', { path: manifestPath })).content);
    const bytes = await readFile(manifestPath);
    assert.deepEqual(JSON.parse(bytes), { ...draft, version: manifest.version });
    assert.equal(repaired.resource_manifest.sha256, 'sha256:' + hash(bytes));
    assert.equal(repaired.resource_manifest.byte_length, bytes.length);
  }
  await tool('write-output', { path: manifestPath, content: JSON.stringify({ resources: manifest.resources }) });
  assert.deepEqual(JSON.parse(await readFile(manifestPath)), manifest);
  for (const bad of [{ version: 'unknown', resources: [] }, {}]) {
    await assert.rejects(tool('write-output', { path: manifestPath, content: JSON.stringify(bad) }), /APA_ROLE_OUTPUT_INVALID.*reading-resources/);
    assert.deepEqual(JSON.parse(await readFile(manifestPath)), manifest);
  }
  await assert.rejects(tool('render-regions', { source: source.id, regions: [{ ...region, path: '../outside.png' }] }), /APA_ROLE_RESULTS_SCOPE/);
  await assert.rejects(tool('read-page', { source: 'other', page: 1 }), /APA_ROLE_SOURCE_DENIED/);

  const verification = await h.create('independent-verifier', 'local-review', { python,
    payload: { review_scope: 'local', sources: [{ ...source, page: 1 }] } });
  const verifier = await h.prompt(verification, 'ses_verifier');
  const verify = (operation, args) => h.roles.operate({ binding: verifier, operation, args, context: h.context(verifier.sessionID, operation) });
  assert.match((await verify('read-page', { source: source.id, page: 1 })).content[0].text, /BARS-27/);
  await assert.rejects(verify('read-page', { source: source.id, page: 2 }), /APA_ROLE_SOURCE_DENIED/);
  await assert.rejects(verify('render-regions', { source: source.id, regions: [region] }), /APA_ROLE_RESULTS_SCOPE/);
});

test('Writer sees the assigned layout and can correct its initial draft without replacing accepted sections', async t => {
  const h = await harness(t);
  const presentation = { layout: 'writer-modules-1.0', knowledge_layout: 'shared-bilingual-1.0',
    modules: [{ id: 'results' }], sections: [{ id: 'baseline', module_id: 'results' }], knowledge: [{ id: 'cox' }] };
  const task = await h.create('english-writer', 'first-draft', { payload: { handoff: { presentation } } });
  const child = await h.prompt(task, 'ses_initial');
  const tool = (operation, args) => h.roles.operate({ binding: child, operation, args, context: h.context(child.sessionID, operation) });
  const info = JSON.parse((await tool('describe-assignment')).content);
  assert.deepEqual(info.writer_layout.sections, presentation.sections);
  assert.deepEqual(info.writer_layout.knowledge_content, ['cox']);
  const section = { id: 'wrong', module_id: 'results', paragraphs: ['Preserved'] };
  const knowledge = { id: 'cox', paragraphs: ['Explanation'] };
  await writeFile(task.output, JSON.stringify({ sections: [section] }));
  const field_updates = [{ path: ['sections', 0, 'id'], value: 'baseline' }, { path: ['knowledge_content', 'cox'], value: knowledge }];
  await tool('write-output', { path: task.output, field_updates });
  assert.deepEqual(JSON.parse(await readFile(task.output)), { sections: [{ ...section, id: 'baseline' }], knowledge_content: [knowledge] });
  await assert.rejects(tool('write-output', { path: task.instruction, field_updates }), /APA_ROLE_PATH_DENIED/);
});

test('Integrator syncs matched visual metadata and source-language map labels in the owned draft', async t => {
  const h = await harness(t);
  const root = join(h.directory, 'run-a');
  const resource = { id: 'fig-a', path: 'Figures/run-a/a.png', source_path: join(root, 'resources/results/a.png'), source_id: 'paper', locator: { kind: 'pdf-page', page: 3 } };
  const manifestPath = join(root, 'science/results-resources.json');
  const bytes = JSON.stringify({ version: 'reading-resources-1.0', resources: [resource] });
  await mkdir(dirname(manifestPath), { recursive: true });
  await writeFile(manifestPath, bytes);
  const ref = { path: manifestPath, resources_root: join(root, 'resources/results'), sha256: 'sha256:' + hash(bytes), byte_length: Buffer.byteLength(bytes) };
  const task = await h.create('integration', 'combine', { payload: { source_language: 'en', results_resources: { resource_manifest: ref } } });
  const child = await h.prompt(task, 'ses_combine');
  // Existing OpenCode children have the previous version's persisted scope.
  delete child.scope.integrationManifest;
  const sync = () => h.roles.operate({ binding: child, operation: 'sync-visual-handoff', context: h.context(child.sessionID, 'sync') });
  const draft = { visual_handoff: { resource_manifest: ref }, decisions: ['original'], presentation: { visuals: [{ id: resource.id, path: resource.path, caption: 'retained' }] } };
  await writeFile(task.output, JSON.stringify(draft));
  assert.equal(JSON.parse((await sync()).content).status, 'updated');
  const expected = structuredClone(draft);
  Object.assign(expected.presentation.visuals[0], { source_id: resource.source_id, locator: resource.locator });
  assert.deepEqual(JSON.parse(await readFile(task.output)), expected);
  const withCrop = structuredClone(expected);
  withCrop.presentation.visuals[0].source_path = resource.source_path;
  await writeFile(task.output, JSON.stringify(withCrop));
  assert.equal(JSON.parse((await sync()).content).status, 'updated');
  assert.deepEqual(JSON.parse(await readFile(task.output)), expected);
  assert.equal(JSON.parse((await sync()).content).status, 'unchanged');
  expected.presentation.map = { steps: [{ id: 'S1', label: 'Design' }], findings: [{ id: 'F1', label: 'Finding' }],
    step_links: [{ label: { en: 'Original transfer' } }] };
  await writeFile(task.output, JSON.stringify(expected));
  assert.equal(JSON.parse((await sync()).content).map_labels_updated, 2);
  expected.presentation.map.steps[0].label = { en: 'Design' };
  expected.presentation.map.findings[0].label = { en: 'Finding' };
  assert.deepEqual(JSON.parse(await readFile(task.output)), expected);
  assert.equal(JSON.parse((await sync()).content).status, 'unchanged');
  const patch = args => h.roles.operate({ binding: child, operation: 'write-output', args: { path: task.output, ...args },
    context: h.context(child.sessionID, 'patch') });
  const field_updates = [{ path: ['presentation', 'map', 'steps', 0, 'label', 'en'], value: 'Updated design' }];
  assert.equal(JSON.parse((await patch({ field_updates })).content).status, 'updated');
  expected.presentation.map.steps[0].label.en = 'Updated design';
  await assert.rejects(patch({ field_updates, content: '{}' }), /APA_ROLE_REVISION_FIELD_INVALID/);
  await assert.rejects(patch({ field_updates: [{ path: ['missing'], value: 1 }] }), /APA_ROLE_REVISION_FIELD_INVALID/);
  assert.deepEqual(JSON.parse(await readFile(task.output)), expected);
  draft.presentation.visuals[0].path = 'Figures/other.png';
  const mismatched = JSON.stringify(draft);
  await writeFile(task.output, mismatched);
  await assert.rejects(sync(), /APA_ROLE_VISUAL_IDENTITY_MISMATCH/);
  assert.equal(await readFile(task.output, 'utf8'), mismatched);
  await writeFile(manifestPath, bytes + ' ');
  await assert.rejects(sync(), /APA_ROLE_RESULTS_MANIFEST_CHANGED/);
});

test('configured role instructions and exact read grants agree across the workflow', async t => {
  const h = await harness(t);
  const runRoot = join(h.directory, 'run-a');
  const snapshot = join(h.directory, '.runtime', 'apa-code', '1'.repeat(64));
  const candidateRoot = join(h.directory, 'candidate');
  const fixture = async (root, path, data = '{}') => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data);
    return file;
  };
  const contract = await fixture(snapshot, 'docs/apa-v3/current-contracts.md', 'frozen contract');
  const layout = await fixture(snapshot, 'docs/apa-v3/reading-first-obsidian.md', 'frozen layout');
  const notAssigned = await fixture(snapshot, 'docs/apa-v3/reading-session.md', 'unassigned');
  const liveContract = await fixture(h.directory, 'docs/apa-v3/current-contracts.md', 'live contract');
  const parse = await fixture(runRoot, 'parse/paper/content_list.json');
  const foreignParse = await fixture(h.directory, 'other-run/parse/content_list.json');
  const observation = await fixture(runRoot, 'science/accepted.json');
  const readerView = await fixture(runRoot, 'reading/accepted.json');
  const supportNote = await fixture(runRoot, 'review/support/knowledge.md');
  const pollutingNote = await fixture(runRoot, 'review/support/neighbor.md');
  const canvas = await fixture(candidateRoot, 'Figures/reading.canvas');
  const foreignCanvas = await fixture(candidateRoot, 'Figures/adjacent.canvas');
  const registry = await fixture(runRoot, 'science/registry.json');
  const archivedMethod = await fixture(runRoot, 'recovery/official.html', 'archived source');
  const adjacentMethod = await fixture(runRoot, 'recovery/other.html', 'another source');
  const pdf = await fixture(h.directory, 'Clippings/paper.pdf', 'fixture PDF identity');
  const supplement = await fixture(h.directory, 'Clippings/supplement.pdf', 'fixture PDF identity');
  const source = { id: 'paper', path: pdf, sha256: hash('fixture PDF identity'), byte_length: Buffer.byteLength('fixture PDF identity') };
  const source2 = { ...source, id: 'supplement', path: supplement };
  const translationPaths = { source_view_path: 'translation/source.json', translation_context_path: 'translation/context.json', progress_path: 'translation/progress.json' };
  const translation = await Promise.all(Object.values(translationPaths).map(path => fixture(runRoot, path)));
  const canRead = (binding, path) => h.roles.authorize({ binding, event: {
    ...h.context(binding.sessionID, 'read'), tool: 'read', input: { path },
  } });
  const cases = [
    { role: 'evidence', payload: { sources: [source], parser_files: [parse, foreignParse] }, reads: [contract, parse], sourceIds: ['paper'] },
    { role: 'methods', payload: { sources: [source], parser_files: [parse], committed_knowledge_registry: registry }, reads: [contract, parse, registry], sourceIds: ['paper'] },
    { role: 'results', payload: { sources: [source], parser_files: [parse] }, reads: [contract, parse], sourceIds: ['paper'] },
    { role: 'interpretation', payload: { sources: [source], parser_files: [parse, foreignParse] }, reads: [contract, parse] },
    { role: 'scientific-reading', payload: {}, reads: [contract] },
    { role: 'integration', payload: { committed_knowledge_registry: registry }, reads: [contract, layout, registry] },
    { role: 'english-writer', payload: { sources: [source], handoff: { science_index: [{ path: observation }] } }, reads: [] },
    { role: 'chinese-writer', payload: { sources: [source], handoff: { science_index: [{ path: observation }] } }, reads: [] },
    { role: 'translation', task: translationPaths, payload: {}, reads: translation },
    { role: 'reading-editor', payload: { view_receipts: [{ path: readerView }] }, reads: [readerView] },
    { role: 'independent-verifier', payload: { review_scope: 'overall', handoff: { sources: [source] }, support_note_files: [{ path: supportNote }],
      presentation: { generated_assets: [{ path: 'Figures/reading.canvas' }], assetPaths: ['Figures/reading.canvas', 'Figures/adjacent.canvas'] } },
      reads: [supportNote, canvas], sourceIds: ['paper'] },
    { role: 'independent-verifier', payload: { review_scope: 'local', sources: [source] }, reads: [], sourceIds: ['paper'] },
    { role: 'methods', task: { source_root: 'recovery/methods' }, payload: { original_sources: [source, source2],
      gaps: [{ source_kind: 'original_page', source_ids: ['paper'] }, { source_kind: 'official_method', source_ids: ['method'] }],
      enrichment_policy: { sources: [{ id: 'method', kind: 'official_method', path: archivedMethod,
        sha256: hash('archived source'), byte_length: Buffer.byteLength('archived source') }] } },
      reads: [archivedMethod], sourceIds: ['paper'] },
  ];
  for (const [index, { role, payload, reads, task, sourceIds = [] }] of cases.entries()) {
    const upstream = { receipt: { path: observation } };
    const roleTask = await h.create(role, 'task-' + index, { snapshot, candidateRoot, payload: { ...payload, upstream: { evidence: upstream } }, task });
    const binding = await h.prompt(roleTask, 'ses_scope' + index);
    const expectedReads = [roleTask.instruction, observation, ...reads];
    for (const path of expectedReads) assert.equal(await canRead(binding, path), true, role + ': ' + path);
    for (const path of [contract, layout, notAssigned, liveContract, parse, foreignParse, registry, pdf, supplement, readerView, supportNote,
      pollutingNote, canvas, foreignCanvas, archivedMethod, adjacentMethod, ...translation].filter(path => !expectedReads.includes(path))) {
      assert.equal(await canRead(binding, path), false, role + ': ' + path);
    }
    assert.deepEqual(binding.scope.sources.map(item => item.id), sourceIds, role);
    assert.deepEqual(binding.scope.referenceDocuments, reads.filter(file => file === contract || file === layout), role);
    assert.equal(binding.scope.nativePath, roleTask.output, role);
  }
});

test('versioned Writer keeps accepted sections across restart, replay and a conflicting native draft', async t => {
  const h = await harness(t);
  const prior = { language: 'en', sections: ['one','two'].map(id => ({ id, heading: id, paragraphs: ['Original.'] })), placements: { visuals: [] } };
  const task = await h.create('english-writer','en-r2',{payload:{
    language:'en', handoff:{presentation:{}}, prior_view:prior,
    revision_submission_profile:'reading-revision-1.1',
    writer_repair_scope:{profile:'reading-writer-repair-1.0'},
    issues:[{severity:'material',repair_scope:{status:'located',section_ids:['one','two'],knowledge_ids:[],visual_ids:[],editor_fields:[]}}]
  }});
  const binding = await h.prompt(task,'ses_versioned');
  let roles = h.roles;
  const call = async (operation,args) => JSON.parse((await roles.operate({binding,operation,args,context:h.context(binding.sessionID,operation)})).content);
  const original = (await call('describe-assignment')).revision_base;
  assert.match(original,/^sha256:/);
  const first = { base_fingerprint:original, section_updates:[{section_id:'one',paragraphs:['First.']}] };
  const receipt = await call('submit-output',first);
  assert.equal(receipt.status,'ready-for-collection');
  roles = h.setup();
  assert.deepEqual(await call('submit-output',first),receipt);
  const next = {base_fingerprint:receipt.result_fingerprint,section_updates:[{section_id:'two',paragraphs:['Second.']}]};
  assert.equal((await call('submit-output',{...next,base_fingerprint:original})).code,'APA_ROLE_REVISION_STALE');
  await writeFile(task.output,JSON.stringify(prior));
  assert.equal((await call('submit-output',next)).code,'APA_ROLE_NATIVE_DRAFT_CHANGED');
  await writeFile(task.output,JSON.stringify({...prior,sections:[{...prior.sections[0],paragraphs:['First.']},prior.sections[1]]}));
  assert.equal((await call('submit-output',next)).status,'ready-for-collection');
  assert.deepEqual(JSON.parse(await readFile(task.output)).sections.map(row => row.paragraphs[0]),['First.','Second.']);
});

test('scoped Writer registers new gap IDs without reconstructing hidden prior headings', async t => {
  const h = await harness(t);
  const prior = {language:'en',sections:[
    {id:'target',heading:'Result',paragraphs:['Updated finding.']},
    {id:'secret',heading:'Hidden heading',paragraphs:['Unassigned.']},
  ],placements:{visuals:[]},enrichment_consumption:[{gap_id:'previous',section_heading:'Hidden heading'}]};
  const task = await h.create('english-writer','en-r3',{payload:{
    revision_submission_profile:'reading-revision-1.2',language:'en',prior_view:prior,handoff:{presentation:{}},
    writer_repair_scope:{profile:'reading-writer-repair-1.0',enrichment_gap_ids:['added']},
    issues:[{severity:'material',repair_scope:{status:'located',section_ids:['target'],knowledge_ids:[],visual_ids:[],editor_fields:[]}}],
    enrichment_context:{resolutions:[{gap_id:'previous',target_sections:['secret']},{gap_id:'added',target_sections:['target']}]},
  }});
  const binding = await h.prompt(task,'ses_gapwriter');
  const call = async (operation,args) => JSON.parse((await h.roles.operate({binding,operation,args,
    context:h.context(binding.sessionID,operation)})).content);
  const info = await call('describe-assignment');
  assert.doesNotMatch((await call('read-assignment')).text,/Hidden heading/);
  const saved = await call('submit-output',{base_fingerprint:info.revision_base,
    section_updates:[{section_id:'target',gap_ids:['added']}]});
  assert.equal(saved.status,'saved',JSON.stringify(saved));
  assert.deepEqual(JSON.parse(await readFile(info.draft_path)),{...prior,enrichment_consumption:[
    ...prior.enrichment_consumption,{gap_id:'added',section_heading:'Result'}]});
  assert.match(info.instructions,/section_updates.*gap_ids/);
});

test('1.2 scoped Writer can correct inputs on one handle and must precheck the current declared draft', async t => {
  const h = await harness(t);
  const review = 'sha256:' + 'a'.repeat(64);
  const prior = {language:'en',sections:[
    {id:'target',heading:'Target',paragraphs:['Before.']},
    {id:'secret',heading:'Do not disclose',paragraphs:['Unassigned baseline.']},
  ],placements:{visuals:[]}};
  const requirement = {review_receipt_fingerprint:review,issue_id:'issue-2',requirement_id:'range',
    target:{kind:'section',id:'target',language:'en'},repair_owner:'writer',evidence_locations:['primary#page:1']};
  const dispatch = await h.create('english-writer','bounded-writer',{payload:{
    revision_submission_profile:'reading-revision-1.2',language:'en',prior_view:prior,handoff:{presentation:{}},
    writer_repair_scope:{profile:'reading-writer-repair-1.0'},
    issues:[{severity:'material',repair_scope:{status:'located',section_ids:['target'],knowledge_ids:[],visual_ids:[],editor_fields:[]}}],
    repair_requirements:[requirement],
  }});
  const childID = 'ses_boundedwriter';
  const binding = await h.prompt(dispatch,childID);
  let roles = h.roles, sequence = 0;
  const call = async (operation,args,id='tool'+sequence++) => JSON.parse((await roles.operate({binding,operation,args,
    context:h.context(childID,id)})).content);
  const info = await call('describe-assignment');
  const hostEvent = (tool,path) => ({...h.context(childID,tool),tool,input:{path}});
  assert.equal(await roles.authorize({binding,event:hostEvent('read',dispatch.instruction)}),false);
  assert.equal(await roles.authorize({binding,event:hostEvent('write',dispatch.output)}),false);
  assert.equal(await roles.authorize({binding,event:hostEvent('write',info.draft_path)}),true);
  assert.doesNotMatch((await call('read-assignment')).text,/Unassigned baseline/);
  assert.match((await call('read-assignment',{section_id:'target'})).text,/Before/);
  assert.equal((await call('read-assignment',{section_id:'secret'})).code,'APA_ROLE_WRITER_SECTION_OUT_OF_SCOPE');
  assert.equal((await call('read-assignment',{section_id:'unknown'})).code,'APA_ROLE_WRITER_SECTION_UNKNOWN');
  const base = info.revision_base;
  const mixed = {base_fingerprint:base,section_updates:[{section_id:'target',paragraphs:['Changed.']}],field_updates:[]};
  const bad = await call('submit-output',mixed,'redelivery');
  assert.deepEqual(bad.conflicts,['section_updates','field_updates']);
  roles = h.setup();
  assert.deepEqual(await call('submit-output',mixed,'redelivery'),bad);
  assert.equal((await call('submit-output',mixed)).code,'APA_ROLE_REVISION_FIELD_INVALID');
  assert.equal((await call('submit-output',mixed)).code,'APA_ROLE_NO_PROGRESS');
  const unknownField = await call('submit-output',{base_fingerprint:base,
    section_updates:[{section_id:'target',paragraphs:['Changed.'],language:'en'}]});
  assert.equal(unknownField.field,'section_updates[0]');
  const saved = await call('submit-output',{base_fingerprint:base,section_updates:mixed.section_updates});
  assert.equal(saved.status,'saved');
  await assert.rejects(readFile(dispatch.output),{code:'ENOENT'});
  assert.equal(await roles.authorize({binding,event:hostEvent('read',info.draft_path)}),false);
  assert.equal((await call('check-output')).code,'READING_REPAIR_DECLARATIONS_REQUIRED');
  const declaration = {review_receipt_fingerprint:review,issue_id:'issue-2',requirement_id:'range',
    before_location:'section:target#en#old',after_location:'section:target#en#new',evidence_location:'primary#page:1',status:'addressed'};
  const complete = await call('submit-output',{base_fingerprint:saved.result_fingerprint,repair_declarations:[declaration]});
  assert.equal(complete.status,'ready-for-collection');
  assert.equal(JSON.parse(await readFile(dispatch.output)).sections[0].paragraphs[0],'Changed.');
  await roles.after({binding:h.store.get(h.parentID),event:{...dispatch.event,status:'completed',result:h.returnValue(childID)}});
  const admitted = h.store.get(h.parentID).roleDispatches[0].admittedAt;
  h.sessions.set(childID,{...h.sessions.get(childID),outcome:'succeeded',time:{busy:admitted,idle:admitted+1}});
  await writeFile(dispatch.output,JSON.stringify({...prior,language:'en'}));
  const collect = async () => JSON.parse((await roles.operate({binding:h.store.get(h.parentID),operation:'collect',args:{action_id:dispatch.action.action_id}})).content)[0];
  assert.equal((await collect()).code,'APA_ROLE_OUTPUT_PRECHECK_REQUIRED');
  roles = h.setup();
  assert.equal((await call('check-output')).status,'ready-for-collection');
  assert.equal((await collect()).status,'accepted');
  assert.equal(h.events.filter(row=>row.event.kind==='result').length,1);
});

test('1.3 Writer reads accepted context and preserves a protected gap through repeated repair attempts', async t => {
  const h = await harness(t);
  const priorPath = join(h.directory,'run-a','reading','en-r2.json');
  const prior = {language:'en',sections:[
    {id:'target',heading:'Findings',paragraphs:['An estimate.']},
    {id:'old',heading:'Cohort',paragraphs:['The eligible cohort.']},
  ],placements:{visuals:[],knowledge:[]},
  enrichment_consumption:[{gap_id:'screen-totals',section_heading:'Cohort'}]};
  await mkdir(dirname(priorPath),{recursive:true});
  await writeFile(priorPath,JSON.stringify(prior));
  const task = await h.create('english-writer','en-r3',{payload:{
    revision_submission_profile:'reading-revision-1.3',language:'en',prior_view:prior,handoff:{presentation:{}},
    writer_repair_scope:{profile:'reading-writer-repair-1.0',prior_view_receipt:{path:priorPath},enrichment_gap_ids:['screen-totals','new-estimate']},
    issues:[{severity:'material',repair_scope:{status:'located',section_ids:['target'],knowledge_ids:[],visual_ids:[],editor_fields:[]}}],
    enrichment_context:{resolutions:[
      {gap_id:'screen-totals',status:'recovered',target_sections:['target','old']},
      {gap_id:'new-estimate',status:'recovered',target_sections:['target']},
    ]},
  }});
  const binding = await h.prompt(task,'ses_revisions');
  let roles=h.roles, seq=0;
  const call = async (operation,args={},id='writer'+seq++) => JSON.parse((await roles.operate({binding,operation,args,
    context:h.context(binding.sessionID,id)})).content);
  const info = await call('describe-assignment');
  assert.equal(info.path_states.find(row=>row.path===priorPath).state,'accepted');
  assert.equal((await call('read-assignment',{path:info.draft_path})).code,'APA_ROLE_READ_NOT_GENERATED');
  assert.match((await call('read-assignment',{path:priorPath})).text,/Cohort/);
  const hostWrite = { ...h.context(binding.sessionID,'native'),tool:'write',input:{path:info.draft_path,content:JSON.stringify(prior)} };
  assert.equal(await roles.authorize({binding,event:hostWrite}),false);
  assert.equal((await call('write-output',{path:info.draft_path,content:JSON.stringify(prior)})).code,'APA_ROLE_STRUCTURED_REVISION_REQUIRED');
  assert.equal((await call('submit-output',{content:JSON.stringify(prior),base_fingerprint:info.revision_base})).code,'APA_ROLE_REVISION_FIELD_INVALID');
  const move = heading=>({base_fingerprint:info.revision_base,section_updates:[
    {section_id:'target',heading,gap_ids:['screen-totals']},
  ]});
  const first = await call('submit-output',move('Diff A'),'move');
  assert.equal(first.field,'enrichment_consumption[screen-totals].section_heading');
  assert.deepEqual(first.previous_section_ids,['old']);
  roles=h.setup();
  assert.deepEqual(await call('submit-output',move('Diff A'),'move'),first);
  const blocked=await call('submit-output',move('Diff B'));
  assert.equal(blocked.code,'APA_ROLE_NO_PROGRESS');
  assert.equal(blocked.attempts,2);
  const saved = await call('submit-output',{base_fingerprint:info.revision_base,section_updates:[
    {section_id:'target',heading:'New findings',paragraphs:['An estimate with its denominator.'],gap_ids:['new-estimate']},
  ]});
  assert.equal(saved.status,'saved',JSON.stringify(saved));
  const draft = JSON.parse((await call('read-assignment',{path:info.draft_path})).text);
  assert.deepEqual(draft.enrichment_consumption,[...prior.enrichment_consumption,{gap_id:'new-estimate',section_heading:'New findings'}]);
  const stale=await call('submit-output',{base_fingerprint:info.revision_base,section_updates:[
    {section_id:'target',heading:'Other'},
  ]});
  assert.equal(stale.code,'APA_ROLE_REVISION_STALE');
  assert.equal(stale.revision_base,saved.result_fingerprint);
  assert.equal(stale.draft_path,info.draft_path);
});

test('1.3 original-page Results revision accepts structured objects only for its assigned gaps and charts', async t => {
  const h = await harness(t);
  const task = await h.create('results','enrich-late-results',{ task:{source_root:'enrichment/results'},payload:{
    revision_submission_profile:'reading-revision-1.3',
    gaps:[{id:'panel-b',source_kind:'original_page',source_ids:['paper']}],
    original_page_results_repair:{scope:[{gap_id:'panel-b',visual_ids:['fig1'],source_ids:['paper']}]},
    chart_registration:{targets:[{gap_id:'panel-b',visual_id:'fig1',panel:'b'}],
      visuals:[{visual_id:'fig1'}],presentation_text_targets:[{gap_id:'panel-b',address:'fig1/b/label'}]},
  }});
  const binding = await h.prompt(task,'ses_results3');
  let seq = 0;
  const call = async (operation,args={}) => JSON.parse((await h.roles.operate({binding,operation,args,
    context:h.context(binding.sessionID,'results'+seq++)})).content);
  const info=await call('describe-assignment');
  assert.deepEqual(info.science_revision_targets,{resolutions:['panel-b'],visual_corrections:['fig1'],
    presentation_text_corrections:['panel-b#fig1/b/label'],chart_link_decisions:['panel-b#fig1#b']});
  assert.equal((await call('write-output',{content:'{}'})).code,'APA_ROLE_STRUCTURED_REVISION_REQUIRED');
  const submit=(path,value,base_fingerprint=info.revision_base)=>call('submit-output',{
    base_fingerprint,field_updates:[{path,value}],
  });
  const denied=await submit(['visual_corrections','fig2'],{visual_id:'fig2'});
  assert.equal(denied.code,'APA_ROLE_REVISION_FIELD_INVALID');
  const resolution={gap_id:'panel-b',status:'recovered',source_ids:['paper']};
  const saved=await submit(['resolutions','panel-b'],resolution);
  assert.equal(saved.status,'saved',JSON.stringify(saved));
  const other=await submit(['chart_link_decisions','panel-b#fig1#b'],{gap_id:'panel-b',visual_id:'fig1',panel:'c'},saved.result_fingerprint);
  assert.equal(other.code,'APA_ROLE_REVISION_FIELD_INVALID');
  assert.deepEqual(JSON.parse((await call('read-assignment',{path:info.draft_path})).text),{
    run_id:'run-a',role:'results',resolutions:[resolution],
  });
});

test('1.4 Writer lists all applicable origins of a knowledge ID and confines write permission', async t => {
  const h = await harness(t);
  const knowledge = id => ({id,definition:'Original knowledge description.',application_section_ids:['findings']});
  const prior = {language:'en',sections:[{id:'findings',heading:'Findings',paragraphs:['A synthetic estimate.']}],
    knowledge_content:['model','assigned','translation','minor','unlocated','unassigned'].map(knowledge),
    placements:{visuals:[],knowledge:[]}};
  const review = (knowledgeId,stage,fields={}) => ({
    severity:'material',repair_owner:'writer',issue_id:'issue-1',review_round:stage,
    detail:'Review targeting ' + knowledgeId,
    review_receipt_fingerprint:'sha256:' + hash(String(stage)),affected_languages:['en'],
    repair_scope:{status:'located',knowledge_ids:[knowledgeId],section_ids:['findings'],visual_ids:[],editor_fields:[]},
    ...fields,
  });
  const refs = [review('model',1),review('model',2),review('translation',3,{affected_languages:['zh-CN']}),
    review('minor',4,{severity:'minor'}),review('unlocated',5,{repair_scope:{status:'unlocated',knowledge_ids:['unlocated']}})];
  const repair_requirements = refs.slice(0,2).map(({issue_id,review_receipt_fingerprint},i)=>({
    issue_id,review_receipt_fingerprint,requirement_id:'requirement-' + i,
    target:{kind:'knowledge',id:'model',language:'en'},repair_owner:'writer',
    locator_prefix:'knowledge:model#en',evidence_locations:['primary#page:1'],
  }));
  const task = await h.create('english-writer','knowledge-r2',{payload:{
    revision_submission_profile:'reading-revision-1.4',language:'en',prior_view:prior,handoff:{presentation:{}},
    writer_repair_scope:{profile:'reading-writer-repair-1.0',knowledge_ids:['assigned','model','model']},
    issues:refs,review_issue_refs:refs,repair_requirements,
  }});
  const binding = await h.prompt(task,'ses_knowledge');
  let seq=0;
  const tool = async (operation,args={}) => JSON.parse((await h.roles.operate({binding,operation,args,
    context:h.context(binding.sessionID,'knowledge-'+seq++)})).content);
  const description = await tool('describe-assignment');
  assert.deepEqual(description.writer_revision.knowledge_ids,['assigned','model']);
  assert.deepEqual(description.writer_revision.knowledge_target_origins.model,[
    {kind:'direct-assignment'},...refs.slice(0,2).map(({issue_id,review_receipt_fingerprint,review_round},i)=>({
      kind:'material-issue',issue_id,review_receipt_fingerprint,review_round,requirement_ids:['requirement-'+i],
    })),
  ]);
  assert.deepEqual((await tool('describe-assignment',{knowledge_id:'model'})).sources,
    description.writer_revision.knowledge_target_origins.model);
  const read = await tool('read-assignment',{knowledge_id:'model',limit:1});
  assert.equal(read.knowledge_id,'model');
  assert.equal(read.next,2);
  assert.equal((await tool('read-assignment',{knowledge_id:'model',offset:read.next})).code,'APA_ROLE_REVISION_STALE');
  const later=await tool('read-assignment',{knowledge_id:'model',offset:read.next,content_fingerprint:read.content_fingerprint});
  assert.match(later.text,/"id": "model"/);
  for (const id of ['translation','minor','unlocated','unassigned']) {
    assert.equal((await tool('read-assignment',{knowledge_id:id})).code,'APA_ROLE_WRITER_KNOWLEDGE_DENIED');
  }
  assert.equal((await tool('write-output',{path:description.draft_path,content:JSON.stringify(prior)})).code,'APA_ROLE_STRUCTURED_REVISION_REQUIRED');
  const denied=await tool('submit-output',{base_fingerprint:description.revision_base,
    field_updates:[{path:['knowledge_content','unassigned','definition'],value:'Out-of-scope edit.'}]});
  assert.equal(denied.status,'rejected',JSON.stringify(denied));
  assert.equal(denied.code,'READING_FIRST_REPAIR_SCOPE_EXCEEDED');
  const saved=await tool('submit-output',{base_fingerprint:description.revision_base,
    field_updates:[{path:['knowledge_content','model','definition'],value:'Corrected description.'}]});
  assert.equal(saved.status,'saved',JSON.stringify(saved));
  const checked=await tool('check-output',{base_fingerprint:saved.result_fingerprint,
    repair_declarations:repair_requirements.map(({issue_id,review_receipt_fingerprint,requirement_id,locator_prefix})=>({
      issue_id,review_receipt_fingerprint,requirement_id,status:'addressed',before_location:locator_prefix,
      after_location:locator_prefix,evidence_location:'primary#page:1',
    }))});
  assert.equal(checked.status,'ready-for-collection',JSON.stringify(checked));
  assert.deepEqual(JSON.parse(await readFile(task.output,'utf8')).knowledge_content,
    prior.knowledge_content.map(row=>row.id==='model' ? {...row,definition:'Corrected description.'} : row));
});

test('1.3 different denied paths do not count as retries of the same target', async t => {
  const h=await harness(t);
  const task=await h.create('translation','initial-translation',{task:{
    source_view_path:'reading/en.json',translation_context_path:'control/translation.json',
    progress_path:'control/translation-progress.json',
  },payload:{revision_submission_profile:'reading-revision-1.3'}});
  const binding=await h.prompt(task,'ses_pathconflicts');
  let seq=0;
  const attempt=async path=>JSON.parse((await h.roles.operate({binding,operation:'write-output',
    args:{path,content:'{}'},context:h.context(binding.sessionID,'path'+seq++)})).content);
  const first=join(h.directory,'run-a','private-a.json');
  const second=join(h.directory,'run-a','private-b.json');
  assert.equal((await attempt(first)).code,'APA_ROLE_PATH_DENIED');
  assert.equal((await attempt(second)).code,'APA_ROLE_PATH_DENIED');
  const repeated=await attempt(second);
  assert.equal(repeated.code,'APA_ROLE_NO_PROGRESS');
  assert.equal(repeated.rejection_code,'APA_ROLE_PATH_DENIED');
});

test('1.2 Verifier uses the fingerprinted supplement only for its assigned issue and logs its read extent', async t => {
  const h = await harness(t);
  const runRoot = join(h.directory,'run-a');
  const targetFile = join(runRoot,'control','detail.txt');
  const review = 'sha256:'+'b'.repeat(64);
  const ref = {review_receipt_fingerprint:review,issue_id:'issue-3',target_id:'part-a',kind:'section'};
  const content = 'First portion.\nSecond portion.';
  await mkdir(dirname(targetFile),{recursive:true});
  await writeFile(targetFile,content);
  const dispatch = await h.create('independent-verifier','local-detail',{payload:{revision_submission_profile:'reading-revision-1.2',
    review_read_targets:[{...ref,content_ref:{path:targetFile,sha256:'sha256:'+hash(content),byte_length:Buffer.byteLength(content)}}]}});
  const binding = await h.prompt(dispatch,'ses_localdetail');
  let seq = 0;
  const read = async args => JSON.parse((await h.roles.operate({binding,operation:'read-assignment',args,
    context:h.context(binding.sessionID,'detail'+seq++)})).content);
  assert.equal(await h.roles.authorize({binding,event:{...h.context(binding.sessionID,'native'),tool:'read',input:{path:targetFile}}}),false);
  assert.equal((await read({path:targetFile})).code,'APA_ROLE_PATH_DENIED');
  assert.equal((await read({...ref,issue_id:'issue-1',reason:'Check comparison.'})).code,'APA_ROLE_REVIEW_READ_TARGET_DENIED');
  const page = await read({...ref,reason:'Check the revised comparison.',limit:1});
  assert.equal(page.text,'First portion.');
  assert.equal(page.next,2);
  const [log] = h.store.get(binding.sessionID).roleToolProgress.reads;
  assert.equal(log.issue_id,ref.issue_id);
  assert.equal(log.bytes,Buffer.byteLength(page.text));
  await writeFile(targetFile,'Some changed text.');
  assert.equal((await read({...ref,reason:'Check the revised comparison.',offset:2})).code,'APA_ROLE_REVIEW_READ_TARGET_CHANGED');
});

test('1.3 Verifier indexes the checkpoint projection, verifies access and resumes an indexed read', async t => {
  const h = await harness(t);
  const runRoot = join(h.directory,'run-a');
  const targetPath = join(runRoot,'control','detail.txt');
  const text = 'First portion.\nSecond portion.';
  const fingerprint = 'sha256:'+hash(text);
  const content_ref = {path:targetPath,sha256:fingerprint,byte_length:Buffer.byteLength(text)};
  await mkdir(dirname(targetPath),{recursive:true});
  await writeFile(targetPath,text);
  const review_receipt_fingerprint = 'sha256:'+'b'.repeat(64);
  const review_issue_refs = ['issue-1','issue-2'].map(issue_id=>({issue_id,review_receipt_fingerprint}));
  const target = {target_id:'shared-section',kind:'section',content_ref};
  const review_read_targets = review_issue_refs.map(issue=>({...issue,...target}));
  const review_materials = Array.from({length:21},(_,index)=>({id:'material-'+(index+1),kind:'section',
    content_ref:index===20 ? {...content_ref,path:join(runRoot,'control','not-yet-readable.txt')} : content_ref}));
  const checkpointPayload = {revision_submission_profile:'reading-revision-1.3',review_scope:'local',
    review_issue_refs,review_materials,review_baseline:{assigned:review_read_targets.map(ref=>({...ref,fragments:[],fragment_count:2}))}};
  const {review_baseline,...visible} = checkpointPayload;
  const payload = {...visible,identity:{run_id:'run-a'},input_fingerprint:'sha256:'+'c'.repeat(64),review_read_targets};
  await assert.rejects(h.create('independent-verifier','conflict',{
    checkpointPayload,payload:{...payload,review_read_targets:review_read_targets.slice(1)},
  }),error=>error.code==='APA_ROLE_REVIEW_ASSIGNMENT_CONFLICT'&&error.details.field==='review_read_targets.length');
  const dispatch = await h.create('independent-verifier','indexed-review',{checkpointPayload,payload});
  const child = await h.prompt(dispatch,'ses_indexedreview');
  const otherPayload = {revision_submission_profile:'reading-revision-1.3',review_scope:'overall'};
  const other = await h.prompt(await h.create('independent-verifier','other-review',{
    checkpointPayload:{...otherPayload,review_baseline:{fingerprint}},
    payload:{...otherPayload,identity:{run_id:'run-a'},input_fingerprint:'sha256:'+'c'.repeat(64)},
  }),'ses_otherreview');
  let roles = h.roles, callNo = 0;
  const call = async (operation,args = {},binding=child) => JSON.parse((await roles.operate({binding,operation,args,
    context:h.context(binding.sessionID,'index'+callNo++)})).content);
  const first = await call('describe-assignment');
  assert.equal(first.review_material_count,23);
  assert.equal(first.review_materials.length,20);
  assert.equal(first.next_material_offset,21);
  assert.equal(first.review_materials[0].read_state,'unread');
  const second = await call('describe-assignment',{material_offset:21});
  assert.equal(second.review_materials.length,1);
  assert.deepEqual(second.review_read_targets.map(row=>row.issue_id),['issue-1','issue-2']);
  assert.equal(second.next_material_offset,null);
  assert.equal((await call('read-assignment',{material_id:'material-21',reason:'Check material availability'})).code,'APA_ROLE_REVIEW_READ_TARGET_MISSING');
  assert.equal((await call('describe-assignment',{material_offset:21})).review_materials[0].read_state,'unavailable');
  assert.equal((await call('read-assignment',{path:targetPath})).code,'APA_ROLE_PATH_DENIED');
  assert.equal((await call('read-assignment',{path:join(runRoot,'private.txt')})).code,'APA_ROLE_PATH_DENIED');
  const query = {material_id:'material-1',reason:'Compare one of the registered examples.'};
  assert.equal((await call('read-assignment',query,other)).code,'APA_ROLE_REVIEW_READ_TARGET_DENIED');
  assert.equal((await call('read-assignment',{...query,content_fingerprint:'sha256:'+'a'.repeat(64)})).code,'APA_ROLE_REVIEW_READ_TARGET_CHANGED');
  for (const {issue_id} of review_issue_refs) {
    const data = await call('read-assignment',{...target,review_receipt_fingerprint,issue_id,reason:'Verify original issue'});
    assert.equal(data.text,text);
  }
  const page = await call('read-assignment',{...query,limit:1});
  assert.equal(page.text,'First portion.');
  assert.equal((await call('describe-assignment')).review_materials[0].read_state,'partial');
  const parent = h.store.get(h.parentID);
  const dispatches = parent.roleDispatches.map(row=>row.childID===child.sessionID
    ? {...row,scope:{...row.scope,reviewPermissionsVerified:false,reviewReadTargets:[],reviewMaterials:[]}} : row);
  h.store.set(h.parentID,{...parent,roleDispatches:dispatches});
  h.store.set(child.sessionID,{...h.store.get(child.sessionID),scope:dispatches.find(row=>row.childID===child.sessionID).scope});
  roles=h.setup();
  const tail = await call('read-assignment',{...query,offset:page.next,column:page.next_column,content_fingerprint:page.content_fingerprint});
  assert.equal(tail.text,'Second portion.');
  assert.equal((await call('describe-assignment')).review_materials[0].read_state,'complete');
  await writeFile(targetPath,'A changed file.');
  assert.equal((await call('read-assignment',query)).code,'APA_ROLE_REVIEW_READ_TARGET_CHANGED');
  assert.equal((await call('describe-assignment')).review_materials[0].read_state,'changed');
});

test('1.4 Verifier pages all checklist rows and resumes a Chinese evidence line by fingerprint', async t => {
  const h = await harness(t);
  const runRoot = join(h.directory,'run-a');
  await mkdir(runRoot,{recursive:true});
  const path = join(runRoot,'evidence.txt');
  const text = '可核对的原始材料。'.repeat(900) + '关键比较在末尾。';
  await writeFile(path,text);
  const sha256 = 'sha256:' + hash(text);
  const review_materials = [{id:'accepted-results-example',kind:'science',content_ref:{path,sha256,byte_length:Buffer.byteLength(text)}}];
  const review_checklist = Array.from({length:11},(_,index)=>({id:'subject-'+index,kind:'science',
    location:'module-'+index,material_id:review_materials[0].id}));
  const evidence_baseline='sha256:' + hash('baseline');
  const checkpointPayload = {revision_submission_profile:'reading-revision-1.4',review_scope:'overall',
    review_materials,review_checklist,review_sources:[],evidence_baseline};
  const payload={...checkpointPayload,identity:{run_id:'run-a'},input_fingerprint:'sha256:' + hash('request')};
  const task=await h.create('independent-verifier','evidence-review',{checkpointPayload,payload});
  const binding=await h.prompt(task,'ses_evidencereview');
  let counter=0, roles=h.roles;
  const tool=async(operation,args={})=>JSON.parse((await roles.operate({binding,operation,args,
    context:h.context(binding.sessionID,'evidence-'+counter++)})).content);
  const checklist=[];
  for (let offset=1;offset;) {
    const page=await tool('describe-assignment',{checklist_offset:offset});
    assert.equal(page.review_checklist_count,11);
    assert.equal(page.baseline_fingerprint,evidence_baseline);
    checklist.push(...page.review_checklist);
    offset=page.next_checklist_offset;
  }
  assert.deepEqual(checklist,review_checklist);
  const args={material_id:review_materials[0].id,reason:'Compare the source conclusion.'};
  let page=await tool('read-assignment',args);
  assert.ok(page.next_column>1);
  assert.ok(Buffer.byteLength(JSON.stringify(page))<=16*1024);
  let seen=page.text;
  const next={...args,offset:page.next,column:page.next_column};
  assert.equal((await tool('read-assignment',next)).code,'APA_ROLE_REVIEW_READ_TARGET_CHANGED');
  roles=h.setup();
  do {
    page=await tool('read-assignment',{...args,offset:page.next,column:page.next_column,content_fingerprint:page.content_fingerprint});
    assert.equal(page.content_fingerprint,sha256);
    assert.ok(Buffer.byteLength(JSON.stringify(page))<=16*1024);
    seen+=page.text;
  } while (page.next);
  assert.equal(seen,text);
  assert.equal((await tool('read-assignment',{path})).code,'APA_ROLE_PATH_DENIED');
});

test('1.2 Results preserve module checkpoints when a native draft disagrees with its manifest or modules', async t => {
  const h = await harness(t);
  const runRoot = join(h.directory,'run-a');
  const resourceRoot = join(runRoot,'resources','results');
  const manifest = join(runRoot,'native','manifest.json');
  const source = {id:'paper',path:join(h.directory,'main.pdf'),sha256:'sha256:'+hash('source'),byte_length:6};
  await writeFile(source.path,'source');
  await mkdir(resourceRoot,{recursive:true});
  const ref = {source_id:'paper',locator:{kind:'pdf-page',page:1}};
  const module = {id:'estimate',source_id:'paper',title:'Estimate',question:'What changed?',sources:[ref],explanations:[],
    comparisons:[{objects:['group'],conditions:['baseline'],observations:[{
      statement:'Group estimate.',direction:'lower',attribution:'author_report',sources:[ref],
    }]}]};
  const dispatch = await h.create('results','checked-results',{payload:{revision_submission_profile:'reading-revision-1.2',
    result_module_inventory:[{id:module.id,sources:[ref]}],sources:[source],results_resources:{sources:[source],
      resources_root:resourceRoot,native_manifest_path:manifest,owned_manifest_path:join(runRoot,'owned','manifest.json')}}});
  const binding = await h.prompt(dispatch,'ses_checkedresults');
  let roles = h.roles, seq = 0;
  const call = async (operation,args) => JSON.parse((await roles.operate({binding,operation,args,
    context:h.context(binding.sessionID,'results'+seq++)})).content);
  const {draft_path} = await call('describe-assignment');
  const saved = await call('submit-result-module',{base_revision:0,module_id:module.id,content:JSON.stringify(module)});
  assert.equal(saved.revision,1);
  const malformed = await call('submit-result-module',{base_revision:1,module_id:module.id,content:'{'});
  assert.equal(malformed.code,'APA_ROLE_OUTPUT_INVALID');
  const state = await call('result-module-status');
  assert.deepEqual(state.saved,saved.saved);
  assert.deepEqual((await call('assemble-results',{base_revision:1,content:JSON.stringify({role:'results'})})).status,'saved');
  assert.equal((await call('check-output')).code,'SCIENCE_RESOURCE_MANIFEST_INVALID');
  const file = await call('write-output',{path:manifest,content:JSON.stringify({resources:[]})});
  assert.equal(file.normalization.field,'version');
  assert.notEqual(file.normalization.before,file.normalization.after);
  const correct = await call('assemble-results',{base_revision:2,content:JSON.stringify({resource_manifest:file.resource_manifest})});
  assert.equal(correct.status,'saved');
  const expected = await readFile(draft_path,'utf8');
  const changed = {...module,title:'Uncheckpointed replacement'};
  const event = {...h.context(binding.sessionID,'nativewriter'),tool:'write',
    input:{path:draft_path,content:JSON.stringify({...JSON.parse(expected),result_modules:[changed]})}};
  await roles.before({binding,event});
  await writeFile(draft_path,event.input.content);
  assert.equal((await call('check-output')).code,'RESULT_MODULE_NATIVE_CONFLICT');
  await assert.rejects(readFile(dispatch.output),{code:'ENOENT'});
  roles = h.setup();
  assert.deepEqual((await call('result-module-status')).saved,saved.saved);
  assert.equal((await call('assemble-results')).status,'saved');
  assert.equal(await readFile(draft_path,'utf8'),expected);
  await writeFile(manifest,JSON.stringify({version:'reading-resources-1.0',resources:[],unplanned:true}));
  assert.equal((await call('check-output')).code,'SCIENCE_RESOURCE_MANIFEST_INVALID');
  await writeFile(manifest,JSON.stringify({version:'reading-resources-1.0',resources:[]}));
  const complete = await call('check-output');
  assert.equal(complete.status,'ready-for-collection',JSON.stringify(complete));
  assert.equal(await readFile(dispatch.output,'utf8'),expected);
});

for (const profile of ['reading-revision-1.1','reading-revision-1.2']) test(`${profile} local translation submits only changed IDs across eleven sections and sixteen display labels`, async t => {
  const h = await harness(t);
  const task = { task_id:'translation-r2',native_path:'native/translation-r2.json',source_view_path:'translation/source.json',
    translation_context_path:'translation/context.json',progress_path:'translation/progress.json' };
  const runRoot = join(h.directory,'run-a');
  const sections=Array.from({length:11},(_,i)=>({id:'s'+i,heading:'Heading '+i,paragraphs:['Value '+i]}));
  const labels=Object.fromEntries(Array.from({length:16},(_,i)=>['label'+i,'Panel '+i]));
  const identities=Object.fromEntries(Object.keys(labels).map(id=>[id,{visual_id:id}]));
  const oldSource={language:'en',sections,knowledge_content:[],placements:{visuals:[],knowledge:[]}};
  const oldTarget={...oldSource,language:'zh-CN',sections:sections.map(s=>({...s,heading:'标题'+s.id,paragraphs:['数值'+s.id]})),
    presentation_text:Object.fromEntries(Object.keys(labels).map(id=>[id,'图'+id]))};
  const source={...oldSource,sections:[...sections.slice(0,-1),{...sections.at(-1),paragraphs:['New value.']}],
    enrichment_consumption:[{gap_id:'g',section_heading:'Heading 10'}]};
  const {prepareTranslationInputs,completeTranslationResult}=await import(pathToFileURL(join(codeRoot,'scripts/v3/reading-translation-progress.mjs')));
  const {instructionPayload}=prepareTranslationInputs({artifactRoot:runRoot,runId:'run-a',task,instructionProfile:'configured-reading-2.4',
    payload:{language:'zh-CN',source_view:source,prior_view:oldTarget,revision_submission_profile:profile,
      translation_context:{presentation_text:{...labels,label15:'Updated panel'},presentation_identities:identities}},
    previous:{source_view:oldSource,translation_view:oldTarget,translation_context:{presentation_text:labels,presentation_identities:identities},source_receipt:{id:'src'},translation_receipt:{id:'tgt'}}});
  const dispatch=await h.create('translation',task.task_id,{payload:instructionPayload,task});
  const binding=await h.prompt(dispatch,'ses_translator');
  const tool=async(operation,args)=>JSON.parse((await h.roles.operate({binding,operation,args,context:h.context(binding.sessionID,operation)})).content);
  const status=await tool('describe-assignment');
  assert.deepEqual(status.remaining_ids,{sections:['s10'],knowledge:[],presentation_text:['label15']});
  const first={base_fingerprint:status.revision_base,fragment:{collection:'sections',id:'s10',value:{id:'s10',heading:'新结果',paragraphs:['数值更新。']}}};
  const saved=await tool('submit-output',first);
  assert.equal(saved.status,'saved');
  const bad=await tool('submit-output',{base_fingerprint:saved.result_fingerprint,fragment:{collection:'presentation_text',id:'alien',value:'无效'}});
  assert.equal(bad.status,'rejected');
  const done=await tool('submit-output',{base_fingerprint:saved.result_fingerprint,fragment:{collection:'presentation_text',id:'label15',value:'新图注'}});
  assert.deepEqual(done.remaining_presentation_text,[]);
  if (profile==='reading-revision-1.2') {
    await assert.rejects(readFile(dispatch.output),{code:'ENOENT'});
    const finalized = await tool('check-output');
    assert.equal(finalized.status,'ready-for-collection',JSON.stringify(finalized));
  }
  const native=JSON.parse(await readFile(dispatch.output));
  const value=completeTranslationResult({input:instructionPayload,artifactRoot:runRoot,runId:'run-a',task,instructionProfile:'configured-reading-2.4',sourceView:source,nativeOutput:native}).value;
  assert.deepEqual(value.sections.slice(0,-1),oldTarget.sections.slice(0,-1));
  assert.equal(value.sections.length,11);
  assert.equal(Object.keys(value.presentation_text).length,16);
  assert.deepEqual(value.enrichment_consumption,[{gap_id:'g',section_heading:'新结果'}]);
});

for (const profile of ['reading-revision-1.1','reading-revision-1.2']) test(`${profile} Editor relocates an emphasis without changing unrelated presentation fields`, async t=>{
  const h=await harness(t);
  const {readingFirstViewsFingerprint,changedEditorAnchors}=await import(pathToFileURL(join(codeRoot,'scripts/v3/reading-first-editor.mjs')));
  const views=['en','zh-CN'].map(language=>({language,sections:[{id:'design',module_id:'methods',paragraphs:['Current finding.']}]}));
  const before=structuredClone(views);
  before[0].sections[0].paragraphs=['Original finding.'];
  const phrase={en:'Study design','zh-CN':'研究设计'};
  const prior={schema_version:'reading-editor-1.5',views_fingerprint:readingFirstViewsFingerprint(before),primary_finding_ids:[],
    argument:{question:{section_id:'design',text:phrase},conclusion:{section_id:'design',text:phrase},claims:[],branches:[],
      relations:[{from:'question',to:'conclusion',label:'范围限定'}],stage_map:{stages:[],transitions:[],step_text:{},finding_text:{}}},
    languages:Object.fromEntries(['en','zh-CN'].map(lang=>[lang,{overview:[{text:'Summary',section_ids:['design']}],methods:[],visuals:[],
      sections:[{section_id:'design',emphasis:lang==='en'?[{paragraph_index:0,text:'Original'}]:[],subheadings:[]}]}]))};
  const targets=changedEditorAnchors(prior,before,views);
  assert.equal(targets.length,1);
  const path = join(h.directory,'run-a','control','editor-validation.json');
  const bytes = JSON.stringify({views,prior_editor:prior});
  await mkdir(dirname(path),{recursive:true});
  await writeFile(path,bytes);
  const bounded = profile === 'reading-revision-1.2';
  const input = bounded ? {editor_validation_input:{path,byte_length:Buffer.byteLength(bytes),sha256:'sha256:'+hash(bytes)}}
    : {views,prior_editor:prior};
  const dispatch=await h.create('reading-editor','presentation-r2',{payload:{revision_submission_profile:profile,...input,
    views_fingerprint:readingFirstViewsFingerprint(views),staged_research_map:true,presentation:{map:{steps:[],findings:[]}},
    issues:[{severity:'material',kind:'format',repair_owner:'editor',repair_scope:{status:'located',section_ids:['design'],knowledge_ids:[],visual_ids:[],editor_fields:[]}}]}});
  const binding=await h.prompt(dispatch,'ses_editor');
  const tool=async(operation,args)=>JSON.parse((await h.roles.operate({binding,operation,args,context:h.context(binding.sessionID,operation)})).content);
  const base=(await tool('describe-assignment')).revision_base;
  const patch=(text,version=base)=>({base_fingerprint:version,field_updates:[{path:[...targets[0].path,'text'],value:text}]});
  const invalid=await tool('submit-output',patch('Missing'));
  if (bounded) {
    assert.equal(invalid.status,'saved');
    assert.equal(invalid.pending_dependencies[0].code,'READING_FIRST_EDITOR_EMPHASIS_INVALID');
    assert.equal((await tool('check-output')).code,'READING_FIRST_EDITOR_EMPHASIS_INVALID');
    const draft = binding.scope.draftPath;
    const confirmed = await readFile(draft,'utf8');
    const content = confirmed.replace('"Missing"','"Curr"');
    assert.notEqual(content,confirmed);
    const event = {...h.context(binding.sessionID,'direct'),tool:'write',input:{path:draft,content}};
    await assert.rejects(h.roles.before({binding,event}),{code:'APA_ROLE_NATIVE_DRAFT_CHANGED'});
    assert.equal((await tool('write-output',{path:draft,content})).code,'APA_ROLE_NATIVE_DRAFT_CHANGED');
    assert.equal(await readFile(draft,'utf8'),confirmed);
    assert.equal((await tool('read-assignment',{path})).code,'APA_ROLE_PATH_DENIED');
    assert.doesNotMatch((await tool('read-assignment')).text,/Original finding/);
    // A pre-fix host wrote over the last saved revision. Both versions must be acknowledged.
    await writeFile(draft,content);
    const info = await tool('describe-assignment');
    const recover = {base_fingerprint:info.revision_base,completion_fingerprint:info.completion_fingerprint};
    assert.equal(info.revision_base,invalid.result_fingerprint);
    assert.match(info.instructions,/completion_fingerprint/);
    assert.equal((await tool('check-output')).code,'APA_ROLE_NATIVE_DRAFT_CHANGED');
    assert.equal((await tool('submit-output',patch('Current',info.revision_base))).code,'APA_ROLE_NATIVE_DRAFT_CHANGED');
    assert.equal((await tool('submit-output',{...recover,base_fingerprint:base})).code,'APA_ROLE_REVISION_STALE');
    assert.equal((await tool('submit-output',{...recover,completion_fingerprint:base})).code,'APA_ROLE_NATIVE_DRAFT_CHANGED');
    assert.equal((await tool('submit-output',{...recover,content})).code,'APA_ROLE_REVISION_FIELD_INVALID');
    assert.equal(await readFile(draft,'utf8'),content);
    const saved = await tool('submit-output',recover);
    assert.equal(saved.status,'saved');
    assert.deepEqual(await tool('submit-output',recover),saved);
    assert.equal((await tool('describe-assignment')).revision_base,saved.result_fingerprint);
    assert.equal((await tool('check-output')).status,'ready-for-collection');
    assert.equal((await tool('submit-output',patch('Current',saved.result_fingerprint))).status,'saved');
    assert.equal((await tool('check-output')).status,'ready-for-collection');
  } else {
    assert.equal(invalid.code,'READING_FIRST_EDITOR_EMPHASIS_INVALID');
    assert.match(invalid.field,/emphasis/);
    assert.equal((await tool('submit-output',patch('Current'))).status,'ready-for-collection');
  }
  const complete=JSON.parse(await readFile(dispatch.output));
  assert.deepEqual(complete.argument,prior.argument);
  assert.deepEqual(complete.languages['zh-CN'],prior.languages['zh-CN']);
  assert.equal(complete.views_fingerprint,readingFirstViewsFingerprint(views));
});

test('Results uses the same frozen inventory through native write and module tools after host restart', async t => {
  const h = await harness(t);
  const source = { id: 'paper', path: join(h.directory, 'main.pdf'), sha256: hash('source'), byte_length: 6 };
  await writeFile(source.path, 'source');
  const ref = { source_id: source.id, locator: { kind: 'pdf-page', page: 1 } };
  const modules = ['marker', 'aggregate'].map(id => ({
    id, sources: [ref], title: id, question: 'What is the effect?', explanations: [],
    comparisons: [{ objects: ['group'], conditions: ['baseline'], observations: [{
      statement: id === 'marker' ? 'x'.repeat(75000) : 'Group estimate.', direction: 'lower', attribution: 'author_report', sources: [ref],
    }] }],
  }));
  const root = join(h.directory, 'run-a');
  const task = await h.create('results', 'results', { payload: { sources: [source],
    result_module_inventory: modules.map(({id,sources}) => ({id,sources})), results_resources: { sources: [source],
      resources_root: join(root, 'resources', 'results'), native_manifest_path: join(root, 'native', 'manifest.json'),
      owned_manifest_path: join(root, 'science', 'manifest.json') } } });
  const binding = await h.prompt(task, 'ses_results');
  let roles = h.roles;
  const call = async (operation,args = {}) => JSON.parse((await roles.operate({binding,operation,args,context:h.context(binding.sessionID,operation)})).content);
  const native = content => ({...h.context(binding.sessionID,'write'),tool:'write',input:{path:task.output,content}});
  assert.match((await call('describe-assignment')).instructions,/submit-result-module/);
  const full = JSON.stringify({ result_modules: modules, role: 'results' }), event = native(full);
  await roles.before({binding,event});
  await writeFile(task.output,full);
  await roles.after({binding,event});
  const first = await call('result-module-status');
  const short = JSON.stringify({result_modules:[modules[1]]});
  assert.equal((await call('write-output',{path:task.output,content:short})).status,'rejected');
  await assert.rejects(() => roles.before({binding,event:native(short)}),/SCIENCE_CONTENT_INVALID/);
  roles = h.setup();
  const update = await call('submit-result-module',{module_id:'aggregate',base_revision:first.revision,
    content:JSON.stringify({...modules[1],title:'Updated aggregate'})});
  assert.deepEqual(update.saved[0],first.saved[0]);
  assert.equal((await call('assemble-results')).status,'ready-for-collection');
  const saved=JSON.parse(await readFile(task.output,'utf8'));
  assert.deepEqual(saved.result_modules[0],modules[0]);
  assert.equal(saved.result_modules[1].title,'Updated aggregate');
  const resource_manifest = { path: join(root, 'science', 'manifest.json'), sha256: 'sha256:' + hash('updated') };
  await call('assemble-results', { base_revision: update.revision, content: JSON.stringify({ resource_manifest }) });
  assert.deepEqual(JSON.parse(await readFile(task.output)), { ...saved, resource_manifest });
  t.diagnostic(JSON.stringify({native_write_bytes:Buffer.byteLength(full),short_overwrite_bytes:Buffer.byteLength(short),
    module_input_bytes:Buffer.byteLength(JSON.stringify({...modules[1],title:'Updated aggregate'})),assembled_bytes:Buffer.byteLength(JSON.stringify(saved)),rejected_writes:2}));
});
