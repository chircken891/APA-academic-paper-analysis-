import test from 'node:test';
import assert from 'node:assert/strict';
import { createCrashFixture, createCrashCase, createExistingCrashCase, createBackupCrashCase, runCrashChild, assertWholeDisk, boundaryKey } from './helpers/phase22-crash-child.mjs';

test('07-01 real parent kill after target link, different PID disk recovery and fresh reader', async t => {
  const base = await createCrashFixture(t), f = await createCrashCase(t, base);
  const stopped = await runCrashChild(f, 'apply', { cut: event => event.operation === 'target.link' && event.timing === 'after' && event.path.startsWith('Wiki/sources/') });
  assert.equal(stopped.killed, true); assert.equal(stopped.killReturned, true); assert.ok(Number.isSafeInteger(stopped.pid));
  assert.equal(stopped.signal, 'SIGKILL');
  const recovered = await runCrashChild(f, 'recover');
  assert.notEqual(recovered.pid, stopped.pid);
  assert.equal(recovered.result?.status, 'rolled_back', JSON.stringify(recovered.result));
  await assertWholeDisk(f, 'old');
  const read = await runCrashChild(f, 'read');
  assert.notEqual(read.pid, recovered.pid);
  assert.equal(read.result.ok, false);
  assert.equal(read.result.status, 'not_current');
  t.diagnostic('Actual killed PID ' + stopped.pid + '; fresh recover ' + recovered.pid + '; fresh reader ' + read.pid);
});

test('07-01 early real kill before a durable journal recovers from the exact signed registration', async t => {
  const base = await createCrashFixture(t);
  for (const point of [
    { operation: 'lock.write', timing: 'before' },
    { operation: 'lock.write', timing: 'after' },
    { operation: 'journal.write', timing: 'after' },
  ]) await t.test(point.operation + ':' + point.timing, async s => {
    const f = await createCrashCase(s, base);
    const stopped = await runCrashChild(f, 'apply', { cut: event => event.operation === point.operation && event.timing === point.timing });
    assert.equal(stopped.signal, 'SIGKILL');
    const recovered = await runCrashChild(f, 'recover');
    assert.notEqual(stopped.pid, recovered.pid);
    assert.equal(recovered.result?.status, 'rolled_back', JSON.stringify(recovered.result));
    await assertWholeDisk(f, 'old');
    const observed = await runCrashChild(f, 'read');
    assert.equal(observed.result.status, 'not_current');
  });
});

test('07-01 reader collects a result delivered after exit at apply fault point 14', async t => {
  const base = await createCrashFixture(t), f = await createCrashCase(t, base);
  const stopped = await runCrashChild(f, 'apply', {
    cut: event => event.operation === 'journal.write' && event.timing === 'after',
  });
  assert.equal(stopped.signal, 'SIGKILL');
  assert.equal(stopped.events.at(-1).ordinal, 14);
  assert.equal((await runCrashChild(f, 'recover')).result.status, 'rolled_back');

  let resultDeliveredAfterExit = false;
  const reader = await runCrashChild(f, 'read', {
    onSpawn(child) {
      const emit = child.emit;
      const deferred = [];
      let exited = false;
      child.emit = function (event, ...args) {
        if (!exited && (event === 'disconnect' || (event === 'message' && args[0]?.type === 'result'))) {
          deferred.push([event, ...args]);
          return true;
        }
        return emit.call(this, event, ...args);
      };
      child.once('exit', () => {
        exited = true;
        setImmediate(() => {
          child.emit = emit;
          for (const [event, ...args] of deferred) {
            if (event === 'message') resultDeliveredAfterExit = true;
            child.emit(event, ...args);
          }
        });
      });
    },
  });
  assert.equal(resultDeliveredAfterExit, true);
  assert.equal(reader.result.status, 'not_current');
});


import { createHash } from 'node:crypto';
const proofHash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

