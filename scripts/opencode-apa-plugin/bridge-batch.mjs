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
const dispositionPath = (root, batchId) => join(ownerFolder(root, batchId), '_disposition.json');
const ownerProfile = 'opencode-apa-batch-owner-1.0';
const dispositionProfile = 'opencode-apa-batch-disposition-1.0';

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

// One immutable journal entry reserves all members of a clarification together.
// Concurrent processes race on the same sequence number, then reread the winner.
async function reservations(root, batchId, proposals = []) {
  const folder = join(root, '.tmp', 'opencode-apa-plugin', 'member-reservations');
  const current = new Map();
  const occupied = new Set();
  for (let generation = 1; ; generation++) {
    const path = join(folder, generation + '.json');
    const previous = await optional(ownedFile(root, path).then(readJson));
    if (previous) {
      for (const item of previous.members) {
        if (previous.batch_id === batchId) current.set(item.member_index, item);
        if (item.kind === 'session') occupied.add(item.session_id);
      }
      continue;
    }
    if (!proposals.length) return current;
    for (const proposed of proposals) {
      const existing = current.get(proposed.member_index);
      if (!existing && proposed.kind === 'session' && occupied.has(proposed.session_id)) {
        fail('APA_OPENCODE_BATCH_SESSION_ALREADY_ASSIGNED');
      }
      if (existing && JSON.stringify(existing) !== JSON.stringify(proposed)) {
        fail(existing.kind === 'replacement' ? 'APA_OPENCODE_BATCH_MEMBER_SUPERSEDED' :
          proposed.kind === 'replacement' ? 'APA_OPENCODE_BATCH_REGROUPING_MEMBER_ACTIVE' : 'APA_OPENCODE_BATCH_MEMBER_OWNED');
      }
    }
    const additions = proposals.filter(item => !current.has(item.member_index));
    if (!additions.length) return current;
    const file = await controlFile(root, folder, 'entry', {batch_id: batchId, members: additions});
    try {
      await link(file, path);
      for (const item of additions) current.set(item.member_index, item);
      return current;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      generation--;
    }
  }
}

async function assertOrigin(root, batchId, sessionID) {
  const origin = await optional(ownedFile(root, originPath(root, batchId)).then(readJson));
  if (!sessionID || origin?.session_id !== sessionID || origin.batch_id !== batchId) fail('APA_OPENCODE_BATCH_ORIGIN_CONFLICT');
}

function sessionReservation(selection, member, sessionID, activationMessageID) {
  return { kind: 'session', member_index: selection.memberIndex, run_id: member.run_id,
    batch_run_sha256: member.batch_run_sha256, session_id: sessionID, activation_message_id: activationMessageID };
}

async function reserveMembersDisposition(root, batchId) {
  if ((await chooseDisposition(root, batchId, { kind: 'members' })).kind !== 'members') {
    fail('APA_OPENCODE_BATCH_SUPERSEDED');
  }
}

