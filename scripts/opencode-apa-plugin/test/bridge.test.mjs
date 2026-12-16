import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBridge, trustedBudget, readingBudget } from '../bridge.mjs';
import { collectRuntimeEvidence } from '../bridge-preflight.mjs';
import { hostApiApproval } from '../bridge-host-api.mjs';
import { controlFile, createNodeRunner, digest } from '../bridge-runtime.mjs';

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
  binding.admittedMessages.push({ messageID: 'overflow', text: '授权本篇阅读 4 次任务，总调用 999999999999999999 次' });
  assert.throws(() => trustedBudget(binding), { code: 'APA_OPENCODE_BUDGET_INVALID' });
});

test('a delivered each-paper host approval can cover the verified role and source subset of a narrowed single reading', () => {
  const binding = { sessionID: 'origin', admittedMessages: [
    { messageID: 'admitted', text: '授权每篇宿主角色 evidence,english-writer 读取各篇已登记材料' },
    { messageID: 'unrelated', text: '授权本篇宿主角色 chinese-writer 读取本篇已登记材料' },
  ] };
  const subset = hostApiApproval(binding, { evidence: {} }, ['paper.pdf', 'supp.pdf'], { batch: false, allowSubset: true });
  assert.deepEqual(subset.roles, ['evidence']);
  assert.deepEqual(subset.read_paths, ['paper.pdf', 'supp.pdf']);
  assert.match(subset.authorization_id, /^opencode-[a-f0-9]{64}$/u);
  assert.equal(hostApiApproval(binding, { methods: {} }, [], { batch: false, allowSubset: true }), undefined);
  assert.equal(hostApiApproval(binding, { 'chinese-writer': {} }, [], { batch: true, allowSubset: true }), undefined);
});

test('Editor rejection restores the frozen validator location without changing the draft or decision', async t => {
  const directory = await temp(t);
  const runId = 'editor-diagnostic';
  const runRoot = join(directory, 'runs', runId);
  const cliDir = join(directory, 'scripts', 'v3');
  const codeRoot = join(directory, 'snapshot');
  const validatorDir = join(codeRoot, 'scripts', 'v3');
  const nativePath = join(runRoot, 'native', 'presentation.json');
  const instructionPath = join(runRoot, 'instructions', 'presentation.txt');
  for (const path of [cliDir, validatorDir, join(runRoot, 'control'), join(runRoot, 'native'), join(runRoot, 'instructions')])
    await mkdir(path, { recursive: true });
  const action = { action_id: 'editor-action' };
  const draft = '{"schema_version":"reading-editor-1.5"}';
  const code = 'READING_FIRST_EDITOR_ARGUMENT_RELATIONS_INVALID';
  const recovery = { action: 'continuation-intent', action_id: action.action_id, code };
  await writeFile(join(cliDir, 'reading-session-cli.mjs'), `
    export async function readReadingSessionExecution() {
      return ${JSON.stringify({ runId, manifest: { code_root: codeRoot } })};
    }
    if (process.argv[2] === 'event') {
      console.error(${JSON.stringify(JSON.stringify({ code, recovery }))});
      process.exitCode = 1;
    }
  `);
  await writeFile(join(validatorDir, 'reading-first-editor.mjs'), `
    export function validateReadingFirstEditor({ editor, views, presentation, expandedMethodIndex, stagedResearchMap }) {
      if (editor.schema_version !== 'reading-editor-1.5' || views.length !== 2 || presentation.map.steps[0].id !== 'step-1'
          || expandedMethodIndex !== false || stagedResearchMap !== true) throw new Error('wrong inputs');
      throw Object.assign(new Error('invalid relation'), { code: '${code}',
        details: { from_stage: 'organoid-check', to_stage: 'glucose-csc', private_text: 'omit' } });
    }
  `);
  const payload = { views: [{ language: 'en' }, { language: 'zh-CN' }], presentation: { map: { steps: [{ id: 'step-1' }] } },
    staged_research_map: true, output_schema: 'reading-editor-1.5' };
  const instruction = 'Frozen Editor instruction\n\n' + JSON.stringify(payload);
  await writeFile(instructionPath, instruction);
  await writeFile(nativePath, draft);
  const assignment = { role: 'reading-editor', task_id: 'presentation', native_path: 'native/presentation.json' };
  await writeFile(join(runRoot, 'control', 'science-state.json'), JSON.stringify({ data: {
    prepared: { runControl: { run_id: runId, reading_first_binding: { configured_setup: {
      expanded_method_index: false, staged_research_map: true,
    } } }, paths: {}, scientificInput: {} },
    entries: { presentation: { task: assignment, request: { emittedStep: action,
      instruction_file: { path: instructionPath, sha256: digest(instruction), byte_length: Buffer.byteLength(instruction) } } } },
  } }));
  const bridge = createBridge({ directory });
  const binding = { runId, runRoot, roleDispatches: [{ action, scope: { role: 'reading-editor', task: assignment, nativePath } }] };
  const collect = () => bridge.recordEvent(binding, { kind: 'result', action_id: action.action_id }, { rawResult: 'fixture receipt' });
  await assert.rejects(collect(), {
    code, details: { exit_code: 1, recovery: { ...recovery, validation: { from_stage: 'organoid-check', to_stage: 'glucose-csc' } } },
  });
  assert.equal(await readFile(nativePath, 'utf8'), draft);
  await writeFile(instructionPath, instruction + '\nchanged');
  await assert.rejects(collect(), { code, details: { exit_code: 1, recovery } });
});

