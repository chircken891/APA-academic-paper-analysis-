import { link, lstat, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { controlFile, digest, fail, inside, ownedFile, readJson } from './bridge-runtime.mjs';

const worker = fileURLToPath(new URL('./bridge-batch-worker.mjs', import.meta.url));
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value);
const optional = promise => promise.catch(error => { if (error.code !== 'ENOENT') throw error; });
const ownerFolder = (root, batchId) => join(root, '.tmp', 'opencode-apa-plugin', batchId, 'members');
const ownerPath = (root, batchId, runId) => join(ownerFolder(root, batchId), runId + '.json');
const originPath = (root, batchId) => join(ownerFolder(root, batchId), '_origin.json');
const ownerProfile = 'opencode-apa-batch-owner-1.0';

function assertSelection(selection) {
  if (!identifier(selection?.batchId) || !Number.isSafeInteger(selection.memberIndex) || selection.memberIndex < 1) {
    fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  }
}

async function readOwner(root, selected, runId) {
  assertSelection(selected);
  if (!identifier(runId)) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  const path = ownerPath(root, selected.batchId, runId);
  const owner = await optional(ownedFile(root, path).then(readJson));
  if (!owner) return undefined;
  if (owner.schema_version !== ownerProfile || owner.run_id !== runId || owner.batch_id !== selected.batchId ||
    owner.member_index !== selected.memberIndex || !owner.session_id || !owner.activation_message_id ||
    !/^sha256:[a-f0-9]{64}$/.test(owner.batch_run_sha256)) fail('APA_OPENCODE_BATCH_MEMBER_OWNER_INVALID');
  return owner;
}

async function reserveSession(root, selection, runId, sessionID) {
  const directory = join(root, '.tmp', 'opencode-apa-plugin', 'member-sessions');
  const path = join(directory, digest(sessionID) + '.json');
  const record = { batch_id: selection.batchId, member_index: selection.memberIndex, run_id: runId, session_id: sessionID };
  const proposed = await controlFile(root, directory, 'session', record);
  await link(proposed, path).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const saved = await readJson(await ownedFile(root, path));
  if (JSON.stringify(saved) !== JSON.stringify(record)) fail('APA_OPENCODE_BATCH_SESSION_ALREADY_ASSIGNED');
}

export async function claimBatchMember({ root, selection, member, sessionID, activationMessageID }) {
  assertSelection(selection);
  if (!identifier(member?.run_id) || !/^sha256:[a-f0-9]{64}$/.test(member.batch_run_sha256 ?? '') ||
    typeof sessionID !== 'string' || !sessionID || typeof activationMessageID !== 'string' || !activationMessageID) {
    fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  }
  const origin = await optional(ownedFile(root, originPath(root, selection.batchId)).then(readJson));
  if (origin?.session_id === sessionID) fail('APA_OPENCODE_BATCH_MEMBER_INDEPENDENT_REQUIRED');
  const known = await readOwner(root, selection, member.run_id);
  if (!known && member.started) fail('APA_OPENCODE_BATCH_MEMBER_OWNER_UNKNOWN');
  if (known && known.session_id !== sessionID) fail('APA_OPENCODE_BATCH_MEMBER_OWNED');
  await reserveSession(root, selection, member.run_id, sessionID);
  if (!known) {
    const proposal = {
      schema_version: ownerProfile, batch_id: selection.batchId, member_index: selection.memberIndex, run_id: member.run_id,
      batch_run_sha256: member.batch_run_sha256, session_id: sessionID, activation_message_id: activationMessageID,
    };
    const file = await controlFile(root, ownerFolder(root, selection.batchId), 'claim-' + member.run_id, proposal);
    // The link publishes complete immutable bytes. A competing claim can't replace the original owner.
    await link(file, ownerPath(root, selection.batchId, member.run_id)).catch(error => { if (error.code !== 'EEXIST') throw error; });
  }
  const owner = known ?? await readOwner(root, selection, member.run_id);
  if (owner?.batch_run_sha256 !== member.batch_run_sha256) fail('APA_OPENCODE_BATCH_MEMBER_OWNER_INVALID');
  if (owner.session_id !== sessionID) fail('APA_OPENCODE_BATCH_MEMBER_OWNED');
  return owner;
}

export async function markBatchOrigin(root, batchId, sessionID) {
  if (!identifier(batchId) || typeof sessionID !== 'string' || !sessionID) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  const record = { batch_id: batchId, session_id: sessionID };
  const file = await controlFile(root, ownerFolder(root, batchId), 'origin', record);
  const path = originPath(root, batchId);
  await link(file, path).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const original = await readJson(await ownedFile(root, path));
  if (original.batch_id !== batchId || original.session_id !== sessionID) fail('APA_OPENCODE_BATCH_ORIGIN_CONFLICT');
}

export async function batchMemberOwner({ root, binding }) {
  const owner = await readOwner(root, binding.batchMember, binding.runId);
  const attached = binding.batchMemberAttachment;
  if (!owner || owner.session_id !== binding.sessionID || owner.batch_run_sha256 !== attached?.batchRunSha256 ||
    attached?.runRoot !== binding.runRoot || !inside(root, attached.runRoot) || basename(attached.runRoot) !== binding.runId) {
    fail('APA_OPENCODE_BATCH_MEMBER_ORIGINAL_REQUIRED');
  }
  const physical = await realpath(binding.runRoot);
  if (physical !== binding.runRoot || !(await lstat(physical)).isDirectory()) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  return owner;
}

export function createBatchMembers({ runNode }) {
  const read = (root, selection) => {
    assertSelection(selection);
    return runNode([worker, 'read', root, selection.batchId, String(selection.memberIndex)]);
  };
  return { read, sourceScopes: (root, paths) => runNode([worker, 'source-scopes', root], { input: paths }) };
}
