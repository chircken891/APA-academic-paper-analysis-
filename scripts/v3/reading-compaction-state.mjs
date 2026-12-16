import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import { compactionBoundaries, COMPACTION_POLICY, FOUR_BOUNDARY_COMPACTION_POLICY } from './reading-compaction.mjs';

const shortText = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 512;
const date = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const lineNumber = value => Number.isSafeInteger(value) && value > 0;
const digest = value => 'sha256:' + createHash('sha256').update(value).digest('hex');
const optionalText = value => value === undefined || shortText(value);
const keysAllowed = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).every(key => keys.includes(key));
const commonReply = ['run_id', 'boundary_id', 'pause_id', 'user_reply', 'mode'];
const relayRecord = ['mode', 'user_reply', 'received_at', 'verification', 'host_session_id', 'message_ref'];
const hostRecord = ['mode', 'user_reply', 'received_at', 'verification', 'host_session_id', 'source_reference',
  'reminder_line', 'reply_line', 'reminder_sha256', 'reply_sha256'];
const pauseKeys = ['run_id', 'boundary_id', 'pause_id', 'created_at', 'host_session_id', 'action_id', 'candidate_fingerprint', 'reply'];
const marker = id => 'APA 暂停标识：' + id;
const verifiedHost = 'host-record-verified';
const relayed = 'controller-relayed-identity-unverified';
const mismatch = () => ({ error: 'READING_SESSION_COMPACTION_REPLY_MISMATCH' });

export const durableCompaction = binding =>
  [FOUR_BOUNDARY_COMPACTION_POLICY, COMPACTION_POLICY].includes(binding?.compaction_policy?.profile);
export const currentCompactionPause = (pauses = []) => {
  const last = pauses.at(-1);
  return last && !last.reply ? last : null;
};

export function createCompactionPause({ runId, boundaryId, hostSessionId, actionId, candidateFingerprint }) {
  return { run_id: runId, boundary_id: boundaryId, pause_id: randomUUID(), created_at: new Date().toISOString(),
    ...(shortText(hostSessionId) ? { host_session_id: hostSessionId } : {}), ...(actionId ? { action_id: actionId } : {}),
    ...(candidateFingerprint ? { candidate_fingerprint: candidateFingerprint } : {}) };
}

export function showCompactionPause(pause, reminder) {
  return { action: 'await-user', kind: 'compaction-reminder', ...pause,
    ...(reminder ? { ...reminder, message: reminder.message + '\n\n' + marker(pause.pause_id) } : {}) };
}

function validSavedReply(reply, pause) {
  if (reply?.user_reply !== '继续' || !date(reply.received_at) || Date.parse(reply.received_at) < Date.parse(pause.created_at)
    || !optionalText(reply.host_session_id) || pause.host_session_id !== undefined && reply.host_session_id !== pause.host_session_id) return false;
  if (reply.mode === 'relayed') return keysAllowed(reply, relayRecord) && reply.verification === relayed && optionalText(reply.message_ref);
  return reply.mode === 'host-record' && keysAllowed(reply, hostRecord) && reply.verification === verifiedHost
    && shortText(pause.host_session_id) && typeof reply.source_reference === 'string' && isAbsolute(reply.source_reference)
    && lineNumber(reply.reminder_line) && lineNumber(reply.reply_line) && reply.reminder_line < reply.reply_line
    && [reply.reminder_sha256, reply.reply_sha256].every(value => /^sha256:[a-f0-9]{64}$/.test(value ?? ''));
}

export function validCompactionHistory(previous = [], next = [], runId, binding) {
  const boundaries = durableCompaction(binding) ? compactionBoundaries(binding) : [];
  if (!Array.isArray(next) || next.length < previous.length || next.length > previous.length + 1
    || next.length > boundaries.length) return false;
  if (new Set(next.map(pause => pause?.pause_id)).size !== next.length) return false;
  let lastBoundary = -1;
  for (const [index, pause] of next.entries()) {
    const boundary = boundaries.indexOf(pause?.boundary_id);
    if (!keysAllowed(pause, pauseKeys) || pause.run_id !== runId || boundary <= lastBoundary
      || !/^[a-f\d-]{36}$/.test(pause.pause_id ?? '') || !date(pause.created_at)
      || !optionalText(pause.host_session_id) || !optionalText(pause.action_id) || !optionalText(pause.candidate_fingerprint)
      || (!pause.reply && index !== next.length - 1 || pause.reply && !validSavedReply(pause.reply, pause))) return false;
    lastBoundary = boundary;
    const prior = previous[index];
    if (!prior && pause.reply) return false;
    if (prior && !isDeepStrictEqual(prior, pause)) {
      const { reply, ...pending } = pause;
      if (index !== next.length - 1 || prior.reply || !reply || !isDeepStrictEqual(pending, prior)) return false;
    }
  }
  return true;
}

