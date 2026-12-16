import { watch } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname } from 'node:path'
import { modelSelector } from './bridge-preflight.mjs'

const prefix = 'APA 解析完成事件 '
const wakeText = eventID => prefix + eventID + '。请沿原会话用 apa_step 的 resume 操作推进。'
const messageID = eventID => 'msg_' + createHash('sha256').update(eventID).digest('hex').slice(0, 26)

export async function defaultHostModel(ctx) {
  if (typeof ctx?.model?.default !== 'function') return null
  const reply = await ctx.model.default().catch(() => null)
  return modelSelector(reply?.data ?? reply)
}

// The durable ledger decides which parse attempt may wake the origin. File
// notifications are hints and are never used as result evidence.
export function createPreparseWake({ ctx, bridge, queue, loadBinding, warn, watchDirectory = watch }) {
  const subscriptions = new Map()
  let closed = false

  function drop(sessionID) {
    const current = subscriptions.get(sessionID)
    subscriptions.delete(sessionID)
    for (const watcher of current?.watchers ?? []) watcher.close()
  }

  async function attempt(sessionID, subscribed) {
    await queue(sessionID, async () => {
      if (closed || subscriptions.get(sessionID) !== subscribed) return
      const binding = await loadBinding(sessionID)
      if (binding?.activationMessageID !== subscribed.activationMessageID
        || binding.intakeProfile !== 'reading-preparse-1.0' || binding.batchMember || binding.released) {
        drop(sessionID)
        return
      }
      const status = await bridge.intakeStatus(binding)
      if (status.event_id !== subscribed.eventID || ['advanced', 'cancelled'].includes(status.wake?.delivery)) {
        drop(sessionID)
        return
      }
      if (binding.state === 'attachment-rejected') {
        await bridge.intakeEvent('ack', binding, { event_id: status.event_id, delivery: 'cancelled', reason: 'attachment-rejected' })
        drop(sessionID)
        return
      }
      if (binding.admittedMessages?.some(({ text }) => /^取消(?:本篇|本次)?(?:\s*APA\s*)?阅读$/u.test(text))) {
        await bridge.intakeEvent('ack', binding, { event_id: status.event_id, delivery: 'cancelled', reason: 'user-cancelled' })
        drop(sessionID)
        return
      }
      if (!status.complete) return
      const eventID = status.event_id
      const wake = await bridge.intakeEvent('wake', binding, { event_id: eventID })
      drop(sessionID)
      if (wake.deliver && !closed) await deliver(binding, eventID)
    })
  }

  async function deliver(binding, eventID) {
    const { sessionID } = binding
    const id = messageID(eventID)
    const text = wakeText(eventID)
    const ack = (delivery, reason) => bridge.intakeEvent('ack', binding, {
      event_id: eventID, delivery, messageID: id, ...(reason ? { reason } : {}),
    })
    if (typeof ctx.session.synthetic !== 'function') {
      await ack('failed', 'APA_OPENCODE_SYNTHETIC_UNAVAILABLE')
      return
    }
    const current = await loadBinding(sessionID)
    if (current?.activationMessageID !== binding.activationMessageID || current.released) {
      await ack('cancelled', 'APA_OPENCODE_ASSOCIATION_CHANGED')
      return
    }
    if (binding.intakeModel) {
      const session = await ctx.session.get({ sessionID }).catch(() => null)
      // OpenCode omits session.model for sessions using its configured default.
      const model = modelSelector(session?.model) ?? (binding.intakeUsesDefaultModel ? await defaultHostModel(ctx) : null)
      if (binding.intakeUsesDefaultModel && !model) {
        await ack('failed', 'APA_OPENCODE_CURRENT_MODEL_UNKNOWN')
        return
      }
      if (model && model.replace(/#default$/u, '') !== binding.intakeModel.replace(/#default$/u, '')) {
        await ack('failed', 'APA_OPENCODE_FROZEN_MODEL_CHANGED')
        return
      }
    }
    try {
      const receipt = await ctx.session.synthetic({ sessionID, id, text, resume: true })
      if (receipt?.id !== id || receipt.type !== 'synthetic') throw new Error('APA_OPENCODE_SYNTHETIC_RECEIPT_INVALID')
      await ack('accepted')
    } catch (error) {
      // A lost reply is not evidence that the host did not accept the message.
      const messages = await ctx.session.context({ sessionID }).catch(() => null)
      const accepted = messages?.find?.(row => row.id === id && row.type === 'synthetic' && row.text === text)
      await ack(accepted ? 'accepted' : 'unknown', String(error.code ?? error.message).slice(0, 250))
    }
  }

  function signal(sessionID) {
    const subscribed = subscriptions.get(sessionID)
    if (!subscribed || subscribed.scheduled) return
    subscribed.scheduled = true
    queueMicrotask(() => {
      subscribed.scheduled = false
      void attempt(sessionID, subscribed).catch(warn)
    })
  }

  function subscribe(binding, status) {
    const { sessionID, activationMessageID } = binding
    if (closed || !status?.event_id || binding.batchMember) return
    const existing = subscriptions.get(sessionID)
    if (existing?.eventID !== status.event_id) {
      drop(sessionID)
      const subscribed = { eventID: status.event_id, activationMessageID, watchers: [] }
      subscriptions.set(sessionID, subscribed)
      for (const path of new Set(status.papers.map(row => row.result_path).filter(Boolean))) {
        try {
          const watcher = watchDirectory(dirname(path), { persistent: false }, (_event, file) => {
            if (file == null || String(file) === basename(path)) signal(sessionID)
          })
          watcher.on('error', warn)
          subscribed.watchers.push(watcher)
        } catch (error) {
          warn(error)
        }
      }
    }
    // Covers a result published before the watches were installed.
    signal(sessionID)
  }

  return { subscribe, signal, drop, close() {
    closed = true
    for (const sessionID of subscriptions.keys()) drop(sessionID)
  } }
}
