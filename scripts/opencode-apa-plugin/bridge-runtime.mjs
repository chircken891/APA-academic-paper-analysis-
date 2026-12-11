import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const readJson = async path => JSON.parse(await readFile(path, 'utf8'));
export const fail = (code, details) => {
  throw Object.assign(new Error(code), { code, ...(details ? { details } : {}) });
};
export function inside(root, path) {
  const suffix = relative(root, path);
  return !!suffix && !isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep);
}
const limit = 32 * 1024 * 1024;
const parseJson = text => { try { return JSON.parse(text); } catch { return undefined; } };

export function createNodeRunner(directory, selected) {
  if (selected !== undefined && (typeof selected !== 'string' || !isAbsolute(selected))) fail('APA_OPENCODE_NODE_PATH_INVALID');
  let verified;
  const getNodePath = () => (verified ??= (async () => {
    const { stdout } = await execFileAsync(selected ?? (process.platform === 'win32' ? 'node.exe' : 'node'), [
      '--eval', 'process.stdout.write(JSON.stringify({ version: process.versions.node, executable: process.execPath }))',
    ], { cwd: directory, windowsHide: true, timeout: 10000, maxBuffer: 4096 });
    const observed = parseJson(stdout);
    if (!/^24\.\d+\.\d+$/.test(observed?.version ?? '') || !isAbsolute(observed?.executable ?? '')) fail('APA_OPENCODE_NODE_24_REQUIRED');
    const path = await realpath(observed.executable);
    if (selected && path !== await realpath(selected)) fail('APA_OPENCODE_NODE_PATH_MISMATCH');
    return path;
  })().catch(error => {
    verified = undefined;
    if (error.code === 'ENOENT') fail('APA_OPENCODE_NODE_24_REQUIRED');
    throw error;
  }));

  async function runNode(argv, { input, cwd = directory, acceptPartial = false, acceptFailure = false, onProgress, signal } = {}) {
    const node = await getNodePath();
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    delete env.APA_READING_CLI_SNAPSHOT;
    const result = await new Promise((resolve, reject) => {
      const out = [], err = [];
      let length = 0, overflow = false;
      const process = spawn(node, argv, { cwd, env, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      const append = chunks => chunk => {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += bytes.length;
        if (length > limit) {
          overflow = true;
          process.kill();
        } else {
          chunks.push(bytes);
        }
      };
      process.stdout.on('data', append(out));
      process.stderr.on('data', append(err));
      if (onProgress) {
        let pending = '';
        process.stderr.setEncoding('utf8');
        process.stderr.on('data', chunk => {
          const lines = (pending + chunk).split('\n');
          pending = lines.pop();
          for (const line of lines) {
            const event = parseJson(line);
            if (event?.event) onProgress(event);
          }
        });
      }
      process.once('error', reject);
      process.once('close', code => resolve({
        code, overflow, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
      }));
      process.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
      process.stdin.end(input === undefined ? undefined : Buffer.isBuffer(input) || typeof input === 'string' ? input : JSON.stringify(input));
    });
    if (result.overflow) fail('APA_OPENCODE_CLI_OUTPUT_LIMIT');
    const data = parseJson(result.stdout);
    if (result.code !== 0) {
      if (acceptFailure && data?.ok === false && data.error) return data;
      if (acceptPartial && data && Array.isArray(data.papers)) return data;
      const stderr = result.stderr.trim();
      if (/FATAL ERROR:[^\r\n]*JavaScript heap out of memory/i.test(stderr)) {
        fail('APA_OPENCODE_CLI_HEAP_EXHAUSTED', { exit_code: result.code });
      }
      const body = data?.error ?? parseJson(stderr);
      const code = body?.code ?? /^([A-Z][A-Z0-9_]{5,})(?::|\s|$)/.exec(stderr)?.[1];
      fail(code ?? 'APA_OPENCODE_CLI_FAILED', { ...(body?.recovery ? { recovery: body.recovery } : {}), exit_code: result.code });
    }
    if (data === undefined) fail('APA_OPENCODE_CLI_RESULT_INVALID');
    return data;
  }
  return { getNodePath, runNode };
}

async function privateDirectory(root, target) {
  if (!inside(root, target)) fail('APA_OPENCODE_OUTPUT_PATH_INVALID');
  const separate = relative(root, target).split(sep);
  let current = root;
  for (const part of separate) {
    current = join(current, part);
    await mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (!(await lstat(current)).isDirectory() || await realpath(current) !== current) fail('APA_OPENCODE_OUTPUT_PATH_INVALID');
  }
  return target;
}

export async function controlFile(root, folder, label, value) {
  const bytes = Buffer.from(JSON.stringify(value) + '\n');
  const location = join(await privateDirectory(root, folder), label + '-' + digest(bytes) + '.json');
  const temporary = location + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    await link(temporary, location);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (!(await lstat(location)).isFile() || await realpath(location) !== location || !(await readFile(location)).equals(bytes)) {
      fail('APA_OPENCODE_CONTROL_FILE_CONFLICT');
    }
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  return location;
}

export async function ownedFile(root, path) {
  if (!inside(root, path)) fail('APA_OPENCODE_OWNED_PATH_INVALID');
  if (!(await lstat(path)).isFile() || await realpath(path) !== path) fail('APA_OPENCODE_OWNED_PATH_INVALID');
  return path;
}

export async function checkRunRoot(root, path, runId) {
  if (typeof path !== 'string' || !isAbsolute(path) || !/^[a-zA-Z0-9_-]{10,96}$/.test(runId ?? '') ||
    !inside(root, path) || join(dirname(path), runId) !== path) fail('APA_OPENCODE_RUN_BINDING_INVALID');
  let cursor = path;
  while (cursor !== root) {
    const stat = await lstat(cursor).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (stat && (!stat.isDirectory() || await realpath(cursor) !== cursor)) fail('APA_OPENCODE_RUN_BINDING_INVALID');
    cursor = dirname(cursor);
  }
  return path;
}
