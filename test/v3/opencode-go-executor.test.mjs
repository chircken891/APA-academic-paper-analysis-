import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executeOpenCodeGoRole, OPENCODE_GO_ENDPOINT, parseOpenCodeGoResponse } from '../../scripts/v3/opencode-go-executor.mjs';
import { validateHostReceiptEvidence } from '../../scripts/v3/reading-host-evidence.mjs';
import { prepareTranslationInputs } from '../../scripts/v3/reading-translation-progress.mjs';

const hash = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const secret = 'oc_sk_' + 'synthetic-fixture-not-a-key';
const env = { OPENCODE_GO_TEST_KEY: secret };
const input = 'Read the synthetic assignment and report its value.';
const artifact = '{"result":42}';
const completion = (message, headers = { 'x-request-id': 'gateway-request-3' }) => Response.json({
  id: 'completion-4', model: 'deepseek-v4.1-flash', usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
}, { headers });
const call = (name, args) => ({ id: name + '-1', type: 'function', function: { name, arguments: JSON.stringify(args) } });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'apa-go-executor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'instructions'));
  const instructionPath = join(root, 'instructions', 'role.txt');
  const source = join(root, 'assignment.json');
  const output = join(root, 'native', 'role.json');
  writeFileSync(instructionPath, input);
  writeFileSync(source, '{"value":42}');
  return {
    source, output,
    options: { runRoot: root, role: 'interpretation', taskId: 'test-action-1', env, maxRequests: 3, maxTokens: 1000,
      route: { model: 'deepseek-v4.1-flash', reasoning_effort: 'max', external_api: { provider: 'opencode-go', credential_env: 'OPENCODE_GO_TEST_KEY' } },
      instruction: { path: instructionPath, sha256: hash(input), byte_length: Buffer.byteLength(input) },
      readPaths: [source], outputPath: output },
  };
}

test('submits exact input and assigned tool result, preserves response evidence, commits the owned artifact', async t => {
  const { options, source, output } = fixture(t);
  const bodies = [];
  const fetch = async (url, request) => {
    assert.equal(url, OPENCODE_GO_ENDPOINT);
    assert.equal(request.headers.authorization, 'Bearer ' + secret);
    assert.equal(request.headers['x-opencode-session'], options.taskId);
    const body = JSON.parse(request.body);
    bodies.push(body);
    if (bodies.length === 1) return completion({ content: null, reasoning_content: 'Check assigned value.', tool_calls: [call('read_assigned_text', { path: source })] });
    assert.equal(body.messages[2].reasoning_content, 'Check assigned value.');
    assert.equal(JSON.parse(body.messages[3].content).text, '{"value":42}');
    return completion({ tool_calls: [call('submit_owned_json', { json: artifact })] });
  };
  const result = await executeOpenCodeGoRole({ ...options, fetch });
  assert.equal(result.status, 'observed');
  assert.equal(result.agent_id, options.taskId);
  assert.deepEqual(bodies[0].thinking, { type: 'enabled' });
  assert.equal(bodies[0].reasoning_effort, 'max');
  assert.equal(bodies[0].max_tokens, 1000);
  assert.equal(bodies[0].messages[1].content, input);
  assert.equal(readFileSync(output, 'utf8'), artifact);
  assert.equal(lstatSync(output).nlink, 1);
  validateHostReceiptEvidence(result, { strict: true });
  const wrapper = JSON.parse(result.raw_result_text);
  assert.equal(wrapper.output_sha256, hash(artifact));
  assert.equal(wrapper.observed_model, 'deepseek-v4.1-flash');
  assert.equal(wrapper.http_requests[0].provider_request_id, 'gateway-request-3');
  assert.equal(wrapper.http_requests[0].provider_completion_id, 'completion-4');
  assert.equal(wrapper.http_requests[1].usage.total_tokens, 120);
  for (const file of result.artifact_paths) {
    const raw = readFileSync(file, 'utf8');
    assert.ok(!raw.includes(secret));
    const data = JSON.parse(raw);
    if (data.raw_body_base64) {
      const bytes = Buffer.from(data.raw_body_base64, 'base64');
      assert.equal(hash(bytes), data.raw_body_sha256);
      assert.ok(!bytes.includes(secret));
    }
  }
  assert.deepEqual(await executeOpenCodeGoRole({ ...options, fetch: () => assert.fail('completed task must not send') }), result);
  assert.deepEqual(await executeOpenCodeGoRole({ ...options, env: {}, fetch: () => assert.fail('receipt readback must not send') }), result);
  assert.equal(bodies.length, 2);
});

