import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { storeCandidateRendering } from '../../scripts/v3/reading-candidate-rendering.mjs';
import { configuredMineruConfiguration, createConfiguredMineruPort, materializeConfiguredReadingCandidate, prepareConfiguredReading } from '../../scripts/v3/configured-reading.mjs';
import { registerEvalParserOutput, registerEvalPreviewOutput, registeredEvalOutputs } from '../../scripts/v3/reading-eval-outputs.mjs';
import { fingerprintReadingFirst, snapshotReadingFirstRuntime } from '../../scripts/v3/reading-first-runtime.mjs';
import { reviewedReadingFirstFixture } from './helpers/reading-first-publication-source-fixtures.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = bytes => 'sha256:' + hash(bytes);
const execute = promisify(execFile);

async function fixture(t) {
  const repoRoot = await realpath(await mkdtemp(join(tmpdir(), 'apa-eval-outputs-')));
  t.after(() => rm(repoRoot, { recursive: true, force: true }));
  const runId = 'output-check';
  const tree = join(repoRoot, 'Eval', 'apa-v3');
  const runRoot = join(tree, 'runs', runId);
  const candidateRoot = join(tree, 'reading', runId);
  const parseRoot = join(tree, 'parse', runId);
  const paths = { runRoot, parseRoot, candidateRoot };
  await mkdir(runRoot, { recursive: true });
  const source = { id: 'paper', path: join(repoRoot, 'Clippings', 'synthetic.pdf'), sha256: digest('fixture'), byte_length: 7 };
  await putFile(repoRoot, 'Clippings/synthetic.pdf', 'fixture');
  const setup = { paths, knowledge_registry: { vault_root: repoRoot }, eval_retention: { profile: 'reading-eval-retention-1.0', mode: 'preview' } };
  const runControl = { run_id: runId, reading_first_binding: { configured_setup: setup, authorization_id: 'fixture-approved' } };
  const controller = { prepared: { runControl, scientificInput: { sources: [source] } } };
  const checkpoint = { state: { status: 'reading_complete', candidateInventories: [] } };
  return { repoRoot, runRoot, runId, setup, paths, source, controller, checkpoint };
}

async function putFile(root, path, content) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
  return { path, sha256: digest(content), byte_length: Buffer.byteLength(content) };
}

async function previewOutput(f, revision = 1) {
  const outputRoot = f.paths.candidateRoot + (revision === 1 ? '' : '-r' + revision);
  const rows = await Promise.all([
    putFile(outputRoot, 'Wiki/reviewed.md', 'accepted preview'),
    putFile(outputRoot, 'Figures/copy.png', 'temporary copied image'),
    putFile(outputRoot, 'Clippings/source.pdf', 'bound primary document'),
  ]);
  const inventory = rows.map(row => ({ ...row, sha256: row.sha256.slice(7) }));
  const rendering_ref = storeCandidateRendering(f.runRoot, { targetRegistry: [], revision });
  const content_ref = storeCandidateRendering(f.runRoot, { notes: [], revision });
  const preview = { outputRoot, inventory, revision, rendering_ref, content_ref, presentation_fingerprint: content_ref.sha256 };
  f.checkpoint.state.candidateInventories.push(preview);
  return preview;
}

async function parserOutput(f, sourceId = null, source = f.source) {
  const output = sourceId === null ? f.paths.parseRoot : join(f.paths.parseRoot, sourceId);
  const output_inventory = await Promise.all([
    putFile(output, 'content_list.json', JSON.stringify([{ img_path: 'images/linked.png' }])),
    putFile(output, 'middle_json.json', JSON.stringify({ original: 'images/middle.png' })),
    putFile(output, 'images/linked.png', 'figure read by reviewer'),
    putFile(output, 'images/middle.png', 'figure listed on a source page'),
    putFile(output, 'images/controller.png', 'figure supplied to a role'),
    putFile(output, 'images/science.png', 'figure cited by an accepted role'),
    putFile(output, 'images/unlinked.png', 'unreferenced generated image'),
    putFile(output, 'images/copy.pdf', 'protected document'),
  ]);
  f.controller.payloads = { results: { evidence: join(output, 'images', 'controller.png') } };
  f.controller.entries = { evidence: { content_base64: Buffer.from(JSON.stringify({
    evidence: join(output, 'images', 'science.png'),
  })).toString('base64') } };
  const packet = { run_id: f.runId, user_approval_id: 'fixture-approved', source, allowed_output_root: output,
    backend: { identity: 'current-mineru', version: '4.0.12' } };
  const observed = { run_id: f.runId, parser_version: '4.0.12', output_path: output, port: 'current-mineru', output_inventory };
  return { packet, observed, sourceId };
}