test('Results continuation carries the resource handoff; an empty evidence list cannot solicit approval', async t => {
  const directory = await temp(t);
  const runId = 'resume-results-test';
  const runRoot = join(directory, 'runs', runId);
  await mkdir(runRoot, { recursive: true });
  const cliDir = join(directory, 'scripts', 'v3');
  await mkdir(cliDir, { recursive: true });
  await writeFile(join(cliDir, 'reading-session-cli.mjs'),
    "import {readFileSync} from 'node:fs'; console.log(JSON.stringify(JSON.parse(readFileSync(0, 'utf8'))));");
  const binding = { kind: 'main', activationConfirmed: true, sessionID: 'parent', runId, runRoot,
    roleDispatches: [{ action: { action_id: 'results' }, scope: { role: 'results', resultRoot: join(runRoot, 'resources/results') } }],
    rebindProposal: { proposal: 'stale' } };
  const host = { sessionID: binding.sessionID };
  const bridge = createBridge({ directory });
  const event = { kind: 'continuation-intent', action_id: 'results', message: 'original instruction' };
  for (const code of ['READING_TRANSLATION_RESULT_REQUIRED', 'READING_TRANSLATION_FINALIZE_REQUIRED']) {
    const step = { kind: 'accept-translation', code, message: 'runtime-specific next step' };
    assert.deepEqual(await bridge.recordEvent(binding, step), step);
  }
  const actual = await bridge.recordEvent(binding, event);
  assert.match(actual.message, /^original instruction[\s\S]*describe-assignment[\s\S]*render-regions[\s\S]*resource_manifest/);
  assert.equal((await bridge.recordEvent(binding, { ...event, action_id: 'methods' })).message, event.message);
  binding.roleDispatches.push({ action: { action_id: 'integrator' }, scope: { role: 'integration' } });
  assert.match((await bridge.recordEvent(binding, { ...event, action_id: 'integrator' })).message, /sync-visual-handoff/);
  const report = await bridge.invoke({ operation: 'inspect-rebind', binding, host });
  assert.equal(report.proposal, undefined);
  assert.equal(binding.rebindProposal, null);
  assert.deepEqual(report.test_evidence, []);
  assert.match(report.message, /next/);
  await assert.rejects(bridge.invoke({ operation: 'rebind', binding, host }), /TEST_EVIDENCE_REQUIRED/);
  const evidence = join(directory, 'Eval', 'engineering', 'test.log');
  await mkdir(join(directory, 'Eval', 'engineering'), { recursive: true });
  await writeFile(evidence, 'fixture');
  const configured = createBridge({ directory, options: { rebindTestEvidence: [evidence] } });
  const proposal = await configured.invoke({ operation: 'inspect-rebind', binding, host });
  assert.equal(proposal.test_evidence[0].path, evidence);
  assert.match(proposal.proposal, /^sha256:[a-f0-9]{64}$/);
  await assert.rejects(configured.invoke({ operation: 'rebind', binding, host }), /APPROVAL_REQUIRED/);
  const proposalPath = join(directory, 'Eval', 'engineering', 'rebind-proposal.json');
  await writeFile(proposalPath, JSON.stringify(binding.rebindProposal));
  const inspect = () => bridge.invoke({ operation: 'inspect-rebind', binding, host, args: { proposal_path: proposalPath } });
  binding.rebindProposal = null;
  assert.equal((await inspect()).proposal, proposal.proposal);
  await assert.rejects(bridge.invoke({ operation: 'rebind', binding, host }), /APPROVAL_REQUIRED/);
  const approvalPath = 'Eval/engineering/rebind-proposal.json';
  binding.admittedMessages = [{ messageID: 'm1', text: '批准重绑 sha256:' + '0'.repeat(64) + ' ' + approvalPath }];
  await assert.rejects(bridge.invoke({ operation: 'rebind', binding, host }), /APPROVAL_REQUIRED/);
  binding.rebindProposal = null;
  binding.admittedMessages.push({ messageID: 'm2', text: '批准重绑 ' + proposal.proposal + ' ' + approvalPath });
  assert.equal((await bridge.invoke({ operation: 'rebind', binding, host })).kind, 'rebind');
  await writeFile(evidence, 'changed');
  await assert.rejects(inspect(), /REBIND_PROPOSAL_MISMATCH/);
  await assert.rejects(bridge.invoke({ operation: 'rebind', binding, host }), /REBIND_PROPOSAL_MISMATCH/);
  const target = 'sha256:' + 'a'.repeat(64);
  await writeFile(join(cliDir, 'reading-session-cli.mjs'), "console.log(JSON.stringify(" + JSON.stringify({
    current_runtime_fingerprint: target, previous_runtime_fingerprint: 'sha256:' + 'b'.repeat(64),
    checkpoint_fingerprint: 'sha256:' + 'c'.repeat(64), changed_files: [{ path: 'scripts/reader.mjs' }],
  }) + "));");
  const receipts = join(directory, 'Eval', 'engineering', 'runtime-rebind-tests');
  await mkdir(receipts, { recursive: true });
  await writeFile(join(receipts, target.slice(7) + '.json'), JSON.stringify({
    runtime_fingerprint: target, test_evidence: proposal.test_evidence,
  }));
  const discover = () => bridge.invoke({ operation: 'inspect-rebind', binding, host });
  await assert.rejects(discover(), /TEST_EVIDENCE_INVALID/);
  await writeFile(evidence, 'fixture');
  const generated = await discover();
  assert.equal(generated.approval_reply, '批准重绑 ' + generated.proposal);
  assert.equal(generated.test_evidence[0].sha256, proposal.test_evidence[0].sha256);
  assert.equal(binding.rebindProposal.approval.current_runtime_fingerprint, target);
  binding.rebindProposal = null;
  binding.admittedMessages.push({ messageID: 'm3', text: generated.approval_reply });
  await bridge.invoke({ operation: 'rebind', binding, host });
  assert.equal(binding.rebindProposal, null);
});