const event = value => 'data: ' + (value === '[DONE]' ? value : JSON.stringify(value)) + '\r\n\r\n';
const delta = (changes, finish_reason = null) => ({
  id: 'stream-completion', model: 'deepseek-v4.1-flash', choices: [{ index: 0, delta: changes, finish_reason }],
});
const streamingResponse = body => new Response(body, { headers: { 'content-type': 'text/event-stream' } });

test('replays a completed stream, assembles indexed tool deltas and preserves the saved wire evidence', async t => {
  const { options, source, output } = fixture(t);
  const args = JSON.stringify({ path: source });
  const first = Buffer.from([
    event(delta({ reasoning_content: '核对' })),
    event(delta({ reasoning_content: '输入', tool_calls: [
      { index: 1, id: 'call-2', type: 'function', function: { name: 'read_assigned_text', arguments: args.slice(0, 9) } },
      { index: 0, id: 'call-1', type: 'function', function: { name: 'read_assigned_text', arguments: args } },
    ] })),
    event(delta({ tool_calls: [{ index: 1, function: { arguments: args.slice(9) } }] })),
    event(delta({}, 'tool_calls')),
    event({ choices: [], usage: { total_tokens: 20 } }),
    event('[DONE]'),
  ].join(''));
  const split = first.indexOf(Buffer.from('核')) + 1;
  let sends = 0;
  const fetch = async (_, { body }) => {
    const request = JSON.parse(body);
    assert.equal(request.stream, true);
    assert.deepEqual(request.stream_options, { include_usage: true });
    sends += 1;
    if (sends === 1) {
      return streamingResponse(new ReadableStream({
        start(controller) {
          controller.enqueue(first.subarray(0, split));
          controller.enqueue(first.subarray(split, first.length - 3));
          controller.enqueue(first.subarray(first.length - 3));
          controller.close();
        },
      }));
    }
    assert.equal(request.messages[2].reasoning_content, '核对输入');
    assert.deepEqual(request.messages.slice(3).map(row => row.tool_call_id), ['call-1', 'call-2']);
    assert.ok(request.messages.slice(3).every(row => JSON.parse(row.content).text === '{"value":42}'));
    return streamingResponse(event(delta({ content: '{"result":' })) + event(delta({ content: '42}' }))
      + event({ ...delta({}, 'stop'), usage: { total_tokens: 12 } }) + event('[DONE]'));
  };
  const progress = [];
  await assert.rejects(executeOpenCodeGoRole({ ...options, fetch, onProgress: value => progress.push(value), onCheckpoint: stage => {
    if (stage === 'response_persisted') throw new Error('saved stream');
  } }), /saved stream/);
  assert.equal(sends, 1);
  assert.deepEqual(progress.map(row => row.done), [false, false, true]);
  assert.equal(progress.at(-1).reasoning_characters, 4);
  const result = await executeOpenCodeGoRole({ ...options, fetch, onProgress: () => { throw new Error('observer'); } });
  assert.equal(sends, 2);
  assert.equal(result.status, 'observed');
  assert.equal(readFileSync(output, 'utf8'), artifact);
  const evidence = JSON.parse(readFileSync(result.artifact_paths.find(path => path.endsWith('1-response.json')), 'utf8'));
  assert.equal(evidence.response_format, 'sse');
  assert.deepEqual(Buffer.from(evidence.raw_body_base64, 'base64'), first);
  assert.equal(evidence.raw_body_sha256, hash(first));
  assert.equal(parseOpenCodeGoResponse(evidence).choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(JSON.parse(result.raw_result_text).http_requests.map(row => row.usage.total_tokens), [20, 12]);
});

test('records an interrupted stream prefix, keeps tool calls pending and does not repeat the request', async t => {
  const { options, output } = fixture(t);
  const first = event(delta({ content: artifact })) + event(delta({}, 'stop'));
  let pulls = 0;
  const fetch = async () => streamingResponse(new ReadableStream({
    pull(controller) {
      if (pulls++ === 0) controller.enqueue(Buffer.from(first + 'data: {'));
      else controller.error(new Error('connection lost', { cause: Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }) }));
    },
  }, { highWaterMark: 0 }));
  const result = await executeOpenCodeGoRole({ ...options, fetch });
  assert.equal(result.status, 'outcome_unknown');
  assert.equal(result.transport_failure, 'transport_error');
  assert.equal(result.transport_error_code, 'UND_ERR_SOCKET');
  assert.equal(existsSync(output), false);
  const evidence = JSON.parse(readFileSync(result.artifact_paths.find(path => path.endsWith('1-response.json')), 'utf8'));
  assert.equal(evidence.response_format, 'sse');
  assert.equal(evidence.transport_error_code, 'UND_ERR_SOCKET');
  assert.equal(evidence.stream.done, false);
  assert.equal(evidence.raw_body_base64, undefined);
  assert.equal(Buffer.from(evidence.partial_body_base64, 'base64').toString('utf8'), first);
  assert.equal(evidence.partial_body_sha256, hash(first));
  assert.deepEqual(await executeOpenCodeGoRole({ ...options, fetch: () => assert.fail('interrupted stream must not resend') }), result);
});

