import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executeOpenCodeGoRole } from '../../scripts/v3/opencode-go-executor.mjs';
import { executeOpenCodeGoResultsTool, normalizeOpenCodeGoResultsAssignment, validateOpenCodeGoResultsSubmission } from '../../scripts/v3/opencode-go-results.mjs';

const python = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import sys, fitz; print(sys.executable)'], { encoding: 'utf8' });
const fingerprint = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const options = { skip: python.status !== 0 && 'synthetic PDF fixture requires Python and fitz' };

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'apa-api-results-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, 'paper.pdf');
  const created = spawnSync(python.stdout.trim(), ['-c',
    'import fitz, sys; d=fitz.open(); p=d.new_page(width=100, height=100); p.draw_rect(fitz.Rect(20,20,40,40), fill=(1,0,0)); d.save(sys.argv[1])',
    source], { encoding: 'utf8' });
  assert.equal(created.status, 0, created.stderr);
  const bytes = readFileSync(source);
  const resourcesRoot = join(root, 'resources/results');
  const nativeManifest = join(root, 'native/results-resources.json');
  const journalRoot = join(root, '.opencode-go', 'task-123');
  const outputPath = join(root, 'native/results.json');
  const raw = {
    resources_root: resourcesRoot, native_manifest_path: nativeManifest, owned_manifest_path: join(root, 'science/results-resources.json'),
    sources: [{ id: 'paper', path: source, sha256: fingerprint(bytes), byte_length: bytes.length }],
    figures_dir: 'Figures/task-123/', python: python.stdout.trim(),
  };
  const assignment = normalizeOpenCodeGoResultsAssignment({ assignment: raw, runRoot: root, outputPath });
  const run = (name, args) => executeOpenCodeGoResultsTool({ assignment, journalRoot, runRoot: root, name, args });
  return { run, root, outputPath, source, resourcesRoot, nativeManifest, assignment, raw };
}

const crop = { source_id: 'paper', page: 1, rect: [10, 10, 60, 60] };
const production = { ...crop, id: 'fig-1', filename: 'fig-1.png' };

test('renders an actual assigned PDF image, owns its crop, and finalizes the original resource contract', options, t => {
  const f = fixture(t);
  const inspected = f.run('inspect_assigned_visual', crop);
  assert.match(inspected.image_data_url, /^data:image\/png;base64,/);
  const image = Buffer.from(inspected.image_data_url.split(',')[1], 'base64');
  assert.equal(image.readUInt32BE(16), 100);
  assert.equal(image.readUInt32BE(20), 100);
  assert.equal(fingerprint(image), inspected.sha256);
  assert.equal(existsSync(f.resourcesRoot), false);
  const { resource } = f.run('produce_results_resources', production);
  assert.deepEqual(readFileSync(resource.source_path), image);
  assert.deepEqual(f.run('produce_results_resources', production), { resource });
  const completed = f.run('finalize_results_resources', {});
  assert.deepEqual(f.run('finalize_results_resources', {}), completed);
  assert.deepEqual(JSON.parse(readFileSync(f.nativeManifest, 'utf8')).resources, [resource]);
  validateOpenCodeGoResultsSubmission({ assignment: f.assignment, output: completed });
  assert.throws(() => validateOpenCodeGoResultsSubmission({ assignment: f.assignment, output: { resource_manifest: { ...completed.resource_manifest, sha256: 'invalid' } } }),
    { code: 'OPENCODE_GO_RESULTS_MANIFEST_INVALID' });
  assert.throws(() => f.run('produce_results_resources', { ...production, id: 'fig-2', filename: 'fig-2.png' }), { code: 'OPENCODE_GO_RESULTS_MANIFEST_FINALIZED' });
});

test('rejects source drift, path and locator escapes, and leaves foreign bytes intact', options, t => {
  const f = fixture(t);
  assert.throws(() => f.run('inspect_assigned_visual', { ...crop, source_id: 'foreign' }), { code: 'OPENCODE_GO_RESULTS_SOURCE_NOT_ASSIGNED' });
  assert.throws(() => f.run('produce_results_resources', { ...production, filename: '../asset.png' }), { code: 'OPENCODE_GO_RESULTS_FILENAME_INVALID' });
  assert.throws(() => f.run('inspect_assigned_visual', { ...crop, page: 2 }), { code: 'OPENCODE_GO_RESULTS_EXTRACTION_FAILED' });
  assert.throws(() => f.run('inspect_assigned_visual', { ...crop, rect: [0, 0, 110, 110] }), { code: 'OPENCODE_GO_RESULTS_EXTRACTION_FAILED' });
  mkdirSync(f.resourcesRoot, { recursive: true });
  const existing = join(f.resourcesRoot, production.filename);
  writeFileSync(existing, 'previous bytes');
  assert.throws(() => f.run('produce_results_resources', production), { code: 'OPENCODE_GO_RESULTS_OUTPUT_CONFLICT' });
  assert.equal(readFileSync(existing, 'utf8'), 'previous bytes');
  writeFileSync(f.source, Buffer.concat([readFileSync(f.source), Buffer.from('\n% changed\n')]));
  assert.throws(() => f.run('inspect_assigned_visual', crop), { code: 'OPENCODE_GO_RESULTS_SOURCE_CHANGED' });
});