test('reading budgets honor both user ceilings in each presentation mode', () => {
  const budget = (text, mode) => readingBudget(trustedBudget({ sessionID: 's', admittedMessages: [{ messageID: 'a', text }] }), mode);
  const both = '授权每篇阅读 12 次任务，总调用 96 次';
  for (const [mode, limit] of [['reading-editor', 8], ['writer', 6]]) {
    const capped = budget(both, mode);
    assert.equal(capped.maxCalls, limit);
    assert.equal(capped.maxTotalCalls, 96);
    assert.equal(capped.perPaper, true);
    assert.equal(capped.authorizationId, budget('授权阅读总调用 96 次', mode).authorizationId);
    assert.equal(budget('授权阅读 5 次任务，总调用 96 次', mode).maxCalls, 5);
    assert.equal(budget('授权阅读 12 次任务，总调用 10 次', mode).maxCalls, 4);
    assert.equal(budget('授权阅读总调用 96 次', mode).maxCalls, undefined);
  }
  assert.equal(budget('授权阅读 4 次任务，总调用 9 次', 'writer').maxCalls, 3);
  assert.equal(budget('授权阅读 3 次任务，总调用 96 次', 'reading-editor').status, 'await-budget');
  assert.equal(budget('授权阅读总调用 9 次', 'reading-editor').status, 'await-budget');
});