test('omits credentials reconstructed from multiple stream events', async t => {
  const { options, output } = fixture(t);
  const result = await executeOpenCodeGoRole({ ...options, fetch: async () =>
    streamingResponse(event(delta({ reasoning_content: secret.slice(0, 14) }))
      + event(delta({ reasoning_content: secret.slice(14), content: artifact }))
      + event(delta({}, 'stop')) + event('[DONE]')) });
  assert.equal(result.reason, 'OPENCODE_GO_SENSITIVE_RESPONSE');
  assert.equal(existsSync(output), false);
  const evidence = JSON.parse(readFileSync(result.artifact_paths.find(path => path.endsWith('1-response.json')), 'utf8'));
  assert.equal(evidence.raw_body_base64, undefined);
});

test('resumes a pre-stream journal with its original request and encoding', async t => {
  const { options, source, output } = fixture(t);
  let sends = 0;
  await assert.rejects(executeOpenCodeGoRole({ ...options,
    fetch: async () => {
      sends += 1;
      return completion({ tool_calls: [call('read_assigned_text', { path: source })] });
    },
    onCheckpoint: stage => { if (stage === 'response_persisted') throw new Error('saved JSON'); },
  }), /saved JSON/);
  const journal = join(options.runRoot, '.opencode-go', options.taskId);
  const edit = (name, change) => {
    const path = join(journal, name + '.json');
    const record = JSON.parse(readFileSync(path, 'utf8'));
    change(record);
    writeFileSync(path, JSON.stringify(record));
    return record;
  };
  edit('binding', binding => { delete binding.task.stream; });
  const oldRequest = edit('1-request', request => {
    const body = JSON.parse(request.body);
    delete body.stream;
    delete body.stream_options;
    request.body = JSON.stringify(body);
    request.sha256 = hash(request.body);
  });
  for (const name of ['1-send', '1-response']) {
    edit(name, record => { record.request_sha256 = oldRequest.sha256; });
  }
  const result = await executeOpenCodeGoRole({ ...options, fetch: async (_, { body }) => {
    sends += 1;
    const request = JSON.parse(body);
    assert.equal(request.stream, undefined);
    assert.equal(request.stream_options, undefined);
    assert.equal(JSON.parse(request.messages.at(-1).content).text, '{"value":42}');
    return completion({ content: artifact });
  } });
  assert.equal(sends, 2);
  assert.equal(result.status, 'observed');
  assert.equal(readFileSync(output, 'utf8'), artifact);
});