test('07-01 every dynamically traced apply boundary is actually killed and recovered by fresh processes', { concurrency: 2 }, async t => {
  const base = await createCrashFixture(t), baseline = await createCrashCase(t, base);
  const trace = await runCrashChild(baseline, 'trace');
  assert.equal(trace.result?.status, 'committed', JSON.stringify(trace.result));
  assert.ok(trace.events.length > 0);
  assert.deepEqual(trace.events.map(event => event.ordinal), trace.events.map((_, index) => index + 1));
  const expected = trace.events.map(boundaryKey), completed = [], evidence = [];
  for (const operation of ['lock.write', 'lock.sync', 'journal.write', 'journal.sync', 'journal.rename', 'stage.write', 'stage.sync', 'target.link', 'commit.link', 'lock.release']) {
    assert.ok(trace.events.some(event => event.operation === operation), operation);
  }
  let failure = null;
  for (let start = 0; start < trace.events.length && !failure; start += 2) {
    await Promise.all(trace.events.slice(start, start + 2).map(point => t.test('apply persistent ordinal ' + point.ordinal + ' ' + point.operation + ':' + point.timing, async s => {
      try {
        const f = await createCrashCase(s, base);
        const stopped = await runCrashChild(f, 'apply', { cut: event => event.ordinal === point.ordinal });
        assert.equal(boundaryKey(stopped.events.at(-1)), boundaryKey(point));
        assert.equal(stopped.killed, true); assert.equal(stopped.killReturned, true); assert.equal(stopped.signal, 'SIGKILL');
        const recovered = await runCrashChild(f, 'recover');
        assert.notEqual(recovered.pid, stopped.pid);
        assert.ok(['rolled_back', 'committed'].includes(recovered.result?.status), JSON.stringify(recovered.result));
        const state = recovered.result.status === 'committed' ? 'new' : 'old';
        await assertWholeDisk(f, state);
        const reader = await runCrashChild(f, 'read');
        assert.notEqual(reader.pid, recovered.pid);
        if (state === 'new') {
          assert.equal(reader.result.ok, true, JSON.stringify(reader.result));
          assert.equal(reader.result.generation_id, f.built.generation.generation_id);
          assert.equal(reader.result.query.scientific_approval, false);
        } else {
          assert.equal(reader.result.ok, false);
          assert.equal(reader.result.status, 'not_current');
        }
        completed.push(boundaryKey(point));
        evidence.push({ boundary: boundaryKey(point), killed_pid: stopped.pid, recover_pid: recovered.pid,
          reader_pid: reader.pid, status: recovered.result.status });
      } catch (error) { failure = error; throw error; }
    })));
    if ((start + 2) % 32 === 0 || start + 2 >= trace.events.length) {
      t.diagnostic('Real apply kill coverage: ' + completed.length + '/' + expected.length);
    }
  }
  assert.equal(completed.length, expected.length, failure?.message ?? 'Required persistent boundary was omitted.');
  assert.deepEqual([...completed].sort(), [...expected].sort());
  t.diagnostic(JSON.stringify({ scenario: 'apply', traced: expected.length, actually_killed_and_recovered: completed.length,
    expected_set_sha256: proofHash([...expected].sort()), executed_set_sha256: proofHash([...completed].sort()),
    pid_evidence_sha256: proofHash(evidence.sort((a, b) => a.boundary.localeCompare(b.boundary))),
    committed: evidence.filter(row => row.status === 'committed').length, rolled_back: evidence.filter(row => row.status === 'rolled_back').length }));
});

test('07-01 subprocess runner requires its own live temporary fixture capability', async t => {
  const base = await createCrashFixture(t), f = await createCrashCase(t, base);
  await assert.rejects(async () => runCrashChild({ ...f }, 'read'),
    error => error.code === 'P22_TEST_FIXTURE_NOT_OWNED');
  const observed = await runCrashChild(f, 'read');
  assert.equal(observed.result.status, 'not_current');
  await assertWholeDisk(f, 'old');
});


test('07-01 real recovery process interrupted after restoring an old target is idempotent in another process', async t => {
  const base = await createCrashFixture(t), f = await createExistingCrashCase(t, base);
  const apply = await runCrashChild(f, 'apply', { cut: event => event.operation === 'commit.link' && event.timing === 'before' });
  assert.equal(apply.signal, 'SIGKILL');
  const recovery = await runCrashChild(f, 'recover', { cut: event => event.operation === 'rollback.link' && event.timing === 'after' });
  assert.equal(recovery.signal, 'SIGKILL'); assert.notEqual(recovery.pid, apply.pid);
  const finished = await runCrashChild(f, 'recover');
  assert.notEqual(finished.pid, recovery.pid);
  assert.equal(finished.result?.status, 'rolled_back', JSON.stringify(finished.result));
  await assertWholeDisk(f, 'old');
  const reader = await runCrashChild(f, 'read');
  assert.notEqual(reader.pid, finished.pid);
  assert.equal(reader.result.ok, true, JSON.stringify(reader.result));
  assert.equal(reader.result.generation_id, f.previousGeneration);
  t.diagnostic('Owned apply PID ' + apply.pid + ', interrupted recovery PID ' + recovery.pid + ', final recovery PID ' + finished.pid + ', reader PID ' + reader.pid);
});