test('the original session approves the exact inspected science repair inside its existing budget', async t => {
  const directory = await temp(t);
  const runId = 'review-resume-test';
  const runRoot = join(directory, 'runs', runId);
  const cliDir = join(directory, 'scripts', 'v3');
  await mkdir(runRoot, { recursive: true });
  await mkdir(cliDir, { recursive: true });
  const scope = [{ issue_id: 'issue-3', gap_id: 'verify-axes', source_ids: ['paper'], visual_ids: ['fig2-v3'] }];
  const checkpoint = 'sha256:' + 'c'.repeat(64);
  const report = { status: 'completed_with_limits', can_continue: true, checkpoint_fingerprint: checkpoint,
    issue_ids: ['issue-1', 'issue-3'], remaining_task_keys: ['enrich-late-results', 'en-r2', 'zh-CN-r2', 'review-r2'],
    issues: [{ id: 'issue-3', detail: '核对图 2 的坐标轴和分组。', repair_owner: 'science', source_ids: ['paper'], visual_ids: ['fig2-v3'] }],
    tasks: [{ task_id: 'enrich-late-results', role: 'results' }, { task_id: 'en-r2', role: 'english-writer' },
      { task_id: 'zh-CN-r2', role: 'translation' }, { task_id: 'review-r2', role: 'independent-verifier' }],
    budget: { total_limit: 96, total_used: 35, remaining_total: 61 },
    original_page_results_repair: scope, includes_local_review: true, required_additional_calls: 0, max_additional_review_rounds: 0 };
  await writeFile(join(cliDir, 'reading-session-cli.mjs'), [
    "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs';",
    "const report = JSON.parse(readFileSync(new URL('fixture.json', import.meta.url)));",
    "if (process.argv[2] === 'inspect-continuation') console.log(JSON.stringify(report));",
    "else if (process.argv[2] === 'next' && report.status === 'review_unroutable') console.log(JSON.stringify({ action: 'provide-input', kind: 'review-scope', routing: {gaps: [{issue_id:'issue-2',missing_fields:['repair_scope']}]}, summary: {budget:report.budget} }));",
    "else if (process.argv[2] === 'next') console.log(JSON.stringify({ action: 'complete', status: report.status, continuation: report, publishable: false }));",
    "else {",
    "  const { kind, authorization, annotations } = JSON.parse(readFileSync(0, 'utf8'));",
    "  if (kind === 'annotate-review-scope') {",
    "    assert.deepEqual(annotations, [{issue_id:'issue-2',fields:{repair_scope:{status:'located',section_ids:['annotation-protocols'],knowledge_ids:[],visual_ids:[],editor_fields:[]}}}]);",
    "    console.log(JSON.stringify({status:'revision_required',routing:{gaps:[]}}));",
    "    process.exit(0);",
    "  }",
    "  assert.equal(kind, 'authorize-continuation');",
    "  if (authorization.checkpoint_fingerprint !== report.checkpoint_fingerprint) {",
    "    console.log(JSON.stringify({ error: { code: 'READING_FIRST_CONTINUATION_AUTHORIZATION_INVALID' } }));",
    "    process.exit(1);",
    "  }",
    "  assert.deepEqual(authorization.issue_ids, report.issue_ids);",
    "  assert.deepEqual(authorization.original_page_results_repair, report.original_page_results_repair);",
    "  assert.equal(authorization.checkpoint_fingerprint, report.checkpoint_fingerprint);",
    "  assert.equal(authorization.max_additional_calls, 0);",
    "  assert.equal(authorization.max_additional_review_rounds, report.max_additional_review_rounds);",
    "  assert.equal(authorization.max_additional_task_calls, report.required_additional_task_calls);",
    "  console.log(JSON.stringify({ status: 'authorized', authorization_id: authorization.authorization_id }));",
    "}",
  ].join('\n'));
  await writeFile(join(cliDir, 'fixture.json'), JSON.stringify(report));
  const binding = { kind: 'main', activationConfirmed: true, sessionID: 'parent', runId, runRoot };
  const host = { sessionID: binding.sessionID };
  const bridge = createBridge({ directory });
  const invoke = (operation, args = {}) => bridge.invoke({ operation, binding, host, args });
  const inspected = await invoke('inspect-continuation');
  assert.deepEqual(inspected.original_page_results_repair, scope);
  assert.deepEqual(inspected.remaining_task_keys, report.remaining_task_keys);
  assert.match(inspected.proposal, /^sha256:[a-f0-9]{64}$/);
  const next = await invoke('next');
  assert.equal(next.action, 'await-user');
  assert.equal(next.kind, 'authorize-continuation');
  assert.equal(next.continuation.approval_reply, '批准续接 ' + inspected.proposal);
  assert.equal(next.continuation.issues[0].detail, '核对图 2 的坐标轴和分组。');
  assert.deepEqual(next.continuation.planned_roles.map(x => x.name), ['原页与结果核对', '原文 Writer', '翻译', '独立 Verifier']);
  assert.deepEqual(next.continuation.budget, { ...report.budget, original_total_limit: report.budget.total_limit });
  await assert.rejects(invoke('authorize-continuation', { approval: '批准续接 ' + inspected.proposal }), /APPROVAL_REQUIRED/);
  binding.admittedMessages = [{ messageID: 'wrong', text: '批准续接 sha256:' + 'a'.repeat(64) }];
  await assert.rejects(invoke('authorize-continuation'), /APPROVAL_REQUIRED/);
  binding.admittedMessages = [{ messageID: 'approved', text: '批准续接 ' + inspected.proposal }];
  await assert.rejects(bridge.invoke({ operation: 'authorize-continuation', binding: { ...binding, kind: 'fork' }, host }), /ORIGINAL_SESSION_REQUIRED/);
  const authorized = await invoke('authorize-continuation');
  assert.equal(authorized.status, 'authorized');
  assert.match(authorized.authorization_id, /^opencode-[a-f0-9]{64}$/);
  assert.match(authorized.message, /next/);
  assert.deepEqual(await invoke('authorize-continuation'), authorized);
  for (const changed of [{ can_continue: false, reason: 'CHECKPOINT_MOVED' }, { required_additional_calls: 1 }, { max_additional_review_rounds: 2 }]) {
    await writeFile(join(cliDir, 'fixture.json'), JSON.stringify({ ...report, ...changed }));
    assert.equal((await invoke('inspect-continuation')).proposal, undefined);
    assert.equal(binding.continuationProposal, null);
  }
  const scopeOnly = { ...report, status: 'review_unroutable', remaining_task_keys: ['verifier-scope-continuation'], includes_local_review: false };
  binding.roleDispatches = [{ accepted: true, scope: { role: 'independent-verifier' }, action: { run_id: runId, action_id: 'original-review' } }];
  await writeFile(join(cliDir, 'fixture.json'), JSON.stringify(scopeOnly));
  const scopeStep = await invoke('next');
  assert.deepEqual(scopeStep.routing.gaps, [{issue_id:'issue-2', missing_fields:['repair_scope']}]);
  for (const response of [scopeStep, await invoke('inspect-continuation')]) {
    assert.equal(response.next_operation, 'resume-role');
    assert.equal(response.original_action_id, 'original-review');
    assert.equal(response.approval_reply, undefined);
  }
  binding.admittedMessages = [{ messageID: 'checkpoint-only', text: '批准续接 ' + checkpoint }];
  await assert.rejects(invoke('authorize-continuation'), /APPROVAL_REQUIRED/);
  const nativePath = join(runRoot, 'native', 'review-scope.json');
  binding.roleDispatches.push({ received: true, childID: 'scope-verifier', admittedAt: 1,
    scope: { role: 'independent-verifier', reviewScope: true, nativePath },
    input: { agent: 'general' },
    action: { kind: 'continuation', run_id: runId, original_action_id: 'original-review', action_id: 'scope-attempt' } });
  host.getSession = async () => ({ parentID: binding.sessionID, agent: 'general', time: { busy: 1 } });
  assert.equal((await invoke('next')).next_operation, 'collect');
  const annotations = [{ issue_id: 'issue-2', fields: {
    repair_scope: { status: 'located', section_ids: ['annotation-protocols'], knowledge_ids: [], visual_ids: [], editor_fields: [] },
  } }];
  await assert.rejects(invoke('annotate-review-scope', { annotations }), /ASSIGNMENT_PENDING/);
  host.getSession = async () => ({ parentID: binding.sessionID, agent: 'general', time: { busy: 1, idle: 2 }, outcome: 'succeeded' });
  await mkdir(join(runRoot, 'native'));
  await writeFile(nativePath, JSON.stringify(annotations));
  assert.equal((await invoke('next')).next_operation, 'collect');
  await rm(nativePath);
  for (const result of [await invoke('next'), await invoke('inspect-continuation')]) {
    assert.equal(result.next_operation, 'annotate-review-scope');
    assert.equal(result.approval_reply, undefined);
  }
  host.getSession = async () => ({ parentID: binding.sessionID, agent: 'general', time: { busy: 1, idle: 2 }, outcome: 'failed' });
  const retry = await invoke('next');
  assert.equal(retry.next_operation, 'annotate-review-scope');
  assert.deepEqual(retry.routing.gaps, scopeStep.routing.gaps);
  await assert.rejects(invoke('annotate-review-scope', { annotations: [{ issue_id: 'issue-2', fields: { repair_owner: 'writer' } }] }), /ANNOTATION_INVALID/);
  await assert.rejects(bridge.invoke({ operation: 'annotate-review-scope', binding: { ...binding, kind: 'fork' }, host, args: { annotations } }),
    /ORIGINAL_SESSION_REQUIRED/);
  assert.deepEqual(await invoke('annotate-review-scope', { annotations }), { status: 'revision_required', routing: { gaps: [] } });
  const additional = { ...report, max_additional_review_rounds: 1, required_additional_task_calls: 4, original_page_results_repair: [
    { ...scope[0], source_refs: [{ source_id: 'paper', locator: { kind: 'pdf-page', page: 4 } }] },
  ] };
  await writeFile(join(cliDir, 'fixture.json'), JSON.stringify(additional));
  const extended = (await invoke('next')).continuation;
  assert.notEqual(extended.proposal, inspected.proposal);
  assert.deepEqual(extended.original_page_results_repair, additional.original_page_results_repair);
  assert.deepEqual(extended.cost, { scheduled_calls: 4, extra_total_calls: 0, extra_role_tasks: 4, local_reviews: 1, extra_local_reviews: 1 });
  await assert.rejects(invoke('authorize-continuation'), /APPROVAL_REQUIRED/);
  binding.admittedMessages = [{ messageID: 'approved-extra', text: extended.approval_reply }];
  assert.equal((await invoke('authorize-continuation')).status, 'authorized');
  const long = { ...additional, issues: additional.issues.map(row => ({ ...row, detail: '核对多个面板🔬。"\n'.repeat(1200) })) };
  await writeFile(join(cliDir, 'fixture.json'), JSON.stringify(long));
  const large = await invoke('inspect-continuation');
  const nextLarge = await invoke('next');
  assert.ok(Buffer.byteLength(JSON.stringify(nextLarge)) <= 8192);
  assert.deepEqual(nextLarge.continuation, large);
  assert.match(large.proposal, /^sha256:[a-f0-9]{64}$/u);
  assert.equal(large.checkpoint_fingerprint, checkpoint);
  const { operation, ...reference } = large.response;
  let json = '', offset = 0;
  do {
    const page = await invoke(operation, { ...reference, offset });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 8192);
    json += page.json_chunk;
    offset = page.next_offset;
  } while (offset !== undefined);
  const exact = JSON.parse(json);
  assert.deepEqual(exact.report, long);
  assert.equal(exact.authorization.max_additional_review_rounds, long.max_additional_review_rounds);
  const other = { ...binding, sessionID: 'another-main' };
  await assert.rejects(bridge.invoke({ operation, args: reference, binding: other, host: { sessionID: other.sessionID } }),
    { code: 'APA_OPENCODE_RESPONSE_REFERENCE_INVALID' });
  binding.admittedMessages = [{ messageID: 'stale', text: large.approval_reply }];
  await writeFile(join(cliDir, 'fixture.json'), JSON.stringify({ ...long, checkpoint_fingerprint: 'sha256:' + 'd'.repeat(64) }));
  await assert.rejects(invoke('authorize-continuation'), { code: 'READING_FIRST_CONTINUATION_AUTHORIZATION_INVALID' });
  const moved = await invoke('inspect-continuation');
  assert.notEqual(moved.proposal, large.proposal);
  await assert.rejects(invoke('authorize-continuation'), { code: 'APA_OPENCODE_CONTINUATION_APPROVAL_REQUIRED' });
  binding.admittedMessages = [{ messageID: 'approved-moved', text: moved.approval_reply }];
  const restarted = createBridge({ directory });
  const authorize = () => restarted.invoke({ operation: 'authorize-continuation', binding, host });
  const resumedApproval = await authorize();
  assert.equal(resumedApproval.status, 'authorized');
  assert.deepEqual(await authorize(), resumedApproval);
});

