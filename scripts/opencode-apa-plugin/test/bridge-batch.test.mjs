import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createBridge } from '../bridge.mjs';
import { readingIntent } from '../session.mjs';
import { createBatchMembers, batchMemberOwner, claimBatchMember, markBatchOrigin } from '../bridge-batch.mjs';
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
  const losingSession = owner.session_id === 'session-a' ? 'session-b' : 'session-a';
  assert.equal((await claimBatchMember(request(losingSession, 2))).session_id, losingSession);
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
    sourcePaths, papers: sourcePaths.map(pdf => ({pdf, supplements: []})),
    admittedMessages: [{ messageID: 'budget', text: '授权每篇阅读 12 次任务，总调用 96 次' }],
  };
  const bridge = createBridge({ directory: root, options: { nodePath: process.execPath } });
  const list = await bridge.invoke({ operation: 'batch-prepare', binding: origin, host: host(origin.sessionID) });
  assert.equal(list.paper_count, 2);
  assert.deepEqual(list.papers.map(row => row.status), ['prepared', 'prepared']);
  assert.deepEqual(list.papers.map(row => row.budget.max_calls), [6, 6]);
  assert.ok(list.papers.every(row => row.dispatch.status === 'manual' && row.resume_input));
  const choice = { batchId: list.batch_id, memberIndex: 1 };
  const member = { kind: 'main', sessionID: 'paper-one', activationConfirmed: true, activationMessageID: 'member-input', batchMember: choice };
  const attached = await bridge.invoke({ operation: 'resume', binding: member, host: host(member.sessionID) });
  assert.equal(attached.run_id, list.papers[0].run_id);
  assert.equal(attached.status, 'prepared');
  const confirmed = await bridge.invoke({operation:'inspect-sources', binding:member, host:host(member.sessionID)});
  assert.equal(confirmed.basis, 'explicit');
  assert.equal(confirmed.first_page_extractions, 0);
  origin.supplementGrouping = { messageID: 'clarification', sourcePaths: sourcePaths.toReversed() };
  await assert.rejects(bridge.invoke({ operation: 'prepare', binding: origin, host: host(origin.sessionID) }),
    { code: 'APA_OPENCODE_BATCH_REGROUPING_MEMBER_ACTIVE' });
  assert.equal(origin.batchId, list.batch_id);
  assert.equal(origin.sourceMode, undefined);
  delete origin.supplementGrouping;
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

  const mistaken = { kind: 'main', sessionID: 'original-with-supplement', activationConfirmed: true,
    activationMessageID: 'request-with-supplement', sourcePaths, papers: origin.papers, admittedMessages: origin.admittedMessages };
  const mistakenHost = host(mistaken.sessionID);
  const mistakenBatch = await bridge.invoke({ operation: 'batch-prepare', binding: mistaken, host: mistakenHost });
  assert.deepEqual(mistakenBatch.papers.map(row => row.status), ['prepared', 'prepared']);
  const oldBatchPath = join(root, '.runtime', 'apa-reading-batches', mistaken.batchId + '.json');
  const oldBatch = await readFile(oldBatchPath);
  const regroupedPaths = sourcePaths.toReversed();
  mistaken.supplementGrouping = { messageID: 'clarification', sourcePaths: regroupedPaths };
  assert.equal((await bridge.invoke({ operation: 'batch-prepare', binding: mistaken, host: mistakenHost })).status, 'single-reading');
  assert.equal((await bridge.invoke({ operation: 'next', binding: mistaken, host: mistakenHost })).next_operation, 'prepare');

  const regroupedId = 'apa-oc-' + digest(JSON.stringify([mistaken.sessionID, mistaken.activationMessageID])).slice(0, 24);
  const regroupedRoot = join(root, 'runs', regroupedId);
  const recoveredJob = join(root, '.tmp', 'opencode-apa-prepare', regroupedId);
  await mkdir(recoveredJob, { recursive: true });
  const sourceRecords = await Promise.all(mistakenBatch.papers.toReversed().map(async row => {
    const record = JSON.parse(await readFile(join(root, 'runs', row.run_id, 'reading-batch-run.json'), 'utf8'));
    return record.sources[0];
  }));
  await writeFile(join(recoveredJob, 'request.json'), JSON.stringify({
    activation: JSON.stringify([mistaken.sessionID, mistaken.activationMessageID, regroupedPaths]),
    sources: [sourceRecords[0], { ...sourceRecords[1], id: 'supplement-1' }], parseRoot, runRoot: regroupedRoot,
  }));
  await cp(join(jobRoot, 'result.json'), join(recoveredJob, 'result.json'));
  const beforeSave = structuredClone(mistaken);
  await assert.rejects(bridge.invoke({ operation: 'prepare', binding: mistaken, host: { ...mistakenHost,
    saveBinding: async () => { throw new Error('synthetic interrupted save'); } } }), /synthetic interrupted save/);
  const recovered = beforeSave;
  const regrouped = await createBridge({ directory: root }).invoke({ operation: 'create', binding: recovered, host: mistakenHost });
  assert.equal(regrouped.kind, 'runtime-evidence');
  assert.equal(recovered.runId, regroupedId);
  assert.equal(recovered.batchId, undefined);
  assert.equal(recovered.sourceMode, 'supplements');
  assert.deepEqual(recovered.sourcePaths, regroupedPaths);
  assert.deepEqual(recovered.admittedMessages, origin.admittedMessages);
  assert.deepEqual(await readFile(oldBatchPath), oldBatch);
  assert.equal((await bridge.invoke({ operation: 'batch-status', binding: recovered, host: mistakenHost })).status, 'superseded');
  const rejectedMember = { kind: 'main', sessionID: 'stale-batch-member', activationConfirmed: true,
    activationMessageID: 'stale-member', batchMember: { batchId: mistakenBatch.batch_id, memberIndex: 1 } };
  await assert.rejects(bridge.invoke({ operation: 'create', binding: rejectedMember, host: host(rejectedMember.sessionID) }),
    { code: 'APA_OPENCODE_BATCH_SUPERSEDED' });
  const recoveredState = JSON.parse(await readFile(join(regroupedRoot, 'control', 'science-state.json'), 'utf8'));
  assert.equal(recoveredState.data.prepared.runControl.reading_first_binding.max_total_calls, 96);
  assert.deepEqual(recoveredState.data.prepared.scientificInput.sources.map(({ id, path }) => [id, path]),
    [['paper', regroupedPaths[0]], ['supplement-1', regroupedPaths[1]]]);
  const extra = join(root, 'Clippings', 'supplement.pdf');
  await writeFile(extra, 'Supplement for member two');
  const multi = {kind: 'main', sessionID: 'multi-regroup', activationConfirmed: true, activationMessageID: 'flat',
    sourcePaths: [...sourcePaths, extra], papers: [...origin.papers, {pdf: extra, supplements: []}], admittedMessages: origin.admittedMessages};
  const multiHost = host(multi.sessionID);
  const flat = await bridge.invoke({operation: 'batch-prepare', binding: multi, host: multiHost});
  const stable = {kind: 'main', sessionID: 'already-attached', activationConfirmed: true, activationMessageID: 'first',
    batchMember: {batchId: flat.batch_id, memberIndex: 1}};
  await bridge.invoke({operation: 'resume', binding: stable, host: host(stable.sessionID)});
  multi.regroupRequest = {messageID: 'explicit-groups', papers: [
    {pdf: sourcePaths[0], supplements: []}, {pdf: sourcePaths[1], supplements: [extra]},
  ]};
  const grouped = await bridge.invoke({operation: 'batch-prepare', binding: multi, host: multiHost});
  assert.equal(grouped.paper_count, 2);
  assert.equal(grouped.papers[0].run_id, stable.runId);
  assert.equal(grouped.papers[0].association.session_id, stable.sessionID);
  assert.equal(grouped.papers[0].resume_input, undefined);
  const corrected = grouped.papers[1];
  assert.equal(corrected.status, 'prepared', JSON.stringify(corrected));
  assert.notEqual(corrected.selection.batchId, flat.batch_id);
  const correctedMarker = JSON.parse(await readFile(join(root, 'runs', corrected.run_id, 'reading-batch-run.json')));
  assert.deepEqual(correctedMarker.sources.map(row => row.path), [sourcePaths[1], extra]);
  assert.equal(correctedMarker.source_message_id, 'explicit-groups');
  const afterRestart = await createBridge({directory: root}).invoke({operation: 'batch-status', binding: structuredClone(multi), host: multiHost});
  assert.deepEqual(afterRestart.papers.map(row => row.run_id), grouped.papers.map(row => row.run_id));

  await t.test('misnamed PDFs are grouped from their first pages before creating two independent sessions', async t => {
    let interpreter;
    try {
      interpreter = execFileSync(process.env.APA_TEST_PYTHON ?? 'python', ['-X', 'utf8', '-c', 'import fitz,sys; print(sys.executable)'],
        {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
    } catch { return t.skip('PyMuPDF not available'); }
    config.parser.python = interpreter;
    await writeFile(join(root, 'config', 'apa.local.json'), JSON.stringify(config));
    const files = ['S-Second_1.pdf', 'First.pdf', 'unrelated.pdf', 'Supplement.pdf'].map(name => join(root, 'Clippings', name));
    execFileSync(interpreter, ['-c', `import fitz,sys
for path,header in zip(sys.argv[1:],["Article First study of rivers","Supplementary Information Second study of lakes",
    "Supplementary Materials First study of rivers","Article Second study of lakes"]):
    doc=fitz.open()
    doc.new_page().insert_text((44,72),header)
    doc.save(path)`, ...files]);
    const input = readingIntent({text: '$academic-paper-analysis ' + files.map(file => '"' + file + '"').join('\n')});
    const sessionID = 'flat-input';
    const binding = {kind: 'main', sessionID, activationConfirmed: true, activationMessageID: 'flat-input',
      ...input, admittedMessages: [{messageID: 'permission', text: '授权每篇阅读 11 次任务，总调用 28 次'}]};
    const created = [], sent = [], claimed = [], children = [];
    const coordinator = {...host(sessionID), ctx: {...sdk, session: {
      async get() { return undefined; },
      async create(session) { created.push(session.id); return session; },
      async context() { return []; },
      async prompt(message) { sent.push(message); return {...message, type: 'user'}; },
    }}, async confirmBatchMember(id, batchMember, activationMessageID) {
      const member = {kind: 'main', sessionID: id, batchMember, activationMessageID, activationConfirmed: true};
      await bridge.invoke({operation: 'resume', binding: member, host: host(id)});
      claimed.push(member.sourcePaths);
      children.push(member);
    }};
    const run = (operation, args) => bridge.invoke({operation, args, binding, host: coordinator});
    for (const op of ['status', 'prepare', 'batch-prepare']) assert.equal((await run(op)).status, 'inspect-sources');
    const groups = [{main: 1, supplements: [3], identity: 'First study of rivers'},
      {main: 4, supplements: [2], identity: 'Second study of lakes'}];
    const submit = source_groups => run('group-sources', {source_groups});
    assert.equal((await submit(groups)).status, 'inspect-sources');
    const preview = await run('inspect-sources');
    assert.equal(preview.sources.length, 4);
    assert.equal((await run('inspect-sources')).first_page_extractions, 0);
    assert.match(preview.sources[1].header, /Supplementary Information/);
    assert.equal((await submit([{...groups[0], supplements:[2]}, {...groups[1], supplements:[3]}])).status, 'await-source-grouping');
    assert.equal((await submit([{...groups[0], main:3, supplements:[1]}, groups[1]])).status, 'await-source-grouping');
    await assert.rejects(submit([groups[0]]), {code: 'APA_OPENCODE_SOURCE_GROUPS_INVALID'});
    assert.equal(created.length, 0);
    assert.equal((await submit(groups)).paper_count, 2);
    const result = await run('batch-prepare');
    assert.equal(result.paper_count, 2, JSON.stringify(result));
    assert.deepEqual(claimed, [[files[0], files[2]], [files[3], files[1]]]);
    assert.equal(preview.first_page_extractions, 4);
    for (const child of children) {
      const restored = structuredClone(child);
      for (let attempt = 0; attempt < 2; attempt++) {
        const status = await createBridge({directory: root}).invoke({operation: 'inspect-sources', binding: restored, host: host(child.sessionID)});
        assert.equal(status.status, 'sources-confirmed');
        assert.equal(status.first_page_extractions, 0);
        assert.equal(status.basis, 'first-page');
        assert.deepEqual(status.sources.map(row => row.path), child.sourcePaths);
        assert.deepEqual(status.sources.map(row => row.id), ['paper', 'supplement-1']);
      }
    }
    const inspect = (child, args) => bridge.invoke({operation: 'inspect-sources', binding: child, host: host(child.sessionID), args});
    assert.equal((await inspect(children[1], {explicit_preview: true})).first_page_extractions, 2);
    assert.ok(result.papers.every(p => p.association.status === 'claimed' && !p.resume_input));
    await run('batch-prepare');
    assert.equal(created.length, 2);
    assert.equal(new Set(created).size, 2);
    assert.equal(sent.length, 2);
    await writeFile(files[2], 'changed');
    const conflict = await inspect(children[0]);
    assert.equal(conflict.status, 'source-conflict');
    assert.equal(conflict.source_id, 'supplement-1');
    assert.equal((await inspect(children[1])).status, 'sources-confirmed');
  });
});

