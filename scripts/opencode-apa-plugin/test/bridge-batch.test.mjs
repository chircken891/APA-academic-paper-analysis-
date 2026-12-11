import assert from 'node:assert/strict';
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createBridge } from '../bridge.mjs';
import { batchMemberOwner, claimBatchMember, markBatchOrigin } from '../bridge-batch.mjs';
import { digest } from '../bridge-runtime.mjs';

const batchId = 'batch-isolated';
const fingerprint = 'sha256:' + 'a'.repeat(64);
const sourcePolicy = { sources: [], allow_targeted_methods: false };

function assertRegisteredSourceRepairs(binding, editor) {
  assert.deepEqual(binding.enrichment_policy, sourcePolicy);
  assert.equal(binding.enrichment_session_profile, 'reading-session-enrichment-1.0');
  const tasks = binding.task_bindings;
  assert.equal(tasks['en-r2'].role, 'english-writer');
  assert.equal(tasks['zh-CN-r2'].role, 'translation');
  assert.equal(tasks['review-r2'].role, 'independent-verifier');
  assert.equal(tasks['presentation-r2']?.role, editor ? 'reading-editor' : undefined);
  for (const round of ['initial', 'late']) {
    for (const role of ['evidence', 'methods', 'results']) {
      const task = tasks[`enrich-${round}-${role}`];
      assert.equal(task.role, role);
      assert.equal(task.source_root, `sources/enrich-${round}-${role}`);
    }
  }
}

async function fixture(t) {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'apa 批次 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'runs'));
  await Promise.all(['member-a', 'member-b'].map(run => mkdir(join(root, 'runs', run))));
  function request(sessionID, number = 1, started = false) {
    const run_id = number === 1 ? 'member-a' : 'member-b';
    return { root, selection: { batchId, memberIndex: number }, sessionID,
      activationMessageID: 'input-' + sessionID, member: { run_id, batch_run_sha256: fingerprint, started } };
  }
  return { root, request };
}

test('first admitted session atomically owns a batch member across concurrent attempts and restarts', async t => {
  const { root, request } = await fixture(t);
  const results = await Promise.allSettled(['session-a', 'session-b'].map(id => claimBatchMember(request(id))));
  const accepted = results.filter(result => result.status === 'fulfilled');
  assert.equal(accepted.length, 1);
  const owner = accepted[0].value;
  const other = results.find(result => result.status === 'rejected');
  assert.equal(other.reason.code, 'APA_OPENCODE_BATCH_MEMBER_OWNED');
  const { member, selection } = request(owner.session_id);
  const same = await claimBatchMember({ ...request(owner.session_id, 1, true), activationMessageID: 'after-restart' });
  assert.deepEqual(same, owner);
  const runRoot = join(root, 'runs', member.run_id);
  const binding = { sessionID: owner.session_id, batchMember: selection, runId: member.run_id, runRoot,
    batchMemberAttachment: { runRoot, batchRunSha256: fingerprint } };
  assert.deepEqual(await batchMemberOwner({ root, binding }), owner);
  await assert.rejects(batchMemberOwner({ root, binding: { ...binding, sessionID: 'wrong-session' } }),
    { code: 'APA_OPENCODE_BATCH_MEMBER_ORIGINAL_REQUIRED' });
  await assert.rejects(batchMemberOwner({ root, binding: { ...binding, batchMemberAttachment: undefined } }),
    { code: 'APA_OPENCODE_BATCH_MEMBER_ORIGINAL_REQUIRED' });
});

test('the batch coordinator, reused session, and unassociated started run are ineligible', async t => {
  const { root, request } = await fixture(t);
  await markBatchOrigin(root, batchId, 'orchestrator');
  await assert.rejects(claimBatchMember(request('orchestrator')), { code: 'APA_OPENCODE_BATCH_MEMBER_INDEPENDENT_REQUIRED' });
  await assert.rejects(claimBatchMember(request('unknown', 2, true)), { code: 'APA_OPENCODE_BATCH_MEMBER_OWNER_UNKNOWN' });
  await claimBatchMember(request('first-active'));
  await assert.rejects(claimBatchMember(request('first-active', 2)), { code: 'APA_OPENCODE_BATCH_SESSION_ALREADY_ASSIGNED' });
  assert.equal((await claimBatchMember(request('second-active', 2))).session_id, 'second-active');
});