test('long dispatch preserves its identity and returns the exact frozen arguments to the original session', async t => {
  const directory = await temp(t);
  const runId = 'long-dispatch';
  const runRoot = join(directory, 'runs', runId);
  const bridge = createBridge({ directory });
  const identity = { action: 'dispatch', kind: 'continuation', action_id: 'resume-one', original_action_id: 'original',
    execution_id: 'execution-one', run_id: runId, host_action: 'subagent', host_handle: 'ses_worker', port: 'native' };
  const binding = { kind: 'main', activationConfirmed: true, sessionID: 'ses_original', runId, runRoot };
  const host = { sessionID: binding.sessionID };
  const invoke = (operation, args = {}) => bridge.invoke({ operation, binding, host, args });
  const summary = { detail: '摘要'.repeat(480) };
  const moderate = { agent: 'general', sessionID: identity.host_handle, prompt: '核对'.repeat(1000) };
  binding.pendingAction = { ...identity, arguments: moderate, summary };
  const compact = await invoke('next');
  assert.deepEqual(compact, { ...identity, arguments: moderate });
  const large = { ...moderate, prompt: '核对🔬\n"'.repeat(1600) };
  binding.pendingAction = { ...identity, arguments: large, summary };
  const next = await invoke('next');
  assert.equal(next.host_handle, identity.host_handle);
  assert.deepEqual(next, await invoke('next'));
  assert.equal(next.arguments, undefined);
  assert.deepEqual(next.action_arguments, { operation: 'inspect-action', action_id: identity.action_id });
  const { operation, ...args } = next.action_arguments;
  let offset = 0, json = '';
  do {
    const page = await invoke(operation, { ...args, offset });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 8192);
    json += page.json_chunk;
    offset = page.next_offset;
  } while (offset !== undefined);
  assert.deepEqual(JSON.parse(json), large);
  await assert.rejects(invoke(operation, { action_id: 'another-action' }), { code: 'APA_OPENCODE_ACTION_MISMATCH' });
  await assert.rejects(bridge.invoke({ operation, args, binding, host: { sessionID: 'ses_other' } }),
    { code: 'APA_OPENCODE_ORIGINAL_SESSION_REQUIRED' });
});