test('rejects unassigned file reads and preserves a pre-send failure without sending', async t => {
  const { options, output } = fixture(t);
  const forbidden = join(options.runRoot, 'private.txt');
  writeFileSync(forbidden, 'not assigned');
  const preSend = await executeOpenCodeGoRole({ ...options, env: {}, fetch: () => assert.fail('missing credential must not send') });
  assert.equal(preSend.reason, 'OPENCODE_GO_CREDENTIAL_UNAVAILABLE');
  assert.deepEqual(preSend.artifact_paths, []);
  let requests = 0;
  const fetched = await executeOpenCodeGoRole({ ...options, fetch: async (_, request) => {
    requests += 1;
    if (requests === 1) return completion({ tool_calls: [call('read_assigned_text', { path: forbidden })] });
    assert.equal(JSON.parse(JSON.parse(request.body).messages.at(-1).content).error, 'OPENCODE_GO_READ_NOT_ASSIGNED');
    assert.ok(!request.body.includes('not assigned'));
    return completion({ content: '{}' });
  } });
  assert.equal(fetched.reason, 'OPENCODE_GO_ARTIFACT_INVALID');
  assert.equal(existsSync(output), false);
});

test('known 429 may retry the same request within the task budget, unknown outcomes may not', async t => {
  const { options } = fixture(t);
  let body;
  let sends = 0;
  const fetch = async (_, request) => {
    sends += 1;
    if (sends === 1) {
      body = request.body;
      return Response.json({ error: 'limited' }, { status: 429, headers: { 'retry-after': '0' } });
    }
    assert.equal(request.body, body);
    throw new DOMException('request timed out and carried ' + secret, 'TimeoutError');
  };
  const result = await executeOpenCodeGoRole({ ...options, fetch });
  assert.equal(result.status, 'outcome_unknown');
  assert.equal(result.request_index, 2);
  assert.equal(result.transport_failure, 'timeout');
  assert.equal(Object.hasOwn(result, 'transport_error_code'), false);
  const failurePath = result.artifact_paths.find(item => item.endsWith('2-response.json'));
  const failure = readFileSync(failurePath, 'utf8');
  assert.ok(!failure.includes(secret));
  assert.equal(JSON.parse(failure).transport_failure, 'timeout');
  assert.equal(sends, 2);
  assert.deepEqual(await executeOpenCodeGoRole({ ...options, fetch: () => assert.fail('unknown result must not resend') }), result);
});

test('persists only allowlisted transport codes through nested fetch causes and restores them without resending', async t => {
  const { options, output } = fixture(t);
  const unrelatedCode = 'UNRECOGNIZED_TRANSPORT_CODE';
  const result = await executeOpenCodeGoRole({ ...options, fetch: async () => {
    const reset = Object.assign(new Error('nested private message ' + secret), { code: 'ECONNRESET' });
    const wrapped = Object.assign(new Error('private wrapper', { cause: reset }), { code: unrelatedCode });
    throw Object.assign(new TypeError('fetch failure ' + secret, { cause: wrapped }), { code: secret });
  } });
  assert.equal(result.status, 'outcome_unknown');
  assert.equal(result.transport_failure, 'transport_error');
  assert.equal(result.transport_error_code, 'ECONNRESET');
  assert.equal(existsSync(output), false);
  const failure = readFileSync(result.artifact_paths.find(path => path.endsWith('1-response.json')), 'utf8');
  assert.equal(JSON.parse(failure).transport_error_code, 'ECONNRESET');
  for (const privateValue of [secret, unrelatedCode, 'nested private message', 'private wrapper', 'fetch failure']) {
    assert.ok(!failure.includes(privateValue));
    assert.ok(!JSON.stringify(result).includes(privateValue));
  }
  assert.deepEqual(await executeOpenCodeGoRole({ ...options, fetch: () => assert.fail('unknown result must not resend') }), result);
});

