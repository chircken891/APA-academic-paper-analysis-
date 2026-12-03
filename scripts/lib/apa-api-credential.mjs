import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

export const APA_MANAGED_OPENCODE_GO = 'APA_MANAGED_OPENCODE_GO';

const validKey = value => typeof value === 'string' && /^oc_sk_[A-Za-z0-9_-]{16,}$/.test(value);
const fail = code => { throw Object.assign(new Error(code), { code }); };
const under = (root, path) => {
  const child = relative(root, path);
  return !isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep);
};

function storage({ repoRoot, localAppData = process.env.LOCALAPPDATA } = {}) {
  if (process.platform !== 'win32') fail('APA_API_CREDENTIAL_WINDOWS_REQUIRED');
  if (!isAbsolute(repoRoot ?? '') || !isAbsolute(localAppData ?? '')) fail('APA_API_CREDENTIAL_SCOPE_REQUIRED');
  const root = realpathSync(repoRoot);
  const account = realpathSync(localAppData);
  const scope = createHash('sha256').update('apa-opencode-go\0' + root.toLowerCase()).digest('hex');
  const path = join(account, 'APA', 'credentials', scope + '.dpapi');
  if (under(root, path)) fail('APA_API_CREDENTIAL_STORAGE_OUTSIDE_REPO_REQUIRED');
  return { root, path, scope };
}

function verifyDirectory({ root, path }) {
  const directory = dirname(path);
  const actual = realpathSync(directory);
  if (relative(actual, directory) || under(root, actual)) fail('APA_API_CREDENTIAL_STORAGE_OUTSIDE_REPO_REQUIRED');
}

function protect(operation, scope, bytes) {
  const command = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.Security',
    '$data = [Convert]::FromBase64String([Console]::In.ReadToEnd())',
    `$scope = [Text.Encoding]::UTF8.GetBytes('${scope}')`,
    `$result = [Security.Cryptography.ProtectedData]::${operation}($data, $scope, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    '[Console]::Out.Write([Convert]::ToBase64String($result))',
  ].join('\n');
  const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    input: Buffer.from(bytes).toString('base64'), encoding: 'ascii', windowsHide: true, timeout: 15000, maxBuffer: 32768,
  });
  if (result.error || result.status !== 0 || !/^[A-Za-z0-9+/]+=*$/.test(result.stdout ?? '')) fail('APA_API_CREDENTIAL_PROTECTION_FAILED');
  return Buffer.from(result.stdout, 'base64');
}

function readProtected(location) {
  try {
    verifyDirectory(location);
    if (relative(realpathSync(location.path), location.path)) fail('APA_API_CREDENTIAL_STORAGE_OUTSIDE_REPO_REQUIRED');
    return readFileSync(location.path);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function decrypt(location, bytes) {
  const value = protect('Unprotect', location.scope, bytes).toString('ascii');
  if (!validKey(value)) fail('APA_API_CREDENTIAL_PROTECTION_FAILED');
  return value;
}

export function inspectManagedOpenCodeGoCredential(options) {
  return { reference: APA_MANAGED_OPENCODE_GO, registered: readProtected(storage(options)) !== undefined };
}

export function resolveOpenCodeGoCredential({ reference, env = process.env, localAppData = env.LOCALAPPDATA, ...options } = {}) {
  if (reference !== APA_MANAGED_OPENCODE_GO) return env[reference];
  const location = storage({ ...options, localAppData });
  const bytes = readProtected(location);
  return bytes === undefined ? undefined : decrypt(location, bytes);
}

export function storeManagedOpenCodeGoCredential({ key, replace = false, ...options } = {}) {
  if (!validKey(key) || key.length > 2048) fail('APA_API_CREDENTIAL_KEY_INVALID');
  const location = storage(options);
  const prior = readProtected(location);
  if (prior !== undefined) {
    if (decrypt(location, prior) === key) return { reference: APA_MANAGED_OPENCODE_GO, registered: true, changed: false };
    if (!replace) fail('APA_API_CREDENTIAL_ALREADY_REGISTERED');
  }
  mkdirSync(dirname(location.path), { recursive: true });
  verifyDirectory(location);
  const staged = location.path + '.' + randomUUID() + '.tmp';
  writeFileSync(staged, protect('Protect', location.scope, Buffer.from(key, 'ascii')), { flag: 'wx' });
  try {
    if (prior !== undefined) renameSync(staged, location.path);
    else {
      try { linkSync(staged, location.path); }
      catch (error) { if (error.code === 'EEXIST') fail('APA_API_CREDENTIAL_ALREADY_REGISTERED'); throw error; }
    }
  } finally {
    try { unlinkSync(staged); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { reference: APA_MANAGED_OPENCODE_GO, registered: true, changed: true };
}