test('a completed preview needs both producer registration and independent stored rendering', async t => {
  const f = await fixture(t);
  const preview = await previewOutput(f);
  const older = await previewOutput(f, 2);
  assert.equal((await registerEvalPreviewOutput({ ...f, ...preview })).status, 'registered');
  assert.equal((await registerEvalPreviewOutput({ ...f, ...preview })).status, 'registered');
  await putFile(preview.outputRoot, 'Wiki/manual.md', 'user-owned text');
  const protectedPath = join(preview.outputRoot, 'Figures', 'copy.png');
  const output = await registeredEvalOutputs({ ...f, protectedPaths: [protectedPath] });
  assert.deepEqual(output.files, [{ path: join(preview.outputRoot, 'Wiki', 'reviewed.md'), kind: 'preview',
    sha256: digest('accepted preview'), byte_length: 16 }]);
  assert.ok(output.retained.some(row => row.path === older.outputRoot && row.reason === 'preview-registration-unverified'));
  assert.ok(output.retained.some(row => row.path === protectedPath && row.reason === 'consumer-reference'));
  assert.ok(output.retained.some(row => row.reason === 'source-document'));
  assert.equal(await readFile(join(preview.outputRoot, 'Wiki', 'manual.md'), 'utf8'), 'user-owned text');
  await writeFile(join(f.runRoot, preview.content_ref.path), 'invalid rendering bytes');
  const changed = await registeredEvalOutputs(f);
  assert.deepEqual(changed.files, []);
  assert.ok(changed.retained.some(row => row.reason === 'reviewed-rendering-unavailable'));
});

test('preview drift, hard links and writes outside the assigned root preserve originals', async t => {
  const f = await fixture(t);
  const preview = await previewOutput(f);
  const { outputRoot, inventory } = preview;
  assert.equal((await registerEvalPreviewOutput({ ...f, ...preview, outputRoot: f.paths.parseRoot })).status, 'excluded');
  assert.equal((await registerEvalPreviewOutput({ ...f, ...preview, inventory: [...inventory, { ...inventory[0], path: '../moved.md' }] })).status, 'retained');
  assert.equal((await registerEvalPreviewOutput({ ...f, ...preview })).status, 'registered');
  const changedFile = join(outputRoot, 'Wiki', 'reviewed.md');
  await link(changedFile, join(f.repoRoot, 'alias.md'));
  assert.ok((await registeredEvalOutputs(f)).retained.some(row => row.path === changedFile && row.reason === 'preview-inventory-drift'));
  assert.deepEqual((await registeredEvalOutputs(f)).files, []);
  assert.equal(await readFile(changedFile, 'utf8'), 'accepted preview');
  delete f.setup.eval_retention;
  assert.deepEqual(await registeredEvalOutputs(f), { files: [], retained: [] });
});

test('the configured candidate renderer records its completed production before a preview is eligible', async t => {
  const f = await fixture(t);
  const choice = { mode: 'follow-main' };
  const runtimeHome = join(f.repoRoot, 'fixture-mineru');
  const binary = process.platform === 'win32' ? 'venv/Scripts/python.exe' : 'venv/bin/python';
  await putFile(runtimeHome, binary, 'local fixture dependency');
  await putFile(runtimeHome, 'config.yaml', 'local fixture configuration');
  await putFile(f.repoRoot, 'config/apa.local.json', JSON.stringify({
    schema_version: 'apa-local-config-1.0',
    models: { science: choice, roles: Object.fromEntries(['english-writer', 'chinese-writer', 'translation', 'reading-editor', 'independent-verifier'].map(role => [role, choice])) },
    paths: { runs: 'Eval/apa-v3/runs', parse: 'Eval/apa-v3/parse', candidates: 'Eval/apa-v3/reading' },
    parser: { runtime_home: runtimeHome }, reading: { presentation_mode: 'reading-editor' },
    writing_skills: Object.fromEntries(['nature-writing', 'nature-polishing', 'nature-shared', 'humanizer', 'humanizer-zh', 'stss'].map(name => [name, { enabled: false }])),
  }));
  let prepared;
  const reviewed = await reviewedReadingFirstFixture(t, { artifactRoot: f.runRoot, clippingsRoot: join(f.repoRoot, 'Clippings'),
    runId: f.runId, instructionProfile: 'configured-reading-2.4', instructionFiles: true, completeReview: false,
    controlOptions: { maxCalls: 8 }, createRunControl: options => {
      prepared = prepareConfiguredReading({ ...options, repoRoot: f.repoRoot, maxTotalCalls: 20 });
      return prepared.runControl;
    } });
  const resources = reviewed.resources.map(row => row.source_path === reviewed.source.path
    ? { ...row, path: prepared.runControl.reading_first_binding.configured_setup.source_locations[0].vault_path } : row);
  const output = await materializeConfiguredReadingCandidate({ prepared, controller: reviewed.controller,
    handoff: reviewed.handoff, resources });
  assert.equal(output.eval_output_registration.status, 'registered');
  const controller = { prepared };
  let checkpoint = snapshotReadingFirstRuntime(reviewed.controller);
  assert.deepEqual((await registeredEvalOutputs({ ...f, controller, checkpoint })).files, []);
  await reviewed.complete(reviewed.reviewRequest, reviewed.review);
  checkpoint = snapshotReadingFirstRuntime(reviewed.controller);
  const { files } = await registeredEvalOutputs({ ...f, controller, checkpoint });
  assert.equal(files.filter(row => row.kind === 'preview').length, output.exported.inventory.length);
});