for (const boundary of ['response_persisted', 'tool_result_persisted', 'submission_persisted', 'owned_output_written']) {
  test('resumes after ' + boundary + ' without replaying completed requests or tool reads', async t => {
    const { options, source, output } = fixture(t);
    let sends = 0;
    const fetch = async (_, request) => {
      sends += 1;
      if (sends === 1) return completion({ tool_calls: [call('read_assigned_text', { path: source })] });
      assert.equal(JSON.parse(JSON.parse(request.body).messages.at(-1).content).text, '{"value":42}');
      return completion({ tool_calls: [call('submit_owned_json', { json: artifact })] });
    };
    await assert.rejects(executeOpenCodeGoRole({ ...options, fetch, onCheckpoint: value => {
      if (value === boundary) throw new Error('synthetic interruption');
    } }), /synthetic interruption/);
    if (boundary !== 'response_persisted') writeFileSync(source, '{"changed":true}');
    const before = ['response_persisted', 'tool_result_persisted'].includes(boundary) ? 1 : 2;
    assert.equal(sends, before);
    const result = await executeOpenCodeGoRole({ ...options, fetch });
    assert.equal(result.status, 'observed');
    assert.equal(sends, 2);
    assert.equal(readFileSync(output, 'utf8'), artifact);
    assert.equal(lstatSync(output).nlink, 1);
  });
}

test('credentials echoed by the remote endpoint are omitted, with a durable reason to stop', async t => {
  const { options, output } = fixture(t);
  const result = await executeOpenCodeGoRole({ ...options, fetch: async () => completion({ content: JSON.stringify({ secret }) }) });
  assert.equal(result.reason, 'OPENCODE_GO_SENSITIVE_RESPONSE');
  assert.equal(existsSync(output), false);
  for (const file of result.artifact_paths) {
    const bytes = readFileSync(file, 'utf8');
    assert.ok(!bytes.includes(secret));
    assert.equal(JSON.parse(bytes).raw_body_base64, undefined);
  }
});

test('the complete assigned file is checked before sending a requested slice', async t => {
  const { options, source } = fixture(t);
  const escapedSecret = secret.replace(/^o/, '\\u006f');
  writeFileSync(source, '{"credential":"' + escapedSecret + '"}');
  let sends = 0;
  const result = await executeOpenCodeGoRole({ ...options, fetch: async (_, request) => {
    sends += 1;
    if (sends === 1) return completion({ tool_calls: [call('read_assigned_text', { path: source, offset: 19, limit: 4 })] });
    assert.deepEqual(JSON.parse(JSON.parse(request.body).messages.at(-1).content), { error: 'OPENCODE_GO_TOOL_CONTAINS_CREDENTIAL' });
    return completion({ content: artifact });
  } });
  assert.equal(result.status, 'observed');
  assert.equal(sends, 2);
  for (const path of result.artifact_paths) {
    const persisted = readFileSync(path, 'utf8');
    assert.ok(!persisted.includes(escapedSecret));
    assert.ok(!persisted.includes(secret));
  }
});

test('escaped credentials in a remote artifact are omitted before capture', async t => {
  const { options, output } = fixture(t);
  const escapedSecret = secret.replace(/^o/, '\\u006f');
  const result = await executeOpenCodeGoRole({ ...options, fetch: async () => completion({
    content: '{"value":"' + escapedSecret + '"}',
  }) });
  assert.equal(result.reason, 'OPENCODE_GO_SENSITIVE_RESPONSE');
  assert.equal(existsSync(output), false);
  const path = result.artifact_paths.find(item => item.endsWith('1-response.json'));
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).raw_body_base64, undefined);
});

