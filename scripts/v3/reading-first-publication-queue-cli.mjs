import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { evalRetentionStatus } from './reading-eval-retention.mjs';
import { approveAndDrainReadingFirstPublicationQueue, drainReadingFirstPublicationQueue, prepareReadingFirstPublicationQueue,
  readReadingFirstPreparationProgress, readReadingFirstPublicationQueue } from './reading-first-publication-queue.mjs';

const commands = {
  prepare: ['entries', 'run', 'batch', 'all', 'defer-independent', 'evidence-mode'],
  approve: ['proposal', 'proposal-sha256', 'authorization-id', 'user-reply'],
  drain: ['evidence-mode'],
  status: ['run', 'preparation-id'],
};
const readJson = async path => JSON.parse(await readFile(resolve(path), 'utf8'));
const emit = (stream, value) => new Promise((done, reject) => stream.write(JSON.stringify(value) + '\n', error => error ? reject(error) : done()));
const fail = code => { throw Object.assign(new Error(code), { code }); };
const progress = {
  onPreparation: stage => emit(process.stderr, { event: 'publication-preparing', ...stage }),
  onPrepared: summary => emit(process.stderr, { event: 'publication-inventory', ...summary }),
  onPublished: result => emit(process.stderr, { event: 'publication-committed', ...result }),
  onWait: owner => emit(process.stderr, { event: 'publication-waiting', ...owner }),
};

async function main([command, ...args]) {
  if (!Object.hasOwn(commands, command)) fail('RF_QUEUE_CLI_COMMAND_REQUIRED');
  const keys = ['vault-root', ...commands[command]];
  const { values } = parseArgs({ args, options: Object.fromEntries(keys.map(key => [key,
    ['all', 'defer-independent'].includes(key) ? { type: 'boolean' } : { type: 'string', multiple: key === 'run' && command === 'prepare' }])) });
  const required = command === 'approve' ? keys : ['vault-root'];
  for (const key of required) if (!values[key]) fail('RF_QUEUE_CLI_ARGUMENT_REQUIRED:' + key);
  const vaultRoot = resolve(values['vault-root']);
  const evidenceMode = values['evidence-mode'];
  if (command === 'prepare') return prepareReadingFirstPublicationQueue({ vaultRoot, evidenceMode,
    entries: values.entries === undefined ? undefined : await readJson(values.entries),
    runs: values.run, batchId: values.batch, all: values.all, queuePolicy: values['defer-independent'] ? 'independent' : undefined,
    ...progress });
  if (command === 'approve') {
    const input = await readJson(values.proposal);
    return approveAndDrainReadingFirstPublicationQueue({ vaultRoot, proposal: input.proposal, expectedProposalSha256: values['proposal-sha256'], ...progress,
      authorization: { authorization_id: values['authorization-id'], user_reply: values['user-reply'] } });
  }
  if (command === 'drain') return drainReadingFirstPublicationQueue({ vaultRoot, evidenceMode, ...progress });
  const state = await readReadingFirstPublicationQueue({ vaultRoot });
  const preparations = await readReadingFirstPreparationProgress({ vaultRoot, preparationId: values['preparation-id'] });
  const { readReadingMinorCorrectionStatus } = await import('./reading-minor-corrections.mjs');
  const minor = await readReadingMinorCorrectionStatus({ vaultRoot, run: values.run }).catch(error => ({
    status: 'retryable', error: { code: error.code ?? error.message, ...(error.details ? { details: error.details } : {}) },
  }));
  const order = row => ({ ...(row.actual_position === undefined ? {} : { actual_position: row.actual_position }),
    ...(row.bypassed_runs?.length ? { bypassed_runs: row.bypassed_runs } : {}) });
  if (values.run) {
    const index = state.entries.findIndex(row => row.run === values.run);
    const row = state.entries[index];
    const approval = row && state.approvals.find(item => item.authorization.authorization_id === row.authorization_id);
    return { ok: true, minor_corrections: minor, preparations: preparations.filter(item => item.members.some(member => member.run === values.run)),
      entry: row ? { position: index + 1, run_id: row.run, status: row.status, ...order(row),
      eval_retention: evalRetentionStatus(vaultRoot, row),
      authorization_id: row.authorization_id, proposal_sha256: approval.proposal_sha256,
      ...(row.attempt ? { transaction_id: row.attempt.registration.transaction_id } : {}),
      ...(row.result ? { generation: row.result.generation, result_path: row.result.result_path,
        verification_path: row.result.verification_path } : {}),
      ...(row.result?.unresolved_minor_issues ? { unresolved_minor_issues: row.result.unresolved_minor_issues } : {}),
      ...(row.error ? { error: row.error } : {}),
    } : null };
  }
  const counts = Object.fromEntries(['queued', 'deferred', 'awaiting_reapproval', 'applying', 'published']
    .map(status => [status, state.entries.filter(row => row.status === status).length]));
  return { ok: true, queue_path: state.queue_path, counts, minor_corrections: minor, preparations, entries: state.entries.map((row, index) => ({
    position: index + 1, run_id: row.run, status: row.status, ...order(row),
    eval_retention: evalRetentionStatus(vaultRoot, row),
    ...(row.attempt ? { transaction_id: row.attempt.registration.transaction_id } : {}),
    ...(row.result ? { generation: row.result.generation, result_path: row.result.result_path } : {}),
    ...(row.error ? { error: row.error } : {}),
  })) };
}

try {
  const result = await main(process.argv.slice(2));
  await emit(process.stdout, result);
  if (!result.ok) process.exitCode = 1;
} catch (error) {
  await emit(process.stdout, { ok: false, error: { code: error.code ?? error.message, ...(error.details ? { details: error.details } : {}) } });
  process.exitCode = 1;
}