test('module batch dispatch reconciles lost host replies and preserves the admitted owner across restart', async t => {
  const { root, request } = await fixture(t);
  const { selection, member } = request('expected');
  member.status = 'prepared';
  member.options = { sessionContext: { model: 'test/frozen#high' } };
  const coordinator = 'origin';
  await markBatchOrigin(root, batchId, coordinator);
  const sessions = new Map();
  const messages = new Map();
  let failCreate = true, failPrompt = true;
  const sdk = {
    async get({ sessionID }) { if (!sessions.has(sessionID)) throw Object.assign(new Error(), { name: 'Session.NotFoundError' }); return sessions.get(sessionID); },
    async create({ id, model, location, metadata }) { sessions.set(id, { id, model, location, metadata }); if (failCreate) { failCreate = false; throw Error('lost reply'); } return sessions.get(id); },
    async prompt({ sessionID, id, text }) { messages.set(sessionID, [{ id, type: 'user', text }]); if (failPrompt) { failPrompt = false; throw Error('lost reply'); } return { id, type: 'user' }; },
    async context({ sessionID }) { return messages.get(sessionID) ?? []; },
  };
  const host = { sessionID: coordinator, ctx: { session: sdk }, confirmBatchMember: async (sessionID, selected, activationMessageID) =>
    claimBatchMember({ root, selection: selected, member, sessionID, activationMessageID }) };
  const reload = () => createBatchMembers({ runNode: async () => member });
  assert.equal((await reload().dispatch(root, selection, host)).status, 'reconcile');
  assert.equal((await reload().dispatch(root, selection, host)).status, 'reconcile');
  const result = await reload().dispatch(root, selection, host);
  assert.equal(result.status, 'claimed');
  assert.deepEqual(await reload().dispatch(root, selection, host), result);
  assert.equal(sessions.size, 1);
  assert.equal(messages.size, 1);
  assert.equal(result.activation_message_id, messages.get(result.session_id)[0].id);
});