test('only one send can start for a pending request and only its evidence can be archived', async t => {
  const { options } = fixture(t);
  const journal = join(options.runRoot, '.opencode-go', options.taskId);
  let finish;
  const active = executeOpenCodeGoRole({ ...options, fetch: () => new Promise(resolve => { finish = resolve; }) });
  writeFileSync(join(journal, 'unrelated.json'), JSON.stringify({ secret }));
  const pending = await executeOpenCodeGoRole({ ...options, fetch: () => assert.fail('concurrent dispatch must not send') });
  assert.equal(pending.status, 'outcome_unknown');
  assert.ok(!pending.artifact_paths.some(path => path.endsWith('unrelated.json')));
  finish(completion({ content: artifact }));
  const result = await active;
  assert.equal(result.status, 'observed');
  assert.ok(!result.artifact_paths.some(path => path.endsWith('unrelated.json')));
});

test('a rejected request uses the same finite HTTP budget and cannot be sent beyond it', async t => {
  const { options } = fixture(t);
  let sends = 0;
  const execute = () => executeOpenCodeGoRole({ ...options, maxRequests: 1, fetch: async () => {
    sends += 1;
    return Response.json({ error: 'limited' }, { status: 429, headers: { 'retry-after': '0' } });
  } });
  assert.equal((await execute()).reason, 'OPENCODE_GO_REQUEST_BUDGET_EXHAUSTED');
  assert.equal((await execute()).reason, 'OPENCODE_GO_REQUEST_BUDGET_EXHAUSTED');
  assert.equal(sends, 1);
});

test('recovery refuses an expanded file grant in the local journal', async t => {
  const { options, source } = fixture(t);
  const fetch = async () => completion({ tool_calls: [call('read_assigned_text', { path: source })] });
  await assert.rejects(executeOpenCodeGoRole({ ...options, fetch, onCheckpoint: () => { throw new Error('interruption'); } }), /interruption/);
  const path = join(options.runRoot, '.opencode-go', options.taskId, 'binding.json');
  const binding = JSON.parse(readFileSync(path, 'utf8'));
  binding.files[0].path = join(options.runRoot, 'different.json');
  writeFileSync(path, JSON.stringify(binding));
  await assert.rejects(executeOpenCodeGoRole({ ...options, fetch: () => assert.fail('changed grant must not send') }), { code: 'OPENCODE_GO_JOURNAL_CONFLICT' });
});

test('blocks Results and Translation when their required tools are unavailable', async t => {
  const { options } = fixture(t);
  for (const [role, reason] of [['results', 'OPENCODE_GO_RESULTS_VISUAL_TOOLS_UNAVAILABLE'], ['translation', 'OPENCODE_GO_TRANSLATION_CHECKPOINT_TOOL_UNAVAILABLE']]) {
    const result = await executeOpenCodeGoRole({ ...options, role, fetch: () => assert.fail('unsupported role must not send') });
    assert.equal(result.reason, reason);
  }
});