test('parser receipts protect both source projections, referenced images and unknown producer output', async t => {
  const f = await fixture(t);
  const parsed = await parserOutput(f);
  const directory = parsed.observed.output_path;
  assert.equal((await registerEvalParserOutput({ ...f, ...parsed })).status, 'registered');
  await putFile(directory, 'images/undocumented.png', 'present outside receipt');
  const output = await registeredEvalOutputs(f);
  const expected = join(directory, 'images', 'unlinked.png');
  assert.deepEqual(output.files, [{ path: expected, kind: 'parse', sha256: digest('unreferenced generated image'), byte_length: 28 }]);
  for (const name of ['linked.png', 'middle.png', 'controller.png', 'science.png']) {
    assert.ok(output.retained.some(row => row.path === join(directory, 'images', name) && row.reason === 'parser-locator-reference'));
  }
  assert.ok(output.retained.some(row => row.path === join(directory, 'content_list.json') && row.reason === 'parser-evidence'));
  await writeFile(join(directory, 'middle_json.json'), '{}');
  const changed = await registeredEvalOutputs(f);
  assert.ok(changed.retained.some(row => row.path === expected && row.reason === 'parser-reference-scope-unverified'));
  assert.deepEqual(changed.files, []);
});

test('OpenCode-style source scopes cannot reclaim until all parser receipts match the scientific inputs', async t => {
  const f = await fixture(t);
  const supplement = { ...f.source, id: 'supplement-1', path: join(f.repoRoot, 'Clippings', 'other.pdf') };
  f.controller.prepared.scientificInput.sources.push(supplement);
  const main = await parserOutput(f, f.source.id);
  assert.equal((await registerEvalParserOutput({ ...f, ...main })).status, 'registered');
  assert.deepEqual((await registeredEvalOutputs(f)).files, []);
  const extra = await parserOutput(f, supplement.id, supplement);
  assert.equal((await registerEvalParserOutput({ ...f, ...extra })).status, 'registered');
  const output = await registeredEvalOutputs(f);
  assert.equal(output.files.length, 2);
  assert.ok(output.files.every(row => row.path.endsWith('unlinked.png')));
  supplement.sha256 = digest('other input');
  const mismatched = await registeredEvalOutputs(f);
  assert.deepEqual(mismatched.files, []);
  assert.ok(mismatched.retained.some(row => row.reason === 'parser-source-scope-unverified'));
});