const messageText = (row, role) => row?.type === 'response_item' && row.payload?.type === 'message' && row.payload.role === role
  && Array.isArray(row.payload.content)
  ? row.payload.content.map(item => ['input_text', 'output_text'].includes(item?.type) && typeof item.text === 'string' ? item.text : '').join('\n').trim()
  : '';

async function codexRolloutPath(path, sessionId) {
  try {
    const [actual, sessions] = await Promise.all([realpath(path), realpath(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'sessions'))]);
    const [year, month, day, filename, extra] = relative(sessions, actual).split(sep);
    if (/^\d{4}$/.test(year) && /^\d{2}$/.test(month) && /^\d{2}$/.test(day) && extra === undefined
      && filename?.startsWith('rollout-') && filename.endsWith('-' + sessionId + '.jsonl')) return actual;
  } catch { return null; }
  return null;
}

async function readHostReply(input, pause) {
  if (typeof input.source_reference !== 'string' || !isAbsolute(input.source_reference) || !pause.host_session_id
    || !lineNumber(input.reminder_line) || !lineNumber(input.reply_line) || input.reminder_line >= input.reply_line) return null;
  const source = await codexRolloutPath(input.source_reference, pause.host_session_id);
  if (!source) return null;
  let sessionId, reminder, reply, count = 0;
  const stream = createReadStream(source, { encoding: 'utf8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      count++;
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.type === 'session_meta') {
        if (sessionId || !shortText(row.payload?.id)) return null;
        sessionId = row.payload.id;
      }
      if (count === input.reminder_line) {
        if (sessionId !== pause.host_session_id || !messageText(row, 'assistant').split(/\r?\n/).includes(marker(pause.pause_id))) return null;
        reminder = line;
      }
      if (count === input.reply_line) {
        if (!reminder || messageText(row, 'user') !== '继续') return null;
        reply = line;
        break;
      }
    }
  } catch { return null; }
  finally { lines.close(); stream.destroy(); }
  if (!reply) return null;
  return { mode: 'host-record', verification: verifiedHost, host_session_id: sessionId, source_reference: source,
    reminder_line: input.reminder_line, reply_line: input.reply_line, reminder_sha256: digest(reminder), reply_sha256: digest(reply) };
}

export async function confirmCompactionReply(input, pauses, currentHost) {
  const pause = currentCompactionPause(pauses);
  const currentHostId = currentHost?.session_id;
  if (!pause || input?.run_id !== pause.run_id || input.boundary_id !== pause.boundary_id || input.pause_id !== pause.pause_id
    || typeof input.user_reply !== 'string' || input.user_reply.trim() !== '继续'
    || shortText(currentHostId) && pause.host_session_id && pause.host_session_id !== currentHostId) return mismatch();
  let record;
  if (input.mode === 'relayed') {
    if (!keysAllowed(input, [...commonReply, 'host_session_id', 'message_ref']) || !optionalText(input.host_session_id)
      || !optionalText(input.message_ref) || input.host_session_id && (pause.host_session_id ?? currentHostId) !== undefined
      && input.host_session_id !== (pause.host_session_id ?? currentHostId)) return mismatch();
    const hostSessionId = pause.host_session_id ?? input.host_session_id ?? (shortText(currentHostId) ? currentHostId : undefined);
    if (input.message_ref && pauses.some(row => row.reply?.mode === 'relayed' && row.reply.message_ref === input.message_ref
      && row.reply.host_session_id === hostSessionId)) return mismatch();
    record = { mode: 'relayed', verification: relayed, ...(hostSessionId ? { host_session_id: hostSessionId } : {}),
      ...(input.message_ref ? { message_ref: input.message_ref } : {}) };
  } else if (input.mode === 'host-record' && currentHost?.name === 'codex'
    && keysAllowed(input, [...commonReply, 'source_reference', 'reminder_line', 'reply_line'])) {
    record = await readHostReply(input, pause);
  }
  if (!record) return mismatch();
  return { reply: { ...record, user_reply: '继续', received_at: new Date().toISOString() } };
}