test('regrouping reserves unclaimed members as a group and preserves the original claim on conflict', async t => {
  const { root, request } = await fixture(t);
  await markBatchOrigin(root, batchId, 'origin');
  const bridge = createBatchMembers({ runNode: async argv => ({ status: 'prepared', ...request('x', Number(argv.at(-1))).member }) });
  const first = request('active', 1), second = request('manual', 2);
  const clarification = { originSessionID: 'origin', messageID: 'user-clarification', replacementBatchId: 'new-batch' };
  await claimBatchMember(first);
  await assert.rejects(bridge.supersedeGroup(root, [second.selection, first.selection], clarification),
    {code: 'APA_OPENCODE_BATCH_REGROUPING_MEMBER_ACTIVE'});
  assert.equal((await bridge.association(root, second.selection, second.member.run_id)).status, 'unclaimed');
  await bridge.supersedeGroup(root, [second.selection], clarification);
  await bridge.supersedeGroup(root, [second.selection], clarification);
  assert.equal((await bridge.association(root, second.selection, second.member.run_id)).replacement_batch_id, 'new-batch');
  await assert.rejects(claimBatchMember(second), { code: 'APA_OPENCODE_BATCH_MEMBER_SUPERSEDED' });
});

test('a missing frozen model, a different model, or permission metadata alone cannot establish an owner', async t => {
  const { root, request } = await fixture(t);
  const { selection, member } = request('x');
  await markBatchOrigin(root, batchId, 'origin');
  const bridge = createBatchMembers({ runNode: async () => ({ status: 'prepared', ...member,
    options: { sessionContext: { model: 'a/b' } } }) });
  let created;
  const sdk = { get: async () => created, create: async record => (created = {...record, model: null}),
    prompt: async ({id}) => ({id,type:'user'}), context: async () => [] };
  const host = { sessionID:'origin', ctx:{session:sdk} };
  assert.equal((await bridge.dispatch(root, selection, host)).code, 'APA_OPENCODE_CURRENT_MODEL_UNKNOWN');
  created.model = { providerID: 'a', id: 'different' };
  assert.equal((await bridge.dispatch(root, selection, host)).code, 'APA_OPENCODE_BATCH_FROZEN_MODEL_REQUIRED');
  created.model.id = 'b';
  created.metadata.apaReadingPermissions = { sessionID: created.id };
  assert.equal((await bridge.dispatch(root, selection, host)).status, 'awaiting-claim');
  assert.equal((await bridge.association(root, selection, member.run_id)).status, 'reserved');
});