test('the bridge starts a prepared member through the APA CLI with its frozen input and original host association', async t => {
  const checkout = fileURLToPath(new URL('../../../', import.meta.url));
  try {
    await access(join(checkout, 'scripts/v3/reading-batch-cli.mjs'));
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('Requires the APA checkout with its batch CLI.');
    throw error;
  }
  const { root } = await fixture(t);
  for (const name of ['scripts', 'Schema', 'prompts', 'docs/apa-v3', 'Templates/apa-v3']) {
    await cp(join(checkout, name), join(root, name), {
      recursive: true, filter: path => !path.endsWith('opencode-apa-plugin'),
    });
  }
  await cp(join(checkout, 'package.json'), join(root, 'package.json'));
  await symlink(join(checkout, 'node_modules'), join(root, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const parser = join(root, 'mineru');
  const python = join(parser, process.platform === 'win32' ? 'venv/Scripts/python.exe' : 'venv/bin/python');
  await mkdir(join(python, '..'), { recursive: true });
  await writeFile(python, 'synthetic');
  await writeFile(join(parser, 'config.yaml'), 'synthetic');
  await mkdir(join(root, 'config'));
  await mkdir(join(root, 'Clippings'));
  const roles = ['english-writer', 'chinese-writer', 'translation', 'reading-editor', 'independent-verifier'];
  const modelChoice = { mode: 'follow-main' };
  const dispatch = { tool: 'subagent', instruction_argument: 'prompt', task_name_argument: 'description',
    model_argument: 'model', effort_argument: null, fresh_context: null, fixed_arguments: { agent: 'general' },
    result_handle: { source: 'text', pattern: 'sessionID: ([a-z]+)' },
  };
  const config = { schema_version: 'apa-local-config-1.0', paths: { runs: 'runs', parse: 'parse', candidates: 'candidates' },
    models: { science: modelChoice, roles: Object.fromEntries(roles.map(role => [role, modelChoice])) },
    parser: { runtime_home: parser }, reading: { presentation_mode: 'writer' },
    writing_skills: Object.fromEntries(['nature-writing', 'nature-polishing', 'nature-shared', 'humanizer', 'humanizer-zh', 'stss'].map(key => [key, { enabled: false }])),
    host: { name: 'opencode', dispatch },
  };
  await writeFile(join(root, 'config', 'apa.local.json'), JSON.stringify(config));
  const sourcePaths = [join(root, 'Clippings', '第一 篇.pdf'), join(root, 'Clippings', '第二 篇.pdf')];
  await Promise.all(sourcePaths.map((path, number) => writeFile(path, 'Synthetic source ' + number)));
  const properties = Object.fromEntries(['agent', 'description', 'prompt', 'model', 'sessionID'].map(name => [name, { type: 'string' }]));
  const model = { id: 'local-fixture', providerID: 'test-provider' };
  const sdk = {
    tool: { list: async () => ['subagent', 'read', 'apa_reading_role'].map(id => ({ id })) },
    agent: { list: async () => ({ data: [{ id: 'general', mode: 'subagent' }] }) },
    model: { list: async () => ({ data: [{ ...model, variants: [] }] }) },
  };
  const host = sessionID => ({ sessionID, ctx: sdk, getSession: async id => ({ id, model }),
    hostContext: { model, tools: { subagent: { type: 'object', required: ['agent', 'description', 'prompt'], properties } } },
  });
  const origin = { kind: 'main', sessionID: 'coordinator', activationConfirmed: true, activationMessageID: 'batch-request',
    sourcePaths, admittedMessages: [{ messageID: 'budget', text: '授权每篇阅读 12 次任务，总调用 96 次' }],
  };
  const bridge = createBridge({ directory: root, options: { nodePath: process.execPath } });
  const list = await bridge.invoke({ operation: 'batch-prepare', binding: origin, host: host(origin.sessionID) });
  assert.equal(list.paper_count, 2);
  assert.deepEqual(list.papers.map(row => row.status), ['prepared', 'prepared']);
  assert.deepEqual(list.papers.map(row => row.budget.max_calls), [6, 6]);
  const choice = { batchId: list.batch_id, memberIndex: 1 };
  const member = { kind: 'main', sessionID: 'paper-one', activationConfirmed: true, activationMessageID: 'member-input', batchMember: choice };
  const attached = await bridge.invoke({ operation: 'resume', binding: member, host: host(member.sessionID) });
  assert.equal(attached.run_id, list.papers[0].run_id);
  assert.equal(attached.status, 'prepared');
  for (const operation of ['resume', 'next', 'preflight']) {
    const preparing = await createBridge({ directory: root }).invoke({
      operation, binding: structuredClone(member), host: host(member.sessionID),
    });
    assert.equal(preparing.status, 'prepared');
    assert.equal(preparing.next_operation, 'create');
  }
  const marker = JSON.parse(await readFile(join(member.runRoot, 'reading-batch-run.json'), 'utf8'));
  assert.equal(marker.options.maxCalls, 6);
  assert.equal(marker.options.maxTotalCalls, 96);
  assert.equal(marker.options.includeRepairs, true);
  assert.deepEqual(marker.options.enrichmentPolicy, sourcePolicy);
  const parseRoot = join(root, 'parse', member.runId);
  const jobRoot = join(root, '.tmp', 'opencode-apa-prepare', member.runId);
  await mkdir(parseRoot, { recursive: true });
  await mkdir(jobRoot, { recursive: true });
  const artifact = Buffer.from('[]');
  await writeFile(join(parseRoot, 'content.json'), artifact);
  await writeFile(join(jobRoot, 'request.json'), JSON.stringify({
    activation: JSON.stringify([member.sessionID, member.activationMessageID, member.sourcePaths]),
    authorizationId: marker.options.authorizationId, sources: marker.sources, parseRoot, runRoot: member.runRoot,
  }));
  await writeFile(join(jobRoot, 'result.json'), JSON.stringify({
    status: 'complete', language: 'en', artifacts: [{ path: 'content.json', sha256: 'sha256:' + digest(artifact) }],
  }));
  assert.equal((await bridge.invoke({ operation: 'prepare', binding: member, host: host(member.sessionID) })).status, 'ready');
  const ready = await bridge.invoke({ operation: 'preflight', binding: member, host: host(member.sessionID) });
  assert.equal(ready.status, 'ready');
  assert.equal(ready.next_operation, 'create');
  member.admittedMessages = [{ messageID: 'new-budget', text: '授权阅读 6 次任务，总调用 12 次' }];
  const started = await bridge.invoke({ operation: 'create', binding: member, host: host(member.sessionID) });
  assert.equal(started.action, 'provide-input');
  assert.equal(started.kind, 'runtime-evidence');
  const persisted = JSON.parse(await readFile(join(member.runRoot, 'control', 'science-state.json'), 'utf8'));
  const frozen = persisted.data.prepared.runControl.reading_first_binding;
  assert.deepEqual(frozen.configured_setup.runtime_binding.snapshot_hash, marker.snapshot_hash);
  assertRegisteredSourceRepairs(frozen, false);
  const reduced = await bridge.invoke({ operation: 'batch-status', binding: origin, args: { member_index: 1 }, host: host(origin.sessionID) });
  assert.equal(reduced.paper.budget.total_limit, 96);
  assert.equal(reduced.paper.pending_decision.kind, 'runtime-evidence');
  const original = structuredClone(member);
  const resumed = await createBridge({ directory: root }).invoke({ operation: 'resume', binding: original, host: host(original.sessionID) });
  assert.equal(resumed.kind, 'runtime-evidence');
  const other = { ...member, sessionID: 'other-parent', runId: undefined, runRoot: undefined, batchMemberAttachment: undefined };
  const rejected = await bridge.invoke({ operation: 'resume', binding: other, host: host(other.sessionID) });
  assert.equal(rejected.status, 'reconcile');
  assert.equal(other.runRoot, undefined);

  // Reopen an original single-paper session with completed parser artifacts and its previously delivered budget.
  config.reading.presentation_mode = 'reading-editor';
  await writeFile(join(root, 'config', 'apa.local.json'), JSON.stringify(config));
  const single = { kind: 'main', sessionID: 'single', activationConfirmed: true, activationMessageID: 'input',
    sourcePaths: [sourcePaths[0]], admittedMessages: [{ messageID: 'budget', text: '授权阅读 12 次任务，总调用 96 次' }],
    runId: 'apa-oc-single-ready', preparationStatus: { status: 'ready' } };
  single.runRoot = join(root, 'runs', single.runId);
  const savedJob = join(root, '.tmp', 'opencode-apa-prepare', single.runId);
  await mkdir(savedJob, { recursive: true });
  await writeFile(join(savedJob, 'request.json'), JSON.stringify({
    activation: JSON.stringify([single.sessionID, single.activationMessageID, single.sourcePaths]),
    sources: marker.sources, parseRoot, runRoot: single.runRoot,
  }));
  await cp(join(jobRoot, 'result.json'), join(savedJob, 'result.json'));
  for (const operation of ['next', 'preflight', 'resume']) {
    assert.equal((await bridge.invoke({ operation, binding: single, host: host(single.sessionID) })).next_operation, 'create');
  }
  const created = await bridge.invoke({ operation: 'create', binding: single, host: host(single.sessionID) });
  assert.equal(created.kind, 'runtime-evidence');
  assert.deepEqual(single.preparationStatus.budget, { requested_tasks: 12, max_calls: 8, max_total_calls: 96 });
  const saved = JSON.parse(await readFile(join(single.runRoot, 'control', 'science-state.json'), 'utf8'));
  const control = saved.data.prepared.runControl.reading_first_binding;
  assert.equal(control.max_calls, 8);
  assert.equal(control.max_total_calls, 96);
  assertRegisteredSourceRepairs(control, true);
});