async function association(root, selection, runId, reserved) {
  const owner = await readOwner(root, selection, runId);
  if (owner) return { status: 'claimed', session_id: owner.session_id, activation_message_id: owner.activation_message_id, run_id: runId };
  const allocated = (reserved ?? await reservations(root, selection.batchId)).get(selection.memberIndex);
  if (!allocated) return { status: 'unclaimed', run_id: runId };
  if (allocated.run_id !== runId) fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  if (allocated.kind === 'replacement') return { status: 'superseded', ...allocated };
  return { status: 'reserved', session_id: allocated.session_id, activation_message_id: allocated.activation_message_id, run_id: runId };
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

async function readDisposition(root, batchId) {
  const result = await optional(ownedFile(root, dispositionPath(root, batchId)).then(readJson));
  if (result && (result.schema_version !== dispositionProfile || result.batch_id !== batchId ||
    !['members', 'supplements'].includes(result.kind))) fail('APA_OPENCODE_BATCH_DISPOSITION_INVALID');
  return result;
}

async function chooseDisposition(root, batchId, properties) {
  const record = { schema_version: dispositionProfile, batch_id: batchId, ...properties };
  const file = await controlFile(root, ownerFolder(root, batchId), 'disposition', record);
  // The same immutable link serializes the first member claim and regrouping across hosts.
  await link(file, dispositionPath(root, batchId)).catch(error => { if (error.code !== 'EEXIST') throw error; });
  return readDisposition(root, batchId);
}

async function assertBatchAvailable(root, batchId) {
  if ((await readDisposition(root, batchId))?.kind === 'supplements') fail('APA_OPENCODE_BATCH_SUPERSEDED');
}

export async function claimBatchMember({ root, selection, member, sessionID, activationMessageID }) {
  assertSelection(selection);
  if (!identifier(member?.run_id) || !/^sha256:[a-f0-9]{64}$/.test(member.batch_run_sha256 ?? '') ||
    typeof sessionID !== 'string' || !sessionID || typeof activationMessageID !== 'string' || !activationMessageID) {
    fail('APA_OPENCODE_BATCH_MEMBER_INVALID');
  }
  const origin = await optional(ownedFile(root, originPath(root, selection.batchId)).then(readJson));
  if (origin?.session_id === sessionID) fail('APA_OPENCODE_BATCH_MEMBER_INDEPENDENT_REQUIRED');
  await assertBatchAvailable(root, selection.batchId);
  const known = await readOwner(root, selection, member.run_id);
  if (member.intake_profile && !member.intake_verified && !member.started) fail('APA_OPENCODE_BATCH_PREPARSE_NOT_VERIFIED');
  if (member.intake_claimed_by && member.intake_claimed_by !== sessionID) fail('APA_OPENCODE_BATCH_MEMBER_OWNED');
  if (!known && member.started) fail('APA_OPENCODE_BATCH_MEMBER_OWNER_UNKNOWN');
  if (known && known.session_id !== sessionID) fail('APA_OPENCODE_BATCH_MEMBER_OWNED');
  await reserveMembersDisposition(root, selection.batchId);
  if (known) {
    if (known.batch_run_sha256 !== member.batch_run_sha256) fail('APA_OPENCODE_BATCH_MEMBER_OWNER_INVALID');
    return known;
  }
  const legacyPath = join(root, '.tmp', 'opencode-apa-plugin', 'member-sessions', digest(sessionID) + '.json');
  const existing = await optional(ownedFile(root, legacyPath).then(readJson));
  if (existing && (existing.batch_id !== selection.batchId || existing.member_index !== selection.memberIndex ||
    existing.run_id !== member.run_id || existing.session_id !== sessionID)) fail('APA_OPENCODE_BATCH_SESSION_ALREADY_ASSIGNED');
  await reservations(root, selection.batchId, [sessionReservation(selection, member, sessionID, activationMessageID)]);
  await reserveSession(root, selection, member.run_id, sessionID);
  const proposal = {
    schema_version: ownerProfile, batch_id: selection.batchId, member_index: selection.memberIndex, run_id: member.run_id,
    batch_run_sha256: member.batch_run_sha256, session_id: sessionID, activation_message_id: activationMessageID,
  };
  const file = await controlFile(root, ownerFolder(root, selection.batchId), 'claim-' + member.run_id, proposal);
  // The link publishes complete immutable bytes. A competing claim can't replace the original owner.
  await link(file, ownerPath(root, selection.batchId, member.run_id)).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const owner = await readOwner(root, selection, member.run_id);
  if (owner?.batch_run_sha256 !== member.batch_run_sha256) fail('APA_OPENCODE_BATCH_MEMBER_OWNER_INVALID');
  if (owner.session_id !== sessionID) fail('APA_OPENCODE_BATCH_MEMBER_OWNED');
  return owner;
}

export async function regroupBatchSources({ root, binding, batchMembers }) {
  const { batchId, sessionID, activationMessageID, sourcePaths, supplementGrouping } = binding;
  const ordered = supplementGrouping?.sourcePaths;
  if (!identifier(batchId) || binding.batchMember || !binding.batchPrepared || binding.runId !== batchId ||
    binding.runRoot || !Array.isArray(sourcePaths) || !Array.isArray(ordered) || sourcePaths.length < 2 ||
    new Set(sourcePaths).size !== sourcePaths.length || new Set(ordered).size !== sourcePaths.length ||
    ordered.length !== sourcePaths.length || ordered.some(source => !sourcePaths.includes(source)) ||
    typeof supplementGrouping.messageID !== 'string' || !supplementGrouping.messageID) {
    fail('APA_OPENCODE_BATCH_REGROUPING_INVALID');
  }
  const origin = await optional(ownedFile(root, originPath(root, batchId)).then(readJson));
  if (origin?.batch_id !== batchId || origin.session_id !== sessionID) fail('APA_OPENCODE_BATCH_ORIGIN_CONFLICT');
  const properties = { kind: 'supplements', session_id: sessionID, activation_message_id: activationMessageID,
    clarification_message_id: supplementGrouping.messageID, source_paths: ordered };
  const previous = await readDisposition(root, batchId);
  const matches = record => Object.entries(properties).every(([key, value]) =>
    JSON.stringify(record[key]) === JSON.stringify(value));
  if (previous) {
    if (!matches(previous)) fail('APA_OPENCODE_BATCH_REGROUPING_MEMBER_ACTIVE');
    return;
  }
  const members = await batchMembers.unstartedMembers(root, batchId, sourcePaths.length);
  const canonical = await batchMembers.sourceScopes(root, sourcePaths);
  if (members.some((member, index) => member.source_path !== canonical[index])) {
    fail('APA_OPENCODE_BATCH_REGROUPING_SOURCES_CHANGED');
  }
  for (const [index, member] of members.entries()) {
    if (await readOwner(root, { batchId, memberIndex: index + 1 }, member.run_id)) {
      fail('APA_OPENCODE_BATCH_REGROUPING_MEMBER_ACTIVE');
    }
  }
  const chosen = await chooseDisposition(root, batchId, { ...properties, members });
  if (!matches(chosen)) fail('APA_OPENCODE_BATCH_REGROUPING_MEMBER_ACTIVE');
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
  assertSelection(binding.batchMember);
  await assertBatchAvailable(root, binding.batchMember.batchId);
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

export function createBatchMembers({ runNode, intakeStatus }) {
  const read = async (root, selection) => {
    assertSelection(selection);
    await assertBatchAvailable(root, selection.batchId);
    const member = await runNode([worker, 'read', root, selection.batchId, String(selection.memberIndex)]);
    if (member.intake_profile && member.status === 'prepared' && !member.started) {
      const batch = await intakeStatus({ batchId: selection.batchId });
      const selected = batch.papers[selection.memberIndex - 1];
      if (selected?.run_id !== member.run_id) fail('APA_OPENCODE_BATCH_MEMBER_ASSOCIATION_CONFLICT');
      if (!batch.ready || !(selected.dispatch_ready ?? selected.startup_prompt)) {
        const status = selected.status === 'verified' ? 'await-batch-verification'
          : selected.status === 'prepared' ? 'await-batch-preparse' : selected.status;
        return { ...member, status,
          reason: selected.reason, intake_verified: false };
      }
      return { ...member, intake_verified: true, intake_claimed_by: selected.claimed_by };
    }
    return member;
  };
  async function dispatch(root, selection, host) {
    const member = await read(root, selection);
    await assertOrigin(root, selection.batchId, host?.sessionID);
    if (member.status !== 'prepared') return { status: member.status, run_id: member.run_id };
    if (member.intake_claimed_by) return { status: 'claimed', run_id: member.run_id, session_id: member.intake_claimed_by };
    const state = await association(root, selection, member.run_id);
    if (['claimed', 'superseded'].includes(state.status)) return state;
    if (member.started || member.preparation_started) {
      return { ...state, status: 'reconcile', code: 'APA_OPENCODE_BATCH_MEMBER_HOST_ASSOCIATION_REQUIRED' };
    }
    const sdk = host?.ctx?.session;
    if (!['create', 'get', 'prompt', 'context'].every(name => typeof sdk?.[name] === 'function')) {
      return { ...state, status: 'manual', code: 'APA_OPENCODE_BATCH_HOST_API_UNAVAILABLE' };
    }
    const frozen = member.options?.sessionContext?.model;
    const match = /^([^/#]+)\/([^#]+)(?:#(.+))?$/u.exec(frozen ?? '');
    if (!match) return { ...state, status: 'blocked', code: 'APA_OPENCODE_BATCH_FROZEN_MODEL_REQUIRED' };
    const model = { providerID: match[1], id: match[2], ...(match[3] ? { variant: match[3] } : {}) };
    const key = digest(JSON.stringify([root, selection.batchId, selection.memberIndex, member.batch_run_sha256])).slice(0, 26);
    const id = 'ses_' + key;
    const messageID = 'msg_' + key;
    await reserveMembersDisposition(root, selection.batchId);
    await reservations(root, selection.batchId, [sessionReservation(selection, member, id, messageID)]);
    const info = { run_id: member.run_id, session_id: id, activation_message_id: messageID };
    const text = '用 APA 阅读批次 ' + selection.batchId + ' 第 ' + selection.memberIndex + ' 篇';
    let operation = 'lookup';
    try {
      let session = await sdk.get({ sessionID: id }).catch(error => {
        if (error.name !== 'Session.NotFoundError' && error._tag !== 'Session.NotFoundError') throw error;
      });
      if (!session) {
        operation = 'create';
        session = await sdk.create({ id, title: text, location: { directory: root }, model,
          metadata: { apaBatchDispatch: key } });
      }
      if (session.id !== id || session.parentID || session.fork || session.metadata?.apaBatchDispatch !== key) {
        return { ...info, status: 'blocked', code: 'APA_OPENCODE_BATCH_MEMBER_ASSOCIATION_CONFLICT' };
      }
      if (!session.model) return { ...info, status: 'blocked', code: 'APA_OPENCODE_CURRENT_MODEL_UNKNOWN' };
      if (session.model.id !== model.id || session.model.providerID !== model.providerID ||
        (session.model.variant ?? 'default') !== (model.variant ?? 'default')) {
        return { ...info, status: 'blocked', code: 'APA_OPENCODE_BATCH_FROZEN_MODEL_REQUIRED', model: frozen };
      }
      operation = 'history';
      const messages = await sdk.context({ sessionID: id });
      const sent = messages.find(message => message.id === messageID);
      if (sent && (sent.type !== 'user' || sent.text !== text)) {
        return { ...info, status: 'blocked', code: 'APA_OPENCODE_BATCH_MEMBER_ASSOCIATION_CONFLICT' };
      }
      if (!sent) {
        operation = 'prompt';
        const folder = ownerFolder(root, selection.batchId);
        const intentPath = join(folder, 'dispatch-' + member.run_id + '.json');
        const intent = await controlFile(root, folder, 'dispatch-attempt', { ...info, key });
        const first = await link(intent, intentPath).then(() => true, error => {
          if (error.code === 'EEXIST') return false;
          throw error;
        });
        if (!first) return { ...info, status: 'reconcile', operation, code: 'APA_OPENCODE_BATCH_STARTUP_RECEIPT_UNKNOWN' };
        const reply = await sdk.prompt({ sessionID: id, id: messageID, text, resume: true });
        if (reply?.id !== messageID || reply.type !== 'user') return { ...info, status: 'reconcile', operation };
      }
      operation = 'admission';
      await host.confirmBatchMember?.(id, selection, messageID);
      const accepted = await association(root, selection, member.run_id);
      return accepted.status === 'claimed' ? accepted : { ...info, status: 'awaiting-claim' };
    } catch (error) {
      return { ...info, status: 'reconcile', operation, ...(error.code ? { code: error.code } : {}) };
    }
  }
  async function supersedeGroup(root, selections, { originSessionID, messageID, replacementBatchId }) {
    const batchId = selections?.[0]?.batchId;
    if (!identifier(batchId) || !identifier(replacementBatchId) || replacementBatchId === batchId || !messageID ||
      selections.some(s => s.batchId !== batchId) || new Set(selections.map(s => s.memberIndex)).size !== selections.length) {
      fail('APA_OPENCODE_BATCH_REGROUPING_INVALID');
    }
    await assertOrigin(root, batchId, originSessionID);
    const changes = [];
    for (const selected of selections) {
      const member = await read(root, selected);
      if (member.started || member.preparation_started || await readOwner(root, selected, member.run_id)) fail('APA_OPENCODE_BATCH_REGROUPING_MEMBER_ACTIVE');
      changes.push({ kind: 'replacement', member_index: selected.memberIndex, run_id: member.run_id,
        replacement_batch_id: replacementBatchId, clarification_message_id: messageID });
    }
    await reserveMembersDisposition(root, batchId);
    await reservations(root, batchId, changes);
    return changes;
  }
  return { read, dispatch, association, supersedeGroup, isSuperseded: async (root, batchId) => (await readDisposition(root, batchId))?.kind === 'supplements',
    async associations(root, batchId, rows) {
      const reserved = await reservations(root, batchId);
      return Promise.all(rows.map(({ run_id }, i) => run_id && association(root, { batchId, memberIndex: i + 1 }, run_id, reserved)));
    },
    sourceScopes: (root, paths) => runNode([worker, 'source-scopes', root], { input: paths }),
    sourceIdentities: (root, paths) => runNode([worker, 'source-identities', root], { input: paths }),
    unstartedMembers: (root, batchId, count) => runNode([worker, 'unstarted-members', root, batchId, String(count)]) };
}