test('configured parser port registers trusted outputs before returning, without starting a real parser', async t => {
  const f = await fixture(t);
  const prepared = { ...f.controller.prepared, paths: f.paths, parserOptions: {
    runtimeHome: join(f.repoRoot, 'fixture-runtime'), python: join(f.repoRoot, 'fixture-python'), configPath: join(f.repoRoot, 'fixture-config'),
  } };
  const configuration = configuredMineruConfiguration(prepared);
  const port = createConfiguredMineruPort({ prepared, repoRoot: f.repoRoot, dependencies: {
    checkMineruRuntime: async () => ({ ok: true, version: '4.0.12', configVersion: 'fixture' }),
    runMineru: async ({ outputPath }) => {
      await putFile(outputPath, 'content_list.json', '[]');
      await putFile(outputPath, 'middle_json.json', '{}');
      await putFile(outputPath, 'images/stale.png', 'synthetic output');
      return '4.0.12';
    },
  } });
  const observed = await port.run({
    run_id: f.runId, user_approval_id: 'fixture-approved', intended_evidence_tier: 'local_dispatch',
    source: { path: f.source.path, sha256: f.source.sha256, byte_length: f.source.byte_length },
    instruction_fingerprint: digest('synthetic instructions'),
    configuration_fingerprint: fingerprintReadingFirst(configuration), allowed_output_root: f.paths.parseRoot,
    backend: { identity: 'current-mineru', version: '4.0.12', runtime_configuration_version: 'fixture', configuration },
    endpoint: { value: null, egress: 'denied', retention: 'local_only' },
    host_action_scope: { action: 'run_current_mineru', permitted_result_fields: ['parser_version', 'output_inventory'] },
    expected_resource_fields: ['elapsed_ms'], requested_model: null, observed_model: 'unknown',
    estimate: { value: 1, unit: 'runs' }, approved_budget_cap: { value: 1, unit: 'runs' }, retry_allowance: 0,
  });
  assert.equal(observed.eval_output_registration.status, 'registered');
  assert.deepEqual((await registeredEvalOutputs(f)).files.map(row => row.path), [join(f.paths.parseRoot, 'images', 'stale.png')]);
});

test('OpenCode parse worker persists separate producer evidence for the paper and supplement', async t => {
  const f = await fixture(t);
  const supplement = { ...f.source, id: 'supplement-1', path: join(f.repoRoot, 'Clippings', 'other.pdf') };
  await putFile(f.repoRoot, 'Clippings/other.pdf', 'fixture');
  f.controller.prepared.scientificInput.sources.push(supplement);
  const codePath = name => new URL('../../scripts/' + name, import.meta.url).href;
  for (const name of ['v3/reading-eval-policy.mjs', 'v3/reading-eval-outputs.mjs', 'v3/reading-first-runtime.mjs']) {
    await putFile(f.repoRoot, 'scripts/' + name, 'export * from ' + JSON.stringify(codePath(name)));
  }
  await putFile(f.repoRoot, 'scripts/lib/mineru-runtime.mjs',
    'export async function checkMineruRuntime(){return {ok:true,version:"synthetic",configVersion:"synthetic"}}');
  await putFile(f.repoRoot, 'scripts/v3/phase21-runner.mjs', `
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
export function createCurrentMineruBaselinePort() {
  return { async run(packet) {
    const output_path = packet.allowed_output_root;
    const rows = [
      ['content_list.json', JSON.stringify([{type:'text', text:'The groups were compared with the measurements from these records.'}])],
      ['middle_json.json', '{}'],
      ['images/orphan.png', 'synthetic orphan'],
    ];
    const output_inventory = [];
    for (const [path, content] of rows) {
      const absolute = join(output_path, path);
      await mkdir(dirname(absolute), { recursive: true });
      await writeFile(absolute, content, { flag: 'wx' });
      output_inventory.push({ path, byte_length: Buffer.byteLength(content), sha256: 'sha256:' + createHash('sha256').update(content).digest('hex') });
    }
    return { run_id: packet.run_id, port: 'current-mineru', parser_version: 'synthetic', output_path, output_inventory };
  }};
}
`);
  const job = join(f.repoRoot, '.tmp', 'opencode-apa-prepare', f.runId);
  await putFile(job, 'request.json', JSON.stringify({
    sources: [f.source, supplement], parseRoot: f.paths.parseRoot, runRoot: f.runRoot,
    parser: {}, activation: 'fixture-open-code', authorizationId: 'fixture-approved', locations: [],
  }));
  const worker = fileURLToPath(new URL('../../scripts/opencode-apa-plugin/preparation-worker.mjs', import.meta.url));
  await execute(process.execPath, [worker, 'parse', f.repoRoot, f.runId], { cwd: f.repoRoot, windowsHide: true });
  const result = JSON.parse(await readFile(join(job, 'result.json'), 'utf8'));
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.eval_output_registrations.map(row => [row.source_id, row.status]),
    [['paper', 'registered'], ['supplement-1', 'registered']]);
  assert.deepEqual((await registeredEvalOutputs(f)).files.map(row => row.path),
    ['paper', 'supplement-1'].map(id => join(f.paths.parseRoot, id, 'images', 'orphan.png')));
});
