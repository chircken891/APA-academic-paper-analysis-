import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBridge } from '../bridge.mjs';

const hash = letter => 'sha256:' + letter.repeat(64);
const checkpoint = hash('c');
const panels = [
  { issue_id: 'issue-1', visual_ids: ['fig4'], chart_panels: [{ visual_id: 'fig4', panel: 'd' }] },
  { issue_id: 'issue-2', visual_ids: ['fig5'], chart_panels: [{ visual_id: 'fig5', panel: 'e' }] },
];
const report = {
  status: 'completed_with_limits', can_continue: true, checkpoint_fingerprint: checkpoint,
  issue_ids: panels.map(row => row.issue_id), remaining_task_keys: ['results-r3', 'writer-r3', 'translation-r3', 'editor-r3', 'review-r3'],
  budget: { total_used: 34, total_limit: 36, remaining_total: 2 },
  required_additional_calls: 3, recommended_additional_calls: 7, translation_allowance: 4,
  includes_local_review: true, max_additional_review_rounds: 1, required_additional_task_calls: 4,
  original_page_results_repair: panels,
};

async function fixture(t, changes = {}, { loseFirstReceipt = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'apa-continuation-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runId = 'continuation-test';
  const runRoot = join(directory, 'runs', runId);
  const cli = join(directory, 'scripts', 'v3');
  await mkdir(runRoot, { recursive: true });
  await mkdir(cli, { recursive: true });
  const reportFile = join(cli, 'continuation-report.json');
  const eventFile = join(cli, 'continuation-events.jsonl');
  const changeReport = values => writeFile(reportFile, JSON.stringify({ ...report, ...changes, ...values }));
  await changeReport({});
  await writeFile(eventFile, '');
  await writeFile(join(cli, 'reading-session-cli.mjs'), `
    import { appendFile, readFile } from 'node:fs/promises';
    import { readFileSync } from 'node:fs';
    const report = JSON.parse(await readFile(${JSON.stringify(reportFile)}, 'utf8'));
    if (process.argv[2] === 'inspect-continuation') console.log(JSON.stringify(report));
    else if (process.argv[2] === 'next') console.log(JSON.stringify({
      action: 'complete', status: report.status, publishable: false, continuation: report,
    }));
    else {
      const { authorization, kind } = JSON.parse(readFileSync(0, 'utf8'));
      if (kind === 'inspect-runtime-rebind') {
        console.log(JSON.stringify({ previous_runtime_fingerprint: report.checkpoint_fingerprint,
          current_runtime_fingerprint: report.checkpoint_fingerprint }));
        process.exit(0);
      }
      if (kind !== 'authorize-continuation' || authorization.checkpoint_fingerprint !== report.checkpoint_fingerprint) {
        console.log(JSON.stringify({ error: { code: 'READING_FIRST_CONTINUATION_AUTHORIZATION_INVALID' } }));
        process.exit(1);
      }
      const raw = await readFile(${JSON.stringify(eventFile)}, 'utf8');
      const previous = raw.trim().split('\\n').filter(Boolean).map(JSON.parse).find(row => row.authorization_id === authorization.authorization_id);
      if (!previous) {
        await appendFile(${JSON.stringify(eventFile)}, JSON.stringify(authorization) + '\\n');
        if (${loseFirstReceipt}) {
          console.log(JSON.stringify({ error:{code:'FIXTURE_LOST_RECEIPT'} }));
          process.exit(1);
        }
      }
      console.log(JSON.stringify({ status: 'authorized', authorization_id: authorization.authorization_id }));
    }
  `);
  let binding = { kind: 'main', activationConfirmed: true, sessionID: 'original-session', runId, runRoot };
  let bridge = createBridge({ directory });
  const restart = () => { bridge = createBridge({ directory }); binding = JSON.parse(JSON.stringify(binding)); };
  const history = [{ id: 'activated', type: 'user', text: 'APA reading request' }];
  const user = (id, text) => history.push({ id, type: 'user', text });
  const host = { sessionID: binding.sessionID, getMessages: async id => {
    assert.equal(id, 'original-session');
    return structuredClone(history);
  } };
  const invoke = (operation, args = {}) => bridge.invoke({ operation, binding, host, args });
  const events = async () => (await readFile(eventFile, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
  return { changeReport, history, host, user, restart, invoke, events, binding: () => binding };
}

test('the original session selects 39 or 43 for the same five remaining actions', async t => {
  const proposals = [];
  for (const total of [39, 43]) {
    const f = await fixture(t);
    f.user('old-number', '总上限 48');
    const waiting = await f.invoke('inspect-continuation');
    assert.equal(waiting.kind, 'select-continuation-limit');
    assert.equal(waiting.minimum_total_limit, 39);
    assert.equal(waiting.recommended_total_limit, 43);
    assert.equal(waiting.translation_allowance, 4);
    assert.equal(waiting.budget.original_total_limit, 36);
    assert.equal(waiting.budget.total_used, 34);
    assert.equal(waiting.remaining_task_keys.length, 5);
    assert.equal(waiting.proposal, undefined);
    assert.deepEqual(await f.events(), []);
    await assert.rejects(f.invoke('inspect-continuation', { total_limit: total }), /CONTINUATION_LIMIT_MESSAGE_REQUIRED/);
    f.history.push({ id: 'assistant-number', type: 'assistant', text: `总上限 ${total}` });
    assert.equal((await f.invoke('inspect-continuation')).proposal, undefined);
    f.user('low', '38');
    const low = await f.invoke('inspect-continuation');
    assert.equal(low.code, 'APA_OPENCODE_CONTINUATION_LIMIT_TOO_LOW');
    assert.equal(low.proposal, undefined);
    f.user('selection', total === 39 ? '39' : '总上限 43');
    await assert.rejects(f.invoke('inspect-continuation', { total_limit: total + 1 }), /CONTINUATION_LIMIT_MISMATCH/);
    const selected = await f.invoke('inspect-continuation', { total_limit: total });
    assert.equal(selected.kind, 'authorize-continuation');
    assert.equal(selected.selected_total_limit, total);
    assert.equal(selected.cost.extra_total_calls, total - 36);
    assert.equal(selected.cost.extra_role_tasks, 4);
    assert.equal(selected.cost.extra_local_reviews, 1);
    assert.deepEqual(selected.original_page_results_repair, panels);
    proposals.push(selected.proposal);
    await assert.rejects(f.invoke('authorize-continuation', { approval: selected.approval_reply }), /APPROVAL_REQUIRED/);
    f.user('approval', selected.approval_reply);
    f.restart();
    for (const args of [{total_limit:total}, {resume_verifier:true}]) {
      await assert.rejects(f.invoke('authorize-continuation', args), error =>
        error.code === 'APA_OPENCODE_CONTINUATION_OPTIONS_INVALID' && error.message.includes('只传 operation'));
    }
    assert.deepEqual(await f.events(), []);
    const approved = await f.invoke('authorize-continuation');
    f.restart();
    f.user('replayed-approval', selected.approval_reply);
    assert.deepEqual(await f.invoke('authorize-continuation'), approved);
    assert.deepEqual(await f.events(), [{ checkpoint_fingerprint: checkpoint, issue_ids: report.issue_ids,
      original_page_results_repair: panels, max_additional_calls: total - 36, max_additional_review_rounds: 1,
      max_additional_task_calls: 4, authorization_id: approved.authorization_id, reason: selected.approval_reply }]);
    t.diagnostic(JSON.stringify({ total, proposal: selected.proposal, authorization_id: approved.authorization_id, increment: total - 36 }));
  }
  assert.notEqual(proposals[0], proposals[1]);
});

test('a moved checkpoint requires a fresh selection and approval', async t => {
  const f = await fixture(t);
  await f.invoke('inspect-continuation');
  f.user('first-selection', '43');
  const first = await f.invoke('inspect-continuation');
  f.user('first-approval', first.approval_reply);
  await f.changeReport({ checkpoint_fingerprint: hash('d') });
  await assert.rejects(f.invoke('authorize-continuation'), /CONTINUATION_AUTHORIZATION_INVALID/);
  assert.equal((await f.invoke('inspect-continuation')).proposal, undefined);
  await assert.rejects(f.invoke('authorize-continuation'), /APPROVAL_REQUIRED/);
  f.user('next-selection', '43');
  const next = await f.invoke('inspect-continuation');
  assert.notEqual(next.proposal, first.proposal);
  await assert.rejects(f.invoke('authorize-continuation'), /APPROVAL_REQUIRED/);
  assert.deepEqual(await f.events(), []);
});

test('a continuation blocked by scientific scope stops with an explicit message and clears stale proposals', async t => {
  const f = await fixture(t);
  await f.invoke('inspect-continuation');
  f.user('limit', '43');
  const prior = await f.invoke('inspect-continuation');
  assert.match(prior.proposal, /^sha256:/);
  await f.changeReport({ can_continue: false, reason: 'READING_FIRST_CONTINUATION_SCIENCE_SCOPE_UNAUTHORIZED',
    remaining_task_keys: [], required_additional_calls: null, recommended_additional_calls: null,
    includes_local_review: false, max_additional_review_rounds: undefined, original_page_results_repair: undefined,
    issues: [{ id: 'issue-1', detail: '需要核对范围。'.repeat(1500) }] });

  const result = await f.invoke('next');
  assert.equal(result.action, 'complete');
  assert.equal(result.publishable, false);
  assert.match(result.message, /当前没有可派发的续接动作/);
  assert.match(result.message, /不要向用户索要续接批准、建议调整预算或重复调用续接工具/);
  assert.match(result.message, /检查点指纹不能用作续接提案/);
  const blocked = await f.invoke('inspect-continuation');
  assert.equal(blocked.message, result.message);
  assert.equal(blocked.can_continue, false);
  assert.equal(blocked.remaining_action_count, 0);
  assert.equal(blocked.budget.total_limit, report.budget.total_limit);
  assert.equal(blocked.proposal, undefined);
  assert.equal(blocked.approval_reply, undefined);
  assert.equal(blocked.recommended_total_limit, undefined);
  assert.equal(blocked.next_operation, undefined);
  assert.equal(f.binding().continuationProposal, null);
  assert.equal(f.binding().continuationLimitRequest, null);
  f.user('prior-approval', prior.approval_reply);
  f.user('checkpoint-approval', '批准续接 ' + checkpoint);
  await assert.rejects(f.invoke('authorize-continuation'), /APPROVAL_REQUIRED/);
  assert.deepEqual(await f.events(), []);
});

test('a compacted history reissues the selection request from a verifiable message boundary', async t => {
  const f = await fixture(t);
  await f.invoke('inspect-continuation');
  f.history.length = 0;
  f.user('visible-number', '43');
  assert.equal((await f.invoke('inspect-continuation')).kind, 'select-continuation-limit');
  f.user('fresh-selection', '39');
  assert.equal((await f.invoke('inspect-continuation')).selected_total_limit, 39);
  assert.deepEqual(await f.events(), []);
});

test('reopened compacted proposals accept one delivered original-session reply in durable host order', async t => {
  const f = await fixture(t);
  const deliver = (messageID, text, sequence, delivered = true) => {
    const replies = f.binding().admissions ??= [];
    replies.push({ messageID, text, sequence, delivered });
  };
  await f.invoke('inspect-continuation');
  Object.assign(f.binding().continuationLimitRequest.boundary, {notice_sequence:10, notice_message_id:'limit-tool-message'});
  f.history.length = 0;
  deliver('before-limit-notice','48',8);
  deliver('budget-reply','43',12);
  const selected = await f.invoke('inspect-continuation');
  assert.equal(selected.selected_total_limit,43);
  Object.assign(f.binding().continuationProposal.boundary, {notice_sequence:20, notice_message_id:'proposal-tool-message'});
  const boundary = structuredClone(f.binding().continuationProposal.boundary);
  f.restart();
  deliver('before-proposal-notice',selected.approval_reply,19);
  deliver('queued-only',selected.approval_reply,21,false);
  f.history.push({id:'synthetic-check',type:'synthetic',text:selected.approval_reply});
  assert.equal((await f.invoke('inspect-continuation')).proposal,selected.proposal);
  assert.deepEqual(f.binding().continuationProposal.boundary,boundary);
  await assert.rejects(f.invoke('authorize-continuation'),/APPROVAL_REQUIRED/);
  f.host.sessionID = 'different-batch-member';
  await assert.rejects(f.invoke('authorize-continuation'),/ORIGINAL_SESSION_REQUIRED/);
  f.host.sessionID = 'original-session';
  deliver('first-valid-approval',selected.approval_reply,22);
  f.restart();
  const authorized = await f.invoke('authorize-continuation');
  assert.equal(authorized.status,'authorized');
  assert.equal((await f.events()).length,1);
  f.binding().admissions = [];
  f.restart();
  assert.deepEqual(await f.invoke('authorize-continuation'),authorized);
  assert.equal((await f.events()).length,1);
});

test('rereading a compacted proposal with a visible, timed approval preserves its original boundary', async t => {
  const f = await fixture(t, { required_additional_calls:0, recommended_additional_calls:0 });
  const selected = await f.invoke('inspect-continuation');
  const saved = structuredClone(f.binding().continuationProposal.boundary);
  f.history.length = 0;
  f.history.push({id:'stale',type:'user',text:selected.approval_reply,time:{created:saved.opened_at - 1}});
  f.restart();
  assert.equal((await f.invoke('inspect-continuation')).proposal,selected.proposal);
  assert.deepEqual(f.binding().continuationProposal.boundary,saved);
  await assert.rejects(f.invoke('authorize-continuation'),/APPROVAL_REQUIRED/);
  f.history.push({id:'approved',type:'user',text:selected.approval_reply,time:{created:saved.opened_at + 1}});
  assert.equal((await f.invoke('authorize-continuation')).status,'authorized');
  assert.equal((await f.events()).length,1);
});

test('lost core receipt reuses the exact approval identity after a process restart', async t => {
  const f = await fixture(t,{required_additional_calls:0,recommended_additional_calls:0},{loseFirstReceipt:true});
  const proposed = await f.invoke('inspect-continuation');
  f.user('once',proposed.approval_reply);
  await assert.rejects(f.invoke('authorize-continuation'),/FIXTURE_LOST_RECEIPT/);
  const [event] = await f.events();
  f.history.length = 0;
  f.restart();
  assert.equal((await f.invoke('authorize-continuation')).authorization_id,event.authorization_id);
  assert.deepEqual(await f.events(),[event]);
});

test('changing the selected amount invalidates its proposal and long responses keep their budget fields', async t => {
  const f = await fixture(t, { issues: [{ id: 'issue-1', detail: '依据原页核对。'.repeat(1500) }],
    budget: { total_used: 34, original_total_limit: 33, total_limit: 36, remaining_total: 2 } });
  const waiting = await f.invoke('inspect-continuation');
  assert.ok(Buffer.byteLength(JSON.stringify(waiting)) <= 8192);
  assert.equal(waiting.budget.original_total_limit, 33);
  assert.equal(waiting.minimum_total_limit, 39);
  assert.equal(waiting.recommended_total_limit, 43);
  assert.equal(waiting.remaining_action_count, 5);
  assert.match(waiting.response.response_id, /^sha256:/);
  f.user('first-selection', '39');
  const first = await f.invoke('inspect-continuation');
  f.user('changed-selection', '43');
  f.user('obsolete-approval', first.approval_reply);
  await assert.rejects(f.invoke('authorize-continuation'), /APPROVAL_REQUIRED/);
  const changed = await f.invoke('inspect-continuation');
  assert.notEqual(changed.proposal, first.proposal);
  assert.equal(changed.cost.extra_total_calls, 7);
  await assert.rejects(f.invoke('authorize-continuation'), /APPROVAL_REQUIRED/);
  assert.deepEqual(await f.events(), []);
});

test('Writer retry binds its native action and zero extra local reviews', async t => {
  const retry = { action_id: 'original-writer', task_id: 'writer-r3', handle: 'original-writer-handle', rejection_fingerprint: hash('w') };
  const f = await fixture(t, { retry, original_page_results_repair: undefined, max_additional_review_rounds: 0,
    required_additional_task_calls: 0, required_additional_calls: 1, recommended_additional_calls: 1, translation_allowance: 0 });
  assert.equal((await f.invoke('inspect-continuation')).kind, 'select-continuation-limit');
  f.user('selection', '37');
  const selected = await f.invoke('inspect-continuation');
  assert.equal(selected.retry_action_id, retry.action_id);
  assert.equal(selected.cost.extra_local_reviews, 0);
  f.user('approval', selected.approval_reply);
  const authorized = await f.invoke('authorize-continuation');
  assert.equal(authorized.next_operation, 'resume-role');
  assert.equal(authorized.original_action_id, retry.action_id);
  assert.equal((await f.events())[0].retry_action_id, retry.action_id);
});

test('ambiguous Verifier routing uses zero-call annotation or collection before asking for an increase', async t => {
  const f = await fixture(t, { status: 'review_unroutable', remaining_task_keys: ['verifier-scope-continuation'],
    includes_local_review: false, max_additional_review_rounds: 0, original_page_results_repair: undefined,
    required_additional_task_calls: undefined, required_additional_calls: 1, recommended_additional_calls: 1, translation_allowance: 0,
    budget: { total_used: 36, total_limit: 36, remaining_total: 0 } });
  const role = { accepted: true, scope: { role: 'independent-verifier' }, action: { run_id: 'continuation-test', action_id: 'original-review' } };
  f.binding().roleDispatches = [role, { received: true, childID: 'scope-verifier', admittedAt: 1,
    scope: { role: 'independent-verifier', reviewScope: true, nativePath: 'scope.json' }, input: { agent: 'general' },
    action: { kind: 'continuation', run_id: 'continuation-test', original_action_id: 'original-review', action_id: 'scope-attempt' } }];
  f.host.getSession = async () => ({ parentID: 'original-session', agent: 'general', time: { busy: 1 } });
  assert.equal((await f.invoke('inspect-continuation', { resume_verifier: true })).next_operation, 'collect');
  f.binding().roleDispatches = [role];
  assert.equal((await f.invoke('inspect-continuation')).next_operation, 'annotate-review-scope');
  assert.equal((await f.invoke('inspect-continuation', { resume_verifier: true })).kind, 'select-continuation-limit');
  f.user('selection', '37');
  const selected = await f.invoke('inspect-continuation');
  assert.equal(selected.cost.local_reviews, 0);
  f.user('approval', selected.approval_reply);
  assert.equal((await f.invoke('authorize-continuation')).original_action_id, 'original-review');
});