test('sends the selected model’s effort only when adjustable and recovers a request whose effort was absent', async t => {
  for (const [model, efforts, effort] of [['mimo-v2.6-flash', [], undefined], ['gemini-4-argon', ['low', 'medium', 'high'], 'medium']]) {
    const { options } = fixture(t);
    options.route = { model, ...(effort === undefined ? {} : { reasoning_effort: effort }), external_api: {
      provider: 'opencode-go', credential_env: 'OPENCODE_GO_TEST_KEY', capabilities: { efforts, reasoning_supported: true },
    } };
    const expected = { content: artifact };
    await assert.rejects(executeOpenCodeGoRole({ ...options, fetch: async (_, request) => {
      const body = JSON.parse(request.body);
      assert.equal(body.model, model);
      assert.equal(body.reasoning_effort, effort);
      assert.equal(Object.hasOwn(body, 'reasoning_effort'), effort !== undefined);
      assert.equal(Object.hasOwn(body, 'thinking'), false);
      return completion(expected);
    }, onCheckpoint: stage => { if (stage === 'response_persisted') throw new Error('interrupted'); } }), /interrupted/);
    const result = await executeOpenCodeGoRole({ ...options, env: {}, fetch: () => assert.fail('the original receipt is already persisted') });
    assert.equal(result.status, 'observed');
    const receipt = JSON.parse(result.raw_result_text);
    assert.equal(Object.hasOwn(receipt, 'requested_effort'), effort !== undefined);
    assert.equal(receipt.requested_effort, effort);
  }
});

test('Translation resumes an interrupted native-and-progress commit and submits the completed view', async t => {
  const { options, output } = fixture(t);
  const instructionProfile = 'configured-reading-2.4';
  const section = { id: 'methods', heading: 'Methods', paragraphs: ['Text.'] };
  const translated = { id: 'methods', heading: '方法', paragraphs: ['正文。'] };
  const task = { task_id: 'zh-CN', source_view_path: 'translation/source.json', progress_path: 'translation/progress.json',
    translation_context_path: 'translation/context.json', native_path: 'native/role.json' };
  const { instructionPayload } = prepareTranslationInputs({ artifactRoot: options.runRoot, task,
    runId: 'run', instructionProfile, payload: { source_view: { sections: [section] }, language: 'zh-CN' } });
  options.role = 'translation';
  options.translationBinding = { runId: 'run', taskId: task.task_id, instructionProfile, sourceViewRef: instructionPayload.source_view_ref,
    contextRef: instructionPayload.translation_context_ref, progressPath: instructionPayload.progress_path };
  options.readPaths = [instructionPayload.source_view_ref, instructionPayload.translation_context_ref];
  let sends = 0;
  const fetch = async (_, request) => {
    sends += 1;
    const body = JSON.parse(request.body);
    if (sends === 1) {
      assert.ok(body.tools.some(tool => tool.function.name === 'checkpoint_translation'));
      return completion({ tool_calls: [call('read_assigned_text', { path: instructionPayload.source_view_ref.path })] });
    }
    if (sends === 2) {
      assert.equal(JSON.parse(JSON.parse(body.messages.at(-1).content).text).sections[0].heading, 'Methods');
      return completion({ tool_calls: [call('checkpoint_translation', { json: JSON.stringify({ sections: [translated] }) })] });
    }
    assert.deepEqual(JSON.parse(body.messages.at(-1).content).remaining_sections, []);
    return completion({ tool_calls: [call('submit_owned_json', { json: '{"language":"zh-CN"}' })] });
  };
  await assert.rejects(executeOpenCodeGoRole({ ...options, fetch,
    onCheckpoint: stage => { if (stage === 'translation_native_written') throw new Error('interrupted'); },
  }), /interrupted/);
  assert.equal(sends, 2);
  const result = await executeOpenCodeGoRole({ ...options, fetch });
  assert.equal(result.status, 'observed');
  assert.equal(sends, 3);
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), { sections: [translated], language: 'zh-CN' });
  assert.ok(result.artifact_paths.some(path => path.endsWith('translation-2-0-done.json')));
  assert.ok(result.artifact_paths.some(path => path.endsWith('translation-final-done.json')));
  validateHostReceiptEvidence(result, { strict: true });
  assert.deepEqual(await executeOpenCodeGoRole({ ...options, env: {}, fetch: () => assert.fail('already observed') }), result);
});

const python = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import sys, fitz; print(sys.executable)'],
  { encoding: 'utf8' });