test('07-01 backup and recovery traces enumerate actual old-file operations', async t => {
  const previous = await createCrashFixture(t);
  const current = await createCrashFixture(t, { mutateScientificInput(sci) { sci.source_package.source_documents[0].source_label += ' — revised synthetic fixture'; } });
  const successCase = await createBackupCrashCase(t, previous, current);
  const applied = await runCrashChild(successCase, 'trace');
  assert.equal(applied.result?.status, 'committed', JSON.stringify(applied.result));
  for (const operation of ['backup.write', 'backup.sync', 'target.displace']) {
    assert.ok(applied.events.some(event => event.operation === operation), operation);
  }
  const recoveryCase = await createBackupCrashCase(t, previous, current);
  const stopped = await runCrashChild(recoveryCase, 'apply', { cut: event => event.operation === 'commit.link' && event.timing === 'before' });
  assert.equal(stopped.signal, 'SIGKILL');
  const recovered = await runCrashChild(recoveryCase, 'recover');
  assert.equal(recovered.result?.status, 'rolled_back', JSON.stringify(recovered.result));
  for (const operation of ['rollback.unlink', 'rollback.link', 'restore.unlink', 'journal.write', 'journal.sync', 'journal.rename']) {
    assert.ok(recovered.events.some(event => event.operation === operation), operation);
  }
  await assertWholeDisk(recoveryCase, 'old');
  t.diagnostic(JSON.stringify({ apply_existing_preimages: applied.events.length, recovery: recovered.events.length,
    backup_writes: applied.events.filter(event => event.operation === 'backup.write').length,
    restoration_links: recovered.events.filter(event => event.operation === 'rollback.link').length }));
});

test('07-01 every backup apply boundary preserves exact old or new temporary files after actual process interruption', { concurrency: 2 }, async t => {
  const previous = await createCrashFixture(t);
  const current = await createCrashFixture(t, { mutateScientificInput(sci) { sci.source_package.source_documents[0].source_label += ' — revised synthetic fixture'; } });
  const baseline = await createBackupCrashCase(t, previous, current);
  const trace = await runCrashChild(baseline, 'trace');
  assert.equal(trace.result?.status, 'committed', JSON.stringify(trace.result));
  const expected = trace.events.map(boundaryKey), completed = [], evidence = [];
  assert.ok(trace.events.some(event => event.operation === 'backup.write'));
  assert.ok(trace.events.some(event => event.operation === 'backup.sync'));
  assert.ok(trace.events.some(event => event.operation === 'target.displace'));
  let failure = null;
  for (let start = 0; start < trace.events.length && !failure; start += 2) {
    await Promise.all(trace.events.slice(start, start + 2).map(point => t.test('backup apply ordinal ' + point.ordinal + ' ' + point.operation + ':' + point.timing, async s => {
      try {
        const f = await createBackupCrashCase(s, previous, current);
        const stopped = await runCrashChild(f, 'apply', { cut: event => event.ordinal === point.ordinal });
        assert.equal(boundaryKey(stopped.events.at(-1)), boundaryKey(point));
        assert.equal(stopped.signal, 'SIGKILL'); assert.equal(stopped.killReturned, true);
        const recovered = await runCrashChild(f, 'recover');
        assert.notEqual(recovered.pid, stopped.pid);
        assert.ok(['rolled_back', 'committed'].includes(recovered.result?.status), JSON.stringify(recovered.result));
        const state = recovered.result.status === 'committed' ? 'new' : 'old';
        await assertWholeDisk(f, state);
        const reader = await runCrashChild(f, 'read');
        assert.notEqual(reader.pid, recovered.pid);
        assert.equal(reader.result.ok, state === 'new', JSON.stringify(reader.result));
        if (state === 'new') assert.equal(reader.result.generation_id, f.built.generation.generation_id);
        else assert.equal(reader.result.status, 'not_current');
        completed.push(boundaryKey(point));
        evidence.push({ boundary: boundaryKey(point), killed_pid: stopped.pid, recover_pid: recovered.pid, reader_pid: reader.pid, status: recovered.result.status });
      } catch (error) { failure = error; throw error; }
    })));
    if ((start + 2) % 32 === 0 || start + 2 >= trace.events.length) t.diagnostic('New backup-branch coverage: ' + completed.length + '/' + expected.length);
  }
  assert.equal(completed.length, expected.length, failure?.message);
  assert.deepEqual([...completed].sort(), [...expected].sort());
  t.diagnostic(JSON.stringify({ scenario: 'apply-existing-preimages', traced: expected.length, actually_killed_and_recovered: completed.length,
    expected_set_sha256: proofHash([...expected].sort()), executed_set_sha256: proofHash([...completed].sort()),
    pid_evidence_sha256: proofHash(evidence.sort((a, b) => a.boundary.localeCompare(b.boundary))),
    committed: evidence.filter(row => row.status === 'committed').length, rolled_back: evidence.filter(row => row.status === 'rolled_back').length }));
});