for (const reason of ['READING_FIRST_CONTINUATION_SCIENCE_SCOPE_UNAUTHORIZED', 'READING_FIRST_EDITOR_RETRY_AVAILABLE'])
test(`${reason} exposes only an independently verified runtime repair`, async t => {
  const directory = await temp(t);
  const runId = 'review-old-runtime';
  const runRoot = join(directory, 'runs', runId);
  const cliDir = join(directory, 'scripts', 'v3');
  const evidenceRoot = join(directory, 'Eval', 'engineering');
  const releases = join(evidenceRoot, 'runtime-rebind-tests');
  await mkdir(releases, { recursive: true });
  await mkdir(runRoot, { recursive: true });
  await mkdir(cliDir, { recursive: true });
  const target = 'sha256:' + 'a'.repeat(64);
  const checkpoint = 'sha256:' + 'c'.repeat(64);
  const blocker = { status: 'completed_with_limits', can_continue: false, checkpoint_fingerprint: checkpoint, reason };
  if (reason === 'READING_FIRST_EDITOR_RETRY_AVAILABLE') blocker.editor_retry = {
    action_id: 'editor-original', task_id: 'presentation-r3', native_path: 'native/presentation-r3-retry-1.json',
    code: 'READING_FIRST_REPAIR_SCOPE_EXCEEDED', scope_fields: ['argument.stage_map'],
    validation: [{ code: 'READING_FIRST_EDITOR_ARGUMENT_TEXT_INVALID', field: 'argument.question.text', actual_length: 241, max_length: 240 }],
    feedback: 'The full instructions travel in the frozen dispatch prompt.',
  };
  const report = { current_runtime_fingerprint: target, previous_runtime_fingerprint: 'sha256:' + 'b'.repeat(64),
    checkpoint_fingerprint: checkpoint, changed_files: [{ path: 'scripts/v3/reading-first-runtime.mjs' }] };
  await writeFile(join(cliDir, 'reading-session-cli.mjs'), [
    "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs';",
    `const blocker = ${JSON.stringify(blocker)};`,
    `const report = ${JSON.stringify(report)};`,
    "if (process.argv[2] === 'next') console.log(JSON.stringify({ action: 'complete', status: blocker.status, continuation: blocker }));",
    "else if (process.argv[2] === 'resume') console.log(JSON.stringify({ action: 'reconcile', kind: 'runtime-drift', code: 'READING_SESSION_RUNTIME_DRIFT' }));",
    "else if (process.argv[2] === 'inspect-continuation') console.log(JSON.stringify(blocker));",
    "else {",
    "  assert.equal(JSON.parse(readFileSync(0, 'utf8')).kind, 'inspect-runtime-rebind');",
    "  console.log(JSON.stringify(report));",
    "}",
  ].join('\n'));
  const binding = { kind: 'main', activationConfirmed: true, sessionID: 'parent', runId, runRoot };
  const host = { sessionID: binding.sessionID };
  const bridge = createBridge({ directory });
  const invoke = operation => bridge.invoke({ operation, binding, host });
  const missing = await invoke('next');
  assert.equal(missing.action, 'complete');
  assert.equal(missing.continuation.reason, blocker.reason);
  assert.equal(missing.continuation.runtime_repair, undefined);
  if (blocker.editor_retry) {
    const { feedback, ...diagnostics } = blocker.editor_retry;
    assert.deepEqual(missing.continuation.editor_retry, diagnostics);
  }
  assert.equal((await invoke('resume')).kind, 'runtime-drift');
  const testPath = join(evidenceRoot, 'combined.tap');
  const evidence = 'all relevant tests passed';
  await writeFile(testPath, evidence);
  await writeFile(join(releases, target.slice(7) + '.json'), JSON.stringify({ runtime_fingerprint: target,
    test_evidence: [{ path: testPath, sha256: 'sha256:' + digest(evidence), byte_length: Buffer.byteLength(evidence) }] }));
  const verified = await invoke('next');
  assert.equal(verified.action, 'await-user');
  assert.equal(verified.kind, 'runtime-rebind');
  assert.equal(verified.next_operation, 'rebind');
  assert.equal(verified.continuation.continuationProposal, undefined);
  assert.match(verified.continuation.runtime_repair.approval_reply, /^批准重绑 sha256:[a-f0-9]{64}$/u);
  assert.equal(verified.continuation.runtime_repair.changed_file_count, 1);
  assert.equal(verified.continuation.runtime_repair.test_evidence[0].path, testPath);
  assert.equal(binding.continuationProposal, null);
  assert.deepEqual((await invoke('inspect-continuation')).runtime_repair, verified.continuation.runtime_repair);
  await assert.rejects(invoke('authorize-continuation'), /CONTINUATION_APPROVAL_REQUIRED/);
  const resumed = await invoke('resume');
  assert.equal(resumed.kind, 'runtime-rebind');
  assert.deepEqual(resumed.runtime_repair, verified.continuation.runtime_repair);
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
  await assert.rejects(() => runNode(['--eval', 'process.stderr.write("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"); process.exitCode = 1']), { code: 'APA_OPENCODE_CLI_HEAP_EXHAUSTED' });
});

