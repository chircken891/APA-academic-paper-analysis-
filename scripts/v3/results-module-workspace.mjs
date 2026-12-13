import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertEvidenceResultCoverage, assertResultModules, assertResultPanelReferences, resolvedResultOrder } from './methods-first-handoff.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reject = (code, details) => { throw Object.assign(new Error(code), { code, details }); };
const empty = () => ({ revision: 0, modules: [], envelope: null });
const fingerprint = module => 'sha256:' + digest(module);

function workspacePath({ runRoot, taskID, actionID }) {
  if (!runRoot || !taskID || !actionID) reject('RESULT_MODULE_ASSIGNMENT_INVALID');
  return join(runRoot, 'control', 'results-modules', digest([taskID, actionID]));
}

async function readLatest(binding) {
  const folder = workspacePath(binding);
  let files;
  try {
    if (await realpath(folder) !== resolve(folder)) reject('RESULT_MODULE_PATH_INVALID');
    files = await readdir(folder);
  } catch (error) {
    if (error.code === 'ENOENT') return empty();
    throw error;
  }
  const latest = files.filter(file => /^[1-9]\d*\.json$/.test(file))
    .map(file => Number.parseInt(file, 10)).reduce((max, value) => Math.max(max, value), 0);
  if (!latest) return empty();
  return readRevision(folder, latest);
}

async function readRevision(folder, revision) {
  const path = join(folder, revision + '.json');
  if (await realpath(path) !== path) reject('RESULT_MODULE_PATH_INVALID');
  const { state, sha256 } = JSON.parse(await readFile(path, 'utf8'));
  if (digest(state) !== sha256 || state.revision !== revision) reject('RESULT_MODULE_STATE_INVALID');
  return state;
}

// Commit via exclusive hard link. Concurrent submitters with the same base can never overwrite each other.
async function commit(binding, state) {
  const root = workspacePath(binding);
  const control = join(binding.runRoot, 'control');
  for (const folder of [control, join(control, 'results-modules'), root]) {
    try { await mkdir(folder); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    if (await realpath(folder) !== resolve(folder)) reject('RESULT_MODULE_PATH_INVALID');
  }
  const pending = join(root, randomUUID() + '.tmp');
  await writeFile(pending, JSON.stringify({ sha256: digest(state), state }), { flag: 'wx' });
  try { await link(pending, join(root, state.revision + '.json')); }
  catch (error) { if (error.code === 'EEXIST') reject('RESULT_MODULE_BASE_CHANGED'); throw error; }
  finally { await unlink(pending); }
}

function status(state, inventory) {
  const expected = resolvedResultOrder(inventory, state.envelope?.result_module_mapping);
  return { revision: state.revision, saved: state.modules.map(module => ({ id: module.id, sha256: fingerprint(module) })),
    missing: expected.filter(id => !state.modules.some(module => module.id === id)), rejected: [] };
}

export async function resultModuleStatus(binding) {
  return status(await readLatest(binding), binding.inventory);
}

export async function saveResultModules(binding, { baseRevision, modules, envelope, complete = false, initialFull = false }) {
  const current = await readLatest(binding);
  const request = digest({ baseRevision, modules, envelope, complete });
  if (!initialFull && Number.isSafeInteger(baseRevision) && baseRevision >= 0 && baseRevision < current.revision) {
    const first = await readRevision(workspacePath(binding), baseRevision + 1);
    if (first.request === request) return status(first, binding.inventory);
  }
  const nextEnvelope = envelope ?? current.envelope;
  const order = resolvedResultOrder(binding.inventory, nextEnvelope?.result_module_mapping);
  if (!Array.isArray(modules) || (!modules.length && !envelope)) reject('RESULT_MODULE_INPUT_INVALID');
  if (modules.length) assertResultModules({ result_modules: modules }, binding.sources, { role: 'results' });
  const unknown = modules.map(module => module.id).filter(id => !order.includes(id));
  for (const module of modules) assertResultPanelReferences(module, binding.inventory, nextEnvelope?.result_module_mapping);
  if (unknown.length) reject('RESULT_MODULE_UNKNOWN', { rejected: unknown });
  if (complete) assertEvidenceResultCoverage({ ...nextEnvelope, result_modules: modules }, binding.inventory);
  if (current.modules.some(module => !order.includes(module.id))) reject('RESULT_MODULE_MAPPING_CONFLICT');
  const previous = new Map(current.modules.map(module => [module.id, module]));
  for (const module of modules) previous.set(module.id, module);
  const next = { revision: current.revision, modules: order.filter(id => previous.has(id)).map(id => previous.get(id)), envelope: nextEnvelope };
  if (isDeepStrictEqual(current.modules, next.modules) && isDeepStrictEqual(current.envelope, next.envelope)) return status(current, binding.inventory);
  if (initialFull ? current.revision !== 0 : baseRevision !== current.revision) {
    reject('RESULT_MODULE_BASE_CHANGED', status(current, binding.inventory));
  }
  next.revision++;
  next.request = request;
  await commit(binding, next);
  return status(next, binding.inventory);
}

export async function assembledResult(binding) {
  const state = await readLatest(binding);
  const receipt = status(state, binding.inventory);
  if (receipt.missing.length || !state.envelope) reject('RESULT_MODULE_INCOMPLETE', receipt);
  const value = { ...state.envelope, result_modules: state.modules };
  assertEvidenceResultCoverage(value, binding.inventory);
  return value;
}

export async function assertResultWorkspaceCurrent(binding, value) {
  if (!(await readLatest(binding)).revision) return;
  if (!isDeepStrictEqual(await assembledResult(binding), value)) reject('RESULT_MODULE_NATIVE_CONFLICT');
}
