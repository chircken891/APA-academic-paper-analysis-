import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createPreparseWake } from '../preparse-wake.mjs'

function fixture(t, { complete = false, synthetic = true, loseReply = false, intakeModel, liveModel, liveDefault, usesDefault, wakeReceipt } = {}) {
  const binding = { sessionID: 'origin', activationMessageID: 'initial', intakeProfile: 'reading-preparse-1.0',
    intakeModel, intakeUsesDefaultModel: usesDefault }
  const eventID = 'a'.repeat(64)
  const status = { event_id: eventID, complete, papers: ['first', 'last'].map(run => ({
    result_path: join(run, 'result.json'),
  })) }
  const events = []
  const signals = new Map()
  const messages = []
  let current = binding
  let queue = Promise.resolve()
  const wake = createPreparseWake({
    ctx: { model: { default: async () => ({data: liveDefault}) }, session: {
      get: async () => ({ id: binding.sessionID, model: liveModel }),
      ...(synthetic ? { synthetic: async args => {
        const receipt = { ...args, type: 'synthetic' }
        messages.push(receipt)
        if (loseReply) throw new Error('lost')
        return receipt
      } } : {}),
      context: async () => messages,
    } },
    bridge: { intakeStatus: async () => status, intakeEvent: async (action, original, input) => {
      assert.equal(original.sessionID, 'origin')
      assert.equal(input.event_id, eventID)
      events.push({ action, input })
      if (action === 'wake' && wakeReceipt) return wakeReceipt
      return { deliver: events.filter(row => row.action === 'wake').length === 1 }
    } },
    queue: (_session, fn) => {
      queue = queue.then(fn)
      return queue
    },
    loadBinding: async () => current,
    warn: error => assert.fail(error),
    watchDirectory: (path, _options, callback) => {
      const watcher = new EventEmitter()
      watcher.close = () => signals.delete(path)
      signals.set(path, callback)
      return watcher
    },
  })
  t.after(() => wake.close())
  return { binding, status, wake, events, messages, signals, change: value => { current = value } }
}

test('a single synthetic wake follows the final batch result, across duplicate signals and a lost host response', async t => {
  const { wake, binding, status, signals, events, messages } = fixture(t, { loseReply: true })
  wake.subscribe(binding, status)
  signals.get('first')('rename', 'result.json')
  await delay(10)
  assert.deepEqual(events, [])
  status.complete = true
  signals.get('last')('rename', 'result.json')
  signals.get('first')('change', 'result.json')
  wake.signal(binding.sessionID)
  await delay(10)
  assert.deepEqual(events.map(row => row.input.delivery ?? row.action), ['wake', 'accepted'])
  assert.equal(messages.length, 1)
  assert.equal(messages[0].type, 'synthetic')
  assert.equal(messages[0].sessionID, binding.sessionID)
  assert.equal(messages[0].resume, true)
  assert.match(messages[0].text, /^APA 解析完成事件 [a-f0-9]{64}。/u)
  assert.equal(signals.size, 0)
})

test('the first disk read handles a result that predates subscription', async t => {
  const { wake, binding, status, events } = fixture(t, { complete: true, synthetic: false })
  wake.subscribe(binding, status)
  await delay(10)
  assert.deepEqual(events.map(row => row.input.delivery ?? row.action), ['wake', 'failed'])
  assert.equal(events[1].input.reason, 'APA_OPENCODE_SYNTHETIC_UNAVAILABLE')
})

test('a replaced activation or already advanced manual operation suppresses a pending wake', async t => {
  for (const changed of ['activation', 'advance']) {
    const { wake, binding, status, events, change } = fixture(t, { complete: true })
    wake.subscribe(binding, status)
    if (changed === 'activation') change({ ...binding, activationMessageID: 'replacement' })
    else status.wake = { delivery: 'advanced' }
    await delay(10)
    assert.deepEqual(events, [])
  }
})

test('a delivered explicit cancellation prevents a late result from reaching the model', async t => {
  const { wake, binding, status, events, messages, change } = fixture(t, { complete: true })
  wake.subscribe(binding, status)
  change({ ...binding, admittedMessages: [{ messageID: 'user-stop', text: '取消本次 APA 阅读' }] })
  await delay(10)
  assert.deepEqual(events.map(row => row.input.delivery ?? row.action), ['cancelled'])
  assert.equal(messages.length, 0)
})

test('a refreshed delivering or cancelled receipt supplies no permission to send a host message', async t => {
  for (const delivery of ['delivering', 'cancelled']) {
    const receipt = { delivery }
    const { wake, binding, status, events, messages } = fixture(t, { complete: true,
      wakeReceipt: { deliver: false, delivery: receipt, wake: receipt } })
    wake.subscribe(binding, status)
    await delay(10)
    assert.deepEqual(events.map(row => row.action), ['wake'])
    assert.equal(messages.length, 0)
  }
})

test('automatic resume is withheld when the origin model has changed', async t => {
  const { wake, binding, status, events, messages } = fixture(t, { complete: true, intakeModel: 'provider/frozen',
    liveModel: { providerID: 'provider', id: 'other' } })
  wake.subscribe(binding, status)
  await delay(10)
  assert.equal(events[1].input.reason, 'APA_OPENCODE_FROZEN_MODEL_CHANGED')
  assert.equal(messages.length, 0)
})

test('OpenCode can omit the model on a session using its configured default', async t => {
  const { wake, binding, status, events, messages } = fixture(t, { complete: true, intakeModel: 'provider/default' })
  wake.subscribe(binding, status)
  await delay(10)
  assert.deepEqual(events.map(row => row.input.delivery ?? row.action), ['wake', 'accepted'])
  assert.equal(messages.length, 1)
})

test('a previously observed default is rechecked before notifying an unpinned OpenCode session', async t => {
  for (const id of ['frozen', 'changed']) {
    const { wake, binding, status, events, messages } = fixture(t, { complete: true, intakeModel: 'provider/frozen', usesDefault: true,
      liveDefault: { providerID: 'provider', id } })
    wake.subscribe(binding, status)
    await delay(10)
    assert.equal(events[1].input.delivery, id === 'frozen' ? 'accepted' : 'failed')
    assert.equal(messages.length, id === 'frozen' ? 1 : 0)
  }
})
