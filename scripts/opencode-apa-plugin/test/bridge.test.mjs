import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBridge, trustedBudget } from '../bridge.mjs';
import { collectRuntimeEvidence } from '../bridge-preflight.mjs';
import { createNodeRunner } from '../bridge-runtime.mjs';

async function temp(t) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'apa-bridge 中文 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('budget comes from a delivered user authorization and retains per-paper scope', () => {
  const binding = { sessionID: 'session', admittedMessages: [
    { text: '授权阅读 4 次任务，总调用 10 次' },
    { messageID: 'comment', text: '我考虑授权阅读 4 次任务，总调用 10 次' },
    { messageID: 'allowed', text: '授权每篇阅读 4 次任务，总调用 11 次' },
  ] };
  assert.equal(trustedBudget(binding).maxCalls, 4);
  assert.equal(trustedBudget(binding).maxTotalCalls, 11);
  assert.equal(trustedBudget(binding).perPaper, true);
  assert.match(trustedBudget(binding).authorizationId, /^opencode-[a-f0-9]{64}$/);
  binding.admittedMessages.push({ messageID: 'small', text: '授权本篇阅读 4 次任务，总调用 9 次' });
  assert.throws(() => trustedBudget(binding), { code: 'APA_OPENCODE_BUDGET_INVALID' });
});

test('Node 24 driver keeps JSON and paths with Chinese and spaces intact', async t => {
  const root = await temp(t);
  const { runNode, getNodePath } = createNodeRunner(root, process.execPath);
  assert.equal(await getNodePath(), await realpath(process.execPath));
  const location = join(root, '图板 设置.json');
  const input = { path: location, label: '输入' };
  assert.deepEqual(await runNode(['--input-type=module', '--eval', [
    "import fs from 'node:fs'",
    "const input = JSON.parse(fs.readFileSync(0, 'utf8'))",
    "process.stdout.write(JSON.stringify(input))",
  ].join('\n')], { input }), input);
  await assert.rejects(() => runNode(['--eval', 'process.stderr.write("OPAQUE_FAILURE: input"); process.exitCode = 1']), { code: 'OPAQUE_FAILURE' });
});

test('guarded bridge cannot prepare from model-only data or advance a fork or child', async t => {
  const directory = await temp(t);
  const { invoke } = createBridge({ directory });
  const sessionID = 'session';
  const host = { sessionID };
  const sourcePaths = [join(directory, '论文.pdf')];
  await assert.rejects(() => invoke({ operation: 'create', binding: { sessionID, kind: 'main' }, host,
    args: { sourcePaths, maxCalls: 4, maxTotalCalls: 10 } }), { code: 'APA_OPENCODE_INPUT_NOT_ADMITTED' });
  for (const kind of ['child', 'child-pending', 'fork']) {
    await assert.rejects(() => invoke({ operation: 'next', binding: { sessionID, kind, activationConfirmed: true }, host }),
      { code: 'APA_OPENCODE_ORIGINAL_SESSION_REQUIRED' });
  }
  const binding = { sessionID, kind: 'main', sourcePaths, activationMessageID: 'input', activationConfirmed: true };
  assert.deepEqual(await invoke({ operation: 'prepare', binding, host }), {
    status: 'setup-required',
    reason: 'APA_PROJECT_REQUIRED',
    message: '请在 APA 配置入口核对本项目所选宿主、模型和解析器。',
  });
  await assert.rejects(() => invoke({ operation: 'cancel', binding, host }), { code: 'APA_OPENCODE_CANCEL_APPROVAL_REQUIRED' });
  binding.admittedMessages = [{ messageID: 'cancelled', text: '取消阅读' }];
  assert.deepEqual(await invoke({ operation: 'cancel', binding, host }), { status: 'cancelled', releaseAssociation: true });
});

test('preflight maps the actual host context and rejects a mismatched native agent', async t => {
  const directory = await temp(t);
  const dispatch = {
    tool: 'subagent', instruction_argument: 'prompt', task_name_argument: 'description',
    model_argument: 'model', effort_argument: null, fresh_context: null,
    fixed_arguments: { agent: 'general' }, result_handle: { source: 'text', pattern: '"sessionID":"([^"]+)"' },
  };
  await mkdir(join(directory, 'config'));
  await writeFile(join(directory, 'config', 'apa.local.json'), JSON.stringify({ host: { name: 'opencode', dispatch } }));
  const model = { id: 'research-model', providerID: 'provider', variant: 'high' };
  const modelCatalog = [
    { ...model, variant: undefined, type: 'chat', enabled: true, variants: [{ id: 'high' }] },
    { id: 'disabled', providerID: 'provider', enabled: false },
  ];
  const required = ['agent', 'description', 'prompt'];
  const properties = Object.fromEntries([...required, 'model', 'sessionID'].map(key => [key, { type: 'string' }]));
  const sessionID = 'parent';
  const binding = { sessionID, activationMessageID: 'user-message' };
  const prepared = { scientificInput: { sources: [{ id: 'paper' }] } };
  const host = {
    getSession: async id => ({ id, model }),
    hostContext: { model, tools: { subagent: { type: 'object', required, properties } } },
    ctx: {
      agent: { list: async () => ({ location: 'project', data: [{ id: 'general', mode: 'subagent' }] }) },
      model: { list: async () => ({ location: 'project', data: modelCatalog }) },
      tool: { list: async () => ['read', 'subagent', 'apa_reading_role'].map(id => ({ id })) },
    },
  };
  const value = await collectRuntimeEvidence({ directory, binding, host, prepared });
  assert.equal(value.hostProfile.session.model, 'provider/research-model#high');
  assert.equal(value.evidence.current_host.session_id, sessionID);
  assert.equal(value.evidence.dispatch.tool, 'subagent');
  assert.equal(value.evidence.input.status, 'pass');
  assert.equal(value.hostProfile.capabilities.task_continuation.continuation.handle_argument, 'sessionID');
  assert.equal(value.hostProfile.capabilities.task_continuation.continuation.requires_same_parent_session, true);
  assert.deepEqual(value.hostProfile.models, [
    { model: 'provider/research-model', reasoning_efforts: [] },
    { model: 'provider/research-model#high', reasoning_efforts: [] },
  ]);
  host.ctx.agent.list = async () => [{ id: 'general', mode: 'primary' }];
  const mismatch = await collectRuntimeEvidence({ directory, binding, host, prepared });
  assert.equal(mismatch.hostProfile.dispatch, null);
  assert.equal(mismatch.evidence.dispatch, undefined);
});

test('an unissued native dispatch survives repeated next calls without advancing or exposing it through status', async t => {
  const directory = await temp(t);
  const { invoke } = createBridge({ directory });
  const sessionID = 'session';
  const pendingAction = {
    action: 'dispatch', action_id: 'one', run_id: 'run-known-1',
    host_action: 'subagent', arguments: { prompt: join(directory, '指令 文件.txt') },
  };
  const binding = {
    kind: 'main', activationConfirmed: true, sessionID, pendingAction,
    lastAction: pendingAction, roleDispatches: [],
  };
  const host = { sessionID };
  assert.deepEqual(await invoke({ operation: 'next', binding, host }), pendingAction);
  assert.equal((await invoke({ operation: 'status', binding, host })).arguments, undefined);
  binding.roleDispatches.push({ action: pendingAction, received: false });
  assert.deepEqual(await invoke({ operation: 'next', binding, host }), {
    action: 'reconcile', code: 'APA_ROLE_RETURN_UNAVAILABLE', action_id: 'one',
  });
});
