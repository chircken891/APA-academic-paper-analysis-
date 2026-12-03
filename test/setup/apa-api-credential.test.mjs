import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { APA_MANAGED_OPENCODE_GO, resolveOpenCodeGoCredential } from '../../scripts/lib/apa-api-credential.mjs';
import { executeOpenCodeGoRole } from '../../scripts/v3/opencode-go-executor.mjs';

const cli = fileURLToPath(new URL('../../scripts/setup/apa-api-credential-cli.mjs', import.meta.url));
const synthetic = id => 'oc_' + 'sk_' + id.repeat(24);

test('the legacy explicit environment reference stays available', () => {
  const value = synthetic('a');
  assert.equal(resolveOpenCodeGoCredential({ reference: 'LEGACY_KEY', env: { LEGACY_KEY: value } }), value);
});

test('Windows stores a user-protected credential by repository and passes only the reference to a role', { skip: process.platform !== 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'apa-credential-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const localAppData = join(root, 'local-app-data');
  const repoRoot = join(root, 'vault');
  const secondRepo = join(root, 'other-vault');
  for (const directory of [localAppData, repoRoot, secondRepo]) mkdirSync(directory);
  const key = synthetic('a');
  const env = { ...process.env, LOCALAPPDATA: localAppData, [APA_MANAGED_OPENCODE_GO]: synthetic('b') };
  const invoke = (command, options = [], input, repo = repoRoot) => spawnSync(process.execPath, [cli, command, '--repo-root', repo, ...options], { input, env, encoding: 'utf8', windowsHide: true });
  assert.equal(JSON.parse(invoke('inspect').stdout).registered, false);
  assert.equal(invoke('store', [key]).stderr.trim(), 'APA_API_CREDENTIAL_USAGE');
  assert.equal(invoke('store', [], 'invalid-secret').stderr.trim(), 'APA_API_CREDENTIAL_KEY_INVALID');
  const registered = invoke('store', [], key + '\n');
  assert.equal(registered.status, 0, registered.stderr);
  assert.deepEqual(JSON.parse(registered.stdout), { reference: APA_MANAGED_OPENCODE_GO, registered: true, changed: true });
  assert.equal(JSON.parse(invoke('inspect', [], undefined, secondRepo).stdout).registered, false);
  assert.equal(JSON.parse(invoke('store', [], key).stdout).changed, false);
  assert.equal(invoke('store', [], synthetic('c')).stderr.trim(), 'APA_API_CREDENTIAL_ALREADY_REGISTERED');
  const secureDirectory = join(localAppData, 'APA', 'credentials');
  const [name, ...others] = readdirSync(secureDirectory);
  assert.equal(others.length, 0);
  assert.ok(name.endsWith('.dpapi'));
  assert.ok(!readFileSync(join(secureDirectory, name)).includes(key));
  assert.deepEqual(readdirSync(repoRoot), []);

  const runRoot = join(repoRoot, 'run');
  const instruction = Buffer.from('Return the number 42.');
  const instructionPath = join(runRoot, 'instruction.txt');
  mkdirSync(dirname(instructionPath), { recursive: true });
  writeFileSync(instructionPath, instruction);
  const result = await executeOpenCodeGoRole({
    env, repoRoot, runRoot, taskId: 'credential-test', role: 'interpretation',
    route: { model: 'deepseek-v4.1-flash', reasoning_effort: 'high',
      external_api: { provider: 'opencode-go', credential_env: APA_MANAGED_OPENCODE_GO } },
    instruction: { path: instructionPath, sha256: createHash('sha256').update(instruction).digest('hex'), byte_length: instruction.length },
    outputPath: join(runRoot, 'native.json'),
    fetch: async (_, request) => {
      assert.equal(request.headers.authorization, 'Bearer ' + key);
      assert.ok(!request.body.includes(key));
      return Response.json({ id: 'synthetic-credential-test', model: 'deepseek-v4.1-flash',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '{"value":42}' } }] });
    },
  });
  assert.equal(result.status, 'observed');
  for (const path of result.artifact_paths) assert.ok(!readFileSync(path).includes(key));
  const updated = invoke('store', ['--replace'], synthetic('c'));
  assert.equal(updated.status, 0, updated.stderr);
  assert.equal(resolveOpenCodeGoCredential({ reference: APA_MANAGED_OPENCODE_GO, env, repoRoot }), synthetic('c'));
});