test('refuses manifest paths in the resources or journal directory', options, t => {
  const f = fixture(t);
  for (const nativeManifest of [join(f.resourcesRoot, 'invalid.json'), join(f.root, '.opencode-go', 'invalid.json')]) {
    assert.throws(() => normalizeOpenCodeGoResultsAssignment({ assignment: { ...f.raw, native_manifest_path: nativeManifest },
      runRoot: f.root, outputPath: f.outputPath }), { code: 'OPENCODE_GO_RESULTS_ASSIGNMENT_INVALID' });
  }
});

test('reads assigned DOCX embedded media and preserves its parent source and locator', options, t => {
  const f = fixture(t);
  const supplement = join(f.root, 'supplement.docx');
  const data = f.run('inspect_assigned_visual', crop).image_data_url.split(',')[1];
  const created = spawnSync(python.stdout.trim(), ['-c',
    'import base64, sys, zipfile; z=zipfile.ZipFile(sys.argv[1], "w"); z.writestr("word/media/synthetic.png", base64.b64decode(sys.stdin.read())); z.close()',
    supplement], { encoding: 'utf8', input: data });
  assert.equal(created.status, 0, created.stderr);
  const bytes = readFileSync(supplement);
  const source = { id: 'supplement', path: supplement, sha256: fingerprint(bytes), byte_length: bytes.length };
  const assignment = normalizeOpenCodeGoResultsAssignment({ assignment: { ...f.raw, sources: [...f.raw.sources, source] }, runRoot: f.root, outputPath: f.outputPath });
  const run = (name, args) => executeOpenCodeGoResultsTool({ assignment, journalRoot: join(f.root, '.opencode-go', 'docx-123'), runRoot: f.root, name, args });
  const locator = { source_id: 'supplement', media: 'word/media/synthetic.png', figure: 'S1', paragraph: 3 };
  const inspected = run('inspect_assigned_visual', locator);
  assert.equal(inspected.image_data_url.split(',')[1], data);
  const output = run('produce_results_resources', { ...locator, id: 'fig-s1', filename: 'fig-s1.png' });
  assert.deepEqual(output.resource.locator, { kind: 'docx-figure', figure: 'S1', paragraph: 3 });
  assert.equal(output.resource.parent.sha256, source.sha256);
  const result = run('finalize_results_resources', {});
  validateOpenCodeGoResultsSubmission({ assignment, output: result });
});

test('Results carries actual image blocks into the next OpenCode Go HTTP request', options, async t => {
  const f = fixture(t);
  const instructionPath = join(f.root, 'results-instruction.md'), instructionBytes = Buffer.from('Inspect and publish the assigned result.');
  writeFileSync(instructionPath, instructionBytes);
  const calls = [
    ['inspect_assigned_visual', crop],
    ['produce_results_resources', production],
    ['finalize_results_resources', {}],
  ];
  const requests = [];
  const optionsForTask = {
    runRoot: f.root, taskId: 'results-integration', role: 'results', resultsAssignment: f.assignment,
    outputPath: f.outputPath, maxRequests: 4, maxTokens: 4096, env: { APA_RESULTS_TEST_KEY: 'oc_sk_synthetic_results_key' },
    route: { model: 'deepseek-v4.1-flash', reasoning_effort: 'high', external_api: {
      provider: 'opencode-go', credential_env: 'APA_RESULTS_TEST_KEY', capabilities: { efforts: ['high', 'max'], reasoning_supported: true, image_input: true },
    } },
    instruction: { path: instructionPath, sha256: fingerprint(instructionBytes), byte_length: instructionBytes.length },
  };
  const reply = (name, args) => Response.json({ id: 'results-test-' + requests.length, model: optionsForTask.route.model,
    choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
      { id: 'call-' + requests.length, type: 'function', function: { name, arguments: JSON.stringify(args) } },
    ] } }] });
  const result = await executeOpenCodeGoRole({ ...optionsForTask, fetch: async (_, request) => {
    const body = JSON.parse(request.body);
    requests.push(body);
    const next = calls[requests.length - 1];
    if (next) return reply(...next);
    const manifest = JSON.parse(body.messages.at(-1).content);
    return reply('submit_owned_json', { json: JSON.stringify(manifest) });
  } });
  assert.equal(result.status, 'observed', JSON.stringify(result));
  assert.equal(requests.length, 4);
  const imageMsg = requests[1].messages.at(-1);
  assert.equal(imageMsg.role, 'user');
  assert.equal(JSON.parse(imageMsg.content[0].text).tool_call_id, 'call-1');
  assert.equal(imageMsg.content[1].type, 'image_url');
  assert.match(imageMsg.content[1].image_url.url, /^data:image\/png;base64,/);
  assert.ok(result.artifact_paths.some(path => path.includes('results-tools')));
  validateOpenCodeGoResultsSubmission({ assignment: f.assignment, output: JSON.parse(readFileSync(f.outputPath, 'utf8')) });

  const noVision = structuredClone(optionsForTask);
  noVision.route.external_api.capabilities.image_input = false;
  const blocked = await executeOpenCodeGoRole({ ...noVision, fetch: () => assert.fail('non-visual model sent a request') });
  assert.equal(blocked.reason, 'OPENCODE_GO_RESULTS_MODEL_IMAGE_INPUT_UNAVAILABLE');
});