test('Results sends the rendered image through the multimodal request, registers resources and returns the bound manifest', {
  skip: python.status !== 0 && 'synthetic PDF requires Python and fitz',
}, async t => {
  const { options, output } = fixture(t);
  const pdf = join(options.runRoot, 'paper.pdf');
  const created = spawnSync(python.stdout.trim(), ['-c',
    'import fitz,sys; d=fitz.open(); p=d.new_page(); p.insert_text((20,40),"Synthetic results"); d.save(sys.argv[1])', pdf]);
  assert.equal(created.status, 0);
  const source = readFileSync(pdf);
  options.role = 'results';
  options.maxRequests = 4;
  options.route.external_api.capabilities = { efforts: ['high', 'max'], reasoning_supported: true, image_input: true };
  options.resultsAssignment = { python: python.stdout.trim(), figures_dir: 'Figures/test-1/',
    sources: [{ id: 'primary', path: pdf, sha256: hash(source), byte_length: source.length }],
    native_manifest_path: join(options.runRoot, 'native', 'results-manifest.json'),
    owned_manifest_path: join(options.runRoot, 'owned', 'results-manifest.json'),
    resources_root: join(options.runRoot, 'resources') };
  const locator = { source_id: 'primary', page: 1, rect: [0, 0, 200, 100] };
  let requests = 0;
  const result = await executeOpenCodeGoRole({ ...options, fetch: async (_, request) => {
    requests += 1;
    const body = JSON.parse(request.body);
    if (requests === 1) return completion({ tool_calls: [call('inspect_assigned_visual', locator)] });
    if (requests === 2) {
      const { content } = body.messages.at(-1);
      const visual = content.find(part => part.type === 'image_url').image_url.url;
      assert.match(visual, /^data:image\/png;base64,/);
      assert.equal(hash(Buffer.from(visual.split(',')[1], 'base64')), JSON.parse(body.messages.at(-2).content).sha256);
      return completion({ tool_calls: [call('produce_results_resources', { ...locator, id: 'result-1', filename: 'result-1.png' })] });
    }
    if (requests === 3) return completion({ tool_calls: [call('finalize_results_resources', {})] });
    return completion({ tool_calls: [call('submit_owned_json', { json: body.messages.at(-1).content })] });
  } });
  assert.equal(requests, 4);
  assert.equal(result.status, 'observed', JSON.stringify(result));
  const submitted = JSON.parse(readFileSync(output, 'utf8'));
  const manifest = readFileSync(options.resultsAssignment.native_manifest_path);
  assert.equal(submitted.resource_manifest.sha256, hash(manifest));
  assert.equal(JSON.parse(manifest).resources.length, 1);
  assert.ok(result.artifact_paths.some(path => /results-tools[\\/]resource-/.test(path)));
  const blocked = await executeOpenCodeGoRole({ ...options,
    route: { ...options.route, external_api: { ...options.route.external_api, capabilities: { ...options.route.external_api.capabilities, image_input: false } } },
    fetch: () => assert.fail('model cannot accept the Results image'),
  });
  assert.equal(blocked.reason, 'OPENCODE_GO_RESULTS_MODEL_IMAGE_INPUT_UNAVAILABLE');
  let sent = 0;
  const rejectedOptions = { ...options, taskId: 'reject-visual', outputPath: join(options.runRoot, 'native', 'rejected.json'), fetch: async () => {
    sent += 1;
    if (sent === 1) return completion({ tool_calls: [call('inspect_assigned_visual', locator)] });
    return Response.json({ error: { message: 'This route does not support image input' } }, { status: 400 });
  } };
  for (const checked of [await executeOpenCodeGoRole(rejectedOptions), await executeOpenCodeGoRole(rejectedOptions)]) {
    assert.equal(checked.reason, 'OPENCODE_GO_RESULTS_ROUTE_REJECTED_IMAGE');
    assert.equal(checked.http_status, 400);
    assert.ok(checked.artifact_paths.some(path => path.endsWith('2-response.json')));
  }
  assert.equal(sent, 2);
});