test('concurrent identical control-file writers all observe a complete record', async t => {
  const root = await temp(t);
  const folder = join(root, 'controls');
  const payload = { body: 'x'.repeat(12 * 1024 * 1024) };
  const paths = await Promise.all(Array.from({ length: 8 }, () => controlFile(root, folder, 'event', payload)));
  assert.equal(new Set(paths).size, 1);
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

test('a durable terminal run never re-exposes an old dispatch and can retry cleanup', async t => {
  const directory = await temp(t);
  const runId = 'terminal-test';
  const runRoot = join(directory, 'runs', runId);
  await mkdir(join(runRoot, 'control'), { recursive: true });
  await writeFile(join(runRoot, 'control', 'science-state.json'), '{}');
  await writeFile(join(runRoot, 'runtime-terminal.json'), '{}');
  const cli = join(directory, 'scripts', 'v3', 'reading-session-cli.mjs');
  await mkdir(join(directory, 'scripts', 'v3'), { recursive: true });
  await writeFile(cli, `
    import { readFileSync } from 'node:fs';
    const [command, ...args] = process.argv.slice(2);
    const terminal = { run_id: 'terminal-test', status: 'terminated' };
    if (command === 'inspect-pause') {
      console.log(JSON.stringify({ pause: null, blocker: { action: 'complete', status: terminal.status } }));
    } else if (command === 'event' && !args.includes('--runtime-input') &&
      JSON.parse(readFileSync(0, 'utf8')).kind === 'terminate') {
      console.log(JSON.stringify({ terminal, cleanup_pending: false }));
    } else {
      throw new Error('UNEXPECTED_TEST_COMMAND');
    }
  `);
  const sessionID = 'session';
  const pendingAction = { action: 'dispatch', action_id: 'old-action', run_id: runId, host_action: 'subagent' };
  const binding = { kind: 'main', sessionID, runId, runRoot, activationConfirmed: true, pendingAction,
    runtimeEvent: { kind: 'runtime-evidence' }, admittedMessages: [{ messageID: 'cancel', text: '取消本篇阅读' }] };
  const { invoke } = createBridge({ directory });
  const host = { sessionID };
  assert.equal((await invoke({ operation: 'resume', binding, host })).status, 'terminated');
  assert.equal((await invoke({ operation: 'cancel', binding, host })).cleanup_pending, false);
  assert.equal((await invoke({ operation: 'status', binding, host })).status, 'terminated');
});