test('07-01 every recovery boundary tolerates another real interruption and a fresh disk recovery', { concurrency: 2 }, async t => {
  const previous = await createCrashFixture(t);
  const current = await createCrashFixture(t, { mutateScientificInput(sci) { sci.source_package.source_documents[0].source_label += ' — revised synthetic fixture'; } });
  const baseline = await createBackupCrashCase(t, previous, current);
  const initial = await runCrashChild(baseline, 'apply', { cut: event => event.operation === 'commit.link' && event.timing === 'before' });
  assert.equal(initial.signal, 'SIGKILL');
  const trace = await runCrashChild(baseline, 'recover');
  assert.equal(trace.result?.status, 'rolled_back', JSON.stringify(trace.result));
  const expected = trace.events.map(boundaryKey), completed = [], evidence = [];
  for (const operation of ['lock.retire', 'rollback.unlink', 'rollback.link', 'restore.unlink', 'journal.write', 'journal.sync', 'journal.rename']) {
    assert.ok(trace.events.some(event => event.operation === operation), operation);
  }
  let failure = null;
  for (let start = 0; start < trace.events.length && !failure; start += 2) {
    await Promise.all(trace.events.slice(start, start + 2).map(point => t.test('recovery ordinal ' + point.ordinal + ' ' + point.operation + ':' + point.timing, async s => {
      try {
        const f = await createBackupCrashCase(s, previous, current);
        const stopped = await runCrashChild(f, 'apply', { cut: event => event.operation === 'commit.link' && event.timing === 'before' });
        assert.equal(stopped.signal, 'SIGKILL');
        const interrupted = await runCrashChild(f, 'recover', { cut: event => event.ordinal === point.ordinal });
        assert.equal(boundaryKey(interrupted.events.at(-1)), boundaryKey(point));
        assert.equal(interrupted.signal, 'SIGKILL'); assert.equal(interrupted.killReturned, true);
        assert.notEqual(interrupted.pid, stopped.pid);
        const finished = await runCrashChild(f, 'recover');
        assert.notEqual(finished.pid, interrupted.pid);
        assert.equal(finished.result?.status, 'rolled_back', JSON.stringify(finished.result));
        await assertWholeDisk(f, 'old');
        const reader = await runCrashChild(f, 'read');
        assert.notEqual(reader.pid, finished.pid);
        assert.equal(reader.result.ok, false);
        assert.equal(reader.result.status, 'not_current');
        completed.push(boundaryKey(point));
        evidence.push({ boundary: boundaryKey(point), apply_pid: stopped.pid, interrupted_recover_pid: interrupted.pid,
          final_recover_pid: finished.pid, reader_pid: reader.pid });
      } catch (error) { failure = error; throw error; }
    })));
    if ((start + 2) % 32 === 0 || start + 2 >= trace.events.length) t.diagnostic('Recovery-interrupted-again coverage: ' + completed.length + '/' + expected.length);
  }
  assert.equal(completed.length, expected.length, failure?.message);
  assert.deepEqual([...completed].sort(), [...expected].sort());
  t.diagnostic(JSON.stringify({ scenario: 'recovery-interrupted-again', traced: expected.length, actually_killed_and_recovered: completed.length,
    expected_set_sha256: proofHash([...expected].sort()), executed_set_sha256: proofHash([...completed].sort()),
    pid_evidence_sha256: proofHash(evidence.sort((a, b) => a.boundary.localeCompare(b.boundary))) }));
});

